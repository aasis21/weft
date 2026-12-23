import { MODES } from '@aasis21/weft-shared';
import type {
  ApprovalRequestMsg,
  DeviceSnapshotMsg,
  DeviceUtilityCode,
  KeepAwakeStatusMsg,
  ElicitationRequestMsg,
  FolderSummary,
  HistoryItem,
  LogLineMsg,
  ModelStateMsg,
  PromptAttachment,
  PromptDelivery,
  SessionMode,
  SpawnMode,
  SessionFolder,
  SessionListSort,
  StoredSession,
} from '@aasis21/weft-shared';
import type { RegisteredDevice } from '@/lib/devices';

/**
 * `connecting`: the laptop's channel is coming up. `live`: Station lists the session and the
 * channel is up. `offline`: no channel to the laptop. `ended`: the session closed on the laptop.
 */
export type SessionStatus = 'connecting' | 'live' | 'offline' | 'ended';

/** `unknown`: the tool finished while the phone was away and catch-up carried no final state. */
export type ToolStatus = 'running' | 'success' | 'error' | 'unknown';

export interface UserItem {
  kind: 'user';
  id: string;
  text: string;
  ts: number;
  failed?: boolean;
  delivery?: PromptDelivery;
  origin?: 'phone' | 'terminal';
  /** This phone prompt already absorbed a laptop echo, so it can't absorb another. */
  echoed?: boolean;
  attachments?: PromptAttachment[];
}

export interface AssistantItem {
  kind: 'assistant';
  id: string;
  text: string;
  ts: number;
}

export interface ToolItem {
  kind: 'tool';
  id: string;
  name: string;
  args?: unknown;
  status: ToolStatus;
  resultPreview?: string;
  startedAt: number;
  finishedAt?: number;
  ts: number;
}

export interface NoticeItem {
  kind: 'notice';
  id: string;
  level: LogLineMsg['level'];
  text: string;
  ts: number;
}

export type TimelineItem = (UserItem | AssistantItem | ToolItem | NoticeItem) & {
  streamEpoch?: string; streamSequence?: number;
};

export type { ApprovalRequestMsg, ElicitationRequestMsg, HistoryItem, PromptAttachment, SessionMode };

export interface DebugEvent {
  id: string;
  dir: 'in' | 'out';
  eventType: string;
  eventSubtype: string;
  senderName: string;
  ts: number;
  msg: unknown;
}

export interface DeviceMonitoringState {
  monitorId: string;
  startedAt: number;
  latestSequence: number;
  snapshot?: DeviceSnapshotMsg;
  error?: string;
}

export interface DeviceClipboardState {
  requestId?: string;
  operation?: 'read' | 'write';
  pending: boolean;
  text?: string;
  code?: DeviceUtilityCode;
}

export interface DeviceKeepAwakeState {
  requestId?: string;
  pending: boolean;
  status?: KeepAwakeStatusMsg;
  code?: DeviceUtilityCode;
}

/** A session is identified by the laptop it runs on and its Copilot session id. */
export function sessionKey(deviceChannelId: string, sessionId: string): string {
  return `${deviceChannelId}:${sessionId}`;
}

export interface SessionMeta {
  /** {@link sessionKey}: the store id of this session. */
  key: string;
  /** The paired laptop (its Station channel) this session runs on. */
  deviceChannelId: string;
  /** Copilot's own session id on that laptop. */
  sessionId: string;
  title: string;
  /** Most recent real title reported by Copilot. Kept separately while a phone-local label is active
   *  so an unchanged report preserves that label but a laptop `/rename` can still take ownership. */
  reportedTitle?: string;
  /** True once the user has renamed this session on the phone. */
  renamed?: boolean;
  cwd: string | null;
  kind: 'live' | 'demo';
  /** Copilot CLI or the Copilot app. */
  addedAt: number;
}

/** `online`: a proven link. `connecting`: first dial or a user retry. `reconnecting`: a healthy link dropped moments ago. */
export type DeviceReachability = 'online' | 'connecting' | 'reconnecting' | 'offline';

