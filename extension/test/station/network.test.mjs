// SPDX-License-Identifier: Apache-2.0
// Station network layer: Dev Tunnels CLI helpers, the tunnel manager state machine, the local
// relay hub, the Supabase link and the createStationNetwork factory. Everything runs against
// fakes or loopback sockets; no real tunnel, Supabase project or internet is used.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { createRelayTransport, STATION_STATUS } from "@aasis21/weft-shared";
import {
  readDevTunnelAuthentication, readDevTunnelLoginState, readTunnelExistence, reconcileTunnelPort,
  selectStrayTunnelHosts, selectTunnelBaseUrl,
} from "../../src/devtunnel.mjs";
import {
  classifyHostFailure, createDevTunnelHost, probePublicTunnel, stationStatusForTunnelState,
  TUNNEL_STATE, TUNNEL_TIMING, tunnelBackoffDelayMs,
} from "../../src/station/devTunnelHost.mjs";
import { createRelayHub, listenOnPreferredPort } from "../../src/station/relayHub.mjs";
import { createSupabaseLink, createSwappableTransport } from "../../src/station/supabaseLink.mjs";
import { createStationNetwork, resolveConfiguredTransport } from "../../src/station/network.mjs";
import { saveTransportConfig } from "../../src/transportConfig.mjs";
import { DEVTUNNEL_REGISTRY_FILE } from "../../src/devtunnel.mjs";
import { readRegistry, writeRegistryAtomic } from "../../src/weftHome.mjs";
import { setSlowOperationSink } from "../../src/slowOperations.mjs";

const flush = async (rounds = 30) => {
  for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setImmediate(resolve));
};

function createFakeClock(start = 1_000_000) {
  let now = start;
  let sequence = 0;
  const timers = new Map();
  return {
    now: () => now,
    random: () => 0.5,
    setTimeout(callback, ms) {
      sequence += 1;
      timers.set(sequence, { at: now + ms, callback });
      return sequence;
    },
    clearTimeout(id) { timers.delete(id); },
    /** Delays of the pending timers, shortest first. */
    pending: () => [...timers.values()].map(({ at }) => at - now).sort((a, b) => a - b),
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        await flush();
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].callback();
      }
      now = target;
      await flush();
    },
  };
}

/** A fake `devtunnel` service. Hosts stay "healthy" (the public probe succeeds) until marked stale. */
function createFakeTunnelService({ existing = ["tunnel-a"], login = "signed-in" } = {}) {
  const service = {
    login,
    existing: new Set(existing),
    hosts: [],
    created: [],
    hostFailure: null,
    calls: [],
    async checkLogin() { return service.login; },
    async prepareTunnel({ tunnelId, relayPort }) {
      service.calls.push(["prepare", tunnelId, relayPort]);
      if (tunnelId && service.existing.has(tunnelId)) return { tunnelId, created: false };
      const id = `tunnel-new-${service.created.length + 1}`;
      service.created.push(id);
      service.existing.add(id);
      return { tunnelId: id, created: true };
    },
    async stopStrayHosts() {},
    async startHost({ tunnelId, relayPort }) {
      let exit;
      const exited = new Promise((resolve) => { exit = resolve; });
      const host = {
        tunnelId, healthy: true, stopped: false,
        url: service.hostFailure ? new Promise(() => {}) : Promise.resolve(`wss://${tunnelId}-${relayPort}.usw2.devtunnels.ms`),
        exited,
        exit: (code = 1, stderr = "") => exit({ code, stderr }),
        async stop() { host.stopped = true; exit({ code: 0, stderr: "" }); },
      };
      if (service.hostFailure) queueMicrotask(() => host.exit(1, service.hostFailure));
      service.hosts.push(host);
      return host;
    },
  };
  return service;
}

function createTunnelHarness({ saved = { tunnelId: "tunnel-a", relayPort: 4000, baseUrl: "wss://tunnel-a-4000.usw2.devtunnels.ms" },
  service = createFakeTunnelService(), timing = {} } = {}) {
  const clock = createFakeClock();
  const network = { internet: true };
  let record = saved;
  const changes = [];
  const tunnel = createDevTunnelHost({
    relayPort: 4000, service, clock,
    store: { read: () => record, write: (next) => { record = next; } },
    checkInternet: async () => network.internet,
    checkPublicTunnel: async (url) => {
      const host = service.hosts.at(-1);
      return host && !host.stopped && host.healthy && url?.includes(host.tunnelId) ? "ok" : "unreachable";
    },
    timing: { propagationDelayMs: 0, ...timing },
    onChange: (change) => changes.push(change.state),
  });
  return { tunnel, service, clock, network, changes, record: () => record };
}

