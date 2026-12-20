// Per-session message handling over the Station channel: prompts, approvals, forms, controls,
// snapshots, the live stream, renames and the debug log. Each session's envelopes travel wrapped in
// "session" frames; these tests drive them through the runtime harness's fake Station.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { heartbeat } from '@aasis21/weft-shared';
import { loadEventLog } from '@/lib/eventLog';
import { loadSessions } from '@/lib/sessions';
import { loadTranscript } from '@/lib/transcripts';
import { memoryPreferences } from '@/test/helpers/mockPreferences';
import { notificationSpies } from '@/test/helpers/mockNotifications';
import { makeRuntime, type RuntimeHarness } from '@/test/helpers/runtimeHarness';
import { stations } from '@/test/helpers/fakeStation';
import * as B from '@/test/helpers/builders';

describe('send prompt', () => {
  let h: RuntimeHarness | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    h = makeRuntime();
  });

  afterEach(() => {
    h?.dispose();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('optimistically appends, carries attachments, marks failures, retries, and persists', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(B.channelUp('c1', 'sess-1', '/repo', 'Title'));
    await h!.flush();
    client.clearSent();

    await h!.manager.sendPrompt(key, 'hello');
    const hello = h!.active()!.timeline.items.find((item) => item.kind === 'user' && item.text === 'hello');
    expect(hello).toMatchObject({ kind: 'user', origin: 'phone', text: 'hello' });
    expect(client.sentOfKind('prompt.prompt')).toHaveLength(1);
    expect(client.sentOfKind('prompt.prompt')[0]).toMatchObject({ text: 'hello' });

    const attachments = [{ data: 'AAA', mimeType: 'image/png', name: 'a.png' }];
    await h!.manager.sendPrompt(key, 'with image', attachments);
    expect(client.sentOfKind('prompt.prompt').at(-1)).toMatchObject({ text: 'with image', attachments });

    const originalSend = client.send;
    client.send = vi.fn().mockRejectedValue(new Error('offline'));
    await h!.manager.sendPrompt(key, 'will fail');
    const failed = h!.active()!.timeline.items.at(-1);
    expect(failed).toMatchObject({ kind: 'user', text: 'will fail', failed: true });

    client.send = originalSend;
    client.clearSent();
    await h!.manager.retryPrompt(key, failed!.id);
    const retried = h!.active()!.timeline.items.find((item) => item.kind === 'user' && item.id === failed!.id);
    expect(retried).toMatchObject({ kind: 'user', text: 'will fail' });
    expect(retried).not.toHaveProperty('failed');
    expect(client.sentOfKind('prompt.prompt')).toHaveLength(1);
    expect(client.sentOfKind('prompt.prompt')[0]).toMatchObject({ text: 'will fail' });

    await vi.advanceTimersByTimeAsync(800);
    await h!.flush();
    const transcript = await loadTranscript(key);
    expect(transcript?.items).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'user', text: 'hello' })]));
  });

  it('flips busy on immediately so the composer shows Stop before the host echoes activity, and rolls back on a failed send (#85)', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(B.channelUp('c1', 'sess-1', '/repo', 'Title'));
    await h!.flush();
    expect(h!.active()!.timeline.busy).toBe(false);

    await h!.manager.sendPrompt(key, 'do a thing');
    expect(h!.active()!.timeline.busy).toBe(true);

    client.emit(B.activity(false));
    await h!.flush();
    expect(h!.active()!.timeline.busy).toBe(false);

    client.send = vi.fn().mockRejectedValue(new Error('offline'));
    await h!.manager.sendPrompt(key, 'will fail');
    expect(h!.active()!.timeline.busy).toBe(false);
  });

  it('sends steering prompts while already busy and preserves busy state when steering delivery fails', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(B.channelUp('c1', 'sess-1', '/repo', 'Title'));
    client.emit(B.activity(true));
    await h!.flush();
    client.clearSent();

    await h!.manager.sendPrompt(key, 'focus on the failing test');
    expect(client.sentOfKind('prompt.prompt')).toHaveLength(1);
    expect(client.sentOfKind('prompt.prompt')[0]).toMatchObject({ text: 'focus on the failing test' });
    expect(h!.active()!.timeline.busy).toBe(true);

    client.send = vi.fn().mockRejectedValue(new Error('offline'));
    await h!.manager.sendPrompt(key, 'try a smaller change');
    expect(h!.active()!.timeline.items.at(-1)).toMatchObject({
      kind: 'user',
      text: 'try a smaller change',
      failed: true,
    });
    expect(h!.active()!.timeline.busy).toBe(true);
  });

  it('does not restore busy when the host reports idle during a failed steering send', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(B.channelUp('c1', 'sess-1', '/repo', 'Title'));
    client.emit(B.activity(true));
    await h!.flush();

    let rejectSend!: (error: Error) => void;
    client.send = vi.fn().mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSend = reject;
        }),
    );
    const steering = h!.manager.sendPrompt(key, 'focus on the failing test');

    client.emit(B.activity(false));
    await h!.flush();
    rejectSend(new Error('offline'));
    await steering;

    expect(h!.active()!.timeline.busy).toBe(false);
  });

  it('queues a follow-up without changing the active turn busy state', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(B.channelUp('c1', 'sess-1', '/repo', 'Title'));
    client.emit(B.activity(true));
    await h!.flush();
    client.clearSent();

    await h!.manager.sendPrompt(key, 'run the integration tests next', undefined, 'enqueue');

    expect(client.sentOfKind('prompt.prompt')).toHaveLength(1);
    expect(client.sentOfKind('prompt.prompt')[0]).toMatchObject({
      text: 'run the integration tests next',
      delivery: 'enqueue',
    });
    expect(h!.active()!.timeline.items.at(-1)).toMatchObject({
      kind: 'user',
      text: 'run the integration tests next',
      delivery: 'enqueue',
    });
    expect(h!.active()!.timeline.busy).toBe(true);
  });

  it('retries a failed queued follow-up as queued', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(B.channelUp('c1', 'sess-1', '/repo', 'Title'));
    client.emit(B.activity(true));
    await h!.flush();

    const originalSend = client.send;
    client.send = vi.fn().mockRejectedValue(new Error('offline'));
    await h!.manager.sendPrompt(key, 'run the integration tests next', undefined, 'enqueue');
    const failed = h!.active()!.timeline.items.at(-1);
    expect(failed).toMatchObject({ kind: 'user', delivery: 'enqueue', failed: true });

    client.send = originalSend;
    client.clearSent();
    await h!.manager.retryPrompt(key, failed!.id);

    expect(client.sentOfKind('prompt.prompt')).toHaveLength(1);
    expect(client.sentOfKind('prompt.prompt')[0]).toMatchObject({
      text: 'run the integration tests next',
      delivery: 'enqueue',
    });
  });
});

