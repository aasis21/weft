// SPDX-License-Identifier: Apache-2.0
// Weft 0.3 Station protocol: the ONE encrypted phone <-> Station channel.
//
// Every Copilot session on the laptop dials Station over a local pipe. Station multiplexes all of
// them onto a single SecureChannel to the paired phone, so the phone never pairs with or connects
// to an individual session. Two topics ride that channel next to the existing device CONTROL
// messages (terminal, files, clipboard, keep-awake, telemetry, session list):
//
//   "station"  Station-level frames: hello, snapshot, sessions, status, watch, ping/pong, start,
//              resume, launch, denied.
//   "session"  One session's existing EventEnvelope (messages.mjs), wrapped with the session id it
//              belongs to. Both directions. Station routes it to/from that session's pipe.
//
// Session payloads keep the messages.mjs vocabulary (stream, approval, elicitation, control...),
// which the phone's reducers already render. Only the carrier changed.

export const STATION_PROTOCOL_VERSION = 4;

/** Transport topics (SecureChannel event types) added by the Station protocol. */
export const STATION_TOPIC = Object.freeze({
  STATION: "station",
  SESSION: "session",
});

/** Subtypes of the "station" topic. Direction: P = phone, St = Station. */
export const STATION_FRAME = Object.freeze({
  HELLO: "hello", // P -> St: first frame after the handshake
  SNAPSHOT: "snapshot", // St -> P: full state, reply to hello and after policy edits
  SESSIONS: "sessions", // St -> P: session list changed
  STATUS: "status", // St -> P: Station reachability state changed
  WATCH: "watch", // P -> St: active session + foreground flag; renews the lease
  PING: "ping", // P -> St: heartbeat
  PONG: "pong", // St -> P: heartbeat reply
  START: "start", // P -> St: start a new Copilot session in an allowed folder
  RESUME: "resume", // P -> St: resume a saved Copilot session
  LAUNCH: "launch", // St -> P: progress/result of start or resume
  DENIED: "denied", // St -> P: a request was refused by the phone access policy
});

/** Station reachability states (Station -> phone "status", Control Center, `weft status`). */
export const STATION_STATUS = Object.freeze({
  STARTING: "starting",
  ONLINE: "online",
  WAITING_NETWORK: "waiting-network",
  TUNNEL_REPAIRING: "tunnel-repairing",
  AUTH_REQUIRED: "auth-required",
  NEEDS_NEW_QR: "needs-new-qr",
  RELAY_UNAVAILABLE: "relay-unavailable",
});

/** Launch progress states carried by "launch" frames. */
export const LAUNCH_STATE = Object.freeze({
  LAUNCHING: "launching", // console started, waiting for the session to dial Station
  CONNECTED: "connected", // the session dialed in; `sessionId` is set
  FAILED: "failed", // diagnosed failure; `reason` + `message` explain it
  TIMEOUT: "timeout", // no session dialed in before the launch token expired
});

/** Reasons in "denied" frames. */
export const DENIAL_REASON = Object.freeze({
  FOLDER_NOT_ALLOWED: "folder-not-allowed",
  START_NOT_ALLOWED: "start-not-allowed",
  SESSION_HIDDEN: "session-hidden",
  SESSION_NOT_FOUND: "session-not-found",
  FILES_NOT_ALLOWED: "files-not-allowed",
  TERMINAL_DISABLED: "terminal-disabled",
});

/** Heartbeat and lease timing shared by both ends. */
export const STATION_TIMING = Object.freeze({
  PING_FOREGROUND_MS: 20_000,
  PING_BACKGROUND_MS: 120_000,
  PONG_TIMEOUT_MS: 10_000,
  // Station treats the phone as gone after this long without any frame (3 background pings).
  PHONE_SILENCE_MS: 360_000,
  // ...or after this long when its last hello/watch said it was in the foreground (2 pings + 5 s).
  PHONE_FOREGROUND_SILENCE_MS: 45_000,
  // Every phone frame extends the lease; a foreground app renews it with "watch".
  LEASE_MS: 60 * 60_000,
  WATCH_RENEW_MS: 5 * 60_000,
  // Foreground reconnect backoff cap on the phone.
  RECONNECT_MAX_FOREGROUND_MS: 60_000,
  // Coalesce session-list changes before sending "sessions".
  SESSIONS_DEBOUNCE_MS: 250,
  // Station checks a pending launch this often: did its Copilot exit, or do its logs explain why it cannot connect?
  LAUNCH_POLL_MS: 2_000,
  LAUNCH_TOKEN_TTL_MS: 120_000,
});

