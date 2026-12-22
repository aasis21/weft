// SPDX-License-Identifier: Apache-2.0
// Station integration: real pipe server and clients, real pairing handshake and SecureChannel on
// an in-process transport, three sessions and one phone. No Copilot, no network.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { connect as netConnect } from "node:net";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  EVENT_TYPE,
  LAUNCH_STATE,
  STATION_FRAME,
  STATION_STATUS,
  STATION_TOPIC,
  SUBTYPE,
  SecureChannel,
  _resetLocalBus,
  assistantMessage,
  createLocalTransport,
  generateKeyPair,
  prompt,
  sayHello,
  sessionFrame,
  stationHello,
  stationPing,
  stationResume,
  stationStart,
  stationWatch,
} from "@aasis21/weft-shared";
import { createStation } from "../../src/station/station.mjs";
import { runStation } from "../../src/station/main.mjs";
import { readStationStatusFile } from "../../src/station/statusFile.mjs";
import { connectSessionToStation } from "../../src/session/stationClient.mjs";
import { savePhoneAccess } from "../../src/station/policy.mjs";
import { requestStationControl } from "../../src/station/pipe.mjs";

const cleanups = [];
beforeEach(() => _resetLocalBus());
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  _resetLocalBus();
});

const waitFor = async (predicate, message = "condition", timeoutMs = 2000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out waiting for ${message}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function testPipeAddress(home) {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\weft-test-${randomBytes(8).toString("hex")}`
    : join(home, "s.sock");
}

function fakeNetwork(channelId) {
  const transport = createLocalTransport({ channelId });
  const sent = [];
  const publish = transport.publish.bind(transport);
  const failures = { station: 0 };
  transport.publish = async (event, envelope) => {
    if (event === "station" && failures.station > 0) {
      failures.station -= 1;
      throw new Error("synthetic publish failure");
    }
    if (event !== EVENT_TYPE.PAIR) sent.push(event);
    return publish(event, envelope);
  };
  const transportStatus = new Set();
  const onStatus = transport.onStatus.bind(transport);
  transport.onStatus = (handler) => {
    transportStatus.add(handler);
    const stop = onStatus(handler);
    return () => { transportStatus.delete(handler); stop(); };
  };
  let current = { status: STATION_STATUS.ONLINE, detail: null, since: Date.now() };
  let address = { kind: "local", channelId };
  const handlers = new Set();
  const idle = [];
  return {
    kind: "local",
    transport,
    sent,
    idle,
    failures,
    emitTransportStatus: (state) => { for (const handler of transportStatus) handler(state); },
    phoneDisconnectHandlers: new Set(),
    onPhoneDisconnect(handler) {
      this.phoneDisconnectHandlers.add(handler);
      return () => this.phoneDisconnectHandlers.delete(handler);
    },
    emitPhoneDisconnect() {
      for (const handler of this.phoneDisconnectHandlers) handler();
    },
    start: async () => transport.connect(),
    stop: async () => transport.close(),
    descriptor: () => address,
    setAddress(value) {
      address = value;
    },
    status: () => current,
    onStatus(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    checks: [],
    async check(reason) {
      this.checks.push(reason);
      return current;
    },
    setIdle: (value) => idle.push(value),
    away: [],
    setPhoneAway(value) {
      this.away.push(value);
    },
    signalWake() {},
    acknowledged: 0,
    acknowledgeNewEndpoint() {
      this.acknowledged += 1;
      this.setStatus(STATION_STATUS.ONLINE);
    },
    setStatus(status) {
      current = { status, detail: null, since: Date.now() };
      for (const handler of handlers) handler(current);
    },
  };
}

function fakeRelay() {
  const relay = {
    channel: null,
    binds: 0,
    detaches: 0,
    received: [],
    rebind(channel) {
      relay.binds += 1;
      relay.channel = channel;
      channel.onEvent(EVENT_TYPE.PROMPT, (message) => relay.received.push(message));
      channel.onEvent(EVENT_TYPE.CONTROL, (message) => relay.received.push(message));
      return Promise.resolve();
    },
    detach() {
      relay.detaches += 1;
      relay.channel = null;
    },
  };
  return relay;
}

const quietTerminal = () => ({
  supported: false,
  initialize: async () => {},
  handle: async () => {},
  disconnectPhone() {},
  stop: async () => {},
});

async function harness({ timing = {}, sessionsApi, launchSession, diagnoseLaunch, closeLaunchConsole, sessions = true, previousSessionIds = null, trust = {}, startStatus = null } = {}) {
  const home = mkdtempSync(join(tmpdir(), "weft-station-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const folder = join(home, "work");
  const outside = join(home, "elsewhere");
  mkdirSync(join(folder, "sub"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  savePhoneAccess({ folders: [{ path: folder, start: true, files: true }] }, { baseDir: home });
  const channelId = `chan-${randomBytes(6).toString("hex")}`;
  const keyPair = await generateKeyPair();
  const network = fakeNetwork(channelId);
  if (startStatus) {
    // A transport still coming up, e.g. a new Dev Tunnel before its first host: no address yet.
    network.setStatus(startStatus);
    network.setAddress(null);
  }
  const address = testPipeAddress(home);
  const secret = randomBytes(32).toString("hex");
  const station = createStation({
    network,
    baseDir: home,
    log: () => {},
    identity: { channelId, keyPair, peerPublicKeyB64: null, ...trust },
    deviceId: "device-1",
    deviceName: "Laptop",
    pipeAddress: address,
    pipeSecret: secret,
    sessionsApi: sessionsApi ?? { readSession: async () => null, listSessions: async () => [] },
    ...(launchSession ? { launchSession } : {}),
    ...(diagnoseLaunch ? { diagnoseLaunch } : {}),
    ...(closeLaunchConsole ? { closeLaunchConsole } : {}),
    telemetryApi: { collectDeviceSnapshot: async () => ({ capturedAt: Date.now(), system: {}, apps: [] }) },
    clipboardApi: { supported: false },
    keepAwakeApi: { supported: false },
    terminalHostFactory: quietTerminal,
    previousSessionIds,
    timing: { sessionsDebounceMs: 20, policyDebounceMs: 20, startupHoldMs: 0, ...timing },
  });
  await network.start();
  cleanups.push(() => station.stop());
  await station.start();

  const pipeOptions = { address, readSecret: () => secret, initialDelayMs: 20, maxDelayMs: 100 };
  const live = {};
  async function addSession(sessionId, cwd, { launchToken = null } = {}) {
    const relay = fakeRelay();
    const states = [];
    const prompts = [];
    const client = connectSessionToStation({
      identity: { sessionId, cwd, version: "test", title: sessionId, launchToken },
      relay,
      pipeOptions,
      onStateChange: (state) => states.push(state),
      onPrompt: (text) => prompts.push(text),
    });
    live[sessionId] = { client, relay, states, prompts };
    client.start();
    cleanups.push(() => client.close("test_end"));
    await waitFor(() => client.state().stationConnected, `${sessionId} connected`);
    return live[sessionId];
  }
  if (sessions) {
    await addSession("s1", folder);
    await addSession("s2", join(folder, "sub"));
    await addSession("s3", outside);
  }
  return { home, folder, outside, network, station, address, secret, channelId, keyPair, addSession, sessions: live, pipeOptions };
}

async function connectPhone(h, { pairingToken = h.station.pairingPayload.token, keys = null } = {}) {
  const transport = createLocalTransport({ channelId: h.channelId });
  const phoneKeys = keys ?? await generateKeyPair();
  const { key } = await sayHello({
    transport,
    keyPair: phoneKeys,
    peerPublicKeyB64: h.keyPair.publicKeyB64,
    channelId: h.channelId,
    deviceId: "phone-1",
    senderName: "Phone",
    waitForAck: true,
    timeoutMs: 1500,
    retryMs: 20,
    pairingToken,
  });
  const channel = new SecureChannel({ transport, key, identity: { channelId: h.channelId, senderId: "phone", senderName: "Phone" } });
  const received = { station: [], session: [], control: [] };
  channel.onEvent(STATION_TOPIC.STATION, (message) => received.station.push(message));
  channel.onEvent(STATION_TOPIC.SESSION, (message) => received.session.push(message));
  channel.onEvent(EVENT_TYPE.CONTROL, (message) => received.control.push(message));
  const frames = (subtype) => received.station.filter((message) => message.eventSubtype === subtype);
  return { channel, transport, keys: phoneKeys, received, frames };
}

async function helloPhone(h, options) {
  const phone = await connectPhone(h, options);
  await phone.channel.send(stationHello({ appVersion: "test" }));
  await waitFor(() => phone.frames(STATION_FRAME.SNAPSHOT).length, "snapshot");
  return phone;
}

test("hello is answered with a snapshot that lists only policy-visible sessions and allowed folders", async () => {
  const h = await harness();
  const phone = await helloPhone(h);
  const snapshot = phone.frames(STATION_FRAME.SNAPSHOT)[0];
  assert.deepEqual(snapshot.sessions.map((session) => session.sessionId).sort(), ["s1", "s2"]);
  assert.deepEqual(snapshot.folders.map((folder) => folder.path), [h.folder]);
  assert.equal(snapshot.folders[0].start, true);
  assert.equal(snapshot.status, STATION_STATUS.ONLINE);
  assert.equal(snapshot.deviceName, "Laptop");
  await waitFor(() => h.sessions.s1.relay.binds === 1 && h.sessions.s2.relay.binds === 1, "visible sessions bound");
  assert.equal(h.sessions.s3.relay.binds, 0, "hidden session is never bound to the phone");
});

test("phone frames reach exactly their session and session events reach the phone", async () => {
  const h = await harness();
  const phone = await helloPhone(h);
  await waitFor(() => h.sessions.s2.relay.channel, "s2 bound");
  await phone.channel.send(sessionFrame("s2", prompt("hello s2")));
  await waitFor(() => h.sessions.s2.relay.received.length, "prompt routed");
  assert.equal(h.sessions.s2.relay.received[0].msg.text, "hello s2");
  assert.equal(h.sessions.s1.relay.received.length, 0);

  await waitFor(() => h.sessions.s1.relay.channel, "s1 bound");
  await h.sessions.s1.relay.channel.send(assistantMessage("from s1", "m1"));
  const routed = await waitFor(() => phone.received.session.find((frame) => frame.routeSessionId === "s1"), "session frame");
  assert.equal(routed.message.msg.content, "from s1");
});

test("a hidden or unknown session is never sent and phone requests to it are denied", async () => {
  const h = await harness();
  const phone = await helloPhone(h);
  await phone.channel.send(sessionFrame("s3", prompt("leak?")));
  await phone.channel.send(sessionFrame("nope", prompt("anyone?")));
  await waitFor(() => phone.frames(STATION_FRAME.DENIED).length === 2, "two denials");
  const denied = phone.frames(STATION_FRAME.DENIED);
  assert.deepEqual(denied.map((frame) => [frame.sessionId, frame.reason]), [["s3", "session-hidden"], ["nope", "session-not-found"]]);
  assert.equal(h.sessions.s3.relay.received.length, 0);
  assert.ok(!phone.received.session.some((frame) => frame.routeSessionId === "s3"));
  assert.ok(h.sessions.s3.states.every((state) => state.attached === false));
});

test("a silent phone is dropped: sessions detach and Station sends nothing while it is away", async () => {
  const h = await harness({ timing: { silenceMs: 150, foregroundSilenceMs: 150 } });
  const phone = await helloPhone(h);
  await waitFor(() => h.sessions.s1.relay.binds === 1, "bound");
  await waitFor(() => h.sessions.s1.relay.detaches === 1 && h.sessions.s2.relay.detaches === 1, "sessions detached", 3000);
  assert.equal(h.sessions.s1.client.state().phoneConnected, false);
  const sentWhileAway = h.network.sent.length;
  // Activity while the phone is away: meta changes and a session joining.
  h.sessions.s1.client.updateMeta({ title: "renamed", busy: true });
  await h.addSession("s4", h.folder);
  await sleep(150);
  assert.equal(h.network.sent.length, sentWhileAway, "no channel frames while the phone is away");
  assert.equal(h.sessions.s4.relay.binds, 0);

  // Reconnect with the trusted key: a fresh snapshot, then sessions rebind.
  const again = await helloPhone(h, { keys: phone.keys });
  const snapshot = again.frames(STATION_FRAME.SNAPSHOT)[0];
  assert.deepEqual(snapshot.sessions.map((session) => session.sessionId).sort(), ["s1", "s2", "s4"]);
  assert.equal(snapshot.sessions.find((session) => session.sessionId === "s1").title, "renamed");
  await waitFor(() => h.sessions.s1.relay.binds === 2 && h.sessions.s4.relay.binds === 1, "sessions rebound");
});

test("a phone whose own connection closes is dropped at once: sessions detach and Station sends nothing", async () => {
  const h = await harness();
  const phone = await helloPhone(h);
  await waitFor(() => h.sessions.s1.relay.binds === 1 && h.sessions.s2.relay.binds === 1, "bound");
  await phone.transport.close();
  h.network.emitPhoneDisconnect();
  await waitFor(() => h.sessions.s1.relay.detaches === 1 && h.sessions.s2.relay.detaches === 1, "sessions detached", 500);
  assert.equal(h.station.phoneConnected, false);
  const sentWhileAway = h.network.sent.length;
  h.sessions.s1.client.updateMeta({ title: "renamed while away" });
  await sleep(100);
  assert.equal(h.network.sent.length, sentWhileAway, "no channel frames once the phone's connection closed");

  const again = await helloPhone(h, { keys: phone.keys });
  assert.equal(again.frames(STATION_FRAME.SNAPSHOT)[0].sessions.find((session) => session.sessionId === "s1").title, "renamed while away");
  await waitFor(() => h.sessions.s1.relay.binds === 2, "rebound after reconnect");
});

test("the network checks the tunnel often only while a paired phone is away within its lease", async () => {
  const h = await harness({ sessions: false, timing: { leaseMs: 1_000 } });
  assert.deepEqual(h.network.away, [], "no paired phone: normal cadence");
  const phone = await helloPhone(h);
  assert.deepEqual(h.network.away, [], "a connected phone: normal cadence");
  await phone.transport.close();
  h.network.emitPhoneDisconnect();
  assert.deepEqual(h.network.away, [true]);
  await waitFor(() => h.network.idle.includes(true), "lease expired", 3_000);
  assert.deepEqual(h.network.away, [true, false], "an expired lease returns to the slow cadence");
  await helloPhone(h, { keys: phone.keys });
  h.network.emitPhoneDisconnect();
  assert.deepEqual(h.network.away, [true, false, true]);
  await helloPhone(h, { keys: phone.keys });
  assert.deepEqual(h.network.away, [true, false, true, false], "back to normal once the phone reconnects");
});

test("a foreground phone that goes quiet is dropped after the short silence and the tunnel is checked at once; a background phone keeps the long one", async () => {
  const h = await harness({ timing: { silenceMs: 1_200, foregroundSilenceMs: 150 } });
  const phone = await helloPhone(h);
  await waitFor(() => h.sessions.s1.relay.binds === 1, "bound");
  const quietAt = Date.now();
  await waitFor(() => h.sessions.s1.relay.detaches === 1 && h.sessions.s2.relay.detaches === 1, "sessions detached", 1_000);
  assert.ok(Date.now() - quietAt < 1_000, "well before the background silence");
  assert.equal(h.sessions.s1.client.state().phoneConnected, false);
  assert.deepEqual(h.network.checks, ["phone-silent"]);
  assert.deepEqual(h.network.away, [true], "the phone-away cadence starts");

  const again = await helloPhone(h, { keys: phone.keys });
  await again.channel.send(stationWatch({ foreground: false }));
  await waitFor(() => h.sessions.s1.relay.binds === 2, "rebound");
  await sleep(500);
  assert.equal(h.station.phoneConnected, true, "a background phone is not dropped after the foreground silence");
  await waitFor(() => !h.station.phoneConnected, "dropped after the background silence", 3_000);
  assert.deepEqual(h.network.checks, ["phone-silent"], "no immediate check for a background phone");
});

test("a session whose process dies leaves the phone's list within a second", async () => {
  const h = await harness();
  const phone = await helloPhone(h);
  const socket = netConnect(h.address);
  await new Promise((resolve) => socket.once("connect", resolve));
  socket.write(`${JSON.stringify({ t: "hello", secret: h.secret, sessionId: "doomed", cwd: h.folder, pid: 1, title: "doomed", version: "x" })}\n`);
  await waitFor(() => phone.frames(STATION_FRAME.SESSIONS).some((frame) => frame.sessions.some((s) => s.sessionId === "doomed")), "doomed listed");
  const killedAt = Date.now();
  socket.destroy();
  await waitFor(() => phone.frames(STATION_FRAME.SESSIONS).at(-1).sessions.every((s) => s.sessionId !== "doomed"), "doomed removed", 1000);
  assert.ok(Date.now() - killedAt < 1000);
  await waitFor(() => phone.received.session.some((frame) => frame.routeSessionId === "doomed" &&
    frame.message.eventSubtype === SUBTYPE.CONTROL.CHANNEL_DOWN), "channel_down for the dead session");
});

test("a pipe hello with a wrong secret is refused", async () => {
  const h = await harness({ sessions: false });
  const socket = netConnect(h.address);
  await new Promise((resolve) => socket.once("connect", resolve));
  const closed = new Promise((resolve) => socket.once("close", resolve));
  socket.on("error", () => {});
  socket.write(`${JSON.stringify({ t: "hello", secret: "0".repeat(64), sessionId: "intruder", cwd: h.folder })}\n`);
  await closed;
  assert.equal(h.station.status().sessionList.length, 0);
});

test("Station starts before its new tunnel has an address and offers a pairing code once it has one", async () => {
  const h = await harness({ sessions: false, startStatus: STATION_STATUS.STARTING });
  assert.equal(h.station.pairingPayload, null);
  const waiting = await requestStationControl("pairing", {}, { address: h.address, secret: h.secret });
  assert.deepEqual([waiting.reason, waiting.payload], ["pair", null]);

  h.network.setAddress({ kind: "local", channelId: h.channelId });
  h.network.setStatus(STATION_STATUS.ONLINE);
  const ready = await requestStationControl("pairing", {}, { address: h.address, secret: h.secret });
  assert.equal(ready.payload.transport.kind, "local");
  const phone = await helloPhone(h);
  assert.equal(phone.frames(STATION_FRAME.SNAPSHOT).length, 1);
  assert.equal(h.station.paired, true);
});

test("start launches Copilot in an allowed folder and binds the launch token to the session that dials in", async () => {
  const launches = [];
  const dialing = [];
  let h;
  // Each launch dials in as its own session, and the test waits for every dial before it ends.
  const launchSession = async (options) => {
    launches.push(options);
    const sessionId = `fresh-${launches.length}`;
    dialing.push(new Promise((done) => setTimeout(done, 10)).then(() => h.addSession(sessionId, options.cwd, { launchToken: options.launchToken })));
    return { ok: true, launchMarker: null };
  };
  h = await harness({ launchSession });
  const phone = await helloPhone(h);
  await phone.channel.send(stationStart({ requestId: "r1", folder: h.folder, prompt: "build it" }));
  const connected = await waitFor(() => phone.frames(STATION_FRAME.LAUNCH).find((frame) => frame.state === LAUNCH_STATE.CONNECTED), "connected");
  assert.equal(connected.sessionId, "fresh-1");
  assert.equal(connected.requestId, "r1");
  assert.deepEqual(phone.frames(STATION_FRAME.LAUNCH).map((frame) => frame.state), [LAUNCH_STATE.LAUNCHING, LAUNCH_STATE.CONNECTED]);
  assert.equal(launches[0].mode, "allow-all");
  assert.equal(launches[0].resumeSessionId, null);
  // The phone's prompt is handed to the new session once it is connected.
  await waitFor(() => h.sessions["fresh-1"].prompts.includes("build it"), "prompt delivered");

  await phone.channel.send(stationStart({ requestId: "r2", folder: h.outside }));
  const denied = await waitFor(() => phone.frames(STATION_FRAME.DENIED).find((frame) => frame.requestId === "r2"), "start denied");
  assert.equal(denied.reason, "folder-not-allowed");
  assert.equal(launches.length, 1);

  // The phone can only narrow the approvals: "ask" (or any other explicit mode) asks, "allow-all" keeps the policy.
  for (const [requestId, permissionMode, expected] of [["r3", "ask", "ask"], ["r4", "default", "ask"], ["r5", "allow-all", "allow-all"]]) {
    await phone.channel.send(stationStart({ requestId, folder: h.folder, permissionMode }));
    const connectedFrame = await waitFor(() => phone.frames(STATION_FRAME.LAUNCH).find((frame) => frame.requestId === requestId && frame.state === LAUNCH_STATE.CONNECTED), `${requestId} connected`);
    assert.equal(connectedFrame.sessionId, `fresh-${launches.length}`);
    assert.equal(launches.at(-1).mode, expected, permissionMode);
  }
  await Promise.all(dialing);
});

test("resume launches a saved session from an allowed folder; resuming a connected session is a no-op", async () => {
  const launches = [];
  let h;
  const sessionsApi = {
    readSession: async (sessionId) => (sessionId === "saved-1" ? { sessionId, cwd: h.folder }
      : sessionId === "saved-out" ? { sessionId, cwd: h.outside } : null),
    listSessions: async () => [],
  };
  const launchSession = async (options) => {
    launches.push(options);
    setTimeout(() => { void h.addSession(options.resumeSessionId, options.cwd, { launchToken: options.launchToken }); }, 10);
    return { ok: true, launchMarker: null };
  };
  h = await harness({ sessionsApi, launchSession });
  const phone = await helloPhone(h);
  await phone.channel.send(stationResume({ requestId: "a", sessionId: "saved-1" }));
  await waitFor(() => phone.frames(STATION_FRAME.LAUNCH).find((frame) => frame.requestId === "a" && frame.state === LAUNCH_STATE.CONNECTED), "resumed");
  assert.equal(launches[0].resumeSessionId, "saved-1");

  await phone.channel.send(stationResume({ requestId: "b", sessionId: "s1" }));
  const noop = await waitFor(() => phone.frames(STATION_FRAME.LAUNCH).find((frame) => frame.requestId === "b"), "no-op");
  assert.equal(noop.state, LAUNCH_STATE.CONNECTED);
  assert.equal(noop.sessionId, "s1");

  await phone.channel.send(stationResume({ requestId: "c", sessionId: "saved-out" }));
  await phone.channel.send(stationResume({ requestId: "d", sessionId: "missing" }));
  await waitFor(() => phone.frames(STATION_FRAME.DENIED).length === 2, "denials");
  assert.deepEqual(phone.frames(STATION_FRAME.DENIED).map((frame) => frame.reason), ["session-hidden", "session-not-found"]);
  assert.equal(launches.length, 1);
});

test("a launch that never dials in is diagnosed, its console closed, and the phone told why", async () => {
  const closed = [];
  const h = await harness({
    timing: { launchPollMs: 30, tokenTtlMs: 5_000 },
    launchSession: async () => ({ ok: true, launchMarker: "weft-launch-1-00000000-0000-0000-0000-000000000000.cmd" }),
    diagnoseLaunch: async () => ({ cause: "extensions-unavailable", message: "Copilot could not load extensions." }),
    closeLaunchConsole: async (marker) => { closed.push(marker); return { ok: true }; },
  });
  const phone = await helloPhone(h);
  await phone.channel.send(stationStart({ requestId: "r1", folder: h.folder }));
  const failed = await waitFor(() => phone.frames(STATION_FRAME.LAUNCH).find((frame) => frame.state === LAUNCH_STATE.FAILED), "failed");
  assert.equal(failed.reason, "extensions-unavailable");
  assert.equal(failed.message, "Copilot could not load extensions.");
  assert.equal(closed.length, 1);
});

test("a launch with no diagnosis times out when its token expires", async () => {
  const h = await harness({
    timing: { launchPollMs: 10, tokenTtlMs: 60 },
    launchSession: async () => ({ ok: true, launchMarker: null }),
    diagnoseLaunch: async () => null,
  });
  const phone = await helloPhone(h);
  await phone.channel.send(stationStart({ requestId: "r1", folder: h.folder }));
  await waitFor(() => phone.frames(STATION_FRAME.LAUNCH).find((frame) => frame.state === LAUNCH_STATE.TIMEOUT), "timeout");
});

test("a resumed Copilot that exits before dialling in fails at once, long before the token expires", async () => {
  let h;
  const sessionsApi = { readSession: async (sessionId) => ({ sessionId, cwd: h.folder }), listSessions: async () => [] };
  let exited = false;
  h = await harness({
    sessionsApi,
    timing: { launchPollMs: 20, tokenTtlMs: 60_000 },
    launchSession: async () => {
      setTimeout(() => { exited = true; }, 50);
      return { ok: true, launchMarker: null, exited: async () => exited };
    },
    diagnoseLaunch: async () => null,
  });
  const phone = await helloPhone(h);
  await phone.channel.send(stationResume({ requestId: "r1", sessionId: "saved-1" }));
  const failed = await waitFor(() => phone.frames(STATION_FRAME.LAUNCH).find((frame) => frame.state === LAUNCH_STATE.FAILED), "failed");
  assert.equal(failed.reason, "copilot-exited");
  assert.match(failed.message, /Copilot closed on the laptop before it connected to Weft/);
});

test("ping is answered with pong", async () => {
  const h = await harness({ sessions: false });
  const phone = await helloPhone(h);
  await phone.channel.send(stationPing("p-7"));
  const pong = await waitFor(() => phone.frames(STATION_FRAME.PONG)[0], "pong");
  assert.equal(pong.id, "p-7");
});

test("the idle lease lapses without phone frames and wakes the network on the next one", async () => {
  const h = await harness({ sessions: false, timing: { leaseMs: 80 } });
  const phone = await helloPhone(h);
  assert.equal(h.network.idle[0], false);
  await waitFor(() => h.network.idle.at(-1) === true, "lease expired");
  assert.equal(h.station.status().lease.active, false);
  await phone.channel.send(stationPing("wake"));
  await waitFor(() => h.network.idle.at(-1) === false, "lease renewed");
});

test("policy edits apply live and /weft show pins a session outside every folder", async () => {
  const h = await harness();
  const phone = await helloPhone(h);
  await waitFor(() => h.sessions.s1.relay.binds === 1, "s1 bound");
  savePhoneAccess({ folders: [{ path: h.folder, start: true, files: true }], hidden: ["s1"] }, { baseDir: h.home });
  await waitFor(() => phone.frames(STATION_FRAME.SNAPSHOT).length === 2, "fresh snapshot");
  assert.deepEqual(phone.frames(STATION_FRAME.SNAPSHOT)[1].sessions.map((session) => session.sessionId), ["s2"]);
  await waitFor(() => h.sessions.s1.relay.detaches === 1, "s1 detached");

  assert.equal(h.sessions.s3.client.setVisible(true), true);
  await waitFor(() => h.sessions.s3.relay.binds === 1, "s3 shown");
  await waitFor(() => phone.frames(STATION_FRAME.SNAPSHOT).at(-1).sessions.some((session) => session.sessionId === "s3"), "s3 listed");
});

test("status changes reach a ready phone", async () => {
  const h = await harness({ sessions: false });
  const phone = await helloPhone(h);
  h.network.setStatus(STATION_STATUS.TUNNEL_REPAIRING);
  const status = await waitFor(() => phone.frames(STATION_FRAME.STATUS)[0], "status frame");
  assert.equal(status.status, STATION_STATUS.TUNNEL_REPAIRING);
  assert.equal(h.station.status().status, STATION_STATUS.TUNNEL_REPAIRING);
});

test("a second phone with a different key cannot pair once one phone is trusted", async () => {
  const h = await harness({ sessions: false });
  const token = h.station.pairingPayload.token;
  await helloPhone(h, { pairingToken: token });
  await assert.rejects(connectPhone(h, { pairingToken: token }));
});

test("a blip of Station's own transport keeps the phone's binding and its sessions streaming", async () => {
  const h = await harness();
  const phone = await helloPhone(h);
  await waitFor(() => h.sessions.s1.relay.binds === 1, "s1 bound");
  h.network.emitTransportStatus("disconnected");
  h.network.emitTransportStatus("connected");
  await sleep(50);
  assert.equal(h.sessions.s1.relay.detaches, 0, "sessions stay bound");
  assert.equal(h.station.status().phone.connected, true);
  await phone.channel.send(sessionFrame("s1", prompt("still here?")));
  await waitFor(() => h.sessions.s1.relay.received.some((message) => message.msg?.text === "still here?"), "phone prompt still routed");
});

test("the phone is ready only once its snapshot was sent; the next ping resends it", async () => {
  const h = await harness();
  const phone = await connectPhone(h);
  h.network.failures.station = 1;
  await phone.channel.send(stationHello({ appVersion: "test" }));
  await sleep(100);
  assert.equal(phone.frames(STATION_FRAME.SNAPSHOT).length, 0);
  assert.equal(h.sessions.s1.relay.binds, 0, "no session streams to a phone without a snapshot");
  assert.equal(h.station.status().phone.connected, false);
  await phone.channel.send(stationPing("p-1"));
  await waitFor(() => phone.frames(STATION_FRAME.PONG).length && phone.frames(STATION_FRAME.SNAPSHOT).length, "pong and snapshot");
  await waitFor(() => h.sessions.s1.relay.binds === 1, "sessions bind after the snapshot");
});

test("after a Station start, a hello waits for the previous run's sessions to redial", async () => {
  const h = await harness({ sessions: false, previousSessionIds: ["s1", "s2"], timing: { startupHoldMs: 5_000 } });
  const phone = await connectPhone(h);
  await phone.channel.send(stationHello({ appVersion: "test" }));
  await sleep(150);
  assert.equal(phone.frames(STATION_FRAME.SNAPSHOT).length, 0, "held while sessions redial");
  await h.addSession("s1", h.folder);
  await sleep(50);
  assert.equal(phone.frames(STATION_FRAME.SNAPSHOT).length, 0, "still waiting for s2");
  await h.addSession("s2", h.folder);
  const snapshot = await waitFor(() => phone.frames(STATION_FRAME.SNAPSHOT)[0], "snapshot once both are back", 1000);
  assert.deepEqual(snapshot.sessions.map((session) => session.sessionId).sort(), ["s1", "s2"]);
});

test("the startup hold ends after its time limit when the previous sessions are unknown", async () => {
  const h = await harness({ sessions: false, timing: { startupHoldMs: 300 } });
  const phone = await connectPhone(h);
  const sentAt = Date.now();
  await phone.channel.send(stationHello({ appVersion: "test" }));
  await waitFor(() => phone.frames(STATION_FRAME.SNAPSHOT).length, "snapshot", 2000);
  assert.ok(Date.now() - sentAt >= 250);
});

test("a launch that connects while the phone is away still runs its prompt and is reported on return", async () => {
  let token;
  const h = await harness({
    timing: { silenceMs: 300, foregroundSilenceMs: 300 },
    launchSession: async (options) => {
      token = options.launchToken;
      return { ok: true, launchMarker: null };
    },
  });
  const phone = await helloPhone(h);
  await phone.channel.send(stationStart({ requestId: "r-away", folder: h.folder, prompt: "keep going" }));
  await waitFor(() => phone.frames(STATION_FRAME.LAUNCH).some((frame) => frame.state === LAUNCH_STATE.LAUNCHING), "launching");
  await waitFor(() => !h.station.status().phone.connected, "phone dropped after silence", 3000);

  await h.addSession("started-away", h.folder, { launchToken: token });
  await waitFor(() => h.sessions["started-away"].prompts.includes("keep going"), "prompt ran without the phone");
  assert.ok(!phone.frames(STATION_FRAME.LAUNCH).some((frame) => frame.state === LAUNCH_STATE.CONNECTED));

  const again = await helloPhone(h, { keys: phone.keys });
  const connected = await waitFor(() => again.frames(STATION_FRAME.LAUNCH).find((frame) => frame.requestId === "r-away" && frame.state === LAUNCH_STATE.CONNECTED), "launch result resent");
  assert.equal(connected.sessionId, "started-away");
  const order = again.received.station.map((frame) => frame.eventSubtype);
  assert.ok(order.indexOf(STATION_FRAME.SNAPSHOT) < order.indexOf(STATION_FRAME.LAUNCH), "after the snapshot");
});

test("a pairing QR is offered only to pair a first phone or to give the trusted phone a new address", async () => {
  const keys = await generateKeyPair();
  const h = await harness({ sessions: false, trust: { peerPublicKeyB64: keys.publicKeyB64, peerEndpoint: "local|old-address" } });
  const ask = () => requestStationControl("pairing", null, { address: h.address, secret: h.secret });
  const moved = await ask();
  assert.equal(moved.reason, "new-address", "the trusted phone last reached Station on another transport");
  assert.deepEqual(moved.payload.transport, { kind: "local", channelId: h.channelId }, "the QR carries the current address");

  // The trusted phone reconnects on the new address with its existing key; no token is needed.
  await helloPhone(h, { keys, pairingToken: undefined });
  const settled = await ask();
  assert.equal(settled.reason, null);
  assert.equal(settled.payload, null);

  h.network.setStatus(STATION_STATUS.NEEDS_NEW_QR);
  assert.equal((await ask()).reason, "new-address", "a replaced tunnel needs the new address too");
  await helloPhone(h, { keys, pairingToken: undefined });
  assert.equal(h.network.acknowledged, 1, "reconnecting on the new address acknowledges it");
  assert.equal((await ask()).reason, null);
});

test("with no trusted phone the pairing QR is a first-pair grant", async () => {
  const h = await harness({ sessions: false });
  const answer = await requestStationControl("pairing", null, { address: h.address, secret: h.secret });
  assert.equal(answer.reason, "pair");
  assert.equal(answer.paired, false);
  assert.ok(answer.payload.token);
});

test("startup logs each phase in order with its duration, then ready with the total startup time", async () => {
  const home = mkdtempSync(join(tmpdir(), "weft-station-run-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const logs = [];
  const runtime = await runStation({
    baseDir: home,
    handleSignals: false,
    sweepDelayMs: 60_000,
    log: (event, fields) => logs.push({ event, ...fields }),
    createNetwork: ({ channelId }) => fakeNetwork(channelId),
    createStationCore: (options) => createStation({
      ...options,
      sessionsApi: { readSession: async () => null, listSessions: async () => [] },
      telemetryApi: { collectDeviceSnapshot: async () => ({}) },
      clipboardApi: { supported: false },
      keepAwakeApi: { supported: false },
      terminalHostFactory: quietTerminal,
    }),
  });
  cleanups.push(() => runtime.stop());
  const startup = logs.filter((entry) => entry.event === "station.startup.stage" || entry.event === "station.ready");
  assert.deepEqual(startup.map((entry) => entry.phase ?? "ready"), [
    "config", "identity", "previous_status", "network_create", "station_create", "network_start",
    "terminal_runtime", "phone_access_watch", "pipe_server", "pairing_listener", "ready", "status_write",
  ]);
  const stages = startup.filter((entry) => entry.phase);
  for (const [index, stage] of stages.entries()) {
    assert.ok(Number.isInteger(stage.durationMs) && stage.durationMs >= 0);
    assert.ok(index === 0 || stage.elapsedMs >= stages[index - 1].elapsedMs, "elapsed time only grows");
  }
  const ready = startup.find((entry) => entry.event === "station.ready");
  assert.ok(Number.isInteger(ready.startupMs) && ready.startupMs >= stages.find((stage) => stage.phase === "pairing_listener").elapsedMs);
  assert.equal(readStationStatusFile({ baseDir: home })?.status, STATION_STATUS.ONLINE, "the status file is written before startup ends");
});