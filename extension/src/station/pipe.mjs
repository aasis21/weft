// SPDX-License-Identifier: Apache-2.0
//
// The local pipe between Station and every Copilot session on this laptop (LLD section 3).
//
//   address  Windows \\.\pipe\weft-station-<hash of user + Weft home>; POSIX ~/.weft/station.sock
//   auth     ~/.weft/station.secret: 32 random bytes (hex), user-only, created by Station. The
//            first frame of every connection must be a hello carrying it; anything else closes.
//   framing  newline-delimited JSON, at most PIPE_MAX_FRAME_BYTES per frame.
//
// Frames (t = type):
//   session -> Station  hello{secret, sessionId, host, cwd, pid, title, launchToken?, version}
//                       msg{m}  meta{title?, busy?, pendingApprovals?, pendingForms?, lastActivityAt?}
//                       visibility{visible}  bye{reason}
//   Station -> session  welcome{phoneConnected, visible}  phone{connected, visible}  msg{m}
//                       reload{whenIdle}  prompt{text}
//   local tool -> Station  control{secret, command, payload}  ->  result{ok, result | error}
// A pipe that closes without bye is an abnormal end (the session process died).
import { createConnection, createServer } from "node:net";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { userInfo } from "node:os";
import { isValidSessionId } from "@aasis21/weft-shared";
import { ensureWeftHome, restrictToCurrentUser, weftHome } from "../weftHome.mjs";
import { timeBlocking } from "../slowOperations.mjs";

export const PIPE_MAX_FRAME_BYTES = 1024 * 1024;
export const PIPE_HELLO_TIMEOUT_MS = 5_000;
export const PIPE_REDIAL_INITIAL_MS = 500;
export const PIPE_REDIAL_MAX_MS = 5_000;
// A reader that stops draining must not grow the writer's memory without bound.
const PIPE_MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
const SECRET_FILE = "station.secret";
const SOCKET_FILE = "station.sock";

export const PIPE_FRAME = Object.freeze({
  HELLO: "hello",
  WELCOME: "welcome",
  PHONE: "phone",
  MSG: "msg",
  META: "meta",
  VISIBILITY: "visibility",
  BYE: "bye",
  // Station -> session: reload the Weft extension (after `weft update`), optionally once idle.
  RELOAD: "reload",
  // Station -> session: run this prompt (the phone's first prompt for a session it started).
  PROMPT: "prompt",
  // Local tools (Control Center, `weft` CLI) -> Station: one authenticated request, one result.
  CONTROL: "control",
  RESULT: "result",
});

// ---------------------------------------------------------------------------------------------
// Address and secret

function currentUserName() {
  try {
    return userInfo().username;
  } catch {
    return process.env.USERNAME ?? process.env.USER ?? "";
  }
}

/** Where Station listens. One Station per user and Weft home. */
export function stationPipeAddress({ baseDir, platform = process.platform } = {}) {
  const home = weftHome(baseDir);
  if (platform === "win32") {
    const hash = createHash("sha256").update(`${currentUserName()}\n${home}`.toLowerCase()).digest("hex").slice(0, 16);
    return `\\\\.\\pipe\\weft-station-${hash}`;
  }
  return join(home, SOCKET_FILE);
}

export function stationSecretPath({ baseDir } = {}) {
  return join(weftHome(baseDir), SECRET_FILE);
}

