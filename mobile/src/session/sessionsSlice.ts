import { createEntityAdapter, createSlice, type PayloadAction } from '@reduxjs/toolkit';
import { DEVICE_CAPABILITY, EVENT_TYPE, SUBTYPE, clipboardResult } from '@aasis21/weft-shared';
import type {
  ClipboardResultMsg,
  DeviceSnapshotMsg,
  DeviceUtilityCode,
  EventEnvelope,
  FolderSummary,
  HistoryMsg,
  KeepAwakeStatusMsg,
  SessionFolder,
  SessionListSort,
  SessionSummary,
  SpawnMode,
  StationStatus,
  StoredSession,
} from '@aasis21/weft-shared';
import { EVENT_LOG_CAP, redactClipboardEvent } from '@/lib/eventLog';
import type {
  ApprovalRequestMsg,
  DebugEvent,
  DeviceReachability,
  DeviceSessionListCache,
  DeviceState,
  ElicitationRequestMsg,
  NoticeItem,
  Session,
  SessionLaunchState,
  SessionStatus,
  UserItem,
} from './model';
import { sessionListScopeKey } from './model';
import type { DeviceHealthCache } from '@/lib/devices';
import {
  applyEnvelope,
  applyReportedTitle,
  orderCaughtUpEnvelope,
  appendNotice,
  appendUser,
  dismissApproval,
  dismissElicitation,
  markInterrupted,
  mergeHistoryPage,
  restoreApproval,
  restoreElicitation,
  setUserFailed,
  settleStaleTools,
} from './reducers/applyEnvelope';

const DEVICE_EVENT_LOG_CAP = 100;

function isCollapsibleEvent(event: DebugEvent): boolean {
  return (
    (event.eventType === EVENT_TYPE.CONTROL &&
      (event.eventSubtype === SUBTYPE.CONTROL.HEARTBEAT ||
        event.eventSubtype === SUBTYPE.CONTROL.DEVICE_SNAPSHOT)) ||
    (event.eventType === 'station' && (event.eventSubtype === 'ping' || event.eventSubtype === 'pong' || event.eventSubtype === 'watch'))
  );
}

/** Keep high-frequency liveness and telemetry visible without letting repeated samples crowd
 *  substantive control events out of the bounded log. */
function appendEvent(list: DebugEvent[], event: DebugEvent, cap: number): DebugEvent[] {
  event = redactClipboardEvent(event);
  const last = list[list.length - 1];
  if (last && isCollapsibleEvent(event) && last.eventSubtype === event.eventSubtype && last.dir === event.dir) {
    return [...list.slice(0, -1), event].slice(-cap);
  }
  return [...list, event].slice(-cap);
}

export const sessionsAdapter = createEntityAdapter<Session>();

export const sessionsInitialState = sessionsAdapter.getInitialState({
  activeId: null as string | null,
  ready: false,
  devices: [] as DeviceState[],
});

export type SessionsState = typeof sessionsInitialState;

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

function alreadyRetained(session: Session, message: EventEnvelope): boolean {
  if (message.eventType === EVENT_TYPE.STREAM) {
    switch (message.eventSubtype) {
      case SUBTYPE.STREAM.ASSISTANT_MESSAGE:
        return session.transcript.items.some((item) => item.kind === 'assistant' &&
          item.id === message.msg.messageId && item.text === message.msg.content);
      case SUBTYPE.STREAM.TOOL_START:
        return session.transcript.items.some((item) => item.kind === 'tool' && item.id === message.msg.toolCallId);
      case SUBTYPE.STREAM.TOOL_COMPLETE:
        return session.transcript.items.some((item) => item.kind === 'tool' &&
          item.id === message.msg.toolCallId && item.status === (message.msg.success ? 'success' : 'error') &&
          item.resultPreview === message.msg.resultPreview);
    }
  }
  if (message.eventType === EVENT_TYPE.APPROVAL && message.eventSubtype === SUBTYPE.APPROVAL.REQUEST) {
    return session.requests.approvals.some((request) => request.requestId === message.msg.requestId);
  }
  if (message.eventType === EVENT_TYPE.ELICITATION && message.eventSubtype === SUBTYPE.ELICITATION.REQUEST) {
    return session.requests.elicitations.some((request) => request.requestId === message.msg.requestId);
  }
  return false;
}