export interface DeviceState extends RegisteredDevice {
  /** The in-app demo laptop: never persisted. */
  demo?: boolean;
  /** Allowed folders from Station's snapshot; null until the first snapshot arrives. */
  folders: FolderSummary[] | null;
  /** Station's launch permission mode, the initial selection for Start/Resume. */
  defaultPermissionMode?: SpawnMode;
  /** Device features this Station offers (terminal, clipboard, keep-awake, telemetry...). */
  capabilities?: string[];
  connected: boolean;
  /** A connection attempt is in progress. */
  connecting: boolean;
  /**
   * The laptop's state as every status surface shows it (header, drawer row, session bar), with
   * hysteresis: a dropped link reads `reconnecting` for OFFLINE_AFTER_MS before `offline`.
   * Runtime-only; absent means "derive from connected/connecting".
   */
  reachability?: DeviceReachability;
  /** The phone itself reports no network. Runtime-only. */
  phoneOffline?: boolean;
  /** Last connection error or policy denial worth showing on the device screens. */
  error?: string;
  /** Current page-scoped telemetry lease and newest accepted snapshot. Runtime-only. */
  monitoring?: DeviceMonitoringState;
  /** Exists only while the explicit clipboard sheet is open. Never persist or log text. */
  clipboard?: DeviceClipboardState;
  /** Authoritative station lease; closing its sheet does not stop it. Never persisted. */
  keepAwake?: DeviceKeepAwakeState;
  /** The newest page of resumable sessions from the laptop's Copilot store. Runtime-only. */
  sessions?: StoredSession[];
  /** Runtime-only snapshots keyed by folder + sort; keep cached results visible during refresh. */
  sessionLists?: Record<string, DeviceSessionListCache>;
  /** Per-folder session totals across the whole laptop store. Runtime-only. */
  sessionFolders?: SessionFolder[];
  sessionsLoading?: boolean;
  /** When the phone last tried to connect, so a silent laptop reads "tried Ns ago". Runtime-only. */
  lastAttemptAt?: number;
  /** Raw device-level wire events (Station frames and device control), oldest first. */
  events: DebugEvent[];
}

export interface DeviceSessionListCache {
  sessions?: StoredSession[];
  receivedAt?: number;
  requestId?: string;
  loading: boolean;
  error?: 'session-store-unavailable' | 'request-timeout' | 'request-failed';
}

export function sessionListScopeKey(cwd: string | null, sort: SessionListSort): string {
  return JSON.stringify([cwd, sort]);
}

/** A resume of a closed session, started from that session's screen. */
export interface SessionLaunchState {
  requestId: string;
  state: 'launching' | 'failed';
  message?: string;
}

export interface SessionConnection {
  compact?: boolean;
  pendingApprovals?: number;
  pendingForms?: number;
  status: SessionStatus;
  busy: boolean;
  busyFrom: number | null;
  /** The agent's own one-line description of what it is doing right now. Live-only: the SDK never
   *  persists these, so it can't be recovered on reconnect and is never history. */
  intent: string | null;
  /** When the current thinking block started, on THIS device's clock, or null. */
  thinkingSince: number | null;
  mode: SessionMode;
  pendingMode?: SessionMode;
  /** The session's model, reasoning effort and switchable models, as last reported by the laptop. */
  model?: ModelStateMsg;
  /** Brief post-live grace while the first page of the thread is still arriving. */
  settling: boolean;
  /** The user archived this session: it leaves the active list and stops streaming until reopened. */
  archived: boolean;
  lastHeartbeat: number | null;
  ended: boolean;
  endedReason?: string;
  /** Why the session is not live, in plain words (laptop offline, Station status...). */
  error?: string;
  launch?: SessionLaunchState;
}

export interface SessionHistory {
  items: HistoryItem[];
  cursor: number | null;
  hasMore: boolean;
  loading: boolean;
  latestTurnIndex: number | null;
}

export interface SessionRequests {
  approvals: ApprovalRequestMsg[];
  approvalErrors: Record<string, string>;
  elicitations: ElicitationRequestMsg[];
  elicitationErrors: Record<string, string>;
}

export interface Session {
  workspaceCapabilities?: string[];
  id: string;
  meta: SessionMeta;
  unread: boolean;
  /** Unread host turns/events accrued while this session was not being viewed. */
  unreadCount: number;
  lastEventAt: number | null;
  pinned: boolean;
  transcript: { items: TimelineItem[] };
  history: SessionHistory;
  connection: SessionConnection;
  requests: SessionRequests;
  debug: DebugEvent[];
}

const DEFAULT_MODE = MODES[0] as SessionMode;

export function emptySession(meta: SessionMeta): Session {
  return {
    id: meta.key,
    meta: { ...meta },
    unread: false,
    unreadCount: 0,
    lastEventAt: null,
    pinned: false,
    transcript: { items: [] },
    history: { items: [], cursor: null, hasMore: false, loading: false, latestTurnIndex: null },
    connection: {
      status: 'connecting',
      busy: false,
      busyFrom: null,
      intent: null,
      thinkingSince: null,
      mode: DEFAULT_MODE,
      settling: false,
      archived: false,
      lastHeartbeat: null,
      ended: false,
    },
    requests: { approvals: [], approvalErrors: {}, elicitations: [], elicitationErrors: {} },
    debug: [],
  };
}