describe('approvals', () => {
  let h: RuntimeHarness | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    h = makeRuntime();
  });

  afterEach(() => {
    h?.dispose();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('notifies, dedupes, sends decisions, and restores failed decisions', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(B.channelUp('c1', 'sess-1', '/repo', 'Title'));
    await h!.flush();
    client.clearSent();

    const request = B.approvalRequest('r1', 'write_file', { path: 'a.ts' }, [
      { id: 'allow', label: 'Allow' },
      { id: 'deny', label: 'Deny' },
    ]);
    client.emit(request);
    await h!.flush();

    expect(h!.active()!.timeline.approvals.map((a) => a.requestId)).toEqual(['r1']);
    expect(notificationSpies().notifyApprovalRequest).toHaveBeenCalledTimes(1);

    await h!.manager.sendApproval(key, 'r1', 'allow');
    expect(h!.active()!.timeline.approvals).toHaveLength(0);
    expect(client.sentOfKind('decision.approval_decision')).toHaveLength(1);
    expect(client.sentOfKind('decision.approval_decision')[0]).toMatchObject({ requestId: 'r1', optionId: 'allow' });

    client.emit(request);
    client.emit(request);
    await h!.flush();
    expect(h!.active()!.timeline.approvals.map((a) => a.requestId)).toEqual(['r1']);

    client.send = vi.fn().mockRejectedValue(new Error('offline'));
    await h!.manager.sendApproval(key, 'r1', 'deny');

    const timeline = h!.active()!.timeline;
    expect(timeline.approvals.map((a) => a.requestId)).toEqual(['r1']);
    expect(timeline.approvalErrors.r1).toContain('offline');
  });

  it('dismisses an open approval when the extension echoes a completion (#78)', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(B.channelUp('c1', 'sess-1', '/repo', 'Title'));
    client.emit(
      B.approvalRequest('r1', 'write_file', { path: 'a.ts' }, [
        { id: 'allow', label: 'Allow' },
        { id: 'deny', label: 'Deny' },
      ]),
    );
    await h!.flush();
    expect(h!.active()!.timeline.approvals.map((a) => a.requestId)).toEqual(['r1']);

    // The CLI resolved r1 without this phone (for example, another device decided); the relay echoes it.
    client.emit(B.approvalComplete('r1', 'approve-once'));
    await h!.flush();
    expect(h!.active()!.timeline.approvals).toHaveLength(0);
  });
});

