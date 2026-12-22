// SPDX-License-Identifier: Apache-2.0
// Dev Tunnel manager: keeps the public tunnel forwarding to Station's local relay hub and repairs
// it without the user. The host is the `devtunnel host <tunnelId>` CLI, supervised as a child of
// Station (see docs/design/0.3.0-lld.md section 6 for why not the in-process SDK host).
//
//   starting → hosting ⇄ (check) → repairing → hosting
//                          │            └─ 3 failed repairs → backoff (30 s → 5 min, jitter) → repairing
//                          ├─ internet down → waiting-network → (online) → check
//                          ├─ signed out → auth-required (until `weft signin`)
//                          └─ tunnel missing → recreate → needs-new-qr
//
// A check confirms internet first, then the public tunnel. Two failed public probes in a row
// (10 s apart) while the internet is up restart the host on the same tunnel and URL; that is the
// fix for the 54-hour outage, where an unreachable tunnel was treated as "offline" forever.
// Checks run every 5 minutes (15 when the lease is idle), every minute while a paired phone is
// away within its lease, and at once when the phone's relay connection closes (network.mjs) or a
// foreground phone goes silent (station.mjs).
import WebSocket from "ws";
import { STATION_STATUS } from "@aasis21/weft-shared";
import { timeAsync, timeBlocking } from "../slowOperations.mjs";
import {
  createPersistentTunnel, findDevTunnelBinary, killProcessTreeByPid, listProcessesWithCommandLines,
  readDevTunnelLoginState, readTunnelExistence, reconcileTunnelPort, allowAnonymousConnect,
  selectStrayTunnelHosts, selectTunnelBaseUrl, spawnDevTunnelHostProcess,
} from "../devtunnel.mjs";

export const DEVTUNNEL_SERVICE_URL = "https://global.rel.tunnels.api.visualstudio.com";

export const TUNNEL_STATE = Object.freeze({
  STOPPED: "stopped",
  STARTING: "starting",
  HOSTING: "hosting",
  REPAIRING: "repairing",
  BACKOFF: "backoff",
  WAITING_NETWORK: "waiting-network",
  AUTH_REQUIRED: "auth-required",
  NEEDS_NEW_QR: "needs-new-qr",
});

export const TUNNEL_TIMING = Object.freeze({
  healthyCheckMs: 5 * 60_000,
  idleCheckMs: 15 * 60_000,
  phoneAwayCheckMs: 60_000,
  confirmFailureMs: 10_000,
  repairRetryMs: 5_000,
  waitingNetworkPollMs: 30_000,
  authPollMs: 2 * 60_000,
  backoffMinMs: 30_000,
  backoffMaxMs: 5 * 60_000,
  repairsBeforeBackoff: 3,
  failedProbesBeforeRepair: 2,
  hostUrlTimeoutMs: 45_000,
  propagationProbes: 4,
  propagationDelayMs: 3_000,
});

// Reasons that may cut a backoff short: something outside changed, so retrying now is worthwhile.
const URGENT_REASONS = new Set(["start", "wake", "network", "signin"]);

export const systemClock = Object.freeze({
  now: () => Date.now(),
  setTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (timer) => clearTimeout(timer),
  random: () => Math.random(),
});

export function stationStatusForTunnelState(state) {
  switch (state) {
    case TUNNEL_STATE.HOSTING: return STATION_STATUS.ONLINE;
    case TUNNEL_STATE.REPAIRING:
    case TUNNEL_STATE.BACKOFF: return STATION_STATUS.TUNNEL_REPAIRING;
    case TUNNEL_STATE.WAITING_NETWORK: return STATION_STATUS.WAITING_NETWORK;
    case TUNNEL_STATE.AUTH_REQUIRED: return STATION_STATUS.AUTH_REQUIRED;
    case TUNNEL_STATE.NEEDS_NEW_QR: return STATION_STATUS.NEEDS_NEW_QR;
    default: return STATION_STATUS.STARTING;
  }
}

