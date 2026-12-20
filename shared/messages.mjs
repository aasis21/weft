// Weft shared message protocol — standardized event envelope.
//
// Two layers:
//  1. TransportMessage — the opaque, E2E-encrypted envelope that travels over the relay.
//     Shape: { channelId, event, iv, ciphertext, ts }. The relay never sees plaintext. The
//     transport-level `event` is ALWAYS the message's `eventType` (see EVENT_TYPE below).
//  2. EventEnvelope — the decrypted, standardized object every message uses:
//
//       { eventType, eventSubtype, channelId, sessionId, senderId, senderName, msg, ts }
//
//     `eventType`/`eventSubtype` classify the message; `msg` carries EVERYTHING type-specific
//     (never flattened onto the envelope). Identity fields (channelId/sessionId/senderId/
//     senderName) are stamped by SecureChannel (channel.mjs) on send, so factories only build
//     { eventType, eventSubtype, msg, ts } and the channel fills in who/where.
//
// Zero dependencies on purpose: importable as-is by the Node extension and the browser app.

/**
 * Top-level event types. Each is ALSO the transport topic the message publishes/subscribes on,
 * so there is no separate kind->event lookup to keep in sync — `eventType` is just a field.
 */
export const EVENT_TYPE = Object.freeze({
  STREAM: "stream", // ext -> phone: assistant tokens, tool activity, logs, activity, user echo
  PROMPT: "prompt", // phone -> ext: user prompt
  APPROVAL: "approval", // ext -> phone: native permission request
  DECISION: "decision", // phone -> ext: user's choice for an approval
  ELICITATION: "elicitation", // ext -> phone: ask_user form request + its completion (dismiss)
  ELICITATION_RESPONSE: "elicitation_response", // phone -> ext: the user's answer to a form
  CONTROL: "control", // both: lifecycle, heartbeat, mode, history, state
  PAIR: "pair", // both (plaintext, pre-key): the ECDH handshake (hello/ack)
});

export const DEVICE_CAPABILITY = Object.freeze({
  MONITOR_V1: "device-monitor-v1",
  TERMINAL_V1: "device-terminal-v1",
  CLIPBOARD_V1: "device-clipboard-v1",
  KEEP_AWAKE_V1: "device-keep-awake-v1",
});

export const CLIPBOARD_MAX_BYTES = 64 * 1024;
export const KEEP_AWAKE_MIN_MS = 15 * 60 * 1000;
export const KEEP_AWAKE_MAX_MS = 8 * 60 * 60 * 1000;
export const DEVICE_UTILITY_CODES = Object.freeze([
  "ok", "invalid-request", "too-large", "unsupported", "unavailable", "timeout", "lease-mismatch",
]);

/** Shared by both endpoints; never include the rejected text in errors. */
export function clipboardTextError(text) {
  if (typeof text !== "string") return "invalid-request";
  return new TextEncoder().encode(text).byteLength > CLIPBOARD_MAX_BYTES ? "too-large" : null;
}

export function normalizeKeepAwakeDuration(durationMs) {
  return Number.isFinite(durationMs) && durationMs > 0
    ? Math.max(KEEP_AWAKE_MIN_MS, Math.min(KEEP_AWAKE_MAX_MS, Math.floor(durationMs)))
    : null;
}

/**
 * Fine-grained subtype, scoped UNDER its eventType (so the same subtype string may appear under
 * different types, e.g. `request` under both APPROVAL and ELICITATION). A message is uniquely
 * identified by the (eventType, eventSubtype) pair.
 */
