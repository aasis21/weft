import type { EventEnvelope } from "./messages";

export declare const STATION_PROTOCOL_VERSION: 4;

export declare const STATION_TOPIC: {
  readonly STATION: "station";
  readonly SESSION: "session";
};

export declare const STATION_FRAME: {
  readonly HELLO: "hello";
  readonly SNAPSHOT: "snapshot";
  readonly SESSIONS: "sessions";
  readonly STATUS: "status";
  readonly WATCH: "watch";
  readonly PING: "ping";
  readonly PONG: "pong";
  readonly START: "start";
  readonly RESUME: "resume";
  readonly LAUNCH: "launch";
  readonly DENIED: "denied";
};
export type StationFrameType = (typeof STATION_FRAME)[keyof typeof STATION_FRAME];

export declare const STATION_STATUS: {
  readonly STARTING: "starting";
  readonly ONLINE: "online";
  readonly WAITING_NETWORK: "waiting-network";
  readonly TUNNEL_REPAIRING: "tunnel-repairing";
  readonly AUTH_REQUIRED: "auth-required";
  readonly NEEDS_NEW_QR: "needs-new-qr";
  readonly RELAY_UNAVAILABLE: "relay-unavailable";
};
export type StationStatus = (typeof STATION_STATUS)[keyof typeof STATION_STATUS];

export declare const LAUNCH_STATE: {
  readonly LAUNCHING: "launching";
  readonly CONNECTED: "connected";
  readonly FAILED: "failed";
  readonly TIMEOUT: "timeout";
};
export type LaunchState = (typeof LAUNCH_STATE)[keyof typeof LAUNCH_STATE];

export declare const DENIAL_REASON: {
  readonly FOLDER_NOT_ALLOWED: "folder-not-allowed";
  readonly START_NOT_ALLOWED: "start-not-allowed";
  readonly SESSION_HIDDEN: "session-hidden";
  readonly SESSION_NOT_FOUND: "session-not-found";
  readonly FILES_NOT_ALLOWED: "files-not-allowed";
  readonly TERMINAL_DISABLED: "terminal-disabled";
};
export type DenialReason = (typeof DENIAL_REASON)[keyof typeof DENIAL_REASON];

export declare const STATION_TIMING: {
  readonly PING_FOREGROUND_MS: number;
  readonly PING_BACKGROUND_MS: number;
  readonly PONG_TIMEOUT_MS: number;
  readonly PHONE_SILENCE_MS: number;
  readonly PHONE_FOREGROUND_SILENCE_MS: number;
  readonly LEASE_MS: number;
  readonly WATCH_RENEW_MS: number;
  readonly RECONNECT_MAX_FOREGROUND_MS: number;
  readonly SESSIONS_DEBOUNCE_MS: number;
  readonly LAUNCH_DIAGNOSE_AFTER_MS: number;
  readonly LAUNCH_TOKEN_TTL_MS: number;
};

export interface SessionSummary {
  sessionId: string;
  title: string;
  cwd: string;
  host: "cli" | "app";
  connectedAt: number | null;
  lastActivityAt: number | null;
  busy: boolean | null;
  pendingApprovals: number;
  pendingForms: number;
}

export interface FolderSummary {
  path: string;
  name: string;
  /** Phone may start sessions here. */
  start: boolean;
  /** Phone may browse files here. */
  files: boolean;
  isDefault: boolean;
}

interface StationFrameBase<S extends StationFrameType> {
  eventType: "station";
  eventSubtype: S;
  v: 4;
}

export interface StationHelloFrame extends StationFrameBase<"hello"> {
  appVersion: string | null;
  activeSessionId: string | null;
  foreground: boolean;
}
export interface StationSnapshotFrame extends StationFrameBase<"snapshot"> {
  stationVersion: string;
  deviceName: string;
  status: StationStatus;
  sessions: SessionSummary[];
  folders: FolderSummary[];
  capabilities: string[];
  /** Approvals for sessions started from the phone. */
  launchPermissionMode: "ask" | "allow-all";
}
export interface StationSessionsFrame extends StationFrameBase<"sessions"> {
  sessions: SessionSummary[];
}
export interface StationStatusFrame extends StationFrameBase<"status"> {
  status: StationStatus;
  detail: string | null;
  since: number;
}
export interface StationWatchFrame extends StationFrameBase<"watch"> {
  activeSessionId: string | null;
  foreground: boolean;
}
export interface StationPingFrame extends StationFrameBase<"ping"> { id: string }
export interface StationPongFrame extends StationFrameBase<"pong"> { id: string }
export interface StationStartFrame extends StationFrameBase<"start"> {
  requestId: string;
  folder: string;
  prompt: string | null;
  permissionMode: string | null;
}
export interface StationResumeFrame extends StationFrameBase<"resume"> {
  requestId: string;
  sessionId: string;
}
export interface StationLaunchFrame extends StationFrameBase<"launch"> {
  requestId: string;
  state: LaunchState;
  sessionId: string | null;
  reason: string | null;
  message: string | null;
}
export interface StationDeniedFrame extends StationFrameBase<"denied"> {
  request: string;
  reason: DenialReason | string;
  requestId: string | null;
  sessionId: string | null;
}

export type StationFrame =
  | StationHelloFrame
  | StationSnapshotFrame
  | StationSessionsFrame
  | StationStatusFrame
  | StationWatchFrame
  | StationPingFrame
  | StationPongFrame
  | StationStartFrame
  | StationResumeFrame
  | StationLaunchFrame
  | StationDeniedFrame;

export interface SessionFrame {
  eventType: "session";
  v: 4;
  /** The session this wrapped message belongs to. */
  routeSessionId: string;
  message: EventEnvelope;
}

export declare function isValidSessionId(value: unknown): value is string;
export declare function sessionFrame(sessionId: string, message: EventEnvelope): SessionFrame;
export declare function parseSessionFrame(value: unknown): { sessionId: string; message: EventEnvelope } | null;
export declare function parseStationFrame(value: unknown): StationFrame | null;

export declare function stationHello(opts?: { appVersion?: string | null; activeSessionId?: string | null; foreground?: boolean }): StationHelloFrame;
export declare function stationSnapshot(body: {
  stationVersion: string;
  deviceName: string;
  status: StationStatus;
  sessions?: Partial<SessionSummary>[];
  folders?: Partial<FolderSummary>[];
  capabilities?: string[];
  launchPermissionMode?: "ask" | "allow-all";
}): StationSnapshotFrame;
export declare function stationSessions(sessions?: Partial<SessionSummary>[]): StationSessionsFrame;
export declare function stationStatus(status: StationStatus, opts?: { detail?: string | null; since?: number }): StationStatusFrame;
export declare function stationWatch(opts?: { activeSessionId?: string | null; foreground?: boolean }): StationWatchFrame;
export declare function stationPing(id: string): StationPingFrame;
export declare function stationPong(id: string): StationPongFrame;
export declare function stationStart(opts: { requestId: string; folder: string; prompt?: string | null; permissionMode?: string | null }): StationStartFrame;
export declare function stationResume(opts: { requestId: string; sessionId: string }): StationResumeFrame;
export declare function stationLaunch(opts: { requestId: string; state: LaunchState; sessionId?: string | null; reason?: string | null; message?: string | null }): StationLaunchFrame;
export declare function stationDenied(opts: { request: string; reason: DenialReason | string; requestId?: string | null; sessionId?: string | null }): StationDeniedFrame;
export declare function normalizeSessionSummary(value: unknown): SessionSummary | null;
export declare function normalizeFolderSummary(value: unknown): FolderSummary | null;
