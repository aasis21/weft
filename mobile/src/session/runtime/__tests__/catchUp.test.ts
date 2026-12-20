import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeRuntime, type RuntimeHarness } from '@/test/helpers/runtimeHarness';
import {
  ATTENTION_CAPABILITY, STATION_TIMING, WATCH_COOLDOWN_MS,
  channelUp, stateSnapshot, sessionStatus, catchUpPage, assistantMessage, toolStart, toolComplete,
  approvalRequest, watchRequest, watchState, catchUpRequest, isValidEnvelope,
} from '@aasis21/weft-shared';
import { loadTranscript } from '@/lib/transcripts';
import { preferencesStorage } from '@/services/persistence/preferencesStorage';

describe('watch levels and catch-up', () => {
  let h: RuntimeHarness | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    h = makeRuntime();
  });

  it('keeps the watch and catch-up factories valid envelopes', () => {
    for (const message of [
      watchRequest('visit', 'detail'), watchState('visit', 'off', 0),
      catchUpRequest(), sessionStatus({ busy: true, epoch: 'e', cursor: 2, pendingApprovals: 1, pendingForms: 0 }),
      catchUpPage([{ sequence: 1, message: assistantMessage('done', 'a') }], 'e', 1),
    ]) expect(isValidEnvelope(message)).toBe(true);
    expect(watchRequest('visit', 'compact').msg).toEqual({ watchId: 'visit', level: 'compact', leaseMs: 60_000 });
    expect(catchUpRequest().msg).toEqual({ epoch: null, cursor: 0, limit: 50 });
  });

  it('renews only the displayed chat and cools navigation to compact without downloading hidden history', async () => {
    const first = await h!.pair('c1');
    first.client.emit(channelUp('/repo', 'First', [ATTENTION_CAPABILITY]));
    const second = await h!.pair('c2');
    second.client.emit(channelUp('/repo', 'Second', [ATTENTION_CAPABILITY]));
    h!.manager.setActive(second.key);
    expect(second.client.sentOfKind('control.watch_request').at(-1)?.level).toBe('detail');
    h!.manager.setActive(first.key);
    h!.manager.setChatVisible(first.key);
    first.client.clearSent();
    second.client.clearSent();
    await vi.advanceTimersByTimeAsync(WATCH_COOLDOWN_MS);
    expect(second.client.sentOfKind('control.watch_request').at(-1)?.level).toBe('compact');
    expect(second.client.sentOfKind('control.watch_request').at(-1)).toMatchObject({ seenEpoch: null, seenCursor: 0 });
    await vi.advanceTimersByTimeAsync(STATION_TIMING.WATCH_RENEW_MS);
    expect(first.client.sentOfKind('control.watch_request').at(-1)?.level).toBe('detail');
    expect(second.client.sentOfKind('control.watch_request').at(-1)?.level).toBe('compact');
    expect(second.client.sentOfKind('control.catch_up_request')).toHaveLength(0);
    expect(second.client.sentOfKind('control.recent_turns_request')).toHaveLength(0);

    h!.manager.setChatVisible(null); // Explore, a device page, or a modal replaces chat.
    await vi.advanceTimersByTimeAsync(WATCH_COOLDOWN_MS);
    expect(first.client.sentOfKind('control.watch_request').at(-1)?.level).toBe('compact');
  });

  it('drops the backgrounded chat to summaries and tells Station, then restores detail on return', async () => {
    await h!.init();
    const { client, station } = await h!.pair('c1');
    client.emit(channelUp('/repo', 'Chat', [ATTENTION_CAPABILITY]));
    client.emit(stateSnapshot({ busy: true, capabilities: [ATTENTION_CAPABILITY] }));
    const watchedId = client.sentOfKind('control.watch_request').at(-1)?.watchId;
    window.dispatchEvent(new Event('pagehide'));
    // Summaries still carry approvals and questions while the app is in the background.
    expect(client.sentOfKind('control.watch_request').at(-1)).toMatchObject({ level: 'compact', watchId: watchedId });
    expect(station.stationFrames('watch').at(-1)).toMatchObject({ activeSessionId: 'c1', foreground: false });
    client.clearSent();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(h!.active()?.timeline.busy).toBe(true);
    expect(h!.active()?.status).toBe('live');
    window.dispatchEvent(new Event('pageshow'));
    await h!.flush();
    expect(client.sentOfKind('control.watch_request').at(-1)?.level).toBe('detail');
    expect(client.sentOfKind('control.catch_up_request')).toHaveLength(1);
    expect(station.stationFrames('watch').at(-1)).toMatchObject({ activeSessionId: 'c1', foreground: true });
  });

  it('restores the saved catch-up position after a restart and resumes from it', async () => {
    await h!.init();
    const { key, client } = await h!.pair('c1');
    client.emit(channelUp('/repo', 'Chat', [ATTENTION_CAPABILITY]));
    client.emit(catchUpPage([{ sequence: 1, message: assistantMessage('Saved', 'a1') }], 'e', 1));
    await vi.advanceTimersByTimeAsync(801);
    h!.dispose();

    h = makeRuntime();
    await h.init();
    const restored = await h.pair('c1');
    expect(restored.key).toBe(key);
    expect(restored.client.sentOfKind('control.catch_up_request').at(-1)).toMatchObject({ epoch: 'e', cursor: 1 });
    expect(h.active()?.timeline.items.filter((item) => item.id === 'a1')).toHaveLength(1);
  });

  it('shows compact unread and needs-attention without requesting or marking invisible content read', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(channelUp('/repo', 'Chat', [ATTENTION_CAPABILITY]));
    h!.manager.setChatVisible(null);
    client.clearSent();
    client.emit(sessionStatus({ busy: true, epoch: 'e', cursor: 7, pendingApprovals: 2, pendingForms: 1, unseenReplies: 3 }));
    await h!.flush();
    expect(h!.active()?.timeline.busy).toBe(true);
    expect(h!.active()?.unreadCount).toBe(3);
    expect(h!.active()?.needsAttention).toBe(3);
    expect(h!.active()?.timeline.items).toHaveLength(0);
    expect(client.sentOfKind('control.catch_up_request')).toHaveLength(0);
    expect(await loadTranscript(key)).toBeNull();
    // The badge follows the laptop's count of unseen assistant replies, not the event cursor.
    client.emit(sessionStatus({ busy: false, epoch: 'e', cursor: 9, pendingApprovals: 0, pendingForms: 0, unseenReplies: 2 }));
    await h!.flush();
    expect(h!.active()?.unreadCount).toBe(2);
  });

  it('pages catch-up with stable dedup, a single gap, and authoritative current prompts', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(channelUp('/repo', 'Chat', [ATTENTION_CAPABILITY]));
    client.emit(stateSnapshot({ approvals: [], capabilities: [ATTENTION_CAPABILITY] }));
    const stale = approvalRequest('old', 'write_file', {}, [{ id: 'yes', label: 'Yes' }]);
    const page = catchUpPage([
      { sequence: 1, message: assistantMessage('Done', 'a1') },
      { sequence: 2, message: toolStart('t1', 'read_file') },
      { sequence: 3, message: stale },
    ], 'e', 3, true, true);
    client.emit(page);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.sentOfKind('control.catch_up_request').at(-1)).toMatchObject({ epoch: 'e', cursor: 3 });
    client.emit(catchUpPage([{ sequence: 4, message: toolComplete('t1', 'read_file', false, 'Failed') }], 'e', 4));
    await vi.advanceTimersByTimeAsync(1);
    client.emit(page);
    await vi.advanceTimersByTimeAsync(1);
    client.emit(catchUpPage([], 'e', 4));
    await vi.advanceTimersByTimeAsync(1);
    expect(h!.active()?.timeline.items.filter((item) => item.id === 'a1')).toHaveLength(1);
    expect(h!.active()?.timeline.items.filter((item) => item.id === 't1')).toHaveLength(1);
    expect(h!.active()?.timeline.items.filter((item) => item.id === 'catch-up-gap:e')).toHaveLength(1);
    expect(h!.active()?.timeline.items.find((item) => item.id === 'catchup-summary:e:0')).toMatchObject({
      text: '1 messages · 2 tool updates · 1 failures since last viewed',
    });
    expect(h!.active()?.timeline.approvals).toHaveLength(0);
    expect(h!.active()?.unreadCount).toBeUndefined();
    expect((await loadTranscript(key))?.catchUp).toMatchObject({ epoch: 'e', cursor: 4, viewedCursor: 4 });
  });

  it('deduplicates live/replay races and does not advance the received cursor over missing activity', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(channelUp('/repo', 'Chat', [ATTENTION_CAPABILITY]));
    const live = { ...assistantMessage('Live tail', 'a2'), streamEpoch: 'e', streamSequence: 2 };
    client.emit(live);
    client.emit(live);
    await vi.advanceTimersByTimeAsync(801);
    expect((await loadTranscript(key))?.catchUp?.cursor ?? 0).toBe(0);
    client.emit(catchUpPage([
      { sequence: 1, message: assistantMessage('Missed', 'a1') },
      { sequence: 2, message: live },
    ], 'e', 2));
    await vi.advanceTimersByTimeAsync(1);
    expect(h!.active()?.timeline.items.filter((item) => item.kind === 'assistant')).toHaveLength(2);
    expect(h!.active()?.timeline.items.filter((item) => item.kind === 'assistant').map((item) => item.id)).toEqual(['a1', 'a2']);
    expect((await loadTranscript(key))?.catchUp?.cursor).toBe(2);
    client.clearSent();
    const droppedTail = { ...assistantMessage('After queue drop', 'a4'), streamEpoch: 'e', streamSequence: 4 };
    client.emit(droppedTail);
    await vi.advanceTimersByTimeAsync(801);
    expect(client.sentOfKind('control.catch_up_request').at(-1)).toMatchObject({ epoch: 'e', cursor: 2 });
    expect((await loadTranscript(key))?.catchUp?.cursor).toBe(2);
    client.emit(catchUpPage([
      { sequence: 3, message: assistantMessage('Dropped frame', 'a3') },
      { sequence: 4, message: droppedTail },
    ], 'e', 4));
    await vi.advanceTimersByTimeAsync(1);
    expect((await loadTranscript(key))?.catchUp?.cursor).toBe(4);
    expect(h!.active()?.timeline.items.filter((item) => item.kind === 'assistant').map((item) => item.id))
      .toEqual(['a1', 'a2', 'a3', 'a4']);
  });

  it('does not let a live tail close an in-flight catch-up page or mark the backlog viewed', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(channelUp('/repo', 'Chat', [ATTENTION_CAPABILITY]));
    client.emit(catchUpPage([{ sequence: 1, message: assistantMessage('First', 'a1') }], 'e', 1, true));
    await vi.advanceTimersByTimeAsync(1);
    const live = { ...assistantMessage('Live', 'a2'), streamEpoch: 'e', streamSequence: 2 };
    client.emit(live);
    await vi.advanceTimersByTimeAsync(1);
    expect((await loadTranscript(key))?.catchUp).toMatchObject({ cursor: 2, viewedCursor: 0 });
    client.emit(catchUpPage([
      { sequence: 2, message: live },
      { sequence: 3, message: assistantMessage('Last', 'a3') },
    ], 'e', 3));
    await vi.advanceTimersByTimeAsync(1);
    expect((await loadTranscript(key))?.catchUp).toMatchObject({ cursor: 3, viewedCursor: 3 });
    expect(h!.active()?.timeline.items.filter((item) => item.kind === 'assistant')).toHaveLength(3);
  });

  it('surfaces failed storage and retries from the last successfully retained cursor', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(channelUp('/repo', 'Chat', [ATTENTION_CAPABILITY]));
    const original = preferencesStorage.setItem;
    const fail = vi.spyOn(preferencesStorage, 'setItem').mockImplementation(async (key, value) => {
      if (key.includes('transcript')) throw new Error('Quota');
      return original(key, value);
    });

    client.emit(catchUpPage([{ sequence: 1, message: assistantMessage('Keep me', 'a1') }], 'e', 1, true));
    await vi.advanceTimersByTimeAsync(1);
    expect(h!.active()?.timeline.items.some((item) => item.id === 'catch-up-storage-error')).toBe(true);
    expect(await loadTranscript(key)).toBeNull();
    fail.mockRestore();
    h!.manager.setChatVisible(null);
    await vi.advanceTimersByTimeAsync(WATCH_COOLDOWN_MS);
    h!.manager.setChatVisible(key);
    expect(client.sentOfKind('control.catch_up_request').at(-1)).toMatchObject({ epoch: null, cursor: 0 });
    client.emit(catchUpPage([{ sequence: 1, message: assistantMessage('Keep me', 'a1') }], 'e', 1));
    await vi.advanceTimersByTimeAsync(1);
    expect((await loadTranscript(key))?.catchUp?.cursor).toBe(1);
    expect(h!.active()?.timeline.items.filter((item) => item.id === 'a1')).toHaveLength(1);
  });

  it('retains offscreen received position separately from viewed progress', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(channelUp('/repo', 'Chat', [ATTENTION_CAPABILITY]));
    h!.manager.setChatVisible(null);
    client.emit(catchUpPage([{ sequence: 1, message: assistantMessage('Missed', 'a1') }], 'e', 1));
    await vi.advanceTimersByTimeAsync(1);
    expect((await loadTranscript(key))?.catchUp).toMatchObject({ cursor: 1, viewedCursor: 0, viewedEpoch: null });
    client.emit(sessionStatus({ busy: false, epoch: 'e', cursor: 2, pendingApprovals: 0, pendingForms: 0, unseenReplies: 2 }));
    expect(h!.active()?.unreadCount).toBe(2);
    h!.manager.setActive(key);
    expect(h!.active()?.unreadCount).toBe(2);
  });

  afterEach(() => {
    h?.dispose();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });
});