describe("Dev Tunnels CLI helpers", () => {
  test("authentication reporting uses identity metadata without returning tokens", async () => {
    const signedIn = await readDevTunnelAuthentication({
      bin: "fake", execute: async () => ({ stdout: JSON.stringify({ status: "Logged in", provider: "microsoft", username: "example-user", accessToken: "private-token" }) }),
    });
    assert.deepEqual([signedIn.state, signedIn.provider, signedIn.account], ["signed-in", "Microsoft", "example-user"]);
    assert.ok(!JSON.stringify(signedIn).includes("private-"));
    const unavailable = await readDevTunnelAuthentication({ bin: "fake", execute: async () => { throw new Error("private-error"); } });
    assert.equal(unavailable.state, "unavailable");
    assert.ok(!JSON.stringify(unavailable).includes("private-error"));
  });

  test("an expired login reads as signed out even when the CLI exits 0, and a CLI failure is not a sign-out", async () => {
    assert.equal(await readDevTunnelLoginState("fake", { run: async () => "Login token expired." }), "signed-out");
    assert.equal(await readDevTunnelLoginState("fake", { run: async () => "Logged in as someone using GitHub." }), "signed-in");
    assert.equal(await readDevTunnelLoginState("fake", { run: async () => { throw new Error("timed out"); } }), "unavailable");
    assert.equal(await readDevTunnelLoginState(null), "unavailable");
  });

  test("a saved tunnel counts as missing only when the service says so", async () => {
    assert.equal(await readTunnelExistence("fake", "saved", { run: async () => "" }), "exists");
    assert.equal(await readTunnelExistence("fake", "saved", { run: async () => { throw new Error("404 Tunnel not found"); } }), "missing");
    assert.equal(await readTunnelExistence("fake", "saved", { run: async () => { throw new Error("Unauthorized tunnel access"); } }), "missing");
    await assert.rejects(readTunnelExistence("fake", "saved", { run: async () => { throw new Error("Network unreachable"); } }), /could not be checked/);
  });

  test("port reconciliation leaves exactly the relay port and fails closed", async () => {
    const calls = [];
    let ports = [{ portNumber: 4000, protocol: "http" }, { portNumber: 5000, protocol: "http" }];
    await reconcileTunnelPort("fake", "t", 5000, { run: async (_bin, args) => {
      calls.push(args.join(" "));
      if (args[1] === "list") return JSON.stringify({ ports });
      if (args[1] === "delete") ports = ports.filter((port) => String(port.portNumber) !== args[4]);
      return "";
    } });
    assert.ok(calls.includes("port delete t -p 4000"));
    await assert.rejects(reconcileTunnelPort("fake", "t", 5000, { run: async (_bin, args) => {
      if (args[1] === "list") return JSON.stringify({ ports: [{ portNumber: 4000, protocol: "http" }] });
      throw new Error("delete denied");
    } }), /delete denied/);
  });

  test("host URL selection prefers the relay port and rejects ambiguous output", () => {
    const output = "Hosting port 41001 at https://a-41001.usw2.devtunnels.ms/\nHosting port 52002 at https://a-52002.usw2.devtunnels.ms/";
    assert.equal(selectTunnelBaseUrl(output, 52002), "wss://a-52002.usw2.devtunnels.ms");
    assert.equal(selectTunnelBaseUrl(output, 63003), null);
  });

  test("stray host cleanup selects only hosts of this Weft home's tunnel, never another tunnel's or an orphaned host", () => {
    const processes = [
      { pid: 10, ppid: 1, commandLine: "C:\\x\\devtunnel.exe host tunnel-a" },
      { pid: 11, ppid: 99, commandLine: "C:\\x\\devtunnel.exe host other-tunnel" },
      { pid: 12, ppid: 10, commandLine: "C:\\x\\devtunnel.exe host tunnel-a2" },
      { pid: 13, ppid: 99, commandLine: "node server.mjs host tunnel-a" },
      { pid: 14, ppid: 5, commandLine: "\"C:\\x\\devtunnel.exe\" host \"tunnel-a\"" },
    ];
    const selected = (options) => selectStrayTunnelHosts(processes, options).map((entry) => entry.pid);
    assert.deepEqual(selected({ tunnelId: "tunnel-a" }), [10, 14]);
    assert.deepEqual(selected({ tunnelId: "tunnel-a", keepPid: 10 }), [14]);
    assert.deepEqual(selected({ tunnelId: null }), [], "without a tunnel id nothing is stopped");
  });

  test("host failures are classified from stderr", () => {
    assert.equal(classifyHostFailure("Login token expired."), "auth");
    assert.equal(classifyHostFailure("Unauthorized tunnel access. expected [host]"), "tunnel-unusable");
    assert.equal(classifyHostFailure("Tunnel not found"), "tunnel-unusable");
    assert.equal(classifyHostFailure("something else"), "exited");
  });
});

