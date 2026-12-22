// SPDX-License-Identifier: Apache-2.0
//
// Start or resume Copilot for the phone (LLD section 10). Copilot opens in a visible terminal when
// one can be attributed (Windows Terminal, the Windows console, Terminal.app, GNOME Terminal), or
// directly otherwise. Each launch carries a random launch token in WEFT_LAUNCH_TOKEN; the session's
// pipe hello returns it and Station binds it to the phone's request:
//
//   launching ─ hello with the token ─▶ connected
//       │ every LAUNCH_POLL_MS without it (asynchronous checks only):
//       ├─ the launched Copilot exited (or its console closed) ─▶ failed{copilot-exited, message}
//       ├─ Copilot's logs say it loaded no extensions ─▶ close the console, failed{reason, message}
//       └─ neither ─▶ token expires after LAUNCH_TOKEN_TTL_MS ─▶ timeout
import { spawn as childSpawn } from "node:child_process";
import { closeSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { unlink as unlinkAsync } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LAUNCH_STATE, STATION_TIMING } from "@aasis21/weft-shared";
import {
  closeLaunchedConsole, COPILOT_EXITED_MESSAGE, diagnoseLaunchedCopilot, findLaunchedConsole, launchMarkerOf,
} from "../copilotHealth.mjs";
import { timeBlocking } from "../slowOperations.mjs";
import { isPidAlive } from "../weftHome.mjs";

/** A Windows console lookup is a PowerShell query; a launch tries it this many times at most. */
const CONSOLE_LOOKUPS = 4;

export function detectTerminal(env = process.env, platform = process.platform) {
  if (platform === "win32") return env.WT_SESSION ? "windows-terminal" : "windows-console";
  if (platform === "darwin") return "macos-terminal";
  if (platform === "linux" && (env.GNOME_TERMINAL_SCREEN || env.GNOME_TERMINAL_SERVICE)) {
    return "gnome-terminal";
  }
  return null;
}

export function createLaunchToken() {
  return randomBytes(24).toString("base64url");
}

/**
 * Spawn Copilot in `cwd`. `resumeSessionId` resumes a saved session; otherwise a fresh one starts
 * (named only when `name` is given). Returns { ok, pid, launchMarker, exited } or { ok: false, error },
 * where `exited()` resolves true once the launched Copilot is gone (asynchronous checks only).
 */
export async function launchCopilotSession({
  cwd,
  name = null,
  mode = "ask",
  resumeSessionId = null,
  launchToken,
  spawnFn = childSpawn,
  platform = process.platform,
  env: baseEnv = process.env,
  copilotExecutable = "copilot",
  log = () => {},
  findConsole = findLaunchedConsole,
  isAlive = isPidAlive,
} = {}) {
  if (!cwd) return { ok: false, error: "A folder is required." };
  if (typeof launchToken !== "string" || !launchToken) return { ok: false, error: "A launch token is required." };
  const cleanup = [];
  const startedAt = Date.now();
  try {
    // `--resume=<id>` uses the attached-value form so the CLI never treats the id as a positional.
    // A fresh session is named only when the user chose a name, so Copilot can title it itself.
    const copilotArgs = resumeSessionId ? [`--resume=${resumeSessionId}`] : name ? ["-n", name] : [];
    // Newer CLIs load extensions only in experimental mode; Weft is an extension.
    copilotArgs.push("--experimental");
    if (mode === "allow-all") copilotArgs.push("--allow-all");
    const env = { ...baseEnv, WEFT_LAUNCH_TOKEN: launchToken };
    const terminal = detectTerminal(baseEnv, platform);
    log("launch.requested", {
      terminal: terminal ?? "direct", kind: resumeSessionId ? "resume" : "start", sessionId: resumeSessionId ?? undefined,
    });
    const launch = timeBlocking("launch.prepare", () => buildLaunch({ terminal, cwd, copilotArgs, launchToken, platform, copilotExecutable }));
    if (launch.launcherFile) cleanup.push(launch.launcherFile);
    if (launch.brokerFile) cleanup.push(launch.brokerFile);
    const child = timeBlocking("launch.spawn", () => spawnFn(launch.command, launch.args, { cwd, env, detached: true, stdio: "ignore", shell: false }));
    const childExited = terminal === null ? watchChildExit(child) : null;
    await waitForSpawn(child, terminal !== null);
    log("launch.broker_confirmed", { terminal: terminal ?? "direct", elapsedMs: Date.now() - startedAt });
    child?.unref?.();
    const launchMarker = launch.launcherFile ? launchMarkerOf(launch.launcherFile) : null;
    return {
      ok: true,
      pid: terminal === null && Number.isInteger(child?.pid) && child.pid > 0 ? child.pid : null,
      launchMarker,
      exited: childExited ?? watchLauncherExit({ exitFile: launch.exitFile, launchMarker, platform, findConsole, isAlive }),
    };
  } catch (err) {
    log("launch.failed", { code: err?.code ?? err?.name ?? "Error", elapsedMs: Date.now() - startedAt }, "error");
    for (const file of cleanup) {
      try {
        unlinkSync(file);
      } catch {
        // best-effort cleanup after a failed spawn.
      }
    }
    return { ok: false, error: err?.message ?? String(err) };
  }
}

