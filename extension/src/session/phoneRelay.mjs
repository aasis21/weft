// SPDX-License-Identifier: Apache-2.0
//
// The phone relay of one Copilot session: turns Copilot SDK events into the session payload
// vocabulary (messages.mjs) and executes the phone's prompts, approvals, answers and requests.
// It talks to whatever channel it is bound to; in 0.3 that is the Station pipe adapter
// (stationClient.mjs), bound only while the phone is connected and this session is visible.
// Detached, it sends nothing, but still captures catch-up events and pending prompts.
import { randomUUID } from "node:crypto";
import {
  EVENT_TYPE,
  SUBTYPE,
  MODES,
  RECENT_TURNS_DEFAULT,
  assistantMessage,
  assistantDelta,
  intent,
  toolStart,
  toolComplete,
  logLine,
  activity,
  userMessage,
  approvalRequest,
  approvalComplete,
  elicitationRequest,
  elicitationComplete,
  channelUp,
  sessionMeta,
  channelDown,
  heartbeat,
  modeChange,
  history,
  recentTurns,
  stateSnapshot,
  modelState,
  getPhoneCommand,
  validatePhoneCommandInput,
  describeReasoningEffort,
  WORKSPACE_CAPABILITY,
  SESSION_FILES_CAPABILITY,
  WORKSPACE_LIMITS,
  workspaceResult,
  validWorkspaceRequest,
  WORKSPACE_CODES,
  ATTENTION_CAPABILITY,
  watchState,
  sessionStatus,
  catchUpPage,
} from "@aasis21/weft-shared";
import { readSummary, readHistory, readLatestTurnIndex } from "../copilotSessionStore.mjs";
import { createRecentTurns } from "./recentTurns.mjs";
import { WorkspaceError } from "./workspaceView.mjs";
import { SessionFilesError } from "./sessionFiles.mjs";
import { FileSharingError } from "../station/policy.mjs";
import { createSessionStreamStore } from "./streamStore.mjs";

const knownWorkspaceError = (error) =>
  (error instanceof WorkspaceError || error instanceof SessionFilesError || error instanceof FileSharingError) && WORKSPACE_CODES.includes(error.code);

const DEFAULT_HEARTBEAT_MS = 15_000;
const WATCH_OFF_COOLDOWN_MS = 5_000;
/** How long a watch_request stays valid without renewal, per level: [minimum, default, maximum]. */
export const WATCH_LEASE_MS = Object.freeze({
  detail: Object.freeze([15_000, 60_000, 120_000]),
  // The phone renews compact watches rarely (list view, backgrounded app), so they last longer.
  compact: Object.freeze([6 * 60_000, 6 * 60_000, 15 * 60_000]),
});

/**
 * The phone's watch level for this session (watch_request): "detail" streams everything,
 * "compact" sends a session_status when the summary changes, "off" sends nothing. Until the phone
 * asks (after every rebind) the level is "off"; a level lapses to "off" when not renewed in time.
 */
export function createWatchLease({ now = Date.now, cooldownMs = WATCH_OFF_COOLDOWN_MS } = {}) {
  let id = null;
  let level = "off";
  let expiresAt = 0;
  const retired = new Set();
  return {
    get level() { return now() < expiresAt ? level : "off"; },
    update(request) {
      if (
        typeof request?.watchId !== "string" || !request.watchId.trim() ||
        request.watchId.length > 128 || !["detail", "compact", "off"].includes(request.level) ||
        (request.leaseMs !== undefined && (!Number.isFinite(request.leaseMs) || request.leaseMs <= 0))
      ) throw new Error("Invalid watch request.");
      if (retired.has(request.watchId) || (request.level === "off" && id && request.watchId !== id)) return null;
      if (id && id !== request.watchId) {
        retired.add(id);
        if (retired.size > 128) retired.delete(retired.values().next().value);
      }
      id = request.watchId;
      const [minimum, fallback, maximum] = WATCH_LEASE_MS[request.level] ?? WATCH_LEASE_MS.detail;
      const duration = Math.max(minimum, Math.min(maximum, request.leaseMs ?? fallback));
      if (request.level === "off") {
        retired.add(id);
        expiresAt = Math.min(expiresAt, now() + cooldownMs);
      } else {
        level = request.level;
        expiresAt = now() + duration;
      }
      return { watchId: id, level: request.level, leaseMs: request.level === "off" ? cooldownMs : duration };
    },
    reset() {
      id = null;
      level = "off";
      expiresAt = 0;
      retired.clear();
    },
  };
}
// Upper bound on un-consumed phone-prompt correlations kept in memory. Entries are normally
// removed when their echoed user.message arrives (or when the relay send fails); this cap is
// only a safety valve so a pathological stream of never-echoed prompts can't grow unbounded.
const MAX_PENDING_PROMPT_CORRELATIONS = 100;
// Voice Mode (#176): prefixed to a relayed phone prompt while voice mode is on, so the agent
// authors its reply for LISTENING (spoken aloud) rather than dense on-screen reading.
const VOICE_MODE_PROMPT_PREFIX =
  "[Voice Mode is on — your reply will be read aloud to the user by text-to-speech. " +
  "Answer in short, natural, conversational sentences. Do not read code, file paths, or long " +
  "markdown verbatim; instead say briefly what it does in plain language (the full detail still " +
  "appears on the user's screen). Avoid headings, bullet lists, and literal markdown symbols in " +
  "your spoken phrasing.]\n\n";

/**
 * Tracks phone-originated prompts so that when the matching `user.message` session event
 * fires we can tell it apart from a prompt typed at the laptop terminal. The SDK event
 * carries no source device, so we correlate by exact content. Pure → unit-testable.
 *
 * Correlations are held until CONSUMED rather than expiring on a timer: the CLI can defer a
 * prompt for arbitrarily long (a steering prompt waits for the current turn to reach a safe
 * boundary; a queued prompt waits for the whole turn), and any prompt whose echo outlived a
 * time window got mis-classified as terminal and re-broadcast — showing twice on the phone.
 * A failed relay send is undone with `forget`, and `MAX_PENDING_PROMPT_CORRELATIONS` bounds
 * the list (oldest dropped first) so nothing can grow without limit.
 *
 * - `record(text)` — call right before relaying a phone prompt into the session.
 * - `forget(text)` — call if that relay send failed, so no `user.message` will ever arrive.
 * - `classify(text)` — call on each `user.message`; returns 'phone' (consuming the
 *   match so a later identical terminal prompt isn't mis-attributed) or 'terminal'.
 */
export function createPromptOriginTracker({
  maxPending = MAX_PENDING_PROMPT_CORRELATIONS,
} = {}) {
  let pending = [];
  // Match loosely: the text we hand the SDK and the text that comes back on the session event are
  // the same prompt, but not always the same string — whitespace and line endings get normalised
  // along the way, and one differing newline used to be enough to call a phone prompt terminal and
  // broadcast it back, so it appeared twice on the phone (#193).
  const key = (text) => text.replace(/\s+/g, " ").trim();
  const drop = (text) => {
    const wanted = key(text);
    const idx = pending.findIndex((p) => p.key === wanted);
    if (idx === -1) return false;
    pending.splice(idx, 1);
    return true;
  };
  return {
    record(text) {
      if (typeof text !== "string") return;
      pending.push({ key: key(text) });
      if (pending.length > maxPending) pending = pending.slice(pending.length - maxPending);
    },
    forget(text) {
      if (typeof text !== "string") return;
      drop(text);
    },
    classify(text) {
      return drop(text) ? "phone" : "terminal";
    },
    get size() {
      return pending.length;
    },
  };
}

export function createPermissionRelay({
  channel,
  logger = () => {},
  log = () => {},
  onPendingChange = () => {},
} = {}) {
  const pending = new Map();
  let available = () => true;
  let unsubscribe = null;
  function rebind(next) {
    unsubscribe?.();
    channel = next;
    unsubscribe = channel?.onEvent(EVENT_TYPE.DECISION, (msg) => {
    if (msg?.eventSubtype !== SUBTYPE.DECISION.APPROVAL_DECISION) return;
    const decision = msg.msg;
    const entry = pending.get(decision.requestId);
    if (!entry) return;
    pending.delete(decision.requestId);
    onPendingChange();
    entry.resolve(permissionResultFromDecision(decision));
    // Echo a completion so any OTHER device still showing this banner dismisses it too.
    void channel.send(approvalComplete(decision.requestId, decision.optionId)).catch(() => {});
    });
  }
  rebind(channel);

  async function onPermissionRequest(request, invocation = {}) {
    if (!channel || !available()) return { kind: "user-not-available" };
    const requestId = randomUUID();
    const toolName = inferToolName(request);
    const toolArgs = inferToolArgs(request, invocation);
    const options = inferOptions(request);
    // Keep the exact payload we sent so a late-joining phone can have it replayed verbatim
    // in a state snapshot (same requestId → its decision still resolves this pending entry).
    const payload = approvalRequest(requestId, toolName, toolArgs, options);

    const result = new Promise((resolve) => {
      pending.set(requestId, { resolve, request, invocation, payload });
    });
    onPendingChange();
    try { await channel.send(payload); }
    catch (error) {
      log("approval.delivery_failed", { error: error?.name ?? "Error" }, "warn");
    }
    return result;
  }

  /** The still-pending approval prompts, as flat approvalRequest PAYLOADS (msg), so a phone
   *  that (re)connects mid-request can render them from a state snapshot. */
  function snapshotPending() {
    return [...pending.values()].map((entry) => entry.payload?.msg).filter(Boolean);
  }

  function close() {
    unsubscribe?.();
    for (const [requestId, entry] of pending) {
      entry.resolve({
        kind: "reject",
        feedback: "Weft relay stopped before approval decision",
      });
      pending.delete(requestId);
    }
    onPendingChange();
  }

  return { onPermissionRequest, snapshotPending, close, rebind, setAvailability: (fn) => { available = fn; } };
}

