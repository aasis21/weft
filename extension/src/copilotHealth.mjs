// SPDX-License-Identifier: Apache-2.0
//
// What Weft can learn about Copilot itself, from the laptop: why a phone-launched session never
// reported in, how to close the console it left behind, and what `weft doctor` should flag.
// Weft runs as a Copilot extension, so anything that stops Copilot loading extensions stops Weft.
import { execFile } from "node:child_process";
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
/** Copilot logs extension loading in its first seconds; never read a whole large log. */
const LOG_READ_LIMIT_BYTES = 1024 * 1024;
const LOGS_PER_DIAGNOSIS = 12;
/** `weft doctor` looks back over a whole day of starts, not just one launch's. */
const DOCTOR_LOG_LIMIT = 500;
/** A launched Copilot can start a moment before Station records the dispatch. */
const LOG_START_SLACK_MS = 5_000;
const LAUNCH_MARKER = /^weft-launch-\d+-[0-9a-f-]{36}\.(cmd|sh)$/;
// Observed in Copilot 1.0.129: one enabled plugin whose manifest cannot be read stops it loading
// any extension. The loader's ERROR is in the default log; the reconciliation WARNING only at debug.
const EXTENSION_LOAD_FAILURE = /extension host reconciliation failed|rt_customization_loader::loader\] Failed to parse plugin manifest/i;
const UNREADABLE_PLUGIN = /plugin manifest for \\?"([^"\\]+)\\?"/i;

export function copilotHome(env = process.env) {
  return env.COPILOT_HOME || join(homedir(), ".copilot");
}

function readHead(file, limit = LOG_READ_LIMIT_BYTES) {
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(Math.min(limit, statSync(file).size));
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** When the Copilot process behind a log started: its name carries it (`process-<ms>-<pid>.log`). */
function logStartedAt(name, info) {
  const fromName = Number(/^process-(\d{12,})-\d+\.log$/.exec(name)?.[1]);
  if (Number.isSafeInteger(fromName)) return fromName;
  return info.birthtimeMs > 0 ? info.birthtimeMs : info.mtimeMs;
}

/**
 * Logs of Copilot processes started since `since` (ms), newest first. Long-running sessions keep
 * writing their (large) logs, so a recent write alone is not a recent start.
 */
function recentProcessLogs(home, since, limit = LOGS_PER_DIAGNOSIS) {
  const dir = join(home, "logs");
  let names;
  try {
    names = readdirSync(dir).filter((name) => /^process-.*\.log$/.test(name));
  } catch {
    return [];
  }
  return names
    .map((name) => {
      try {
        const info = statSync(join(dir, name));
        return { file: join(dir, name), modifiedAt: info.mtimeMs, startedAt: logStartedAt(name, info) };
      } catch {
        return null;
      }
    })
    .filter((item) => item && item.modifiedAt >= since && item.startedAt >= since - LOG_START_SLACK_MS)
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, limit);
}

/** The definitive "Copilot could not load extensions" failure in one log's text, or null. */
export function findExtensionFailure(text) {
  const line = String(text).split(/\r?\n/).find((candidate) => EXTENSION_LOAD_FAILURE.test(candidate));
  if (!line) return null;
  return { plugin: UNREADABLE_PLUGIN.exec(line)?.[1] ?? null };
}

export function extensionFailureMessage(plugin) {
  return plugin
    ? `Copilot started but could not load extensions, so Weft never started in it: the Copilot plugin "${plugin}" `
      + "could not be read. Turn it off under enabledPlugins in ~/.copilot/settings.json, then try again."
    : "Copilot started but could not load extensions, so Weft never started in it. "
      + "Check the newest log in ~/.copilot/logs, then try again.";
}

/**
 * Why a launch made at `since` never reported in, when Copilot's own logs say so. Any Copilot
 * process started since then is evidence: extension loading fails machine-wide, not per session.
 * Returns null when nothing definitive was found (the launch may still be starting).
 */
export function diagnoseCopilotLaunch({ since, home = copilotHome(), limit = LOGS_PER_DIAGNOSIS } = {}) {
  for (const { file, startedAt } of recentProcessLogs(home, since, limit)) {
    let text;
    try {
      text = readHead(file);
    } catch {
      continue;
    }
    const failure = findExtensionFailure(text);
    if (failure) {
      return {
        reason: "launch-failed",
        cause: "extensions-unavailable",
        plugin: failure.plugin,
        startedAt,
        message: extensionFailureMessage(failure.plugin),
      };
    }
  }
  return null;
}

