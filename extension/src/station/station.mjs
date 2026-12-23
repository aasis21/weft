// SPDX-License-Identifier: Apache-2.0
//
// Station core: the laptop's ONE encrypted channel to the paired phone (protocol v4,
// shared/stationProtocol.mjs) and the hub every Copilot session dials over the local pipe.
//
//   phone ── SecureChannel over network.transport ──┐
//     "station" topic  hello → snapshot · watch · ping → pong · start · resume → launch · denied
//     "session" topic  one session's EventEnvelope, routed to/from that session's pipe
//     "control" topic  device features: terminal, clipboard, keep-awake, monitor, saved sessions
//                                                    │
//   sessions ── local pipe (pipe.mjs) ── router (sessionRouter.mjs) ── policy (policy.mjs)
//
// Nothing flows toward the phone unless it is bound, said hello, and the session is visible.
// Presence and the idle lease (phonePresence.mjs) drive network.setIdle().
import { existsSync, statSync } from "node:fs";
import { hostname } from "node:os";
import {
  DENIAL_REASON,
  DEVICE_CAPABILITY,
  EVENT_TYPE,
  LAUNCH_STATE,
  PAIRING_TTL_MS,
  STATION_FRAME,
  STATION_STATUS,
  STATION_TIMING,
  STATION_TOPIC,
  SUBTYPE,
  SecureChannel,
  buildPairingPayload,
  channelDown,
  clipboardResult,
  clipboardTextError,
  createPairingGate,
  deviceSnapshot,
  keepAwakeStatus,
  listenForPeers,
  normalizeKeepAwakeDuration,
  parseSessionFrame,
  parseStationFrame,
  sessionFrame,
  sessionList,
  stationDenied,
  stationLaunch,
  stationPong,
  stationSessions,
  stationSnapshot,
  stationStatus,
} from "@aasis21/weft-shared";
import * as copilotSessionStore from "../copilotSessionStore.mjs";
import { getOrCreateDeviceId } from "../deviceIdentity.mjs";
import { createDeviceTelemetryCollector } from "../deviceTelemetry.mjs";
import { createDeviceClipboard } from "../deviceClipboard.mjs";
import { createDeviceKeepAwakeController, validUtilityId } from "../deviceKeepAwake.mjs";
import { createTerminalHost } from "../terminalHost.mjs";
import { forgetPersistedPeer, getOrCreatePersistedIdentity, markPersistedIdentityConnected } from "../pairingIdentity.mjs";
import { appendStationLog } from "../stationLog.mjs";
import { timeAsync, timeBlocking } from "../slowOperations.mjs";
import { createTrafficLog } from "../trafficLog.mjs";
import { loadDeviceName } from "../transportConfig.mjs";
import { resolveVersion } from "../version.mjs";
import { createLauncher } from "./launcher.mjs";
import { createPhonePresence } from "./phonePresence.mjs";
import { PIPE_FRAME, readOrCreateStationSecret, startStationPipeServer, stationPipeAddress } from "./pipe.mjs";
import {
  checkResume, checkStart, checkTerminal, folderSummaries, isPathInside, isSessionVisible,
  loadPhoneAccess, setSessionVisibility, watchPhoneAccess,
} from "./policy.mjs";
import { createSessionRouter } from "./sessionRouter.mjs";

const DEVICE_MONITOR_INTERVAL_MS = 10_000;
const DEVICE_MONITOR_MIN_INTERVAL_MS = 5_000;
const DEVICE_MONITOR_MAX_INTERVAL_MS = 60_000;
const DEVICE_MONITOR_LEASE_MS = 45_000;
const DEVICE_MONITOR_MIN_LEASE_MS = 15_000;
const DEVICE_MONITOR_MAX_LEASE_MS = 120_000;
const SENDER_ID = "weft-station";

/** Comparable identity of a transport descriptor: the address a phone dials. */
function endpointKey(descriptor) {
  if (!descriptor || typeof descriptor !== "object") return null;
  return `${descriptor.kind ?? ""}|${descriptor.url ?? descriptor.channelId ?? ""}`;
}

function directoryExists(path) {
  return timeBlocking("station.folder_check", () => {
    try {
      return typeof path === "string" && path.length > 0 && existsSync(path) && statSync(path).isDirectory();
    } catch {
      return false;
    }
  });
}

const defaultLog = (event, fields = {}, level = "info") => appendStationLog(event, fields, { level });

/**
 * @param {object} options
 * @param {object} options.network - createStationNetwork() result: { transport, start, stop,
 *   descriptor(), status(), onStatus(fn), onPhoneDisconnect?(fn), setIdle(idle), setPhoneAway?(away), acknowledgeNewEndpoint?() }
 * @param {(event: string, fields?: object, level?: string) => void} [options.log]
 * @param {string} [options.baseDir] - Weft home (tests use a temporary one)
 * @param {{ channelId: string, keyPair: object, peerPublicKeyB64: string|null, peerEndpoint?: string|null }} [options.identity]
 * @param {string[]|null} [options.previousSessionIds] - sessions connected when the previous Station
 *   run ended (from its status file); a phone hello waits for them to redial (null: unknown)
 * @param {() => void} [options.onChange] - status, phone, lease or session list changed
 * @param {number} [options.startedAt] - when the Station process started, for `station.ready startupMs`
 * @param {(phase: string) => void} [options.onStartupStage] - one of start()'s phases finished
 */