// A direct launch's child is Copilot itself (its forerunner waits for the relaunched process).
function watchChildExit(child) {
  let exited = false;
  child?.once?.("exit", () => { exited = true; });
  return async () => exited || (Number.isInteger(child?.exitCode) || Boolean(child?.signalCode));
}

/**
 * A terminal launch is gone once its script recorded Copilot's exit (the console stays open). On
 * Windows, where an npm-installed `copilot.cmd` never returns to the script, Station also finds the
 * console and the Copilot it started once, then checks their process ids.
 */
function watchLauncherExit({ exitFile, launchMarker, platform, findConsole, isAlive }) {
  let consolePid = 0;
  let copilotPid = 0;
  let lookups = 0;
  let consoleWithoutCopilot = 0;
  return async () => {
    // Removing the exit file both detects it and cleans it up.
    if (exitFile && await unlinkAsync(exitFile).then(() => true, (error) => error?.code !== "ENOENT")) return true;
    if (copilotPid > 0) return !isAlive(copilotPid);
    if (consolePid > 0 && !isAlive(consolePid)) return true;
    if (platform !== "win32" || !launchMarker || lookups >= CONSOLE_LOOKUPS) return false;
    lookups += 1;
    const found = await findConsole(launchMarker, { platform });
    if (!found?.consolePid) return false; // a Windows Terminal tab can take seconds to open
    consolePid = found.consolePid;
    copilotPid = found.copilotPid;
    if (copilotPid > 0) return false;
    // The console runs nothing: Copilot already exited. Seen twice so a console still starting it is not mistaken.
    consoleWithoutCopilot += 1;
    return consoleWithoutCopilot >= 2;
  };
}

function waitForSpawn(child, waitForExit = false) {
  if (!child || typeof child.once !== "function") return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      child.removeListener?.("spawn", onSpawn);
      child.removeListener?.("error", onError);
      child.removeListener?.("close", onClose);
      clearTimeout(timer);
      fn(value);
    };
    const onSpawn = () => { if (!waitForExit) finish(resolve); };
    const onError = (err) => finish(reject, err);
    const onClose = (code) => code === 0 ? finish(resolve)
      : finish(reject, Object.assign(new Error(`Terminal launcher exited with code ${code ?? "unknown"}; Copilot startup was not confirmed.`),
        { code: "TERMINAL_LAUNCH_FAILED" }));
    const timer = waitForExit ? setTimeout(() => finish(reject,
      Object.assign(new Error("Terminal launcher did not confirm startup within 15 seconds."), { code: "TERMINAL_LAUNCH_TIMEOUT" })), 15_000) : null;
    child.once("spawn", onSpawn);
    child.once("error", onError);
    if (waitForExit) child.once("close", onClose);
  });
}