const SESSION_ID_MAX = 200;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function frame(subtype, body = {}) {
  return { eventType: STATION_TOPIC.STATION, eventSubtype: subtype, v: STATION_PROTOCOL_VERSION, ...body };
}

export function isValidSessionId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= SESSION_ID_MAX && !/[\s/\\]/.test(value);
}

// ---------------------------------------------------------------------------------------------
// "session" topic

/**
 * Wrap one session's EventEnvelope for the phone channel.
 * @param {string} sessionId
 * @param {object} message - an EventEnvelope from messages.mjs
 */
export function sessionFrame(sessionId, message) {
  if (!isValidSessionId(sessionId)) throw new Error("weft/station: invalid sessionId");
  if (!isPlainObject(message) || typeof message.eventType !== "string") {
    throw new Error("weft/station: session message must be an event envelope");
  }
  return { eventType: STATION_TOPIC.SESSION, v: STATION_PROTOCOL_VERSION, routeSessionId: sessionId, message };
}

/**
 * Validate an inbound "session" frame. Returns `{ sessionId, message }` or null.
 * Identity fields stamped by SecureChannel on the outer frame are ignored.
 */
export function parseSessionFrame(value) {
  if (!isPlainObject(value) || value.eventType !== STATION_TOPIC.SESSION) return null;
  if (!isValidSessionId(value.routeSessionId)) return null;
  const message = value.message;
  if (!isPlainObject(message) || typeof message.eventType !== "string" || message.eventType === STATION_TOPIC.SESSION) {
    return null;
  }
  return { sessionId: value.routeSessionId, message };
}

// ---------------------------------------------------------------------------------------------
// "station" topic builders

export function stationHello({ appVersion = null, activeSessionId = null, foreground = true } = {}) {
  return frame(STATION_FRAME.HELLO, {
    appVersion: typeof appVersion === "string" ? appVersion : null,
    activeSessionId: isValidSessionId(activeSessionId) ? activeSessionId : null,
    foreground: foreground !== false,
  });
}

/**
 * @param {object} body
 * @param {string} body.stationVersion
 * @param {string} body.deviceName
 * @param {string} body.status - STATION_STATUS
 * @param {object[]} body.sessions - SessionSummary[]
 * @param {object[]} body.folders - FolderSummary[]
 * @param {string[]} body.capabilities
 * @param {"ask" | "allow-all"} body.launchPermissionMode
 */
export function stationSnapshot({
  stationVersion, deviceName, status, sessions = [], folders = [], capabilities = [], launchPermissionMode = "allow-all",
} = {}) {
  return frame(STATION_FRAME.SNAPSHOT, {
    stationVersion: String(stationVersion ?? ""),
    deviceName: String(deviceName ?? ""),
    status,
    sessions: sessions.map(normalizeSessionSummary).filter(Boolean),
    folders: folders.map(normalizeFolderSummary).filter(Boolean),
    capabilities: capabilities.filter((c) => typeof c === "string"),
    launchPermissionMode,
  });
}

export function stationSessions(sessions = []) {
  return frame(STATION_FRAME.SESSIONS, { sessions: sessions.map(normalizeSessionSummary).filter(Boolean) });
}

export function stationStatus(status, { detail = null, since = Date.now() } = {}) {
  return frame(STATION_FRAME.STATUS, { status, detail: typeof detail === "string" ? detail.slice(0, 300) : null, since });
}

export function stationWatch({ activeSessionId = null, foreground = true } = {}) {
  return frame(STATION_FRAME.WATCH, {
    activeSessionId: isValidSessionId(activeSessionId) ? activeSessionId : null,
    foreground: foreground !== false,
  });
}

export function stationPing(id) {
  return frame(STATION_FRAME.PING, { id: String(id) });
}

