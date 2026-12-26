import {
  EVENT_TYPE,
  LAUNCH_STATE,
  SESSION_FILES_CAPABILITY,
  STATION_FRAME,
  STATION_STATUS,
  STATION_TIMING,
  SUBTYPE,
  WATCH_COOLDOWN_MS,
  approvalDecision,
  catchUpRequest,
  elicitationResponse,
  forgetDevice as forgetDeviceMessage,
  interrupt,
  invokeCommand,
  modeChange,
  modelSet,
  parsePairingPayload,
  prompt,
  stateRequest,
  stationResume,
  stationStart,
  voiceMode,
  watchRequest,
} from '@aasis21/weft-shared';
import type {
  CatchUpPageMsg,
  EventEnvelope,
  PromptAttachment,
  PromptDelivery,
  SessionListSort,
  SessionMode,
  SessionSummary,
  SpawnMode,
  StateSnapshotMsg,
  StationDeniedFrame,
  StationFrame,
  StationLaunchFrame,
  StationStatus,
  WatchLevel,
  WorkspaceCommand,
  WorkspaceData,
} from '@aasis21/weft-shared';
import { App } from '@capacitor/app';
import { connectStation, getSenderName, pairStation, type StationLink } from '@/lib/weftClient';
import { OFFLINE_AFTER_MS, StationClient, type SessionChannel, type StationConnection } from '@/lib/stationClient';
import {
  loadDevices,
  patchDevice,
  removeDevice,
  setDefaultDevice as persistDefaultDevice,
  upsertDevice,
  type RegisteredDevice,
} from '@/lib/devices';
import {
  forgetDismissals,
  loadSessions,
  patchSession,
  removeSessions,
  setLastActiveSession,
  upsertSession,
  type SavedSession,
  type SavedSessionPatch,
} from '@/lib/sessions';
import { allowTranscriptWrites, clearTranscript, discardTranscriptWrites, loadTranscript, saveTranscript } from '@/lib/transcripts';
import { clearEventLog, loadEventLog, saveEventLog, toDebugEvent } from '@/lib/eventLog';
import { migrateStorageSchema, sweepStorage } from '@/lib/storageJanitor';
import { restoreTimeline, toPersisted, type PersistedTimeline } from '@/lib/timeline';
import { creativeName } from '@/lib/sessionNames';
import { DEMO_LAPTOP_NAME, startDemoStation } from '@/lib/demoStation';
import { notifyApprovalRequest, notifyElicitationRequest, notifySessionEnded, notifyWaitingOnYou } from '@/lib/notifications';
import { makeStore, type AppStore } from '@/app/store';
import { emptySession, sessionKey, type DeviceReachability, type DeviceState, type Session, type SessionMeta } from '@/session/model';
import type { ManagerSnapshot } from '@/session/view';
import {
  approvalDismissed,
  approvalRestored,
  archivedSet,
  busySet,
  compactStatusReceived,
  debugAppended,
  deviceConnectionSet,
  deviceReachabilitySet,
  phoneNetworkSet,
  deviceDefaultSet,
  deviceErrorSet,
  deviceEventAppended,
  deviceLastFolderSet,
  deviceRemoved,
  deviceSeen,
  deviceSnapshotApplied,
  deviceStationStatusSet,
  devicesHydrated,
  deviceUpserted,
  elicitationDismissed,
  elicitationRestored,
  endedSet,
  envelopeReceived,
  historyLoadingSet,
  interruptRequested,
  lastEventAtSet,
  modeSet,
  noticeAppended,
  pinnedSet,
  promptFailed,
  readySet,
  sessionActivated,
  sessionAdded,
  sessionLaunchSet,
  sessionRemoved,
  sessionSummaryApplied,
  settlingSet,
  staleToolsSettled,
  statusSet,
  titleSet,
  unreadSet,
  userPromptAppended,
} from '@/session/sessionsSlice';
import { makeUserItem } from '@/session/reducers/applyEnvelope';
import { optimistic } from '@/session/intents/optimistic';
import { selectAllSessions, selectManagerSnapshot, toTimelineState } from '@/session/selectors';
import { SESSION_CLOSED_MESSAGE, deniedMessage, launchFailureMessage, stationStatusMessage } from '@/session/stationCopy';
import { DeviceFeatures } from './deviceFeatures';
import { NamedTimers } from './namedTimers';
import { isTerminalEnvelope, type TerminalController } from './terminalController';
import { WorkspaceClient } from './workspaceClient';

const INITIAL_HISTORY_GRACE_MS = 700;
const RESUME_DEBOUNCE_MS = 500;
/** On return to the foreground, how long a laptop keeps its last shown state while it is verified. */
const RESUME_VERIFY_MS = 5_000;
/** The UI renders store changes at most this often (see subscribeView). */
const VIEW_NOTIFY_MS = 32;
const META_PERSIST_THROTTLE_MS = 1_500;
const PERSIST_THROTTLE_MS = 800;
/** Every paired laptop keeps a channel open, so the list is bounded. */
const MAX_DEVICES = 10;
/** A closed, unpinned session is forgotten this long after the laptop last listed it. */
const ENDED_SESSION_RETENTION_MS = 2 * 24 * 60 * 60_000;
/** A just-launched session may be missing from a session list Station computed a moment earlier. */
const LAUNCH_LISTING_GRACE_MS = 10_000;
/** After Station restarts its sessions redial it, so a snapshot may briefly miss one that is alive. */
const REBIND_GRACE_MS = 10_000;
/**
 * Watch leases asked of a session relay (it clamps detail to 15 s-2 min and compact to 6-15 min) and
 * how often each is renewed: the open chat's detail every 45 s, everything else every 5 minutes.
 */
const WATCH_LEASES: Record<Exclude<WatchLevel, 'off'>, { leaseMs: number; renewMs: number }> = {
  detail: { leaseMs: 120_000, renewMs: 45_000 },
  compact: { leaseMs: 15 * 60_000, renewMs: STATION_TIMING.WATCH_RENEW_MS },
};
/** A catch-up request that gets no page back is asked again after this long. */
const CATCH_UP_RETRY_MS = 20_000;
/** A state request that gets no snapshot back may be asked again after this long. */
const STATE_RETRY_MS = 10_000;
/** Station gives up on a launch when its token expires; the phone waits a little longer. */
const LAUNCH_TIMEOUT_MS = STATION_TIMING.LAUNCH_TOKEN_TTL_MS + 30_000;
const OFFLINE_SEND_MESSAGE = 'The laptop is offline. Weft sends it when the laptop is back.';

type SessionTimer = 'settle' | 'catch-up' | 'state' | 'save' | 'meta' | 'eventSave' | 'watch-renew' | 'listing';

export type LaunchOutcome = { ok: true; sessionKey: string } | { ok: false; message: string };

interface PendingLaunch {
  requestId: string;
  deviceChannelId: string;
  /** Set for a resume (the session is known up front). */
  sessionId?: string;
  /** Placeholder title for a session that appears before Station lists it. */
  title: string;
  cwd: string | null;
  /** A resume started from a closed session's own screen reports progress on that session. */
  trackOnSession: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve(outcome: LaunchOutcome): void;
}

interface SessionWatch {
  id: string;
  level: WatchLevel;
}

type CatchUpPosition = NonNullable<PersistedTimeline['catchUp']>;

/** Renew on the level's cadence, or sooner if the relay granted a lease too short for it. */
function watchRenewDelay(level: Exclude<WatchLevel, 'off'>, grantedMs: number): number {
  return Math.min(WATCH_LEASES[level].renewMs, Math.max(10_000, grantedMs - 15_000));
}

function watchLease(level: WatchLevel): number | undefined {
  return level === 'off' ? undefined : WATCH_LEASES[level].leaseMs;
}

