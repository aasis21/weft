// SPDX-License-Identifier: Apache-2.0
// The one network entry point Station uses. It picks the configured transport (Dev Tunnel or
// Supabase), gives Station a single Transport for its phone channel, keeps the link healthy
// (checks on wake, network change, transport error and a slow timer), and reports
// STATION_STATUS changes. Only status changes are reported and logged.
import { watch } from "node:fs";
import { createLocalTransport, createRelayTransport, STATION_STATUS } from "@aasis21/weft-shared";
import { loadSupabaseCredentials, loadTransportConfig, supabaseCredentialsPath } from "../transportConfig.mjs";
import { DEVTUNNEL_REGISTRY_FILE } from "../devtunnel.mjs";
import { appendStationLog } from "../stationLog.mjs";
import { timeAsync, timeBlocking } from "../slowOperations.mjs";
import { readRegistry, weftHome, writeRegistryAtomic, writeRegistryAtomicAsync } from "../weftHome.mjs";
import { createRelayHub, listenOnPreferredPort } from "./relayHub.mjs";
import { createDevTunnelHost, stationStatusForTunnelState, systemClock } from "./devTunnelHost.mjs";
import { createSupabaseLink } from "./supabaseLink.mjs";
import { createWakeDetector } from "./lifecycle.mjs";

/** Written by `weft signin`; Station rechecks the Dev Tunnels sign-in as soon as it appears. */
export const SIGNIN_SIGNAL_FILE = "devtunnel-signin.signal";

/**
 * The configured transport as a descriptor: `{ kind: "supabase", url, anonKey }`,
 * `{ kind: "devtunnel" }` (its URL comes from the running tunnel) or `{ kind: "local" }` (tests).
 * Throws an actionable error when nothing usable is configured.
 */
export function resolveConfiguredTransport({ baseDir } = {}) {
  const configured = loadTransportConfig({ baseDir });
  if (!configured) {
    throw new Error("Weft: no connection configured. Run `weft connection devtunnel` or `weft connection supabase`.");
  }
  if (configured.kind !== "supabase") return { kind: configured.kind };
  const credentials = loadSupabaseCredentials({ baseDir });
  if (!credentials) {
    throw new Error(`Weft: Supabase credentials were not found at ${supabaseCredentialsPath({ baseDir })}. Re-run the installer to restore them.`);
  }
  return { kind: "supabase", url: credentials.url, anonKey: credentials.anonKey };
}

/** Ask a running Station to recheck its Dev Tunnels sign-in now. */
export function requestSigninCheck({ baseDir } = {}) {
  return writeRegistryAtomic(SIGNIN_SIGNAL_FILE, { requestedAt: Date.now() }, { baseDir });
}

function watchForSigninSignal({ baseDir, onSignal }) {
  try {
    const watcher = watch(weftHome(baseDir), { persistent: false }, (_event, fileName) => {
      if (fileName === SIGNIN_SIGNAL_FILE) onSignal();
    });
    watcher.on("error", () => {});
    return () => watcher.close();
  } catch {
    // Without a watcher, the auth-required poll still notices a completed sign-in.
    return () => {};
  }
}

/**
 * createStationNetwork({ channelId, log, onStatus, baseDir, ...injectables }) → {
 *   kind, transport, start(), stop(), descriptor(), status(), summary(), onStatus(handler),
 *   onPhoneDisconnect(handler), check(reason), setIdle(idle), setPhoneAway(away), signalWake(), acknowledgeNewEndpoint()
 * }
 */