export function createStation({
  network,
  log = defaultLog,
  baseDir,
  identity = null,
  deviceId = null,
  deviceName = null,
  pipeAddress = null,
  pipeSecret = null,
  sessionsApi = copilotSessionStore,
  launchSession,
  diagnoseLaunch,
  closeLaunchConsole,
  telemetryApi = createDeviceTelemetryCollector(),
  clipboardApi = createDeviceClipboard(),
  keepAwakeApi = createDeviceKeepAwakeController(),
  terminalHostFactory = createTerminalHost,
  monitoringLimits = {},
  pairingTtlMs = PAIRING_TTL_MS,
  timing = {},
  platform = process.platform,
  previousSessionIds = null,
  onChange = () => {},
  startedAt = Date.now(),
  onStartupStage = () => {},
} = {}) {
  if (!network?.transport) throw new Error("Station: a network with a transport is required");
  const t = {
    silenceMs: STATION_TIMING.PHONE_SILENCE_MS,
    foregroundSilenceMs: STATION_TIMING.PHONE_FOREGROUND_SILENCE_MS,
    leaseMs: STATION_TIMING.LEASE_MS,
    sessionsDebounceMs: STATION_TIMING.SESSIONS_DEBOUNCE_MS,
    launchPollMs: STATION_TIMING.LAUNCH_POLL_MS,
    tokenTtlMs: STATION_TIMING.LAUNCH_TOKEN_TTL_MS,
    policyDebounceMs: 150,
    // After a Station start, sessions redial within 0.5-5 s; answer a phone hello once they are back.
    startupHoldMs: 6_000,
    ...timing,
  };
  const stationDeviceId = deviceId ?? timeBlocking("station.device_id", () => getOrCreateDeviceId({ baseDir }));
  const stationDeviceName = deviceName ?? timeBlocking("station.device_name", () => loadDeviceName({ baseDir })) ?? hostname();
  const traffic = createTrafficLog({ baseDir });
  const safeLog = (event, fields, level) => {
    try {
      log(event, fields, level);
    } catch {
      // diagnostics never break Station
    }
  };

  let policy = loadPhoneAccess({ baseDir, platform });
  let policyWatch = null;
  let pairing = {
    channelId: identity?.channelId ?? null,
    keyPair: identity?.keyPair ?? null,
    trustedPeer: identity?.peerPublicKeyB64 ?? null,
    // The endpoint the trusted phone last reached Station on ("kind|url").
    peerEndpoint: identity?.peerEndpoint ?? null,
  };
  let pairingPayload = null;
  let pairingGate = null;
  let pairingGrantTimer = null;
  let pairingStop = null;
  let pipeServer = null;
  let started = false;
  let stopped = false;
  let networkStatusStop = null;
  let phoneDisconnectStop = null;
  let phoneAway = false;
  let keepAwakeUnsub = null;

  // The one phone binding.
  let channel = null;
  let channelSubscriptions = [];
  let boundPeer = null;
  let phoneReady = false;
  let phoneName = null;
  let activeMonitor = null;
  let lastSessionsJson = null;
  let sessionsTimer = null;
  let lastStatusKey = null;
  let readying = null;
  // Last launch frame per request, kept for LAUNCH_TOKEN_TTL_MS so a reconnecting phone learns results.
  const launchFrames = new Map();
  let sessionsReturned = null;
  const sessionsReturnedPromise = new Promise((resolve) => { sessionsReturned = resolve; });
  let holdTimer = null;

  const presence = createPhonePresence({
    silenceMs: t.silenceMs,
    foregroundSilenceMs: t.foregroundSilenceMs,
    leaseMs: t.leaseMs,
    onPresenceChange: (connected, reason) => {
      if (!connected) {
        unbindPhone(reason === "foreground-silent" ? "foreground-silent" : "silent");
        // An open app that went quiet may have lost the tunnel: check it now, not at the next interval.
        if (reason === "foreground-silent") void Promise.resolve(network.check?.("phone-silent")).catch(() => {});
      }
      notifyChange();
    },
    onLeaseChange: (active) => {
      safeLog("station.lease", { state: active ? "active" : "idle" });
      try {
        network.setIdle?.(!active);
      } catch {
        // network idling is an optimization
      }
      notifyChange();
    },
  });

  const router = createSessionRouter({
    isVisible: (session) => isSessionVisible(policy, session, { platform }),
    onSessionsChanged: () => scheduleSessions(),
    onSessionMessage: (sessionId, message) => {
      void sendToPhone(sessionFrame(sessionId, message));
    },
    onSessionConnected: (sessionId, hello) => {
      safeLog("session.connected", { sessionId });
      if (hello.launchToken) {
        const bound = launcher.bind(hello.launchToken, sessionId);
        // The session runs the phone's first prompt whether or not the phone is still connected.
        if (bound?.prompt && !router.send(sessionId, { t: PIPE_FRAME.PROMPT, text: bound.prompt })) {
          safeLog("launch.prompt_not_delivered", { sessionId }, "warn");
        }
      }
      if (previousSessionIds && previousSessionIds.every((id) => router.has(id))) sessionsReturned();
    },
    onSessionEnded: (sessionId, { abnormal, reason }) => {
      safeLog("session.ended", { sessionId, reason: abnormal ? "closed" : reason });
      // A session that died without saying bye never sent channel_down; say it for it.
      if (abnormal && phoneReady && isSessionVisible(policy, { sessionId, cwd: lastKnownCwd.get(sessionId) }, { platform })) {
        void sendToPhone(sessionFrame(sessionId, channelDown("session_ended")));
      }
      lastKnownCwd.delete(sessionId);
    },
    onVisibilityRequest: (sessionId, visible) => {
      try {
        policy = setSessionVisibility(sessionId, visible, { baseDir, platform });
        safeLog("policy.session_visibility", { sessionId, state: visible ? "shown" : "hidden" });
        applyPolicy(policy);
      } catch (error) {
        safeLog("policy.save_failed", { code: error?.code ?? "Error" }, "error");
      }
    },
  });
  const lastKnownCwd = new Map();

  const launcher = createLauncher({
    ...(launchSession ? { launch: launchSession } : {}),
    ...(diagnoseLaunch ? { diagnose: diagnoseLaunch } : {}),
    ...(closeLaunchConsole ? { closeConsole: closeLaunchConsole } : {}),
    pollMs: t.launchPollMs,
    tokenTtlMs: t.tokenTtlMs,
    log: (event, fields, level) => safeLog(event, fields, level),
    onUpdate: (update) => {
      void sendLaunch(update);
    },
  });

  const terminalHost = terminalHostFactory({
    allowTerminal: true,
    projectsApi: {
      listProjects: () => folderSummaries(policy).filter((folder) => folder.start)
        .map((folder) => ({ name: folder.name, path: folder.path, default: folder.isDefault })),
    },
    send: async (message) => {
      if (!channel || stopped) throw new Error("Phone disconnected.");
      await channel.send(message);
    },
    lifecycle: ({ event }) => safeLog("terminal.lifecycle", { state: event }),
  });

  function notifyChange() {
    syncPhoneAway();
    try {
      onChange();
    } catch {
      // observers are best-effort
    }
  }

  /**
   * A paired phone that is not connected while its lease is active may be failing to reach the
   * tunnel; the network checks it more often meanwhile. No paired phone or an expired lease keeps
   * the normal cadence.
   */
  function syncPhoneAway() {
    const away = started && !stopped && Boolean(pairingGate?.claimedPeerPublicKeyB64) && !channel && presence.leaseActive;
    if (away === phoneAway) return;
    phoneAway = away;
    try {
      network.setPhoneAway?.(away);
    } catch {
      // the check cadence is an optimization
    }
  }

  // ---- phone sends --------------------------------------------------------------------------------

  async function sendToPhone(message, { requireReady = true } = {}) {
    const target = channel;
    if (!target || stopped || (requireReady && !phoneReady)) return false;
    try {
      await timeAsync("phone.send", () => target.send(message));
      return true;
    } catch {
      return false;
    }
  }

  function capabilities() {
    return [
      DEVICE_CAPABILITY.MONITOR_V1,
      ...(terminalHost.supported && policy.terminal ? [DEVICE_CAPABILITY.TERMINAL_V1] : []),
      ...(clipboardApi?.supported === true ? [DEVICE_CAPABILITY.CLIPBOARD_V1] : []),
      ...(keepAwakeApi?.supported === true ? [DEVICE_CAPABILITY.KEEP_AWAKE_V1] : []),
    ];
  }

  function currentStatus() {
    const value = network.status?.() ?? null;
    return {
      status: Object.values(STATION_STATUS).includes(value?.status) ? value.status : STATION_STATUS.STARTING,
      detail: typeof value?.detail === "string" ? value.detail : null,
      since: Number.isFinite(value?.since) ? value.since : Date.now(),
    };
  }

  function snapshot() {
    const sessions = router.summaries({ visibleOnly: true });
    lastSessionsJson = JSON.stringify(sessions);
    return stationSnapshot({
      stationVersion: resolveVersion(),
      deviceName: stationDeviceName,
      status: currentStatus().status,
      sessions,
      folders: folderSummaries(policy),
      capabilities: capabilities(),
      launchPermissionMode: policy.launchPermissionMode,
    });
  }

  function scheduleSessions() {
    notifyChange();
    if (sessionsTimer || !phoneReady) return;
    sessionsTimer = setTimeout(() => {
      sessionsTimer = null;
      if (!phoneReady) return;
      const sessions = router.summaries({ visibleOnly: true });
      const json = JSON.stringify(sessions);
      if (json === lastSessionsJson) return;
      lastSessionsJson = json;
      void sendToPhone(stationSessions(sessions));
    }, t.sessionsDebounceMs);
    sessionsTimer.unref?.();
  }

  function applyPolicy(next) {
    policy = next;
    // The phone learns the new list before newly shown sessions announce themselves.
    if (phoneReady) void sendToPhone(snapshot());
    router.refresh();
    notifyChange();
  }

  // ---- pairing ------------------------------------------------------------------------------------

  function rebuildPairingGrant() {
    const transport = network.descriptor();
    // A new Dev Tunnel has no address until its first host is up: no pairing code until then
    // (the trusted phone still connects); the next status change builds it.
    pairingPayload = transport ? buildPairingPayload({
      channelId: pairing.channelId,
      publicKeyB64: pairing.keyPair.publicKeyB64,
      transport,
      appVersion: resolveVersion(),
      expiresAt: Date.now() + pairingTtlMs,
    }) : null;
    pairingGate = createPairingGate({
      pairingToken: pairingPayload?.token,
      expiresAt: pairingPayload?.expiresAt,
      trustedPeerPublicKeyB64: pairingGate?.claimedPeerPublicKeyB64 ?? pairing.trustedPeer ?? null,
    });
    schedulePairingGrantRefresh();
    notifyChange();
  }

  function schedulePairingGrantRefresh() {
    if (pairingGrantTimer) clearTimeout(pairingGrantTimer);
    pairingGrantTimer = null;
    if (stopped || pairingGate?.claimedPeerPublicKeyB64 || !pairingPayload?.expiresAt) return;
    pairingGrantTimer = setTimeout(() => {
      pairingGrantTimer = null;
      if (!stopped && !pairingGate?.claimedPeerPublicKeyB64) rebuildPairingGrant();
    }, Math.max(0, pairingPayload.expiresAt - Date.now() + 50));
    pairingGrantTimer.unref?.();
  }

  // The listener keeps one gate object; grants are swapped behind it without reinstalling.
  const gateProxy = {
    authorize: (input) => pairingGate?.authorize(input) === true,
    get claimedPeerPublicKeyB64() {
      return pairingGate?.claimedPeerPublicKeyB64 ?? null;
    },
  };

  async function bindPeer({ key, peer }) {
    if (stopped) return;
    if (boundPeer && channel && peer.publicKeyB64 === boundPeer.publicKeyB64 && peer.handshakeNonce === boundPeer.handshakeNonce) return;
    unbindPhone("rebind", { quiet: true });
    if (pairingGrantTimer) clearTimeout(pairingGrantTimer);
    pairingGrantTimer = null;
    boundPeer = peer;
    phoneName = typeof peer.senderName === "string" ? peer.senderName.slice(0, 100) : null;
    pairing.trustedPeer = peer.publicKeyB64;
    // A handshake on the current transport proves the phone has the current address.
    pairing.peerEndpoint = endpointKey(network.descriptor());
    timeBlocking("pairing.identity_write", () => markPersistedIdentityConnected(pairing.channelId, peer.publicKeyB64, { baseDir, endpoint: pairing.peerEndpoint }));
    if (currentStatus().status === STATION_STATUS.NEEDS_NEW_QR) {
      try {
        network.acknowledgeNewEndpoint?.();
      } catch {
        // best-effort
      }
    }
    const bound = new SecureChannel({
      transport: network.transport,
      key,
      identity: { channelId: pairing.channelId, senderId: SENDER_ID, senderName: stationDeviceName },
      observer: (entry) => timeBlocking("traffic.observe", () => traffic.observe(entry)),
    });
    channel = bound;
    channelSubscriptions = [
      bound.onEvent(STATION_TOPIC.STATION, (message) => timeBlocking("phone.frame.station", () => handleStationFrame(message, bound))),
      bound.onEvent(STATION_TOPIC.SESSION, (message) => timeBlocking("phone.frame.session", () => handleSessionFrame(message, bound))),
      bound.onEvent(EVENT_TYPE.CONTROL, (message) => timeBlocking("phone.frame.control", () => handleControl(message, bound))),
    ];
    traffic.note("phone_connected");
    safeLog("phone.bound", {});
    presence.bind();
    notifyChange();
  }

  /** Drop the phone binding: every session is told the phone is gone, so channel traffic stops. */
  function unbindPhone(reason, { quiet = false } = {}) {
    if (!channel) return;
    for (const unsubscribe of channelSubscriptions.splice(0)) {
      try {
        unsubscribe?.();
      } catch {
        // best-effort
      }
    }
    channel = null;
    phoneReady = false;
    router.setPhoneReady(false);
    terminalHost.disconnectPhone();
    stopMonitoring();
    if (sessionsTimer) clearTimeout(sessionsTimer);
    sessionsTimer = null;
    traffic.note("phone_disconnected");
    if (!quiet) {
      safeLog("phone.disconnected", { reason });
      presence.disconnect();
    }
    notifyChange();
  }

  // ---- readiness: snapshot first, then sessions stream ------------------------------------------------

  function startSessionsHold() {
    if (previousSessionIds && previousSessionIds.every((id) => router.has(id))) {
      sessionsReturned();
      return;
    }
    holdTimer = setTimeout(() => sessionsReturned(), t.startupHoldMs);
    holdTimer.unref?.();
  }

  /**
   * Send the snapshot and mark the phone ready only once it was sent. `force` resends it to an
   * already-ready phone (a new hello). Pending and recent launch results follow the snapshot.
   */
  function answerHello(bound, { force }) {
    if (readying?.bound === bound) return readying.promise;
    const promise = (async () => {
      await sessionsReturnedPromise;
      if (bound !== channel || stopped || (phoneReady && !force)) return;
      if (!(await sendToPhone(snapshot(), { requireReady: false })) || bound !== channel) return;
      lastStatusKey = statusKey(currentStatus());
      if (!phoneReady) {
        phoneReady = true;
        router.setPhoneReady(true);
        notifyChange();
      }
      await resendLaunches();
    })().finally(() => {
      if (readying?.promise === promise) readying = null;
    });
    readying = { bound, promise };
    return promise;
  }

  function pruneLaunchFrames() {
    const oldest = Date.now() - t.tokenTtlMs;
    for (const [requestId, entry] of launchFrames) if (entry.at < oldest) launchFrames.delete(requestId);
  }

  async function sendLaunch(update) {
    const frame = stationLaunch(update);
    pruneLaunchFrames();
    launchFrames.set(frame.requestId, { frame, at: Date.now() });
    return sendToPhone(frame);
  }

  async function resendLaunches() {
    pruneLaunchFrames();
    for (const { frame } of [...launchFrames.values()]) await sendToPhone(frame);
  }

  // ---- "station" topic ----------------------------------------------------------------------------

  async function handleStationFrame(message, bound) {
    if (bound !== channel || stopped) return;
    presence.frame();
    const frame = parseStationFrame(message);
    if (!frame) return;
    switch (frame.eventSubtype) {
      case STATION_FRAME.HELLO:
        presence.setForeground(frame.foreground);
        // Waits for redialing sessions after a Station start; never blocks the receive order.
        void answerHello(bound, { force: true });
        return;
      case STATION_FRAME.WATCH:
        presence.setForeground(frame.foreground);
        return;
      case STATION_FRAME.PING:
        await sendToPhone(stationPong(frame.id), { requireReady: false });
        // A snapshot that never arrived is resent until one does.
        if (!phoneReady) void answerHello(bound, { force: false });
        return;
      // Launches can wait seconds for a terminal; never hold up the channel's receive order (pings).
      case STATION_FRAME.START:
        void handleStart(frame).catch((error) => safeLog("launch.request_failed", { error: error?.name ?? "Error" }, "error"));
        return;
      case STATION_FRAME.RESUME:
        void handleResume(frame).catch((error) => safeLog("launch.request_failed", { error: error?.name ?? "Error" }, "error"));
        return;
      default:
    }
  }

  async function deny({ request, reason, requestId = null, sessionId = null }) {
    safeLog("policy.denied", { kind: request, reason });
    await sendToPhone(stationDenied({ request, reason, requestId, sessionId }), { requireReady: false });
  }

  async function handleStart(frame) {
    const decision = checkStart(policy, frame.folder, { platform });
    if (!decision.ok) {
      await deny({ request: STATION_FRAME.START, reason: decision.reason, requestId: frame.requestId });
      return;
    }
    if (!directoryExists(decision.path)) {
      await sendLaunch({
        requestId: frame.requestId, state: LAUNCH_STATE.FAILED, reason: "folder-missing",
        message: "That folder no longer exists on the laptop.",
      });
      return;
    }
    // The phone may only narrow the policy: any explicit mode other than "allow-all" launches with "ask".
    const mode = frame.permissionMode && frame.permissionMode !== "allow-all" ? "ask" : policy.launchPermissionMode;
    await launcher.launch({ requestId: frame.requestId, cwd: decision.path, mode, prompt: frame.prompt });
  }

  async function handleResume(frame) {
    const { requestId, sessionId } = frame;
    const live = router.get(sessionId);
    if (live) {
      if (!live.visible) {
        await deny({ request: STATION_FRAME.RESUME, reason: DENIAL_REASON.SESSION_HIDDEN, requestId, sessionId });
        return;
      }
      await sendLaunch({ requestId, state: LAUNCH_STATE.CONNECTED, sessionId });
      return;
    }
    let saved = null;
    try {
      saved = await Promise.resolve(sessionsApi.readSession?.(sessionId));
    } catch {
      saved = null;
    }
    const decision = checkResume(policy, saved ? { sessionId, cwd: saved.cwd } : null, { platform });
    if (!decision.ok) {
      await deny({ request: STATION_FRAME.RESUME, reason: decision.reason, requestId, sessionId });
      return;
    }
    if (!directoryExists(saved.cwd)) {
      await sendLaunch({
        requestId, state: LAUNCH_STATE.FAILED, reason: "folder-missing",
        message: "This session's folder no longer exists on the laptop.",
      });
      return;
    }
    await launcher.launch({ requestId, cwd: saved.cwd, mode: policy.launchPermissionMode, resumeSessionId: sessionId });
  }

  // ---- "session" topic ----------------------------------------------------------------------------

  async function handleSessionFrame(message, bound) {
    if (bound !== channel || stopped) return;
    presence.frame();
    const parsed = parseSessionFrame(message);
    if (!parsed) return;
    const reason = phoneReady ? router.deliver(parsed.sessionId, parsed.message) : DENIAL_REASON.SESSION_NOT_FOUND;
    if (reason) {
      await deny({
        request: typeof parsed.message.eventSubtype === "string" ? parsed.message.eventSubtype : parsed.message.eventType,
        reason,
        sessionId: parsed.sessionId,
      });
    }
  }

  // ---- "control" topic: device features -----------------------------------------------------------

  async function sendUtilityResult(bound, result) {
    if (stopped || !bound || bound !== channel) return;
    try {
      await bound.send(result);
    } catch {
      // transport errors never expose utility payloads
    }
  }

  async function handleClipboard(envelope, bound) {
    const operation = envelope.eventSubtype === SUBTYPE.CONTROL.CLIPBOARD_READ ? "read" : "write";
    const { requestId, text } = envelope.msg ?? {};
    let code = !validUtilityId(requestId) ? "invalid-request" : operation === "write" ? clipboardTextError(text) : null;
    let result;
    if (!code && clipboardApi?.supported !== true) code = "unsupported";
    if (!code) {
      try {
        result = operation === "read" ? await clipboardApi.readText() : await clipboardApi.writeText(text);
      } catch (error) {
        code = error?.code === "timeout" ? "timeout" : "unavailable";
      }
    }
    await sendUtilityResult(bound, clipboardResult(validUtilityId(requestId) ? requestId : "", operation, code ?? result?.code, result?.text));
  }

  async function handleKeepAwake(envelope, bound) {
    const { requestId, leaseId, durationMs } = envelope.msg ?? {};
    const subtype = envelope.eventSubtype;
    const invalid = !validUtilityId(requestId) ||
      (subtype !== SUBTYPE.CONTROL.KEEP_AWAKE_STATUS_REQUEST && !validUtilityId(leaseId)) ||
      (subtype === SUBTYPE.CONTROL.KEEP_AWAKE_START && normalizeKeepAwakeDuration(durationMs) === null);
    let code = invalid ? "invalid-request" : keepAwakeApi?.supported !== true ? "unsupported" : null;
    let status;
    try {
      if (code || subtype === SUBTYPE.CONTROL.KEEP_AWAKE_STATUS_REQUEST) status = await keepAwakeApi?.status?.();
      else if (subtype === SUBTYPE.CONTROL.KEEP_AWAKE_START) status = await keepAwakeApi.start({ leaseId, durationMs });
      else status = await keepAwakeApi.stop(leaseId);
    } catch (error) {
      code = error?.code === "timeout" ? "timeout" : "unavailable";
    }
    await sendUtilityResult(bound, keepAwakeStatus(validUtilityId(requestId) ? requestId : "", { ...status, ...(code ? { code } : {}) }));
  }

  function stopMonitoring(monitorId = null) {
    if (!activeMonitor || (monitorId && activeMonitor.id !== monitorId)) return;
    clearInterval(activeMonitor.intervalTimer);
    clearTimeout(activeMonitor.leaseTimer);
    activeMonitor = null;
  }

  async function sendMonitorSnapshot(monitor) {
    if (stopped || !channel || activeMonitor !== monitor || monitor.collecting || Date.now() >= monitor.expiresAt) return;
    monitor.collecting = true;
    try {
      let collected;
      try {
        collected = await telemetryApi.collectDeviceSnapshot();
      } catch {
        collected = { capturedAt: Date.now(), system: {}, apps: [], observedAt: {}, issues: [{ component: "system", code: "unavailable" }] };
      }
      if (stopped || !channel || activeMonitor !== monitor || Date.now() >= monitor.expiresAt) return;
      monitor.sequence += 1;
      await channel.send(deviceSnapshot({
        ...collected,
        monitorId: monitor.id,
        sequence: monitor.sequence,
        effectiveIntervalMs: monitor.intervalMs,
        leaseExpiresAt: monitor.expiresAt,
      }));
    } catch {
      // Best-effort telemetry: the next interval retries and lease expiry still cleans up.
    } finally {
      monitor.collecting = false;
    }
  }

  function startMonitoring({ monitorId, intervalMs, leaseMs } = {}) {
    const id = typeof monitorId === "string" ? monitorId.trim() : "";
    if (!id) return;
    const limit = (name, fallback) => monitoringLimits[name] ?? fallback;
    const effectiveIntervalMs = Math.max(limit("minIntervalMs", DEVICE_MONITOR_MIN_INTERVAL_MS),
      Math.min(limit("maxIntervalMs", DEVICE_MONITOR_MAX_INTERVAL_MS), Number(intervalMs) || limit("defaultIntervalMs", DEVICE_MONITOR_INTERVAL_MS)));
    const minLeaseMs = Math.max(limit("minLeaseMs", DEVICE_MONITOR_MIN_LEASE_MS), effectiveIntervalMs * 2);
    const effectiveLeaseMs = Math.max(minLeaseMs,
      Math.min(limit("maxLeaseMs", DEVICE_MONITOR_MAX_LEASE_MS), Number(leaseMs) || limit("defaultLeaseMs", DEVICE_MONITOR_LEASE_MS)));
    const armLease = (monitor) => {
      clearTimeout(monitor.leaseTimer);
      monitor.leaseTimer = setTimeout(() => stopMonitoring(monitor.id), Math.max(0, monitor.expiresAt - Date.now()));
      monitor.leaseTimer.unref?.();
    };
    const armInterval = (monitor) => {
      clearInterval(monitor.intervalTimer);
      monitor.intervalTimer = setInterval(() => { void sendMonitorSnapshot(monitor); }, monitor.intervalMs);
      monitor.intervalTimer.unref?.();
    };
    if (activeMonitor?.id === id) {
      activeMonitor.expiresAt = Date.now() + effectiveLeaseMs;
      armLease(activeMonitor);
      if (activeMonitor.intervalMs !== effectiveIntervalMs) {
        activeMonitor.intervalMs = effectiveIntervalMs;
        armInterval(activeMonitor);
      }
      return;
    }
    stopMonitoring();
    const monitor = { id, intervalMs: effectiveIntervalMs, expiresAt: Date.now() + effectiveLeaseMs, sequence: 0, collecting: false, intervalTimer: null, leaseTimer: null };
    activeMonitor = monitor;
    armLease(monitor);
    armInterval(monitor);
    void sendMonitorSnapshot(monitor);
  }

  // Saved sessions the phone may resume: only those the policy shows, live ones marked running.
  async function sendSavedSessionList(request, bound) {
    const { limit, cwd, sort, requestId } = request ?? {};
    let sessions = [];
    let folders = null;
    let errorCode;
    try {
      sessions = (await Promise.resolve(sessionsApi.listSessions({ limit, cwd, sort, strict: true }))) ?? [];
    } catch (error) {
      safeLog("session.list.store_failed", { code: error?.cause?.code ?? error?.code ?? error?.name }, "error");
      errorCode = "session-store-unavailable";
    }
    if (!errorCode) {
      sessions = sessions
        .filter((session) => checkResume(policy, session, { platform }).ok && directoryExists(session.cwd))
        .map((session) => (router.has(session.sessionId) ? { ...session, running: true } : session));
      try {
        const listed = (await Promise.resolve(sessionsApi.listSessionFolders?.(undefined, { strict: true }))) ?? null;
        folders = Array.isArray(listed)
          ? listed.filter((folder) => policy.folders.some((allowed) => isPathInside(allowed.path, folder.cwd ?? folder.path ?? "", platform)))
          : null;
      } catch {
        folders = null;
      }
    }
    await sendUtilityResult(bound, sessionList(sessions, folders, { requestId, cwd, sort, ...(errorCode ? { errorCode } : {}) }));
  }

  async function handleControl(envelope, bound) {
    if (stopped || bound !== channel || envelope?.eventType !== EVENT_TYPE.CONTROL) return;
    presence.frame();
    switch (envelope.eventSubtype) {
      case SUBTYPE.CONTROL.TERMINAL_REQUEST: {
        // Private shell traffic never reaches diagnostics. Every request needs the policy's terminal.
        const decision = checkTerminal(policy);
        if (!decision.ok) {
          terminalHost.disconnectPhone();
          await deny({ request: "terminal", reason: decision.reason });
          return;
        }
        // The terminal host keeps request order in its own queue; opening can take seconds.
        void terminalHost.handle(envelope.msg);
        return;
      }
      case SUBTYPE.CONTROL.CLIPBOARD_READ:
      case SUBTYPE.CONTROL.CLIPBOARD_WRITE:
        await handleClipboard(envelope, bound);
        return;
      case SUBTYPE.CONTROL.KEEP_AWAKE_START:
      case SUBTYPE.CONTROL.KEEP_AWAKE_STOP:
      case SUBTYPE.CONTROL.KEEP_AWAKE_STATUS_REQUEST:
        await handleKeepAwake(envelope, bound);
        return;
      case SUBTYPE.CONTROL.DEVICE_MONITOR_START:
        startMonitoring(envelope.msg ?? {});
        return;
      case SUBTYPE.CONTROL.DEVICE_MONITOR_STOP:
        stopMonitoring(envelope.msg?.monitorId);
        return;
      case SUBTYPE.CONTROL.SESSION_LIST_REQUEST:
        await sendSavedSessionList(envelope.msg, bound);
        return;
      case SUBTYPE.CONTROL.FORGET_DEVICE:
        await forgetPhone();
        return;
      default:
    }
  }

  /** The phone asked to be forgotten: drop it and require a fresh QR scan. */
  async function forgetPhone() {
    safeLog("phone.forgotten", {});
    unbindPhone("forgotten");
    boundPeer = null;
    pairing.trustedPeer = null;
    pairing.peerEndpoint = null;
    timeBlocking("pairing.identity_write", () => forgetPersistedPeer(pairing.channelId, { baseDir }));
    pairingGate = null;
    rebuildPairingGrant();
  }

  // ---- status ---------------------------------------------------------------------------------------

  const statusKey = (value) => `${value.status}|${value.detail ?? ""}`;

  function onNetworkStatus() {
    const value = currentStatus();
    const key = statusKey(value);
    if (key === lastStatusKey) return;
    lastStatusKey = key;
    safeLog("station.status", { state: value.status });
    // A replaced endpoint changes the QR, and a first address makes one possible; rebuild it for the next scan.
    if ((value.status === STATION_STATUS.NEEDS_NEW_QR || !pairingPayload) && pairing.keyPair) rebuildPairingGrant();
    if (phoneReady) void sendToPhone(stationStatus(value.status, { detail: value.detail, since: value.since }));
    notifyChange();
  }

  /**
   * Why a pairing QR is needed now: "pair" (no phone trusted yet), "new-address" (the trusted phone
   * reached Station on an endpoint that changed: needs-new-qr or another transport), or null. The
   * gate accepts the trusted phone's key on the new address; the token only matters for a first pair.
   */
  function pairingReason() {
    if (!gateProxy.claimedPeerPublicKeyB64) return "pair";
    if (currentStatus().status === STATION_STATUS.NEEDS_NEW_QR) return "new-address";
    if (pairing.peerEndpoint && pairing.peerEndpoint !== endpointKey(network.descriptor())) return "new-address";
    return null;
  }

  // ---- local control requests (Control Center, `weft` CLI) over the pipe --------------------------

  async function handleControlRequest(command, payload) {
    switch (command) {
      case "status":
        return api.status();
      case "traffic":
        return api.traffic();
      case "pairing": {
        const reason = pairingReason();
        if (reason && (!pairingPayload || pairingPayload.expiresAt <= Date.now() + 30_000 ||
            endpointKey(pairingPayload.transport) !== endpointKey(network.descriptor()))) rebuildPairingGrant();
        return {
          paired: Boolean(gateProxy.claimedPeerPublicKeyB64), phoneName, phoneConnected: phoneReady,
          reason, payload: reason ? pairingPayload : null,
        };
      }
      case "sessions.reload": {
        const installed = typeof payload?.installedVersion === "string" ? payload.installedVersion : resolveVersion();
        const summary = { requested: 0, current: 0 };
        for (const { sessionId, version } of router.list()) {
          if (version === installed) summary.current += 1;
          else if (router.send(sessionId, { t: PIPE_FRAME.RELOAD, whenIdle: true })) summary.requested += 1;
        }
        safeLog("sessions.reload_requested", { count: summary.requested });
        return summary;
      }
      default:
        throw Object.assign(new Error("Unknown Station request."), { code: "unknown-command" });
    }
  }

  // ---- lifecycle ------------------------------------------------------------------------------------

  async function start() {
    if (started) return api;
    started = true;
    if (!pairing.keyPair || !pairing.channelId) {
      const persisted = await getOrCreatePersistedIdentity({ baseDir });
      pairing = {
        channelId: persisted.channelId, keyPair: persisted.keyPair,
        trustedPeer: persisted.peerPublicKeyB64, peerEndpoint: persisted.peerEndpoint ?? null,
      };
    }
    await terminalHost.initialize?.();
    onStartupStage("terminal_runtime");
    try {
      keepAwakeUnsub = keepAwakeApi?.onStatus?.((status) => {
        void sendUtilityResult(channel, keepAwakeStatus(null, status));
      });
    } catch {
      // Optional status notifications must not prevent startup.
    }
    policyWatch = watchPhoneAccess({ baseDir, platform, debounceMs: t.policyDebounceMs, onChange: (next) => {
      safeLog("policy.changed", {});
      applyPolicy(next);
    } });
    onStartupStage("phone_access_watch");
    const secret = pipeSecret ?? timeBlocking("pipe.secret", () => readOrCreateStationSecret({ baseDir }));
    pipeServer = await startStationPipeServer({
      address: pipeAddress ?? stationPipeAddress({ baseDir }),
      secret,
      platform,
      onSession: (connection) => {
        lastKnownCwd.set(connection.hello.sessionId, connection.hello.cwd);
        router.attach(connection);
      },
      onRejected: (reason) => safeLog("pipe.rejected", { reason }, "warn"),
      onControl: (command, payload) => handleControlRequest(command, payload),
    });
    onStartupStage("pipe_server");
    networkStatusStop = network.onStatus?.(() => onNetworkStatus()) ?? null;
    // Station's own transport status is deliberately not watched here: a blip (e.g. a Supabase
    // rejoin) leaves the phone's key valid. Only phone silence, the phone's own connection closing
    // (Dev Tunnel relay) or a new handshake ends a binding.
    phoneDisconnectStop = network.onPhoneDisconnect?.(() => unbindPhone("transport")) ?? null;
    startSessionsHold();
    rebuildPairingGrant();
    const listener = await listenForPeers({
      transport: network.transport,
      keyPair: pairing.keyPair,
      connect: false,
      channelId: pairing.channelId,
      senderId: SENDER_ID,
      senderName: stationDeviceName,
      pairingGate: gateProxy,
      onPeer: (peer) => bindPeer(peer),
    });
    pairingStop = listener.stop;
    onStartupStage("pairing_listener");
    lastStatusKey = statusKey(currentStatus());
    safeLog("station.ready", { version: resolveVersion(), state: currentStatus().status, startupMs: Date.now() - startedAt });
    notifyChange();
    return api;
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    unbindPhone("stopping", { quiet: true });
    if (holdTimer) clearTimeout(holdTimer);
    sessionsReturned();
    presence.stop();
    launcher.stop();
    if (pairingGrantTimer) clearTimeout(pairingGrantTimer);
    pairingGrantTimer = null;
    pairingStop?.();
    pairingStop = null;
    policyWatch?.stop();
    networkStatusStop?.();
    phoneDisconnectStop?.();
    try {
      keepAwakeUnsub?.();
    } catch {
      // best-effort
    }
    router.closeAll();
    await pipeServer?.close().catch(() => {});
    pipeServer = null;
    let terminalError = null;
    try {
      await terminalHost.stop?.();
    } catch (error) {
      terminalError = error;
    }
    await Promise.allSettled([clipboardApi, keepAwakeApi].map(async (utility) => { await utility?.shutdown?.(); }));
    if (terminalError) throw terminalError;
  }

  const api = {
    start,
    stop,
    /** Station view for the status file, `weft status` and Control Center. */
    status() {
      const value = currentStatus();
      return {
        ...value,
        transport: network.kind ?? network.descriptor?.()?.kind ?? null,
        sessions: router.counts(),
        sessionList: router.summaries({ visibleOnly: false }),
        phone: { connected: phoneReady, name: phoneName, lastSeenAt: presence.lastFrameAt },
        paired: Boolean(gateProxy.claimedPeerPublicKeyB64),
        lease: { active: presence.leaseActive, until: presence.leaseUntil },
      };
    },
    traffic: () => ({ entries: traffic.snapshot() }),
    /** A fresh pairing QR for `weft pair` / Control Center (only when no phone is trusted yet). */
    refreshPairing() {
      if (started && !stopped) rebuildPairingGrant();
      return pairingPayload;
    },
    get pairingPayload() {
      return pairingPayload;
    },
    get paired() {
      return Boolean(gateProxy.claimedPeerPublicKeyB64);
    },
    get phoneConnected() {
      return phoneReady;
    },
    get channelId() {
      return pairing.channelId;
    },
    get deviceId() {
      return stationDeviceId;
    },
    get deviceName() {
      return stationDeviceName;
    },
    get pipeAddress() {
      return pipeServer?.address ?? null;
    },
  };
  return api;
}