export const SUBTYPE = Object.freeze({
  STREAM: Object.freeze({
    ASSISTANT_MESSAGE: "assistant_message",
    ASSISTANT_DELTA: "assistant_delta",
    // one-line "what I'm doing right now" from the agent, plus whether it is mid-thought. Ephemeral
    // by design: the SDK never persists either signal, so this is only ever a live hint and is
    // deliberately absent from replayed history.
    INTENT: "intent",
    TOOL_START: "tool_start",
    TOOL_COMPLETE: "tool_complete",
    LOG: "log",
    // turn-level activity: true while the agent is generating/acting, false when idle.
    ACTIVITY: "activity",
    // a user prompt typed at the laptop terminal, echoed to the phone (origin distinguishes source).
    USER_MESSAGE: "user_message",
  }),
  PROMPT: Object.freeze({ PROMPT: "prompt" }),
  APPROVAL: Object.freeze({ REQUEST: "request", COMPLETE: "complete" }),
  DECISION: Object.freeze({ APPROVAL_DECISION: "approval_decision" }),
  ELICITATION: Object.freeze({ REQUEST: "request", COMPLETE: "complete" }),
  ELICITATION_RESPONSE: Object.freeze({ RESPONSE: "response" }),
  CONTROL: Object.freeze({
    WATCH_REQUEST: "watch_request",
    WATCH_STATE: "watch_state",
    SESSION_STATUS: "session_status",
    CATCH_UP_REQUEST: "catch_up_request",
    CATCH_UP_PAGE: "catch_up_page",
    CHANNEL_UP: "channel_up",
    WORKSPACE_REQUEST: "workspace_request",
    WORKSPACE_RESULT: "workspace_result",
    SESSION_META: "session_meta",
    CHANNEL_DOWN: "channel_down",
    HEARTBEAT: "heartbeat",
    MODE: "mode",
    // ext -> phone: the session's model, reasoning effort and the models it can switch to.
    MODEL_STATE: "model_state",
    // phone -> ext: switch the model and/or reasoning effort.
    MODEL_SET: "model_set",
    INTERRUPT: "interrupt",
    HISTORY_REQUEST: "history_request",
    HISTORY: "history",
    // In-memory recent-turns snapshot (higher fidelity than the DB: captures the full assistant
    // text the CLI store drops for long/multi-tool turns). Requested on connect; see recentTurns().
    RECENT_TURNS_REQUEST: "recent_turns_request",
    RECENT_TURNS: "recent_turns",
    STATE_REQUEST: "state_request",
    STATE_SNAPSHOT: "state_snapshot",
    // phone -> Station: the machine's recent resumable Copilot sessions (from the CLI session
    // store), so the phone can offer a "Resume a session" list. On-demand only.
    SESSION_LIST_REQUEST: "session_list_request",
    // Station -> phone: the machine's recent resumable sessions (newest-first, capped), each
    // `{ sessionId, title, cwd, repository, branch, updatedAt }`. Sessions whose cwd no longer
    // exists are filtered out (a resume needs a valid working directory).
    SESSION_LIST: "session_list",
    // phone -> listener: forget this device (the listener stops / drops the binding).
    FORGET_DEVICE: "forget_device",
    DEVICE_MONITOR_START: "device_monitor_start",
    DEVICE_MONITOR_STOP: "device_monitor_stop",
    DEVICE_SNAPSHOT: "device_snapshot",
    TERMINAL_REQUEST: "terminal_request",
    TERMINAL_STATE: "terminal_state",
    TERMINAL_OUTPUT: "terminal_output",
    TERMINAL_SNAPSHOT: "terminal_snapshot",
    CLIPBOARD_READ: "clipboard_read",
    CLIPBOARD_WRITE: "clipboard_write",
    CLIPBOARD_RESULT: "clipboard_result",
    KEEP_AWAKE_START: "keep_awake_start",
    KEEP_AWAKE_STOP: "keep_awake_stop",
    KEEP_AWAKE_STATUS_REQUEST: "keep_awake_status_request",
    KEEP_AWAKE_STATUS: "keep_awake_status",
    // phone -> ext: Voice Mode (#168) is on/off. While on, the extension prepends a directive to
    // each relayed prompt so the agent authors its reply for SPEECH (concise, no verbatim code).
    VOICE_MODE: "voice_mode",
    // phone -> ext: invoke a whitelisted Copilot CLI slash command on the laptop session
    // (session.rpc.commands.invoke). The set of allowed commands lives in commands.mjs; the
    // extension re-validates against it before running. { name, input? }.
    INVOKE_COMMAND: "invoke_command",
  }),
  PAIR: Object.freeze({ HELLO: "hello", CHALLENGE: "challenge", PROOF: "proof", ACK: "ack" }),
});

