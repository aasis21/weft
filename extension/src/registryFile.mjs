// SPDX-License-Identifier: Apache-2.0
//
// Generic helper for small JSON "is this shared resource still alive" registry files under
// ~/.weft (see projects.mjs's weftHome()). Used by devtunnel.mjs (shared relay/tunnel discovery)
// and station.mjs (live device-connection bookkeeping) — this file knows nothing about either;
// it just reads/writes JSON atomically and answers "is this pid still running", cross-platform.
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { weftHome } from "./projects.mjs";

/** Read and JSON-parse a registry file under ~/.weft. Returns null if missing/corrupt. */
export function readRegistry(fileName, { baseDir } = {}) {
  const file = join(weftHome(baseDir), fileName);
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Atomically write a registry file under ~/.weft (tmp file + rename, same pattern as
 * deviceIdentity.mjs) so a reader never observes a half-written file. Best-effort: a failed write
 * only means the resource isn't discoverable by OTHER processes, not that the caller's own
 * in-memory state is invalid.
 */
export function writeRegistryAtomic(fileName, data, { baseDir } = {}) {
  const dir = weftHome(baseDir);
  const file = join(dir, fileName);
  let tmp = null;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    tmp = join(dir, `.${fileName}.${process.pid}.${randomUUID()}.tmp`);
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // best-effort on Windows.
    }
    renameSync(tmp, file);
    return true;
  } catch {
    // A failed rename (Windows: the target is open in another process) must not strand the
    // temporary copy; thousands of these once accumulated in ~/.weft.
    if (tmp) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // best-effort
      }
    }
    return false;
  }
}

/** `.<file>.<pid>.<uuid>.tmp`: the temporary copies Weft's atomic writers create in ~/.weft. */
const STRANDED_TEMP_FILE = /^\..+\.\d+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i;
export const STRANDED_TEMP_MIN_AGE_MS = 60 * 60_000;

/**
 * Delete atomic-write temporaries stranded in ~/.weft by failed renames. Only files old enough
 * that no writer can still be about to rename them. Returns how many were removed; never throws.
 */
export function sweepStrandedTempFiles({ baseDir, now = Date.now(), minAgeMs = STRANDED_TEMP_MIN_AGE_MS } = {}) {
  const dir = weftHome(baseDir);
  let removed = 0;
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!STRANDED_TEMP_FILE.test(name)) continue;
    const path = join(dir, name);
    try {
      const info = statSync(path);
      if (!info.isFile() || now - info.mtimeMs < minAgeMs) continue;
      rmSync(path, { force: true });
      removed += 1;
    } catch {
      // Gone already, or in use: leave it for the next sweep.
    }
  }
  return removed;
}

/** Best-effort delete of a registry file under ~/.weft. Never throws. */
export function clearRegistry(fileName, { baseDir } = {}) {
  const file = join(weftHome(baseDir), fileName);
  try {
    rmSync(file, { force: true });
  } catch {
    // best-effort
  }
}

/**
 * Cross-platform "is this pid still running" check. Signal 0 sends nothing — on POSIX and
 * Windows alike it only probes existence/permission, never actually terminates or interrupts
 * the target process.
 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but we lack permission to signal it — still "alive" for our
    // purposes (we only care about existence, not signalability).
    return err?.code === "EPERM";
  }
}
