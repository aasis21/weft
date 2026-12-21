// SPDX-License-Identifier: Apache-2.0
//
// The local management API behind Control Center and the `weft` CLI's management commands. Station
// is the source of truth for anything live: its status file (station-status.json) for state and
// sessions, and one-shot pipe requests (pipe.mjs requestStationControl) for pairing, traffic and
// reloads. Configuration lives in ~/.weft/weft.config.json: transport, device and diagnostics
// settings (transportConfig.mjs) and the phone access policy (station/policy.mjs).
import { open, mkdir, readFile, unlink } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { basename, join, resolve, isAbsolute } from "node:path";
import { hostname } from "node:os";
import { randomUUID, createHash } from "node:crypto";
import QRCode from "qrcode";
import { pairingQrText } from "./pairingLink.mjs";
import {
  loadTransportConfig, loadDeviceName, saveManagementSettings,
  loadSupabaseCredentials, isDiagnosticLoggingEnabled,
} from "./transportConfig.mjs";
import { rotatePersistedIdentity, readSavedPairing } from "./pairingIdentity.mjs";
import {
  startStation, stopStation, readStationService, readStationRestarts, readStationFailure, stationInstallId, describeExitCode,
} from "./station/lifecycle.mjs";
import { readStationStatusFile } from "./station/statusFile.mjs";
import { requestStationControl } from "./station/pipe.mjs";
import { launchCopilotSession, createLaunchToken } from "./station/launcher.mjs";
import { loadPhoneAccess, savePhoneAccess, setSessionVisibility, folderSummaries, pathKey, PolicyError } from "./station/policy.mjs";
import { readDevTunnelAuthentication } from "./devtunnel.mjs";
import { isPidAlive, weftHome } from "./weftHome.mjs";
import { resolveVersion } from "./version.mjs";
import { readStationDiagnostics, appendStationLog } from "./stationLog.mjs";

export class ManagementError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const actions = {
  "station.start": ["reason"],
  "station.stop": ["confirmed"],
  "station.restart": ["confirmed"],
  "access.folder.add": ["path", "name", "makeDefault", "start", "files", "confirmed"],
  "access.folder.remove": ["folder", "confirmed"],
  "access.folder.default": ["folder"],
  "access.save": ["phoneAccess", "confirmed", "expectedRevision"],
  "settings.save": ["deviceName", "loggingEnabled", "transport", "confirmed", "expectedRevision"],
  "pairing.replace": ["confirmed"],
  "session.show": ["sessionId"],
  "session.hide": ["sessionId"],
  "session.start": ["folderName", "name", "mode", "confirmed"],
  "sessions.reloadAll": ["confirmed", "source", "installedVersion"],
};
const CONFIRMED_ACTIONS = ["station.stop", "station.restart", "access.folder.remove", "pairing.replace", "sessions.reloadAll"];
const OPTIONAL_NAME_ACTIONS = ["session.start", "access.folder.add"];

