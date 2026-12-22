// SPDX-License-Identifier: Apache-2.0
// ~/.weft/station-status.json: the running Station's latest status, written by Station on every
// status, session or lease change and read by `weft status`, `weft on`, `weft update` and
// Control Center. It holds no secrets: no keys, tokens or pairing material.
import { clearRegistry, readRegistry, writeRegistryAtomic, writeRegistryAtomicAsync } from "../weftHome.mjs";
import { resolveVersion } from "../version.mjs";

export const STATION_STATUS_FILE = "station-status.json";

const finiteOrNull = (value) => (Number.isFinite(value) ? value : null);
const stringOrNull = (value) => (typeof value === "string" ? value : null);
const countOrZero = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

function normalizeSessionEntry(entry) {
  if (!entry || typeof entry !== "object" || typeof entry.sessionId !== "string") return null;
  return {
    sessionId: entry.sessionId,
    title: stringOrNull(entry.title),
    cwd: stringOrNull(entry.cwd),
    visible: entry.visible === true,
    busy: typeof entry.busy === "boolean" ? entry.busy : null,
    pendingApprovals: countOrZero(entry.pendingApprovals),
    pendingForms: countOrZero(entry.pendingForms),
    connectedAt: finiteOrNull(entry.connectedAt),
    lastActivityAt: finiteOrNull(entry.lastActivityAt),
  };
}

/**
 * Atomically replace the status file. `pid`, `version` and `updatedAt` default to this process.
 * Returns false when the write failed; never throws.
 */
export function writeStationStatusFile(status = {}, { baseDir, now = Date.now } = {}) {
  return writeRegistryAtomic(STATION_STATUS_FILE, stationStatusRecord(status, now), { baseDir });
}

/** The same write without blocking the event loop: what the running Station uses. */
export function writeStationStatusFileAsync(status = {}, { baseDir, now = Date.now } = {}) {
  return writeRegistryAtomicAsync(STATION_STATUS_FILE, stationStatusRecord(status, now), { baseDir });
}

function stationStatusRecord({
  status, detail = null, since = Date.now(), transport = null,
  sessions = null, sessionList = null, phone = null, lease = null,
  pid = process.pid, version = resolveVersion(), startedAt = null,
} = {}, now) {
  return {
    status: stringOrNull(status),
    detail: stringOrNull(detail),
    since: finiteOrNull(since),
    transport: transport && typeof transport === "object" ? {
      kind: stringOrNull(transport.kind),
      state: stringOrNull(transport.state),
      url: stringOrNull(transport.url),
    } : null,
    sessions: { visible: countOrZero(sessions?.visible), hidden: countOrZero(sessions?.hidden) },
    ...(Array.isArray(sessionList) ? { sessionList: sessionList.map(normalizeSessionEntry).filter(Boolean) } : {}),
    ...(phone && typeof phone === "object" ? {
      phone: { connected: phone.connected === true, name: stringOrNull(phone.name), lastSeenAt: finiteOrNull(phone.lastSeenAt) },
    } : {}),
    lease: { active: lease?.active === true, until: finiteOrNull(lease?.until) },
    pid: Number.isSafeInteger(pid) ? pid : null,
    version: stringOrNull(version),
    startedAt: finiteOrNull(startedAt),
    updatedAt: now(),
  };
}

/** The parsed status file, or null when it is missing or unreadable. */
export function readStationStatusFile({ baseDir } = {}) {
  const value = readRegistry(STATION_STATUS_FILE, { baseDir });
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

export function clearStationStatusFile({ baseDir } = {}) {
  clearRegistry(STATION_STATUS_FILE, { baseDir });
}
