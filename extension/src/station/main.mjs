// SPDX-License-Identifier: Apache-2.0
//
// Station process entry (LLD section 2): load the pairing identity, build the network
// (network.mjs) for its channel, start Station (station.mjs), keep ~/.weft/station-status.json
// current, clean up leftovers of ended sessions, and stop cleanly.
import { readdir, rm, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { getOrCreatePersistedIdentity } from "../pairingIdentity.mjs";
import { appendStationLog } from "../stationLog.mjs";
import { timeAsync, timeBlocking } from "../slowOperations.mjs";
import { STREAM_STORE_DIRECTORY_NAME } from "../session/streamStore.mjs";
import { sweepStrandedTempFiles, weftHome } from "../weftHome.mjs";
import { createStationNetwork } from "./network.mjs";
import { createStation } from "./station.mjs";
import { migrateWeftConfig } from "./policy.mjs";
import { clearStationStatusFile, readStationStatusFile, writeStationStatusFileAsync } from "./statusFile.mjs";

export const ENDED_SESSION_RETENTION_MS = 24 * 60 * 60_000;
// Sessions redial within seconds of a Station start; sweep only after they had the chance.
const SWEEP_DELAY_MS = 30_000;
const STATUS_WRITE_DEBOUNCE_MS = 500;

/**
 * Delete catch-up files of sessions that ended more than `retentionMs` ago: files nobody wrote to
 * for that long and that belong to no connected session. Returns how many were removed.
 */
export async function sweepEndedSessionStreams({ baseDir, liveSessionIds = [], now = Date.now(), retentionMs = ENDED_SESSION_RETENTION_MS } = {}) {
  const directory = join(weftHome(baseDir), STREAM_STORE_DIRECTORY_NAME);
  const live = new Set(liveSessionIds.map((sessionId) => createHash("sha256").update(String(sessionId)).digest("hex")));
  let names;
  try {
    names = await readdir(directory);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    const match = /^([a-f0-9]{64})\.jsonl(?:\..+\.tmp)?$/.exec(name);
    if (!match || live.has(match[1])) continue;
    try {
      const info = await stat(join(directory, name));
      if (now - info.mtimeMs < retentionMs) continue;
      await rm(join(directory, name), { force: true });
      removed += 1;
    } catch {
      // in use or gone: the next start retries
    }
  }
  return removed;
}

/**
 * Run Station until stop() (or SIGINT/SIGTERM when `handleSignals`). Returns
 * { station, network, stop(), stopped: Promise<void> }. Each startup phase is logged as
 * `station.startup.stage phase=<name> durationMs=<phase> elapsedMs=<since start>`, so a slow start
 * shows which phase took the time; Station's own phases follow, then `station.ready startupMs=<n>`.
 */
export async function runStation({
  log = (event, fields = {}, level = "info") => appendStationLog(event, fields, { level }),
  baseDir,
  handleSignals = true,
  createNetwork = createStationNetwork,
  createStationCore = createStation,
  sweepDelayMs = SWEEP_DELAY_MS,
} = {}) {
  const startedAt = Date.now();
  let stageAt = startedAt;
  const stage = (phase) => {
    const at = Date.now();
    log("station.startup.stage", { phase, durationMs: at - stageAt, elapsedMs: at - startedAt });
    stageAt = at;
  };
  try {
    if (timeBlocking("station.config_migration", () => migrateWeftConfig({ baseDir }))) log("station.config_migrated", {});
  } catch (error) {
    log("station.config_migration_failed", { code: error?.code ?? error?.name ?? "Error" }, "warn");
  }
  stage("config");
  const identity = await timeAsync("station.identity", () => getOrCreatePersistedIdentity({ baseDir }));
  stage("identity");
  let station = null;
  let statusTimer = null;
  let statusWrite = null;
  let statusDirty = false;
  let stopping = null;
  let sweepTimer = null;

  function statusRecord() {
    const status = station.status();
    let url = null;
    try {
      url = network.descriptor()?.url ?? null;
    } catch {
      url = null;
    }
    return {
      status: status.status,
      detail: status.detail,
      since: status.since,
      transport: { kind: network.kind ?? null, state: status.status, url },
      sessions: status.sessions,
      sessionList: status.sessionList,
      phone: status.phone,
      lease: status.lease,
      startedAt,
    };
  }
  // One write at a time, off the event loop; a change during a write is written right after it.
  function writeStatus() {
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = null;
    if (!station) return Promise.resolve();
    if (statusWrite) {
      statusDirty = true;
      return statusWrite;
    }
    statusWrite = (async () => {
      do {
        statusDirty = false;
        const record = statusRecord();
        await timeAsync("station.status_write", () => writeStationStatusFileAsync(record, { baseDir }));
      } while (statusDirty && !stopping);
    })().finally(() => { statusWrite = null; });
    return statusWrite;
  }
  function scheduleStatus() {
    if (statusTimer || stopping) return;
    statusTimer = setTimeout(() => { void writeStatus(); }, STATUS_WRITE_DEBOUNCE_MS);
    statusTimer.unref?.();
  }

  // Sessions of the previous run redial after a restart; the phone's first snapshot waits for them.
  const previous = timeBlocking("station.status_read", () => readStationStatusFile({ baseDir }));
  const previousSessionIds = Array.isArray(previous?.sessionList) ? previous.sessionList.map((session) => session.sessionId) : null;
  stage("previous_status");
  const network = createNetwork({ channelId: identity.channelId, log, baseDir });
  stage("network_create");
  station = createStationCore({
    network, log, baseDir, identity, previousSessionIds, onChange: scheduleStatus, startedAt, onStartupStage: stage,
  });
  stage("station_create");

  let resolveStopped;
  const stopped = new Promise((resolve) => { resolveStopped = resolve; });
  const onSignal = () => { void stop(); };

  async function stop() {
    stopping ??= (async () => {
      if (statusTimer) clearTimeout(statusTimer);
      statusTimer = null;
      clearTimeout(sweepTimer);
      if (handleSignals) {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
      }
      log("station.stopping", {});
      await station.stop().catch((error) => log("station.stop_failed", { error: error?.name ?? "Error" }, "error"));
      await network.stop().catch((error) => log("network.stop_failed", { error: error?.name ?? "Error" }, "error"));
      await statusWrite?.catch(() => {});
      clearStationStatusFile({ baseDir });
      log("station.stopped", {});
      resolveStopped();
    })();
    return stopping;
  }

  await network.start();
  stage("network_start");
  await station.start();
  await writeStatus();
  stage("status_write");
  if (handleSignals) {
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }

  const swept = timeBlocking("station.temp_sweep", () => sweepStrandedTempFiles({ baseDir }));
  if (swept) log("station.temp_files_swept", { count: swept });
  sweepTimer = setTimeout(() => {
    const live = station.status().sessionList.map((session) => session.sessionId);
    void sweepEndedSessionStreams({ baseDir, liveSessionIds: live }).then((count) => {
      if (count) log("station.ended_streams_swept", { count });
    });
  }, sweepDelayMs);
  sweepTimer.unref?.();

  return { station, network, stop, stopped };
}