export function validateManagementAction(action, payload) {
  if (!Object.hasOwn(actions, action)) throw new ManagementError("invalid-action", "This management action is not supported.");
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      Object.keys(payload).some((key) => !actions[action].includes(key))) {
    throw new ManagementError("invalid-input", "Invalid management request fields.");
  }
  for (const key of ["name", "path", "folder", "folderName", "sessionId"]) {
    if (OPTIONAL_NAME_ACTIONS.includes(action) && key === "name" && payload.name === undefined) continue;
    if (actions[action].includes(key) && (typeof payload[key] !== "string" ||
        !payload[key].trim() || payload[key].length > (key === "path" || key === "folder" ? 2048 : 256) || /[\0\r\n]/.test(payload[key]))) {
      throw new ManagementError("invalid-input", `A valid ${key} is required.`);
    }
  }
  if (action === "access.folder.add" && !isAbsolute(payload.path)) throw new ManagementError("invalid-input", "Use an absolute folder path.");
  for (const key of ["makeDefault", "start", "files"]) {
    if (payload[key] !== undefined && typeof payload[key] !== "boolean") throw new ManagementError("invalid-input", `Invalid ${key} selection.`);
  }
  if (payload.confirmed !== undefined && typeof payload.confirmed !== "boolean") throw new ManagementError("invalid-input", "Invalid confirmation.");
  if (payload.reason !== undefined && !["start", "update", "control-center"].includes(payload.reason)) throw new ManagementError("invalid-input", "Invalid start reason.");
  if (payload.source !== undefined && payload.source !== "update") throw new ManagementError("invalid-input", "Invalid reload source.");
  if (payload.installedVersion !== undefined && (typeof payload.installedVersion !== "string" || !/^\d+\.\d+\.\d+[\w.+-]{0,40}$/.test(payload.installedVersion))) {
    throw new ManagementError("invalid-input", "Invalid installed version.");
  }
  if (payload.mode !== undefined && !["ask", "allow-all"].includes(payload.mode)) throw new ManagementError("invalid-input", "Invalid session permission mode.");
  if (action === "access.save" && (!payload.phoneAccess || typeof payload.phoneAccess !== "object" || Array.isArray(payload.phoneAccess))) {
    throw new ManagementError("invalid-input", "Phone access settings are required.");
  }
  if (action === "session.start" && payload.mode === "allow-all" && payload.confirmed !== true) {
    throw new ManagementError("confirmation-required", "Confirm launching Copilot with Allow all permissions.");
  }
  if (CONFIRMED_ACTIONS.includes(action) && payload.confirmed !== true) {
    throw new ManagementError("confirmation-required", "Confirm the action and its impact before continuing.");
  }
}

export async function withManagementLock(baseDir, run, { timeoutMs = 200_000 } = {}) {
  await mkdir(baseDir, { recursive: true, mode: 0o700 });
  const path = join(baseDir, "management.lock");
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  let handle;
  while (!handle) {
    try {
      handle = await open(path, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, token }));
      } catch (error) {
        await handle.close();
        await unlink(path);
        throw error;
      }
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      // Never reclaim locks automatically: deleting is not an atomic compare-and-swap.
      let owner;
      try {
        owner = JSON.parse(await readFile(path, "utf8"));
      } catch (failure) {
        if (failure.code === "ENOENT") continue;
        if (!(failure instanceof SyntaxError)) throw failure;
        if (Date.now() >= deadline) throw new ManagementError("invalid-lock", "The management lock is incomplete or corrupt. Inspect it before retrying.");
      }
      if (owner?.pid && !isPidAlive(owner.pid)) {
        throw new ManagementError("interrupted-operation", "A previous management process stopped unexpectedly. Inspect management.lock in the Weft data folder before removing that stale lock.");
      }
      if (Date.now() >= deadline) throw new ManagementError("operation-busy", "Another Weft management operation is still running. Check its status before retrying.");
      await sleep(100);
    }
  }
  try {
    return await run();
  } finally {
    await handle.close();
    const owner = JSON.parse(await readFile(path, "utf8"));
    if (owner.token !== token) throw new ManagementError("ownership-changed", "Management lock ownership changed.");
    await unlink(path);
  }
}

const revisionOf = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function safeOrigin(value) {
  try {
    const url = new URL(value);
    return ["https:", "http:", "wss:", "ws:"].includes(url.protocol) ? url.origin : null;
  } catch {
    return null;
  }
}