/** Jittered backoff after `repairsBeforeBackoff` failed repairs: 30 s doubling to 5 min, ±20%. */
export function tunnelBackoffDelayMs(failedRepairs, { timing = TUNNEL_TIMING, random = Math.random } = {}) {
  const step = Math.max(0, failedRepairs - timing.repairsBeforeBackoff);
  const base = Math.min(timing.backoffMaxMs, timing.backoffMinMs * 2 ** step);
  return Math.round(Math.min(timing.backoffMaxMs, Math.max(timing.backoffMinMs, base * (0.8 + 0.4 * random()))));
}

/** True when the tunnel service answers HTTPS at all; any HTTP status means the internet is up. */
export async function probeInternet({ url = DEVTUNNEL_SERVICE_URL, timeoutMs = 5_000, fetchImpl = fetch } = {}) {
  try {
    const response = await fetchImpl(url, { method: "HEAD", signal: AbortSignal.timeout(timeoutMs), cache: "no-store" });
    await response.body?.cancel?.();
    return true;
  } catch {
    return false;
  }
}

/**
 * Probe the public tunnel the phone dials: "ok" (forwarded to the relay hub), "rejected" (the
 * tunnel service answered but refused, e.g. 404 with no host connected) or "unreachable".
 */
export function probePublicTunnel(baseUrl, { timeoutMs = 10_000, createSocket = (url) => new WebSocket(url) } = {}) {
  return new Promise((resolve) => {
    let socket;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket?.terminate(); } catch { /* Best effort. */ }
      resolve(result);
    };
    const timer = setTimeout(() => finish("unreachable"), timeoutMs);
    try {
      socket = createSocket(`${baseUrl}/?channelId=__weft_healthcheck__`);
    } catch {
      finish("unreachable");
      return;
    }
    socket.once("open", () => finish("ok"));
    socket.once("unexpected-response", () => finish("rejected"));
    socket.once("error", (error) => finish(/unexpected server response/i.test(error?.message ?? "") ? "rejected" : "unreachable"));
  });
}

class TunnelHostError extends Error {
  constructor(kind, message, options) {
    super(message, options);
    this.kind = kind;
  }
}

/** Classify why `devtunnel host` failed from its stderr: "auth", "tunnel-unusable" or "exited". */
export function classifyHostFailure(stderr) {
  const text = String(stderr ?? "");
  if (/login token expired|not logged in|not signed in|please (?:log|sign) ?in/i.test(text)) return "auth";
  if (/unauthorized|forbidden|\b40[34]\b|not\s*found|does not exist/i.test(text)) return "tunnel-unusable";
  return "exited";
}

/**
 * The CLI-backed host service: sign-in check, tunnel provisioning, host process and stray-host
 * cleanup. Every dependency is injectable for tests.
 */
export function createCliTunnelHostService({
  findBinary = findDevTunnelBinary,
  readLoginState = readDevTunnelLoginState,
  tunnelExistence = readTunnelExistence,
  reconcilePort = reconcileTunnelPort,
  allowAnonymous = allowAnonymousConnect,
  createTunnel = createPersistentTunnel,
  spawnHost = spawnDevTunnelHostProcess,
  listProcesses = listProcessesWithCommandLines,
  killPid = killProcessTreeByPid,
} = {}) {
  const requireBinary = async () => {
    const bin = await findBinary();
    if (!bin) throw new TunnelHostError("exited", "The devtunnel CLI was not found or did not respond.");
    return bin;
  };
  return {
    async checkLogin() {
      const bin = await findBinary();
      return bin ? readLoginState(bin) : "unavailable";
    },
    async prepareTunnel({ tunnelId, relayPort }) {
      const bin = await requireBinary();
      if (tunnelId && await tunnelExistence(bin, tunnelId) === "exists") {
        await reconcilePort(bin, tunnelId, relayPort);
        await allowAnonymous(bin, tunnelId);
        return { tunnelId, created: false };
      }
      return { tunnelId: await createTunnel(bin, relayPort), created: true };
    },
    async stopStrayHosts({ tunnelId }) {
      try {
        for (const stray of selectStrayTunnelHosts(await listProcesses(), { tunnelId })) await killPid(stray.pid);
      } catch {
        // Best effort: a leftover host only competes for the tunnel until the next repair.
      }
    },
    async startHost({ tunnelId, relayPort }) {
      const bin = await requireBinary();
      const child = spawnHost(bin, tunnelId);
      let stdout = "";
      let stderr = "";
      let resolveUrl;
      const url = new Promise((resolve) => { resolveUrl = resolve; });
      child.stdout?.on("data", (chunk) => {
        stdout = (stdout + chunk.toString()).slice(-64 * 1024);
        const selected = selectTunnelBaseUrl(stdout, relayPort);
        if (selected) resolveUrl(selected);
      });
      child.stderr?.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-16 * 1024); });
      const exited = new Promise((resolve) => {
        child.once("error", (error) => resolve({ code: null, stderr: error.message }));
        child.once("close", (code) => resolve({ code, stderr }));
      });
      return {
        pid: child.pid,
        url,
        exited,
        async stop() {
          if (child.exitCode === null && child.signalCode === null) await killPid(child.pid);
        },
      };
    },
  };
}

