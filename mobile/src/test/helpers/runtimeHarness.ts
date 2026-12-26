// Runtime harness: a FRESH SessionRuntime (never the app singleton) wired to fake Stations.
//
//   const h = makeRuntime();
//   const { key, client } = await h.pair('s1', { title: 'Refactor auth' });
//   client.emit(B.assistantMessage('hi', 'm1'));
//   await h.flush();
//   expect(h.byKey(key)?.timeline.items).toHaveLength(1);
//   expect(client.sentOfKind('control.watch_request')).toHaveLength(1);
import { vi } from 'vitest';
import { LAUNCH_STATE, STATION_FRAME, stationLaunch, stationSessions, stationSnapshot } from '@aasis21/weft-shared';
import type { SessionSummary } from '@aasis21/weft-shared';
import { createSessionRuntime, type SessionRuntime } from '@/session/runtime/sessionRuntime';
import { sessionKey } from '@/session/model';
import type { ManagerSnapshot, SessionView } from '@/session/view';
import { stations, type FakeSessionView, type FakeStationLink } from './fakeStation';

export const LAPTOP = 'laptop-1';

export const TEST_FOLDERS = [
  { path: 'C:\\repo', name: 'repo', start: true, files: true, isDefault: true },
  { path: 'C:\\docs', name: 'docs', start: false, files: true },
];

/** A Station snapshot that only advertises device features (no sessions). */
export function offerCapabilities(capabilities: string[]): ReturnType<typeof stationSnapshot> {
  return stationSnapshot({
    stationVersion: '0.3.0', deviceName: 'Laptop', status: 'online', folders: TEST_FOLDERS, capabilities,
  });
}

export interface PairResult {
  /** The session's store key. */
  key: string;
  /** Alias of `key`, for tests written against the old channel-keyed runtime. */
  channelId: string;
  sessionId: string;
  client: FakeSessionView;
  station: FakeStationLink;
}

export interface RuntimeHarness {
  manager: SessionRuntime;
  snapshots: ManagerSnapshot[];
  snapshot(): ManagerSnapshot;
  sessions(): SessionView[];
  active(): SessionView | undefined;
  byKey(key: string): SessionView | undefined;
  init(): Promise<void>;
  /** Pair a laptop by "scanning" its QR (the channel id) and let its channel come up. */
  pairLaptop(channelId?: string): Promise<FakeStationLink>;
  /** The laptop's current link. */
  station(channelId?: string): FakeStationLink;
  /** Station's snapshot (full list) for a laptop. Lists every session added with `pair`. */
  snapshotFrom(channelId?: string, extra?: Partial<Parameters<typeof stationSnapshot>[0]>): Promise<void>;
  /**
   * List a live session on a laptop (pairing the laptop first if needed) and return its stream. A
   * session not yet on the phone is opened the way the device page does it: Resume, then Station's
   * "connected" reply. The chat that was on screen stays on screen.
   */
  pair(sessionId?: string, opts?: { title?: string; cwd?: string; laptop?: string }): Promise<PairResult>;
  /** Station drops a session from its list (it closed on the laptop). */
  unlist(sessionId: string, laptop?: string): Promise<void>;
  flush(): Promise<void>;
  dispose(): void;
}

let sessionCounter = 0;

export async function flushAsync(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(1);
  else await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

export function makeRuntime(): RuntimeHarness {
  const manager = createSessionRuntime();
  const snapshots: ManagerSnapshot[] = [];
  const unsubscribe = manager.subscribe(() => snapshots.push(manager.getSnapshot()));
  const listed = new Map<string, Map<string, Partial<SessionSummary> & { sessionId: string }>>();
  const snapshotted = new Set<string>();

  const station = (channelId = LAPTOP): FakeStationLink => {
    const link = stations.get(channelId);
    if (!link) throw new Error(`runtimeHarness: laptop "${channelId}" has no link`);
    return link;
  };

  const listOf = (channelId: string) => {
    let map = listed.get(channelId);
    if (!map) {
      map = new Map();
      listed.set(channelId, map);
    }
    return map;
  };

  const snapshotFrom = async (channelId = LAPTOP, extra: Partial<Parameters<typeof stationSnapshot>[0]> = {}) => {
    snapshotted.add(channelId);
    station(channelId).emitStation(stationSnapshot({
      stationVersion: '0.3.0',
      deviceName: 'Test laptop',
      status: 'online',
      sessions: [...listOf(channelId).values()],
      folders: TEST_FOLDERS,
      capabilities: [],
      launchPermissionMode: 'ask',
      ...extra,
    }));
    await flushAsync();
  };

  const pairLaptop = async (channelId = LAPTOP): Promise<FakeStationLink> => {
    await manager.pairLaptop(channelId);
    await flushAsync();
    return station(channelId);
  };

  return {
    manager,
    snapshots,
    snapshot: () => manager.getSnapshot(),
    sessions: () => manager.getSnapshot().sessions,
    active: () => {
      const snap = manager.getSnapshot();
      return snap.sessions.find((s) => s.meta.key === snap.activeId);
    },
    byKey: (key) => manager.getSnapshot().sessions.find((s) => s.meta.key === key),
    init: async () => {
      await manager.init();
      await flushAsync();
    },
    pairLaptop,
    station,
    snapshotFrom,
    async pair(sessionId, opts = {}) {
      const laptop = opts.laptop ?? LAPTOP;
      const id = sessionId ?? `session-${(sessionCounter += 1)}`;
      if (!manager.getSnapshot().devices.some((d) => d.channelId === laptop)) await pairLaptop(laptop);
      listOf(laptop).set(id, { sessionId: id, title: opts.title ?? '', cwd: opts.cwd ?? '' });
      if (!snapshotted.has(laptop)) await snapshotFrom(laptop);
      else {
        station(laptop).emitStation(stationSessions([...listOf(laptop).values()]));
        await flushAsync();
      }
      const key = sessionKey(laptop, id);
      if (!manager.getSnapshot().sessions.some((s) => s.meta.key === key)) {
        const previouslyActive = manager.getSnapshot().activeId;
        const opened = manager.resumeSession(laptop, { sessionId: id, title: opts.title ?? null, cwd: opts.cwd ?? null });
        await flushAsync();
        const resume = station(laptop).stationFrames(STATION_FRAME.RESUME).at(-1);
        if (resume) {
          station(laptop).emitStation(stationLaunch({
            requestId: String(resume.requestId), state: LAUNCH_STATE.CONNECTED, sessionId: id,
          }));
        }
        await opened;
        if (previouslyActive) manager.setActive(previouslyActive);
        await flushAsync();
      }
      return { key, channelId: key, sessionId: id, client: station(laptop).session(id), station: station(laptop) };
    },
    async unlist(sessionId, laptop = LAPTOP) {
      listOf(laptop).delete(sessionId);
      station(laptop).emitStation(stationSessions([...listOf(laptop).values()]));
      await flushAsync();
    },
    flush: flushAsync,
    dispose: () => {
      unsubscribe();
      manager.dispose();
    },
  };
}