export function createManagement({
  baseDir = weftHome(), cliPath, platform = process.platform,
  lifecycle = { start: startStation, stop: stopStation, read: readStationService },
  readStatus = readStationStatusFile,
  control = (command, payload, options) => requestStationControl(command, payload, options),
  launchSession = launchCopilotSession,
  authentication = readDevTunnelAuthentication,
  serviceProbeTimeoutMs = 4_000,
} = {}) {
  baseDir = resolve(baseDir);
  const options = { baseDir, cliPath };
  const settings = () => ({
    transport: loadTransportConfig(options),
    deviceName: loadDeviceName(options),
    loggingEnabled: isDiagnosticLoggingEnabled(options),
  });
  const phoneAccess = () => loadPhoneAccess(options);
  const startFolders = () => folderSummaries(phoneAccess()).filter((folder) => folder.start);

  /** Station's status file, only when the process that wrote it still runs. */
  function liveStatus() {
    const status = readStatus({ baseDir });
    return status && isPidAlive(status.pid) ? status : null;
  }

  // Service-manager probes (Task Scheduler, launchd) can take seconds: run one at a time, wait a
  // bounded time, and fall back to the last answer while a probe is still running.
  let serviceProbe = null;
  let lastService = null;
  async function service() {
    serviceProbe ??= Promise.resolve().then(() => lifecycle.read(options))
      .then((value) => { lastService = value; return value; })
      .finally(() => { serviceProbe = null; });
    serviceProbe.catch(() => {});
    let timer;
    const timeout = new Promise((done) => { timer = setTimeout(() => done(null), serviceProbeTimeoutMs); });
    try {
      return (await Promise.race([serviceProbe, timeout])) ?? lastService;
    } catch {
      return lastService;
    } finally {
      clearTimeout(timer);
    }
  }

  async function stationState() {
    const live = liveStatus();
    const registration = await service();
    const restarts = readStationRestarts(options);
    const failure = readStationFailure(options);
    const savedPairing = readSavedPairing(options);
    const state = live ? "running" : registration?.state === "Running" ? "starting" : "stopped";
    return {
      state,
      status: live?.status ?? null,
      detail: live?.detail ?? null,
      since: live?.since ?? null,
      pid: live?.pid ?? null,
      version: live?.version ?? null,
      startedAt: live?.startedAt ?? null,
      updatedAt: live?.updatedAt ?? null,
      transport: live?.transport ?? null,
      sessions: live?.sessions ?? { visible: 0, hidden: 0 },
      phone: live?.phone ?? null,
      lease: live?.lease ?? null,
      paired: savedPairing.paired,
      savedPairing,
      service: registration ? {
        state: registration.state, autostart: registration.autostart ?? null, taskName: registration.taskName ?? null,
        installId: registration.installId ?? null,
      } : null,
      restarts: restarts ? { ...restarts, lastExitReason: describeExitCode(restarts.lastExitCode) } : null,
      failure: failure ?? null,
      supported: ["win32", "darwin"].includes(platform),
    };
  }

  let authPending = null;
  let authValue = null;
  async function auth(force = false) {
    if (!force && authValue && Date.now() - authValue.checkedAt < 60_000) return authValue;
    authPending ??= authentication().then((value) => {
      authValue = value;
      return value;
    }).finally(() => { authPending = null; });
    return authPending;
  }
  // Status never waits on the Dev Tunnel CLI: return the last result and refresh in the background.
  function cachedAuth() {
    if (!authValue || Date.now() - authValue.checkedAt >= 60_000) void auth().catch(() => {});
    return authValue ?? { state: "checking", provider: null, account: null, checkedAt: null, message: "Checking Dev Tunnel sign-in in the background." };
  }

  async function readState() {
    const warnings = [];
    const currentSettings = settings();
    let access;
    let accessError = null;
    try {
      access = phoneAccess();
    } catch (error) {
      access = null;
      accessError = error.message;
      warnings.push(error.message);
    }
    const station = await stationState();
    const kind = currentSettings.transport?.kind ?? null;
    const credentials = kind === "supabase" ? loadSupabaseCredentials(options) : null;
    const connection = {
      kind,
      configured: kind === "supabase" ? Boolean(credentials?.url && credentials?.anonKey) : kind === "devtunnel",
      endpoint: safeOrigin(station.transport?.url ?? (kind === "supabase" ? credentials?.url : null)),
      auth: kind === "devtunnel" ? cachedAuth() : null,
      restartNeeded: Boolean(station.transport?.kind && kind && station.transport.kind !== kind),
    };
    if (connection.restartNeeded) warnings.push("Station runs a different connection than the one configured. Restart Station to apply it.");
    if (access && !access.folders.length) warnings.push("No folders are shared with the phone yet. Add one under Phone access.");
    const live = liveStatus();
    return {
      version: resolveVersion(),
      installId: stationInstallId({ cliPath }),
      checkedAt: Date.now(),
      platform,
      deviceName: loadDeviceName(options) ?? hostname(),
      station,
      connection,
      sessions: Array.isArray(live?.sessionList) ? live.sessionList : [],
      phoneAccess: access,
      phoneAccessRevision: access ? revisionOf(access) : null,
      phoneAccessError: accessError,
      settings: currentSettings,
      settingsRevision: revisionOf(currentSettings),
      warnings,
    };
  }

  /** Index of the folder named `nameOrPath`, else of the folder at that path. */
  function findFolder(folders, nameOrPath) {
    const wanted = nameOrPath.trim();
    const named = folders.flatMap((folder, index) => (folder.name === wanted ? [index] : []));
    if (named.length > 1) throw new ManagementError("ambiguous-folder", `Several folders are named ${wanted}. Use the folder path instead.`);
    if (named.length === 1) return named[0];
    const index = folders.findIndex((folder) => pathKey(folder.path) === pathKey(resolve(wanted)));
    if (index < 0) throw new ManagementError("unknown-folder", `No phone access folder is named or located at ${wanted}. Run \`weft access\` to list them.`);
    return index;
  }

  function addFolder({ path: rawPath, name: rawName, makeDefault = false, start = true, files = true, confirmed }, { trustedCli }) {
    const path = resolve(rawPath);
    if (!existsSync(path) || !statSync(path).isDirectory()) throw new ManagementError("invalid-input", `Folder is not an existing directory: ${path}`);
    const name = rawName?.trim() || basename(path) || path;
    const current = phoneAccess().folders;
    const existing = current.find((folder) => pathKey(folder.path) === pathKey(path));
    const clash = current.find((folder) => folder !== existing && folder.name === name);
    if (clash) throw new ManagementError("invalid-input", `Another folder is already named ${name} (${clash.path}). Choose a different name with --name.`);
    if (files && !existing?.files && !trustedCli && confirmed !== true) {
      throw new ManagementError("confirmation-required", "Confirm sharing this folder's files with the phone.");
    }
    editFolders((folders) => {
      const index = folders.findIndex((folder) => pathKey(folder.path) === pathKey(path));
      const folder = { ...(index >= 0 ? folders[index] : {}), path, name, start, files };
      if (index >= 0) folders.splice(index, 1, folder);
      else folders.push(folder);
      if (makeDefault) for (const item of folders) item.default = item === folder;
      return folders;
    });
    return folderSummaries(phoneAccess()).find((folder) => pathKey(folder.path) === pathKey(path));
  }

  function editFolders(edit) {
    const current = phoneAccess();
    const next = edit(current.folders.map((folder) => ({ ...folder })));
    try {
      return savePhoneAccess({ ...current, folders: next }, options);
    } catch (error) {
      throw new ManagementError("invalid-policy", error.message);
    }
  }

  async function execute(action, payload = {}, { trustedCli = false, operationId, onProgress } = {}) {
    validateManagementAction(action, payload);
    const started = Date.now();
    const operation = createHash("sha256").update(operationId ?? randomUUID()).digest("hex").slice(0, 12);
    const log = (event, fields, level = "info") => appendStationLog(event, { operation, phase: action, ...fields }, { baseDir, level });
    log("management.requested", { pid: process.pid });
    const report = (stage, label) => onProgress?.({ stage, label, progressAt: Date.now() });
    return withManagementLock(baseDir, async () => {
      if (action === "access.folder.add") return addFolder(payload, { trustedCli });
      if (action === "access.folder.remove" || action === "access.folder.default") {
        let chosen;
        editFolders((folders) => {
          const index = findFolder(folders, payload.folder);
          chosen = folders[index];
          if (action === "access.folder.remove") folders.splice(index, 1);
          else folders.forEach((folder, i) => { folder.default = i === index; });
          return folders;
        });
        return { name: chosen.name, path: chosen.path };
      }
      if (action === "access.save") {
        const old = phoneAccess();
        if (payload.expectedRevision !== undefined && payload.expectedRevision !== revisionOf(old)) {
          throw new ManagementError("settings-conflict", "Phone access changed in another window, the CLI or a session. Refresh and review your edits before saving.");
        }
        const next = payload.phoneAccess;
        const widens = (next.terminal === true && !old.terminal) ||
          (next.launchPermissionMode === "allow-all" && old.launchPermissionMode !== "allow-all") ||
          (Array.isArray(next.folders) && next.folders.some((folder) => folder?.files === true &&
            !old.folders.some((existing) => existing.files && existing.path.toLowerCase() === String(folder.path).toLowerCase())));
        if (widens && payload.confirmed !== true && !trustedCli) {
          throw new ManagementError("confirmation-required", "Confirm giving the phone more access: file sharing, the terminal or Allow all launches.");
        }
        try {
          const saved = savePhoneAccess(next, options);
          return { phoneAccess: saved, phoneAccessRevision: revisionOf(saved), message: "Phone access saved. Station applies it immediately." };
        } catch (error) {
          if (error instanceof PolicyError) throw new ManagementError("invalid-policy", error.message);
          throw error;
        }
      }
      if (action === "settings.save") {
        const old = settings();
        if (payload.expectedRevision !== undefined && payload.expectedRevision !== revisionOf(old)) {
          throw new ManagementError("settings-conflict", "Settings changed in another window or CLI. Refresh and review your edits before saving.");
        }
        if (!trustedCli && payload.confirmed !== true && (
          (payload.transport !== undefined && payload.transport.kind !== (old.transport?.kind ?? "clear"))
        )) throw new ManagementError("confirmation-required", "Confirm the settings change, including its restart requirements.");
        const { confirmed: _confirmed, expectedRevision: _revision, ...patch } = payload;
        try {
          saveManagementSettings(patch, options);
        } catch (error) {
          throw new ManagementError("invalid-settings", error.message);
        }
        return { settings: settings(), message: "Settings saved. Restart Station to apply a connection change." };
      }
      if (action === "session.show" || action === "session.hide") {
        setSessionVisibility(payload.sessionId, action === "session.show", options);
        return { message: action === "session.show" ? "This session is now shown on your phone." : "This session is now hidden from your phone." };
      }
      if (action === "session.start") {
        const folder = startFolders().find((item) => item.name === payload.folderName);
        if (!folder) throw new ManagementError("unknown-folder", "Choose a folder that may start sessions.");
        const result = await launchSession({
          cwd: folder.path, name: payload.name ?? null, mode: payload.mode ?? "ask", launchToken: createLaunchToken(),
        });
        if (!result.ok) throw new ManagementError("launch-failed", result.error ?? "Copilot could not be started.");
        return { message: "Copilot is starting in a new terminal. It appears under Sessions once it connects to Station." };
      }
      if (action === "sessions.reloadAll") {
        const result = await control("sessions.reload", { installedVersion: payload.installedVersion ?? resolveVersion() }, { baseDir });
        if (!result) return { requested: 0, current: 0, message: "Station is not running, so no open session was asked to reload." };
        log("sessions.reload_all", { count: result.requested });
        const sessions = (n) => `${n} session${n === 1 ? "" : "s"}`;
        const parts = [
          result.requested && `${sessions(result.requested)} will reload Weft once idle`,
          result.current && `${sessions(result.current)} already run the installed version`,
        ].filter(Boolean);
        return { ...result, message: parts.length ? `${parts.join("; ")}.` : "No open Copilot sessions use Weft." };
      }
      if (action === "pairing.replace") {
        report("stopping-station", "Stopping Station…");
        await lifecycle.stop(options);
        await rotatePersistedIdentity(options);
        report("starting-station", "Starting Station…");
        await lifecycle.start(options);
        return { message: "Phone trust replaced. Scan Station's new QR with your phone." };
      }
      if (action === "station.stop") {
        report("stopping-station", "Stopping Station…");
        return lifecycle.stop(options);
      }
      if (action === "station.restart") {
        report("stopping-station", "Stopping Station…");
        await lifecycle.stop(options);
      }
      report("starting-station", "Starting Station…");
      if (!loadTransportConfig(options)) throw new ManagementError("transport-required", "Choose a connection in Settings before starting Station.");
      return lifecycle.start(options);
    }).then((result) => {
      log("management.completed", { elapsedMs: Date.now() - started });
      return result;
    }).catch((error) => {
      log("management.failed", { code: error.code ?? error.name, elapsedMs: Date.now() - started }, "error");
      throw error;
    });
  }

  let pendingState = null;
  return {
    execute,
    settings,
    phoneAccess,
    startFolders,
    diagnostics: () => ({ enabled: isDiagnosticLoggingEnabled(options), entries: readStationDiagnostics(options) }),
    async traffic() {
      let result = null;
      let state = "stopped";
      try {
        result = await control("traffic", null, { baseDir, timeoutMs: 3_000 });
        if (result) state = "reporting";
      } catch {
        state = "unsupported";
      }
      const entries = (Array.isArray(result?.entries) ? result.entries.slice(-100) : [])
        .map((entry) => ({ ...entry, id: `station:${entry.id}`, source: "Station", sourceKind: "station" }))
        .sort((a, b) => b.lastAt - a.lastAt);
      const recent = Date.now() - 5 * 60_000;
      return {
        enabled: isDiagnosticLoggingEnabled(options),
        checkedAt: Date.now(),
        sources: [{ id: "station", name: "Station", kind: "station", state, count: entries.length }],
        summary: {
          received: entries.filter((e) => e.direction === "in" && e.lastAt >= recent).reduce((n, e) => n + e.count, 0),
          sent: entries.filter((e) => e.direction === "out" && e.lastAt >= recent).reduce((n, e) => n + e.count, 0),
          lastFromPhone: entries.find((entry) => entry.direction === "in")?.lastAt ?? null,
          problems: entries.filter((e) => ["failed", "no-reply"].includes(e.result)).length,
        },
        entries,
      };
    },
    state() {
      pendingState ??= readState().finally(() => { pendingState = null; });
      return pendingState;
    },
    refreshAuthentication: () => (loadTransportConfig(options)?.kind === "devtunnel" ? auth(true)
      : Promise.resolve({ state: "not-applicable", provider: null, account: null, checkedAt: Date.now() })),
    /**
     * Station's pairing QR, from the running Station: to pair a first phone (reason "pair") or to give
     * the trusted phone this laptop's new address (reason "new-address"); otherwise no QR.
     */
    async pairing() {
      const saved = readSavedPairing(options);
      let answer = null;
      try {
        answer = await control("pairing", null, { baseDir, timeoutMs: 3_000 });
      } catch {
        answer = null;
      }
      if (!answer) return { state: "stopped", paired: saved.paired, savedPairing: saved, code: null, qr: null };
      const payload = answer.payload;
      const code = answer.reason && payload && payload.expiresAt > Date.now() ? pairingQrText(payload) : null;
      return {
        state: "running", paired: answer.paired === true, phoneName: answer.phoneName ?? null, phoneConnected: answer.phoneConnected === true,
        reason: code ? answer.reason : null,
        code, qr: code ? await QRCode.toDataURL(code, { width: 480, margin: 3 }) : null,
      };
    },
    async update() {
      const origin = (process.env.WEFT_INSTALL_BASE || "https://useweft.netlify.app").replace(/\/+$/, "");
      const response = await fetch(`${origin}/release-manifest.json`, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new ManagementError("update-unavailable", "The published version could not be checked.");
      const manifest = await response.json();
      if (typeof manifest.version !== "string") throw new ManagementError("update-unavailable", "The published version response is invalid.");
      const current = resolveVersion();
      const numbers = (v) => v.split("-", 1)[0].split(".").map(Number);
      const left = numbers(manifest.version);
      const right = numbers(current);
      const diff = left.map((n, i) => n - (right[i] ?? 0)).find((n) => n !== 0) ?? 0;
      return {
        current, latest: manifest.version, available: diff > 0,
        message: diff < 0 ? "This local build is newer than the published release." : "Use weft update in a terminal to update installed code. Configuration and pairing are preserved.",
      };
    },
  };
}