function findDevice(state: SessionsState, channelId: string): DeviceState | undefined {
  return state.devices.find((d) => d.channelId === channelId);
}

function clearDeviceUtilities(device: DeviceState): void {
  device.clipboard = undefined;
  device.keepAwake = undefined;
}

const sessionsSlice = createSlice({
  name: 'sessions',
  initialState: sessionsInitialState,
  reducers: {
    devicesHydrated(state, action: PayloadAction<DeviceState[]>) {
      state.devices = action.payload;
    },
    deviceUpserted(state, action: PayloadAction<DeviceState>) {
      const incoming = action.payload;
      const existing = findDevice(state, incoming.channelId);
      const merged: DeviceState = {
        ...existing,
        ...incoming,
        folders: incoming.folders ?? existing?.folders ?? null,
        events: incoming.events ?? existing?.events ?? [],
      };
      state.devices = [...state.devices.filter((d) => d.channelId !== incoming.channelId), merged];
    },
    deviceRemoved(state, action: PayloadAction<string>) {
      state.devices = state.devices.filter((d) => d.channelId !== action.payload);
      if (state.devices.length > 0 && !state.devices.some((d) => d.isDefault)) {
        state.devices[0]!.isDefault = true;
      }
    },
    deviceDefaultSet(state, action: PayloadAction<string>) {
      for (const device of state.devices) device.isDefault = device.channelId === action.payload;
    },
    /** The Station channel changed state. Only an inbound frame proves the laptop is there (see deviceSeen). */
    deviceConnectionSet(
      state,
      action: PayloadAction<{ channelId: string; connected: boolean; connecting: boolean; error?: string; attemptAt?: number }>,
    ) {
      const device = findDevice(state, action.payload.channelId);
      if (!device) return;
      device.connected = action.payload.connected;
      device.connecting = action.payload.connecting;
      if (action.payload.attemptAt !== undefined) device.lastAttemptAt = action.payload.attemptAt;
      if (action.payload.error !== undefined || action.payload.connected) device.error = action.payload.error;
      if (!action.payload.connected) clearDeviceUtilities(device);
    },
    /** Station's snapshot: allowed folders, features, launch mode, version and name. */
    deviceSnapshotApplied(
      state,
      action: PayloadAction<{
        channelId: string;
        folders: FolderSummary[];
        capabilities: string[];
        deviceName?: string | null;
        defaultPermissionMode: SpawnMode;
        stationVersion?: string | null;
        stationStatus: StationStatus;
        receivedAt: number;
      }>,
    ) {
      const device = findDevice(state, action.payload.channelId);
      if (!device) return;
      device.folders = action.payload.folders;
      device.capabilities = action.payload.capabilities;
      device.defaultPermissionMode = action.payload.defaultPermissionMode;
      device.stationStatus = action.payload.stationStatus;
      device.lastSeenAt = action.payload.receivedAt;
      if (action.payload.deviceName) device.name = action.payload.deviceName;
      if (action.payload.stationVersion) device.appVersion = action.payload.stationVersion;
      if (!device.capabilities.includes(DEVICE_CAPABILITY.CLIPBOARD_V1)) device.clipboard = undefined;
      if (!device.capabilities.includes(DEVICE_CAPABILITY.KEEP_AWAKE_V1)) device.keepAwake = undefined;
    },
    deviceStationStatusSet(state, action: PayloadAction<{ channelId: string; status: StationStatus }>) {
      const device = findDevice(state, action.payload.channelId);
      if (device) device.stationStatus = action.payload.status;
    },
    deviceReachabilitySet(state, action: PayloadAction<{ channelId: string; reachability: DeviceReachability }>) {
      const device = findDevice(state, action.payload.channelId);
      if (device) device.reachability = action.payload.reachability;
    },
    /** The phone's own network went up or down (applies to every laptop). */
    phoneNetworkSet(state, action: PayloadAction<{ online: boolean }>) {
      for (const device of state.devices) {
        if (action.payload.online) delete device.phoneOffline;
        else device.phoneOffline = true;
      }
    },
    deviceClipboardOpened(state, action: PayloadAction<string>) {
      const device = findDevice(state, action.payload);
      if (device) device.clipboard = { pending: false };
    },
    deviceClipboardCleared(state, action: PayloadAction<string>) {
      const device = findDevice(state, action.payload);
      if (device) device.clipboard = undefined;
    },
    deviceClipboardStarted(state, action: PayloadAction<{ channelId: string; requestId: string; operation: 'read' | 'write' }>) {
      const device = findDevice(state, action.payload.channelId);
      if (device?.clipboard) device.clipboard = {
        pending: true, requestId: action.payload.requestId, operation: action.payload.operation,
      };
    },
    deviceClipboardResultReceived(state, action: PayloadAction<{ channelId: string; result: ClipboardResultMsg }>) {
      const clipboard = findDevice(state, action.payload.channelId)?.clipboard;
      const result = action.payload.result;
      if (!clipboard?.pending || clipboard.requestId !== result.requestId || clipboard.operation !== result.operation) return;
      const safe = clipboardResult(result.requestId, result.operation, result.code, result.text).msg;
      clipboard.pending = false;
      clipboard.requestId = undefined;
      clipboard.code = safe.code;
      clipboard.text = safe.text;
    },
    deviceKeepAwakeStarted(state, action: PayloadAction<{ channelId: string; requestId: string }>) {
      const device = findDevice(state, action.payload.channelId);
      if (device) device.keepAwake = {
        ...device.keepAwake, pending: true, requestId: action.payload.requestId, code: undefined,
      };
    },
    deviceKeepAwakeFailed(state, action: PayloadAction<{ channelId: string; requestId: string; code: DeviceUtilityCode }>) {
      const awake = findDevice(state, action.payload.channelId)?.keepAwake;
      if (awake?.requestId !== action.payload.requestId) return;
      awake.pending = false;
      awake.requestId = undefined;
      awake.code = action.payload.code;
    },
    deviceKeepAwakeStatusReceived(state, action: PayloadAction<{ channelId: string; status: KeepAwakeStatusMsg }>) {
      const device = findDevice(state, action.payload.channelId);
      const status = action.payload.status;
      if (!device?.connected || !device.capabilities?.includes(DEVICE_CAPABILITY.KEEP_AWAKE_V1)) return;
      const awake = device.keepAwake;
      if (status.requestId !== null && status.requestId !== awake?.requestId) return;
      if (status.requestId === null && (!awake?.status || status.revision <= awake.status.revision)) return;
      device.keepAwake ??= { pending: false };
      if (status.requestId !== null) {
        device.keepAwake.pending = false;
        device.keepAwake.requestId = undefined;
        device.keepAwake.code = status.code;
      } else if (!device.keepAwake.pending) {
        device.keepAwake.code = status.code;
      }
      if (!awake?.status || status.revision >= awake.status.revision) device.keepAwake.status = status;
    },
    deviceUtilitiesCleared(state, action: PayloadAction<string>) {
      const device = findDevice(state, action.payload);
      if (device) clearDeviceUtilities(device);
    },
    deviceMonitoringStarted(
      state,
      action: PayloadAction<{ channelId: string; monitorId: string; startedAt: number }>,
    ) {
      const device = findDevice(state, action.payload.channelId);
      if (device) {
        device.monitoring = {
          monitorId: action.payload.monitorId,
          startedAt: action.payload.startedAt,
          latestSequence: -1,
        };
      }
    },
    deviceMonitoringStopped(state, action: PayloadAction<{ channelId: string; monitorId: string }>) {
      const device = findDevice(state, action.payload.channelId);
      if (device?.monitoring?.monitorId === action.payload.monitorId) device.monitoring = undefined;
    },
    deviceMonitoringFailed(state, action: PayloadAction<{ channelId: string; monitorId: string; error: string }>) {
      const device = findDevice(state, action.payload.channelId);
      if (device?.monitoring?.monitorId === action.payload.monitorId) device.monitoring.error = action.payload.error;
    },
    deviceSnapshotReceived(state, action: PayloadAction<{ channelId: string; snapshot: DeviceSnapshotMsg }>) {
      const monitoring = findDevice(state, action.payload.channelId)?.monitoring;
      const snapshot = action.payload.snapshot;
      if (!monitoring || snapshot.monitorId !== monitoring.monitorId || snapshot.sequence <= monitoring.latestSequence) {
        return;
      }
      monitoring.latestSequence = snapshot.sequence;
      monitoring.snapshot = snapshot;
      monitoring.error = undefined;
    },
    deviceHealthCached(state, action: PayloadAction<{ channelId: string; cachedHealth: DeviceHealthCache }>) {
      const device = findDevice(state, action.payload.channelId);
      if (device) device.cachedHealth = action.payload.cachedHealth;
    },
    deviceSessionListRefreshStarted(
      state,
      action: PayloadAction<{ channelId: string; cwd: string | null; sort: SessionListSort; requestId: string }>,
    ) {
      const { channelId, cwd, sort, requestId } = action.payload;
      const device = findDevice(state, channelId);
      if (!device) return;
      const key = sessionListScopeKey(cwd, sort);
      const previous = device.sessionLists?.[key];
      const next: DeviceSessionListCache = { ...previous, loading: true, requestId, error: undefined };
      device.sessionLists = { ...device.sessionLists, [key]: next };
      device.sessionsLoading = true;
    },
    // Keep each folder/sort result separately, replacing only the matching snapshot.
    deviceSessionsReceived(
      state,
      action: PayloadAction<{
        channelId: string;
        cwd: string | null;
        sort: SessionListSort;
        requestId: string;
        receivedAt: number;
        sessions: StoredSession[];
        folders?: SessionFolder[];
      }>,
    ) {
      const device = findDevice(state, action.payload.channelId);
      if (!device) return;
      const key = sessionListScopeKey(action.payload.cwd, action.payload.sort);
      const cached = device.sessionLists?.[key];
      if (!cached || cached.requestId !== action.payload.requestId) return;
      device.sessionLists = {
        ...device.sessionLists,
        [key]: { sessions: action.payload.sessions, receivedAt: action.payload.receivedAt, loading: false },
      };
      device.sessions = action.payload.sessions;
      if (action.payload.folders) device.sessionFolders = action.payload.folders;
      device.sessionsLoading = false;
    },
    deviceSessionListRefreshFailed(
      state,
      action: PayloadAction<{
        channelId: string;
        cwd: string | null;
        sort: SessionListSort;
        requestId: string;
        error: DeviceSessionListCache['error'];
      }>,
    ) {
      const { channelId, cwd, sort, requestId, error } = action.payload;
      const device = findDevice(state, channelId);
      const cached = device?.sessionLists?.[sessionListScopeKey(cwd, sort)];
      if (!device || !cached || cached.requestId !== requestId) return;
      cached.loading = false;
      cached.requestId = undefined;
      cached.error = error;
      device.sessionsLoading = false;
    },
    deviceSessionListRefreshCancelled(
      state,
      action: PayloadAction<{ channelId: string; cwd: string | null; sort: SessionListSort; requestId: string }>,
    ) {
      const { channelId, cwd, sort, requestId } = action.payload;
      const device = findDevice(state, channelId);
      const cached = device?.sessionLists?.[sessionListScopeKey(cwd, sort)];
      if (!device || !cached || cached.requestId !== requestId) return;
      cached.loading = false;
      cached.requestId = undefined;
      device.sessionsLoading = false;
    },
    deviceErrorSet(state, action: PayloadAction<{ channelId: string; error?: string }>) {
      const device = findDevice(state, action.payload.channelId);
      if (device) device.error = action.payload.error;
    },
    /** Something arrived from the laptop: it is alive right now. Phone-side actions never stamp this. */
    deviceSeen(state, action: PayloadAction<{ channelId: string; at: number }>) {
      const device = findDevice(state, action.payload.channelId);
      if (device) device.lastSeenAt = action.payload.at;
    },
    deviceLastFolderSet(state, action: PayloadAction<{ channelId: string; folderPath: string }>) {
      const device = findDevice(state, action.payload.channelId);
      if (device) device.lastFolderPath = action.payload.folderPath;
    },
    deviceEventAppended(state, action: PayloadAction<{ channelId: string; event: DebugEvent }>) {
      const device = findDevice(state, action.payload.channelId);
      if (device) device.events = appendEvent(device.events, action.payload.event, DEVICE_EVENT_LOG_CAP);
    },
    sessionAdded: sessionsAdapter.addOne,
    sessionRemoved(state, action: PayloadAction<string>) {
      sessionsAdapter.removeOne(state, action.payload);
      if (state.activeId === action.payload) state.activeId = null;
    },
    sessionActivated(state, action: PayloadAction<string | { id: string; viewed: boolean }>) {
      const id = typeof action.payload === 'string' ? action.payload : action.payload.id;
      state.activeId = id;
      const session = state.entities[id];
      if (session && (typeof action.payload === 'string' || action.payload.viewed)) {
        session.unread = false;
        session.unreadCount = 0;
      }
    },
    /** Station listed the session: refresh what its summary says about it. */
    sessionSummaryApplied(state, action: PayloadAction<{ id: string; summary: SessionSummary }>) {
      const session = state.entities[action.payload.id];
      if (!session) return;
      const { summary } = action.payload;
      applyReportedTitle(session, summary.title || null);
      if (summary.cwd) session.meta.cwd = summary.cwd;
      if (typeof summary.busy === 'boolean') session.connection.busy = summary.busy;
      session.connection.pendingApprovals = summary.pendingApprovals;
      session.connection.pendingForms = summary.pendingForms;
      session.connection.ended = false;
      session.connection.endedReason = undefined;
    },
    envelopeReceived(state, action: PayloadAction<{ id: string; envelope: EventEnvelope; visible?: boolean; countUnread?: boolean }>) {
      const session = state.entities[action.payload.id];
      if (!session) return;
      const duplicate = alreadyRetained(session, action.payload.envelope);
      const compact = session.connection.compact;
      applyEnvelope(session, action.payload.envelope);
      if (action.payload.countUnread === false && compact) session.connection.compact = true;
      orderCaughtUpEnvelope(session, action.payload.envelope);
      if (!duplicate && action.payload.countUnread !== false && isUnreadActivity(action.payload.envelope)) {
        session.lastEventAt = action.payload.envelope.ts;
        if (!(action.payload.visible ?? (action.payload.id === state.activeId))) {
          session.unread = true;
          session.unreadCount += 1;
        } else {
          session.unread = false;
          session.unreadCount = 0;
        }
      }
    },
    userPromptAppended(state, action: PayloadAction<{ id: string; item: UserItem }>) {
      const session = state.entities[action.payload.id];
      if (session) appendUser(session, action.payload.item);
    },
    noticeAppended(
      state,
      action: PayloadAction<{ id: string; level: NoticeItem['level']; text: string; ts: number; noticeId?: string }>,
    ) {
      const session = state.entities[action.payload.id];
      if (session) appendNotice(session, action.payload.level, action.payload.text, action.payload.ts, action.payload.noticeId);
    },
    compactStatusReceived(state, action: PayloadAction<{
      id: string; busy: boolean; unreadCount: number; pendingApprovals: number; pendingForms: number; ts: number;
    }>) {
      const session = state.entities[action.payload.id];
      if (!session) return;
      session.connection.compact = true;
      session.connection.busy = action.payload.busy;
      session.connection.status = 'live';
      session.connection.error = undefined;
      session.connection.lastHeartbeat = action.payload.ts;
      session.connection.pendingApprovals = action.payload.pendingApprovals;
      session.connection.pendingForms = action.payload.pendingForms;
      session.unreadCount = action.payload.unreadCount;
      session.unread = action.payload.unreadCount > 0;
    },
    promptFailed(state, action: PayloadAction<{ id: string; itemId: string; failed: boolean }>) {
      const session = state.entities[action.payload.id];
      if (session) setUserFailed(session, action.payload.itemId, action.payload.failed);
    },
    approvalDismissed(state, action: PayloadAction<{ id: string; requestId: string }>) {
      const session = state.entities[action.payload.id];
      if (session) dismissApproval(session, action.payload.requestId);
    },
    elicitationDismissed(state, action: PayloadAction<{ id: string; requestId: string }>) {
      const session = state.entities[action.payload.id];
      if (session) dismissElicitation(session, action.payload.requestId);
    },
    approvalRestored(state, action: PayloadAction<{ id: string; req: ApprovalRequestMsg; error?: string }>) {
      const session = state.entities[action.payload.id];
      if (session) restoreApproval(session, action.payload.req, action.payload.error ?? 'send failed');
    },
    elicitationRestored(state, action: PayloadAction<{ id: string; req: ElicitationRequestMsg; error?: string }>) {
      const session = state.entities[action.payload.id];
      if (session) restoreElicitation(session, action.payload.req, action.payload.error ?? 'send failed');
    },
    modeSet(state, action: PayloadAction<{ id: string; mode: Session['connection']['mode']; pending?: boolean }>) {
      const session = state.entities[action.payload.id];
      if (session) {
        session.connection.mode = action.payload.mode;
        if (action.payload.pending) session.connection.pendingMode = action.payload.mode;
        else delete session.connection.pendingMode;
      }
    },
    busySet(state, action: PayloadAction<{ id: string; busy: boolean; ts?: number }>) {
      const session = state.entities[action.payload.id];
      if (session) {
        session.connection.busy = action.payload.busy;
        session.connection.busyFrom = action.payload.ts ?? Date.now();
      }
    },
    interruptRequested(state, action: PayloadAction<{ id: string; ts: number }>) {
      const session = state.entities[action.payload.id];
      if (session) markInterrupted(session, action.payload.ts);
    },
    statusSet(state, action: PayloadAction<{ id: string; status: SessionStatus; error?: string }>) {
      const session = state.entities[action.payload.id];
      if (!session) return;
      session.connection.status = action.payload.status;
      session.connection.error = action.payload.error;
      if (action.payload.status !== 'live') session.connection.busy = false;
      if (action.payload.status !== 'ended') {
        session.connection.ended = false;
        session.connection.endedReason = undefined;
      }
    },
    /** The session closed on the laptop (it left Station's list). */
    endedSet(state, action: PayloadAction<{ id: string; reason?: string }>) {
      const session = state.entities[action.payload.id];
      if (!session) return;
      session.connection.ended = true;
      session.connection.endedReason = action.payload.reason;
      session.connection.status = 'ended';
      session.connection.error = undefined;
      session.connection.busy = false;
      session.connection.intent = null;
      session.connection.thinkingSince = null;
    },
    sessionLaunchSet(state, action: PayloadAction<{ id: string; launch: SessionLaunchState | null }>) {
      const session = state.entities[action.payload.id];
      if (!session) return;
      if (action.payload.launch) session.connection.launch = action.payload.launch;
      else delete session.connection.launch;
    },
    archivedSet(state, action: PayloadAction<{ id: string; on: boolean }>) {
      const session = state.entities[action.payload.id];
      if (session) session.connection.archived = action.payload.on;
    },
    pinnedSet(state, action: PayloadAction<{ id: string; pinned: boolean }>) {
      const session = state.entities[action.payload.id];
      if (session) session.pinned = action.payload.pinned;
    },
    historyLoadingSet(state, action: PayloadAction<{ id: string; loading: boolean }>) {
      const session = state.entities[action.payload.id];
      if (session) session.history.loading = action.payload.loading;
    },
    settlingSet(state, action: PayloadAction<{ id: string; on: boolean }>) {
      const session = state.entities[action.payload.id];
      if (session) session.connection.settling = action.payload.on;
    },
    unreadSet(state, action: PayloadAction<{ id: string; on: boolean }>) {
      const session = state.entities[action.payload.id];
      if (session) {
        session.unread = action.payload.on;
        if (!action.payload.on) session.unreadCount = 0;
        else if (session.unreadCount === 0) session.unreadCount = 1;
      }
    },
    lastEventAtSet(state, action: PayloadAction<{ id: string; ts: number | null }>) {
      const session = state.entities[action.payload.id];
      if (session) session.lastEventAt = action.payload.ts;
    },
    titleSet(state, action: PayloadAction<{ id: string; title: string; renamed?: boolean }>) {
      const session = state.entities[action.payload.id];
      if (session) {
        session.meta.title = action.payload.title;
        if (action.payload.renamed !== undefined) session.meta.renamed = action.payload.renamed;
      }
    },
    debugAppended(state, action: PayloadAction<{ id: string; event: DebugEvent }>) {
      const session = state.entities[action.payload.id];
      if (session) session.debug = appendEvent(session.debug, action.payload.event, EVENT_LOG_CAP);
    },
    readySet(state, action: PayloadAction<boolean>) {
      state.ready = action.payload;
    },
    historyPageMerged(state, action: PayloadAction<{ id: string; page: HistoryMsg }>) {
      const session = state.entities[action.payload.id];
      if (session) mergeHistoryPage(session, action.payload.page);
    },
    staleToolsSettled(state, action: PayloadAction<{ id: string; ts: number }>) {
      const session = state.entities[action.payload.id];
      if (session) settleStaleTools(session, action.payload.ts);
    },
  },
});