describe('elicitations', () => {
  let h: RuntimeHarness | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    h = makeRuntime();
  });

  afterEach(() => {
    h?.dispose();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('notifies, answers form/url requests, supports decline/cancel, and dismisses completions', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(B.channelUp('c1', 'sess-1', '/repo', 'Title'));
    await h!.flush();
    client.clearSent();

    client.emit(
      B.elicitationRequest('e1', 'Choose', 'form', {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      }),
    );
    client.emit(B.elicitationRequest('e2', 'Open this', 'url', undefined, undefined, 'https://x'));
    await h!.flush();

    expect(h!.active()!.timeline.elicitations.map((e) => e.requestId)).toEqual(['e1', 'e2']);
    expect(h!.active()!.timeline.elicitations.find((e) => e.requestId === 'e2')?.url).toBe('https://x');
    expect(notificationSpies().notifyElicitationRequest).toHaveBeenCalledTimes(2);

    await h!.manager.sendElicitation(key, 'e1', 'accept', { name: 'bob' });
    expect(h!.active()!.timeline.elicitations.map((e) => e.requestId)).toEqual(['e2']);
    expect(client.sentOfKind('elicitation_response.response')[0]).toMatchObject({
      requestId: 'e1',
      action: 'accept',
      content: { name: 'bob' },
    });

    client.emit(B.elicitationRequest('e3', 'Decline?', 'form', { type: 'object', properties: {} }));
    client.emit(B.elicitationRequest('e4', 'Cancel?', 'form', { type: 'object', properties: {} }));
    await h!.flush();
    await h!.manager.sendElicitation(key, 'e3', 'decline');
    await h!.manager.sendElicitation(key, 'e4', 'cancel');
    expect(client.sentOfKind('elicitation_response.response')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ requestId: 'e3', action: 'decline' }),
        expect.objectContaining({ requestId: 'e4', action: 'cancel' }),
      ]),
    );

    client.emit(B.elicitationRequest('e5', 'Elsewhere?', 'form', { type: 'object', properties: {} }));
    await h!.flush();
    expect(h!.active()!.timeline.elicitations.some((e) => e.requestId === 'e5')).toBe(true);
    client.emit(B.elicitationComplete('e5'));
    await h!.flush();
    expect(h!.active()!.timeline.elicitations.some((e) => e.requestId === 'e5')).toBe(false);
  });
});

describe('interrupt and mode', () => {
  let h: RuntimeHarness | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    h = makeRuntime();
  });

  afterEach(() => {
    h?.dispose();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('sends interrupts, switches mode, and reverts failed mode switches with a warning', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(B.channelUp('c1', 'sess-1', '/repo', 'Title'));
    await h!.flush();
    client.clearSent();

    await h!.manager.sendInterrupt(key);
    expect(client.sentOfKind('control.interrupt')).toHaveLength(1);

    await h!.manager.sendMode(key, 'plan');
    expect(h!.active()!.timeline.mode).toBe('plan');
    expect(client.sentOfKind('control.mode')).toHaveLength(1);
    expect(client.sentOfKind('control.mode')[0]).toMatchObject({ mode: 'plan' });

    client.send = vi.fn().mockRejectedValue(new Error('offline'));
    await h!.manager.sendMode(key, 'autopilot');

    const timeline = h!.active()!.timeline;
    expect(timeline.mode).toBe('plan');
    expect(timeline.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'notice', level: 'warning', text: expect.stringContaining('autopilot') }),
      ]),
    );
  });

  it('keeps an optimistic mode through an older confirm-time state snapshot (#86)', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(B.channelUp('c1', 'sess-1', '/repo', 'Title'));
    await h!.flush();

    await h!.manager.sendMode(key, 'autopilot');
    expect(h!.active()!.timeline.mode).toBe('autopilot');

    client.emit(B.stateSnapshot({ busy: false, mode: 'interactive' }));
    await h!.flush();
    expect(h!.active()!.timeline.mode).toBe('autopilot');

    client.emit(B.modeChange('autopilot'));
    client.emit(B.stateSnapshot({ busy: false, mode: 'autopilot' }));
    await h!.flush();
    expect(h!.active()!.timeline.mode).toBe('autopilot');
  });

  it('optimistically clears busy and errors a running tool on Stop, without waiting for the host echo (#77)', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(B.channelUp('c1', 'sess-1', '/repo', 'Title'));
    client.emit(B.activity(true));
    client.emit(B.toolStart('t1', 'write_file', { path: 'a.ts' }));
    await h!.flush();
    expect(h!.active()!.timeline.busy).toBe(true);
    client.clearSent();

    // Dead/slow host: the interrupt send never lands, but Stop must still free the UI immediately.
    client.send = vi.fn().mockRejectedValue(new Error('offline'));
    await h!.manager.sendInterrupt(key);

    const timeline = h!.active()!.timeline;
    expect(timeline.busy).toBe(false);
    const tool = timeline.items.find((i) => i.kind === 'tool' && i.id === 't1');
    expect(tool).toMatchObject({ kind: 'tool', status: 'error' });
  });
});

