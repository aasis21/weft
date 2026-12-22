// SPDX-License-Identifier: Apache-2.0
// Blocking calls on a worker thread, so Station's event loop keeps running when Windows stalls
// inside os.networkInterfaces() during a network change, or Copilot's SQLite session store is slow.
//
// A runner owns at most one worker: started on first use, referenced only while a call is pending
// (so it never keeps a process alive on its own) and ended after `idleMs` without calls. A call
// that takes longer than `timeoutMs` is rejected with code ETIMEDOUT and its worker is ended.
// Until that thread has really exited (a native call cannot be interrupted), further calls are
// rejected at once with EUNAVAILABLE, so a hung call never piles up threads or callers.
//
// `handler(request)` runs inside the worker from its source text: it must be self-contained
// (no closures over module variables) and load built-ins with process.getBuiltinModule().
import { Worker } from "node:worker_threads";

function workerSource(handler) {
  return `const { parentPort } = process.getBuiltinModule("node:worker_threads");
const handler = (${handler.toString()});
parentPort.on("message", async ({ id, request }) => {
  try {
    parentPort.postMessage({ id, ok: true, value: await handler(request) });
  } catch (error) {
    parentPort.postMessage({ id, ok: false, error: {
      name: String(error?.name ?? "Error"), code: error?.code == null ? null : String(error.code), message: String(error?.message ?? error),
    } });
  }
});
`;
}

const runnerError = (code, message) => Object.assign(new Error(message), { code });

export function createOffThreadRunner({ name, handler, timeoutMs = 5_000, idleMs = 60_000 }) {
  const defaults = { handler, timeoutMs };
  let settings = { ...defaults };
  let worker = null;
  let abandoned = null;
  let idleTimer = null;
  let nextId = 1;
  const pending = new Map();

  function rejectPendingOf(target, error) {
    for (const [id, entry] of pending) {
      if (entry.worker !== target) continue;
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(error);
    }
  }

  function settled() {
    if (pending.size) return;
    worker?.unref();
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!pending.size && worker) end(worker);
    }, idleMs);
    idleTimer.unref?.();
  }

  function end(target) {
    if (worker === target) worker = null;
    rejectPendingOf(target, runnerError("EUNAVAILABLE", `${name} was stopped.`));
    void target.terminate().catch(() => {});
  }

  function start() {
    const created = new Worker(workerSource(settings.handler), { eval: true, execArgv: [] });
    created.unref();
    created.on("message", (message) => {
      const entry = pending.get(message?.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.ok) entry.resolve(message.value);
      else entry.reject(Object.assign(new Error(message.error?.message ?? `${name} failed.`),
        { name: message.error?.name ?? "Error", ...(message.error?.code ? { code: message.error.code } : {}) }));
      settled();
    });
    created.on("error", (error) => {
      if (worker === created) worker = null;
      rejectPendingOf(created, Object.assign(runnerError("EWORKER", `${name} failed.`), { cause: error }));
      settled();
    });
    created.on("exit", () => {
      if (worker === created) worker = null;
      if (abandoned === created) abandoned = null;
      rejectPendingOf(created, runnerError("EUNAVAILABLE", `${name} stopped.`));
    });
    return created;
  }

  function call(request) {
    if (abandoned) return Promise.reject(runnerError("EUNAVAILABLE", `${name} is still blocked by an earlier call.`));
    clearTimeout(idleTimer);
    idleTimer = null;
    try {
      worker ??= start();
    } catch (error) {
      return Promise.reject(Object.assign(runnerError("EWORKER", `${name} could not start.`), { cause: error }));
    }
    const target = worker;
    const id = nextId++;
    target.ref();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(runnerError("ETIMEDOUT", `${name} did not answer within ${settings.timeoutMs} ms.`));
        abandoned = target;
        end(target);
        settled();
      }, settings.timeoutMs);
      pending.set(id, { resolve, reject, timer, worker: target });
      target.postMessage({ id, request });
    });
  }

  return {
    call,
    /** End the worker; pending calls are rejected. The next call starts a fresh one. */
    stop() {
      clearTimeout(idleTimer);
      idleTimer = null;
      if (worker) end(worker);
    },
    /** Replace the handler or timeout (tests); no argument restores the defaults. */
    configure({ handler: nextHandler, timeoutMs: nextTimeoutMs } = {}) {
      settings = { handler: nextHandler ?? defaults.handler, timeoutMs: nextTimeoutMs ?? defaults.timeoutMs };
      abandoned = null;
      if (worker) end(worker);
    },
  };
}