/** Session modes the phone can request. (Applied best-effort by the extension; see spike.) */
export const MODES = Object.freeze(["interactive", "plan", "autopilot"]);

const now = () => Date.now();

/**
 * Build the type-agnostic part of an envelope. Identity (channelId/sessionId/senderId/senderName)
 * is stamped later by SecureChannel on send, so callers never pass it.
 */
const envelope = (eventType, eventSubtype, msg = {}) => ({ eventType, eventSubtype, msg, ts: now() });

// ---- factories (ext -> phone : stream) -------------------------------------
export const assistantMessage = (content, messageId) =>
  envelope(EVENT_TYPE.STREAM, SUBTYPE.STREAM.ASSISTANT_MESSAGE, { content, messageId });
export const assistantDelta = (content, messageId) =>
  envelope(EVENT_TYPE.STREAM, SUBTYPE.STREAM.ASSISTANT_DELTA, { content, messageId });
export const intent = (text, thinking = false) =>
  envelope(EVENT_TYPE.STREAM, SUBTYPE.STREAM.INTENT, { text: text ?? null, thinking: thinking === true });
export const toolStart = (toolCallId, toolName, args) =>
  envelope(EVENT_TYPE.STREAM, SUBTYPE.STREAM.TOOL_START, { toolCallId, toolName, args });
export const toolComplete = (toolCallId, toolName, success, resultPreview) =>
  envelope(EVENT_TYPE.STREAM, SUBTYPE.STREAM.TOOL_COMPLETE, {
    toolCallId,
    toolName,
    success,
    resultPreview,
  });
export const logLine = (level, message) =>
  envelope(EVENT_TYPE.STREAM, SUBTYPE.STREAM.LOG, { level, message });
/**
 * Turn-level activity (ext -> phone). `busy` is true when the agent starts a turn and false when
 * its processing loop goes idle. Drives the phone's Stop control for the whole abortable turn.
 */
export const activity = (busy) =>
  envelope(EVENT_TYPE.STREAM, SUBTYPE.STREAM.ACTIVITY, { busy: Boolean(busy) });
/**
 * A user prompt echoed from the laptop to the phone. `origin` records which device typed it
 * ('phone' = this device; 'terminal' = the laptop). `id` is a stable id (the SDK event id) for dedup.
 */
export const userMessage = (text, origin = "terminal", id) =>
  envelope(EVENT_TYPE.STREAM, SUBTYPE.STREAM.USER_MESSAGE, { text, origin, id });

// ---- factories (phone -> ext : prompt) -------------------------------------
/**
 * A phone-typed prompt relayed to the laptop session. `attachments` (optional) carries inline
 * images the user picked: each is `{ data (base64, no `data:` prefix), mimeType, name }`.
 * `delivery` is omitted for the existing immediate/steering behavior and stamped only for enqueue.
 */
export const prompt = (text, attachments = null, delivery = "immediate") =>
  envelope(EVENT_TYPE.PROMPT, SUBTYPE.PROMPT.PROMPT, {
    text,
    ...(Array.isArray(attachments) && attachments.length ? { attachments } : {}),
    ...(delivery === "enqueue" ? { delivery } : {}),
  });

// ---- factories (approval / decision) ---------------------------------------
/**
 * Approval request mirrors the NATIVE Copilot permission prompt. `options` is the verbatim set of
 * choices the terminal would show; the phone echoes back the chosen option id in the decision.
 */