/** The launch script's file name: the only handle Station has on a visible terminal launch. */
export function launchMarkerOf(launcherFile) {
  const name = String(launcherFile ?? "").split(/[\\/]/).pop();
  return LAUNCH_MARKER.test(name) ? name : null;
}

/**
 * Close the console a failed launch left open, with every process under it. Windows only: other
 * platforms hand the launch to a terminal app Station cannot attribute. Never throws.
 */
export async function closeLaunchedConsole(marker, { platform = process.platform, exec = execFileAsync } = {}) {
  if (!LAUNCH_MARKER.test(String(marker ?? ""))) return { ok: false, reason: "no-launch-marker" };
  if (platform !== "win32") return { ok: false, reason: "unsupported-platform" };
  const script = `$all = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine)
$roots = @($all | Where-Object { $_.Name -eq 'cmd.exe' -and $_.CommandLine -and $_.CommandLine.Contains('${marker}') -and -not $_.CommandLine.Contains('.broker.cmd') })
$ids = [System.Collections.Generic.List[int]]::new()
function Add-Tree([int]$id) { $ids.Add($id); foreach ($child in @($all | Where-Object { $_.ParentProcessId -eq $id })) { Add-Tree ([int]$child.ProcessId) } }
foreach ($root in $roots) { Add-Tree ([int]$root.ProcessId) }
$order = $ids.ToArray(); [array]::Reverse($order)
foreach ($id in $order) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
$order.Count`;
  try {
    const { stdout } = await exec("powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 20_000, encoding: "utf8" });
    const stopped = Number.parseInt(String(stdout).trim(), 10);
    return Number.isSafeInteger(stopped) && stopped > 0 ? { ok: true, stopped } : { ok: false, reason: "not-found" };
  } catch (error) {
    return { ok: false, reason: error?.code ?? "failed" };
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * `weft doctor` checks of the Copilot setup Weft depends on. Each finding is
 * { level: "ok" | "warn" | "error", check, detail }.
 */
export function checkCopilotSetup({ home = copilotHome(), now = Date.now(), lookbackMs = 24 * 60 * 60_000, extensionDir } = {}) {
  const findings = [];
  const add = (level, check, detail) => findings.push({ level, check, detail });
  const settings = readJson(join(home, "settings.json"));
  if (!settings) {
    add("warn", "Copilot settings", "~/.copilot/settings.json is missing or unreadable.");
  } else {
    const enabled = settings.extensions?.enabled;
    if (enabled === false) add("error", "Copilot extensions", "Extensions are turned off (extensions.enabled is false); Weft cannot run.");
    else add("ok", "Copilot extensions", "Not turned off in settings.");
    const disabled = Array.isArray(settings.extensions?.disabledExtensions) ? settings.extensions.disabledExtensions : [];
    if (disabled.some((name) => /weft/i.test(String(name)))) {
      add("error", "Weft extension", "Weft is listed in extensions.disabledExtensions.");
    }
    const marketplaces = settings.extraKnownMarketplaces ?? {};
    for (const [id, on] of Object.entries(settings.enabledPlugins ?? {})) {
      if (on !== true) continue;
      const source = marketplaces[id.split("@")[1]]?.source;
      if (source?.source === "directory" && /[\\/]WindowsApps[\\/]/i.test(String(source.path ?? ""))) {
        add("warn", "Copilot plugins",
          `Plugin "${id.split("@")[0]}" is enabled from a Windows app folder. Newer Copilot builds can be denied `
          + "access there and then load no extensions at all, including Weft.");
      }
    }
  }
  if (extensionDir) {
    try {
      statSync(join(extensionDir, "extension.mjs"));
      add("ok", "Weft extension", "Installed.");
    } catch {
      add("error", "Weft extension", "extension.mjs is missing from the Weft extension folder.");
    }
  }
  const failure = diagnoseCopilotLaunch({ since: now - lookbackMs, home, limit: DOCTOR_LOG_LIMIT });
  if (failure) {
    add("error", "Recent Copilot starts",
      `${failure.message} (Latest failing start: ${new Date(failure.startedAt).toLocaleString()}; starts after a fix are not affected.)`);
  } else {
    add("ok", "Recent Copilot starts", "No extension-loading failures in the last day of Copilot logs.");
  }
  return findings;
}