/** The pipe secret, or null when Station has never created one. */
export function readStationSecret({ baseDir } = {}) {
  try {
    const value = readFileSync(stationSecretPath({ baseDir }), "utf8").trim();
    return /^[0-9a-f]{64}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

/** Station side: reuse the secret, or create a fresh user-only one. */
export function readOrCreateStationSecret({ baseDir } = {}) {
  const existing = readStationSecret({ baseDir });
  if (existing) return existing;
  ensureWeftHome(baseDir);
  const secret = randomBytes(32).toString("hex");
  const file = stationSecretPath({ baseDir });
  writeFileSync(file, `${secret}\n`, { mode: 0o600 });
  restrictToCurrentUser(file);
  return secret;
}

function secretsMatch(expected, provided) {
  if (typeof provided !== "string" || provided.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}

// ---------------------------------------------------------------------------------------------
// Framing

/**
 * Split a byte stream into JSON frames. Calls onFrame(object) per complete line; calls onError
 * (once) for an oversize line or invalid JSON, after which the reader ignores further input.
 */
export function createFrameReader({ onFrame, onError, maxBytes = PIPE_MAX_FRAME_BYTES }) {
  let pending = Buffer.alloc(0);
  let failed = false;
  const fail = (code) => {
    if (failed) return;
    failed = true;
    pending = Buffer.alloc(0);
    onError?.(Object.assign(new Error(`Invalid pipe frame: ${code}`), { code }));
  };
  return {
    push(chunk) {
      if (failed) return;
      pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
      let newline;
      while (!failed && (newline = pending.indexOf(10)) !== -1) {
        const line = pending.subarray(0, newline);
        pending = pending.subarray(newline + 1);
        if (line.length > maxBytes) return fail("too-large");
        if (line.length === 0) continue;
        let frame;
        try {
          frame = JSON.parse(line.toString("utf8"));
        } catch {
          return fail("invalid-json");
        }
        if (!frame || typeof frame !== "object" || Array.isArray(frame) || typeof frame.t !== "string") {
          return fail("invalid-frame");
        }
        onFrame(frame);
      }
      if (pending.length > maxBytes) fail("too-large");
    },
  };
}

/** Serialize one frame. Returns the line, or null when it exceeds the frame limit. */
export function encodeFrame(frame, { maxBytes = PIPE_MAX_FRAME_BYTES } = {}) {
  const text = JSON.stringify(frame);
  return Buffer.byteLength(text) > maxBytes ? null : `${text}\n`;
}

function writeFrame(socket, frame, maxBytes) {
  if (!socket || socket.destroyed || !socket.writable) return false;
  const line = encodeFrame(frame, { maxBytes });
  if (!line) return false;
  if (socket.writableLength > PIPE_MAX_BUFFERED_BYTES) {
    socket.destroy();
    return false;
  }
  socket.write(line);
  return true;
}

function validHello(frame, secret) {
  return frame?.t === PIPE_FRAME.HELLO && secretsMatch(secret, frame.secret) && isValidSessionId(frame.sessionId);
}

function sanitizeHello(frame) {
  const text = (value, max) => (typeof value === "string" ? value.slice(0, max) : "");
  return {
    sessionId: frame.sessionId,
    cwd: text(frame.cwd, 4096),
    pid: Number.isSafeInteger(frame.pid) && frame.pid > 0 ? frame.pid : null,
    title: text(frame.title, 200),
    launchToken: typeof frame.launchToken === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(frame.launchToken) ? frame.launchToken : null,
    version: text(frame.version, 64),
  };
}

// ---------------------------------------------------------------------------------------------
// Server (Station)

async function addressInUse(address) {
  return new Promise((resolve) => {
    const probe = createConnection(address);
    const done = (value) => {
      probe.removeAllListeners();
      probe.on("error", () => {});
      probe.destroy();
      resolve(value);
    };
    probe.once("connect", () => done(true));
    probe.once("error", () => done(false));
  });
}

/**
 * Listen for session dial-ins. `onSession(connection)` runs once per authenticated hello, where
 * connection = { hello, send(frame) -> bool, close(), onFrame(fn), onClose(fn(byeReason|null)) }.
 */
export async function startStationPipeServer({
  address = stationPipeAddress(),
  secret,
  onSession,
  onControl = null,
  helloTimeoutMs = PIPE_HELLO_TIMEOUT_MS,
  maxBytes = PIPE_MAX_FRAME_BYTES,
  onRejected = () => {},
  platform = process.platform,
}) {
  if (typeof secret !== "string" || !secret) throw new Error("Station pipe: secret is required");
  if (typeof onSession !== "function") throw new Error("Station pipe: onSession is required");
  const sockets = new Set();
  const server = createServer({ allowHalfOpen: false }, (socket) => {
    sockets.add(socket);
    let connection = null;
    let frameHandler = null;
    const closeHandlers = [];
    let byeReason = null;
    const reject = (reason) => {
      onRejected(reason);
      socket.destroy();
    };
    const helloTimer = setTimeout(() => reject("hello-timeout"), helloTimeoutMs);
    helloTimer.unref?.();
    const reader = createFrameReader({
      maxBytes,
      onError: (error) => reject(error.code),
      onFrame: (frame) => {
        if (!connection) {
          clearTimeout(helloTimer);
          if (frame?.t === PIPE_FRAME.CONTROL && secretsMatch(secret, frame.secret) && typeof frame.command === "string") {
            connection = { control: true };
            void Promise.resolve()
              .then(() => (onControl ? onControl(frame.command.slice(0, 64), frame.payload ?? null) : Promise.reject(new Error("unsupported"))))
              .then((result) => writeFrame(socket, { t: PIPE_FRAME.RESULT, ok: true, result: result ?? null }, maxBytes))
              .catch((error) => writeFrame(socket, {
                t: PIPE_FRAME.RESULT, ok: false,
                error: { code: typeof error?.code === "string" ? error.code : "failed", message: String(error?.message ?? error).slice(0, 300) },
              }, maxBytes))
              .finally(() => socket.end());
            return;
          }
          if (!validHello(frame, secret)) return reject("bad-hello");
          connection = {
            hello: sanitizeHello(frame),
            send: (out) => writeFrame(socket, out, maxBytes),
            close: () => socket.destroy(),
            onFrame: (fn) => { frameHandler = fn; },
            onClose: (fn) => { closeHandlers.push(fn); },
          };
          onSession(connection);
          return;
        }
        if (connection.control) return;
        if (frame.t === PIPE_FRAME.BYE) {
          byeReason = typeof frame.reason === "string" && frame.reason ? frame.reason.slice(0, 64) : "bye";
        }
        try {
          frameHandler?.(frame);
        } catch {
          // A handler failure must not take the pipe down.
        }
      },
    });
    // Parsing and routing a session's frames run synchronously: name them if they ever block the loop.
    socket.on("data", (chunk) => timeBlocking("pipe.data", () => reader.push(chunk)));
    socket.on("error", () => {});
    socket.on("close", () => {
      clearTimeout(helloTimer);
      sockets.delete(socket);
      if (!connection || connection.control) return;
      for (const fn of closeHandlers) {
        try {
          fn(byeReason);
        } catch {
          // isolate close handlers
        }
      }
    });
  });
  server.on("error", () => {});

  if (platform !== "win32") {
    if (await addressInUse(address)) {
      throw Object.assign(new Error("Another Station is already listening on this Weft home."), { code: "EADDRINUSE" });
    }
    try {
      rmSync(address, { force: true });
    } catch {
      // listen reports a real problem below
    }
  }
  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once("error", onError);
    server.listen(address, () => {
      server.removeListener("error", onError);
      resolve();
    });
  });
  if (platform !== "win32") restrictToCurrentUser(address, { platform });

  return {
    address,
    get connections() {
      return sockets.size;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
      if (platform !== "win32") {
        try {
          rmSync(address, { force: true });
        } catch {
          // best-effort
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Client (session)

/**
 * Dial Station and stay connected: redial 0.5 s doubling to 5 s, forever, silently. Each
 * connection sends `hello()` first (the secret is re-read every attempt, so a Station started later
 * is picked up). `onMessage(frame)` receives every Station frame; `onConnection(connected)` fires on
 * welcome (true) and on loss of an established connection (false).
 */
export function createStationPipeClient({
  baseDir,
  address = stationPipeAddress({ baseDir }),
  readSecret = () => readStationSecret({ baseDir }),
  hello,
  onMessage = () => {},
  onConnection = () => {},
  initialDelayMs = PIPE_REDIAL_INITIAL_MS,
  maxDelayMs = PIPE_REDIAL_MAX_MS,
  maxBytes = PIPE_MAX_FRAME_BYTES,
  connect = createConnection,
  setTimer = (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearTimer = (handle) => clearTimeout(handle),
}) {
  if (typeof hello !== "function") throw new Error("Station pipe client: hello() is required");
  let socket = null;
  let welcomed = false;
  let closed = false;
  let delayMs = initialDelayMs;
  let timer = null;
  let attempts = 0;

  function scheduleRedial() {
    if (closed || timer) return;
    const wait = delayMs;
    delayMs = Math.min(maxDelayMs, delayMs * 2);
    timer = setTimer(() => {
      timer = null;
      dial();
    }, wait);
  }

  function dial() {
    if (closed || socket) return;
    attempts += 1;
    const secret = readSecret();
    if (!secret) {
      scheduleRedial();
      return;
    }
    let current;
    try {
      current = connect(address);
    } catch {
      scheduleRedial();
      return;
    }
    socket = current;
    const reader = createFrameReader({
      maxBytes,
      onError: () => current.destroy(),
      onFrame: (frame) => {
        if (socket !== current) return;
        if (frame.t === PIPE_FRAME.WELCOME && !welcomed) {
          welcomed = true;
          delayMs = initialDelayMs;
          try {
            onConnection(true, frame);
          } catch {
            // isolate
          }
        }
        try {
          onMessage(frame);
        } catch {
          // isolate
        }
      },
    });
    current.on("connect", () => {
      if (socket !== current) return;
      writeFrame(current, { ...hello(), t: PIPE_FRAME.HELLO, secret }, maxBytes);
    });
    current.on("data", (chunk) => reader.push(chunk));
    current.on("error", () => {});
    current.on("close", () => {
      if (socket !== current) return;
      socket = null;
      const wasWelcomed = welcomed;
      welcomed = false;
      if (wasWelcomed) {
        try {
          onConnection(false, null);
        } catch {
          // isolate
        }
      }
      scheduleRedial();
    });
  }

  return {
    start() {
      if (closed) return;
      dial();
    },
    /** Send one frame now; false when not connected (nothing is queued). */
    send(frame) {
      if (!welcomed || !socket) return false;
      return writeFrame(socket, frame, maxBytes);
    },
    get connected() {
      return welcomed;
    },
    get attempts() {
      return attempts;
    },
    /** Say bye (when connected) and stop redialing. */
    async close(reason = "session_end") {
      if (closed) return;
      closed = true;
      if (timer) clearTimer(timer);
      timer = null;
      const current = socket;
      socket = null;
      if (!current) return;
      if (welcomed) writeFrame(current, { t: PIPE_FRAME.BYE, reason }, maxBytes);
      welcomed = false;
      await new Promise((resolve) => {
        const force = setTimeout(() => {
          current.destroy();
          resolve();
        }, 1_000);
        force.unref?.();
        current.once("close", () => {
          clearTimeout(force);
          resolve();
        });
        current.end();
      });
    },
  };
}

// ---------------------------------------------------------------------------------------------
// One-shot control requests (local tools)

/**
 * Ask the running Station one question (`status`, `pairing`, `traffic`, `sessions.reload`). Resolves
 * with its result, or null when no Station is listening; rejects with Station's error.
 */
export function requestStationControl(command, payload = null, {
  baseDir,
  address = stationPipeAddress({ baseDir }),
  secret = readStationSecret({ baseDir }),
  timeoutMs = 5_000,
  maxBytes = PIPE_MAX_FRAME_BYTES,
} = {}) {
  if (!secret) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = createConnection(address);
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, Object.assign(new Error("Station did not answer in time."), { code: "timeout" })), timeoutMs);
    timer.unref?.();
    const reader = createFrameReader({
      maxBytes,
      onError: (error) => finish(reject, error),
      onFrame: (frame) => {
        if (frame.t !== PIPE_FRAME.RESULT) return;
        if (frame.ok) finish(resolve, frame.result ?? null);
        else finish(reject, Object.assign(new Error(frame.error?.message ?? "Station request failed."), { code: frame.error?.code ?? "failed" }));
      },
    });
    socket.on("connect", () => {
      writeFrame(socket, { t: PIPE_FRAME.CONTROL, secret, command, payload }, maxBytes);
    });
    socket.on("data", (chunk) => reader.push(chunk));
    socket.on("error", (error) => {
      if (["ENOENT", "ECONNREFUSED", "EPIPE", "ECONNRESET"].includes(error?.code)) finish(resolve, null);
      else finish(reject, error);
    });
    socket.on("close", () => finish(resolve, null));
  });
}