/**
 * Relays the CLI's `ask_user` / elicitation prompts to the phone and forwards the phone's
 * answer back into the session — the elicitation analogue of `createPermissionRelay`.
 *
 * Unlike permissions (a declarative `onPermissionRequest` hook the SDK calls), elicitation is
 * event-driven: the runtime emits `elicitation.requested`, and any consumer may answer via
 * `session.rpc.respondToElicitation(requestId, result)`. Because this is dual-owned with the
 * live terminal, the phone is an *additional* responder — whoever answers first wins, and the
 * runtime's `elicitation.completed` event tells the other side to dismiss its UI.
 *
 *  - `offer(data)`     — call on an `elicitation.requested` event: relay the form to the phone.
 *  - `complete(data)`  — call on an `elicitation.completed` event: dismiss the phone's form.
 *  - internally listens for the phone's ELICITATION_RESPONSE and calls respondToElicitation.
 *
 * Requests stay pending until the phone or terminal answers, the runtime completes them, or the
 * relay closes.
 */
export function createElicitationRelay({
  session,
  channel,
  logger = () => {},
  onPendingChange = () => {},
} = {}) {
  const pending = new Map();
  const respond = pickElicitationResponder(session, logger);
  let releaseInterest = () => {};
  // Tell the runtime we want `elicitation.requested` routed to this consumer. Best-effort and
  // reversible: some hosts auto-observe in-process extensions, so a missing API isn't fatal.
  void registerElicitationInterest(session, logger).then((release) => {
    releaseInterest = release;
  });

  let unsubscribe = null;
  function rebind(next) {
    unsubscribe?.();
    channel = next;
    unsubscribe = channel?.onEvent(EVENT_TYPE.ELICITATION_RESPONSE, (msg) => {
    if (msg?.eventSubtype !== SUBTYPE.ELICITATION_RESPONSE.RESPONSE) return;
    const answer = msg.msg;
    const entry = pending.get(answer.requestId);
    if (!entry) return; // already resolved at the terminal or completed by the runtime
    clearPending(answer.requestId);
    if (!respond) {
      logger(
        "Weft: this CLI build can't accept remote ask_user answers (handlePendingElicitation unavailable).",
        { level: "warning", ephemeral: false },
      );
      return;
    }
    // Feed the phone's answer back into the runtime. success === false means another client
    // (typically the terminal) already answered — harmless, the phone form is already dismissed.
      void Promise.resolve(respond(answer.requestId, elicitResultFromResponse(answer))).then((accepted) => {
        if (accepted === false) {
          logger("Weft: ask_user was already answered before the phone's reply arrived.", { level: "info" });
        }
      }).catch((error) => logger(`Weft ask_user response failed: ${error.message}`, { level: "warning" }));
    });
  }
  rebind(channel);

  async function offer(data = {}) {
    const requestId = data.requestId;
    if (!requestId) return;
    // Keep the exact payload we sent so a late-joining phone can have the open form replayed
    // verbatim in a state snapshot (same requestId → its answer still resolves this prompt).
    const payload = elicitationRequest(
      requestId,
      data.message ?? "",
      data.mode ?? "form",
      data.requestedSchema,
      data.toolCallId,
      data.url,
    );
    pending.set(requestId, { payload });
    onPendingChange();
    if (channel) await channel.send(payload);
  }

  /** The still-open ask_user prompts, as flat elicitationRequest PAYLOADS (msg), so a phone
   *  that (re)connects mid-prompt can render them from a state snapshot. */
  function snapshotPending() {
    return [...pending.values()].map((entry) => entry.payload?.msg).filter(Boolean);
  }

  async function complete(data = {}) {
    const requestId = data.requestId;
    if (!requestId) return;
    clearPending(requestId);
    // Dismiss any open form on the phone (the request was answered here or at the terminal).
    if (channel) await channel.send(elicitationComplete(requestId, data.action));
  }

  function clearPending(requestId) {
    pending.delete(requestId);
    onPendingChange();
  }

  function close() {
    unsubscribe?.();
    for (const requestId of [...pending.keys()]) clearPending(requestId);
    try {
      releaseInterest?.();
    } catch {
      // Releasing interest must never break shutdown.
    }
  }

  return { offer, complete, snapshotPending, close, rebind };
}

/**
 * Relays the SDK's separate `exit_plan_mode.requested` event to the phone using Weft's
 * existing approval envelope, then answers through the runtime UI RPC.
 */
export function createExitPlanModeRelay({
  session,
  channel,
  logger = () => {},
  onPendingChange = () => {},
} = {}) {
  const pending = new Map();
  const respond = pickExitPlanModeResponder(session, logger);
  let releaseInterest = () => {};

  void registerInterestForEvent(session, "exit_plan_mode.requested", logger).then((release) => {
    releaseInterest = release;
  });

  let unsubscribe = null;
  function rebind(next) {
    unsubscribe?.();
    channel = next;
    unsubscribe = channel?.onEvent(EVENT_TYPE.DECISION, (msg) => {
    if (msg?.eventSubtype !== SUBTYPE.DECISION.APPROVAL_DECISION) return;
    const decision = msg.msg;
    const entry = pending.get(decision.requestId);
    if (!entry) return;
    clearPending(decision.requestId);
    void channel.send(approvalComplete(decision.requestId, decision.optionId)).catch(() => {});
    if (!respond) {
      logger(
        "Weft: this CLI build can't accept remote plan-exit answers (handlePendingExitPlanMode unavailable).",
        { level: "warning", ephemeral: false },
      );
      return;
    }
      void Promise.resolve(respond(decision.requestId, exitPlanResponseFromOption(decision.optionId))).then(
        (accepted) => {
          if (accepted === false) {
            logger("Weft: plan-exit request was already answered before the phone's reply arrived.", { level: "info" });
          }
        },
      ).catch((error) => logger(`Weft plan-exit response failed: ${error.message}`, { level: "warning" }));
    });
  }
  rebind(channel);

  async function offer(data = {}) {
    const requestId = data.requestId;
    if (!requestId) return;
    const options = exitPlanOptions(data);
    const payload = approvalRequest(
      requestId,
      "Exit Plan Mode",
      {
        summary: data.summary ?? "",
        ...(typeof data.planContent === "string" && data.planContent ? { planContent: data.planContent } : {}),
      },
      options,
    );
    pending.set(requestId, { payload });
    onPendingChange();
    if (channel) await channel.send(payload);
  }

  async function complete(data = {}) {
    const requestId = data.requestId;
    if (!requestId) return;
    clearPending(requestId);
    if (channel) await channel.send(approvalComplete(requestId, data.selectedAction ?? (data.approved ? "approved" : "rejected")));
  }

  function snapshotPending() {
    return [...pending.values()].map((entry) => entry.payload?.msg).filter(Boolean);
  }

  function clearPending(requestId) {
    pending.delete(requestId);
    onPendingChange();
  }

  function close() {
    unsubscribe?.();
    for (const requestId of [...pending.keys()]) clearPending(requestId);
    try {
      releaseInterest?.();
    } catch {
      // Releasing interest must never break shutdown.
    }
  }

  return { offer, complete, snapshotPending, close, rebind };
}

/**
 * Attach the relay to one Copilot session. `channel` (optional) is bound immediately; later
 * bindings use rebind(channel) and detach(). `onMeta(meta)` reports this session's summary
 * (title, busy, pending prompts, last conversation activity) whenever it changes, phone or not.
 * `log(event, fields, level)` writes sanitized diagnostics.
 */
