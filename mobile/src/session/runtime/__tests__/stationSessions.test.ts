import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ATTENTION_CAPABILITY,
  channelDown,
  channelUp,
  sessionStatus,
  DENIAL_REASON,
  SESSION_FILES_CAPABILITY,
  LAUNCH_STATE,
  STATION_FRAME,
  STATION_STATUS,
  STATION_TIMING,
  stationDenied,
  stationLaunch,
  stationSessions,
  stationStatus,
  watchState,
  WATCH_COOLDOWN_MS,
} from '@aasis21/weft-shared';
import { upsertDevice } from '@/lib/devices';
import { OFFLINE_AFTER_MS } from '@/lib/stationClient';
import { createDemoBus } from '@/lib/demoStation';
import { loadSessions, upsertSession } from '@/lib/sessions';
import { saveTranscript } from '@/lib/transcripts';
import { fakeStationPairing, stations, weftClientMock } from '@/test/helpers/fakeStation';
import { LAPTOP, makeRuntime, type RuntimeHarness } from '@/test/helpers/runtimeHarness';
import { notificationSpies } from '@/test/helpers/mockNotifications';
import * as B from '@/test/helpers/builders';

describe('session runtime over the Station channel', () => {
  let h: RuntimeHarness;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-20T10:00:00Z'));
    h = makeRuntime();
  });

  afterEach(() => {
    h.dispose();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  describe('pairing and the session list', () => {
    it('pairs once, says hello, and lists every live session from the snapshot', async () => {
      const station = await h.pairLaptop();
      expect(station.stationFrames(STATION_FRAME.HELLO)).toHaveLength(1);

      const a = await h.pair('s-a', { title: 'Fix login', cwd: 'C:\\repo' });
      const b = await h.pair('s-b', { title: 'Write docs', cwd: 'C:\\docs' });

      const device = h.snapshot().devices[0]!;
      expect(device).toMatchObject({ channelId: LAPTOP, connected: true, name: 'Test laptop', appVersion: '0.3.0' });
      expect(device.folders?.map((f) => f.path)).toEqual(['C:\\repo', 'C:\\docs']);
      expect(h.byKey(a.key)).toMatchObject({ status: 'live', meta: { title: 'Fix login', cwd: 'C:\\repo', sessionId: 's-a' } });
      expect(h.byKey(b.key)?.status).toBe('live');
      expect(h.snapshot().activeId).toBe(a.key);

      // The chat on screen streams everything; the other session only sends summaries once it has
      // left the screen (opening it briefly showed it, and leaving a chat keeps detail for a moment).
      await vi.advanceTimersByTimeAsync(WATCH_COOLDOWN_MS);
      expect(a.client.sentOfKind('control.watch_request').at(-1)).toMatchObject({ level: 'detail' });
      expect(a.client.sentOfKind('control.catch_up_request')).toHaveLength(1);
      expect(b.client.sentOfKind('control.watch_request').at(-1)).toMatchObject({ level: 'compact' });

      const saved = await loadSessions();
      expect(saved.sessions.map((s) => s.key).sort()).toEqual([a.key, b.key].sort());
    });

    it('routes each session stream to its own card only', async () => {
      const a = await h.pair('s-a');
      const b = await h.pair('s-b');

      a.client.emit(B.assistantMessage('only for a', 'm1'));
      h.station().emitSession('unknown', B.assistantMessage('nobody', 'm2'));
      await h.flush();

      expect(h.byKey(a.key)?.timeline.items.map((i) => i.kind === 'assistant' && i.text)).toEqual(['only for a']);
      expect(h.byKey(b.key)?.timeline.items).toHaveLength(0);
      expect(h.sessions()).toHaveLength(2);
    });

    it('marks a session closed when Station stops listing it, and brings it back when it returns', async () => {
      const a = await h.pair('s-a');
      await h.unlist('s-a');
      expect(h.byKey(a.key)).toMatchObject({ status: 'ended' });
      expect(notificationSpies().notifySessionEnded).toHaveBeenCalledTimes(1);
      expect((await loadSessions()).sessions[0]?.endedAt).toEqual(expect.any(Number));

      a.client.clearSent();
      await h.pair('s-a');
      expect(h.byKey(a.key)?.status).toBe('live');
      expect(a.client.sentOfKind('control.watch_request')).toHaveLength(1);
      expect((await loadSessions()).sessions[0]?.endedAt).toBeUndefined();
    });

    it('sweeps old closed sessions only once the laptop has listed what still runs', async () => {
      const longAgo = Date.now() - 3 * 24 * 60 * 60_000;
      await upsertDevice({ ...fakeStationPairing(LAPTOP), name: 'Desk', savedAt: 1 });
      await upsertSession({ key: `${LAPTOP}:s-a`, deviceChannelId: LAPTOP, sessionId: 's-a', title: 'A', cwd: null, addedAt: 2, endedAt: longAgo });
      await upsertSession({ key: `${LAPTOP}:s-b`, deviceChannelId: LAPTOP, sessionId: 's-b', title: 'B', cwd: null, addedAt: 1, endedAt: longAgo });

      await h.init();
      expect(h.sessions()).toHaveLength(2);

      await h.pair('s-a');
      await h.flush();
      expect(h.byKey(`${LAPTOP}:s-a`)?.status).toBe('live');
      expect(h.byKey(`${LAPTOP}:s-b`)).toBeUndefined();
      const saved = (await loadSessions()).sessions;
      expect(saved.map((s) => s.key)).toEqual([`${LAPTOP}:s-a`]);
      expect(saved[0]?.endedAt).toBeUndefined();
    });

    it('shows a session that died without a goodbye as closed, with Resume', async () => {
      const a = await h.pair('s-a');
      a.client.emit(channelDown('Copilot exited.'));
      await h.flush();
      expect(h.byKey(a.key)).toMatchObject({ status: 'ended' });
      await h.unlist('s-a');
      expect(notificationSpies().notifySessionEnded).toHaveBeenCalledTimes(1);

      const resumesBefore = h.station().stationFrames(STATION_FRAME.RESUME).length;
      const resumed = h.manager.resumeClosedSession(a.key);
      await h.flush();
      expect(h.station().stationFrames(STATION_FRAME.RESUME).slice(resumesBefore)).toMatchObject([{ sessionId: 's-a' }]);
      void resumed;
    });

    it('applies the summary Station sends for a listed session', async () => {
      const a = await h.pair('s-a', { title: 'First title' });
      h.station().emitStation(stationSessions([{
        sessionId: 's-a', title: 'Renamed on laptop', cwd: 'C:\\repo', busy: true, pendingApprovals: 2, pendingForms: 1,
      }]));
      await h.flush();

      expect(h.byKey(a.key)).toMatchObject({ meta: { title: 'Renamed on laptop', cwd: 'C:\\repo' }, needsAttention: 3 });
      expect(h.byKey(a.key)?.timeline.busy).toBe(true);
    });

    it('keeps laptop sessions out of the drawer until opened from the device page, then shows them live', async () => {
      await h.pairLaptop();
      await h.snapshotFrom(LAPTOP, { sessions: [{ sessionId: 's-a', title: 'Fix login', cwd: 'C:\\repo' }] });
      h.station().emitStation(stationSessions([
        { sessionId: 's-a', title: 'Fix login', cwd: 'C:\\repo' },
        { sessionId: 's-b', title: 'Started on the laptop', cwd: 'C:\\repo' },
      ]));
      await h.flush();
      expect(h.sessions()).toHaveLength(0);

      const opened = h.manager.resumeSession(LAPTOP, { sessionId: 's-a', title: 'Fix login', cwd: 'C:\\repo' });
      await h.flush();
      const resume = h.station().stationFrames(STATION_FRAME.RESUME)[0]!;
      h.station().emitStation(stationLaunch({ requestId: String(resume.requestId), state: LAUNCH_STATE.CONNECTED, sessionId: 's-a' }));
      await expect(opened).resolves.toEqual({ ok: true, sessionKey: `${LAPTOP}:s-a` });
      await h.flush();

      expect(h.sessions().map((s) => s.meta.sessionId)).toEqual(['s-a']);
      expect(h.byKey(`${LAPTOP}:s-a`)?.status).toBe('live');
    });
  });

  describe('laptop reachability', () => {
    it('reads "Reconnecting…" through a brief drop and never offline when it comes back quickly', async () => {
      const a = await h.pair('s-a');
      const seen: string[] = [];
      const unsubscribe = h.manager.subscribe(() => {
        const device = h.snapshot().devices[0];
        if (device?.reachability) seen.push(device.reachability);
        if (h.byKey(a.key)?.status === 'offline') seen.push('session-offline');
      });
      stations.connectFailures = 2;
      h.station().drop();
      await h.flush();
      expect(h.snapshot().devices[0]).toMatchObject({ connected: false, reachability: 'reconnecting' });
      expect(h.byKey(a.key)?.status).toBe('connecting');

      await vi.advanceTimersByTimeAsync(5_000);
      await h.snapshotFrom();
      unsubscribe();
      expect(h.snapshot().devices[0]?.reachability).toBe('online');
      expect(h.byKey(a.key)?.status).toBe('live');
      expect(seen).not.toContain('offline');
      expect(seen).not.toContain('session-offline');
    });

    it('reads offline after OFFLINE_AFTER_MS without a proven link, and Retry shows Connecting then redials', async () => {
      const a = await h.pair('s-a');
      stations.connectFailures = 100;
      h.station().drop();
      await h.flush();
      await vi.advanceTimersByTimeAsync(OFFLINE_AFTER_MS - 1_000);
      expect(h.snapshot().devices[0]?.reachability).toBe('reconnecting');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.snapshot().devices[0]?.reachability).toBe('offline');
      expect(h.byKey(a.key)).toMatchObject({ status: 'offline', error: 'Laptop offline' });

      const links = stations.forChannel(LAPTOP).length;
      stations.connectFailures = 0;
      h.manager.connectDevice(LAPTOP);
      expect(h.snapshot().devices[0]).toMatchObject({ reachability: 'connecting' });
      expect(h.byKey(a.key)?.status).toBe('connecting');
      await h.flush();
      expect(stations.forChannel(LAPTOP)).toHaveLength(links + 1);
      await h.snapshotFrom();
      expect(h.snapshot().devices[0]?.reachability).toBe('online');
    });

    it('reads offline again at once when the retry the user asked for fails', async () => {
      await h.pair('s-a');
      stations.connectFailures = 100;
      h.station().drop();
      await h.flush();
      await vi.advanceTimersByTimeAsync(OFFLINE_AFTER_MS);
      h.manager.connectDevice(LAPTOP);
      expect(h.snapshot().devices[0]?.reachability).toBe('connecting');
      await h.flush();
      expect(h.snapshot().devices[0]?.reachability).toBe('offline');
    });

    it('says the phone has no internet when the phone itself is offline', async () => {
      await h.init();
      await h.pair('s-a');
      window.dispatchEvent(new Event('offline'));
      expect(h.snapshot().devices[0]?.phoneOffline).toBe(true);
      window.dispatchEvent(new Event('online'));
      expect(h.snapshot().devices[0]?.phoneOffline).toBeUndefined();
    });

    it('keeps the last shown state for a few seconds after returning from the background', async () => {
      await h.init();
      await h.pair('s-a');
      window.dispatchEvent(new Event('pagehide'));
      stations.connectFailures = 100;
      h.station().drop();
      await h.flush();
      await vi.advanceTimersByTimeAsync(OFFLINE_AFTER_MS * 2);
      expect(h.snapshot().devices[0]?.reachability).toBe('reconnecting');

      window.dispatchEvent(new Event('pageshow'));
      await vi.advanceTimersByTimeAsync(4_000);
      expect(h.snapshot().devices[0]?.reachability).toBe('reconnecting');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.snapshot().devices[0]?.reachability).toBe('offline');
    });

    it('reconnects cheaply: only the open chat asks for state and catch-up, once each', async () => {
      const ids = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'];
      for (const id of ids) await h.pair(id);
      h.manager.setActive(`${LAPTOP}:s1`);
      h.station().drop();
      await h.flush();
      const link = h.station();
      await h.snapshotFrom();
      for (const id of ids) link.session(id).emit(channelUp('/repo', id, [ATTENTION_CAPABILITY]));
      for (const id of ids) {
        link.session(id).emit(sessionStatus({ busy: false, epoch: 'e', cursor: 9, pendingApprovals: 0, pendingForms: 0 }));
      }
      await h.flush();

      expect(link.session('s1').sentOfKind('control.state_request')).toHaveLength(1);
      expect(link.session('s1').sentOfKind('control.catch_up_request')).toHaveLength(1);
      for (const id of ids.slice(1)) {
        expect(link.session(id).sentOfKind('control.state_request')).toHaveLength(0);
        expect(link.session(id).sentOfKind('control.catch_up_request')).toHaveLength(0);
        expect(link.session(id).sentOfKind('control.watch_request').at(-1)).toMatchObject({ level: 'compact' });
      }
    });

    it('still alerts for an approval in a background session after a reconnect', async () => {
      await h.pair('s1');
      const b = await h.pair('s2');
      h.manager.setActive(`${LAPTOP}:s1`);
      h.station().drop();
      await h.flush();
      await h.snapshotFrom();
      h.station().session('s2').emit(sessionStatus({ busy: true, epoch: 'e', cursor: 3, pendingApprovals: 1, pendingForms: 0 }));
      await h.flush();
      expect(h.byKey(b.key)?.needsAttention).toBe(1);
      expect(notificationSpies().notifyWaitingOnYou).toHaveBeenCalledWith('approval', `${b.key}:approvals:1`);
    });

    it('renders a burst of frames once: the screens get one coalesced notification', async () => {
      const a = await h.pair('s-a');
      const view = vi.fn();
      const stop = h.manager.subscribeView(view);
      for (let i = 0; i < 50; i += 1) a.client.emit(B.assistantMessage(`delta ${i}`, `m${i}`));
      expect(view).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(40);
      expect(view).toHaveBeenCalledTimes(1);
      stop();
    });
    it('keeps the view of every session it did not touch, so one busy stream does not rebuild them all', async () => {
      const a = await h.pair('s-a');
      const b = await h.pair('s-b');
      const before = h.byKey(b.key);
      a.client.emit(B.assistantMessage('streaming', 'm1'));
      await h.flush();
      expect(h.byKey(b.key)).toBe(before);
      expect(h.byKey(a.key)).not.toBe(before);
    });

    it('takes sessions offline with the Station status wording, then back up on the next snapshot', async () => {
      const a = await h.pair('s-a');
      h.station().emitStation(stationStatus(STATION_STATUS.WAITING_NETWORK));
      stations.connectFailures = 1;
      h.station().drop();
      await h.flush();

      expect(h.snapshot().devices[0]).toMatchObject({ connected: false, stationStatus: STATION_STATUS.WAITING_NETWORK });
      expect(h.byKey(a.key)).toMatchObject({ status: 'offline', error: 'Laptop has no internet' });

      // Redialled, but Station is ready for the phone only once its snapshot is out.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(h.snapshot().devices[0]).toMatchObject({ connected: false, connecting: true });

      await h.snapshotFrom();
      expect(h.snapshot().devices[0]?.connected).toBe(true);
      expect(h.byKey(a.key)).toMatchObject({ status: 'live' });
    });

    it('gives a session missing from a reconnect snapshot time to redial before calling it closed', async () => {
      const a = await h.pair('s-a');
      const b = await h.pair('s-b');
      const onlyA = { sessions: [{ sessionId: 's-a', title: '', cwd: '' }] };

      h.station().drop();
      await h.flush();
      await h.snapshotFrom(LAPTOP, onlyA);
      expect(h.byKey(a.key)?.status).toBe('live');
      expect(h.byKey(b.key)?.status).toBe('connecting');
      await h.snapshotFrom();
      expect(h.byKey(b.key)?.status).toBe('live');

      h.station().drop();
      await h.flush();
      await h.snapshotFrom(LAPTOP, onlyA);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(h.byKey(b.key)?.status).toBe('connecting');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.byKey(b.key)?.status).toBe('ended');
      expect(notificationSpies().notifySessionEnded).not.toHaveBeenCalled();
    });

    it('queues a prompt typed while the laptop is offline and sends it once it is back', async () => {
      const a = await h.pair('s-a');
      stations.connectFailures = 1;
      h.station().drop();
      await h.flush();

      await h.manager.sendPrompt(a.key, 'run the tests');
      expect(h.byKey(a.key)?.timeline.items.at(-1)).toMatchObject({ text: 'run the tests', failed: true });

      await vi.advanceTimersByTimeAsync(2_000);
      await h.snapshotFrom();
      const resent = h.station().session('s-a').sentOfKind('prompt.prompt');
      expect(resent).toEqual([expect.objectContaining({ text: 'run the tests' })]);
      expect(h.byKey(a.key)?.timeline.items.at(-1)).not.toHaveProperty('failed');
    });

    it('restores saved sessions on restart and reconnects every paired laptop', async () => {
      await upsertDevice({ ...fakeStationPairing(LAPTOP), name: 'Desk', savedAt: 1 });
      await upsertSession({ key: `${LAPTOP}:s-a`, deviceChannelId: LAPTOP, sessionId: 's-a', title: 'Alpha', cwd: null, addedAt: 1 });
      await upsertSession({ key: `${LAPTOP}:s-b`, deviceChannelId: LAPTOP, sessionId: 's-b', title: 'Beta', cwd: null, addedAt: 2 });
      await saveTranscript(`${LAPTOP}:s-a`, {
        items: [{ kind: 'assistant', id: 'old', text: 'from before', ts: 1 }],
        mode: 'interactive', cwd: null, title: 'Alpha', history: [], historyCursor: null,
        historyHasMore: false, latestTurnIndex: null,
      } as never);

      await h.init();
      expect(h.byKey(`${LAPTOP}:s-a`)?.timeline.items).toHaveLength(1);
      expect(h.byKey(`${LAPTOP}:s-a`)?.status).toBe('connecting');
      expect(stations.get(LAPTOP)?.stationFrames(STATION_FRAME.HELLO)).toHaveLength(1);

      await h.pair('s-a');
      expect(h.byKey(`${LAPTOP}:s-a`)?.status).toBe('live');
      // A session missing from the first snapshot may still be redialling the restarted Station.
      expect(h.byKey(`${LAPTOP}:s-b`)?.status).toBe('connecting');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.byKey(`${LAPTOP}:s-b`)?.status).toBe('ended');
    });
  });

  describe('starting and resuming sessions', () => {
    it('starts Copilot in an allowed folder and opens the new session once it connects', async () => {
      await h.pair('s-a');
      const launched = h.manager.startSession(LAPTOP, { folder: 'C:\\repo', prompt: 'Summarize', permissionMode: 'allow-all' });
      await h.flush();
      const start = h.station().stationFrames(STATION_FRAME.START)[0]!;
      expect(start).toMatchObject({ folder: 'C:\\repo', prompt: 'Summarize', permissionMode: 'allow-all' });

      h.station().emitStation(stationLaunch({ requestId: String(start.requestId), state: LAUNCH_STATE.LAUNCHING }));
      h.station().emitStation(stationLaunch({ requestId: String(start.requestId), state: LAUNCH_STATE.CONNECTED, sessionId: 's-new' }));
      await expect(launched).resolves.toEqual({ ok: true, sessionKey: `${LAPTOP}:s-new` });
      expect(h.snapshot().activeId).toBe(`${LAPTOP}:s-new`);
      expect(h.active()?.meta.title).toBe('repo');

      // A list computed just before the launch must not end the brand-new session.
      h.station().emitStation(stationSessions([{ sessionId: 's-a' }]));
      await h.flush();
      expect(h.active()?.status).not.toBe('ended');
      await h.pair('s-new', { title: 'Summarize the repo' });
      expect(h.active()).toMatchObject({ status: 'live', meta: { title: 'Summarize the repo' } });
    });

    it('finishes a launch whose result is resent after a reconnect, and ignores repeats', async () => {
      await h.pair('s-a');
      const launched = h.manager.startSession(LAPTOP, { folder: 'C:\\repo' });
      await h.flush();
      const requestId = String(h.station().stationFrames(STATION_FRAME.START)[0]!.requestId);

      h.station().drop();
      await h.flush();
      await h.snapshotFrom();
      const connected = stationLaunch({ requestId, state: LAUNCH_STATE.CONNECTED, sessionId: 's-new' });
      h.station().emitStation(connected);
      await expect(launched).resolves.toEqual({ ok: true, sessionKey: `${LAPTOP}:s-new` });

      h.manager.setActive(`${LAPTOP}:s-a`);
      h.station().emitStation(connected);
      h.station().emitStation(stationLaunch({ requestId, state: LAUNCH_STATE.FAILED, message: 'late' }));
      await h.flush();
      expect(h.sessions().filter((s) => s.meta.sessionId === 's-new')).toHaveLength(1);
      expect(h.snapshot().activeId).toBe(`${LAPTOP}:s-a`);
    });
    it('reports a failed launch with its message', async () => {
      await h.pairLaptop();
      await h.snapshotFrom();
      const launched = h.manager.startSession(LAPTOP, { folder: 'C:\\repo' });
      await h.flush();
      const start = h.station().stationFrames(STATION_FRAME.START)[0]!;
      h.station().emitStation(stationLaunch({
        requestId: String(start.requestId), state: LAUNCH_STATE.FAILED, reason: 'extensions',
        message: 'Copilot started without loading extensions.',
      }));

      await expect(launched).resolves.toEqual({ ok: false, message: 'Copilot started without loading extensions.' });
      expect(h.sessions()).toHaveLength(0);
    });

    it('explains a policy denial in plain words', async () => {
      const a = await h.pair('s-a');
      const launched = h.manager.startSession(LAPTOP, { folder: 'C:\\secret' });
      await h.flush();
      const start = h.station().stationFrames(STATION_FRAME.START)[0]!;
      h.station().emitStation(stationDenied({ request: 'start', reason: DENIAL_REASON.FOLDER_NOT_ALLOWED, requestId: String(start.requestId) }));
      await expect(launched).resolves.toEqual({
        ok: false, message: "Not allowed on this laptop: folder not in Weft's allowed folders",
      });

      h.station().emitStation(stationDenied({ request: 'workspace_request', reason: DENIAL_REASON.FILES_NOT_ALLOWED, sessionId: 's-a' }));
      const terminal = h.manager.terminal(LAPTOP);
      h.station().emitStation(stationDenied({ request: 'terminal', reason: DENIAL_REASON.TERMINAL_DISABLED }));
      await h.flush();
      expect(h.byKey(a.key)?.timeline.items.at(-1)).toMatchObject({
        kind: 'notice', text: 'Not allowed on this laptop: file sharing is off for this folder',
      });
      expect(terminal.getSnapshot().error).toBe('Not allowed on this laptop: the terminal is turned off');
    });

    it('resumes a session that closed on the laptop from its own screen', async () => {
      const a = await h.pair('s-a');
      await h.unlist('s-a');
      const resumesBefore = h.station().stationFrames(STATION_FRAME.RESUME).length;
      const resumed = h.manager.resumeClosedSession(a.key);
      await h.flush();
      const resume = h.station().stationFrames(STATION_FRAME.RESUME)[resumesBefore]!;
      expect(resume).toMatchObject({ sessionId: 's-a' });
      expect(h.byKey(a.key)?.launch).toMatchObject({ state: 'launching' });

      h.station().emitStation(stationLaunch({ requestId: String(resume.requestId), state: LAUNCH_STATE.TIMEOUT }));
      await resumed;
      expect(h.byKey(a.key)?.launch).toMatchObject({ state: 'failed', message: expect.stringMatching(/did not start/) });

      const again = h.manager.resumeClosedSession(a.key);
      await h.flush();
      const retry = h.station().stationFrames(STATION_FRAME.RESUME)[resumesBefore + 1]!;
      h.station().emitStation(stationLaunch({ requestId: String(retry.requestId), state: LAUNCH_STATE.CONNECTED, sessionId: 's-a' }));
      await again;
      await h.pair('s-a');
      expect(h.byKey(a.key)).toMatchObject({ status: 'live' });
      expect(h.byKey(a.key)?.launch).toBeUndefined();
    });

    it('opens an already live session instead of resuming it again', async () => {
      const a = await h.pair('s-a');
      await h.pair('s-b');
      h.manager.setActive(`${LAPTOP}:s-b`);
      const resumesBefore = h.station().stationFrames(STATION_FRAME.RESUME).length;

      await expect(h.manager.resumeSession(LAPTOP, { sessionId: 's-a' })).resolves.toEqual({ ok: true, sessionKey: a.key });
      expect(h.snapshot().activeId).toBe(a.key);
      expect(h.station().stationFrames(STATION_FRAME.RESUME)).toHaveLength(resumesBefore);
    });
  });

  describe('session housekeeping', () => {
    it('keeps a removed session hidden while the laptop still lists it', async () => {
      const a = await h.pair('s-a');
      await h.pair('s-b');
      await h.manager.remove(a.key);
      expect(h.byKey(a.key)).toBeUndefined();
      expect(a.client.sentOfKind('control.watch_request').at(-1)).toMatchObject({ level: 'off' });

      await h.pair('s-b');
      expect(h.byKey(a.key)).toBeUndefined();

      await h.unlist('s-a');
      await h.snapshotFrom();
      await h.pair('s-a');
      expect(h.byKey(a.key)?.status).toBe('live');
    });

    it('archives a session (no streaming) until it is opened again', async () => {
      const a = await h.pair('s-a');
      await h.pair('s-b');
      h.manager.archive(a.key);
      await h.flush();
      expect(h.byKey(a.key)?.archived).toBe(true);
      expect(a.client.sentOfKind('control.watch_request').at(-1)).toMatchObject({ level: 'off' });

      h.manager.setActive(a.key);
      await h.flush();
      expect(h.byKey(a.key)?.archived).toBeUndefined();
      expect(a.client.sentOfKind('control.watch_request').at(-1)).toMatchObject({ level: 'detail' });
    });

    it('forgets a laptop: tells its Station, closes the channel and drops its sessions', async () => {
      await h.pair('s-a');
      const station = h.station();
      await h.manager.forgetDevice(LAPTOP);

      expect(station.sentOfKind('control.forget_device')).toHaveLength(1);
      expect(station.closed).toBe(true);
      expect(h.sessions()).toHaveLength(0);
      expect(h.snapshot().devices).toHaveLength(0);
    });

    it('refuses an eleventh laptop', async () => {
      for (let i = 0; i < 10; i += 1) await h.pairLaptop(`laptop-${i}`);
      await expect(h.manager.pairLaptop('laptop-10')).rejects.toThrow(/10 laptops/);
    });
  });

  it('alerts for approvals waiting in a session that is not on screen', async () => {
    await h.pair('s-a');
    const b = await h.pair('s-b');
    b.client.emit(B.sessionStatus({ busy: true, epoch: 'e', cursor: 1, pendingApprovals: 1, pendingForms: 0 }));
    await h.flush();

    expect(notificationSpies().notifyWaitingOnYou).toHaveBeenCalledWith('approval', expect.any(String));
    expect(h.byKey(b.key)?.needsAttention).toBe(1);
  });

  describe('watching sessions', () => {
    const watchLevels = (link: ReturnType<RuntimeHarness['station']>, sessionId: string) =>
      link.session(sessionId).sentOfKind('control.watch_request').map((w) => w.level);

    it('asks every listed session to stream after each snapshot, and keeps removed ones silent', async () => {
      await h.pair('s-a');
      await h.pair('s-b');
      const c = await h.pair('s-c');
      await h.manager.remove(c.key);

      h.station().drop();
      await h.flush();
      await h.snapshotFrom();
      const link = h.station();
      expect(watchLevels(link, 's-a')).toEqual(['detail']);
      expect(watchLevels(link, 's-b')).toEqual(['compact']);
      expect(watchLevels(link, 's-c')).toEqual(['off']);

      // Station resends its snapshot when it rebinds without the phone redialling.
      link.session('s-b').clearSent();
      await h.snapshotFrom();
      expect(watchLevels(link, 's-b')).toEqual(['compact']);
    });

    it('drops every session to compact in the background and renews watches every five minutes', async () => {
      await h.init();
      const a = await h.pair('s-a');
      const b = await h.pair('s-b');
      await vi.advanceTimersByTimeAsync(WATCH_COOLDOWN_MS);
      a.client.clearSent();
      b.client.clearSent();
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      await h.flush();

      expect(watchLevels(h.station(), 's-a')).toEqual(['compact']);
      expect(watchLevels(h.station(), 's-b')).toEqual(['compact']);

      await vi.advanceTimersByTimeAsync(STATION_TIMING.WATCH_RENEW_MS - 1_000);
      expect(watchLevels(h.station(), 's-a')).toHaveLength(1);
      expect(watchLevels(h.station(), 's-b')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(watchLevels(h.station(), 's-a')).toEqual(['compact', 'compact']);
      expect(watchLevels(h.station(), 's-b')).toEqual(['compact', 'compact']);
      expect(a.client.sentOfKind('control.watch_request').at(-1)?.leaseMs).toBeGreaterThan(STATION_TIMING.WATCH_RENEW_MS);

      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      await h.flush();
      expect(watchLevels(h.station(), 's-a').at(-1)).toBe('detail');
      expect(watchLevels(h.station(), 's-b').at(-1)).toBe('compact');
      void b;
    });

    it('asks detail for 2 minutes renewed every 45 s, compact for 15 minutes, and follows a shorter grant', async () => {
      const a = await h.pair('s-a');
      const b = await h.pair('s-b');
      await vi.advanceTimersByTimeAsync(WATCH_COOLDOWN_MS);
      const watches = (client: typeof a.client) => client.sentOfKind('control.watch_request');
      expect(watches(a.client).at(-1)).toMatchObject({ level: 'detail', leaseMs: 120_000 });
      expect(watches(b.client).at(-1)).toMatchObject({ level: 'compact', leaseMs: 900_000 });
      const compact = watches(b.client).at(-1)!;
      a.client.clearSent();
      b.client.clearSent();

      await vi.advanceTimersByTimeAsync(45_000);
      expect(watches(a.client)).toHaveLength(1);
      expect(watches(b.client)).toHaveLength(0);

      b.client.emit(watchState(String(compact.watchId), 'compact', 30_000));
      await h.flush();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(watches(b.client)).toHaveLength(1);
    });
  });
  describe('demo', () => {
    it('runs the in-app demo laptop over the real Station protocol', async () => {
      const real = await vi.importActual<typeof import('@/lib/weftClient')>('@/lib/weftClient');
      vi.spyOn(weftClientMock, 'pairStation').mockImplementation(real.pairStation as never);
      // The demo pairs and streams with real crypto and real delays, so it runs on real time.
      vi.useRealTimers();
      await h.init();
      const channelId = await h.manager.addDemo();
      const demo = await vi.waitFor(() => {
        const session = h.sessions().find((s) => s.meta.deviceChannelId === channelId);
        if (session?.status !== 'live') throw new Error('demo session not live yet');
        return session;
      }, { timeout: 4_000, interval: 20 });
      expect(h.snapshot().devices.find((d) => d.channelId === channelId)).toMatchObject({ connected: true, demo: true });
      await vi.waitFor(() => {
        if (!h.byKey(demo.meta.key)?.workspaceCapabilities?.includes(SESSION_FILES_CAPABILITY)) throw new Error('no Files yet');
      }, { timeout: 4_000, interval: 20 });

      await h.manager.sendPrompt(demo.meta.key, 'Show me around');
      await vi.waitFor(() => {
        if (!h.byKey(demo.meta.key)?.timeline.items.some((item) => item.kind === 'assistant')) throw new Error('no reply yet');
      }, { timeout: 10_000, interval: 50 });

      await h.manager.forgetDevice(channelId);
      expect(h.sessions().some((s) => s.meta.deviceChannelId === channelId)).toBe(false);
    }, 20_000);

    it('delivers demo messages in publish order even if the browser runs timers out of order', async () => {
      const pending: Array<() => void> = [];
      const bus = createDemoBus((run) => pending.push(run));
      const laptop = bus();
      const phone = bus();
      const received: string[] = [];
      phone.subscribe('session', (envelope) => { received.push(String(envelope.iv)); });
      laptop.subscribe('session', () => { received.push('echo'); });

      await laptop.publish('session', { iv: 'first', ct: '', ts: 1 } as never);
      await laptop.publish('session', { iv: 'second', ct: '', ts: 2 } as never);
      // Each delivery is not its own timer, so a browser cannot reorder them.
      expect(pending).toHaveLength(1);
      for (const run of pending.reverse()) run();
      expect(received).toEqual(['first', 'second']);
    });
  });
});