export const approvalRequest = (requestId, toolName, toolArgs, options, deadline = {}) =>
  envelope(EVENT_TYPE.APPROVAL, SUBTYPE.APPROVAL.REQUEST, {
    requestId,
    toolName,
    toolArgs,
    options,
    ...(deadline && typeof deadline === "object" && "timeoutMs" in deadline
      ? { timeoutMs: deadline.timeoutMs }
      : {}),
    ...(deadline && typeof deadline === "object" && "expiresAt" in deadline
      ? { expiresAt: deadline.expiresAt }
      : {}),
  });
export const approvalDecision = (requestId, optionId, raw) =>
  envelope(EVENT_TYPE.DECISION, SUBTYPE.DECISION.APPROVAL_DECISION, { requestId, optionId, raw });
/**
 * Ext -> phone notice that an approval was resolved elsewhere (decided on another device or the
 * relay stopped); dismiss any open banner for it. The approval analogue of elicitationComplete
 * — permissions have no native completion event, so the relay synthesizes this on resolve. `decision`
 * is informational (the chosen optionId, "timeout", ...); the phone only needs the requestId.
 */
export const approvalComplete = (requestId, decision) =>
  envelope(EVENT_TYPE.APPROVAL, SUBTYPE.APPROVAL.COMPLETE, { requestId, decision });

// ---- factories (elicitation / ask_user) ------------------------------------
/**
 * Elicitation request mirrors the CLI's `ask_user` prompt (ext -> phone). `mode` is "form" or "url".
 * `requestedSchema` is the JSON Schema the phone renders as a form.
 */
export const elicitationRequest = (requestId, message, mode, requestedSchema, toolCallId, url) =>
  envelope(EVENT_TYPE.ELICITATION, SUBTYPE.ELICITATION.REQUEST, {
    requestId,
    message,
    mode: mode ?? "form",
    requestedSchema,
    toolCallId,
    url,
  });
/**
 * Phone -> ext answer to an elicitation. `action` is "accept"/"decline"/"cancel". `content` (only
 * meaningful for "accept") carries the submitted field values; never shipped when the user backs out.
 */
export const elicitationResponse = (requestId, action, content) =>
  envelope(EVENT_TYPE.ELICITATION_RESPONSE, SUBTYPE.ELICITATION_RESPONSE.RESPONSE, {
    requestId,
    action,
    content: action === "accept" ? content : undefined,
  });
/** Ext -> phone notice that an elicitation was resolved elsewhere; dismiss any open form for it. */
export const elicitationComplete = (requestId, action) =>
  envelope(EVENT_TYPE.ELICITATION, SUBTYPE.ELICITATION.COMPLETE, { requestId, action });

// ---- factories (control) ---------------------------------------------------
export const ATTENTION_CAPABILITY = "attention-v1";
export const WATCH_LEASE_MS = 60_000;
export const WATCH_COOLDOWN_MS = 5_000;
/**
 * Phone -> ext: how closely the phone is watching this session. `seenPosition` is the phone's last
 * viewed catch-up position ({ epoch, cursor }), so the laptop can count replies the phone has not seen.
 */
export const watchRequest = (watchId, level, leaseMs = WATCH_LEASE_MS, seenPosition = null) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.WATCH_REQUEST, {
    watchId, level, leaseMs,
    ...(seenPosition ? { seenEpoch: seenPosition.epoch ?? null, seenCursor: seenPosition.cursor ?? 0 } : {}),
  });
export const watchState = (watchId, level, leaseMs) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.WATCH_STATE, { watchId, level, leaseMs });
/** `unseenReplies` counts assistant replies after the phone's last viewed position. */
export const sessionStatus = ({ busy, epoch, cursor, pendingApprovals, pendingForms, unseenReplies = 0 }) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.SESSION_STATUS, {
    busy, epoch, cursor, pendingApprovals, pendingForms, unseenReplies,
  });