describe('voice mode control', () => {
  let h: RuntimeHarness | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    h = makeRuntime();
  });

  afterEach(() => {
    h?.dispose();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it('notifies the active live session when voice mode enters and exits', async () => {
    const { key, client } = await h!.pair('voice-1');
    client.emit(B.channelUp('voice-1', 'sess-voice', 'C:\\repo', 'Voice session'));
    await h!.flush();
    client.clearSent();

    await h!.manager.setVoiceMode(true);
    await h!.manager.setVoiceMode(false);
    await h!.flush();

    expect(client.voiceModeStates()).toEqual([true, false]);
  });

  it('does not send voice mode while the laptop is offline', async () => {
    const { client, station } = await h!.pair('voice-offline');
    stations.connectFailures = 1;
    station.drop();
    await h!.flush();
    client.clearSent();

    await h!.manager.setVoiceMode(true);
    await h!.flush();

    expect(client.voiceModeStates()).toEqual([]);
  });
});

describe('state snapshot', () => {
  let h: RuntimeHarness | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    h = makeRuntime();
  });

  afterEach(() => {
    h?.dispose();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('hydrates live busy, mode, cursor, approvals, and elicitations from a connect snapshot', async () => {
    const { key, client } = await h!.pair('c1');

    client.emit(
      B.stateSnapshot({
        busy: true,
        abortable: true,
        mode: 'plan',
        latestTurnIndex: 7,
        approvals: [
          B.approvalRequest('r1', 'write_file', {}, [
            { id: 'allow', label: 'Allow' },
            { id: 'deny', label: 'Deny' },
          ]).msg,
        ],
        elicitations: [
          B.elicitationRequest('e1', 'Pick one', 'form', { type: 'object', properties: {} }).msg,
        ],
      }),
    );
    await h!.flush();

    const timeline = h!.active()!.timeline;
    expect(h!.active()?.status).toBe('live');
    expect(timeline.busy).toBe(true);
    expect(timeline.mode).toBe('plan');
    expect(timeline.latestTurnIndex).toBe(7);
    expect(timeline.approvals).toHaveLength(1);
    expect(timeline.approvals[0].requestId).toBe('r1');
    expect(timeline.elicitations).toHaveLength(1);
    expect(timeline.elicitations[0].requestId).toBe('e1');
  });

  it('treats each snapshot as authoritative — a later snapshot retracts an approval it omits (#78)', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(B.channelUp('c1', 'sess-1', '/repo', 'Title'));

    client.emit(
      B.approvalRequest('r1', 'write_file', {}, [
        { id: 'allow', label: 'Allow' },
        { id: 'deny', label: 'Deny' },
      ]),
    );
    await h!.flush();
    expect(h!.active()!.timeline.approvals.map((a) => a.requestId)).toEqual(['r1']);

    // The CLI auto-denied r1 while the socket was gone; the reconnect snapshot no longer lists it,
    // so the now-stale banner must be retracted rather than linger forever as a zombie.
    client.emit(
      B.stateSnapshot({
        busy: false,
        abortable: false,
        mode: 'interactive',
        latestTurnIndex: 0,
        approvals: [],
        elicitations: [],
      }),
    );
    await h!.flush();
    expect(h!.active()!.timeline.approvals).toHaveLength(0);
  });
});