export async function attachRelay({
  session,
  channel = null,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  permissionRelay,
  workspaceView,
  streamStore: providedStreamStore,
  onMeta = () => {},
  log = () => {},
} = {}) {
  if (!session) throw new Error("weft relay: session is required");

  const sessionId = session.sessionId ?? session.id ?? "unknown-session";
  const cwd = session.cwd ?? session.workingDirectory ?? process.cwd();
  // CLI chat title (summary). Often empty until the CLI derives one, so it is also
  // refreshed on every heartbeat and re-sent (as session_meta) when it changes.
  let lastTitle = await fetchTitle(session);
  const logger = (message, options = {}) => logToSession(session, message, options);
  // Saved stream events of this session, so a returning phone can catch up (streamStore.mjs).
  let streamStore = providedStreamStore;
  if (!streamStore) {
    try {
      streamStore = await createSessionStreamStore({
        sessionId, onIssue: () => logger("Weft catch-up cache was reset; older missed events may be unavailable.", { level: "warning", ephemeral: false }),
      });
    } catch (error) {
      logger("Weft durable catch-up is unavailable; live updates continue with memory-only catch-up. Check access to ~/.weft.", { level: "warning", ephemeral: false });
      log("stream_store.unavailable", { error: error?.name ?? "Error" }, "error");
      streamStore = await createSessionStreamStore({ sessionId, persist: false });
    }
  }
  const watch = createWatchLease();
  // The phone's last viewed catch-up position, sent with its watch requests, so session status can
  // count the replies it has not seen yet ("N new" in the session list).
  let phoneSeenPosition = null;
  const wireSubscriptions = [];
  let lastActivityAt = null;
  let lastMetaJson = null;
  let stopped = false;
  let lastBusy = null;
  const reportMeta = () => {
    if (stopped) return;
    const meta = {
      title: lastTitle || "",
      busy: typeof lastBusy === "boolean" ? lastBusy : null,
      pendingApprovals: approvals.snapshotPending().length + exitPlans.snapshotPending().length,
      pendingForms: elicitations.snapshotPending().length,
      lastActivityAt,
    };
    const json = JSON.stringify(meta);
    if (json === lastMetaJson) return;
    lastMetaJson = json;
    try {
      onMeta(meta);
    } catch {
      // Metadata reporting must never break the relay.
    }
  };
  // Pending-prompt changes can fire while the relays below are still being created.
  const pendingChanged = () => queueMicrotask(reportMeta);
  const approvals =
    permissionRelay ??
    createPermissionRelay({ channel, logger, log, onPendingChange: pendingChanged });
  approvals.setAvailability?.(() => watch.level !== "off");
  const elicitations = createElicitationRelay({ session, channel, logger, onPendingChange: pendingChanged });
  const exitPlans = createExitPlanModeRelay({ session, channel, logger, onPendingChange: pendingChanged });
  // In-memory recent-turns buffer: captures FULL assistant text live (the CLI store drops it for
  // long/multi-tool turns), so a connecting phone can backfill recent turns at full fidelity. Seeded
  // best-effort from the store so turns from before this extension started still show.
  const turnBuffer = createRecentTurns();
  try {
    const seedPage = await readHistory(sessionId, { limit: RECENT_TURNS_DEFAULT });
    turnBuffer.seed(seedPage.items);
  } catch {
    // Seeding is best-effort; the buffer still fills from the live stream.
  }
  const unsubscribers = [];
  // Voice Mode (#176): while on, each relayed phone prompt is prefixed with a directive telling
  // the agent its reply will be spoken aloud, so it authors for listening (short, no verbatim code)
  // instead of dense on-screen text. Toggled by the phone's CONTROL.VOICE_MODE message.
  let voiceModeActive = false;
  // Correlates phone-relayed prompts with their echoed user.message events so the relay
  // only re-broadcasts prompts that were actually typed at the laptop terminal.
  const promptOrigin = createPromptOriginTracker();
  const relayActivity = {
    idleReaffirmPending: false,
    activityUnknownLogged: false,
  };
  // Live agent status for this connection. `text` is the agent's own note (assistant.intent);
  // `thinkingId` is the reasoning block currently streaming, or null. Both are re-sent as a pair on
  // every change so the phone never has to merge partial updates.
  const agentStatus = { text: null, thinkingId: null };
  let streamStoreWarning = false;
  let captureChain = Promise.resolve();
  const outbound = [];
  let deliveryGeneration = 0;
  let delivering = false;
  let needsCatchUp = false;
  let lastPeerContactAt = null;

  const captureMessage = async (msg) => {
    const busyBefore = lastBusy;
    if (msg.eventType === EVENT_TYPE.STREAM && msg.eventSubtype === SUBTYPE.STREAM.ACTIVITY) lastBusy = msg.msg.busy;
    if (msg.eventType === EVENT_TYPE.STREAM &&
        (msg.eventSubtype === SUBTYPE.STREAM.USER_MESSAGE || msg.eventSubtype === SUBTYPE.STREAM.ASSISTANT_MESSAGE)) {
      lastActivityAt = msg.ts ?? Date.now();
      reportMeta();
    } else if (busyBefore !== lastBusy) reportMeta();
    try {
      const captured = await streamStore.capture(msg);
      if (captured) msg = captured;
    } catch (error) {
      if (!streamStoreWarning) {
        streamStoreWarning = true;
        logger("Weft catch-up could not be saved; the phone may miss some events.", { level: "warning", ephemeral: false });
      }
      log("stream_store.save_failed", { error: error?.name ?? "Error" }, "error");
    }
    return msg;
  };
  const currentSessionStatus = () => sessionStatus({
    busy: lastBusy, epoch: streamStore.epoch, cursor: streamStore.cursor,
    pendingApprovals: approvals.snapshotPending().length + exitPlans.snapshotPending().length,
    pendingForms: elicitations.snapshotPending().length,
    unseenReplies: streamStore.countUnseenReplies(phoneSeenPosition?.epoch ?? null, phoneSeenPosition?.cursor ?? 0),
  });
  // The last session_status sent on this binding; a status is sent only when the phone-visible
  // summary (busy, pending prompts, unseen replies) changed.
  let lastStatusKey = null;
  const sendSafe = async (msg, target = channel, capture = true) => {
    if (capture) msg = await captureMessage(msg);
    if (!channel || target !== channel) return;
    const level = watch.level;
    if ([EVENT_TYPE.STREAM, EVENT_TYPE.APPROVAL, EVENT_TYPE.ELICITATION].includes(msg.eventType) && level !== "detail") {
      if (level !== "compact") return;
      msg = currentSessionStatus();
    }
    if (msg.eventSubtype === SUBTYPE.CONTROL.HEARTBEAT && level !== "detail") return;
    if (msg.eventSubtype === SUBTYPE.CONTROL.SESSION_STATUS) {
      // The open chat (detail) also follows the catch-up position; the list (compact) does not.
      const { busy, pendingApprovals, pendingForms, unseenReplies, epoch, cursor } = msg.msg;
      const key = JSON.stringify([busy, pendingApprovals, pendingForms, unseenReplies, ...(level === "detail" ? [epoch, cursor] : [])]);
      if (key === lastStatusKey) return;
      lastStatusKey = key;
    }
    try {
      await channel.send(msg);
    } catch {
      // The binding ended; Station rebinds the relay when the phone is reachable again.
    }
  };

  const sendEvent = async (message) => {
    const msg = await captureMessage(message);
    if (!channel || stopped || watch.level === "off") return;
    const last = outbound.at(-1);
    if (
      msg.eventSubtype === SUBTYPE.STREAM.ASSISTANT_DELTA &&
      last?.msg.eventSubtype === msg.eventSubtype && last.msg.msg.messageId === msg.msg.messageId &&
      Buffer.byteLength(last.msg.msg.content + msg.msg.content) <= 32 * 1024
    ) {
      last.msg = { ...last.msg, msg: { ...last.msg.msg, content: last.msg.msg.content + msg.msg.content } };
    } else outbound.push({ msg, target: channel });
    if (outbound.length > 64) {
      const delta = outbound.findIndex((item) => item.msg.eventSubtype === SUBTYPE.STREAM.ASSISTANT_DELTA);
      outbound.splice(delta >= 0 ? delta : 0, 1);
      needsCatchUp = true;
    }
    startDelivery();
  };

  function startDelivery() {
    if (delivering) return;
    delivering = true;
    const generation = deliveryGeneration;
    void (async () => {
      while (!stopped && generation === deliveryGeneration && outbound.length) {
        const item = outbound.shift();
        await sendSafe(item.msg, item.target, false);
      }
      if (needsCatchUp && !stopped && generation === deliveryGeneration && channel && watch.level !== "off") {
        needsCatchUp = false;
        await sendSafe(currentSessionStatus());
      }
    })().catch((error) => log("delivery.failed", { error: error?.name ?? "Error" }, "error"))
      .finally(() => {
        if (generation !== deliveryGeneration) return;
        delivering = false;
        if (!stopped && outbound.length) startDelivery();
      });
  }

  const supportsWorkspacePolicy = workspaceView &&
    session.rpc?.tools?.execute &&
    session.rpc?.permissions?.paths?.list &&
    session.rpc?.permissions?.paths?.isPathWithinAllowedDirectories;
  let workspaceWarning = null;
  async function readWorkspaceCapabilities() {
    if (!supportsWorkspacePolicy) return [ATTENTION_CAPABILITY];
    let timer;
    try {
      await Promise.race([
        (async () => { await (await workspaceView()).checkAvailable(); })(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("Workspace policy check timed out.")), 5000);
          timer.unref?.();
        }),
      ]);
      workspaceWarning = null;
      return [ATTENTION_CAPABILITY, WORKSPACE_CAPABILITY, SESSION_FILES_CAPABILITY];
    } catch (error) {
      if (knownWorkspaceError(error) && error.code === "denied") {
        workspaceWarning = null;
        return [ATTENTION_CAPABILITY];
      }
      const message = `Files and Changes unavailable: ${knownWorkspaceError(error)
        ? error.message : "Workspace sharing checks could not complete. Reconnect or update Weft and Copilot. No files were read."}`;
      if (message !== workspaceWarning) {
        workspaceWarning = message;
        await sendSafe(logLine("warning", message));
      }
      return [ATTENTION_CAPABILITY];
    } finally { clearTimeout(timer); }
  }
  // One timer: the title is refreshed for Station's session list even with no phone; the heartbeat
  // itself is sent only while a phone is bound and watching.
  const heartbeatTimer = setInterval(() => {
    void (async () => {
      if (stopped) return;
      // The CLI keeps refining the chat title (summary) as the conversation grows.
      const title = await fetchTitle(session);
      const titleChanged = Boolean(title) && title !== lastTitle;
      if (titleChanged) {
        lastTitle = title;
        reportMeta();
      }
      if (!channel || watch.level !== "detail") return;
      // Carry the store's latest turn_index so a connected phone keeps a fresh forward cursor
      // (readLatestTurnIndex is best-effort and returns null on any read failure), plus the
      // authoritative busy flag so a dropped assistant.idle self-corrects within one beat.
      const [latestTurnIndex, activity] = await Promise.all([
        readLatestTurnIndex(sessionId),
        readSessionActivity(session),
      ]);
      if (!activity && !relayActivity.activityUnknownLogged) {
        relayActivity.activityUnknownLogged = true;
        logger("Weft: session activity RPC unavailable; heartbeat busy state is unknown.", {
          level: "info",
        });
      }
      const busy = relayActivity.idleReaffirmPending ? false : (activity ? activity.busy : null);
      await sendSafe(heartbeat(latestTurnIndex, busy));
      relayActivity.idleReaffirmPending = false;
      if (titleChanged) await sendSafe(sessionMeta(title));
    })().catch(() => {});
  }, heartbeatMs);
  heartbeatTimer.unref?.();

  if (typeof session.on === "function") {
    unsubscribers.push(
      session.on((event) =>
        {
          captureChain = captureChain.then(() =>
            handleSessionEvent(event, sendEvent, promptOrigin, elicitations, exitPlans, turnBuffer, relayActivity, agentStatus, captureMessage,
              async () => modelState(await readModelState(session))),
          ).catch((error) => log("session.capture_failed", { error: error?.name ?? "Error" }, "error"));
        },
      ),
    );
  }

  function bindSubscriptions() {
  if (!channel) return;
  const boundChannel = channel;
  const reply = (message) => sendSafe(message, boundChannel);
  wireSubscriptions.push(
    channel.onEvent(EVENT_TYPE.PROMPT, (msg) => {
      lastPeerContactAt = Date.now();
      if (channel !== boundChannel) return;
      if (msg?.eventSubtype !== SUBTYPE.PROMPT.PROMPT || typeof msg.msg?.text !== "string") return;
      const body = msg.msg;
      // Voice Mode (#176): prepend a spoken-response directive so the agent replies for LISTENING.
      // The directive is prepended to the text handed to the SDK (and recorded for echo dedup) —
      // the phone already shows the user's clean text optimistically.
      const promptText = voiceModeActive ? VOICE_MODE_PROMPT_PREFIX + body.text : body.text;
      // Remember this phone-typed prompt so its echoed user.message session event is
      // attributed to the phone (which already shows it optimistically) and not
      // re-broadcast as a terminal message. The correlation is held until consumed:
      // steering AND queued prompts can both surface long after they were relayed.
      const delivery = body.delivery === "enqueue" ? "enqueue" : "immediate";
      promptOrigin.record(promptText);
      // Map phone-relayed image attachments (base64) to Copilot SDK blob attachments.
      // Defensive: drop anything missing base64 `data` or a `mimeType`. The SDK resizes
      // images itself; the phone already downscales to keep the relay payload small.
      const attachments = Array.isArray(body.attachments)
        ? body.attachments
            .filter((a) => a && typeof a.data === "string" && a.data && typeof a.mimeType === "string" && a.mimeType)
            .map((a) => ({
              type: "blob",
              data: a.data,
              mimeType: a.mimeType,
              displayName: typeof a.name === "string" && a.name ? a.name : "image",
            }))
        : [];
      const sendOptions = attachments.length
        ? { prompt: promptText, attachments, mode: delivery }
        : { prompt: promptText, mode: delivery };
      void session
        .send?.(sendOptions)
        ?.catch?.((err) => {
          // The prompt never reached the session, so no user.message echo will ever arrive to
          // consume the correlation — release it so an identical terminal-typed prompt later
          // isn't silently swallowed as a phone echo.
          promptOrigin.forget(promptText);
          logger(`Weft prompt relay failed: ${err?.message ?? err}`, {
            level: "warning",
          });
        });
    }),
  );

  wireSubscriptions.push(
    channel.onEvent(EVENT_TYPE.CONTROL, (msg) => {
      lastPeerContactAt = Date.now();
      if (channel !== boundChannel) return;
      if (msg?.eventSubtype === SUBTYPE.CONTROL.WATCH_REQUEST) {
        void (async () => {
          const ack = watch.update(msg.msg);
          if (ack && (typeof msg.msg.seenEpoch === "string" || msg.msg.seenEpoch === null) &&
              Number.isSafeInteger(msg.msg.seenCursor) && msg.msg.seenCursor >= 0) {
            phoneSeenPosition = { epoch: msg.msg.seenEpoch, cursor: msg.msg.seenCursor };
          }
          if (!ack) return;
          await reply(watchState(ack.watchId, ack.level, ack.leaseMs));
          // A list view starts from the current summary, then hears only changes.
          if (ack.level === "compact") {
            lastStatusKey = null;
            await reply(currentSessionStatus());
          }
        })().catch((error) => logger(`Weft watch request failed: ${error.message}`, { level: "warning" }));
        return;
      }
      if (msg?.eventSubtype === SUBTYPE.CONTROL.CATCH_UP_REQUEST) {
        void (async () => {
          await captureChain;
          const page = await streamStore.page(msg.msg?.epoch, msg.msg?.cursor, msg.msg?.limit);
          await reply(catchUpPage(page.items, page.epoch, page.cursor, page.hasMore, page.gap));
        })().catch((error) => logger(`Weft catch-up request failed: ${error.message}`, { level: "warning" }));
        return;
      }
      if (msg?.eventSubtype === SUBTYPE.CONTROL.WORKSPACE_REQUEST) {
        void (async () => {
          const input = msg.msg;
          if (!validWorkspaceRequest(input)) {
            if (!stopped) await reply(workspaceResult({
              requestId: typeof input?.requestId === "string" ? input.requestId.slice(0, 96) : "invalid",
              error: { code: "invalid-request", message: "Invalid workspace request." },
            }));
            return;
          }
          let response;
          try {
            if (!workspaceView) throw new Error("unsupported");
            const view = await workspaceView();
            response = workspaceResult({ requestId: input.requestId, data: await view.handle(input) });
            if (Buffer.byteLength(JSON.stringify(response)) > WORKSPACE_LIMITS.frameBytes) {
              response = workspaceResult({ requestId: input.requestId,
                error: { code: "too-large", message: "The requested page is too large. Choose a narrower view." } });
            }
          } catch (error) {
            const known = knownWorkspaceError(error);
            response = workspaceResult({ requestId: input.requestId,
              error: { code: known ? error.code : "unavailable",
                message: known ? error.message : "Workspace preview is unavailable. Update Copilot and Weft." } });
          }
          if (!stopped) await reply(response);
        })();
        return;
      }
      if (msg?.eventSubtype === SUBTYPE.CONTROL.MODE) {
        void applyMode(session, msg.msg?.mode, logger, reply);
        return;
      }
      if (msg?.eventSubtype === SUBTYPE.CONTROL.MODEL_SET) {
        void applyModelChange(session, msg.msg, logger, reply);
        return;
      }
      if (msg?.eventSubtype === SUBTYPE.CONTROL.INTERRUPT) {
        void applyInterrupt(session, logger, reply);
        return;
      }
      if (msg?.eventSubtype === SUBTYPE.CONTROL.HISTORY_REQUEST) {
        void serveHistory(sessionId, msg.msg, reply, logger);
        return;
      }
      if (msg?.eventSubtype === SUBTYPE.CONTROL.RECENT_TURNS_REQUEST) {
        void serveRecentTurns(turnBuffer, msg.msg, reply, logger);
        return;
      }
      if (msg?.eventSubtype === SUBTYPE.CONTROL.VOICE_MODE) {
        voiceModeActive = Boolean(msg.msg?.active);
        logger(
          `Weft: voice mode ${voiceModeActive ? "on — replies authored for speech" : "off — normal replies"}.`,
          { level: "info" },
        );
        return;
      }
      if (msg?.eventSubtype === SUBTYPE.CONTROL.INVOKE_COMMAND) {
        void applyCommand(session, msg.msg, logger, reply);
        return;
      }
      if (msg?.eventSubtype === SUBTYPE.CONTROL.STATE_REQUEST) {
        void (async () => {
          await serveStateSnapshot({ session, sessionId, approvals, elicitations, exitPlans, sendSafe: reply, logger, readWorkspaceCapabilities, busyFallback: lastBusy });
          await reply(modelState(await readModelState(session)));
        })();
      }
    }),
  );
  }

  function detach() {
    lastPeerContactAt = null;
    lastStatusKey = null;
    phoneSeenPosition = null;
    deliveryGeneration++;
    outbound.length = 0;
    delivering = false;
    needsCatchUp = false;
    for (const unsubscribe of wireSubscriptions.splice(0)) unsubscribe?.();
    approvals.rebind?.(null);
    elicitations.rebind?.(null);
    exitPlans.rebind?.(null);
    channel = null;
    watch.reset();
  }

  /** Bind a channel to the phone: handlers attach first, then `channel_up` announces the session. */
  async function rebind(next) {
    detach();
    channel = next;
    if (!channel || stopped) return;
    const boundChannel = channel;
    const deliveryChannel = {
      onEvent: (...args) => boundChannel.onEvent(...args),
      send: (msg) => channel === boundChannel ? sendEvent(msg) : Promise.resolve(),
    };
    approvals.rebind?.(deliveryChannel);
    elicitations.rebind?.(deliveryChannel);
    exitPlans.rebind?.(deliveryChannel);
    bindSubscriptions();
    await sendSafe(channelUp(cwd, lastTitle, await readWorkspaceCapabilities()), boundChannel);
  }

  /** End the relay. `announce` tells a bound phone the session ended (channel_down). */
  async function stop(reason = "extension_shutdown", { announce = true } = {}) {
    if (stopped) return;
    stopped = true;
    deliveryGeneration++;
    outbound.length = 0;
    clearInterval(heartbeatTimer);
    for (const unsubscribe of unsubscribers.splice(0)) unsubscribe?.();
    await captureChain;
    for (const unsubscribe of wireSubscriptions.splice(0)) unsubscribe?.();
    approvals.close?.();
    elicitations.close?.();
    exitPlans.close?.();
    if (announce) await sendSafe(channelDown(reason));
    channel = null;
    await streamStore.close();
  }

  /** Run a phone-authored prompt that arrived outside a binding (queued after any current turn). */
  async function submitPrompt(text) {
    if (stopped || typeof text !== "string" || !text) return;
    promptOrigin.record(text);
    try {
      await session.send?.({ prompt: text, mode: "enqueue" });
    } catch (error) {
      promptOrigin.forget(text);
      logger(`Weft prompt relay failed: ${error?.message ?? error}`, { level: "warning" });
    }
  }

  if (channel) await rebind(channel);
  reportMeta();
  return {
    stop,
    detach,
    rebind,
    submitPrompt,
    onPermissionRequest: approvals.onPermissionRequest,
    get attached() {
      return channel !== null;
    },
    status: () => ({ attached: channel !== null, watchLevel: channel ? watch.level : "off", title: lastTitle, busy: lastBusy, lastPeerContactAt }),
  };
}

