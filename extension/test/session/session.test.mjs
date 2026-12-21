// SPDX-License-Identifier: Apache-2.0
// A Copilot session's side of Weft: the Station client (pipe adapter for the phone relay) and the
// extension entry (/weft, launch token, reload). Station is a real pipe server; Copilot is a fake.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { EVENT_TYPE, SUBTYPE, catchUpRequest, prompt, watchRequest } from "@aasis21/weft-shared";
import { PIPE_FRAME, startStationPipeServer } from "../../src/station/pipe.mjs";
import { connectSessionToStation } from "../../src/session/stationClient.mjs";
import { attachRelay } from "../../src/session/phoneRelay.mjs";
import { createSessionStreamStore } from "../../src/session/streamStore.mjs";

process.env.WEFT_SESSION_AUTOSTART = "0";
const { startWeftSession } = await import("../../src/session/extension.mjs");

const cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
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

/** A stand-in Station: records every session connection and its frames. */
async function fakeStation() {
  const home = mkdtempSync(join(tmpdir(), "weft-session-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const address = process.platform === "win32" ? `\\\\.\\pipe\\weft-test-${randomBytes(8).toString("hex")}` : join(home, "s.sock");
  const secret = randomBytes(32).toString("hex");
  const connections = [];
  const server = await startStationPipeServer({
    address,
    secret,
    onSession: (connection) => {
      const entry = { connection, frames: [], closed: undefined, hello: connection.hello };
      connection.onFrame((frame) => entry.frames.push(frame));
      connection.onClose((reason) => { entry.closed = reason; });
      connection.send({ t: PIPE_FRAME.WELCOME, phoneConnected: false, visible: true });
      connections.push(entry);
    },
  });
  cleanups.push(() => server.close());
  const latest = () => connections.at(-1);
  return {
    home,
    connections,
    latest,
    pipeOptions: { address, readSecret: () => secret, initialDelayMs: 20, maxDelayMs: 100 },
    phone: (connected, visible = true) => latest().connection.send({ t: PIPE_FRAME.PHONE, connected, visible }),
    toSession: (message) => latest().connection.send({ t: PIPE_FRAME.MSG, m: message }),
    framesOf: (type) => latest().frames.filter((frame) => frame.t === type),
  };
}

function recordingRelay() {
  const relay = {
    bound: null,
    binds: 0,
    detaches: 0,
    received: [],
    rebind(channel) {
      relay.binds += 1;
      relay.bound = channel;
      channel.onEvent(EVENT_TYPE.PROMPT, (message) => relay.received.push(message));
      return Promise.resolve();
    },
    detach() {
      relay.detaches += 1;
      relay.bound = null;
    },
  };
  return relay;
}

test("the relay is bound only while the phone is connected and the session visible", async () => {
  const station = await fakeStation();
  const relay = recordingRelay();
  const client = connectSessionToStation({ identity: { sessionId: "s1", host: "cli", cwd: "C:\\x", version: "1" }, relay, pipeOptions: station.pipeOptions });
  cleanups.push(() => client.close());
  client.start();
  await waitFor(() => client.state().stationConnected, "welcome");
  assert.equal(relay.binds, 0, "welcome without a phone binds nothing");

  station.phone(true, true);
  await waitFor(() => relay.binds === 1, "bound");
  await relay.bound.send({ eventType: EVENT_TYPE.STREAM, eventSubtype: "x", msg: {} });
  station.toSession(prompt("from phone"));
  await waitFor(() => relay.received.length === 1 && station.framesOf(PIPE_FRAME.MSG).length === 1, "both directions");

  station.phone(true, false);
  await waitFor(() => relay.detaches === 1, "hidden detaches");
  station.phone(true, true);
  await waitFor(() => relay.binds === 2, "shown again rebinds");

  const retired = relay.bound;
  station.phone(false, true);
  await waitFor(() => relay.detaches === 2, "phone gone detaches");
  const before = station.framesOf(PIPE_FRAME.MSG).length;
  await assert.rejects(retired.send({ eventType: EVENT_TYPE.STREAM, eventSubtype: "late", msg: {} }));
  station.toSession(prompt("stale"));
  await sleep(50);
  assert.equal(station.framesOf(PIPE_FRAME.MSG).length, before, "a detached session sends nothing toward the phone");
  assert.equal(relay.received.length, 1, "nothing is delivered to a retired binding");
});

test("meta frames are sent only on change, and visibility requests reach Station", async () => {
  const station = await fakeStation();
  const client = connectSessionToStation({ identity: { sessionId: "s1", cwd: "/x", title: "T" }, relay: recordingRelay(), pipeOptions: station.pipeOptions });
  cleanups.push(() => client.close());
  client.start();
  await waitFor(() => client.state().stationConnected, "welcome");
  await waitFor(() => station.framesOf(PIPE_FRAME.META).length === 1, "initial meta");
  client.updateMeta({ title: "T", busy: true });
  client.updateMeta({ busy: true });
  client.updateMeta({ pendingApprovals: 2 });
  await waitFor(() => station.framesOf(PIPE_FRAME.META).length === 3, "changed meta");
  assert.deepEqual(station.framesOf(PIPE_FRAME.META).slice(1).map(({ t: _t, ...rest }) => rest), [{ busy: true }, { pendingApprovals: 2 }]);
  assert.equal(client.setVisible(false), true);
  await waitFor(() => station.framesOf(PIPE_FRAME.VISIBILITY).length === 1, "visibility");
  assert.equal(station.framesOf(PIPE_FRAME.VISIBILITY)[0].visible, false);
});

test("the launch token rides the first hello only, and the session redials after Station restarts", async () => {
  const station = await fakeStation();
  const client = connectSessionToStation({
    identity: { sessionId: "s1", cwd: "/x", launchToken: "tok_0123456789abcdefghij" }, relay: recordingRelay(), pipeOptions: station.pipeOptions,
  });
  cleanups.push(() => client.close());
  client.start();
  await waitFor(() => station.connections.length === 1, "first hello");
  assert.equal(station.connections[0].hello.launchToken, "tok_0123456789abcdefghij");
  station.connections[0].connection.close();
  await waitFor(() => station.connections.length === 2, "redialed");
  assert.equal(station.connections[1].hello.launchToken, null);
  await client.close("normal");
  await waitFor(() => station.connections[1].closed !== undefined, "bye");
  assert.equal(station.connections[1].closed, "normal");
});

// ---- the extension entry ------------------------------------------------------------------------

function fakeCopilotSession({ sessionId = "copilot-1", cwd = "C:\\work" } = {}) {
  const listeners = new Set();
  const typed = new Map();
  const logs = [];
  const sent = [];
  let busy = false;
  let reloads = 0;
  const session = {
    sessionId,
    cwd,
    log: (message) => logs.push(message),
    send: async (options) => { sent.push(options); },
    on(typeOrHandler, maybeHandler) {
      if (typeof typeOrHandler === "function") {
        listeners.add(typeOrHandler);
        return () => listeners.delete(typeOrHandler);
      }
      typed.set(typeOrHandler, maybeHandler);
      return () => typed.delete(typeOrHandler);
    },
    rpc: {
      metadata: { activity: async () => ({ hasActiveWork: busy, abortable: busy }) },
      extensions: { reload: async () => { reloads += 1; } },
    },
  };
  return {
    session,
    logs,
    sent,
    emit: (event) => { for (const listener of listeners) listener(event); },
    shutdown: () => typed.get("session.shutdown")?.({ data: { shutdownType: "routine" } }),
    setBusy: (value) => { busy = value; },
    get reloads() { return reloads; },
  };
}

async function startExtension(station, { env = {}, copilot = fakeCopilotSession() } = {}) {
  let config = null;
  const scope = {};
  const handle = await startWeftSession({
    joinSession: async (options) => {
      config = options;
      return copilot.session;
    },
    env,
    scope,
    baseDir: station.home,
    pipeOptions: station.pipeOptions,
    attach: async (options) => attachRelay({ ...options, heartbeatMs: 3_600_000, streamStore: await createSessionStreamStore({ persist: false }) }),
  });
  cleanups.push(() => handle.close("test_end"));
  const weft = (args) => config.commands.find((command) => command.name === "weft").handler({ args });
  return { handle, config, copilot, weft, scope };
}

test("the extension dials Station with the launch token, then removes it from the environment", async () => {
  const station = await fakeStation();
  const env = { WEFT_LAUNCH_TOKEN: "tok_launch_0123456789abcd" };
  const { config } = await startExtension(station, { env });
  await waitFor(() => station.connections.length === 1, "hello");
  assert.equal(station.latest().hello.launchToken, "tok_launch_0123456789abcd");
  assert.equal(station.latest().hello.sessionId, "copilot-1");
  assert.equal(station.latest().hello.cwd, "C:\\work");
  assert.equal("WEFT_LAUNCH_TOKEN" in env, false);
  assert.deepEqual(config.tools.map((tool) => tool.name), ["weft_workspace_access"], "no per-session pairing tool");
  assert.equal(config.canvases, undefined, "no pairing canvas");
});

test("/weft shows, hides and reports status through Station", async () => {
  const station = await fakeStation();
  const { weft } = await startExtension(station);
  await waitFor(() => station.connections.length === 1, "hello");
  await sleep(30);
  assert.match(await weft(""), /Station is running\./, "bare /weft reports status");
  assert.match(await weft("show"), /now shown on your paired phone/);
  assert.match(await weft("hide"), /now hidden/);
  await waitFor(() => station.framesOf(PIPE_FRAME.VISIBILITY).length === 2, "visibility frames");
  assert.deepEqual(station.framesOf(PIPE_FRAME.VISIBILITY).map((frame) => frame.visible), [true, false]);
  assert.match(await weft("status"), /Station is running\. Your phone is not connected right now\. This session is visible/);
  assert.match(await weft("pair"), /Usage: \/weft \[status\|show\|hide\]/);
});

test("/weft reports clearly when Station is not running", async () => {
  const station = await fakeStation();
  const copilot = fakeCopilotSession();
  let config;
  const handle = await startWeftSession({
    joinSession: async (options) => { config = options; return copilot.session; },
    env: {}, scope: {}, baseDir: station.home,
    pipeOptions: { ...station.pipeOptions, readSecret: () => null },
    attach: async (options) => attachRelay({ ...options, streamStore: await createSessionStreamStore({ persist: false }) }),
  });
  cleanups.push(() => handle.close("test_end"));
  const weft = (args) => config.commands[0].handler({ args });
  assert.match(await weft("status"), /Station is not running/);
  assert.match(await weft("show"), /Station is not running, so the phone access setting was not changed/);
});

test("with the phone away the session streams nothing, and the phone catches up when it returns", async () => {
  const station = await fakeStation();
  const { copilot } = await startExtension(station);
  await waitFor(() => station.connections.length === 1, "hello");
  copilot.emit({ type: "assistant.message", id: "e1", data: { content: "done while away", messageId: "m1" } });
  copilot.emit({ type: "user.message", id: "e2", data: { content: "typed at the laptop" } });
  await sleep(80);
  assert.equal(station.framesOf(PIPE_FRAME.MSG).length, 0, "no phone, no messages");
  await waitFor(() => station.framesOf(PIPE_FRAME.META).some((frame) => Number.isFinite(frame.lastActivityAt)), "activity still reaches Station's list");

  station.phone(true, true);
  const up = await waitFor(() => station.framesOf(PIPE_FRAME.MSG).find((frame) => frame.m.eventSubtype === SUBTYPE.CONTROL.CHANNEL_UP), "channel_up");
  assert.equal(up.m.msg.cwd, "C:\\work");
  station.toSession(catchUpRequest(null, 0, 50));
  const page = await waitFor(() => station.framesOf(PIPE_FRAME.MSG).find((frame) => frame.m.eventSubtype === SUBTYPE.CONTROL.CATCH_UP_PAGE), "catch-up page");
  assert.deepEqual(page.m.msg.items.map((item) => item.message.eventSubtype), [SUBTYPE.STREAM.ASSISTANT_MESSAGE, SUBTYPE.STREAM.USER_MESSAGE]);

  // Until the phone opens the chat (detail watch), a rebound session streams nothing.
  copilot.emit({ type: "assistant.message", id: "e3", data: { content: "before watch", messageId: "m2" } });
  await sleep(50);
  assert.ok(!station.framesOf(PIPE_FRAME.MSG).some((frame) => frame.m.msg?.content === "before watch"));
  station.toSession(watchRequest("open-chat", "detail", 120_000));
  await waitFor(() => station.framesOf(PIPE_FRAME.MSG).some((frame) => frame.m.eventSubtype === SUBTYPE.CONTROL.WATCH_STATE), "watch acknowledged");
  copilot.emit({ type: "assistant.message", id: "e4", data: { content: "live now", messageId: "m3" } });
  await waitFor(() => station.framesOf(PIPE_FRAME.MSG).some((frame) => frame.m.msg?.content === "live now"), "live event");
  station.toSession(prompt("from the phone"));
  await waitFor(() => copilot.sent.some((options) => options.prompt === "from the phone"), "prompt reached Copilot");
});

test("a reload request waits for the current turn to end", async () => {
  const station = await fakeStation();
  const { copilot } = await startExtension(station);
  await waitFor(() => station.connections.length === 1, "hello");
  copilot.setBusy(false);
  station.latest().connection.send({ t: PIPE_FRAME.RELOAD, whenIdle: true });
  await waitFor(() => copilot.reloads === 1, "reloaded when idle");
});

test("ending the session says bye to Station and announces the end to a connected phone", async () => {
  const station = await fakeStation();
  const { copilot } = await startExtension(station);
  await waitFor(() => station.connections.length === 1, "hello");
  station.phone(true, true);
  await waitFor(() => station.framesOf(PIPE_FRAME.MSG).some((frame) => frame.m.eventSubtype === SUBTYPE.CONTROL.CHANNEL_UP), "bound");
  copilot.shutdown();
  await waitFor(() => station.latest().closed !== undefined, "closed");
  assert.equal(station.latest().closed, "routine");
  assert.ok(station.framesOf(PIPE_FRAME.MSG).some((frame) => frame.m.eventSubtype === SUBTYPE.CONTROL.CHANNEL_DOWN));
});

test("a prompt from Station runs in Copilot even while no phone is connected", async () => {
  const station = await fakeStation();
  const { copilot } = await startExtension(station);
  await waitFor(() => station.connections.length === 1, "hello");
  station.latest().connection.send({ t: PIPE_FRAME.PROMPT, text: "start with the tests" });
  await waitFor(() => copilot.sent.some((options) => options.prompt === "start with the tests"), "prompt queued");
  assert.equal(copilot.sent.find((options) => options.prompt === "start with the tests").mode, "enqueue");
  copilot.emit({ type: "user.message", id: "u1", data: { content: "start with the tests" } });
  station.phone(true, true);
  station.toSession(catchUpRequest(null, 0, 50));
  const page = await waitFor(() => station.framesOf(PIPE_FRAME.MSG).find((frame) => frame.m.eventSubtype === SUBTYPE.CONTROL.CATCH_UP_PAGE), "catch-up");
  assert.equal(page.m.msg.items[0].message.msg.origin, "phone", "the echo is attributed to the phone, not re-sent as terminal input");
});