export function stationPong(id) {
  return frame(STATION_FRAME.PONG, { id: String(id) });
}

export function stationStart({ requestId, folder, prompt = null, permissionMode = null }) {
  return frame(STATION_FRAME.START, {
    requestId: String(requestId),
    folder: String(folder),
    prompt: typeof prompt === "string" && prompt.length > 0 ? prompt : null,
    permissionMode: typeof permissionMode === "string" ? permissionMode : null,
  });
}

export function stationResume({ requestId, sessionId }) {
  return frame(STATION_FRAME.RESUME, { requestId: String(requestId), sessionId: String(sessionId) });
}

export function stationLaunch({ requestId, state, sessionId = null, reason = null, message = null }) {
  return frame(STATION_FRAME.LAUNCH, {
    requestId: String(requestId),
    state,
    sessionId: isValidSessionId(sessionId) ? sessionId : null,
    reason: typeof reason === "string" ? reason : null,
    message: typeof message === "string" ? message.slice(0, 500) : null,
  });
}

export function stationDenied({ request, reason, requestId = null, sessionId = null }) {
  return frame(STATION_FRAME.DENIED, {
    request: String(request),
    reason,
    requestId: typeof requestId === "string" ? requestId : null,
    sessionId: isValidSessionId(sessionId) ? sessionId : null,
  });
}

/**
 * Validate an inbound "station" frame. Returns the frame or null. Only checks shape; policy is
 * Station's job.
 */
export function parseStationFrame(value) {
  if (!isPlainObject(value) || value.eventType !== STATION_TOPIC.STATION) return null;
  const subtype = value.eventSubtype;
  switch (subtype) {
    case STATION_FRAME.HELLO:
    case STATION_FRAME.WATCH:
      return value;
    case STATION_FRAME.PING:
    case STATION_FRAME.PONG:
      return typeof value.id === "string" ? value : null;
    case STATION_FRAME.START:
      return typeof value.requestId === "string" && typeof value.folder === "string" && value.folder.length > 0 ? value : null;
    case STATION_FRAME.RESUME:
      return typeof value.requestId === "string" && isValidSessionId(value.sessionId) ? value : null;
    case STATION_FRAME.SNAPSHOT:
      return Array.isArray(value.sessions) && Array.isArray(value.folders) ? value : null;
    case STATION_FRAME.SESSIONS:
      return Array.isArray(value.sessions) ? value : null;
    case STATION_FRAME.STATUS:
      return Object.values(STATION_STATUS).includes(value.status) ? value : null;
    case STATION_FRAME.LAUNCH:
      return typeof value.requestId === "string" && Object.values(LAUNCH_STATE).includes(value.state) ? value : null;
    case STATION_FRAME.DENIED:
      return typeof value.request === "string" && typeof value.reason === "string" ? value : null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Summaries

/**
 * One live session as listed to the phone.
 * @returns {import("./stationProtocol.d.ts").SessionSummary | null}
 */
export function normalizeSessionSummary(value) {
  if (!isPlainObject(value) || !isValidSessionId(value.sessionId)) return null;
  const count = (n) => (Number.isSafeInteger(n) && n > 0 ? n : 0);
  return {
    sessionId: value.sessionId,
    title: typeof value.title === "string" ? value.title.slice(0, 200) : "",
    cwd: typeof value.cwd === "string" ? value.cwd : "",
    connectedAt: Number.isFinite(value.connectedAt) ? value.connectedAt : null,
    lastActivityAt: Number.isFinite(value.lastActivityAt) ? value.lastActivityAt : null,
    busy: typeof value.busy === "boolean" ? value.busy : null,
    pendingApprovals: count(value.pendingApprovals),
    pendingForms: count(value.pendingForms),
  };
}

/** One allowed folder as listed to the phone (start-session picker, files). */
export function normalizeFolderSummary(value) {
  if (!isPlainObject(value) || typeof value.path !== "string" || value.path.length === 0) return null;
  return {
    path: value.path,
    name: typeof value.name === "string" && value.name ? value.name : value.path.split(/[\\/]/).filter(Boolean).pop() ?? value.path,
    start: value.start === true,
    files: value.files === true,
    isDefault: value.isDefault === true,
  };
}