async function handleSessionEvent(event, sendSafe, promptOrigin, elicitations, exitPlans, turnBuffer, relayActivity, agentStatus, captureMessage, currentModelState = null) {
  if (event?.data?.toolName === "weft_workspace_access") return;
  if (!event?.type) return;
  const data = event.data ?? {};
  // Diagnostic hatch. Several SDK events are declared in the type catalog but only actually emitted
  // by some models or some runtimes, and because the interesting ones are ephemeral they never reach
  // the on-disk event log either — leaving no way to tell "never fires" from "we dropped it". With
  // WEFT_DEBUG_EVENTS=1 every event type is logged so that question is answerable without a rebuild.
  if (process.env.WEFT_DEBUG_EVENTS === "1") {
    try {
      console.error(`[weft] session event: ${event.type}`);
    } catch {
      // never let diagnostics take the relay down.
    }
  }
  // Re-send the whole status pair. Idempotent by construction: the phone replaces both fields, so a
  // dropped update self-corrects on the next one rather than leaving a half-applied state.
  const pushStatus = async () => {
    if (!agentStatus) return;
    await sendSafe(intent(agentStatus.text, agentStatus.thinkingId !== null));
  };
  const clearStatus = async () => {
    if (!agentStatus) return;
    if (agentStatus.text === null && agentStatus.thinkingId === null) return;
    agentStatus.text = null;
    agentStatus.thinkingId = null;
    await pushStatus();
  };
  switch (event.type) {
    case "assistant.message_start":
      if (relayActivity) relayActivity.idleReaffirmPending = false;
      // A turn is now in flight (text/reasoning) — tell the phone so its Stop control
      // appears for the whole abortable turn, not only while a tool runs.
      await sendSafe(activity(true));
      break;
    case "assistant.idle":
      // The agent's processing loop went idle: the turn is over, nothing left to abort.
      await clearStatus();
      await sendSafe(activity(false));
      if (relayActivity) relayActivity.idleReaffirmPending = true;
      break;
    case "elicitation.requested":
      // The agent asked a question (ask_user). Relay the form so the phone can answer it,
      // mirroring how native permission prompts are relayed.
      if (elicitations) await elicitations.offer(data);
      break;
    case "elicitation.completed":
      // Answered here, at the terminal, or on another device — dismiss the phone's form.
      if (elicitations) await elicitations.complete(data);
      break;
    case "exit_plan_mode.requested":
      // Plan-exit approval is not a permission hook; the SDK emits a distinct event.
      if (exitPlans) await exitPlans.offer(data);
      break;
    case "exit_plan_mode.completed":
      // Answered here, at the terminal, or on another device — dismiss the phone banner.
      if (exitPlans) await exitPlans.complete(data);
      break;
    case "assistant.message":
      // Text is landing, so any thinking block is over even if its completion event never arrived.
      // Belt-and-braces: without this a missing assistant.reasoning would tick the counter forever.
      if (agentStatus && agentStatus.thinkingId !== null) {
        agentStatus.thinkingId = null;
        await pushStatus();
      }
      turnBuffer?.recordAssistant(data.content ?? "", event.ts ?? Date.now(), data.messageId ?? event.id);
      await sendSafe(assistantMessage(data.content ?? "", data.messageId ?? event.id));
      break;
    case "assistant.message_delta":
      await sendSafe(assistantDelta(data.deltaContent ?? "", data.messageId ?? event.id));
      break;
    case "user.message": {
      // Echo prompts typed at the laptop terminal so the phone's transcript isn't missing
      // the user side of terminal-driven turns. Skip messages the terminal itself hides
      // (skill-injected `source`) or auto-injected autopilot continuations. Phone-relayed
      // prompts are already shown optimistically on the phone, so only re-broadcast those
      // we can't match to a recent phone injection (i.e. genuinely terminal-typed).
      const text = data.content ?? "";
      if (!text || data.source || data.isAutopilotContinuation) break;
      // Record the user side of EVERY real turn (both origins) so the phone can backfill it; the
      // phone dedups its own optimistic prompts by content. Do this BEFORE classify(), which
      // consumes the phone-prompt match used only for the terminal-echo decision below.
      turnBuffer?.recordUser(text, event.ts ?? Date.now(), event.id);
      const origin = promptOrigin?.classify(text) ?? "terminal";
      if (origin === "phone") {
        await captureMessage?.(userMessage(text, "phone", event.id));
        break;
      }
      await sendSafe(userMessage(text, "terminal", event.id));
      break;
    }
    case "assistant.intent": {
      // A one-line "what I'm doing now" hint. Ephemeral -- never written to the session log -- so it
      // is forwarded live and never replayed. Deliberately narrow: we relay this and the FACT that
      // the model is thinking, but never the reasoning text itself, which runs longer than the
      // answer, is the least filtered thing the model produces, and could not be backfilled on
      // reconnect without leaving history disagreeing with itself.
      if (!agentStatus) break;
      const text = typeof data.intent === "string" ? data.intent.trim() : "";
      if (!text || text === agentStatus.text) break;
      agentStatus.text = text;
      await pushStatus();
      break;
    }
    case "assistant.reasoning_delta": {
      // First chunk of a new reasoning block: the model started thinking. Only the transition is
      // relayed -- one message per block, not per chunk -- and it carries no duration, because the
      // phone times it from its own clock (see IntentMsg).
      if (!agentStatus) break;
      const id = data.reasoningId ?? event.id;
      if (!id || agentStatus.thinkingId === id) break;
      agentStatus.thinkingId = id;
      await pushStatus();
      break;
    }
    case "assistant.reasoning": {
      // The block completed. Stop the phone's counter; the content is deliberately discarded here.
      if (!agentStatus || agentStatus.thinkingId === null) break;
      agentStatus.thinkingId = null;
      await pushStatus();
      break;
    }
    case "tool.execution_start":
      if (relayActivity) relayActivity.idleReaffirmPending = false;
      // A tool call means the thought that chose it has finished.
      if (agentStatus && agentStatus.thinkingId !== null) {
        agentStatus.thinkingId = null;
        await pushStatus();
      }
      await sendSafe(activity(true));
      await sendSafe(
        toolStart(
          data.toolCallId ?? event.id,
          data.toolName ?? data.name ?? data.mcpToolName ?? data.functionName ?? "tool",
          data.arguments,
        ),
      );
      break;
    case "tool.execution_complete":
      await sendSafe(
        toolComplete(
          data.toolCallId ?? event.id,
          data.toolName ?? data.name ?? data.mcpToolName ?? data.functionName ?? "tool",
          Boolean(data.success),
          previewToolResult(data),
        ),
      );
      break;
    case "log":
    case "session.log":
      await sendSafe(logLine(data.level ?? "info", data.message ?? data.content ?? ""));
      break;
    case "session.error":
      await sendSafe(logLine("error", "Copilot reported a session error. Check the local session for details."));
      break;
    case "session.mode_changed":
      await sendSafe(modeChange(data.newMode ?? data.mode));
      break;
    case "session.model_change":
    case "session.permissions_changed":
      // Changed at the laptop, from the phone, or by the runtime (e.g. Auto routing or /allow-all).
      if (currentModelState) await sendSafe(await currentModelState());
      break;
  }
}