export const catchUpRequest = (epoch = null, cursor = 0, limit = 50) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.CATCH_UP_REQUEST, { epoch, cursor, limit });
export const catchUpPage = (items, epoch, cursor, hasMore = false, gap = false) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.CATCH_UP_PAGE, { items, epoch, cursor, hasMore, gap });

/**
 * Ext -> phone: the channel is live. channelId/sessionId travel on the ENVELOPE (stamped by the
 * channel), so this only carries the session's cwd, CLI chat title (summary) and capabilities.
 */
export const channelUp = (cwd, title, capabilities) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.CHANNEL_UP, {
    cwd, title, ...(capabilities ? { capabilities } : {}),
  });
/** Lightweight, post-start metadata refresh (ext -> phone): the latest CLI title (and cwd). */
export const sessionMeta = (title, cwd) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.SESSION_META, { title, cwd });
export const channelDown = (reason) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.CHANNEL_DOWN, { reason });
/**
 * Ext -> phone liveness beat. `latestTurnIndex` is the highest committed turn_index (a fresh forward
 * cursor), or null when unknown. `busy` re-asserts the turn-in-flight flag each beat; null = unknown.
 */
export const heartbeat = (latestTurnIndex = null, busy = null) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.HEARTBEAT, { latestTurnIndex, busy });
export const modeChange = (mode) => envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.MODE, { mode });
/**
 * Ext -> phone: the session's current model and reasoning effort, and the models this account can
 * switch to. `current` is `{ modelId, name, reasoningEffort }` or null; each model is
 * `{ id, name, efforts, defaultEffort }` where `efforts` lists its supported reasoning efforts.
 */
export const modelState = ({ current = null, models = [], approvals = null } = {}) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.MODEL_STATE, { current, models, ...(approvals ? { approvals } : {}) });
/** Phone -> ext: switch the model and/or reasoning effort. Omit `modelId` to change only the effort. */
export const modelSet = ({ modelId = null, reasoningEffort = null, approvalMode = null } = {}) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.MODEL_SET, {
    ...(modelId ? { modelId } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(approvalMode ? { approvalMode } : {}),
  });
/** Phone -> ext request to stop the current turn (best-effort; safe when nothing is running). */
export const interrupt = () => envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.INTERRUPT, {});

// ---- factories (history backfill) ------------------------------------------
/**
 * Phone -> ext request for a page of turns. `before` = backward cursor (older, scrollback);
 * `since` = forward cursor (newer, catch-up); both null = latest page. Mutually exclusive.
 */
export const historyRequest = (before = null, limit, since = null) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.HISTORY_REQUEST, { before, since, limit });
/**
 * Ext -> phone page of history. `items` ascending; `nextCursor`/`hasMore` continue the SAME
 * direction; `since` echoes the request's forward cursor (non-null => forward catch-up page).
 */
export const history = (items, nextCursor = null, hasMore = false, since = null) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.HISTORY, { items, nextCursor, hasMore, since });

// ---- factories (recent-turns snapshot) -------------------------------------
/**
 * Phone -> ext request for the extension's in-memory recent-turns buffer (the last `limit` turns it
 * knows). Preferred over history_request for the connect-time backfill because the buffer keeps the
 * FULL assistant text the CLI store drops for long/multi-tool turns.
 */
export const recentTurnsRequest = (limit) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.RECENT_TURNS_REQUEST, { limit });
/**
 * Ext -> phone snapshot of the last N turns as flat message entries, ascending (chronological).
 * Each item is `{ role, text, ts, id }`; `id` is a stable per-message id (assistant messageId /
 * user event id / `seed-<turn>-<role>` for store-seeded turns) so re-applying a snapshot is a no-op.
 * Self-contained (no cursor): the phone merges it into the transcript tail by id + content dedup.
 */
export const recentTurns = (items) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.RECENT_TURNS, { items: Array.isArray(items) ? items : [] });

