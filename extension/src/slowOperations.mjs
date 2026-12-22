// SPDX-License-Identifier: Apache-2.0
// Timing for the calls that can stall Station: synchronous file, process, SQLite and network
// calls, and the awaited network and CLI steps. A call over its threshold logs one
// `station.slow_operation name=<op> ms=<n> sync=<bool>` warning; faster calls log nothing.
// The event-loop watchdog asks which wrapped call most plausibly blocked the loop
// (blockingOperationSince) and names it in its lag and stall lines.
import { appendStationLog } from "./stationLog.mjs";

export const SLOW_OPERATION_THRESHOLD_MS = 500;

const defaultSink = (fields) => appendStationLog("station.slow_operation", fields, { level: "warn" });
let sink = defaultSink;
// The most recently started wrapped call, and the slowest synchronous call since the watchdog last asked.
let latest = null;
let slowestSync = null;

/** Route slow-operation lines elsewhere (tests); returns a function that restores the previous sink. */
export function setSlowOperationSink(next) {
  const previous = sink;
  sink = typeof next === "function" ? next : defaultSink;
  return () => { sink = previous; };
}

function begin(name, sync) {
  const record = { name, sync, startedAt: Date.now(), endedAt: null };
  latest = record;
  return record;
}

function end(record, { thresholdMs, ok, error, log }) {
  record.endedAt = Date.now();
  const ms = record.endedAt - record.startedAt;
  if (record.sync && (!slowestSync || ms >= slowestSync.endedAt - slowestSync.startedAt)) slowestSync = record;
  if (ms <= thresholdMs) return;
  const fields = { name: record.name, ms, sync: record.sync, ...(ok ? {} : { ok: false, error }) };
  try {
    (log ?? sink)(fields);
  } catch {
    // Diagnostics never break the caller.
  }
}

const errorCode = (error) => String(error?.code ?? error?.name ?? "Error");

/** Run a synchronous call and log it when it took longer than `thresholdMs`. Returns its result. */
export function timeBlocking(name, fn, { thresholdMs = SLOW_OPERATION_THRESHOLD_MS, log } = {}) {
  const record = begin(name, true);
  try {
    const result = fn();
    end(record, { thresholdMs, ok: true, log });
    return result;
  } catch (error) {
    end(record, { thresholdMs, ok: false, error: errorCode(error), log });
    throw error;
  }
}

/** Await an asynchronous call and log it when it took longer than `thresholdMs`. */
export async function timeAsync(name, fn, { thresholdMs = SLOW_OPERATION_THRESHOLD_MS, log } = {}) {
  const record = begin(name, false);
  try {
    const result = await fn();
    end(record, { thresholdMs, ok: true, log });
    return result;
  } catch (error) {
    end(record, { thresholdMs, ok: false, error: errorCode(error), log });
    throw error;
  }
}

/**
 * The wrapped call most likely behind an event-loop lag noticed at `now`: the slowest synchronous
 * call since the previous question, else the most recently started call. Resets the slowest record.
 * Returns `{ name, ms }`, or null when nothing was wrapped yet.
 */
export function blockingOperationSince(now = Date.now()) {
  const record = slowestSync ?? latest;
  slowestSync = null;
  if (!record) return null;
  return { name: record.name, ms: (record.endedAt ?? now) - record.startedAt };
}