/** Answer a phone's HISTORY_REQUEST with a page of turns (forward, backward, or latest). `req` is
 *  the flat history_request payload (msg). */
async function serveHistory(sessionId, req, sendSafe, logger) {
  try {
    const before = Number.isFinite(req?.before) ? req.before : null;
    const since = Number.isFinite(req?.since) ? req.since : null;
    const page = await readHistory(sessionId, { before, since, limit: req?.limit });
    await sendSafe(history(page.items, page.nextCursor, page.hasMore, since));
  } catch (err) {
    logger?.(`Weft history request failed: ${err?.message ?? err}`, { level: "warning" });
    await sendSafe(history([], null, false));
  }
}

/** Answer a phone's RECENT_TURNS_REQUEST with the in-memory buffer's last `limit` turns (full
 *  assistant text). Self-contained snapshot — the phone merges it into the transcript tail. */
async function serveRecentTurns(turnBuffer, req, sendSafe, logger) {
  try {
    const items = turnBuffer?.snapshot?.(req?.limit) ?? [];
    await sendSafe(recentTurns(items));
  } catch (err) {
    logger?.(`Weft recent-turns request failed: ${err?.message ?? err}`, { level: "warning" });
    await sendSafe(recentTurns([]));
  }
}

/**
 * Answer a phone's STATE_REQUEST with a snapshot of the live session state so a fresh, reconnecting,
 * or MID-TURN join immediately shows the truth (working vs ready, current mode, latest turn cursor)
 * and re-renders any prompts still pending on the terminal — instead of waiting for the next event.
 */