/**
 * The tunnel manager state machine. `store` persists { tunnelId, relayPort, baseUrl } so the URL
 * survives restarts. `onChange({ state, detail, url })` fires on every state change.
 */
export function createDevTunnelHost({
  relayPort,
  service = createCliTunnelHostService(),
  store,
  checkInternet = () => probeInternet(),
  checkPublicTunnel = (url) => probePublicTunnel(url),
  clock = systemClock,
  timing: timingOverrides = {},
  log = () => {},
  onChange = () => {},
} = {}) {
  const timing = { ...TUNNEL_TIMING, ...timingOverrides };
  // Awaited steps are logged as slow operations only well past their usual duration.
  const internetUp = () => timeAsync("devtunnel.internet_check", () => checkInternet(), { thresholdMs: 3_000 });
  const probePublic = (target) => timeAsync("devtunnel.public_probe", () => checkPublicTunnel(target), { thresholdMs: 5_000 });
  const cli = (name, run) => timeAsync(`devtunnel.${name}`, run, { thresholdMs: 10_000 });
  let state = TUNNEL_STATE.STOPPED;
  let detail = null;
  let tunnelId = null;
  let url = null;
  let host = null;
  let idle = false;
  let phoneAway = false;
  let stopping = true;
  let endpointReplaced = false;
  let failedProbes = 0;
  let failedRepairs = 0;
  let timer = null;
  let running = null;
  let rerunReason = null;

  const sleep = (ms) => (ms > 0 ? new Promise((resolve) => clock.setTimeout(resolve, ms)) : Promise.resolve());

  function setState(next, why = null) {
    if (stopping && next !== TUNNEL_STATE.STOPPED) return;
    if (next === state && why === detail) return;
    const previous = state;
    state = next;
    detail = why;
    log("devtunnel.state", { state: next, reason: why ?? undefined, attempt: failedRepairs || undefined },
      [TUNNEL_STATE.HOSTING, TUNNEL_STATE.STARTING, TUNNEL_STATE.STOPPED].includes(next) ? "info" : "warn");
    timeBlocking("devtunnel.state_handlers", () => onChange({ state: next, previous, detail: why, url }));
  }

  const hostedState = () => (endpointReplaced ? TUNNEL_STATE.NEEDS_NEW_QR : TUNNEL_STATE.HOSTING);

  function schedule(ms, reason) {
    if (timer) clock.clearTimeout(timer);
    timer = stopping ? null : clock.setTimeout(() => {
      timer = null;
      void check(reason);
    }, ms);
  }

  function scheduleRoutineCheck() {
    if (state === TUNNEL_STATE.WAITING_NETWORK) schedule(timing.waitingNetworkPollMs, "network-poll");
    else if (state === TUNNEL_STATE.AUTH_REQUIRED) schedule(timing.authPollMs, "auth-poll");
    else if (idle) schedule(timing.idleCheckMs, "periodic");
    // A paired phone that is not connected may be failing to reach the tunnel: check it often.
    else schedule(phoneAway ? timing.phoneAwayCheckMs : timing.healthyCheckMs, "periodic");
  }

  /** A cadence change while healthy; a pending confirmation probe or repair keeps its timer. */
  function rescheduleRoutineCheck() {
    if (!stopping && !running && failedProbes === 0 && [TUNNEL_STATE.HOSTING, TUNNEL_STATE.NEEDS_NEW_QR].includes(state)) scheduleRoutineCheck();
  }

  async function stopHost() {
    const current = host;
    host = null;
    await current?.stop().catch(() => {});
  }

  async function launchHost() {
    const handle = await cli("host_start", () => service.startHost({ tunnelId, relayPort }));
    if (stopping) {
      await handle.stop().catch(() => {});
      throw new TunnelHostError("exited", "Station is stopping");
    }
    host = handle;
    let timeoutTimer;
    try {
      const hostedUrl = await Promise.race([
        handle.url,
        handle.exited.then((exit) => {
          throw new TunnelHostError(classifyHostFailure(exit?.stderr), `devtunnel host exited (code ${exit?.code ?? "unknown"})`);
        }),
        new Promise((_, reject) => {
          timeoutTimer = clock.setTimeout(() => reject(new TunnelHostError("exited", "timed out waiting for the tunnel URL")), timing.hostUrlTimeoutMs);
        }),
      ]);
      void handle.exited.then(() => {
        if (host !== handle || stopping) return;
        host = null;
        log("devtunnel.host_exited", {}, "warn");
        void check("host-exit");
      });
      return hostedUrl;
    } catch (error) {
      if (host === handle) host = null;
      await handle.stop().catch(() => {});
      throw error;
    } finally {
      clock.clearTimeout(timeoutTimer);
    }
  }

  async function confirmPublicTunnel() {
    for (let attempt = 0; attempt < timing.propagationProbes; attempt += 1) {
      if (attempt > 0) await sleep(timing.propagationDelayMs);
      if (stopping) return false;
      if (await probePublic(url) === "ok") return true;
    }
    return false;
  }

  async function repair(why) {
    failedProbes = 0;
    if (state !== TUNNEL_STATE.STARTING) setState(TUNNEL_STATE.REPAIRING, why);
    await stopHost();
    const login = await cli("login_check", () => service.checkLogin());
    if (stopping) return;
    if (login === "signed-out") {
      setState(TUNNEL_STATE.AUTH_REQUIRED, "devtunnel-signed-out");
      scheduleRoutineCheck();
      return;
    }
    try {
      const previous = store.read();
      const prepared = await cli("prepare", () => service.prepareTunnel({ tunnelId, relayPort }));
      if (stopping) return;
      tunnelId = prepared.tunnelId;
      await cli("stray_hosts", () => service.stopStrayHosts({ tunnelId }));
      const hostedUrl = await launchHost();
      if (stopping) return;
      url = hostedUrl;
      if (previous?.baseUrl && previous.baseUrl !== url) endpointReplaced = true;
      store.write({ tunnelId, relayPort, baseUrl: url });
      if (!(await confirmPublicTunnel())) throw new TunnelHostError("unreachable", "the public tunnel did not answer after the host restarted");
      if (stopping) return;
      failedRepairs = 0;
      setState(hostedState(), prepared.created && endpointReplaced ? "tunnel-recreated" : null);
      scheduleRoutineCheck();
    } catch (error) {
      if (stopping) return;
      if (error?.kind === "auth") {
        setState(TUNNEL_STATE.AUTH_REQUIRED, "devtunnel-signed-out");
        scheduleRoutineCheck();
        return;
      }
      if (error?.kind === "tunnel-unusable" && tunnelId) {
        // The tunnel was deleted, expired or belongs to another sign-in: the next attempt creates one.
        tunnelId = null;
      }
      if (!(await internetUp())) {
        setState(TUNNEL_STATE.WAITING_NETWORK, "internet-unreachable");
        scheduleRoutineCheck();
        return;
      }
      failedRepairs += 1;
      if (failedRepairs >= timing.repairsBeforeBackoff) {
        setState(TUNNEL_STATE.BACKOFF, error?.kind ?? "repair-failed");
        schedule(tunnelBackoffDelayMs(failedRepairs, { timing, random: clock.random }), "backoff-elapsed");
      } else {
        setState(state === TUNNEL_STATE.STARTING ? TUNNEL_STATE.STARTING : TUNNEL_STATE.REPAIRING, error?.kind ?? "repair-failed");
        schedule(timing.repairRetryMs, "repair-retry");
      }
    }
  }

  async function runCheck(reason) {
    if (stopping) return;
    if (state === TUNNEL_STATE.BACKOFF && timer && !URGENT_REASONS.has(reason)) return;
    if (timer) {
      clock.clearTimeout(timer);
      timer = null;
    }
    if (state === TUNNEL_STATE.AUTH_REQUIRED) {
      if (await cli("login_check", () => service.checkLogin()) !== "signed-in") {
        scheduleRoutineCheck();
        return;
      }
      failedRepairs = 0;
      await repair("signed-in");
      return;
    }
    if (!host) {
      await repair(reason === "host-exit" ? "host-exited" : "host-not-running");
      return;
    }
    if (!(await internetUp())) {
      failedProbes = 0;
      setState(TUNNEL_STATE.WAITING_NETWORK, "internet-unreachable");
      scheduleRoutineCheck();
      return;
    }
    if (stopping) return;
    const result = await probePublic(url);
    if (stopping) return;
    if (result === "ok") {
      failedProbes = 0;
      failedRepairs = 0;
      setState(hostedState(), null);
      scheduleRoutineCheck();
      return;
    }
    failedProbes += 1;
    if (failedProbes < timing.failedProbesBeforeRepair) {
      schedule(timing.confirmFailureMs, "confirm-public-tunnel");
      return;
    }
    await repair(`public-tunnel-${result}`);
  }

  /** Run one coalesced check. Concurrent requests share the running check plus one follow-up. */
  function check(reason = "manual") {
    if (stopping) return Promise.resolve(state);
    if (running) {
      rerunReason ??= reason;
      return running;
    }
    running = (async () => {
      let next = reason;
      while (next && !stopping) {
        rerunReason = null;
        try {
          await runCheck(next);
        } catch (error) {
          log("devtunnel.check_failed", { error: error?.name ?? "Error" }, "error");
          schedule(timing.repairRetryMs, "check-retry");
        }
        next = rerunReason;
      }
      return state;
    })().finally(() => { running = null; });
    return running;
  }

  return {
    /** Start hosting. Resolves after the first bring-up attempt finishes (success or not). */
    start() {
      if (!stopping) return running ?? Promise.resolve(state);
      stopping = false;
      const saved = store.read();
      tunnelId = typeof saved?.tunnelId === "string" ? saved.tunnelId : null;
      url = saved?.relayPort === relayPort && typeof saved?.baseUrl === "string" ? saved.baseUrl : null;
      setState(TUNNEL_STATE.STARTING, null);
      return check("start");
    },
    async stop() {
      stopping = true;
      if (timer) clock.clearTimeout(timer);
      timer = null;
      await stopHost();
      await running?.catch(() => {});
      setState(TUNNEL_STATE.STOPPED, null);
    },
    check,
    setIdle(value) {
      const next = Boolean(value);
      if (next === idle) return;
      idle = next;
      rescheduleRoutineCheck();
    },
    /** A paired phone is away (not connected) while its lease is active: check every minute. */
    setPhoneAway(value) {
      const next = Boolean(value);
      if (next === phoneAway) return;
      phoneAway = next;
      rescheduleRoutineCheck();
    },
    acknowledgeNewEndpoint() {
      endpointReplaced = false;
      if (state === TUNNEL_STATE.NEEDS_NEW_QR) setState(TUNNEL_STATE.HOSTING, null);
    },
    state: () => state,
    detail: () => detail,
    url: () => url,
    tunnelId: () => tunnelId,
  };
}