export function createStationNetwork({
  channelId,
  log: logOverride,
  onStatus: initialStatusHandler,
  baseDir,
  configuredTransport = resolveConfiguredTransport({ baseDir }),
  clock = systemClock,
  createHub = createRelayHub,
  createTunnelHost = createDevTunnelHost,
  tunnelHostOptions = {},
  createSupabase = createSupabaseLink,
  supabaseOptions = {},
  startWakeDetector = (handlers) => createWakeDetector(handlers).start(),
  watchSignin = (onSignal) => watchForSigninSignal({ baseDir, onSignal }),
} = {}) {
  if (!channelId) throw new Error("createStationNetwork: channelId is required");
  const log = logOverride ?? ((event, fields, level = "info") => appendStationLog(event, fields, { level, ...(baseDir ? { baseDir } : {}) }));
  const statusHandlers = new Set(initialStatusHandler ? [initialStatusHandler] : []);
  let current = { status: STATION_STATUS.STARTING, detail: null, since: clock.now() };
  let stopWatching = [];

  function report(status, detail = null) {
    if (status === current.status) {
      current = { ...current, detail };
      return;
    }
    current = { status, detail, since: clock.now() };
    log("network.status", { state: status, reason: detail ?? undefined }, status === STATION_STATUS.ONLINE ? "info" : "warn");
    // A status change that takes long to propagate through its listeners is logged as a slow operation.
    timeBlocking("network.status_handlers", () => {
      for (const handler of [...statusHandlers]) {
        try { handler({ ...current }); } catch { /* A faulty listener must not stop status delivery. */ }
      }
    });
  }

  const link = configuredTransport.kind === "devtunnel" ? devTunnelLink()
    : configuredTransport.kind === "supabase" ? supabaseLink()
      : localLink();

  function devTunnelLink() {
    const hub = createHub();
    const transport = createRelayTransport({ socket: hub.connectLocalPeer(channelId), channelId });
    // devtunnel.json is read once and then served from memory; writes happen in order, off the event loop.
    let saved;
    let pendingWrite = Promise.resolve();
    const store = {
      read: () => {
        if (saved === undefined) saved = timeBlocking("devtunnel.registry_read", () => readRegistry(DEVTUNNEL_REGISTRY_FILE, { baseDir }));
        return saved;
      },
      write: (record) => {
        saved = { ...record, updatedAt: clock.now() };
        const value = saved;
        pendingWrite = pendingWrite.then(() => timeAsync("devtunnel.registry_write",
          () => writeRegistryAtomicAsync(DEVTUNNEL_REGISTRY_FILE, value, { baseDir })));
        return true;
      },
    };
    let tunnel = null;
    return {
      transport,
      async start() {
        const { port, changed } = await listenOnPreferredPort(hub, store.read()?.relayPort);
        if (changed) log("relay.port_changed", {}, "warn");
        tunnel = createTunnelHost({
          relayPort: port, store, clock, log,
          onChange: ({ state, detail }) => report(stationStatusForTunnelState(state), detail),
          ...tunnelHostOptions,
        });
        void tunnel.start().catch((error) => log("devtunnel.start_failed", { error: error?.name ?? "Error" }, "error"));
        // The phone left or lost the tunnel: confirm the tunnel at once rather than at the next interval.
        hub.onRemotePeersGone(channelId, () => { void tunnel?.check("phone-disconnected"); });
      },
      async stop() {
        await tunnel?.stop();
        await hub.close();
        await pendingWrite;
      },
      check: async (reason) => { await tunnel?.check(reason); },
      setIdle: (idle) => tunnel?.setIdle(idle),
      setPhoneAway: (away) => tunnel?.setPhoneAway(away),
      acknowledgeNewEndpoint: () => tunnel?.acknowledgeNewEndpoint(),
      descriptor: () => {
        const url = tunnel?.url() ?? store.read()?.baseUrl;
        return typeof url === "string" ? { kind: "devtunnel", url } : null;
      },
      onPhoneDisconnect: (handler) => hub.onRemotePeersGone(channelId, handler),
      summary: () => ({ kind: "devtunnel", state: tunnel?.state() ?? "stopped", url: tunnel?.url() ?? null }),
      watchSignin: true,
    };
  }

  function supabaseLink() {
    const supabase = createSupabase({
      descriptor: configuredTransport, channelId, clock, log,
      onChange: ({ status, detail }) => report(status, detail),
      ...supabaseOptions,
    });
    return {
      transport: supabase.transport,
      start: () => supabase.start(),
      stop: () => supabase.stop(),
      check: async (reason) => { await supabase.check(reason); },
      setIdle: (idle) => supabase.setIdle(idle),
      acknowledgeNewEndpoint: () => {},
      descriptor: () => supabase.descriptor(),
      summary: () => ({ kind: "supabase", state: supabase.status().status, url: configuredTransport.url }),
      watchSignin: false,
    };
  }

  function localLink() {
    const transport = createLocalTransport({ channelId });
    return {
      transport,
      start: async () => report(STATION_STATUS.ONLINE),
      stop: async () => {},
      check: async () => {},
      setIdle: () => {},
      acknowledgeNewEndpoint: () => {},
      descriptor: () => ({ kind: "local" }),
      summary: () => ({ kind: "local", state: "online", url: null }),
      watchSignin: false,
    };
  }

  const check = async (reason = "manual") => {
    await link.check(reason);
    return { ...current };
  };

  return {
    kind: configuredTransport.kind,
    transport: link.transport,
    async start() {
      await link.start();
      stopWatching = [
        startWakeDetector({ onWake: () => void check("wake"), onNetworkChange: () => void check("network") }),
        ...(link.watchSignin ? [watchSignin(() => void check("signin"))] : []),
      ];
    },
    async stop() {
      for (const stop of stopWatching) stop?.();
      stopWatching = [];
      await link.stop();
      await link.transport.close().catch(() => {});
    },
    descriptor: () => link.descriptor(),
    status: () => ({ ...current }),
    summary: () => link.summary(),
    onStatus(handler) {
      statusHandlers.add(handler);
      return () => statusHandlers.delete(handler);
    },
    /** The phone's own connection closed (Dev Tunnel only; Supabase relies on phone silence). */
    onPhoneDisconnect: (handler) => link.onPhoneDisconnect?.(handler) ?? (() => {}),
    check,
    setIdle: (idle) => link.setIdle(idle),
    /** A paired phone is away within its lease (Dev Tunnel checks the tunnel every minute meanwhile). */
    setPhoneAway: (away) => link.setPhoneAway?.(away),
    signalWake: () => { void check("wake"); },
    acknowledgeNewEndpoint: () => link.acknowledgeNewEndpoint(),
  };
}