// ---- factories (state snapshot) --------------------------------------------
/** Phone -> ext: request the current session state on (re)connect / refresh / resume. */
export const stateRequest = () => envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.STATE_REQUEST, {});
/**
 * Ext -> phone snapshot of the live session state. `approvals`/`elicitations` are the still-pending
 * prompt PAYLOADS (flat, same shape as an approvalRequest/elicitationRequest `msg`) so the phone
 * reuses its normal renderers.
 */
export const stateSnapshot = ({
  busy = false,
  abortable = false,
  mode = null,
  latestTurnIndex = null,
  approvals = [],
  elicitations = [],
  capabilities,
} = {}) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.STATE_SNAPSHOT, {
    busy: Boolean(busy),
    abortable: Boolean(abortable),
    mode,
    latestTurnIndex,
    approvals,
    elicitations,
    ...(capabilities ? { capabilities } : {}),
  });

// ---- factories (saved sessions and device, all ride CONTROL) ---------------
/** Phone -> listener: request the machine's recent resumable CLI sessions (on-demand; not pushed on
 *  bind). Optional `limit` is clamped by the listener to SESSION_LIST_MAX. Optional `cwd` narrows the
 *  query to one folder *before* the cap applies — without it a busy folder's history is invisible
 *  behind whatever happens to be newest across the whole machine. */
export const sessionListRequest = (limit = null, cwd = null, sort = "activity", requestId = null) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.SESSION_LIST_REQUEST, {
    ...(Number.isFinite(limit) && limit > 0 ? { limit: Math.floor(limit) } : {}),
    ...(typeof cwd === "string" && cwd ? { cwd } : {}),
    ...(sort === "created" ? { sort } : {}),
    ...(typeof requestId === "string" && requestId ? { requestId } : {}),
  });
/**
 * Listener -> phone: the machine's recent resumable sessions, newest-first. Each entry is
 * `{ sessionId, title, cwd, repository, branch, updatedAt }` — `sessionId` is the CLI session UUID
 * the phone passes back in a Station `resume` frame (and dedupes live cards on);
 * `title` is the CLI-derived chat summary (falling back to the cwd basename); `repository`/`branch`
 * are null when unknown;
 * `updatedAt` is epoch ms of the session's last activity (for "2h ago" sorting/labels). Malformed
 * entries (missing sessionId/cwd) are dropped so a corrupt row can never wedge the phone list.
 */
export const sessionList = (sessions, folders = null, scope = {}) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.SESSION_LIST, {
    ...(Object.keys(scope).length > 0
      ? {
          ...(typeof scope.requestId === "string" && scope.requestId ? { requestId: scope.requestId } : {}),
          cwd: typeof scope.cwd === "string" ? scope.cwd : null,
          sort: scope.sort === "created" ? "created" : "activity",
          ...(scope.errorCode === "session-store-unavailable" ? { errorCode: scope.errorCode } : {}),
        }
      : {}),
    sessions: (Array.isArray(sessions) ? sessions : [])
      .filter((s) => s && typeof s.sessionId === "string" && s.sessionId && typeof s.cwd === "string" && s.cwd)
      .map((s) => ({
        sessionId: s.sessionId,
        title: typeof s.title === "string" && s.title.length > 0 ? s.title : null,
        cwd: s.cwd,
        repository: typeof s.repository === "string" && s.repository.length > 0 ? s.repository : null,
        branch: typeof s.branch === "string" && s.branch.length > 0 ? s.branch : null,
        updatedAt: Number.isFinite(s.updatedAt) ? s.updatedAt : null,
        ...(s.createdAt !== undefined ? { createdAt: Number.isFinite(s.createdAt) ? s.createdAt : null } : {}),
        ...(s.running === true ? { running: true } : {}),
      })),
    // Whole-store per-folder totals, independent of the capped page above, so the phone's folder
    // picker can say how many sessions a folder really holds rather than how many of them happened
    // to fit in this reply. Omitted entirely by listeners that predate it.
    ...(Array.isArray(folders)
      ? {
          folders: folders
            .filter((f) => f && typeof f.cwd === "string" && f.cwd)
            .map((f) => ({
              cwd: f.cwd,
              count: Number.isFinite(f.count) ? f.count : 0,
              updatedAt: Number.isFinite(f.updatedAt) ? f.updatedAt : null,
            })),
        }
      : {}),
  });
