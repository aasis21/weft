// SPDX-License-Identifier: Apache-2.0
//
// The Weft home directory (~/.weft, or WEFT_HOME) and its small private files: atomic JSON
// writes, best-effort reads, stranded temporary-file cleanup, user-only permissions, and the
// cross-platform "is this pid still running" probe used by registry-style files.
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

export function weftHome(baseDir = process.env.WEFT_HOME) {
  return baseDir || join(homedir(), ".weft");
}

/** Create ~/.weft (or baseDir) with user-only permissions and return its path. */
export function ensureWeftHome(baseDir) {
  const dir = weftHome(baseDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // chmod is best-effort on Windows.
  }
  return dir;
}

/**
 * Restrict a file to the current user. POSIX: mode 0600. Windows: remove inherited ACEs and grant
 * only the current user full control (icacls). Best effort; returns whether it was applied.
 */
export function restrictToCurrentUser(file, { platform = process.platform, run = execFileSync } = {}) {
  try {
    chmodSync(file, 0o600);
  } catch {
    // best-effort on Windows.
  }
  if (platform !== "win32") return true;
  const user = process.env.USERDOMAIN && process.env.USERNAME
    ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME;
  if (!user) return false;
  try {
    run("icacls", [file, "/inheritance:r", "/grant:r", `${user}:F`], { windowsHide: true, stdio: "ignore", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

/** Read and JSON-parse a registry file under ~/.weft. Returns null if missing/corrupt. */
export function readRegistry(fileName, { baseDir } = {}) {
  try {
    return JSON.parse(readFileSync(join(weftHome(baseDir), fileName), "utf8"));
  } catch {
    return null;
  }
}

/**
 * Atomically write a JSON file under ~/.weft (temporary file + rename) so a reader never observes
 * a half-written file. Never throws: returns false when the write failed.
 */
export function writeRegistryAtomic(fileName, data, { baseDir, pretty = false } = {}) {
  const dir = weftHome(baseDir);
  const file = join(dir, fileName);
  let tmp = null;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    tmp = join(dir, `.${fileName}.${process.pid}.${randomUUID()}.tmp`);
    writeFileSync(tmp, pretty ? `${JSON.stringify(data, null, 2)}\n` : JSON.stringify(data), { mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // best-effort on Windows.
    }
    renameSync(tmp, file);
    return true;
  } catch {
    // A failed rename (Windows: the target is open in another process) must not strand the copy.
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

/** The same atomic write without blocking the event loop (Station's status file). Never throws. */
export async function writeRegistryAtomicAsync(fileName, data, { baseDir, pretty = false } = {}) {
  const dir = weftHome(baseDir);
  const tmp = join(dir, `.${fileName}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(tmp, pretty ? `${JSON.stringify(data, null, 2)}\n` : JSON.stringify(data), { mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => {});
    await rename(tmp, join(dir, fileName));
    return true;
  } catch {
    await rm(tmp, { force: true }).catch(() => {});
    return false;
  }
}

/** Best-effort delete of a registry file under ~/.weft. Never throws. */
export function clearRegistry(fileName, { baseDir } = {}) {
  try {
    rmSync(join(weftHome(baseDir), fileName), { force: true });
  } catch {
    // best-effort
  }
}

/** `.<file>.<pid>.<uuid>.tmp`: the temporary copies Weft's atomic writers create in ~/.weft. */
const STRANDED_TEMP_FILE = /^\..+\.\d+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/i;
export const STRANDED_TEMP_MIN_AGE_MS = 60 * 60_000;

/**
 * Delete atomic-write temporaries stranded in ~/.weft by failed renames, only when old enough that
 * no writer can still be about to rename them. Returns how many were removed; never throws.
 */
export function sweepStrandedTempFiles({ baseDir, now = Date.now(), minAgeMs = STRANDED_TEMP_MIN_AGE_MS } = {}) {
  const dir = weftHome(baseDir);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  let removed = 0;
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

/**
 * Cross-platform "is this pid still running" check. Signal 0 only probes existence/permission.
 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}