async function serveStateSnapshot({ session, sessionId, approvals, elicitations, exitPlans, sendSafe, logger, readWorkspaceCapabilities, busyFallback = null }) {
  try {
    const [activity, mode, latestTurnIndex, capabilities] = await Promise.all([
      readSessionActivity(session),
      readCurrentMode(session),
      readLatestTurnIndex(sessionId),
      readWorkspaceCapabilities(),
    ]);
    await sendSafe(
      stateSnapshot({
        capabilities,
        // A one-shot connect snapshot defaults to idle when the host can't tell us (null).
        busy: activity?.busy ?? busyFallback ?? false,
        abortable: activity?.abortable ?? false,
        mode,
        latestTurnIndex,
        approvals: [
          ...(approvals?.snapshotPending?.() ?? []),
          ...(exitPlans?.snapshotPending?.() ?? []),
        ],
        elicitations: elicitations?.snapshotPending?.() ?? [],
      }),
    );
  } catch (err) {
    logger?.(`Weft state request failed: ${err?.message ?? err}`, { level: "warning" });
    // An empty snapshot is safe (ready + no pending); the phone falls back to live events.
    await sendSafe(stateSnapshot({}));
  }
}

/**
 * Best-effort read of whether a turn is in flight and whether it can be stopped. Prefers the
 * experimental `metadata.activity()` RPC ({ hasActiveWork, abortable }); falls back to
 * `metadata.isProcessing()`. Returns null when NEITHER is exposed — the caller must treat that
 * as "unknown", not "idle", so a per-beat heartbeat never clears a live Stop control on a host
 * that can't report activity.
 */
async function readSessionActivity(session) {
  const metadata = session?.rpc?.metadata;
  if (metadata && typeof metadata.activity === "function") {
    try {
      const a = await metadata.activity();
      if (a && typeof a === "object") {
        return { busy: Boolean(a.hasActiveWork), abortable: Boolean(a.abortable) };
      }
    } catch {
      // Experimental/absent — fall through to isProcessing.
    }
  }
  if (metadata && typeof metadata.isProcessing === "function") {
    try {
      const p = await metadata.isProcessing();
      const busy = Boolean(p && (typeof p === "object" ? p.isProcessing : p));
      return { busy, abortable: busy };
    } catch {
      // Fall through to unknown.
    }
  }
  return null;
}

/** Best-effort read of the session's current mode from the experimental metadata snapshot. */
async function readCurrentMode(session) {
  try {
    const snap = await session?.rpc?.metadata?.snapshot?.();
    const m = snap?.currentMode;
    const name = typeof m === "string" ? m : (m?.mode ?? m?.name);
    return MODES.includes(name) ? name : null;
  } catch {
    return null;
  }
}

async function applyMode(session, mode, logger, sendSafe) {
  if (!MODES.includes(mode)) {
    logger(`Weft: ignored unsupported mode "${mode}".`, { level: "warning" });
    return;
  }

  if (typeof session.rpc?.mode?.set === "function") {
    try {
      const result = await session.rpc.mode.set({ mode });
      const appliedMode = result?.mode ?? mode;
      logger(`Weft: mode change requested -> ${mode}; applied ${appliedMode}.`, {
        level: "info",
        ephemeral: false,
      });
      await sendSafe(modeChange(appliedMode));
    } catch (err) {
      logger(`Weft: mode change to ${mode} failed: ${err?.message ?? err}`, {
        level: "warning",
        ephemeral: false,
      });
    }
    return;
  }

  logger(`Weft: mode change requested -> ${mode} (best-effort fallback).`, {
    level: "info",
    ephemeral: false,
  });

  if (typeof session.send === "function") {
    await session.send({ prompt: `/${mode}`, mode: "immediate" });
  }
}

async function callIfAvailable(method, ...args) {
  if (typeof method !== "function") return null;
  try { return await method(...args); } catch { return null; }
}

const MAX_REPORTED_MODELS = 60;

/**
 * The session's model and reasoning effort, and the models this account can switch to, read from
 * the session RPC (model.getCurrent and model.list). Models disabled by policy are left out.
 */