function assistantTexts(items: { kind: string; text?: string }[]): string[] {
  return items.filter((item) => item.kind === 'assistant').map((item) => item.text ?? '');
}

describe('stream', () => {
  let h: RuntimeHarness | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    h = makeRuntime();
  });

  afterEach(() => {
    h?.dispose();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it('folds live stream activity, assistant deltas, and inline tool status', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(B.channelUp('c1', 'sess-1', '/repo/app', 'Refactor auth'));
    await h!.flush();

    client.emit(B.activity(true));
    expect(h!.active()?.timeline.busy).toBe(true);

    client.emit(B.assistantDelta('Hel', 'm1'));
    client.emit(B.assistantDelta('lo', 'm1'));
    expect(assistantTexts(h!.active()!.timeline.items)).toEqual(['Hello']);

    client.emit(B.toolStart('t1', 'read_file', { path: 'x' }));
    client.emit(B.toolComplete('t1', 'read_file', true, 'ok'));
    const tool = h!.active()!.timeline.items.find((item) => item.kind === 'tool');
    expect(tool).toMatchObject({ id: 't1', name: 'read_file', status: 'success', resultPreview: 'ok' });

    client.emit(B.activity(false));
    expect(h!.active()?.timeline.busy).toBe(false);
  });

  it('marks inactive host activity unread and clears it when focused', async () => {
    const c1 = await h!.pair('c1');
    c1.client.emit(B.channelUp('c1', 'sess-1', '/repo/one', 'One'));
    await h!.flush();

    const c2 = await h!.pair('c2');
    c2.client.emit(B.channelUp('c2', 'sess-2', '/repo/two', 'Two'));
    await h!.flush();

    h!.manager.setActive(c2.key);
    await h!.flush();
    c1.client.emit(B.assistantDelta('new', 'm1'));
    await h!.flush();

    expect(h!.snapshot().activeId).toBe(c2.key);
    expect(h!.byKey(c1.key)?.unread).toBe(true);
    expect(h!.byKey(c2.key)?.unread).toBeFalsy();

    h!.manager.setActive(c1.key);
    await h!.flush();
    expect(h!.byKey(c1.key)?.unread).toBeFalsy();
  });

  it('coalesces a burst into one transcript write containing the final assistant text', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(B.channelUp('c1', 'sess-1', '/repo/app', 'Refactor auth'));
    await h!.flush();

    const setSpy = vi.spyOn(memoryPreferences, 'set');
    setSpy.mockClear();

    client.emit(B.assistantDelta('He', 'm1'));
    client.emit(B.assistantDelta('ll', 'm1'));
    client.emit(B.assistantDelta('o', 'm1'));
    await h!.flush();

    expect(await loadTranscript(key)).toBeNull();
    await vi.advanceTimersByTimeAsync(800);
    await h!.flush();

    const transcript = await loadTranscript(key);
    expect(assistantTexts(transcript?.items ?? [])).toEqual(['Hello']);
    const transcriptWrites = setSpy.mock.calls.filter(([arg]) => arg.key === `weft.transcript.v2.${key}`);
    expect(transcriptWrites).toHaveLength(1);
  });
});

describe('session rename synchronization', () => {
  let h: RuntimeHarness | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    h = makeRuntime();
  });

  afterEach(() => {
    h?.dispose();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('lets a changed laptop title replace a phone label and restores it when the label is cleared', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(B.channelUp('c1', 'sess-1', '/repo', 'Original laptop title'));
    await h!.flush();

    h!.manager.renameSession(key, 'Phone label');
    client.emit(B.sessionMeta('Original laptop title'));
    await h!.flush();
    expect(h!.active()?.meta).toMatchObject({
      title: 'Phone label',
      reportedTitle: 'Original laptop title',
      renamed: true,
    });

    client.emit(B.sessionMeta('Renamed on laptop'));
    await h!.flush();
    expect(h!.active()?.meta).toMatchObject({
      title: 'Renamed on laptop',
      reportedTitle: 'Renamed on laptop',
      renamed: false,
    });

    h!.manager.renameSession(key, 'Another phone label');
    h!.manager.renameSession(key, '');
    expect(h!.active()?.meta).toMatchObject({
      title: 'Renamed on laptop',
      reportedTitle: 'Renamed on laptop',
      renamed: false,
    });

    await h!.flush();
    expect((await loadSessions()).sessions.find((session) => session.key === key))
      .toMatchObject({
        title: 'Renamed on laptop',
        reportedTitle: 'Renamed on laptop',
        renamed: false,
      });
  });
});

