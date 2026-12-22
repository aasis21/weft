// SPDX-License-Identifier: Apache-2.0
//
// Phone access policy (LLD section 8): the one place that decides what the paired phone may see
// and do. Stored as `phoneAccess` in ~/.weft/weft.config.json and enforced by Station only.
//
//   "phoneAccess": {
//     "folders": [ { "path": "C:\\src\\app", "name": "app", "start": true, "files": true, "default": true } ],
//     "sessionsOutside": "hidden",
//     "pinned": [ "<sessionId>" ],    // shown even outside every folder (`/weft show`)
//     "hidden": [ "<sessionId>" ],    // never shown (`/weft hide`)
//     "exclude": [ "secrets/**" ],    // global file exclusions, relative to any shared root
//     "terminal": true,
//     "launchPermissionMode": "allow-all"
//   }
//
// The first load migrates the 0.2 settings once (projects.json, files.*, terminal.enabled,
// launch.defaultPermissionMode) and removes them. migrateWeftConfig (Station start, after an
// update) also renames the 0.3.2 launch mode "default" to "ask" and drops the 0.2 pairing mode.
import { readFileSync, rmSync, watch } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import nodePath from "node:path";
import { promisify } from "node:util";
import { DENIAL_REASON, isValidSessionId } from "@aasis21/weft-shared";
import { readRegistry, weftHome, writeRegistryAtomic } from "../weftHome.mjs";
import { timeBlocking } from "../slowOperations.mjs";

const CONFIG_FILE = "weft.config.json";
const LEGACY_PROJECTS_FILE = "projects.json";
const MAX_FOLDERS = 64;
const MAX_SESSION_LIST = 500;
const MAX_EXCLUDE = 64;
const LAUNCH_MODES = Object.freeze(["allow-all", "ask"]);
// Weft 0.3.2 and earlier called "ask" "default"; loading reads it as "ask" until migrateWeftConfig rewrites it.
const LEGACY_ASK_MODE = "default";
const LEGACY_CONFIG_KEYS = Object.freeze(["files", "terminal", "launch", "pairing"]);
const exec = promisify(execFile);

export const DEFAULT_PHONE_ACCESS = Object.freeze({
  folders: [],
  sessionsOutside: "hidden",
  pinned: [],
  hidden: [],
  exclude: [],
  terminal: true,
  launchPermissionMode: "allow-all",
});

export class PolicyError extends Error {
  constructor(message) {
    super(message);
    this.code = "invalid-policy";
  }
}

/** A path that the phone may not read, or a broken sharing configuration. */
export class FileSharingError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------
// Paths

function pathApi(platform) {
  return platform === "win32" ? nodePath.win32 : nodePath.posix;
}