async function readModelState(session) {
  const modelApi = session?.rpc?.model;
  const [current, listed] = await Promise.all([
    callIfAvailable(modelApi?.getCurrent?.bind(modelApi)),
    callIfAvailable(modelApi?.list?.bind(modelApi)),
  ]);
  const models = (Array.isArray(listed?.list) ? listed.list : []).flatMap((model) => {
    if (!model || typeof model.id !== "string" || !model.id || model.policy?.state === "disabled") return [];
    // Older CLIs report `supportedReasoningEfforts`; current ones pass the Copilot API shape through,
    // where the levels live in `capabilities.supports.reasoning_effort`.
    const efforts = [model.supportedReasoningEfforts, model.capabilities?.supports?.reasoning_effort]
      .find((value) => Array.isArray(value) && value.length) ?? [];
    return [{
      id: model.id,
      name: typeof model.name === "string" && model.name ? model.name : model.id,
      efforts: efforts.filter((effort) => typeof effort === "string" && effort),
      defaultEffort: typeof model.defaultReasoningEffort === "string" ? model.defaultReasoningEffort : null,
    }];
  }).slice(0, MAX_REPORTED_MODELS);
  const modelId = typeof current?.modelId === "string" && current.modelId ? current.modelId : null;
  const approvals = await readApprovals(session);
  return {
    ...(approvals ? { approvals } : {}),
    current: modelId ? {
      modelId,
      name: models.find((model) => model.id === modelId)?.name ?? modelId,
      reasoningEffort: typeof current.reasoningEffort === "string" && current.reasoningEffort ? current.reasoningEffort : null,
    } : null,
    models,
  };
}

const APPROVAL_LABELS = Object.freeze({ manual: "Ask each time", assisted: "AI review", "allow-all": "Allow all" });

/**
 * The session's tool-approval mode and the modes its managed policy allows right now
 * (permissions.getMode / getCapabilities). Null on CLIs without the permissions RPC.
 */
async function readApprovals(session) {
  const api = session?.rpc?.permissions;
  const [current, caps] = await Promise.all([
    callIfAvailable(api?.getMode?.bind(api)),
    callIfAvailable(api?.getCapabilities?.bind(api)),
  ]);
  const mode = current?.mode;
  if (!Object.hasOwn(APPROVAL_LABELS, mode)) return null;
  const available = ["manual"];
  if (caps?.assistedApproval || mode === "assisted") available.push("assisted");
  if (caps?.bypassPermissions || mode === "allow-all") available.push("allow-all");
  return { mode, available };
}

/**
 * Apply a phone's model and/or reasoning-effort choice through the session RPC: model.switchTo when
 * the model changes, model.setReasoningEffort when only the effort does. Only models the session
 * lists, and efforts that model supports, are accepted. The phone gets a short outcome line and the
 * refreshed model state either way.
 */
async function applyModelChange(session, request, logger, sendSafe) {
  const before = await readModelState(session);
  const modelId = typeof request?.modelId === "string" && request.modelId ? request.modelId : null;
  const effort = typeof request?.reasoningEffort === "string" && request.reasoningEffort ? request.reasoningEffort : null;
  const targetId = modelId ?? before.current?.modelId ?? null;
  const target = before.models.find((model) => model.id === targetId) ?? null;
  const report = async (level, text) => {
    logger(`Weft: ${text}`, { level, ephemeral: false });
    await sendSafe(logLine(level, text));
  };
  const modelApi = session.rpc?.model;
  const approvalMode = typeof request?.approvalMode === "string" ? request.approvalMode : null;
  try {
    if (approvalMode) {
      const label = APPROVAL_LABELS[approvalMode];
      if (!label || !before.approvals?.available.includes(approvalMode)) {
        await report("warning", `${label ?? approvalMode} isn't available for this session.`);
      } else if (typeof session.rpc?.permissions?.setMode !== "function") {
        await report("warning", "This Copilot version can't change approvals from the phone.");
      } else {
        const result = await session.rpc.permissions.setMode({ mode: approvalMode });
        await report(result?.success === false ? "warning" : "info", result?.success === false
          ? `Couldn't switch approvals to ${label}${result.reason === "managed_policy" ? ": blocked by your organization's policy" : ""}.`
          : `▷ Approvals set to ${label} from your phone.`);
      }
    } else if (!modelId && !effort) {
      await report("warning", "Model change ignored: nothing to change.");
    } else if (before.models.length && !target) {
      await report("warning", `${modelId ?? "That model"} isn't available for this session.`);
    } else if (effort && target && !target.efforts.includes(effort)) {
      await report("warning", `${target.name} doesn't support ${describeReasoningEffort(effort)} effort.`);
    } else if (modelId && modelId !== before.current?.modelId) {
      if (typeof modelApi?.switchTo !== "function") {
        await report("warning", "This Copilot version can't switch models from the phone.");
      } else {
        const result = await modelApi.switchTo({ modelId, ...(effort ? { reasoningEffort: effort } : {}) });
        const label = [target?.name ?? modelId, effort ? describeReasoningEffort(effort) : null].filter(Boolean).join(" · ");
        await report("info", result?.deferred
          ? `▷ ${label} will apply after the current turn.` : `▷ Switched to ${label} from your phone.`);
      }
    } else if (effort) {
      if (typeof modelApi?.setReasoningEffort !== "function") {
        await report("warning", "This Copilot version can't change reasoning effort from the phone.");
      } else {
        await modelApi.setReasoningEffort({ reasoningEffort: effort });
        await report("info", `▷ Reasoning effort set to ${describeReasoningEffort(effort)} from your phone.`);
      }
    } else {
      await report("info", `Already using ${target?.name ?? modelId}.`);
    }
  } catch (error) {
    await report("warning", `Couldn't change the model: ${error?.message ?? error}`);
  }
  await sendSafe(modelState(await readModelState(session)));
}

// A phone "Stop" maps to the SDK's turn-abort RPC. We probe session.rpc.abort the same
// way applyMode probes session.rpc.mode.set, and surface a notice so the phone gets
// immediate feedback even when the abort emits no further session events.
async function applyInterrupt(session, logger, sendSafe) {
  if (typeof session.rpc?.abort !== "function") {
    logger("Weft: interrupt requested but session.rpc.abort is unavailable.", {
      level: "warning",
      ephemeral: false,
    });
    return;
  }
  try {
    const result = await session.rpc.abort({ reason: "remote_command" });
    if (result && result.success === false) {
      logger(`Weft: interrupt failed: ${result.error ?? "unknown error"}.`, {
        level: "warning",
        ephemeral: false,
      });
      return;
    }
    logger("Weft: generation interrupted from phone.", { level: "info", ephemeral: false });
    await sendSafe(logLine("warning", "■ Generation stopped from your phone."));
  } catch (err) {
    logger(`Weft: interrupt threw: ${err?.message ?? err}`, {
      level: "warning",
      ephemeral: false,
    });
  }
}

// A phone-invoked slash command maps to the SDK's session.rpc.commands.invoke RPC. We defend in
// depth: even though the phone only offers whitelisted commands, we re-validate `name` against the
// shared whitelist here so a rogue/old client can't drive an arbitrary command. Probed defensively
// like applyMode/applyInterrupt (the rpc surface is @experimental) and feedback is relayed as a log
// line so the phone sees the outcome even when the command emits no further session events.
async function applyCommand(session, body, logger, sendSafe) {
  const command = getPhoneCommand(body?.name);
  if (!command) {
    logger(`Weft: ignored non-whitelisted command "/${body?.name ?? ""}" from phone.`, {
      level: "warning",
      ephemeral: false,
    });
    await sendSafe(logLine("warning", `Command /${body?.name ?? ""} isn't allowed from the phone.`));
    return;
  }
  const validated = validatePhoneCommandInput(command, body?.input);
  if (!validated.valid) {
    logger(`Weft: ${validated.error} Ignored phone request.`, { level: "warning", ephemeral: false });
    await sendSafe(logLine("warning", validated.error));
    return;
  }
  if (typeof session.rpc?.commands?.invoke !== "function") {
    logger(`Weft: /${command.name} requested but session.rpc.commands.invoke is unavailable.`, {
      level: "warning",
      ephemeral: false,
    });
    await sendSafe(logLine("warning", `This CLI build can't run /${command.name} remotely.`));
    return;
  }
  const input = validated.input;
  const shownInput = validated.option?.label ?? input;
  const shown = shownInput ? `/${command.name} ${shownInput}` : `/${command.name}`;
  try {
    const result = await session.rpc.commands.invoke(
      input ? { name: command.name, input } : { name: command.name },
    );
    if (result?.success === false) {
      throw new Error(result.error?.message ?? result.error ?? result.message ?? "Command was rejected by the CLI.");
    }
    logger(`Weft: ran ${shown} from phone.`, { level: "info", ephemeral: false });
    await sendSafe(logLine("info", `▷ Ran ${shown} from your phone.`));
  } catch (err) {
    logger(`Weft: ${shown} failed: ${err?.message ?? err}`, { level: "warning", ephemeral: false });
    await sendSafe(logLine("warning", `${shown} failed: ${err?.message ?? err}`));
  }
}

function inferToolName(request = {}) {
  return (
    request.toolName ??
    request.name ??
    request.command ??
    request.kind ??
    request.toolCallId ??
    "unknown"
  );
}