/** Phone -> listener: forget this device; the listener stops (or drops its phone binding). */
export const forgetDevice = () =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.FORGET_DEVICE, {});

// Terminal payloads remain private to the terminal consumers, not the diagnostic event log.
// Receivers validate action-specific fields before any PTY or rendering operation.
export const terminalRequest = (request) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.TERMINAL_REQUEST, { ...request });
export const terminalState = (state) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.TERMINAL_STATE, { ...state });
export const terminalOutput = (output) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.TERMINAL_OUTPUT, { ...output });
export const terminalSnapshot = (snapshot) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.TERMINAL_SNAPSHOT, { ...snapshot });

export const deviceMonitorStart = (monitorId, intervalMs = null, leaseMs = null) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.DEVICE_MONITOR_START, {
    monitorId: typeof monitorId === "string" ? monitorId : "",
    ...(Number.isFinite(intervalMs) && intervalMs > 0 ? { intervalMs: Math.floor(intervalMs) } : {}),
    ...(Number.isFinite(leaseMs) && leaseMs > 0 ? { leaseMs: Math.floor(leaseMs) } : {}),
  });

export const deviceMonitorStop = (monitorId) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.DEVICE_MONITOR_STOP, {
    monitorId: typeof monitorId === "string" ? monitorId : "",
  });

const requestIdOrEmpty = (value) => typeof value === "string" ? value : "";
const utilityCode = (code) => DEVICE_UTILITY_CODES.includes(code) ? code : "unavailable";

export const clipboardRead = (requestId) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.CLIPBOARD_READ, { requestId: requestIdOrEmpty(requestId) });

export const clipboardWrite = (requestId, text) => {
  const error = clipboardTextError(text);
  if (error) throw new RangeError(error);
  return envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.CLIPBOARD_WRITE, {
    requestId: requestIdOrEmpty(requestId), text,
  });
};

export const clipboardResult = (requestId, operation, code, text) => {
  let safeCode = utilityCode(code);
  const safeOperation = operation === "read" ? "read" : "write";
  if (safeCode === "ok" && safeOperation === "read") safeCode = clipboardTextError(text) ?? "ok";
  return envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.CLIPBOARD_RESULT, {
    requestId: requestIdOrEmpty(requestId),
    operation: safeOperation,
    code: safeCode,
    ...(safeCode === "ok" && safeOperation === "read" ? { text } : {}),
  });
};

export const keepAwakeStart = (requestId, leaseId, durationMs) => {
  const duration = normalizeKeepAwakeDuration(durationMs);
  if (duration === null) throw new RangeError("invalid-request");
  return envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.KEEP_AWAKE_START, {
    requestId: requestIdOrEmpty(requestId), leaseId: requestIdOrEmpty(leaseId), durationMs: duration,
  });
};
export const keepAwakeStop = (requestId, leaseId) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.KEEP_AWAKE_STOP, {
    requestId: requestIdOrEmpty(requestId), leaseId: requestIdOrEmpty(leaseId),
  });
export const keepAwakeStatusRequest = (requestId) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.KEEP_AWAKE_STATUS_REQUEST, {
    requestId: requestIdOrEmpty(requestId),
  });