/** Comparable form of a path: resolved, and lower-cased on Windows. */
export function pathKey(path, platform = process.platform) {
  const resolved = pathApi(platform).resolve(path);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** True when `path` is `root` or inside it (case-insensitive on Windows). */
export function isPathInside(root, path, platform = process.platform) {
  if (typeof root !== "string" || typeof path !== "string" || !root || !path) return false;
  const api = pathApi(platform);
  const child = api.relative(pathKey(root, platform), pathKey(path, platform));
  return child === "" || (child !== ".." && !child.startsWith(`..${api.sep}`) && !api.isAbsolute(child));
}

function validAbsolutePath(value, platform) {
  return typeof value === "string" && value.length > 0 && value.length <= 2048 && !/[\0\r\n]/.test(value) &&
    pathApi(platform).isAbsolute(value) && !/^(?:\\\\|\/\/)/.test(value);
}

function tooBroadToShare(path, platform) {
  const api = pathApi(platform);
  const key = pathKey(path, platform);
  return key === pathKey(api.parse(api.resolve(path)).root, platform) || key === pathKey(homedir(), platform);
}

// ---------------------------------------------------------------------------------------------
// Exclusion patterns (root-relative, `/` separated, `*` `?` and whole-segment `**`)

function matchSegment(pattern, name) {
  const points = [...name];
  let matches = new Array(points.length + 1).fill(false);
  matches[0] = true;
  for (const char of pattern) {
    if (char === "*") {
      for (let i = 1; i <= points.length; i++) matches[i] ||= matches[i - 1];
    } else {
      const next = new Array(points.length + 1).fill(false);
      for (let i = 1; i <= points.length; i++) next[i] = matches[i - 1] && (char === "?" || char === points[i - 1]);
      matches = next;
    }
  }
  return matches[points.length];
}

function validExcludePattern(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 256 &&
    !/[\0\r\n\\[\]{}!()]/.test(value) && !nodePath.posix.isAbsolute(value) && !/^[a-z]:/i.test(value) &&
    !value.split("/").some((part) => !part || part === "." || part === ".." || (part.includes("**") && part !== "**"));
}

export function compileExcludePattern(value, platform = process.platform) {
  if (!validExcludePattern(value)) {
    throw new PolicyError("Use root-relative exclude patterns with /, *, ? and whole-segment ** only.");
  }
  const fold = (text) => (platform === "win32" ? text.toLowerCase() : text);
  const pattern = fold(value).split("/");
  return {
    test(relativePath) {
      const parts = fold(relativePath).split("/").filter(Boolean);
      let matches = new Array(parts.length + 1).fill(false);
      matches[0] = true;
      for (const segment of pattern) {
        if (segment === "**") {
          for (let i = 1; i <= parts.length; i++) matches[i] ||= matches[i - 1];
        } else {
          const next = new Array(parts.length + 1).fill(false);
          for (let i = 1; i <= parts.length; i++) next[i] = matches[i - 1] && matchSegment(segment, parts[i - 1]);
          matches = next;
        }
      }
      return matches[parts.length];
    },
  };
}

function excludedUnder(root, path, patterns, platform) {
  const api = pathApi(platform);
  const parts = api.relative(api.resolve(root), api.resolve(path)).split(api.sep).filter(Boolean);
  for (let i = 0; i <= parts.length; i++) {
    const name = parts.slice(0, i).join("/");
    if (patterns.some((pattern) => pattern.test(name))) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// Normalization

function folderName(path, platform) {
  return pathApi(platform).basename(pathApi(platform).resolve(path)) || path;
}

/**
 * Validate and normalize a phoneAccess object. `strict` throws PolicyError on anything invalid
 * (saving from Control Center); otherwise invalid entries are dropped (loading).
 */
export function normalizePhoneAccess(value, { strict = false, platform = process.platform } = {}) {
  const problem = (message) => {
    if (strict) throw new PolicyError(message);
  };
  const input = value && typeof value === "object" && !Array.isArray(value) ? value : (problem("Phone access must be an object."), {});
  const folders = [];
  const seen = new Set();
  let defaultSeen = false;
  const rawFolders = Array.isArray(input.folders) ? input.folders : (input.folders === undefined ? [] : (problem("folders must be a list."), []));
  if (rawFolders.length > MAX_FOLDERS) problem(`At most ${MAX_FOLDERS} folders are supported.`);
  for (const raw of rawFolders.slice(0, MAX_FOLDERS)) {
    if (!raw || typeof raw !== "object" || !validAbsolutePath(raw.path, platform)) {
      problem("Each folder needs an absolute local path.");
      continue;
    }
    const path = pathApi(platform).resolve(raw.path);
    const key = pathKey(path, platform);
    if (seen.has(key)) {
      problem("Each folder may be listed once.");
      continue;
    }
    let files = raw.files === true;
    if (files && tooBroadToShare(path, platform)) {
      problem("Share a narrower folder than a whole drive or the home folder.");
      files = false;
    }
    seen.add(key);
    const name = typeof raw.name === "string" && raw.name.trim() && raw.name.trim().length <= 60 && !/[\0\r\n]/.test(raw.name)
      ? raw.name.trim() : folderName(path, platform);
    const isDefault = raw.default === true && !defaultSeen;
    if (isDefault) defaultSeen = true;
    folders.push({ path, name, start: raw.start === true, files, ...(isDefault ? { default: true } : {}) });
  }
  const sessionIds = (list, field) => {
    if (list === undefined) return [];
    if (!Array.isArray(list)) {
      problem(`${field} must be a list of session ids.`);
      return [];
    }
    const valid = [...new Set(list.filter((id) => {
      if (isValidSessionId(id)) return true;
      problem(`${field} contains an invalid session id.`);
      return false;
    }))];
    return valid.slice(-MAX_SESSION_LIST);
  };
  const exclude = [];
  if (input.exclude !== undefined && !Array.isArray(input.exclude)) problem("exclude must be a list of patterns.");
  for (const pattern of Array.isArray(input.exclude) ? input.exclude.slice(0, MAX_EXCLUDE) : []) {
    if (validExcludePattern(pattern)) exclude.push(pattern);
    else problem("Use root-relative exclude patterns with /, *, ? and whole-segment ** only.");
  }
  if (input.terminal !== undefined && typeof input.terminal !== "boolean") problem("terminal must be true or false.");
  const launchPermissionMode = !strict && input.launchPermissionMode === LEGACY_ASK_MODE ? "ask" : input.launchPermissionMode;
  if (launchPermissionMode !== undefined && !LAUNCH_MODES.includes(launchPermissionMode)) {
    problem('launchPermissionMode must be "allow-all" or "ask".');
  }
  if (input.sessionsOutside !== undefined && input.sessionsOutside !== "hidden") problem('sessionsOutside must be "hidden".');
  const pinned = sessionIds(input.pinned, "pinned");
  const hidden = sessionIds(input.hidden, "hidden");
  return {
    folders,
    sessionsOutside: "hidden",
    pinned: pinned.filter((id) => !hidden.includes(id)),
    hidden,
    exclude,
    terminal: input.terminal !== false,
    launchPermissionMode: LAUNCH_MODES.includes(launchPermissionMode) ? launchPermissionMode : DEFAULT_PHONE_ACCESS.launchPermissionMode,
  };
}

// ---------------------------------------------------------------------------------------------
// Load, migrate, save, watch

function readConfig(baseDir) {
  const file = join(weftHome(baseDir), CONFIG_FILE);
  let text;
  try {
    text = timeBlocking("policy.read", () => readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw new PolicyError("Weft cannot read ~/.weft/weft.config.json.");
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed;
  } catch {
    throw new PolicyError("~/.weft/weft.config.json is not valid JSON. Fix it before changing phone access.");
  }
}

function writeConfig(config, baseDir) {
  if (!timeBlocking("policy.write", () => writeRegistryAtomic(CONFIG_FILE, config, { baseDir, pretty: true }))) {
    throw new PolicyError("Weft could not save ~/.weft/weft.config.json.");
  }
}

/**
 * Turn 0.2 settings into phoneAccess: projects become start folders, file-sharing roots become
 * files folders (merged by path), files.exclude stays a global exclude, terminal.enabled and
 * launch.defaultPermissionMode carry over.
 */
export function migrateLegacyPhoneAccess(config = {}, legacyProjects = [], { platform = process.platform } = {}) {
  const folders = new Map();
  const add = (path, patch) => {
    if (!validAbsolutePath(path, platform)) return;
    const key = pathKey(path, platform);
    const current = folders.get(key) ?? { path: pathApi(platform).resolve(path), start: false, files: false };
    folders.set(key, { ...current, ...patch, ...(current.name ? { name: current.name } : {}),
      start: current.start || patch.start === true, files: current.files || patch.files === true });
  };
  for (const project of Array.isArray(legacyProjects) ? legacyProjects : []) {
    if (!project || typeof project.path !== "string") continue;
    add(project.path, {
      start: true,
      ...(typeof project.name === "string" && project.name.trim() ? { name: project.name.trim() } : {}),
      ...(project.default === true || project.isDefault === true ? { default: true } : {}),
    });
  }
  const files = config.files && typeof config.files === "object" && !Array.isArray(config.files) ? config.files : null;
  const sharing = files?.enabled === true;
  for (const root of Array.isArray(files?.roots) ? files.roots : []) {
    if (!root || typeof root.path !== "string") continue;
    add(root.path, { files: sharing, ...(typeof root.name === "string" && root.name.trim() ? { name: root.name.trim() } : {}) });
  }
  const terminal = config.terminal && typeof config.terminal === "object" && typeof config.terminal.enabled === "boolean"
    ? config.terminal.enabled : true;
  const mode = config.launch?.defaultPermissionMode === LEGACY_ASK_MODE ? "ask" : config.launch?.defaultPermissionMode;
  return normalizePhoneAccess({
    folders: [...folders.values()],
    exclude: Array.isArray(files?.exclude) ? files.exclude : [],
    terminal,
    ...(LAUNCH_MODES.includes(mode) ? { launchPermissionMode: mode } : {}),
  }, { platform });
}

function readLegacyProjects(baseDir) {
  try {
    const parsed = JSON.parse(readFileSync(join(weftHome(baseDir), LEGACY_PROJECTS_FILE), "utf8"));
    return Array.isArray(parsed?.projects) ? parsed.projects : [];
  } catch {
    return [];
  }
}

/** Read phoneAccess, migrating 0.2 settings into it once. */
export function loadPhoneAccess({ baseDir, platform = process.platform } = {}) {
  const config = readConfig(baseDir);
  if (config.phoneAccess !== undefined) return normalizePhoneAccess(config.phoneAccess, { platform });
  const phoneAccess = migrateLegacyPhoneAccess(config, readLegacyProjects(baseDir), { platform });
  const next = { ...config, phoneAccess };
  for (const key of LEGACY_CONFIG_KEYS) delete next[key];
  try {
    writeConfig(next, baseDir);
    rmSync(join(weftHome(baseDir), LEGACY_PROJECTS_FILE), { force: true });
  } catch {
    // Migration is retried on the next load; the migrated value still applies now.
  }
  return phoneAccess;
}

/**
 * Bring ~/.weft/weft.config.json up to date in place: the 0.2 migration of loadPhoneAccess, the
 * launch mode "default" renamed to "ask", and leftover 0.2 keys removed. Idempotent; runs at Station
 * start and after `weft update`. Returns true when it rewrote the file.
 */
export function migrateWeftConfig({ baseDir, platform = process.platform } = {}) {
  loadPhoneAccess({ baseDir, platform });
  const config = readConfig(baseDir);
  const access = config.phoneAccess;
  const renameMode = access && typeof access === "object" && access.launchPermissionMode === LEGACY_ASK_MODE;
  const leftovers = LEGACY_CONFIG_KEYS.filter((key) => key in config);
  if (!renameMode && !leftovers.length) return false;
  const next = { ...config, ...(renameMode ? { phoneAccess: { ...access, launchPermissionMode: "ask" } } : {}) };
  for (const key of leftovers) delete next[key];
  writeConfig(next, baseDir);
  return true;
}

/** Validate and persist phoneAccess (Control Center, `/weft show|hide`). Returns the saved value. */
export function savePhoneAccess(next, { baseDir, platform = process.platform } = {}) {
  const phoneAccess = normalizePhoneAccess(next, { strict: true, platform });
  const config = readConfig(baseDir);
  writeConfig({ ...config, phoneAccess }, baseDir);
  return phoneAccess;
}

/** Apply `/weft show` (pin) or `/weft hide` for one session and persist it. */
export function setSessionVisibility(sessionId, visible, { baseDir, platform = process.platform } = {}) {
  if (!isValidSessionId(sessionId)) throw new PolicyError("Invalid session id.");
  const current = loadPhoneAccess({ baseDir, platform });
  const pinned = current.pinned.filter((id) => id !== sessionId);
  const hidden = current.hidden.filter((id) => id !== sessionId);
  if (visible) pinned.push(sessionId);
  else hidden.push(sessionId);
  return savePhoneAccess({ ...current, pinned, hidden }, { baseDir, platform });
}

/**
 * Call onChange(policy) whenever weft.config.json's phoneAccess changes on disk. Returns stop().
 * The watch is a hint; callers re-read the file, so a missed event only delays an update.
 */
export function watchPhoneAccess({ baseDir, onChange, debounceMs = 150, platform = process.platform } = {}) {
  let last = null;
  try {
    last = JSON.stringify(loadPhoneAccess({ baseDir, platform }));
  } catch {
    last = null;
  }
  let timer = null;
  let watcher = null;
  const check = () => {
    timer = null;
    let policy;
    try {
      policy = loadPhoneAccess({ baseDir, platform });
    } catch {
      return;
    }
    const text = JSON.stringify(policy);
    if (text === last) return;
    last = text;
    onChange?.(policy);
  };
  try {
    watcher = watch(weftHome(baseDir), (_event, filename) => {
      if (filename && String(filename) !== CONFIG_FILE) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(check, debounceMs);
      timer.unref?.();
    });
    watcher.on?.("error", () => {});
    watcher.unref?.();
  } catch {
    watcher = null;
  }
  return {
    /** Re-read now (after an in-process save) instead of waiting for the file watch. */
    refresh: check,
    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
      try {
        watcher?.close();
      } catch {
        // best-effort
      }
      watcher = null;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Decisions

function containingFolder(policy, path, platform) {
  let best = null;
  for (const folder of policy.folders) {
    if (isPathInside(folder.path, path, platform) && (!best || folder.path.length > best.path.length)) best = folder;
  }
  return best;
}

const allow = (extra = {}) => ({ ok: true, ...extra });
const deny = (reason) => ({ ok: false, reason });

/** visible = not hidden, and pinned or its cwd is inside a folder. */
export function isSessionVisible(policy, session, { platform = process.platform } = {}) {
  const sessionId = session?.sessionId;
  if (!isValidSessionId(sessionId) || policy.hidden.includes(sessionId)) return false;
  if (policy.pinned.includes(sessionId)) return true;
  return typeof session.cwd === "string" && session.cwd.length > 0 && Boolean(containingFolder(policy, session.cwd, platform));
}

/** May the phone start Copilot in `folderPath`? It must be inside a folder with start enabled. */
export function checkStart(policy, folderPath, { platform = process.platform } = {}) {
  if (!validAbsolutePath(folderPath, platform)) return deny(DENIAL_REASON.FOLDER_NOT_ALLOWED);
  const folder = containingFolder(policy, folderPath, platform);
  if (!folder) return deny(DENIAL_REASON.FOLDER_NOT_ALLOWED);
  if (!folder.start) return deny(DENIAL_REASON.START_NOT_ALLOWED);
  return allow({ folder, path: pathApi(platform).resolve(folderPath) });
}

/** May the phone resume this saved session? Its cwd must make it visible (or it is pinned). */
export function checkResume(policy, session, { platform = process.platform } = {}) {
  if (!session || !isValidSessionId(session.sessionId) || typeof session.cwd !== "string" || !session.cwd) {
    return deny(DENIAL_REASON.SESSION_NOT_FOUND);
  }
  return isSessionVisible(policy, session, { platform }) ? allow() : deny(DENIAL_REASON.SESSION_HIDDEN);
}

/**
 * May the phone read `path`? Allowed inside a files folder, or inside `sessionRoot` (the cwd of a
 * visible session whose workspace is being browsed), unless a global exclude pattern matches.
 */
export function checkFiles(policy, path, { sessionRoot = null, platform = process.platform } = {}) {
  if (!validAbsolutePath(path, platform)) return deny(DENIAL_REASON.FILES_NOT_ALLOWED);
  const roots = policy.folders.filter((folder) => folder.files).map((folder) => folder.path);
  if (sessionRoot && validAbsolutePath(sessionRoot, platform) && !tooBroadToShare(sessionRoot, platform)) roots.push(sessionRoot);
  const containing = roots.filter((root) => isPathInside(root, path, platform));
  if (!containing.length) return deny(DENIAL_REASON.FILES_NOT_ALLOWED);
  const patterns = policy.exclude.map((pattern) => compileExcludePattern(pattern, platform));
  if (containing.some((root) => excludedUnder(root, path, patterns, platform))) return deny(DENIAL_REASON.FILES_NOT_ALLOWED);
  return allow();
}

export function checkTerminal(policy) {
  return policy.terminal ? allow() : deny(DENIAL_REASON.TERMINAL_DISABLED);
}

/** Folders as listed to the phone (FolderSummary). The default is marked, else the first start folder. */
export function folderSummaries(policy) {
  const fallbackDefault = policy.folders.some((folder) => folder.default) ? null : policy.folders.find((folder) => folder.start);
  return policy.folders.map((folder) => ({
    path: folder.path,
    name: folder.name,
    start: folder.start,
    files: folder.files,
    isDefault: folder.default === true || folder === fallbackDefault,
  }));
}

// ---------------------------------------------------------------------------------------------
// File sharing for a session's workspace view (runs inside the session process)

function fileSharingError(message) {
  throw new FileSharingError("unavailable", `Weft: ${message}. Fix phone access in Control Center before sharing files.`);
}

async function canonicalSharedDirectory(path) {
  let canonical, info;
  try {
    canonical = await realpath(path);
    info = await lstat(path);
  } catch {
    fileSharingError("A shared folder is missing or inaccessible");
  }
  if (!info.isDirectory() || info.isSymbolicLink() || pathKey(canonical) !== pathKey(path)) {
    fileSharingError("Shared folders must be canonical directories without symbolic-link aliases");
  }
  return canonical;
}

async function gitSharingMetadata(root, args) {
  try {
    const { stdout } = await exec("git", ["--no-pager", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-C", root, ...args], {
      windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024, encoding: "buffer",
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    });
    return new TextDecoder("utf-8", { fatal: true }).decode(stdout);
  } catch {
    fileSharingError("Git worktree membership could not be verified");
  }
}

async function gitSharingIdentity(root) {
  const values = (await gitSharingMetadata(root, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]))
    .trimEnd().split(/\r?\n/);
  if (values.length !== 2 || !nodePath.isAbsolute(values[0]) || !nodePath.isAbsolute(values[1])) {
    fileSharingError("Git returned an invalid repository identity");
  }
  try {
    return { top: await realpath(values[0]), common: await realpath(values[1]) };
  } catch {
    fileSharingError("Git repository identity paths are unavailable");
  }
}

// A shared Git checkout also shares its registered worktrees, verified to belong to the same repo.
async function registeredSharingWorktrees(root, issues, requestedPaths, registries, checkedWorktrees) {
  const key = pathKey(root);
  if (!registries.has(key)) {
    const loading = (async () => {
      try {
        await lstat(join(root, ".git"));
      } catch (error) {
        if (error.code === "ENOENT") return null;
        fileSharingError("Git repository metadata is inaccessible");
      }
      const identity = await gitSharingIdentity(root);
      if (pathKey(identity.top) !== key) return null;
      const raw = (await gitSharingMetadata(root, ["worktree", "list", "--porcelain", "-z"])).split("\0\0").filter(Boolean);
      if (raw.length > 128) fileSharingError("A repository has too many registered worktrees");
      const records = [];
      for (const record of raw) {
        const fields = record.split("\0").filter(Boolean);
        const first = fields[0];
        if (!first?.startsWith("worktree ")) {
          issues.push({ path: root, message: "Git returned an invalid worktree registry entry." });
          continue;
        }
        if (fields.some((field) => field === "bare" || field.startsWith("prunable"))) continue;
        const path = first.slice("worktree ".length);
        if (!nodePath.isAbsolute(path) || /[\0\r\n]/.test(path)) {
          issues.push({ path: root, message: "Git returned an invalid worktree path." });
          continue;
        }
        records.push(path);
      }
      if (!records.some((path) => pathKey(path) === key)) fileSharingError("The shared folder is missing from its Git worktree registry");
      return { identity, records };
    })().catch((error) => {
      if (!(error instanceof FileSharingError)) throw error;
      issues.push({ path: root, message: error.message });
      return null;
    });
    registries.set(key, loading);
  }
  const registry = await registries.get(key);
  if (!registry) return [];
  const roots = [];
  for (const path of registry.records) {
    const candidate = nodePath.resolve(path);
    if (pathKey(candidate) === key || !requestedPaths.some((target) => isPathInside(candidate, target))) continue;
    const candidateKey = JSON.stringify([key, pathKey(candidate)]);
    if (checkedWorktrees.has(candidateKey)) continue;
    checkedWorktrees.add(candidateKey);
    try {
      if (!validAbsolutePath(candidate, process.platform) || tooBroadToShare(candidate, process.platform)) {
        fileSharingError("A registered worktree is not a shareable folder");
      }
      const canonical = await canonicalSharedDirectory(candidate);
      const actual = await gitSharingIdentity(canonical);
      if (pathKey(actual.top) !== pathKey(canonical) || pathKey(actual.common) !== pathKey(registry.identity.common)) {
        fileSharingError("A registered worktree no longer belongs to its shared repository");
      }
      roots.push(canonical);
    } catch (error) {
      if (!(error instanceof FileSharingError)) throw error;
      issues.push({ path, message: error.message });
    }
  }
  return roots;
}

/**
 * The file-sharing decision for one session's workspace view: its own cwd (Station only routes
 * requests for a visible session) plus every files folder, minus global excludes and anything
 * reached through a symbolic link. `allows(paths)` throws FileSharingError("changed") when the
 * policy changed after this view was created.
 */
export async function loadFileSharingPolicy({ baseDir, sessionRoot = null } = {}) {
  let policy;
  try {
    policy = loadPhoneAccess({ baseDir });
  } catch {
    fileSharingError("Cannot read a valid phone access configuration");
  }
  const revision = JSON.stringify(policy);
  const roots = new Map();
  const configuredRoots = [];
  const worktreeIssues = [];
  const registries = new Map();
  const checkedWorktrees = new Set();
  const candidates = policy.folders.filter((folder) => folder.files).map((folder) => folder.path);
  if (sessionRoot && validAbsolutePath(sessionRoot, process.platform) && !tooBroadToShare(sessionRoot, process.platform)) {
    candidates.push(nodePath.resolve(sessionRoot));
  }
  for (const root of candidates) {
    let canonical;
    try {
      canonical = await canonicalSharedDirectory(root);
    } catch (error) {
      if (!(error instanceof FileSharingError)) throw error;
      worktreeIssues.push({ path: root, message: error.message });
      continue;
    }
    roots.set(pathKey(canonical), canonical);
    configuredRoots.push(canonical);
  }
  if (!roots.size) throw new FileSharingError("denied", "No folder is shared with the phone. Turn on Files for a folder in Control Center.");
  const excluded = policy.exclude.map((pattern) => compileExcludePattern(pattern));
  return {
    worktreeIssues,
    async allows(paths) {
      if (JSON.stringify(loadPhoneAccess({ baseDir })) !== revision) {
        throw new FileSharingError("changed", "Phone access settings changed. Retry with the current policy.");
      }
      const usable = (path) => typeof path === "string" && validAbsolutePath(path, process.platform) &&
        !(process.platform === "win32" && (path.replace(/^[a-z]:/i, "").includes(":") || path.split(/[\\/]/).some((part) => /[. ]$/.test(part))));
      const outside = paths.filter(usable).map((path) => nodePath.resolve(path))
        .filter((path) => ![...roots.values()].some((root) => isPathInside(root, path)));
      if (outside.length) {
        for (const canonical of configuredRoots) {
          for (const worktree of await registeredSharingWorktrees(canonical, worktreeIssues, outside, registries, checkedWorktrees)) {
            if (roots.has(pathKey(worktree))) continue;
            if (roots.size >= 128) worktreeIssues.push({ path: worktree, message: "The shared-folder limit was reached. This worktree is not shared." });
            else roots.set(pathKey(worktree), worktree);
          }
        }
      }
      const allowed = [];
      for (const path of paths) {
        if (!usable(path)) {
          allowed.push(false);
          continue;
        }
        const target = nodePath.resolve(path);
        const containing = [...roots.values()].filter((root) => isPathInside(root, target));
        let excludedPath = !containing.length ||
          containing.some((root) => excludedUnder(root, target, excluded, process.platform));
        if (!excludedPath) {
          let ancestor = target;
          for (;;) {
            try {
              excludedPath = pathKey(await realpath(ancestor)) !== pathKey(ancestor);
              break;
            } catch (error) {
              if (error.code !== "ENOENT") fileSharingError("A requested shared path could not be verified");
              if (nodePath.dirname(ancestor) === ancestor) {
                excludedPath = true;
                break;
              }
              ancestor = nodePath.dirname(ancestor);
            }
          }
        }
        allowed.push(!excludedPath);
      }
      return allowed;
    },
  };
}
