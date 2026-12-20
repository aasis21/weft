// SPDX-License-Identifier: Apache-2.0
// The Station pipe: framing, authentication, redial.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { connect as netConnect } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  PIPE_FRAME,
  createFrameReader,
  createStationPipeClient,
  encodeFrame,
  readOrCreateStationSecret,
  readStationSecret,
  startStationPipeServer,
  stationPipeAddress,
  stationSecretPath,
} from "../../src/station/pipe.mjs";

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

function tempHome() {
  const home = mkdtempSync(join(tmpdir(), "weft-pipe-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function address(home) {
  return process.platform === "win32" ? `\\\\.\\pipe\\weft-test-${randomBytes(8).toString("hex")}` : join(home, "s.sock");
}

async function server({ secret = randomBytes(32).toString("hex"), maxBytes, helloTimeoutMs } = {}) {
  const home = tempHome();
  const sessions = [];
  const rejected = [];
  const pipe = await startStationPipeServer({
    address: address(home),
    secret,
    ...(maxBytes ? { maxBytes } : {}),
    ...(helloTimeoutMs ? { helloTimeoutMs } : {}),
    onRejected: (reason) => rejected.push(reason),
    onSession: (connection) => {
      const entry = { connection, frames: [], closed: undefined };
      connection.onFrame((frame) => entry.frames.push(frame));
      connection.onClose((reason) => { entry.closed = reason; });
      connection.send({ t: PIPE_FRAME.WELCOME, phoneConnected: false, visible: true });
      sessions.push(entry);
    },
  });
  cleanups.push(() => pipe.close());
  return { home, pipe, secret, sessions, rejected };
}

test("the frame reader joins partial lines and splits several frames in one chunk", () => {
  const frames = [];
  const reader = createFrameReader({ onFrame: (frame) => frames.push(frame) });
  reader.push(Buffer.from('{"t":"a","n":1}\n{"t":"b",'));
  assert.equal(frames.length, 1);
  reader.push(Buffer.from('"text":"h\u00e9llo"}\n\n{"t":"c"}'));
  assert.deepEqual(frames.map((frame) => frame.t), ["a", "b"]);
  assert.equal(frames[1].text, "h\u00e9llo");
  reader.push(Buffer.from("\n"));
  assert.deepEqual(frames.map((frame) => frame.t), ["a", "b", "c"]);
});

test("the frame reader rejects oversize lines, invalid JSON and frames without a type, once", () => {
  for (const input of ['{"t":"' + "x".repeat(64) + '"}\n', "not json\n", "[1,2]\n", '{"no":"type"}\n', "x".repeat(65)]) {
    const errors = [];
    const frames = [];
    const reader = createFrameReader({ maxBytes: 32, onFrame: (frame) => frames.push(frame), onError: (error) => errors.push(error.code) });
    reader.push(Buffer.from(input));
    reader.push(Buffer.from('{"t":"after"}\n'));
    assert.equal(errors.length, 1, input.slice(0, 20));
    assert.equal(frames.length, 0);
  }
  assert.equal(encodeFrame({ t: "big", text: "x".repeat(100) }, { maxBytes: 32 }), null);
  assert.equal(encodeFrame({ t: "ok" }), '{"t":"ok"}\n');
});

test("Station creates one user-only secret and reuses it", () => {
  const home = tempHome();
  assert.equal(readStationSecret({ baseDir: home }), null);
  const secret = readOrCreateStationSecret({ baseDir: home });
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.equal(readOrCreateStationSecret({ baseDir: home }), secret);
  assert.equal(readFileSync(stationSecretPath({ baseDir: home }), "utf8").trim(), secret);
  if (process.platform === "win32") {
    assert.match(stationPipeAddress({ baseDir: home }), /^\\\\\.\\pipe\\weft-station-[0-9a-f]{16}$/);
    assert.notEqual(stationPipeAddress({ baseDir: home }), stationPipeAddress({ baseDir: tempHome() }));
  } else {
    assert.equal(stationPipeAddress({ baseDir: home }), join(home, "station.sock"));
  }
});

test("an authenticated client is welcomed, exchanges frames and says bye on close", async () => {
  const s = await server();
  const received = [];
  const client = createStationPipeClient({
    address: s.pipe.address,
    readSecret: () => s.secret,
    hello: () => ({ sessionId: "abc", host: "app", cwd: "C:\\x", pid: 42, title: "T", version: "1", launchToken: "tok_0123456789abcdef" }),
    onMessage: (frame) => received.push(frame),
  });
  client.start();
  await waitFor(() => client.connected, "welcome");
  const session = s.sessions[0];
  assert.deepEqual(session.connection.hello, { sessionId: "abc", host: "app", cwd: "C:\\x", pid: 42, title: "T", launchToken: "tok_0123456789abcdef", version: "1" });
  assert.ok(client.send({ t: PIPE_FRAME.META, busy: true }));
  await waitFor(() => session.frames.length, "meta");
  assert.equal(session.frames[0].busy, true);
  session.connection.send({ t: PIPE_FRAME.PHONE, connected: true, visible: true });
  await waitFor(() => received.some((frame) => frame.t === PIPE_FRAME.PHONE), "phone frame");
  await client.close("normal");
  await waitFor(() => session.closed !== undefined, "close");
  assert.equal(session.closed, "normal");
});

test("a closed pipe without bye is reported as an abnormal end", async () => {
  const s = await server();
  const socket = netConnect(s.pipe.address);
  await new Promise((resolve) => socket.once("connect", resolve));
  socket.write(`${JSON.stringify({ t: "hello", secret: s.secret, sessionId: "x" })}\n`);
  await waitFor(() => s.sessions.length, "session");
  socket.destroy();
  await waitFor(() => s.sessions[0].closed !== undefined, "close");
  assert.equal(s.sessions[0].closed, null);
});

test("a bad or missing secret, a bad session id, or no hello at all closes the pipe", async () => {
  const s = await server({ helloTimeoutMs: 100 });
  const attempt = async (lines) => {
    const socket = netConnect(s.pipe.address);
    socket.on("error", () => {});
    await new Promise((resolve) => socket.once("connect", resolve));
    const closed = new Promise((resolve) => socket.once("close", resolve));
    for (const line of lines) socket.write(`${line}\n`);
    await closed;
  };
  await attempt([JSON.stringify({ t: "hello", secret: "f".repeat(64), sessionId: "x" })]);
  await attempt([JSON.stringify({ t: "hello", sessionId: "x" })]);
  await attempt([JSON.stringify({ t: "hello", secret: s.secret, sessionId: "bad id/with slash" })]);
  await attempt([JSON.stringify({ t: "meta", secret: s.secret, sessionId: "x" })]);
  await attempt([]);
  assert.equal(s.sessions.length, 0);
  assert.deepEqual(s.rejected, ["bad-hello", "bad-hello", "bad-hello", "bad-hello", "hello-timeout"]);
});

test("an oversize frame closes the connection", async () => {
  const s = await server({ maxBytes: 256 });
  const socket = netConnect(s.pipe.address);
  socket.on("error", () => {});
  socket.resume();
  await new Promise((resolve) => socket.once("connect", resolve));
  socket.write(`${JSON.stringify({ t: "hello", secret: s.secret, sessionId: "x" })}\n`);
  await waitFor(() => s.sessions.length, "session");
  const closed = new Promise((resolve) => socket.once("close", resolve));
  socket.write("x".repeat(300));
  await closed;
  assert.deepEqual(s.rejected, ["too-large"]);
});

test("the client redials with a doubling delay capped at the maximum, then connects when Station appears", async () => {
  const home = tempHome();
  const pipeAddress = address(home);
  const delays = [];
  let secret = null;
  const client = createStationPipeClient({
    address: pipeAddress,
    readSecret: () => secret,
    hello: () => ({ sessionId: "late" }),
    initialDelayMs: 5,
    maxDelayMs: 40,
    setTimer: (fn, ms) => {
      delays.push(ms);
      return setTimeout(fn, 1);
    },
  });
  cleanups.push(() => client.close());
  client.start();
  await waitFor(() => delays.length >= 6, "redials");
  assert.deepEqual(delays.slice(0, 6), [5, 10, 20, 40, 40, 40]);
  assert.equal(client.connected, false);

  // Station starts later and writes its secret: a later dial gets in.
  const pipeSecret = randomBytes(32).toString("hex");
  const connections = [];
  const pipe = await startStationPipeServer({
    address: pipeAddress,
    secret: pipeSecret,
    onSession: (connection) => {
      connections.push(connection);
      connection.send({ t: PIPE_FRAME.WELCOME, phoneConnected: false, visible: false });
    },
  });
  cleanups.push(() => pipe.close());
  secret = pipeSecret;
  await waitFor(() => client.connected, "connected after Station started");

  // Station restarts: the client notices, and its first redial waits only the initial delay.
  delays.length = 0;
  connections[0].close();
  await waitFor(() => delays.length >= 1, "redial after loss");
  assert.equal(delays[0], 5);
  await waitFor(() => connections.length === 2 && client.connected, "reconnected");
});