export const {
  devicesHydrated,
  deviceUpserted,
  deviceRemoved,
  deviceDefaultSet,
  deviceConnectionSet,
  deviceSnapshotApplied,
  deviceStationStatusSet,
  deviceReachabilitySet,
  phoneNetworkSet,
  deviceClipboardOpened,
  deviceClipboardCleared,
  deviceClipboardStarted,
  deviceClipboardResultReceived,
  deviceKeepAwakeStarted,
  deviceKeepAwakeFailed,
  deviceKeepAwakeStatusReceived,
  deviceUtilitiesCleared,
  deviceMonitoringStarted,
  deviceMonitoringStopped,
  deviceMonitoringFailed,
  deviceSnapshotReceived,
  deviceHealthCached,
  deviceSessionListRefreshStarted,
  deviceSessionsReceived,
  deviceSessionListRefreshFailed,
  deviceSessionListRefreshCancelled,
  deviceErrorSet,
  deviceSeen,
  deviceLastFolderSet,
  deviceEventAppended,
  sessionAdded,
  sessionRemoved,
  sessionActivated,
  sessionSummaryApplied,
  envelopeReceived,
  userPromptAppended,
  noticeAppended,
  compactStatusReceived,
  promptFailed,
  approvalDismissed,
  elicitationDismissed,
  approvalRestored,
  elicitationRestored,
  modeSet,
  busySet,
  interruptRequested,
  statusSet,
  endedSet,
  sessionLaunchSet,
  archivedSet,
  pinnedSet,
  historyLoadingSet,
  settlingSet,
  unreadSet,
  lastEventAtSet,
  titleSet,
  debugAppended,
  readySet,
  historyPageMerged,
  staleToolsSettled,
} = sessionsSlice.actions;

export const sessionsSelectors = sessionsAdapter.getSelectors();
export const sessionsReducer = sessionsSlice.reducer;
export default sessionsReducer;
