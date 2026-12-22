// SPDX-License-Identifier: Apache-2.0
//
// Start or resume Copilot for the phone (LLD section 10). Copilot opens in a visible terminal when
// one can be attributed (Windows Terminal, the Windows console, Terminal.app, GNOME Terminal), or
// directly otherwise. Each launch carries a random launch token in WEFT_LAUNCH_TOKEN; the session's
// pipe hello returns it and Station binds it to the phone's request:
//
//   launching ─ hello with the token ─▶ connected
//       │ after LAUNCH_DIAGNOSE_AFTER_MS without it: Copilot's logs explain why
//       ├─ cause found ─▶ close the console, failed{reason, message}
//       └─ none ─▶ token expires after LAUNCH_TOKEN_TTL_MS ─▶ timeout
import { spawn as childSpawn } from "node:child_process";
import { closeSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LAUNCH_STATE, STATION_TIMING } from "@aasis21/weft-shared";
import { closeLaunchedConsole, diagnoseCopilotLaunch, launchMarkerOf } from "../copilotHealth.mjs";
import { timeBlocking } from "../slowOperations.mjs";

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
 * (named only when `name` is given). Returns { ok, pid, launchMarker } or { ok: false, error }.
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
    log("launch.requested", { terminal: terminal ?? "direct" });
    const launch = timeBlocking("launch.prepare", () => buildLaunch({ terminal, cwd, copilotArgs, launchToken, platform, copilotExecutable }));
    if (launch.launcherFile) cleanup.push(launch.launcherFile);
    if (launch.brokerFile) cleanup.push(launch.brokerFile);
    const child = timeBlocking("launch.spawn", () => spawnFn(launch.command, launch.args, { cwd, env, detached: true, stdio: "ignore", shell: false }));
    await waitForSpawn(child, terminal !== null);
    log("launch.broker_confirmed", { terminal: terminal ?? "direct", elapsedMs: Date.now() - startedAt });
    child?.unref?.();
    return {
      ok: true,
      pid: terminal === null && Number.isInteger(child?.pid) && child.pid > 0 ? child.pid : null,
      launchMarker: launch.launcherFile ? launchMarkerOf(launch.launcherFile) : null,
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
// throwaway launcher script. Its file name is also the handle used to close a failed launch.
function writeLauncherScript({ platform, launchToken, cwd, copilotArgs, copilotExecutable = "copilot" }) {
  const isWindows = platform === "win32";
  const file = join(tmpdir(), `weft-launch-${process.pid}-${randomUUID()}.${isWindows ? "cmd" : "sh"}`);
  const body = isWindows
    ? "@echo off\r\n" +
      "setlocal DisableDelayedExpansion\r\n" +
      `set "WEFT_LAUNCH_TOKEN=${cmdSetValue(launchToken)}"\r\n` +
      `cd /d "${cmdSetValue(cwd)}"\r\n` +
      `${cmdArg(copilotExecutable)} ${copilotArgs.map(cmdArg).join(" ")}\r\n`
    : "#!/bin/bash\n" +
      `export WEFT_LAUNCH_TOKEN=${shSingleQuote(launchToken)}\n` +
      `cd ${shSingleQuote(cwd)}\n` +
      `exec ${shSingleQuote(copilotExecutable)} ${copilotArgs.map(shSingleQuote).join(" ")}\n`;
  const fd = openSync(file, "wx", isWindows ? 0o600 : 0o700);
  try {
    writeFileSync(fd, body, "utf8");
  } finally {
    closeSync(fd);
  }
  return file;
}

function buildLaunch({ terminal, cwd, copilotArgs, launchToken, platform = process.platform, copilotExecutable = "copilot" }) {
  const script = () => writeLauncherScript({ platform, launchToken, cwd, copilotArgs, copilotExecutable });
  if (terminal === "windows-terminal") {
    const launcherFile = script();
    return { command: "wt.exe", args: ["new-tab", "--startingDirectory", cwd, "cmd.exe", "/k", launcherFile], launcherFile };
  }
  if (terminal === "windows-console") {
    const launcherFile = script();
    const brokerFile = `${launcherFile}.broker.cmd`;
    writeFileSync(brokerFile, `@echo off\r\nstart "" "%ComSpec%" /d /k "${cmdSetValue(launcherFile)}"\r\n`, { flag: "wx", mode: 0o600 });
    return { command: process.env.ComSpec || "cmd.exe", args: ["/d", "/c", brokerFile], launcherFile, brokerFile };
  }
  if (terminal === "macos-terminal") {
    const launcherFile = script();
    const appleScript = [
      "on run argv",
      "set launcher to item 1 of argv",
      "tell application \"Terminal\" to do script \"bash \" & quoted form of launcher",
      "end run",
    ].join("\n");
    return { command: "osascript", args: ["-e", appleScript, launcherFile], launcherFile };
  }
  if (terminal === "gnome-terminal") {
    const launcherFile = script();
    return { command: "gnome-terminal", args: [`--working-directory=${cwd}`, "--", "bash", launcherFile], launcherFile };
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
  diagnose = diagnoseCopilotLaunch,
  closeConsole = closeLaunchedConsole,
  diagnoseAfterMs = STATION_TIMING.LAUNCH_DIAGNOSE_AFTER_MS,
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
  const pending = new Map(); // launchToken -> { requestId, startedAt, launchMarker, timers, prompt }
  let stopped = false;

  function report(update) {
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
    report({ requestId: entry.requestId, ...update });
    return entry;
  }

  async function diagnoseLater(token) {
    const entry = pending.get(token);
    if (!entry) return;
    let cause = null;
    try {
      cause = await timeBlocking("launch.diagnose", () => diagnose({ since: entry.startedAt }));
    } catch {
      cause = null;
    }
    if (!cause || !pending.has(token)) return;
    const reason = cause.cause ?? cause.reason ?? "launch-failed";
    log("launch.diagnosed", { reason }, "warn");
    if (entry.launchMarker) await Promise.resolve(closeConsole(entry.launchMarker)).catch(() => {});
    finish(token, { state: LAUNCH_STATE.FAILED, reason, message: cause.message ?? null });
  }

  return {
    /**
     * Launch Copilot for a phone request. `cwd` must already be policy-approved. Resolves with the
     * launch token once the console started or the launch failed.
     */
    async launch({ requestId, cwd, name = null, mode = "default", resumeSessionId = null, prompt = null }) {
      if (stopped) {
        report({ requestId, state: LAUNCH_STATE.FAILED, reason: "station-stopping", message: "Station is shutting down." });
        return null;
      }
      const token = createLaunchToken();
      const entry = { requestId, startedAt: now(), launchMarker: null, timers: [], prompt };
      pending.set(token, entry);
      report({ requestId, state: LAUNCH_STATE.LAUNCHING });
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
      entry.timers.push(setTimer(() => diagnoseLater(token), diagnoseAfterMs));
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