describe('debug event log', () => {
  let h: RuntimeHarness | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    h = makeRuntime();
  });

  afterEach(() => {
    h?.dispose();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it('captures both directions, attributes senders, and persists per session', async () => {
    const { key, client } = await h!.pair('c1');
    // Pairing already dispatched outbound state/history requests (dir 'out').
    client.emit(B.channelUp('c1', 'sess-1', '/repo/app', 'Refactor auth'));
    client.emit(B.assistantDelta('Hi', 'm1'));
    await h!.flush();

    await h!.manager.sendPrompt(key, 'hello there');
    await h!.flush();

    const events = h!.active()!.events;
    const inbound = events.filter((e) => e.dir === 'in');
    const outbound = events.filter((e) => e.dir === 'out');
    expect(inbound.length).toBeGreaterThan(0);
    expect(outbound.length).toBeGreaterThan(0);

    // Inbound is attributed to Copilot; outbound to this phone (WebApp under jsdom).
    expect(inbound.every((e) => e.senderName === 'Copilot')).toBe(true);
    expect(outbound.every((e) => e.senderName === 'WebApp')).toBe(true);

    // The prompt we sent shows up as an outbound 'prompt' event carrying its text.
    const promptEvent = outbound.find((e) => e.eventType === 'prompt');
    expect(promptEvent).toBeTruthy();
    expect((promptEvent!.msg as { text?: string }).text).toBe('hello there');

    // The channel_up we received shows up as an inbound control event.
    expect(
      inbound.some((e) => e.eventType === 'control' && e.eventSubtype === 'channel_up'),
    ).toBe(true);

    // Persisted after the coalesce window; reload returns the same chain.
    await vi.advanceTimersByTimeAsync(800);
    const stored = await loadEventLog(key);
    expect(stored.length).toBe(events.length);
    expect(stored.some((e) => e.eventType === 'prompt' && e.dir === 'out')).toBe(true);
  });

  it('collapses a burst of control.heartbeats into a single row so real events survive the ring (#67, #185)', async () => {
    const { key, client } = await h!.pair('c1');
    client.emit(B.channelUp('c1', 'sess-1', '/repo/app', 'Refactor auth'));
    await h!.flush();

    const before = h!.active()!.events.length;
    // A burst of heartbeats must collapse to a single trailing row, not stack up N-deep.
    for (let i = 0; i < 20; i += 1) {
      client.emit(heartbeat(i, false));
    }
    await h!.flush();
    const after = h!.active()!.events;
    expect(after.length).toBe(before + 1);
    const heartbeats = after.filter(
      (e) => e.eventType === 'control' && e.eventSubtype === 'heartbeat',
    );
    expect(heartbeats.length).toBe(1);

    // A subsequent real event is still recorded (not collapsed into/overwritten by the heartbeat).
    client.emit(B.assistantDelta('still here', 'm9'));
    await h!.flush();
    expect(
      h!.active()!.events.some((e) => e.eventType === 'stream' && e.eventSubtype === 'assistant_delta'),
    ).toBe(true);
  });

  it('does not leak events across sessions', async () => {
    const c1 = await h!.pair('c1');
    c1.client.emit(B.channelUp('c1', 'sess-1', '/one', 'One'));
    await h!.flush();

    const c2 = await h!.pair('c2');
    c2.client.emit(B.channelUp('c2', 'sess-2', '/two', 'Two'));
    await h!.flush();

    c1.client.emit(B.assistantDelta('only-c1', 'm1'));
    await h!.flush();

    const isDelta = (e: { eventType: string; eventSubtype: string }): boolean =>
      e.eventType === 'stream' && e.eventSubtype === 'assistant_delta';
    expect(h!.byKey(c1.key)!.events.some(isDelta)).toBe(true);
    expect(h!.byKey(c2.key)!.events.some(isDelta)).toBe(false);
  });
});