describe("Dev Tunnel manager", () => {
  test("maps every tunnel state to a Station status", () => {
    assert.equal(stationStatusForTunnelState(TUNNEL_STATE.HOSTING), STATION_STATUS.ONLINE);
    assert.equal(stationStatusForTunnelState(TUNNEL_STATE.REPAIRING), STATION_STATUS.TUNNEL_REPAIRING);
    assert.equal(stationStatusForTunnelState(TUNNEL_STATE.BACKOFF), STATION_STATUS.TUNNEL_REPAIRING);
    assert.equal(stationStatusForTunnelState(TUNNEL_STATE.WAITING_NETWORK), STATION_STATUS.WAITING_NETWORK);
    assert.equal(stationStatusForTunnelState(TUNNEL_STATE.AUTH_REQUIRED), STATION_STATUS.AUTH_REQUIRED);
    assert.equal(stationStatusForTunnelState(TUNNEL_STATE.NEEDS_NEW_QR), STATION_STATUS.NEEDS_NEW_QR);
    assert.equal(stationStatusForTunnelState(TUNNEL_STATE.STARTING), STATION_STATUS.STARTING);
  });

  test("starts by hosting the saved tunnel on the same URL", async () => {
    const { tunnel, service, changes, record } = createTunnelHarness();
    await tunnel.start();
    assert.equal(tunnel.state(), TUNNEL_STATE.HOSTING);
    assert.deepEqual(service.calls, [["prepare", "tunnel-a", 4000]]);
    assert.deepEqual(service.created, []);
    assert.equal(record().baseUrl, "wss://tunnel-a-4000.usw2.devtunnels.ms");
    assert.deepEqual(changes, [TUNNEL_STATE.STARTING, TUNNEL_STATE.HOSTING]);
    await tunnel.stop();
  });

  test("54-hour outage regression: restarts the host on the same tunnel after two failed probes while the internet is up", async () => {
    const { tunnel, service, clock, changes, record } = createTunnelHarness();
    await tunnel.start();
    const urlBefore = tunnel.url();
    service.hosts[0].healthy = false; // The host process keeps running but the public tunnel stopped forwarding.
    await clock.advance(TUNNEL_TIMING.healthyCheckMs);
    assert.equal(service.hosts.length, 1, "one failed probe is not enough to restart");
    assert.equal(tunnel.state(), TUNNEL_STATE.HOSTING);
    await clock.advance(TUNNEL_TIMING.confirmFailureMs);
    assert.equal(service.hosts.length, 2, "the second failed probe restarts the host");
    assert.equal(service.hosts[0].stopped, true);
    assert.equal(service.hosts[1].tunnelId, "tunnel-a");
    assert.equal(tunnel.state(), TUNNEL_STATE.HOSTING);
    assert.equal(tunnel.url(), urlBefore);
    assert.equal(record().baseUrl, urlBefore);
    assert.ok(!changes.includes(TUNNEL_STATE.WAITING_NETWORK), "an unreachable tunnel with working internet is never 'offline'");
    assert.deepEqual(changes.slice(-2), [TUNNEL_STATE.REPAIRING, TUNNEL_STATE.HOSTING]);
    await tunnel.stop();
  });

  test("a single failed probe followed by a good one does not restart the host", async () => {
    const { tunnel, service, clock } = createTunnelHarness();
    await tunnel.start();
    service.hosts[0].healthy = false;
    await clock.advance(TUNNEL_TIMING.healthyCheckMs);
    service.hosts[0].healthy = true;
    await clock.advance(TUNNEL_TIMING.confirmFailureMs);
    assert.equal(service.hosts.length, 1);
    assert.equal(tunnel.state(), TUNNEL_STATE.HOSTING);
    await tunnel.stop();
  });

  test("waits for the network instead of repairing while the internet is down, then recovers on its own", async () => {
    const { tunnel, service, clock, network } = createTunnelHarness();
    await tunnel.start();
    network.internet = false;
    service.hosts[0].healthy = false;
    await tunnel.check("wake");
    assert.equal(tunnel.state(), TUNNEL_STATE.WAITING_NETWORK);
    assert.deepEqual(clock.pending(), [TUNNEL_TIMING.waitingNetworkPollMs]);
    await clock.advance(TUNNEL_TIMING.waitingNetworkPollMs * 3);
    assert.equal(service.hosts.length, 1, "no host restarts while offline");
    network.internet = true;
    service.hosts[0].healthy = true;
    await clock.advance(TUNNEL_TIMING.waitingNetworkPollMs);
    assert.equal(tunnel.state(), TUNNEL_STATE.HOSTING);
    await tunnel.stop();
  });

  test("restarts the host immediately when it exits", async () => {
    const { tunnel, service } = createTunnelHarness();
    await tunnel.start();
    service.hosts[0].exit(3, "connection lost");
    await flush();
    assert.equal(service.hosts.length, 2);
    assert.equal(tunnel.state(), TUNNEL_STATE.HOSTING);
    await tunnel.stop();
  });

  test("three failed repairs back off with jitter, 30 seconds growing to 5 minutes", async () => {
    const service = createFakeTunnelService();
    service.hostFailure = "unexpected failure";
    const { tunnel, clock } = createTunnelHarness({ service });
    await tunnel.start();
    await clock.advance(TUNNEL_TIMING.repairRetryMs * 2);
    assert.equal(service.hosts.length, 3);
    assert.equal(tunnel.state(), TUNNEL_STATE.BACKOFF);
    assert.deepEqual(clock.pending(), [30_000]);
    await tunnel.check("transport-error");
    assert.equal(service.hosts.length, 3, "routine triggers do not cut a backoff short");
    await clock.advance(30_000);
    assert.deepEqual(clock.pending(), [60_000]);
    service.hostFailure = null;
    await tunnel.check("wake");
    assert.equal(tunnel.state(), TUNNEL_STATE.HOSTING, "a wake retries immediately");
    await tunnel.stop();
    assert.equal(tunnelBackoffDelayMs(3, { random: () => 0 }), 30_000);
    assert.equal(tunnelBackoffDelayMs(4, { random: () => 1 }), 72_000);
    assert.equal(tunnelBackoffDelayMs(20, { random: () => 1 }), 300_000);
  });

  test("an expired sign-in waits in auth-required until a sign-in signal", async () => {
    const service = createFakeTunnelService({ login: "signed-out" });
    const { tunnel, clock } = createTunnelHarness({ service });
    await tunnel.start();
    assert.equal(tunnel.state(), TUNNEL_STATE.AUTH_REQUIRED);
    assert.equal(service.hosts.length, 0);
    assert.deepEqual(clock.pending(), [TUNNEL_TIMING.authPollMs]);
    await tunnel.check("signin");
    assert.equal(tunnel.state(), TUNNEL_STATE.AUTH_REQUIRED);
    service.login = "signed-in";
    await tunnel.check("signin");
    assert.equal(tunnel.state(), TUNNEL_STATE.HOSTING);
    await tunnel.stop();
  });

  test("a host that reports an expired login moves to auth-required", async () => {
    const service = createFakeTunnelService();
    service.hostFailure = "Login token expired.";
    const { tunnel } = createTunnelHarness({ service });
    await tunnel.start();
    assert.equal(tunnel.state(), TUNNEL_STATE.AUTH_REQUIRED);
    await tunnel.stop();
  });

  test("a deleted tunnel is recreated and reported as needs-new-qr until a phone pairs", async () => {
    const service = createFakeTunnelService({ existing: [] });
    const { tunnel, record } = createTunnelHarness({ service });
    await tunnel.start();
    assert.deepEqual(service.created, ["tunnel-new-1"]);
    assert.equal(tunnel.state(), TUNNEL_STATE.NEEDS_NEW_QR);
    assert.equal(record().tunnelId, "tunnel-new-1");
    tunnel.acknowledgeNewEndpoint();
    assert.equal(tunnel.state(), TUNNEL_STATE.HOSTING);
    await tunnel.stop();
  });

  test("a first start without a saved tunnel creates one and is simply online", async () => {
    const service = createFakeTunnelService({ existing: [] });
    const { tunnel } = createTunnelHarness({ service, saved: null });
    await tunnel.start();
    assert.equal(tunnel.state(), TUNNEL_STATE.HOSTING);
    await tunnel.stop();
  });

  test("a tunnel this sign-in may not host is replaced on the next repair", async () => {
    const service = createFakeTunnelService();
    service.hostFailure = "Unauthorized tunnel access";
    const { tunnel, clock } = createTunnelHarness({ service });
    await tunnel.start();
    service.hostFailure = null;
    await clock.advance(TUNNEL_TIMING.repairRetryMs);
    assert.deepEqual(service.created, ["tunnel-new-1"]);
    assert.equal(tunnel.state(), TUNNEL_STATE.NEEDS_NEW_QR);
    await tunnel.stop();
  });

  test("checks every 5 minutes while healthy and every 15 minutes when the lease is idle", async () => {
    const { tunnel, clock } = createTunnelHarness();
    await tunnel.start();
    assert.deepEqual(clock.pending(), [TUNNEL_TIMING.healthyCheckMs]);
    tunnel.setIdle(true);
    assert.deepEqual(clock.pending(), [TUNNEL_TIMING.idleCheckMs]);
    await tunnel.stop();
    assert.deepEqual(clock.pending(), []);
  });

  test("checks every minute while a paired phone is away, so a dead tunnel is repaired about 10 s after the next check", async () => {
    const { tunnel, service, clock } = createTunnelHarness();
    await tunnel.start();
    tunnel.setPhoneAway(true);
    assert.deepEqual(clock.pending(), [TUNNEL_TIMING.phoneAwayCheckMs]);
    service.hosts[0].healthy = false;
    await clock.advance(TUNNEL_TIMING.phoneAwayCheckMs);
    assert.deepEqual(clock.pending(), [TUNNEL_TIMING.confirmFailureMs], "the confirmation probe follows 10 s later");
    tunnel.setPhoneAway(false);
    assert.deepEqual(clock.pending(), [TUNNEL_TIMING.confirmFailureMs], "a cadence change keeps the pending confirmation");
    tunnel.setPhoneAway(true);
    await clock.advance(TUNNEL_TIMING.confirmFailureMs);
    assert.equal(service.hosts.length, 2, "restarted on the second failed probe");
    assert.equal(tunnel.state(), TUNNEL_STATE.HOSTING);
    assert.deepEqual(clock.pending(), [TUNNEL_TIMING.phoneAwayCheckMs]);
    tunnel.setPhoneAway(false);
    assert.deepEqual(clock.pending(), [TUNNEL_TIMING.healthyCheckMs], "a connected phone's traffic proves the tunnel");
    tunnel.setPhoneAway(true);
    tunnel.setIdle(true);
    assert.deepEqual(clock.pending(), [TUNNEL_TIMING.idleCheckMs], "an expired lease keeps the slow cadence");
    await tunnel.stop();
  });

  test("concurrent check requests share one run plus one follow-up", async () => {
    const { tunnel, service } = createTunnelHarness();
    await tunnel.start();
    let probes = 0;
    const original = service.hosts[0];
    Object.defineProperty(original, "healthy", { get: () => { probes += 1; return true; } });
    await Promise.all([tunnel.check("wake"), tunnel.check("network"), tunnel.check("transport-error")]);
    assert.equal(probes, 2);
    await tunnel.stop();
  });
});