function inferToolArgs(request = {}, invocation = {}) {
  const candidates = [
    request.arguments,
    request.args,
    request.toolInput,
    request.parameters,
    request.params,
    request.input,
    invocation?.toolInput,
    invocation?.arguments,
    invocation?.args,
    invocation?.parameters,
    invocation?.params,
    invocation?.input,
  ];
  if (isShellToolName(inferToolName(request))) {
    for (const candidate of [...candidates, request, invocation]) {
      const command = findShellCommand(candidate);
      if (command) return { command };
    }
  }
  for (const candidate of candidates) {
    if (candidate != null) return candidate;
  }
  return request;
}

function isShellToolName(toolName) {
  return /(?:^|[_\-\s])(shell|bash|powershell|pwsh|terminal|command)(?:$|[_\-\s])/i.test(String(toolName ?? ""));
}

function findShellCommand(value, depth = 0, seen = new Set()) {
  if (value == null || depth > 4) return null;
  if (typeof value === "string") return value.trim() || null;
  if (typeof value !== "object" || seen.has(value)) return null;
  seen.add(value);
  for (const key of ["command", "cmd", "script"]) {
    const command = value[key];
    if (typeof command === "string" && command.trim()) return command.trim();
  }
  for (const key of ["toolInput", "arguments", "args", "parameters", "params", "input", "request", "invocation"]) {
    const command = findShellCommand(value[key], depth + 1, seen);
    if (command) return command;
  }
  return null;
}

function inferOptions(request = {}) {
  if (Array.isArray(request.options)) return request.options;
  return [
    { id: "approved", label: "Approve" },
    { id: "denied-interactively-by-user", label: "Deny" },
  ];
}

const EXIT_PLAN_DEFAULT_ACTIONS = ["exit_only", "autopilot"];
const EXIT_PLAN_REVISE_OPTION = "suggest_changes";

function exitPlanOptions(data = {}) {
  const actions = Array.isArray(data.actions) && data.actions.length ? data.actions : EXIT_PLAN_DEFAULT_ACTIONS;
  const options = [];
  const seen = new Set();
  for (const action of actions) {
    if (typeof action !== "string" || seen.has(action)) continue;
    seen.add(action);
    options.push({
      id: action,
      label: labelExitPlanAction(action),
      recommended: action === data.recommendedAction,
    });
  }
  if (!seen.has(EXIT_PLAN_REVISE_OPTION)) {
    options.push({ id: EXIT_PLAN_REVISE_OPTION, label: "Suggest changes", recommended: false });
  }
  return options;
}

function labelExitPlanAction(action) {
  switch (action) {
    case "exit_only":
      return "Exit plan mode";
    case "interactive":
    case "autopilot":
      return "Accept plan and build";
    case "autopilot_fleet":
      return "Accept plan, build, and start fleet";
    default:
      return action.replace(/_/g, " ");
  }
}

function exitPlanResponseFromOption(optionId) {
  if (optionId === EXIT_PLAN_REVISE_OPTION) {
    return { approved: false, feedback: "Please revise the plan." };
  }
  const selectedAction = typeof optionId === "string" ? optionId : "interactive";
  return {
    approved: true,
    selectedAction,
    autoApproveEdits: selectedAction === "autopilot" || selectedAction === "autopilot_fleet",
  };
}

// The Copilot CLI native runtime (>= 1.0.66) requires a permission-request hook to
// resolve to one of these kebab-case decision kinds. The older SDK-style kinds
// ("approved" / "denied-interactively-by-user" / "denied-by-permission-request-hook")
// are rejected by the runtime with: unknown variant `approved`, expected one of
// `approve-once`, `approve-for-session`, `reject`, `user-not-available`.
const NATIVE_DECISION_KINDS = new Set([
  "approve-once",
  "approve-for-session",
  "reject",
  "user-not-available",
]);

function permissionResultFromDecision(msg) {
  // Forward-compat: honor an exact native decision a future phone may send in `raw`.
  if (msg.raw && typeof msg.raw === "object" && NATIVE_DECISION_KINDS.has(msg.raw.kind)) {
    return msg.raw;
  }
  const approved =
    msg.optionId === "approve-once" ||
    msg.optionId === "approved" ||
    msg.optionId === "allow" ||
    msg.optionId === "approve";
  if (approved) return { kind: "approve-once" };
  return {
    kind: "reject",
    feedback: msg.raw?.feedback ?? "Denied from Weft mobile",
  };
}

function previewToolResult(data = {}) {
  const source =
    data.result?.detailedContent ??
    data.result?.content ??
    data.error?.message ??
    data.result ??
    "";
  const text = typeof source === "string" ? source : JSON.stringify(source);
  return text.length > 2_000 ? `${text.slice(0, 2_000)}…` : text;
}

/** Shape the phone's response into the SDK's ElicitResult ({ action, content? }). */
function elicitResultFromResponse(msg) {
  const action = msg?.action === "accept" || msg?.action === "decline" ? msg.action : "cancel";
  const result = { action };
  if (action === "accept" && msg?.content && typeof msg.content === "object") {
    result.content = msg.content;
  }
  return result;
}

/**
 * Find the runtime's "answer a pending elicitation" method. The native runtime exposes this as
 * `session.rpc.ui.handlePendingElicitation({ requestId, result }) -> { success }` — NOT the
 * `respondToElicitation(requestId, result)` shown in the stale SDK `.d.ts` (probing that returned
 * nothing, which is exactly what blocked remote ask_user answers). We probe `session.rpc.ui` then
 * `session.ui` defensively, matching weft's pattern for `session.rpc.abort` / `mode.set`.
 * Returns an async `(requestId, result) => boolean` responder (false = another client won the
 * race), or null when the host exposes no handler.
 */
function pickElicitationResponder(session, logger = () => {}) {
  for (const ui of [session?.rpc?.ui, session?.ui]) {
    const fn = ui?.handlePendingElicitation;
    if (typeof fn !== "function") continue;
    return async (requestId, result) => {
      try {
        const outcome = await fn.call(ui, { requestId, result });
        // `{ success: false }` means the terminal (or another device) already answered.
        return outcome?.success !== false;
      } catch (err) {
        logger(`Weft: handlePendingElicitation failed: ${err?.message ?? err}`, { level: "warning" });
        return false;
      }
    };
  }
  return null;
}

function pickExitPlanModeResponder(session, logger = () => {}) {
  for (const ui of [session?.rpc?.ui, session?.ui]) {
    const fn = ui?.handlePendingExitPlanMode;
    if (typeof fn !== "function") continue;
    return async (requestId, response) => {
      try {
        const outcome = await fn.call(ui, { requestId, response });
        return outcome?.success !== false;
      } catch (err) {
        logger(`Weft: handlePendingExitPlanMode failed: ${err?.message ?? err}`, { level: "warning" });
        return false;
      }
    };
  }
  for (const owner of [session, session?.rpc]) {
    const fn = owner?.respondToExitPlanMode;
    if (typeof fn !== "function") continue;
    return async (requestId, response) => {
      try {
        return (await fn.call(owner, requestId, response)) !== false;
      } catch (err) {
        logger(`Weft: respondToExitPlanMode failed: ${err?.message ?? err}`, { level: "warning" });
        return false;
      }
    };
  }
  return null;
}

/**
 * Best-effort `registerInterest("elicitation.requested")` so the runtime counts this consumer
 * as a listener and routes the prompt to us (SDK long-poll consumers aren't auto-observed).
 * Returns a releaser thunk; a no-op when the host doesn't expose the interest API.
 */
async function registerElicitationInterest(session, logger = () => {}) {
  return registerInterestForEvent(session, "elicitation.requested", logger);
}

async function registerInterestForEvent(session, eventType, logger = () => {}) {
  for (const owner of [session?.rpc, session]) {
    if (typeof owner?.registerInterest !== "function") continue;
    try {
      const result = await owner.registerInterest({ eventType });
      const handle = result?.handle;
      return () => {
        if (handle == null || typeof owner.releaseInterest !== "function") return;
        try {
          void owner.releaseInterest({ handle });
        } catch {
          // Idempotent per the SDK; ignore release failures.
        }
      };
    } catch (err) {
      logger(`Weft: registerInterest(${eventType}) failed; continuing: ${err?.message ?? err}`, {
        level: "info",
      });
      return () => {};
    }
  }
  return () => {};
}

// Resolve the CLI "chat title" (summary) for a session. Prefer the live metadata RPC when the
// host exposes it; otherwise read the CLI's own session store (the same source the session
// picker uses). Best-effort: returns "" on any failure so the phone falls back to the cwd name.
async function fetchTitle(session) {
  try {
    const snap = await session?.rpc?.metadata?.snapshot?.();
    const live = (snap && (snap.summary || snap.initialName)) || "";
    if (live) return live;
  } catch {
    // Metadata RPC is experimental/absent — fall through to the on-disk store.
  }
  return readSummary(session?.sessionId ?? session?.id);
}

function logToSession(session, message, options = {}) {
  try {
    if (typeof session.log === "function") {
      session.log(message, options);
    }
  } catch {
    // Logging must never break the relay.
  }
}