// A cmd.exe batch value inside `set "VAR=..."` needs no escaping except a literal double-quote.
function cmdSetValue(value) {
  return String(value).replace(/"/g, "").replaceAll("%", "%%");
}

// Quote one copilot argument for a cmd.exe batch line.
function cmdArg(value) {
  const s = String(value).replaceAll("%", "%%");
  if (s.length && !/[\s"&|<>^()]/.test(s)) return s;
  return `"${s.replace(/"/g, "")}"`;
}

function shSingleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

// Terminal brokers (Windows Terminal, Terminal.app, gnome-terminal-server) start tabs under their
// own captured environment, so the launch token is re-established inside the new shell by a
// throwaway launcher script. Its file name is also the handle used to close a failed launch. When
// Copilot exits, the script creates `<script>.exit` so Station learns it without a process query.
function writeLauncherScript({ platform, launchToken, cwd, copilotArgs, copilotExecutable = "copilot" }) {
  const isWindows = platform === "win32";
  const file = join(tmpdir(), `weft-launch-${process.pid}-${randomUUID()}.${isWindows ? "cmd" : "sh"}`);
  const exitFile = `${file}.exit`;
  const body = isWindows
    ? "@echo off\r\n" +
      "setlocal DisableDelayedExpansion\r\n" +
      `set "WEFT_LAUNCH_TOKEN=${cmdSetValue(launchToken)}"\r\n` +
      `cd /d "${cmdSetValue(cwd)}"\r\n` +
      `${cmdArg(copilotExecutable)} ${copilotArgs.map(cmdArg).join(" ")}\r\n` +
      `type nul > "${cmdSetValue(exitFile)}"\r\n`
    : "#!/bin/bash\n" +
      `export WEFT_LAUNCH_TOKEN=${shSingleQuote(launchToken)}\n` +
      `cd ${shSingleQuote(cwd)}\n` +
      `${shSingleQuote(copilotExecutable)} ${copilotArgs.map(shSingleQuote).join(" ")}\n` +
      `: > ${shSingleQuote(exitFile)}\n`;
  const fd = openSync(file, "wx", isWindows ? 0o600 : 0o700);
  try {
    writeFileSync(fd, body, "utf8");
  } finally {
    closeSync(fd);
  }
  return { launcherFile: file, exitFile };
}

function buildLaunch({ terminal, cwd, copilotArgs, launchToken, platform = process.platform, copilotExecutable = "copilot" }) {
  const script = () => writeLauncherScript({ platform, launchToken, cwd, copilotArgs, copilotExecutable });
  if (terminal === "windows-terminal") {
    const { launcherFile, exitFile } = script();
    return { command: "wt.exe", args: ["new-tab", "--startingDirectory", cwd, "cmd.exe", "/k", launcherFile], launcherFile, exitFile };
  }
  if (terminal === "windows-console") {
    const { launcherFile, exitFile } = script();
    const brokerFile = `${launcherFile}.broker.cmd`;
    writeFileSync(brokerFile, `@echo off\r\nstart "" "%ComSpec%" /d /k "${cmdSetValue(launcherFile)}"\r\n`, { flag: "wx", mode: 0o600 });
    return { command: process.env.ComSpec || "cmd.exe", args: ["/d", "/c", brokerFile], launcherFile, exitFile, brokerFile };
  }
  if (terminal === "macos-terminal") {
    const { launcherFile, exitFile } = script();
    const appleScript = [
      "on run argv",
      "set launcher to item 1 of argv",
      "tell application \"Terminal\" to do script \"bash \" & quoted form of launcher",
      "end run",
    ].join("\n");
    return { command: "osascript", args: ["-e", appleScript, launcherFile], launcherFile, exitFile };
  }
  if (terminal === "gnome-terminal") {
    const { launcherFile, exitFile } = script();
    return { command: "gnome-terminal", args: [`--working-directory=${cwd}`, "--", "bash", launcherFile], launcherFile, exitFile };
  }
  return { command: copilotExecutable, args: copilotArgs };
}

/**
 * Launch tracking for Station. `onUpdate({ requestId, state, sessionId?, reason?, message? })`
 * reports every LAUNCH_STATE transition of a request.
 */
export function createLauncher({
  onUpdate = () => {},
  launch = launchCopilotSession,
  diagnose = diagnoseLaunchedCopilot,
  closeConsole = closeLaunchedConsole,
  pollMs = STATION_TIMING.LAUNCH_POLL_MS,
  tokenTtlMs = STATION_TIMING.LAUNCH_TOKEN_TTL_MS,
  now = Date.now,
  log = () => {},
  setTimer = (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearTimer = (handle) => clearTimeout(handle),
} = {}) {
  // launchToken -> { requestId, kind, resumeSessionId, startedAt, launchMarker, exited, timers, pollTimer, prompt }
  const pending = new Map();
  let stopped = false;

  function report(update, { kind, resumeSessionId = null } = {}) {
    if (update.state !== LAUNCH_STATE.LAUNCHING) {
      log("launch.result", {
        kind, state: update.state, reason: update.reason ?? undefined, sessionId: update.sessionId ?? resumeSessionId ?? undefined,
      }, update.state === LAUNCH_STATE.CONNECTED ? "info" : "warn");
    }
    try {
      onUpdate(update);
    } catch {
      // observers are best-effort
    }
  }

  function finish(token, update) {
    const entry = pending.get(token);
    if (!entry) return null;
    pending.delete(token);
    for (const timer of entry.timers) clearTimer(timer);
    if (entry.pollTimer) clearTimer(entry.pollTimer);
    entry.pollTimer = null;
    report({ requestId: entry.requestId, ...update }, entry);
    return entry;
  }

  function schedulePoll(token) {
    const entry = pending.get(token);
    if (entry) entry.pollTimer = setTimer(() => poll(token), pollMs);
  }

  // One check at a time, each asynchronous: did the launched Copilot exit, or do its logs explain
  // why it cannot connect? Stops once the launch binds, fails or times out.
  async function poll(token) {
    const entry = pending.get(token);
    if (!entry) return;
    entry.pollTimer = null;
    let exited = false;
    try {
      exited = Boolean(await entry.exited?.());
    } catch {
      exited = false;
    }
    if (!pending.has(token)) return;
    if (exited) log("launch.copilot_exited", { kind: entry.kind, elapsedMs: now() - entry.startedAt }, "warn");
    let cause = null;
    try {
      cause = await timeBlocking("launch.diagnose", () => diagnose({ since: entry.startedAt, exited }));
    } catch {
      cause = null;
    }
    if (!pending.has(token)) return;
    if (cause) log("launch.diagnosed", { reason: cause.cause ?? cause.reason ?? "launch-failed" }, "warn");
    if (exited) {
      finish(token, { state: LAUNCH_STATE.FAILED, reason: "copilot-exited", message: cause?.message ?? COPILOT_EXITED_MESSAGE });
      return;
    }
    if (cause) {
      // Copilot is running without Weft: close its console so it does not linger on the laptop.
      if (entry.launchMarker) await Promise.resolve(closeConsole(entry.launchMarker)).catch(() => {});
      finish(token, { state: LAUNCH_STATE.FAILED, reason: cause.cause ?? cause.reason ?? "launch-failed", message: cause.message ?? null });
      return;
    }
    schedulePoll(token);
  }

  return {
    /**
     * Launch Copilot for a phone request. `cwd` must already be policy-approved. Resolves with the
     * launch token once the console started or the launch failed.
     */
    async launch({ requestId, cwd, name = null, mode = "default", resumeSessionId = null, prompt = null }) {
      const kind = resumeSessionId ? "resume" : "start";
      if (stopped) {
        report({ requestId, state: LAUNCH_STATE.FAILED, reason: "station-stopping", message: "Station is shutting down." }, { kind, resumeSessionId });
        return null;
      }
      const token = createLaunchToken();
      const entry = {
        requestId, kind, resumeSessionId, startedAt: now(), launchMarker: null, exited: null, timers: [], pollTimer: null, prompt,
      };
      pending.set(token, entry);
      report({ requestId, state: LAUNCH_STATE.LAUNCHING }, entry);
      let result;
      try {
        result = await launch({ cwd, name, mode, resumeSessionId, launchToken: token, log });
      } catch (error) {
        result = { ok: false, error: error?.message ?? String(error) };
      }
      if (!pending.has(token)) return token;
      if (!result?.ok) {
        finish(token, { state: LAUNCH_STATE.FAILED, reason: "launch-failed", message: result?.error ?? "Copilot could not be started." });
        return token;
      }
      entry.launchMarker = result.launchMarker ?? null;
      entry.exited = typeof result.exited === "function" ? result.exited : null;
      schedulePoll(token);
      entry.timers.push(setTimer(() => {
        finish(token, {
          state: LAUNCH_STATE.TIMEOUT,
          reason: "no-session",
          message: "Copilot started but did not connect to Weft. Check the new terminal on the laptop.",
        });
      }, tokenTtlMs));
      return token;
    },
    /** A session's hello carried `token`: that launch connected. Returns { requestId, prompt } or null. */
    bind(token, sessionId) {
      if (typeof token !== "string" || !pending.has(token)) return null;
      const entry = finish(token, { state: LAUNCH_STATE.CONNECTED, sessionId });
      return { requestId: entry.requestId, prompt: entry.prompt };
    },
    get pending() {
      return pending.size;
    },
    stop() {
      stopped = true;
      for (const token of [...pending.keys()]) {
        finish(token, { state: LAUNCH_STATE.FAILED, reason: "station-stopping", message: "Station stopped before Copilot connected." });
      }
    },
  };
}