async function startLoopbackServer(onUpgrade) {
  const server = createServer((_request, response) => response.writeHead(404).end());
  if (onUpgrade) server.on("upgrade", onUpgrade);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

describe("public tunnel probe", () => {
  test("reports ok, rejected (404/502) and unreachable", async () => {
    const accepting = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise((resolve) => accepting.once("listening", resolve));
    assert.equal(await probePublicTunnel(`ws://127.0.0.1:${accepting.address().port}`), "ok");
    await new Promise((resolve) => accepting.close(resolve));
    for (const status of ["404 Not Found", "502 Bad Gateway"]) {
      const rejecting = await startLoopbackServer((_request, socket) => {
        socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
      });
      assert.equal(await probePublicTunnel(`ws://127.0.0.1:${rejecting.port}`), "rejected");
      await rejecting.close();
    }
    const closed = await startLoopbackServer();
    await closed.close();
    assert.equal(await probePublicTunnel(`ws://127.0.0.1:${closed.port}`, { timeoutMs: 2_000 }), "unreachable");
  });
});

function openPhoneSocket(port, channelId) {
  return new WebSocket(`ws://127.0.0.1:${port}/?channelId=${channelId}`);
}

describe("relay hub", () => {
  test("forwards frames between a phone WebSocket and Station's in-process transport in the same room", async () => {
    const hub = createRelayHub({ pingIntervalMs: 0 });
    const station = createRelayTransport({ socket: hub.connectLocalPeer("room-1"), channelId: "room-1" });
    const port = await hub.listen(0);
    const phone = createRelayTransport({ socket: openPhoneSocket(port, "room-1"), channelId: "room-1" });
    const stranger = createRelayTransport({ socket: openPhoneSocket(port, "room-2"), channelId: "room-2" });
    await Promise.all([phone.connect(), stranger.connect(), station.connect()]);
    const atStation = new Promise((resolve) => station.subscribe("msg", resolve));
    const atPhone = new Promise((resolve) => phone.subscribe("msg", resolve));
    let strangerReceived = 0;
    stranger.subscribe("msg", () => { strangerReceived += 1; });
    await phone.publish("msg", { ts: 1, iv: "a", ciphertext: "from-phone" });
    assert.deepEqual(await atStation, { ts: 1, iv: "a", ciphertext: "from-phone" });
    await station.publish("msg", { ts: 2, iv: "b", ciphertext: "from-station" });
    assert.deepEqual(await atPhone, { ts: 2, iv: "b", ciphertext: "from-station" });
    await flush();
    assert.equal(strangerReceived, 0);
    assert.equal(hub.roomSize("room-1"), 2);
    await Promise.all([phone.close(), stranger.close()]);
    await hub.close();
  });

  test("tells Station when the last phone socket in its room closes, not when another room's does", async () => {
    const hub = createRelayHub({ pingIntervalMs: 0 });
    const station = createRelayTransport({ socket: hub.connectLocalPeer("room-1"), channelId: "room-1" });
    const port = await hub.listen(0);
    let gone = 0;
    hub.onRemotePeersGone("room-1", () => { gone += 1; });
    const open = async (room) => {
      const socket = openPhoneSocket(port, room);
      await new Promise((resolve) => socket.once("open", resolve));
      return socket;
    };
    const close = (socket) => new Promise((resolve) => { socket.once("close", resolve); socket.close(); });
    const [old, current, stranger] = await Promise.all([open("room-1"), open("room-1"), open("room-2")]);
    try {
      await close(old);
      await close(stranger);
      await flush();
      assert.equal(gone, 0, "another phone socket is still in the room");
      await close(current);
      for (let waited = 0; gone === 0 && waited < 2_000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(gone, 1);
    } finally {
      await station.close();
      await hub.close();
    }
  });

  test("never judges the phone on a ping round that Station's own event-loop lag delayed", async () => {
    const { EventEmitter } = await import("node:events");
    const server = new EventEmitter();
    server.clients = new Set();
    server.address = () => ({ port: 1234 });
    server.close = (done) => done?.();
    const phone = Object.assign(new EventEmitter(), { readyState: 1, pings: 0, terminated: false });
    phone.ping = () => { phone.pings += 1; };
    phone.terminate = () => { phone.terminated = true; };
    phone.close = () => {};
    let clock = 0;
    const interval = 20;
    const hub = createRelayHub({
      pingIntervalMs: interval, now: () => clock,
      createServer: () => { setImmediate(() => server.emit("listening")); return server; },
    });
    await hub.listen(0);
    server.emit("connection", phone, { url: "/?channelId=room-1" });
    server.clients.add(phone);
    const tick = async (advance) => {
      clock += advance;
      const pings = phone.pings;
      for (let waited = 0; phone.pings === pings && !phone.terminated && waited < 1_000; waited += 5) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    try {
      await tick(interval); // First round: pinged, no pong yet (it is unread behind the lag).
      assert.equal(phone.pings, 1);
      await tick(interval * 5); // Station lagged: the round is late, so the phone gets a fresh ping.
      assert.equal(phone.terminated, false);
      assert.equal(phone.pings, 2);
      phone.emit("pong");
      await tick(interval); // It answered: kept.
      assert.equal(phone.terminated, false);
      await tick(interval); // A punctual round with no answer since: a dead peer is still closed.
      assert.equal(phone.terminated, true);
    } finally {
      await hub.close();
    }
  });

  test("closes a connection that names no channel", async () => {
    const hub = createRelayHub({ pingIntervalMs: 0 });
    const port = await hub.listen(0);
    const code = await new Promise((resolve) => new WebSocket(`ws://127.0.0.1:${port}/`).once("close", resolve));
    assert.equal(code, 1008);
    await hub.close();
  });

  test("keeps the persisted port when it frees up, and falls back to a new port when it stays taken", async () => {
    let attempts = 0;
    const busyThenFree = { listen: async (port) => {
      attempts += 1;
      if (attempts < 3) throw Object.assign(new Error("busy"), { code: "EADDRINUSE" });
      return port;
    } };
    assert.deepEqual(await listenOnPreferredPort(busyThenFree, 4000, { sleep: async () => {} }), { port: 4000, changed: false });
    const alwaysBusy = { listen: async (port) => {
      if (port !== 0) throw Object.assign(new Error("busy"), { code: "EADDRINUSE" });
      return 5555;
    } };
    assert.deepEqual(await listenOnPreferredPort(alwaysBusy, 4000, { sleep: async () => {} }), { port: 5555, changed: true });
  });
});

function createFakeSupabaseTransport() {
  const transport = {
    statusHandlers: new Set(),
    handlers: new Map(),
    closed: false,
    connect: async () => {},
    publish: async () => {},
    subscribe(event, handler) {
      transport.handlers.set(event, handler);
      return () => transport.handlers.delete(event);
    },
    onStatus(handler) {
      transport.statusHandlers.add(handler);
      return () => transport.statusHandlers.delete(handler);
    },
    emit(status) { for (const handler of transport.statusHandlers) handler(status); },
    async close() { transport.closed = true; },
  };
  return transport;
}

describe("Supabase link", () => {
  test("is online while the channel is joined and rebuilds the client after repeated failures, keeping subscriptions", async () => {
    const clock = createFakeClock();
    const inners = [];
    const changes = [];
    let reachable = true;
    const link = createSupabaseLink({
      descriptor: { kind: "supabase", url: "https://project.supabase.co", anonKey: "anon" }, channelId: "room",
      createClient: () => ({ realtime: { disconnect: async () => {} } }),
      createTransport: () => { const inner = createFakeSupabaseTransport(); inners.push(inner); return inner; },
      probeProject: async () => reachable, clock, onChange: ({ status, detail }) => changes.push([status, detail]),
    });
    const received = [];
    link.transport.subscribe("msg", (envelope) => received.push(envelope));
    await link.start();
    inners[0].emit("connected");
    assert.equal(link.status().status, STATION_STATUS.ONLINE);
    inners[0].emit("disconnected");
    await flush();
    assert.deepEqual(link.status(), { status: STATION_STATUS.RELAY_UNAVAILABLE, detail: "channel-disconnected" });
    await clock.advance(60_000);
    assert.equal(inners.length, 2, "the client is rebuilt after three failed checks");
    assert.equal(inners[0].closed, true);
    inners[1].handlers.get("msg")({ ts: 1 });
    assert.deepEqual(received, [{ ts: 1 }]);
    inners[1].emit("connected");
    assert.equal(link.status().status, STATION_STATUS.ONLINE);
    reachable = false;
    inners[1].emit("disconnected");
    await flush();
    assert.deepEqual(link.status(), { status: STATION_STATUS.RELAY_UNAVAILABLE, detail: "project-unreachable" });
    await link.stop();
  });

  test("the swappable transport refuses to publish when nothing is attached", async () => {
    const swappable = createSwappableTransport();
    await assert.rejects(swappable.transport.publish("x", {}), /not attached/);
  });
});

describe("createStationNetwork", () => {
  const withHome = async (run) => {
    const baseDir = mkdtempSync(join(tmpdir(), "weft-network-"));
    try { await run(baseDir); } finally { rmSync(baseDir, { recursive: true, force: true }); }
  };

  function createFakeTunnelHost(options) {
    const fake = {
      options, checks: [], idle: null, acknowledged: 0,
      start: async () => { options.onChange({ state: TUNNEL_STATE.STARTING }); },
      stop: async () => {},
      check: async (reason) => { fake.checks.push(reason); },
      setIdle: (idle) => { fake.idle = idle; },
      setPhoneAway: (away) => { fake.away = away; },
      acknowledgeNewEndpoint: () => { fake.acknowledged += 1; },
      url: () => "wss://tunnel-4000.usw2.devtunnels.ms",
      state: () => "hosting",
    };
    return fake;
  }

  test("devtunnel: hosts the relay hub on the persisted port, reports status only on change and routes signals", async () => withHome(async (baseDir) => {
    const probe = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise((resolve) => probe.once("listening", resolve));
    const persistedPort = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    writeRegistryAtomic(DEVTUNNEL_REGISTRY_FILE, { tunnelId: "t", relayPort: persistedPort, baseUrl: "wss://old" }, { baseDir });
    let tunnelHost;
    const statuses = [];
    const network = createStationNetwork({
      channelId: "room", baseDir, log: () => {}, configuredTransport: { kind: "devtunnel" },
      createTunnelHost: (options) => (tunnelHost = createFakeTunnelHost(options)),
      startWakeDetector: () => () => {}, watchSignin: () => () => {},
    });
    network.onStatus((status) => statuses.push(status.status));
    await network.start();
    assert.equal(tunnelHost.options.relayPort, persistedPort);
    tunnelHost.options.onChange({ state: TUNNEL_STATE.HOSTING });
    tunnelHost.options.onChange({ state: TUNNEL_STATE.HOSTING });
    tunnelHost.options.onChange({ state: TUNNEL_STATE.REPAIRING, detail: "public-tunnel-unreachable" });
    tunnelHost.options.onChange({ state: TUNNEL_STATE.BACKOFF, detail: "exited" });
    assert.deepEqual(statuses, [STATION_STATUS.ONLINE, STATION_STATUS.TUNNEL_REPAIRING]);
    assert.equal(network.status().detail, "exited");
    assert.deepEqual(network.descriptor(), { kind: "devtunnel", url: "wss://tunnel-4000.usw2.devtunnels.ms" });
    network.signalWake();
    await network.check("transport-error");
    network.setIdle(true);
    network.acknowledgeNewEndpoint();
    assert.deepEqual(tunnelHost.checks, ["wake", "transport-error"]);
    assert.equal(tunnelHost.idle, true);
    assert.equal(tunnelHost.acknowledged, 1);
    const phone = createRelayTransport({ socket: openPhoneSocket(persistedPort, "room"), channelId: "room" });
    await phone.connect();
    const received = new Promise((resolve) => network.transport.subscribe("msg", resolve));
    await phone.publish("msg", { ts: 7 });
    assert.deepEqual(await received, { ts: 7 });
    network.setPhoneAway(true);
    assert.equal(tunnelHost.away, true);
    await phone.close();
    for (let waited = 0; !tunnelHost.checks.includes("phone-disconnected") && waited < 2_000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(tunnelHost.checks, ["wake", "transport-error", "phone-disconnected"], "the phone's connection closing checks the tunnel at once");
    await network.stop();
    assert.equal(readRegistry(DEVTUNNEL_REGISTRY_FILE, { baseDir }).relayPort, persistedPort);
  }));

  test("a status change whose listeners take long is reported; the tunnel registry is written off the event loop", async () => withHome(async (baseDir) => {
    const slow = [];
    const restoreSink = setSlowOperationSink((fields) => slow.push(fields));
    let tunnelHost;
    const network = createStationNetwork({
      channelId: "room", baseDir, log: () => {}, configuredTransport: { kind: "devtunnel" },
      createTunnelHost: (options) => (tunnelHost = createFakeTunnelHost(options)),
      startWakeDetector: () => () => {}, watchSignin: () => () => {},
    });
    try {
      network.onStatus(() => { const until = Date.now() + 600; while (Date.now() < until) { /* a slow listener */ } });
      await network.start();
      tunnelHost.options.onChange({ state: TUNNEL_STATE.WAITING_NETWORK, detail: "internet-unreachable" });
      assert.deepEqual(slow.map(({ name, sync }) => ({ name, sync })), [{ name: "network.status_handlers", sync: true }]);
      assert.ok(slow[0].ms >= 600);
      assert.ok(tunnelHost.options.store.write({ tunnelId: "t2", relayPort: 1, baseUrl: "wss://new" }));
      assert.equal(tunnelHost.options.store.read().tunnelId, "t2", "the latest record is served from memory at once");
    } finally {
      restoreSink();
      await network.stop();
    }
    assert.equal(readRegistry(DEVTUNNEL_REGISTRY_FILE, { baseDir }).tunnelId, "t2", "stopping waits for the pending write");
  }));

  test("supabase: uses the Supabase link and its stable transport", async () => {
    let created;
    const network = createStationNetwork({
      channelId: "room", log: () => {},
      configuredTransport: { kind: "supabase", url: "https://p.supabase.co", anonKey: "anon" },
      createSupabase: (options) => (created = {
        options, transport: { close: async () => {} }, start: async () => options.onChange({ status: STATION_STATUS.ONLINE, detail: null }),
        stop: async () => {}, check: async () => {}, setIdle: () => {}, status: () => ({ status: STATION_STATUS.ONLINE }),
        descriptor: () => ({ kind: "supabase", url: "https://p.supabase.co", anonKey: "anon" }),
      }),
      startWakeDetector: () => () => {},
    });
    assert.equal(network.kind, "supabase");
    assert.equal(network.transport, created.transport);
    await network.start();
    assert.equal(network.status().status, STATION_STATUS.ONLINE);
    assert.equal(network.descriptor().kind, "supabase");
    await network.stop();
  });

  test("requires a channel and a configured transport", async () => withHome(async (baseDir) => {
    assert.throws(() => createStationNetwork({ configuredTransport: { kind: "local" } }), /channelId is required/);
    assert.throws(() => resolveConfiguredTransport({ baseDir }), /no connection configured/);
    saveTransportConfig({ kind: "devtunnel" }, { baseDir });
    assert.deepEqual(resolveConfiguredTransport({ baseDir }), { kind: "devtunnel" });
    saveTransportConfig({ kind: "supabase" }, { baseDir });
    assert.throws(() => resolveConfiguredTransport({ baseDir }), /Supabase credentials were not found/);
  }));
});