export const keepAwakeStatus = (requestId, { leaseId = null, active = false, expiresAt = null, revision = 0, code = "ok" } = {}) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.KEEP_AWAKE_STATUS, {
    requestId: typeof requestId === "string" ? requestId : null,
    leaseId: typeof leaseId === "string" ? leaseId : null,
    active: active === true && typeof leaseId === "string" && Number.isFinite(expiresAt),
    expiresAt: active === true && typeof leaseId === "string" && Number.isFinite(expiresAt) ? expiresAt : null,
    revision: Number.isSafeInteger(revision) && revision >= 0 ? revision : 0,
    code: utilityCode(code),
  });

export const deviceSnapshot = ({
  monitorId,
  sequence,
  capturedAt,
  effectiveIntervalMs,
  leaseExpiresAt,
  system = {},
  apps,
  observedAt = {},
  issues,
} = {}) => {
  const numberOrNull = (value) => (Number.isFinite(value) ? value : null);
  return envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.DEVICE_SNAPSHOT, {
    schemaVersion: 1,
    monitorId: typeof monitorId === "string" ? monitorId : "",
    sequence: Number.isInteger(sequence) && sequence >= 0 ? sequence : 0,
    capturedAt: Number.isFinite(capturedAt) ? capturedAt : now(),
    effectiveIntervalMs: Number.isFinite(effectiveIntervalMs) ? effectiveIntervalMs : null,
    leaseExpiresAt: Number.isFinite(leaseExpiresAt) ? leaseExpiresAt : null,
    system: {
      cpuPercent: numberOrNull(system.cpuPercent),
      memoryUsedBytes: numberOrNull(system.memoryUsedBytes),
      memoryTotalBytes: numberOrNull(system.memoryTotalBytes),
      uptimeSeconds: numberOrNull(system.uptimeSeconds),
      diskUsedBytes: numberOrNull(system.diskUsedBytes),
      diskTotalBytes: numberOrNull(system.diskTotalBytes),
      batteryPercent: numberOrNull(system.batteryPercent),
      batteryCharging: typeof system.batteryCharging === "boolean" ? system.batteryCharging : null,
      onAcPower: typeof system.onAcPower === "boolean" ? system.onAcPower : null,
    },
    apps: (Array.isArray(apps) ? apps : []).filter(
      (app) => app && typeof app.id === "string" && app.id && typeof app.name === "string" && app.name,
    ),
    observedAt: {
      system: numberOrNull(observedAt.system),
      disk: numberOrNull(observedAt.disk),
      battery: numberOrNull(observedAt.battery),
      apps: numberOrNull(observedAt.apps),
    },
    issues: (Array.isArray(issues) ? issues : []).filter(
      (value) =>
        value &&
        ["system", "disk", "battery", "apps"].includes(value.component) &&
        ["unavailable", "timeout"].includes(value.code),
    ),
  });
};

/**
 * Phone -> ext: Voice Mode is now on/off (#176). While on, the extension prepends a short
 * spoken-response directive to each relayed phone prompt so the agent replies for LISTENING
 * (short, conversational, summarize code) instead of dense on-screen text.
 */
export const voiceMode = (active) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.VOICE_MODE, { active: Boolean(active) });

/**
 * Phone -> ext: run a whitelisted Copilot CLI slash command on the laptop session. `name` is the
 * command (no leading slash, e.g. "rename"); `input` is the optional free-text argument. The
 * extension re-validates `name` against the commands.mjs whitelist before invoking.
 */
export const invokeCommand = (name, input) =>
  envelope(EVENT_TYPE.CONTROL, SUBTYPE.CONTROL.INVOKE_COMMAND, {
    name: typeof name === "string" ? name : "",
    ...(typeof input === "string" && input.length > 0 ? { input } : {}),
  });

/** Minimal structural validation of a decrypted envelope (kept dependency-free). */
export function isValidEnvelope(env) {
  return (
    env != null &&
    typeof env === "object" &&
    typeof env.eventType === "string" &&
    typeof env.eventSubtype === "string" &&
    typeof env.ts === "number" &&
    env.msg != null &&
    typeof env.msg === "object"
  );
}