function basename(path: string | null): string | null {
  if (!path) return null;
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function titleFor(sessionId: string, cwd: string | null, reported: string | null | undefined): string {
  return reported || basename(cwd) || creativeName(sessionId);
}

function isUnreadActivity(message: EventEnvelope): boolean {
  switch (message.eventType) {
    case EVENT_TYPE.STREAM:
      return message.eventSubtype !== SUBTYPE.STREAM.USER_MESSAGE;
    case EVENT_TYPE.APPROVAL:
      return message.eventSubtype === SUBTYPE.APPROVAL.REQUEST;
    case EVENT_TYPE.ELICITATION:
      return message.eventSubtype === SUBTYPE.ELICITATION.REQUEST;
    case EVENT_TYPE.CONTROL:
      return message.eventSubtype === SUBTYPE.CONTROL.CHANNEL_DOWN;
    default:
      return false;
  }
}

function errMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

function reportedTitle(message: EventEnvelope): string | undefined {
  if (message.eventType !== EVENT_TYPE.CONTROL) return undefined;
  if (message.eventSubtype === SUBTYPE.CONTROL.CHANNEL_UP || message.eventSubtype === SUBTYPE.CONTROL.SESSION_META) {
    return (message.msg as { title?: string }).title || undefined;
  }
  return undefined;
}

/** The phone's own network state; the Android WebView keeps navigator.onLine current. */
function phoneHasNetwork(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

/** The wording for sessions of a laptop the phone cannot reach right now. */
function laptopOfflineMessage(status: StationStatus | undefined): string {
  return stationStatusMessage(status) ?? 'Laptop offline';
}

/**
 * The phone's runtime: one {@link StationClient} per paired laptop, the sessions each Station lists,
 * and every session's stream multiplexed on that one channel. It reflects all observable state into
 * the Redux store; the UI reads `getSnapshot()` and calls the action methods.
 */
export class SessionRuntime {
  private readonly store: AppStore;
  private readonly clock: () => number;
  private readonly devices: DeviceFeatures;
  private readonly stations = new Map<string, StationClient>();
  /** Session ids each laptop's Station listed last, per laptop channel. */
  private readonly listed = new Map<string, Set<string>>();
  private readonly streams = new Map<string, () => void>();
  private readonly timers = new Map<string, NamedTimers<SessionTimer>>();
  private readonly deviceEventTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly launches = new Map<string, PendingLaunch>();
  /** Launched sessions not listed yet, with the deadline after which an absence means "ended". */
  private readonly awaitingListing = new Map<string, number>();
  private readonly dismissed = new Set<string>();
  private readonly demoStops = new Map<string, () => Promise<void>>();
  private readonly workspaceClients = new Map<string, WorkspaceClient>();
  private readonly watches = new Map<string, SessionWatch>();
  private readonly watchCooldowns = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly catchUpPositions = new Map<string, CatchUpPosition>();
  private readonly catchUpWrites = new Map<string, Promise<void>>();
  private readonly catchUpInFlight = new Set<string>();
  private readonly catchUpSeen = new Map<string, Set<string>>();
  private readonly catchUpSummaries = new Map<string, {
    key: string; seen: Set<number>; messages: number; tools: number; failures: number;
  }>();
  /** Sessions whose next catch-up (after a reconnect) should settle stale running tool rows. */
  private readonly settleToolsPending = new Set<string>();
  /** Prompts that could not be sent because the laptop was offline: retried once when it is back. */
  private readonly offlinePrompts = new Map<string, Set<string>>();
  /** Approvals/answers whose send is in flight: a second tap is ignored and a racing snapshot can't
   *  resurrect the dismissed card. */
  private readonly inFlightDecisions = new Set<string>();
  /** Per laptop: when its "reconnecting"/"connecting" grace ends and it reads offline. */
  private readonly offlineTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Laptops whose grace ended while the app was hidden: decided only after verifying on resume. */
  private readonly offlineOnResume = new Set<string>();
  /** Laptops the user asked to retry from "offline": a failed attempt reads offline again at once. */
  private readonly userRetries = new Set<string>();
  /** Sessions with a state request in flight, so a reconnect asks for each state once. */
  private readonly stateInFlight = new Set<string>();
  private foreground = typeof document === 'undefined' || document.visibilityState !== 'hidden';
  private visibleChat: string | null | undefined;
  private initStarted = false;
  private disposed = false;
  private eventSeq = 0;
  private lastResumeAt = 0;
  private resumeCleanups: Array<() => void> = [];

  constructor(store?: AppStore) {
    this.store = store ?? makeStore();
    this.clock = this.store.deps.clock;
    this.devices = new DeviceFeatures({
      store: this.store,
      clock: () => this.clock(),
      foreground: () => this.foreground,
      send: (channelId, message) => this.sendDevice(channelId, message),
    });
  }

  // --- facade (useSyncExternalStore) -------------------------------------------------------------
  subscribe = (listener: () => void): (() => void) => this.store.subscribe(listener);
  /**
   * The React screens' subscription: a burst of store changes (a reconnect, a streaming reply)
   * is coalesced into one notification per VIEW_NOTIFY_MS, so the UI renders once per burst
   * instead of once per frame and the phone stays responsive.
   */
  subscribeView = (listener: () => void): (() => void) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = this.store.subscribe(() => {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        listener();
      }, VIEW_NOTIFY_MS);
    });
    return () => {
      if (timer !== null) clearTimeout(timer);
      unsubscribe();
    };
  };
  getSnapshot = (): ManagerSnapshot => selectManagerSnapshot(this.store.getState());

  private activeId(): string | null {
    return this.store.getState().sessions.activeId;
  }

  private session(key: string): Session | undefined {
    return this.store.getState().sessions.entities[key];
  }

  private device(channelId: string): DeviceState | undefined {
    return this.store.getState().sessions.devices.find((d) => d.channelId === channelId);
  }

  private sessionsOf(channelId: string): Session[] {
    return selectAllSessions(this.store.getState()).filter((s) => s.meta.deviceChannelId === channelId);
  }

  private timersFor(key: string): NamedTimers<SessionTimer> {
    let timers = this.timers.get(key);
    if (!timers) {
      timers = new NamedTimers();
      this.timers.set(key, timers);
    }
    return timers;
  }

  private persisted(key: string): boolean {
    return this.session(key)?.meta.kind === 'live';
  }

  // --- lifecycle ---------------------------------------------------------------------------------
  async init(): Promise<void> {
    if (this.initStarted) return;
    this.initStarted = true;
    this.installResumeTriggers();
    await migrateStorageSchema().catch(() => 0);

    const [store, devices] = await Promise.all([
      loadSessions().catch(() => ({ sessions: [], lastActiveKey: null, dismissedKeys: [] })),
      loadDevices().catch(() => [] as RegisteredDevice[]),
    ]);
    for (const key of store.dismissedKeys) this.dismissed.add(key);

    const deviceIds = new Set(devices.map((d) => d.channelId));
    // Closed sessions past retention are swept once their laptop has listed what is still running.
    const expired = store.sessions.filter((s) => !deviceIds.has(s.deviceChannelId));
    if (expired.length) await this.forgetStored(expired.map((s) => s.key));
    const kept = store.sessions.filter((s) => !expired.includes(s));

    this.store.dispatch(devicesHydrated(await Promise.all(devices.map(async (device) => ({
      ...device,
      folders: null,
      connected: false,
      connecting: false,
      events: await loadEventLog(device.channelId).catch(() => []),
    })))));

    for (const saved of kept) await this.restoreSession(saved);

    const recency = (s: SavedSession): number => Math.max(s.lastEventAt ?? 0, s.addedAt);
    const activeKey = kept.some((s) => s.key === store.lastActiveKey)
      ? store.lastActiveKey
      : [...kept].sort((a, b) => recency(b) - recency(a))[0]?.key ?? null;
    if (activeKey) this.activateSession(activeKey);
    this.store.dispatch(readySet(true));

    void sweepStorage({
      validChannelIds: [...kept.map((s) => s.key), ...devices.map((d) => d.channelId)],
      protectChannelIds: activeKey ? [activeKey] : [],
    }).catch(() => {});

    for (const device of devices) this.startStation(device.channelId, (signal) => connectStation(device, { signal }));
  }

  private async restoreSession(saved: SavedSession): Promise<void> {
    allowTranscriptWrites(saved.key);
    const [persisted, events] = await Promise.all([
      loadTranscript(saved.key).catch(() => null),
      loadEventLog(saved.key).catch(() => []),
    ]);
    if (persisted?.catchUp) this.catchUpPositions.set(saved.key, persisted.catchUp);
    const timeline = restoreTimeline(persisted);
    const cwd = timeline.cwd ?? saved.cwd;
    const session = emptySession({
      key: saved.key,
      deviceChannelId: saved.deviceChannelId,
      sessionId: saved.sessionId,
      title: saved.renamed && saved.title
        ? saved.title
        : titleFor(saved.sessionId, cwd, saved.reportedTitle ?? timeline.title ?? saved.title),
      ...(saved.reportedTitle ? { reportedTitle: saved.reportedTitle } : {}),
      renamed: saved.renamed ?? false,
      cwd,
      kind: 'live',
      addedAt: saved.addedAt,
    });
    session.unread = saved.unread ?? false;
    session.unreadCount = saved.unreadCount ?? (saved.unread ? 1 : 0);
    session.lastEventAt = saved.lastEventAt ?? null;
    session.pinned = saved.pinned ?? false;
    session.transcript.items = timeline.items;
    session.history = {
      items: timeline.history,
      cursor: timeline.historyCursor,
      hasMore: timeline.historyHasMore,
      loading: false,
      latestTurnIndex: timeline.latestTurnIndex,
    };
    session.connection.mode = timeline.mode;
    session.connection.archived = saved.archived ?? false;
    if (saved.endedAt != null) {
      session.connection.status = 'ended';
      session.connection.ended = true;
    }
    session.debug = events;
    this.store.dispatch(sessionAdded(session));
  }

  // --- laptops -----------------------------------------------------------------------------------
  /** Pair with a laptop's Station QR. Returns the laptop's channel id. */
  async pairLaptop(raw: string): Promise<string> {
    let channelId: string | null = null;
    try {
      channelId = parsePairingPayload(raw).channelId;
    } catch {
      // pairStation reports invalid codes with the real parser's message.
    }
    const prior = channelId ? this.device(channelId) : undefined;
    if (!prior && this.store.getState().sessions.devices.length >= MAX_DEVICES) {
      throw new Error(`You already have ${MAX_DEVICES} laptops paired — forget one (Devices → Forget) before adding another.`);
    }
    const reuseKeys = prior && (() => {
      try {
        return parsePairingPayload(raw).publicKeyB64 === prior.pub;
      } catch {
        return false;
      }
    })();
    const { link, pairing } = await pairStation(raw, reuseKeys && prior
      ? { identity: { publicKeyB64: prior.publicKeyB64, privateKeyJwk: prior.privateKeyJwk } }
      : {});
    const registered: RegisteredDevice = {
      ...pairing,
      savedAt: this.clock(),
      isDefault: prior?.isDefault ?? this.store.getState().sessions.devices.length === 0,
      ...(prior?.name ? { name: prior.name } : {}),
      ...(prior?.lastFolderPath ? { lastFolderPath: prior.lastFolderPath } : {}),
      ...(pairing.appVersion ?? prior?.appVersion ? { appVersion: pairing.appVersion ?? prior?.appVersion } : {}),
    };
    await upsertDevice(registered);
    await this.stopStation(registered.channelId);
    this.store.dispatch(deviceUpserted({
      ...registered,
      folders: prior?.folders ?? null,
      connected: false,
      connecting: true,
      events: prior?.events ?? (await loadEventLog(registered.channelId).catch(() => [])),
    }));
    this.startStation(registered.channelId, this.firstLinkThen(link, (signal) => connectStation(registered, { signal })));
    return registered.channelId;
  }

  /** Use an already-open link for the first dial and `reconnect` for every later one. */
  private firstLinkThen(
    link: StationLink,
    reconnect: (signal: AbortSignal) => Promise<StationLink>,
  ): (signal: AbortSignal) => Promise<StationLink> {
    let first: StationLink | null = link;
    return (signal) => {
      const next = first;
      first = null;
      return next ? Promise.resolve(next) : reconnect(signal);
    };
  }

  private startStation(channelId: string, connect: (signal: AbortSignal) => Promise<StationLink>): void {
    const station = new StationClient(
      {
        connect,
        appVersion: import.meta.env.VITE_APP_VERSION ?? null,
        watch: this.stationWatch(channelId),
      },
      {
        connection: (state, error) => this.onStationConnection(channelId, state, error),
        stationFrame: (frame) => this.onStationFrame(channelId, frame),
        control: (message) => this.onDeviceControl(channelId, message),
      },
    );
    this.stations.set(channelId, station);
    for (const session of this.sessionsOf(channelId)) this.openStream(session.id);
    this.store.dispatch(phoneNetworkSet({ online: phoneHasNetwork() }));
    this.setReachability(channelId, 'connecting');
    this.armOffline(channelId, OFFLINE_AFTER_MS);
    station.start();
  }

  private async stopStation(channelId: string): Promise<void> {
    const station = this.stations.get(channelId);
    if (!station) return;
    this.stations.delete(channelId);
    this.clearOffline(channelId);
    this.userRetries.delete(channelId);
    for (const session of this.sessionsOf(channelId)) this.closeStream(session.id);
    await station.stop();
  }

  /**
   * Retry a laptop now (Retry, Reconnect, pull to refresh): redial at once with a fresh backoff.
   * From "offline" it reads "Connecting…" until that attempt succeeds or fails.
   */
  connectDevice(channelId: string): void {
    const station = this.stations.get(channelId);
    if (!station) return;
    if (!station.connected && this.device(channelId)?.reachability === 'offline') {
      this.userRetries.add(channelId);
      this.setReachability(channelId, 'connecting');
      this.setSessionsReachable(channelId, false);
    }
    station.retry();
  }

  private sendDevice(channelId: string, message: EventEnvelope): Promise<void> {
    const station = this.stations.get(channelId);
    if (!station?.connected) return Promise.reject(new Error('The laptop is offline.'));
    this.recordDeviceEvent(channelId, 'out', message);
    return station.send(message);
  }

  private stationWatch(channelId: string): { activeSessionId: string | null; foreground: boolean } {
    const active = this.activeId();
    const session = active ? this.session(active) : undefined;
    return {
      activeSessionId: session?.meta.deviceChannelId === channelId ? session.meta.sessionId : null,
      foreground: this.foreground,
    };
  }

  private syncStationWatches(): void {
    for (const [channelId, station] of this.stations) station.setWatch(this.stationWatch(channelId));
  }

  // --- laptop reachability: one state for every status surface ------------------------------------
  private setReachability(channelId: string, reachability: DeviceReachability): void {
    if (this.device(channelId)?.reachability === reachability) return;
    this.store.dispatch(deviceReachabilitySet({ channelId, reachability }));
  }

  private armOffline(channelId: string, delay: number): void {
    this.clearOffline(channelId);
    this.offlineTimers.set(channelId, setTimeout(() => {
      this.offlineTimers.delete(channelId);
      if (this.stations.get(channelId)?.connected) return;
      // Hidden, nobody sees the state, and timers there run late: decide after verifying on resume.
      if (!this.foreground) {
        this.offlineOnResume.add(channelId);
        return;
      }
      this.goOffline(channelId);
    }, delay));
  }

  private clearOffline(channelId: string): void {
    const timer = this.offlineTimers.get(channelId);
    if (timer) clearTimeout(timer);
    this.offlineTimers.delete(channelId);
    this.offlineOnResume.delete(channelId);
  }

  private goOffline(channelId: string): void {
    this.clearOffline(channelId);
    this.userRetries.delete(channelId);
    this.setReachability(channelId, 'offline');
    this.setSessionsReachable(channelId, false, laptopOfflineMessage(this.device(channelId)?.stationStatus));
  }

  /**
   * Sessions of a laptop that is not connected: "connecting" while it is (re)connecting, "offline"
   * with the reason once it is offline. Closed sessions stay closed.
   */
  private setSessionsReachable(channelId: string, connected: boolean, offlineMessage?: string): void {
    for (const session of this.sessionsOf(channelId)) {
      const status = session.connection.status;
      if (status === 'ended' || (connected && status !== 'offline')) continue;
      if (offlineMessage !== undefined) {
        if (status !== 'offline' || session.connection.error !== offlineMessage) {
          this.store.dispatch(statusSet({ id: session.id, status: 'offline', error: offlineMessage }));
        }
      } else if (status !== 'connecting') {
        this.store.dispatch(statusSet({ id: session.id, status: 'connecting' }));
      }
    }
  }

  private onStationConnection(channelId: string, state: StationConnection, error?: string): void {
    const now = this.clock();
    if (state === 'connecting') {
      this.store.dispatch(deviceConnectionSet({ channelId, connected: false, connecting: true, attemptAt: now }));
      return;
    }
    if (state === 'connected') {
      this.clearOffline(channelId);
      this.userRetries.delete(channelId);
      this.store.dispatch(deviceConnectionSet({ channelId, connected: true, connecting: false }));
      this.setReachability(channelId, 'online');
      this.devices.connectionChanged(channelId, true);
      // Sessions come back up once Station lists them in its snapshot.
      this.setSessionsReachable(channelId, true);
      return;
    }
    const device = this.device(channelId);
    const wasConnected = device?.connected === true;
    this.store.dispatch(deviceConnectionSet({
      channelId, connected: false, connecting: false, ...(error ? { error } : {}),
    }));
    this.devices.connectionChanged(channelId, false);
    if (wasConnected) {
      const lastSeenAt = this.device(channelId)?.lastSeenAt;
      if (lastSeenAt) void patchDevice(channelId, { lastSeenAt });
    }
    this.listed.delete(channelId);
    for (const session of this.sessionsOf(channelId)) {
      this.watches.delete(session.id);
      this.awaitingListing.delete(session.id);
      this.catchUpInFlight.delete(session.id);
      this.stateInFlight.delete(session.id);
      this.timersFor(session.id).clear('catch-up');
      this.timersFor(session.id).clear('watch-renew');
      this.timersFor(session.id).clear('listing');
    }
    const reachability = device?.reachability;
    if (stationStatusMessage(device?.stationStatus) || this.userRetries.has(channelId) || reachability === 'offline') {
      // Station said why it is not online, or the user's own retry failed: no grace.
      this.goOffline(channelId);
      return;
    }
    if (reachability === 'online' || reachability === undefined) {
      this.setReachability(channelId, 'reconnecting');
      this.armOffline(channelId, OFFLINE_AFTER_MS);
    }
    this.setSessionsReachable(channelId, false);
  }
  private onStationFrame(channelId: string, frame: StationFrame): void {
    this.noteSeen(channelId);
    if (frame.eventSubtype !== STATION_FRAME.WATCH) this.recordDeviceEvent(channelId, 'in', frame);
    switch (frame.eventSubtype) {
      case STATION_FRAME.SNAPSHOT: {
        const device = this.device(channelId);
        const status = frame.status ?? STATION_STATUS.ONLINE;
        this.store.dispatch(deviceSnapshotApplied({
          channelId,
          folders: frame.folders,
          capabilities: frame.capabilities,
          deviceName: frame.deviceName || null,
          defaultPermissionMode: frame.launchPermissionMode === 'allow-all' ? 'allow-all' : 'ask',
          stationVersion: frame.stationVersion || null,
          stationStatus: status,
          receivedAt: this.clock(),
        }));
        this.devices.capabilitiesChanged(channelId);
        if (!device?.demo) {
          void patchDevice(channelId, {
            stationStatus: status,
            ...(frame.deviceName ? { name: frame.deviceName } : {}),
            ...(frame.stationVersion ? { appVersion: frame.stationVersion } : {}),
          });
        }
        this.applySessionList(channelId, frame.sessions, true);
        return;
      }
      case STATION_FRAME.SESSIONS:
        this.applySessionList(channelId, frame.sessions, false);
        return;
      case STATION_FRAME.STATUS:
        this.store.dispatch(deviceStationStatusSet({ channelId, status: frame.status }));
        if (!this.device(channelId)?.demo) void patchDevice(channelId, { stationStatus: frame.status });
        return;
      case STATION_FRAME.LAUNCH:
        this.onLaunch(channelId, frame);
        return;
      case STATION_FRAME.DENIED:
        this.onDenied(channelId, frame);
        return;
      default:
        return;
    }
  }

  private noteSeen(channelId: string): void {
    this.store.dispatch(deviceSeen({ channelId, at: this.clock() }));
  }

  private onDeviceControl(channelId: string, message: EventEnvelope): void {
    this.noteSeen(channelId);
    this.devices.receive(channelId, message);
    this.recordDeviceEvent(channelId, 'in', message);
  }

  // --- the session list --------------------------------------------------------------------------
  /**
   * Station's visible sessions. Only sessions already on this phone are tracked: a session joins the
   * drawer when the user starts or resumes it from a device page (see `onLaunch`), never by itself.
   * Listed ones come (back) up, and any other session of this laptop on the phone has ended. `full`
   * marks a snapshot: it also settles dismissals, gives missing sessions a moment to redial, and
   * re-sends every watch, since each relay starts at "off" after a (re)bind.
   */
  private applySessionList(channelId: string, summaries: SessionSummary[], full: boolean): void {
    const ids = new Set(summaries.map((s) => s.sessionId));
    this.listed.set(channelId, ids);
    const listedKeys = new Set([...ids].map((id) => sessionKey(channelId, id)));
    const ending = [...this.dismissed].filter((key) => key.startsWith(`${channelId}:`) && !listedKeys.has(key));
    if (full && ending.length) {
      for (const key of ending) this.dismissed.delete(key);
      void forgetDismissals(ending);
    }
    if (full) {
      for (const session of this.sessionsOf(channelId)) this.forgetWatch(session.id);
    }

    for (const summary of summaries) {
      const key = sessionKey(channelId, summary.sessionId);
      if (this.dismissed.has(key)) continue;
      if (!this.session(key)) {
        // The in-app demo laptop has no device page to open from, so it still shows its sessions.
        if (this.device(channelId)?.demo !== true) continue;
        this.addListedSession(channelId, summary);
      }
      this.awaitingListing.delete(key);
      this.timersFor(key).clear('listing');
      this.store.dispatch(sessionSummaryApplied({ id: key, summary }));
      const session = this.session(key);
      if (session?.connection.status === 'ended' && this.persisted(key)) void patchSession(key, { endedAt: undefined });
      if (session && session.connection.status !== 'live') this.sessionUp(key);
      if (session?.connection.launch?.state === 'launching') this.store.dispatch(sessionLaunchSet({ id: key, launch: null }));
    }

    const now = this.clock();
    for (const session of this.sessionsOf(channelId)) {
      if (ids.has(session.meta.sessionId) || session.connection.status === 'ended') continue;
      let graceUntil = this.awaitingListing.get(session.id);
      if (graceUntil === undefined && full) {
        graceUntil = now + REBIND_GRACE_MS;
        this.awaitingListing.set(session.id, graceUntil);
      }
      if (graceUntil !== undefined && now < graceUntil) {
        this.armListingCheck(channelId, session.id, graceUntil - now);
        continue;
      }
      this.awaitingListing.delete(session.id);
      this.sessionEnded(session.id, session.connection.status === 'live');
    }
    if (full) {
      this.silenceDismissed(channelId, ids);
      void this.sweepEndedSessions(channelId);
    }
    this.updateWatches();
    this.syncStationWatches();
  }

  /** A session given time to appear in Station's list is closed if it still has not by then. */
  private armListingCheck(channelId: string, key: string, delay: number): void {
    this.timersFor(key).arm('listing', () => {
      const session = this.session(key);
      const listed = this.listed.get(channelId);
      if (!session || !listed || listed.has(session.meta.sessionId) || session.connection.status === 'ended') return;
      this.awaitingListing.delete(key);
      this.sessionEnded(key, session.connection.status === 'live');
    }, delay);
  }

  /** Sessions removed on this phone but still running stay silent: say so to each fresh relay. */
  private silenceDismissed(channelId: string, ids: Set<string>): void {
    const station = this.stations.get(channelId);
    if (!station?.connected) return;
    for (const sessionId of ids) {
      if (!this.dismissed.has(sessionKey(channelId, sessionId))) continue;
      void station.sendSession(sessionId, watchRequest(crypto.randomUUID(), 'off')).catch(() => {});
    }
  }

  private addListedSession(channelId: string, summary: SessionSummary): void {
    const key = sessionKey(channelId, summary.sessionId);
    const demo = this.device(channelId)?.demo === true;
    const meta: SessionMeta = {
      key,
      deviceChannelId: channelId,
      sessionId: summary.sessionId,
      title: titleFor(summary.sessionId, summary.cwd || null, summary.title),
      ...(summary.title ? { reportedTitle: summary.title } : {}),
      renamed: false,
      cwd: summary.cwd || null,
      kind: demo ? 'demo' : 'live',
      addedAt: this.clock(),
    };
    allowTranscriptWrites(key);
    this.store.dispatch(sessionAdded(emptySession(meta)));
    if (!demo) {
      void upsertSession({
        key,
        deviceChannelId: channelId,
        sessionId: summary.sessionId,
        title: summary.title || null,
        reportedTitle: summary.title || null,
        cwd: meta.cwd,
        addedAt: meta.addedAt,
      });
    }
    this.openStream(key);
    if (!this.activeId()) this.activateSession(key);
  }

  private openStream(key: string): void {
    const session = this.session(key);
    const station = session ? this.stations.get(session.meta.deviceChannelId) : undefined;
    if (!session || !station || this.streams.has(key)) return;
    const channel: SessionChannel = station.session(session.meta.sessionId);
    const stopMessages = channel.subscribe((message) => this.onMessage(key, channel, message));
    this.streams.set(key, () => {
      stopMessages();
    });
  }

  private closeStream(key: string): void {
    this.streams.get(key)?.();
    this.stateInFlight.delete(key);
    this.streams.delete(key);
    this.forgetWatch(key);
    this.catchUpInFlight.delete(key);
    this.workspaceClients.get(key)?.dispose();
    this.workspaceClients.delete(key);
  }

  private channelFor(key: string): SessionChannel | null {
    const session = this.session(key);
    const station = session ? this.stations.get(session.meta.deviceChannelId) : undefined;
    return session && station ? station.session(session.meta.sessionId) : null;
  }

  /** The session is listed on a connected channel: watch it, refresh its state and catch up. */
  private sessionUp(key: string): void {
    const session = this.session(key);
    if (!session) return;
    this.store.dispatch(statusSet({ id: key, status: 'live' }));
    this.settleToolsPending.add(key);
    // Its relay starts at "off": the watch was forgotten when the session went down or the snapshot came.
    this.updateWatches();
    this.requestState(key);
    this.requestCatchUp(key);
    const current = this.session(key);
    if (current && current.transcript.items.length === 0 && current.history.items.length === 0) this.beginSettle(key);
    this.retryOfflinePrompts(key);
  }

  private sessionEnded(key: string, wasLive: boolean): void {
    this.store.dispatch(endedSet({ id: key, reason: SESSION_CLOSED_MESSAGE }));
    this.forgetWatch(key);
    this.timersFor(key).clear('listing');
    this.timersFor(key).clear('catch-up');
    this.catchUpInFlight.delete(key);
    if (this.persisted(key)) void patchSession(key, { endedAt: this.clock() });
    if (wasLive) void notifySessionEnded(SESSION_CLOSED_MESSAGE);
  }

  // --- starting and resuming sessions ------------------------------------------------------------
  /** Start Copilot in an allowed folder on a laptop. Resolves once the session is connected. */
  startSession(
    deviceChannelId: string,
    opts: { folder: string; prompt?: string | null; permissionMode?: SpawnMode },
  ): Promise<LaunchOutcome> {
    const folder = opts.folder;
    this.store.dispatch(deviceLastFolderSet({ channelId: deviceChannelId, folderPath: folder }));
    if (!this.device(deviceChannelId)?.demo) void patchDevice(deviceChannelId, { lastFolderPath: folder });
    return this.launch(deviceChannelId, {
      title: basename(folder) ?? folder,
      cwd: folder,
      trackOnSession: false,
    }, (requestId) => stationStart({
      requestId,
      folder,
      prompt: opts.prompt?.trim() || null,
      permissionMode: opts.permissionMode ?? null,
    }));
  }

  /** Resume a saved Copilot session on a laptop. A session that is already live just opens. */
  resumeSession(
    deviceChannelId: string,
    opts: { sessionId: string; title?: string | null; cwd?: string | null },
  ): Promise<LaunchOutcome> {
    const key = sessionKey(deviceChannelId, opts.sessionId);
    if (this.dismissed.delete(key)) void forgetDismissals([key]);
    const existing = this.session(key);
    if (existing?.connection.status === 'live') {
      this.setActive(key);
      return Promise.resolve({ ok: true, sessionKey: key });
    }
    return this.launch(deviceChannelId, {
      sessionId: opts.sessionId,
      title: opts.title?.trim() || basename(opts.cwd ?? null) || 'Resumed session',
      cwd: opts.cwd ?? null,
      trackOnSession: !!existing,
    }, (requestId) => stationResume({ requestId, sessionId: opts.sessionId }));
  }

  /** "Resume" on a session that closed on the laptop. */
  async resumeClosedSession(key: string): Promise<void> {
    const session = this.session(key);
    if (!session) return;
    await this.resumeSession(session.meta.deviceChannelId, {
      sessionId: session.meta.sessionId,
      title: session.meta.title,
      cwd: session.meta.cwd,
    });
  }

  private launch(
    deviceChannelId: string,
    details: { sessionId?: string; title: string; cwd: string | null; trackOnSession: boolean },
    build: (requestId: string) => { eventType: string },
  ): Promise<LaunchOutcome> {
    const station = this.stations.get(deviceChannelId);
    if (!station?.connected) {
      return Promise.resolve({ ok: false, message: 'The laptop is offline. Try again when it is back.' });
    }
    const requestId = crypto.randomUUID();
    const trackedKey = details.trackOnSession && details.sessionId ? sessionKey(deviceChannelId, details.sessionId) : null;
    return new Promise<LaunchOutcome>((resolve) => {
      const pending: PendingLaunch = {
        requestId,
        deviceChannelId,
        ...(details.sessionId ? { sessionId: details.sessionId } : {}),
        title: details.title,
        cwd: details.cwd,
        trackOnSession: details.trackOnSession,
        timer: setTimeout(() => this.finishLaunch(requestId, {
          ok: false, message: 'Copilot did not start on the laptop in time. Check the laptop and try again.',
        }), LAUNCH_TIMEOUT_MS),
        resolve,
      };
      this.launches.set(requestId, pending);
      if (trackedKey) this.store.dispatch(sessionLaunchSet({ id: trackedKey, launch: { requestId, state: 'launching' } }));
      const frame = build(requestId);
      this.recordDeviceEvent(deviceChannelId, 'out', frame);
      station.sendStation(frame).catch(() => this.finishLaunch(requestId, {
        ok: false, message: 'The laptop is offline. Try again when it is back.',
      }));
    });
  }

  private finishLaunch(requestId: string, outcome: LaunchOutcome): void {
    const pending = this.launches.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.launches.delete(requestId);
    if (pending.trackOnSession && pending.sessionId) {
      const key = sessionKey(pending.deviceChannelId, pending.sessionId);
      this.store.dispatch(sessionLaunchSet({
        id: key,
        launch: outcome.ok ? null : { requestId, state: 'failed', message: outcome.message },
      }));
    }
    pending.resolve(outcome);
  }

  private onLaunch(channelId: string, frame: StationLaunchFrame): void {
    const pending = this.launches.get(frame.requestId);
    if (!pending || pending.deviceChannelId !== channelId) return;
    switch (frame.state) {
      case LAUNCH_STATE.LAUNCHING:
        return;
      case LAUNCH_STATE.CONNECTED: {
        const sessionId = frame.sessionId ?? pending.sessionId;
        if (!sessionId) {
          this.finishLaunch(frame.requestId, { ok: false, message: 'The laptop did not say which session started.' });
          return;
        }
        const key = sessionKey(channelId, sessionId);
        if (!this.session(key)) {
          // Resuming a session that already runs: Station lists it already and sends no new list.
          const alreadyListed = this.listed.get(channelId)?.has(sessionId) === true;
          if (!alreadyListed) {
            this.awaitingListing.set(key, this.clock() + LAUNCH_LISTING_GRACE_MS);
            this.armListingCheck(channelId, key, LAUNCH_LISTING_GRACE_MS);
          }
          this.addListedSession(channelId, {
            sessionId, title: pending.title, cwd: pending.cwd ?? '',
            connectedAt: this.clock(), lastActivityAt: null, busy: null, pendingApprovals: 0, pendingForms: 0,
          });
          this.store.dispatch(titleSet({ id: key, title: pending.title }));
          if (alreadyListed) this.sessionUp(key);
        } else if (this.session(key)?.connection.status !== 'live') {
          this.awaitingListing.set(key, this.clock() + LAUNCH_LISTING_GRACE_MS);
          this.armListingCheck(channelId, key, LAUNCH_LISTING_GRACE_MS);
          this.store.dispatch(statusSet({ id: key, status: 'connecting' }));
        }
        this.setActive(key);
        this.finishLaunch(frame.requestId, { ok: true, sessionKey: key });
        return;
      }
      default:
        this.finishLaunch(frame.requestId, { ok: false, message: launchFailureMessage(frame) });
    }
  }

  private onDenied(channelId: string, frame: StationDeniedFrame): void {
    const message = deniedMessage(frame.reason);
    if (frame.requestId && this.launches.has(frame.requestId)) {
      this.finishLaunch(frame.requestId, { ok: false, message });
      return;
    }
    if (frame.request === 'terminal') {
      this.devices.terminalDenied(channelId, message);
      return;
    }
    const key = frame.sessionId ? sessionKey(channelId, frame.sessionId) : null;
    if (key && this.session(key)) {
      this.store.dispatch(noticeAppended({
        id: key, noticeId: `denied:${frame.request}:${frame.requestId ?? this.clock()}`,
        level: 'warning', text: message, ts: this.clock(),
      }));
      this.schedulePersist(key);
      return;
    }
    this.store.dispatch(deviceErrorSet({ channelId, error: message }));
  }

  // --- watch levels ------------------------------------------------------------------------------
  /** Shell/chat screens report the chat actually on screen, not just the selected one. */
  setChatVisible(key: string | null): void {
    this.visibleChat = key;
    if (key && this.chatIsVisible(key)) {
      this.store.dispatch(unreadSet({ id: key, on: false }));
      this.scheduleMetaPersist(key);
    }
    this.updateWatches();
    if (key) this.requestCatchUp(key);
  }

  private activateSession(key: string): void {
    this.store.dispatch(sessionActivated({
      id: key,
      viewed: this.foreground && (this.visibleChat === undefined || this.visibleChat === key),
    }));
  }

  private chatIsVisible(key: string): boolean {
    return this.foreground && (this.visibleChat === undefined ? this.activeId() === key : this.visibleChat === key);
  }

  private streamable(key: string): boolean {
    const session = this.session(key);
    if (!session || session.connection.status === 'ended') return false;
    return !!this.stations.get(session.meta.deviceChannelId)?.connected &&
      !!this.listed.get(session.meta.deviceChannelId)?.has(session.meta.sessionId);
  }

  /**
   * The level each session streams at: the chat on screen gets everything, other sessions send
   * status summaries (so approvals and questions still count while backgrounded), archived none.
   */
  private watchLevel(key: string): WatchLevel {
    if (this.session(key)?.connection.archived) return 'off';
    return this.chatIsVisible(key) ? 'detail' : 'compact';
  }

  private updateWatches(): void {
    if (this.disposed) return;
    for (const session of selectAllSessions(this.store.getState())) {
      const key = session.id;
      if (!this.streamable(key)) continue;
      const level = this.watchLevel(key);
      const previous = this.watches.get(key);
      if (previous?.level === level) continue;
      const cooldown = this.watchCooldowns.get(key);
      if (cooldown) clearTimeout(cooldown);
      this.watchCooldowns.delete(key);
      if (this.foreground && previous?.level === 'detail' && level === 'compact') {
        // Leaving a chat briefly (opening a sheet) should not drop it to summaries immediately.
        this.watchCooldowns.set(key, setTimeout(() => {
          this.watchCooldowns.delete(key);
          if (this.streamable(key)) this.sendWatch(key, this.watchLevel(key));
        }, WATCH_COOLDOWN_MS));
      } else {
        this.sendWatch(key, level);
      }
    }
  }

  /** Foreground and background change every session's level: tell each relay right away. */
  private resendWatches(): void {
    for (const timer of this.watchCooldowns.values()) clearTimeout(timer);
    this.watchCooldowns.clear();
    for (const session of selectAllSessions(this.store.getState())) {
      if (this.streamable(session.id)) this.sendWatch(session.id, this.watchLevel(session.id));
    }
  }

  /** The relay no longer holds this watch (it rebound, or the session went away). */
  private forgetWatch(key: string): void {
    this.watches.delete(key);
    this.timers.get(key)?.clear('watch-renew');
    const cooldown = this.watchCooldowns.get(key);
    if (cooldown) clearTimeout(cooldown);
    this.watchCooldowns.delete(key);
  }

  private sendWatch(key: string, level: WatchLevel): void {
    const previous = this.watches.get(key);
    const id = previous && !(previous.level === 'off' && level !== 'off') ? previous.id : crypto.randomUUID();
    this.watches.set(key, { id, level });
    void this.send(key, watchRequest(id, level, watchLease(level), this.seenPosition(key)), false).catch(() => {});
    this.armWatchRenewal(key);
    if (level === 'detail' && previous?.level !== 'detail') {
      this.requestState(key);
      this.requestCatchUp(key);
    }
  }

  /** Renew the session's watch before its lease lapses; grantedMs is what the relay applied. */
  private armWatchRenewal(key: string, grantedMs?: number): void {
    const watch = this.watches.get(key);
    if (!watch || watch.level === 'off') {
      this.timers.get(key)?.clear('watch-renew');
      return;
    }
    const level = watch.level;
    this.timersFor(key).arm('watch-renew', () => {
      const current = this.watches.get(key);
      if (!current || current.level !== level || !this.streamable(key)) return;
      void this.send(key, watchRequest(current.id, level, watchLease(level), this.seenPosition(key)), false)
        .catch(() => {});
      this.armWatchRenewal(key);
    }, watchRenewDelay(level, grantedMs ?? WATCH_LEASES[level].leaseMs));
  }

  /** The last catch-up position the user actually viewed, so the laptop can count unseen replies. */
  private seenPosition(key: string): { epoch: string | null; cursor: number } {
    const position = this.catchUpPositions.get(key);
    return { epoch: position?.viewedEpoch ?? null, cursor: position?.viewedCursor ?? 0 };
  }

  // --- catch-up ----------------------------------------------------------------------------------
  /** One state request at a time per session: a reconnect's watch and listing both ask for it. */
  private requestState(key: string): void {
    if (!this.chatIsVisible(key) || !this.streamable(key) || this.stateInFlight.has(key)) return;
    this.stateInFlight.add(key);
    void this.send(key, stateRequest()).catch(() => this.stateInFlight.delete(key));
    this.timersFor(key).arm('state', () => this.stateInFlight.delete(key), STATE_RETRY_MS);
  }

  private requestCatchUp(key: string): void {
    if (!this.chatIsVisible(key) || !this.streamable(key) || this.catchUpInFlight.has(key)) return;
    const position = this.catchUpPositions.get(key);
    this.catchUpInFlight.add(key);
    void this.send(key, catchUpRequest(position?.epoch ?? null, position?.cursor ?? 0)).catch(() => {
      this.catchUpInFlight.delete(key);
    });
    this.timersFor(key).arm('catch-up', () => {
      this.catchUpInFlight.delete(key);
      this.requestCatchUp(key);
    }, CATCH_UP_RETRY_MS);
  }

  private applyCatchUpPage(key: string, data: CatchUpPageMsg, live = false): void {
    const pending = this.catchUpWrites.get(key) ?? Promise.resolve();
    let retained = false;
    const next = pending.then(async () => {
      if (!this.session(key)) return;
      const previous = this.catchUpPositions.get(key) ??
        { epoch: null, cursor: 0, viewedEpoch: null, viewedCursor: 0 };
      const cursor = previous.epoch === data.epoch ? previous.cursor : 0;
      const viewed = previous.viewedEpoch === data.epoch ? previous.viewedCursor : 0;
      const newItems = data.items.filter((item) => Number.isSafeInteger(item.sequence) && item.sequence > cursor);
      const unseen = newItems.filter((item) => item.sequence > viewed);
      const gapId = data.gap ? `catch-up-gap:${data.epoch}` : previous.gapId;
      const anchor = unseen.length ? Math.min(...unseen.map((item) => item.message.ts)) : this.clock();
      const notice = (id: string, text: string, level: 'info' | 'warning' = 'info', ts = this.clock()): void => {
        this.store.dispatch(noticeAppended({ id: key, noticeId: id, text, level, ts }));
      };
      if (data.gap && previous.gapId !== gapId) notice(gapId!, 'Some earlier activity is no longer available.', 'warning', anchor - 0.3);
      const summaryKey = `${data.epoch}:${viewed}`;
      if (unseen.length) {
        notice(`catchup:${summaryKey}`, 'Since last viewed', 'info', anchor - 0.2);
        let summary = this.catchUpSummaries.get(key);
        if (summary?.key !== summaryKey) {
          const saved = previous.summary?.key === summaryKey ? previous.summary : undefined;
          summary = {
            key: summaryKey, seen: new Set(saved?.sequences ?? []),
            messages: saved?.messages ?? 0, tools: saved?.tools ?? 0, failures: saved?.failures ?? 0,
          };
          this.catchUpSummaries.set(key, summary);
        }
        for (const item of unseen) {
          if (summary.seen.has(item.sequence)) continue;
          summary.seen.add(item.sequence);
          if (item.message.eventType !== EVENT_TYPE.STREAM) continue;
          const sub = item.message.eventSubtype;
          if (sub === SUBTYPE.STREAM.ASSISTANT_MESSAGE || sub === SUBTYPE.STREAM.USER_MESSAGE) summary.messages++;
          if (sub === SUBTYPE.STREAM.TOOL_START || sub === SUBTYPE.STREAM.TOOL_COMPLETE) summary.tools++;
          if ((sub === SUBTYPE.STREAM.TOOL_COMPLETE && !item.message.msg.success) ||
              (sub === SUBTYPE.STREAM.LOG && item.message.msg.level === 'error')) summary.failures++;
        }
        notice(`catchup-summary:${summaryKey}`,
          `${summary.messages} messages · ${summary.tools} tool updates · ${summary.failures} failures since last viewed`,
          'info', anchor - 0.1);
      }
      for (const item of newItems) {
        const message = { ...item.message, streamEpoch: data.epoch, streamSequence: item.sequence };
        // Pending prompts and live state are reconciled only by the current authoritative snapshot.
        if (message.eventType !== EVENT_TYPE.STREAM || ![
          SUBTYPE.STREAM.ASSISTANT_MESSAGE, SUBTYPE.STREAM.USER_MESSAGE,
          SUBTYPE.STREAM.TOOL_START, SUBTYPE.STREAM.TOOL_COMPLETE, SUBTYPE.STREAM.LOG,
        ].includes(message.eventSubtype as never)) continue;
        this.noteJournalEntry(key, `${data.epoch}:${item.sequence}`);
        this.store.dispatch(envelopeReceived({
          id: key, envelope: { ...message, receivedAt: this.clock() },
          visible: this.chatIsVisible(key), countUnread: false,
        }));
      }
      const summary = this.catchUpSummaries.get(key);
      const position: CatchUpPosition = {
        ...previous, epoch: data.epoch, cursor: Math.max(cursor, data.cursor),
        ...(gapId ? { gapId } : {}),
        ...(summary ? {
          summary: {
            key: summary.key, sequences: [...summary.seen],
            messages: summary.messages, tools: summary.tools, failures: summary.failures,
          },
        } : {}),
        ...(this.chatIsVisible(key) && !data.hasMore && (!live || !this.catchUpInFlight.has(key))
          ? { viewedEpoch: data.epoch, viewedCursor: Math.max(cursor, data.cursor) } : {}),
      };
      const session = this.session(key);
      if (!session) return;
      if (this.persisted(key)) {
        await saveTranscript(key, { ...toPersisted(toTimelineState(session)), catchUp: position }, true);
      }
      this.catchUpPositions.set(key, position);
      retained = true;
      if (!data.hasMore) {
        if (this.chatIsVisible(key) && position.viewedEpoch === position.epoch &&
            (position.viewedCursor ?? 0) >= position.cursor) {
          this.store.dispatch(unreadSet({ id: key, on: false }));
          this.scheduleMetaPersist(key);
        }
        if (!live) {
          this.store.dispatch(historyLoadingSet({ id: key, loading: false }));
          this.clearSettle(key);
          this.settleStaleToolsAfterCatchUp(key);
          if (this.chatIsVisible(key) && (data.items.length || data.gap)) this.requestState(key);
        }
      }
    }).catch(() => {
      this.store.dispatch(noticeAppended({
        id: key, noticeId: 'catch-up-storage-error', level: 'warning',
        text: 'Could not save catch-up on this device. Reopen the chat to retry.', ts: this.clock(),
      }));
    }).finally(() => {
      if (live) return;
      this.catchUpInFlight.delete(key);
      this.timersFor(key).clear('catch-up');
      if (retained && data.hasMore && this.chatIsVisible(key)) this.requestCatchUp(key);
    });
    this.catchUpWrites.set(key, next);
  }

  private noteJournalEntry(key: string, journalKey: string): void {
    const seen = this.catchUpSeen.get(key) ?? new Set<string>();
    seen.add(journalKey);
    if (seen.size > 1000) seen.delete(seen.values().next().value!);
    this.catchUpSeen.set(key, seen);
  }

  private settleStaleToolsAfterCatchUp(key: string): void {
    if (!this.settleToolsPending.delete(key)) return;
    this.store.dispatch(staleToolsSettled({ id: key, ts: this.clock() }));
    this.schedulePersist(key);
  }

  private beginSettle(key: string): void {
    if (!this.session(key)?.connection.settling) this.store.dispatch(settlingSet({ id: key, on: true }));
    this.timersFor(key).arm('settle', () => {
      if (this.session(key)?.connection.settling) this.store.dispatch(settlingSet({ id: key, on: false }));
    }, INITIAL_HISTORY_GRACE_MS);
  }

  private clearSettle(key: string): void {
    this.timersFor(key).clear('settle');
    if (this.session(key)?.connection.settling) this.store.dispatch(settlingSet({ id: key, on: false }));
  }

  // --- inbound session messages ------------------------------------------------------------------
  /** Strip already-answered approvals/forms (decision still sending) from a racing state snapshot. */
  private filterInFlight(message: EventEnvelope): EventEnvelope {
    if (this.inFlightDecisions.size === 0 || message.eventType !== EVENT_TYPE.CONTROL ||
        message.eventSubtype !== SUBTYPE.CONTROL.STATE_SNAPSHOT) {
      return message;
    }
    const snap = message.msg as StateSnapshotMsg;
    return {
      ...message,
      msg: {
        ...snap,
        approvals: (snap.approvals ?? []).filter((a) => !this.inFlightDecisions.has(a.requestId)),
        elicitations: (snap.elicitations ?? []).filter((e) => !this.inFlightDecisions.has(e.requestId)),
      },
    };
  }

  private onMessage(key: string, channel: SessionChannel, message: EventEnvelope): void {
    const before = this.session(key);
    if (!before || this.channelFor(key) !== channel) return;
    if (message.streamEpoch && Number.isSafeInteger(message.streamSequence)) {
      const journalKey = `${message.streamEpoch}:${message.streamSequence}`;
      const position = this.catchUpPositions.get(key);
      if (this.catchUpSeen.get(key)?.has(journalKey) ||
          (position && position.epoch === message.streamEpoch && message.streamSequence! <= position.cursor)) return;
      this.noteJournalEntry(key, journalKey);
    }
    if (message.eventType === EVENT_TYPE.CONTROL) {
      switch (message.eventSubtype) {
        case SUBTYPE.CONTROL.CATCH_UP_PAGE:
          this.applyCatchUpPage(key, message.msg);
          return;
        case SUBTYPE.CONTROL.WATCH_STATE: {
          const granted = message.msg;
          const watch = this.watches.get(key);
          if (watch && granted.watchId === watch.id && granted.level === watch.level && Number.isFinite(granted.leaseMs)) {
            this.armWatchRenewal(key, granted.leaseMs);
          }
          return;
        }
        case SUBTYPE.CONTROL.WORKSPACE_RESULT:
          this.workspaceClients.get(key)?.receive(message.msg);
          return;
        case SUBTYPE.CONTROL.SESSION_STATUS: {
          const status = message.msg;
          const position = this.catchUpPositions.get(key);
          const visible = this.chatIsVisible(key);
          this.store.dispatch(compactStatusReceived({
            id: key, busy: status.busy,
            unreadCount: visible ? before.unreadCount : status.unseenReplies ?? 0,
            pendingApprovals: status.pendingApprovals, pendingForms: status.pendingForms, ts: this.clock(),
          }));
          this.noteAttention(key, before, status.pendingApprovals, status.pendingForms);
          this.scheduleMetaPersist(key);
          if (visible && (!position || position.epoch !== status.epoch || status.cursor > position.cursor)) {
            this.requestCatchUp(key);
          }
          return;
        }
        default:
          break;
      }
    }

    if (message.eventType === EVENT_TYPE.CONTROL && message.eventSubtype === SUBTYPE.CONTROL.STATE_SNAPSHOT) {
      this.stateInFlight.delete(key);
      this.timersFor(key).clear('state');
    }
    // Phone-local receipt time: downstream liveness math must never compare the laptop's clock.
    message.receivedAt = this.clock();
    const prevCwd = before.meta.cwd;
    const prevTitle = before.meta.title;
    const prevReportedTitle = before.meta.reportedTitle;
    const prevRenamed = before.meta.renamed;

    this.recordEvent(key, 'in', message);
    this.store.dispatch(envelopeReceived({ id: key, envelope: this.filterInFlight(message), visible: this.chatIsVisible(key) }));
    if (isUnreadActivity(message)) this.markActivity(key);

    const isControl = message.eventType === EVENT_TYPE.CONTROL;
    const sub = message.eventSubtype;
    if (isControl && (sub === SUBTYPE.CONTROL.HISTORY || sub === SUBTYPE.CONTROL.RECENT_TURNS)) this.clearSettle(key);
    if (isControl && sub === SUBTYPE.CONTROL.CHANNEL_UP) {
      const current = this.session(key);
      if (current && current.transcript.items.length === 0 && current.history.items.length === 0) this.requestCatchUp(key);
    }
    if (isControl && sub === SUBTYPE.CONTROL.CHANNEL_DOWN) {
      this.clearSettle(key);
      this.watches.delete(key);
      if (this.persisted(key)) void patchSession(key, { endedAt: this.clock() });
      void notifySessionEnded(this.session(key)?.connection.endedReason);
    } else if (before.connection.status !== 'live') {
      this.clearSettle(key);
    }

    if (this.persisted(key)) {
      const current = this.session(key);
      if (current) {
        const patch: SavedSessionPatch = {};
        if (current.meta.cwd && current.meta.cwd !== prevCwd) patch.cwd = current.meta.cwd;
        const title = reportedTitle(message);
        if (title && current.meta.reportedTitle !== prevReportedTitle) patch.reportedTitle = current.meta.reportedTitle ?? title;
        if (title && current.meta.title !== prevTitle) patch.title = current.meta.title;
        if (current.meta.renamed !== prevRenamed) patch.renamed = current.meta.renamed ?? false;
        if (Object.keys(patch).length > 0) void patchSession(key, patch);
      }
    }

    if (message.eventType === EVENT_TYPE.APPROVAL && sub === SUBTYPE.APPROVAL.REQUEST) {
      void notifyApprovalRequest(message.msg);
    }
    if (message.eventType === EVENT_TYPE.ELICITATION && sub === SUBTYPE.ELICITATION.REQUEST) {
      void notifyElicitationRequest(message.msg);
    }

    this.schedulePersist(key);
    if (message.streamEpoch && Number.isSafeInteger(message.streamSequence)) {
      // A live tail can race replay; never advance the cursor over a missing journal entry.
      const position = this.catchUpPositions.get(key);
      if (position?.epoch === message.streamEpoch && message.streamSequence === position.cursor + 1) {
        this.applyCatchUpPage(key, {
          epoch: message.streamEpoch, cursor: message.streamSequence!, items: [], hasMore: false, gap: false,
        }, true);
      } else if (this.chatIsVisible(key)) this.requestCatchUp(key);
    }
  }

  /**
   * A status summary says a session not on screen now waits on the user. Summaries carry counts,
   * not requests, so the alert is generic. Future push delivery (HLD "Push") should feed this path.
   */
  private noteAttention(key: string, before: Session, approvals: number, forms: number): void {
    if (this.chatIsVisible(key)) return;
    if (approvals > (before.connection.pendingApprovals ?? 0)) void notifyWaitingOnYou('approval', `${key}:approvals:${approvals}`);
    if (forms > (before.connection.pendingForms ?? 0)) void notifyWaitingOnYou('question', `${key}:forms:${forms}`);
  }

  private markActivity(key: string): void {
    this.store.dispatch(lastEventAtSet({ id: key, ts: this.clock() }));
    this.scheduleMetaPersist(key);
  }

  // --- session actions ---------------------------------------------------------------------------
  setActive(key: string): void {
    const session = this.session(key);
    if (!session) return;
    if (session.connection.archived) {
      this.store.dispatch(archivedSet({ id: key, on: false }));
      if (this.persisted(key)) void patchSession(key, { archived: false });
    }
    if (this.activeId() !== key) this.activateSession(key);
    else if (session.unread && this.chatIsVisible(key)) this.store.dispatch(unreadSet({ id: key, on: false }));
    this.syncStationWatches();
    this.updateWatches();
    this.requestState(key);
    this.requestCatchUp(key);
    if (this.persisted(key)) {
      void setLastActiveSession(key);
      if (this.chatIsVisible(key)) void patchSession(key, { unread: false, unreadCount: 0 });
    }
  }

  /** Ask the laptop for the thread again, on purpose (thread menu, pull to refresh). */
  reloadHistory(key: string): void {
    this.catchUpInFlight.delete(key);
    this.stateInFlight.delete(key);
    this.requestState(key);
    this.requestCatchUp(key);
  }

  /** Pull to refresh: reload a live thread, or retry its laptop right now. */
  refresh(key: string): void {
    const session = this.session(key);
    if (!session) return;
    if (session.connection.status === 'live') this.reloadHistory(key);
    else this.connectDevice(session.meta.deviceChannelId);
  }

  /** Rename to a phone-local label; a blank label restores the latest Copilot title. */
  renameSession(key: string, rawTitle: string): void {
    const session = this.session(key);
    if (!session) return;
    const title = rawTitle.trim();
    if (!title) {
      const fallback = titleFor(session.meta.sessionId, session.meta.cwd, session.meta.reportedTitle);
      this.store.dispatch(titleSet({ id: key, title: fallback, renamed: false }));
      if (this.persisted(key)) void patchSession(key, { title: session.meta.reportedTitle ?? null, renamed: false });
      return;
    }
    this.store.dispatch(titleSet({ id: key, title, renamed: true }));
    if (this.persisted(key)) void patchSession(key, { title, renamed: true });
  }

  async pin(key: string, pinned: boolean): Promise<void> {
    if (!this.session(key)) return;
    this.store.dispatch(pinnedSet({ id: key, pinned }));
    if (this.persisted(key)) await patchSession(key, { pinned });
  }

  /** Move a session out of the active list; it stops streaming until it is opened again. */
  archive(key: string): void {
    if (!this.session(key)) return;
    this.store.dispatch(archivedSet({ id: key, on: true }));
    if (this.persisted(key)) void patchSession(key, { archived: true });
    this.updateWatches();
  }

  /** Forget a session on this phone. If the laptop still runs it, it stays hidden until it ends. */
  async remove(key: string): Promise<void> {
    const session = this.session(key);
    if (!session) return;
    if (session.meta.kind === 'demo') {
      await this.removeDemo(session.meta.deviceChannelId);
      return;
    }
    const stillListed = this.listed.get(session.meta.deviceChannelId)?.has(session.meta.sessionId) === true;
    if (stillListed) {
      this.dismissed.add(key);
      void this.send(key, watchRequest(this.watches.get(key)?.id ?? crypto.randomUUID(), 'off'), false)
        .catch(() => {});
    }
    const wasActive = this.activeId() === key;
    this.dropSession(key);
    await removeSessions([key], stillListed ? [key] : []);
    await clearTranscript(key).catch(() => {});
    await clearEventLog(key).catch(() => {});
    if (wasActive) this.activateNext();
  }

  private dropSession(key: string): void {
    discardTranscriptWrites(key);
    this.closeStream(key);
    this.timers.get(key)?.dispose();
    this.timers.delete(key);
    this.catchUpPositions.delete(key);
    this.catchUpSeen.delete(key);
    this.catchUpSummaries.delete(key);
    this.offlinePrompts.delete(key);
    this.awaitingListing.delete(key);
    this.store.dispatch(sessionRemoved(key));
  }

  private activateNext(): void {
    const next = (this.store.getState().sessions.ids[0] as string | undefined) ?? null;
    if (next) this.setActive(next);
    else this.syncStationWatches();
  }

  private async forgetStored(keys: string[]): Promise<void> {
    await removeSessions(keys);
    await Promise.all(keys.map(async (key) => {
      await clearTranscript(key).catch(() => {});
      await clearEventLog(key).catch(() => {});
    }));
  }

  /**
   * Closed, unpinned sessions are forgotten after a retention window, but only once their laptop
   * has listed what it still runs: a session it lists (or that is live) is never swept.
   */
  private async sweepEndedSessions(channelId?: string): Promise<void> {
    const now = this.clock();
    const { sessions } = await loadSessions().catch(() => ({ sessions: [] as SavedSession[] }));
    const active = this.activeId();
    for (const saved of sessions) {
      if (channelId && saved.deviceChannelId !== channelId) continue;
      if (saved.pinned || saved.key === active || saved.endedAt == null) continue;
      const listed = this.listed.get(saved.deviceChannelId);
      if (!listed || listed.has(saved.sessionId)) continue;
      if (now - saved.endedAt <= ENDED_SESSION_RETENTION_MS) continue;
      if (this.session(saved.key)?.connection.status !== 'ended') continue;
      this.dropSession(saved.key);
      await this.forgetStored([saved.key]);
    }
  }

  // --- user actions on a session -----------------------------------------------------------------
  async sendPrompt(key: string, text: string, attachments?: PromptAttachment[], delivery: PromptDelivery = 'immediate'): Promise<void> {
    const session = this.session(key);
    if (!session) return;
    const wasBusy = session.connection.busy;
    const ts = this.clock();
    const item = makeUserItem(`user-${ts}-${Math.random().toString(36).slice(2, 7)}`, text, ts, attachments, delivery);
    this.store.dispatch(userPromptAppended({ id: key, item }));
    // Immediate prompts start or steer the turn; enqueued ones leave its state alone.
    if (delivery === 'immediate') this.store.dispatch(busySet({ id: key, busy: true, ts }));
    this.schedulePersist(key);
    this.markActivity(key);
    if (!this.streamable(key)) {
      this.failPrompt(key, item.id, wasBusy, delivery);
      this.queueOfflinePrompt(key, item.id);
      return;
    }
    try {
      await this.send(key, prompt(text, attachments, delivery));
    } catch {
      this.failPrompt(key, item.id, wasBusy, delivery);
    }
  }

  private failPrompt(key: string, itemId: string, wasBusy: boolean, delivery: PromptDelivery): void {
    const current = this.session(key);
    if (!current) return;
    // A failed steering message must not make a still-running turn look idle.
    if (delivery === 'immediate' && current.connection.busy) {
      this.store.dispatch(busySet({ id: key, busy: wasBusy, ts: this.clock() }));
    }
    this.store.dispatch(promptFailed({ id: key, itemId, failed: true }));
    this.schedulePersist(key);
  }

  /** A prompt typed while the laptop was unreachable was certainly not delivered: retry it once. */
  private queueOfflinePrompt(key: string, itemId: string): void {
    const queued = this.offlinePrompts.get(key) ?? new Set<string>();
    queued.add(itemId);
    this.offlinePrompts.set(key, queued);
  }

  private retryOfflinePrompts(key: string): void {
    const queued = this.offlinePrompts.get(key);
    if (!queued) return;
    this.offlinePrompts.delete(key);
    for (const itemId of queued) void this.retryPrompt(key, itemId);
  }

  async retryPrompt(key: string, itemId: string): Promise<void> {
    const session = this.session(key);
    const item = session?.transcript.items.find((i) => i.kind === 'user' && i.id === itemId);
    if (!item || item.kind !== 'user') return;
    if (!this.streamable(key)) {
      this.queueOfflinePrompt(key, itemId);
      return;
    }
    this.offlinePrompts.get(key)?.delete(itemId);
    this.store.dispatch(promptFailed({ id: key, itemId, failed: false }));
    this.schedulePersist(key);
    try {
      await this.send(key, prompt(item.text, item.attachments, item.delivery));
    } catch {
      if (!this.session(key)) return;
      this.store.dispatch(promptFailed({ id: key, itemId, failed: true }));
      this.schedulePersist(key);
    }
  }

  async sendApproval(key: string, requestId: string, optionId: string): Promise<void> {
    const session = this.session(key);
    if (!session || this.inFlightDecisions.has(requestId)) return;
    const pending = session.requests.approvals.find((a) => a.requestId === requestId);
    this.inFlightDecisions.add(requestId);
    try {
      await this.store.dispatch(optimistic({
        apply: approvalDismissed({ id: key, requestId }),
        send: () => this.send(key, approvalDecision(requestId, optionId)),
        rollback: (err) => pending
          ? approvalRestored({ id: key, req: pending, error: errMessage(err, 'Could not send your decision — tap again to retry.') })
          : undefined,
      }));
    } finally {
      this.inFlightDecisions.delete(requestId);
    }
  }

  async sendElicitation(
    key: string,
    requestId: string,
    action: 'accept' | 'decline' | 'cancel',
    content?: Record<string, string | number | boolean | string[]>,
  ): Promise<void> {
    const session = this.session(key);
    if (!session || this.inFlightDecisions.has(requestId)) return;
    const pending = session.requests.elicitations.find((e) => e.requestId === requestId);
    this.inFlightDecisions.add(requestId);
    try {
      await this.store.dispatch(optimistic({
        apply: elicitationDismissed({ id: key, requestId }),
        send: () => this.send(key, elicitationResponse(requestId, action, content)),
        rollback: (err) => pending
          ? elicitationRestored({ id: key, req: pending, error: errMessage(err, 'Could not send your answer — try again.') })
          : undefined,
      }));
    } finally {
      this.inFlightDecisions.delete(requestId);
    }
  }

  async sendInterrupt(key: string): Promise<void> {
    if (!this.session(key)) return;
    // Release Stop immediately; the laptop's own activity/tool events stay authoritative.
    this.store.dispatch(interruptRequested({ id: key, ts: this.clock() }));
    try {
      await this.send(key, interrupt());
    } catch (err) {
      this.warn(key, errMessage(err, 'Couldn’t send Stop — tap to retry.'));
    }
  }

  async sendMode(key: string, mode: SessionMode): Promise<void> {
    const session = this.session(key);
    if (!session) return;
    const prev = session.connection.mode;
    this.store.dispatch(modeSet({ id: key, mode, pending: true }));
    try {
      await this.send(key, modeChange(mode));
    } catch {
      this.store.dispatch(modeSet({ id: key, mode: prev }));
      this.warn(key, `Couldn't switch to ${mode} — still in ${prev}.`);
    }
  }

  async sendModelChange(
    key: string,
    change: { modelId?: string; reasoningEffort?: string; approvalMode?: 'manual' | 'assisted' | 'allow-all' },
  ): Promise<void> {
    if (!this.session(key)) return;
    try {
      await this.send(key, modelSet(change));
    } catch {
      this.warn(key, 'Couldn’t change the model — check the connection and try again.');
    }
  }

  async sendCommand(key: string, name: string, input?: string): Promise<void> {
    if (!this.session(key)) return;
    try {
      await this.send(key, invokeCommand(name, input));
    } catch {
      this.warn(key, `Couldn't run ${input ? `/${name} ${input}` : `/${name}`} — tap to retry.`);
    }
  }

  async setVoiceMode(active: boolean, key = this.activeId()): Promise<void> {
    if (!key || this.session(key)?.connection.status !== 'live') return;
    // An advisory hint for the session; never surface errors for it.
    await this.send(key, voiceMode(active)).catch(() => {});
  }

  requestWorkspace(key: string, command: WorkspaceCommand, signal?: AbortSignal): Promise<WorkspaceData> {
    const session = this.session(key);
    if (!session || !this.streamable(key)) {
      return Promise.reject(new Error('Laptop offline. Reconnect to load workspace content.'));
    }
    if (!session.workspaceCapabilities?.includes(SESSION_FILES_CAPABILITY)) {
      return Promise.reject(new Error('Session-file previews require an allowed Weft folder with file sharing on, host directory permissions, and an updated Copilot and Weft.'));
    }
    let client = this.workspaceClients.get(key);
    if (!client) {
      client = new WorkspaceClient((message) => {
        if (!this.streamable(key)) return Promise.reject(new Error('Offline'));
        return this.send(key, message);
      });
      this.workspaceClients.set(key, client);
    }
    return client.request(command, signal);
  }

  private warn(key: string, text: string): void {
    this.store.dispatch(noticeAppended({ id: key, level: 'warning', text, ts: this.clock() }));
    this.schedulePersist(key);
  }

  // --- laptop actions ----------------------------------------------------------------------------
  terminal(channelId: string): TerminalController {
    return this.devices.terminal(channelId);
  }

  openDeviceClipboard(channelId: string): void {
    this.devices.openClipboard(channelId);
  }

  closeDeviceClipboard(channelId: string): void {
    this.devices.closeClipboard(channelId);
  }

  readDeviceClipboard(channelId: string): void {
    this.devices.readClipboard(channelId);
  }

  writeDeviceClipboard(channelId: string, text: string): void {
    this.devices.writeClipboard(channelId, text);
  }

  refreshDeviceKeepAwake(channelId: string): void {
    this.devices.refreshKeepAwake(channelId);
  }

  startDeviceKeepAwake(channelId: string, durationMs: number): void {
    this.devices.startKeepAwake(channelId, durationMs);
  }

  stopDeviceKeepAwake(channelId: string): void {
    this.devices.stopKeepAwake(channelId);
  }

  startDeviceMonitoring(channelId: string): void {
    this.devices.startMonitoring(channelId);
  }

  stopDeviceMonitoring(channelId: string): void {
    this.devices.stopMonitoring(channelId);
  }

  refreshSessions(channelId: string, cwd?: string | null, sort: SessionListSort = 'activity'): void {
    this.devices.refreshSessions(channelId, cwd, sort);
  }

  async setDefaultDevice(channelId: string): Promise<void> {
    await persistDefaultDevice(channelId);
    this.store.dispatch(deviceDefaultSet(channelId));
  }

  /** Unpair a laptop: tell its Station, close the channel and forget its sessions here. */
  async forgetDevice(channelId: string): Promise<void> {
    if (this.device(channelId)?.demo) {
      await this.removeDemo(channelId);
      return;
    }
    await this.sendDevice(channelId, forgetDeviceMessage()).catch(() => {});
    this.devices.forget(channelId);
    for (const pending of [...this.launches.values()]) {
      if (pending.deviceChannelId === channelId) this.finishLaunch(pending.requestId, { ok: false, message: 'The laptop was removed.' });
    }
    const keys = this.sessionsOf(channelId).map((s) => s.id);
    await this.stopStation(channelId);
    const wasActive = keys.includes(this.activeId() ?? '');
    for (const key of keys) this.dropSession(key);
    await this.forgetStored(keys);
    this.listed.delete(channelId);
    await removeDevice(channelId);
    await clearEventLog(channelId).catch(() => {});
    this.store.dispatch(deviceRemoved(channelId));
    if (wasActive) this.activateNext();
  }

  // --- demo --------------------------------------------------------------------------------------
  /** Start the in-app demo laptop and open its scripted session. */
  async addDemo(): Promise<string> {
    const demo = await startDemoStation();
    const channelId = demo.pairing.channelId;
    this.demoStops.set(channelId, demo.stop);
    this.store.dispatch(deviceUpserted({
      ...demo.pairing,
      name: DEMO_LAPTOP_NAME,
      savedAt: this.clock(),
      isDefault: false,
      demo: true,
      folders: null,
      connected: false,
      connecting: true,
      events: [],
    }));
    this.startStation(channelId, this.firstLinkThen(demo.link, () => Promise.reject(new Error('The demo has ended.'))));
    return channelId;
  }

  private async removeDemo(channelId: string): Promise<void> {
    const wasActive = this.sessionsOf(channelId).some((s) => s.id === this.activeId());
    for (const session of this.sessionsOf(channelId)) this.dropSession(session.id);
    this.devices.forget(channelId);
    await this.stopStation(channelId);
    await this.demoStops.get(channelId)?.().catch(() => {});
    this.demoStops.delete(channelId);
    this.store.dispatch(deviceRemoved(channelId));
    if (wasActive) this.activateNext();
  }

  // --- outbound funnel and persistence -----------------------------------------------------------
  private async send(key: string, message: EventEnvelope, record = true): Promise<void> {
    const channel = this.channelFor(key);
    if (!channel || !this.streamable(key)) throw new Error(OFFLINE_SEND_MESSAGE);
    if (record) this.recordEvent(key, 'out', message);
    await channel.send(message);
  }

  private recordEvent(key: string, dir: 'in' | 'out', message: EventEnvelope): void {
    const fallback = dir === 'out' ? getSenderName() : 'Copilot';
    this.store.dispatch(debugAppended({ id: key, event: toDebugEvent(dir, message, (this.eventSeq += 1), fallback) }));
    this.scheduleEventPersist(key);
  }

  private recordDeviceEvent(channelId: string, dir: 'in' | 'out', message: { eventType: string; eventSubtype?: string }): void {
    const device = this.device(channelId);
    // Terminal traffic is private session content: never in diagnostics.
    if (!device || device.demo || isTerminalEnvelope({ eventType: message.eventType, eventSubtype: message.eventSubtype ?? '' })) return;
    const fallback = dir === 'out' ? getSenderName() : (device.name ?? 'Laptop');
    const event = toDebugEvent(dir, message as EventEnvelope, (this.eventSeq += 1), fallback);
    this.store.dispatch(deviceEventAppended({ channelId, event }));
    if (this.deviceEventTimers.has(channelId)) return;
    this.deviceEventTimers.set(channelId, setTimeout(() => {
      this.deviceEventTimers.delete(channelId);
      const current = this.device(channelId);
      if (current) void saveEventLog(channelId, current.events);
    }, PERSIST_THROTTLE_MS));
  }

  private schedulePersist(key: string): void {
    const timers = this.timersFor(key);
    if (!this.persisted(key) || timers.has('save')) return;
    timers.arm('save', () => {
      const pending = this.catchUpWrites.get(key) ?? Promise.resolve();
      const write = pending.then(async () => {
        const s = this.session(key);
        if (s) await saveTranscript(key, { ...toPersisted(toTimelineState(s)), catchUp: this.catchUpPositions.get(key) }, true);
      }).catch(() => {
        if (!this.session(key)) return;
        this.store.dispatch(noticeAppended({
          id: key, noticeId: 'catch-up-storage-error', level: 'warning',
          text: 'Could not save this conversation on your device.', ts: this.clock(),
        }));
      });
      this.catchUpWrites.set(key, write);
    }, PERSIST_THROTTLE_MS);
  }

  private scheduleMetaPersist(key: string): void {
    const timers = this.timersFor(key);
    if (!this.persisted(key) || timers.has('meta')) return;
    timers.arm('meta', () => {
      const s = this.session(key);
      if (s) void patchSession(key, { lastEventAt: s.lastEventAt ?? null, unread: s.unread, unreadCount: s.unreadCount });
    }, META_PERSIST_THROTTLE_MS);
  }

  private scheduleEventPersist(key: string): void {
    const timers = this.timersFor(key);
    if (!this.persisted(key) || timers.has('eventSave')) return;
    timers.arm('eventSave', () => {
      const s = this.session(key);
      if (s) void saveEventLog(key, s.debug);
    }, PERSIST_THROTTLE_MS);
  }

  // --- foreground, background and network triggers -----------------------------------------------
  private handleResume = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const now = this.clock();
    // visibilitychange, pageshow, online and the Capacitor app event often fire together.
    if (this.foreground && now - this.lastResumeAt < RESUME_DEBOUNCE_MS) return;
    this.lastResumeAt = now;
    const wasForeground = this.foreground;
    this.foreground = true;
    this.syncStationWatches();
    for (const station of this.stations.values()) station.wake();
    // A laptop whose grace ran out while hidden keeps its last shown state while the wake verifies it.
    for (const channelId of [...this.offlineOnResume]) {
      this.offlineOnResume.delete(channelId);
      this.armOffline(channelId, RESUME_VERIFY_MS);
    }
    // Coming to the foreground raises the visible chat to detail, which refreshes it.
    this.resendWatches();
    const active = this.activeId();
    if (active && wasForeground) {
      this.requestState(active);
      this.requestCatchUp(active);
    }
    void this.sweepEndedSessions();
  };

  private handleOnline = (): void => {
    this.store.dispatch(phoneNetworkSet({ online: true }));
    for (const station of this.stations.values()) station.wake();
  };

  private handleOffline = (): void => {
    this.store.dispatch(phoneNetworkSet({ online: false }));
  };

  private handleHide = (event?: Event): void => {
    if (event?.type === 'visibilitychange' && document.visibilityState !== 'hidden') return;
    this.foreground = false;
    this.syncStationWatches();
    // In the background no chat is on screen: every session drops to compact, still alerting.
    this.resendWatches();
    this.devices.backgrounded();
  };

  private installResumeTriggers(): void {
    if (typeof window === 'undefined') return;
    const listen = (target: EventTarget, type: string, handler: (event?: Event) => void): void => {
      target.addEventListener(type, handler);
      this.resumeCleanups.push(() => target.removeEventListener(type, handler));
    };
    listen(window, 'online', this.handleOnline);
    listen(window, 'offline', this.handleOffline);
    listen(window, 'pageshow', this.handleResume);
    listen(window, 'pagehide', this.handleHide);
    if (typeof document !== 'undefined') {
      listen(document, 'visibilitychange', this.handleResume);
      listen(document, 'visibilitychange', this.handleHide);
    }
    void Promise.resolve()
      .then(() => App.addListener('appStateChange', ({ isActive }) => {
        if (isActive) this.handleResume();
        else this.handleHide();
      }))
      .then((handle) => {
        if (!handle) return;
        if (this.disposed) void handle.remove();
        else this.resumeCleanups.push(() => { void handle.remove(); });
      })
      .catch(() => {
        // No Capacitor App bridge here; the web triggers above cover it.
      });
  }

  /** Close every channel and timer. Called when the app (or a test) shuts down. */
  dispose(): void {
    this.disposed = true;
    for (const cleanup of this.resumeCleanups) cleanup();
    this.resumeCleanups = [];
    for (const timer of this.watchCooldowns.values()) clearTimeout(timer);
    this.watchCooldowns.clear();
    for (const timers of this.timers.values()) timers.dispose();
    this.timers.clear();
    for (const timer of this.deviceEventTimers.values()) clearTimeout(timer);
    this.deviceEventTimers.clear();
    for (const timer of this.offlineTimers.values()) clearTimeout(timer);
    this.offlineTimers.clear();
    for (const client of this.workspaceClients.values()) client.dispose();
    this.workspaceClients.clear();
    for (const pending of this.launches.values()) clearTimeout(pending.timer);
    this.launches.clear();
    this.devices.dispose();
    for (const stop of this.streams.values()) stop();
    this.streams.clear();
    for (const station of this.stations.values()) void station.stop();
    this.stations.clear();
    for (const stop of this.demoStops.values()) void stop().catch(() => {});
    this.demoStops.clear();
  }
}

export function createSessionRuntime(store?: AppStore): SessionRuntime {
  return new SessionRuntime(store);
}
