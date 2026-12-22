// SPDX-License-Identifier: Apache-2.0
// Launching Copilot for the phone: argv, launch token handoff into the new terminal, cleanup, and
// the launch state machine (connected, diagnosed failure, timeout).
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { LAUNCH_STATE } from "@aasis21/weft-shared";
import { createLaunchToken, createLauncher, detectTerminal, launchCopilotSession } from "../../src/station/launcher.mjs";

const cleanupFiles = [];
const cleanupDirs = [];
afterEach(() => {
  for (const file of cleanupFiles.splice(0)) {
    try {
      unlinkSync(file);
    } catch {
      // already gone
    }
  }
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}
const TOKEN = "tok_abcdefghijklmnopqrstuvwxyz012345";

test("terminal detection picks the attributable terminal per platform", () => {
  assert.equal(detectTerminal({ WT_SESSION: "1" }, "win32"), "windows-terminal");
  assert.equal(detectTerminal({}, "win32"), "windows-console");
  assert.equal(detectTerminal({}, "darwin"), "macos-terminal");
  assert.equal(detectTerminal({ GNOME_TERMINAL_SCREEN: "x" }, "linux"), "gnome-terminal");
  assert.equal(detectTerminal({}, "linux"), null);
  assert.match(createLaunchToken(), /^[A-Za-z0-9_-]{32}$/);
});

test("a headless launch spawns copilot directly with the launch token in its environment", async () => {
  const cwd = tempDir("weft-launch-direct-");
  const calls = [];
  const result = await launchCopilotSession({
    cwd, name: "brave-otter", mode: "allow-all", launchToken: TOKEN, platform: "linux", env: { PATH: "x" },
    spawnFn(command, args, options) {
      calls.push({ command, args, options });
      return { pid: 4321, unref() {} };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.pid, 4321, "a direct child is the Copilot process");
  assert.equal(calls[0].command, "copilot");
  assert.deepEqual(calls[0].args, ["-n", "brave-otter", "--experimental", "--allow-all"]);
  assert.equal(calls[0].options.cwd, cwd);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.env.WEFT_LAUNCH_TOKEN, TOKEN);
});

test("resume uses --resume=<id> without a name, and an unnamed start lets Copilot title it", async () => {
  const cwd = tempDir("weft-launch-resume-");
  const args = [];
  const spawnFn = (_command, argv) => {
    args.push(argv);
    return { unref() {} };
  };
  await launchCopilotSession({ cwd, resumeSessionId: "sid-123", name: "ignored", launchToken: TOKEN, platform: "linux", env: {}, spawnFn });
  await launchCopilotSession({ cwd, launchToken: TOKEN, platform: "linux", env: {}, spawnFn });
  assert.deepEqual(args, [["--resume=sid-123", "--experimental"], ["--experimental"]]);
});

test("Windows Terminal launches re-establish the token inside the new tab and expose a launch marker", async () => {
  const cwd = tempDir("weft-launch-wt-");
  let call;
  const result = await launchCopilotSession({
    cwd, name: "brave otter", mode: "allow-all", launchToken: TOKEN, platform: "win32", env: { WT_SESSION: "1" },
    spawnFn(command, argv, options) {
      call = { command, argv, options };
      return { unref() {} };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.pid, null, "the terminal broker is not the Copilot process");
  assert.match(result.launchMarker, /^weft-launch-\d+-[0-9a-f-]{36}\.cmd$/);
  assert.equal(call.command, "wt.exe");
  assert.deepEqual(call.argv.slice(0, 5), ["new-tab", "--startingDirectory", cwd, "cmd.exe", "/k"]);
  const launcher = call.argv.at(-1);
  cleanupFiles.push(launcher);
  const script = readFileSync(launcher, "utf8");
  assert.ok(script.includes(`set "WEFT_LAUNCH_TOKEN=${TOKEN}"`));
  assert.ok(script.includes(`cd /d "${cwd}"`));
  assert.ok(script.includes('copilot -n "brave otter" --experimental --allow-all'));
  assert.ok(script.includes(`type nul > "${launcher}.exit"`), "the script records Copilot's exit");
  assert.doesNotMatch(script, /WEFT_IDENTITY_FILE|WEFT_CHANNEL_ID/);
});

test("a background Windows Station opens an interactive console through a broker script", async () => {
  const cwd = tempDir("weft-launch-console-");
  let call;
  const result = await launchCopilotSession({
    cwd, name: "test % value", launchToken: TOKEN, platform: "win32", env: {},
    spawnFn(command, argv, options) {
      call = { command, argv, options };
      return { pid: 1, unref() {} };
    },
  });
  assert.equal(result.ok, true);
  assert.match(call.command, /cmd\.exe$/i);
  const broker = call.argv.at(-1);
  cleanupFiles.push(broker);
  const launcher = readFileSync(broker, "utf8").match(/\/k "([^"]+\.cmd)"/)[1].replaceAll("%%", "%");
  cleanupFiles.push(launcher);
  const body = readFileSync(launcher, "utf8");
  assert.match(body, /setlocal DisableDelayedExpansion/);
  assert.match(body, /copilot -n "test %% value"/);
});

test("macOS Terminal.app runs the launcher script, which carries the token and quoted arguments", async () => {
  const cwd = tempDir("weft-launch-mac-");
  const captured = join(cwd, "captured.json");
  const executable = join(cwd, "fake copilot's $cli.mjs");
  writeFileSync(executable, `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(captured)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), token: process.env.WEFT_LAUNCH_TOKEN }));
`, { mode: 0o700 });
  let launcher;
  const result = await launchCopilotSession({
    cwd, name: "Mac's $session", mode: "allow-all", launchToken: TOKEN, platform: "darwin", env: {}, copilotExecutable: executable,
    spawnFn(command, argv, options) {
      assert.equal(command, "osascript");
      assert.equal(options.shell, false);
      launcher = argv.at(-1);
      cleanupFiles.push(launcher);
      const child = new EventEmitter();
      child.unref = () => {};
      queueMicrotask(() => child.emit("close", 0));
      return child;
    },
  });
  assert.equal(result.ok, true, result.error);
  assert.match(readFileSync(launcher, "utf8"), new RegExp(`export WEFT_LAUNCH_TOKEN='${TOKEN}'`));
  if (process.platform !== "win32") {
    cleanupFiles.push(`${launcher}.exit`);
    assert.equal(await result.exited(), false);
    await promisify(execFile)("/bin/bash", [launcher], { timeout: 5_000 });
    assert.deepEqual(JSON.parse(readFileSync(captured, "utf8")), {
      args: ["-n", "Mac's $session", "--experimental", "--allow-all"], cwd: realpathSync(cwd), token: TOKEN,
    });
    assert.equal(await result.exited(), true, "the script records Copilot's exit");
    assert.equal(existsSync(`${launcher}.exit`), false, "and Station removes the record");
  }
});

test("a failed spawn or terminal broker reports failure and removes its scripts", async () => {
  const cwd = tempDir("weft-launch-failed-");
  const files = [];
  const broken = await launchCopilotSession({
    cwd, launchToken: TOKEN, platform: "win32", env: { WT_SESSION: "1" },
    spawnFn(_command, argv) {
      files.push(argv.at(-1));
      const child = new EventEmitter();
      child.unref = () => {};
      setImmediate(() => { child.emit("spawn"); child.emit("close", 1); });
      return child;
    },
  });
  assert.equal(broken.ok, false);
  assert.match(broken.error, /Terminal launcher exited with code 1/);
  assert.ok(files.every((file) => !existsSync(file)));

  const thrown = await launchCopilotSession({ cwd, launchToken: TOKEN, platform: "linux", env: {}, spawnFn() { throw new Error("boom"); } });
  assert.deepEqual([thrown.ok, thrown.error], [false, "boom"]);
  const asyncError = await launchCopilotSession({
    cwd, launchToken: TOKEN, platform: "linux", env: {},
    spawnFn() {
      const child = new EventEmitter();
      child.unref = () => {};
      queueMicrotask(() => child.emit("error", new Error("async boom")));
      return child;
    },
  });
  assert.deepEqual([asyncError.ok, asyncError.error], [false, "async boom"]);
  assert.deepEqual(await launchCopilotSession({ cwd, platform: "linux" }), { ok: false, error: "A launch token is required." });
});

test("on Windows the console script records Copilot's exit, whatever Copilot's exit code", { skip: process.platform !== "win32" }, async () => {
  const cwd = tempDir("weft-launch-exit-");
  let launcher;
  // Node rejects Copilot's arguments and exits at once: a Copilot that dies before dialling in.
  const result = await launchCopilotSession({
    cwd, resumeSessionId: "sid-1", launchToken: TOKEN, platform: "win32", env: { WT_SESSION: "1" }, copilotExecutable: process.execPath,
    spawnFn(_command, argv) {
      launcher = argv.at(-1);
      cleanupFiles.push(launcher, `${launcher}.exit`);
      return { unref() {} };
    },
    findConsole: async () => null,
  });
  assert.equal(await result.exited(), false);
  await promisify(execFile)(process.env.ComSpec || "cmd.exe", ["/d", "/c", launcher], { cwd, windowsHide: true, timeout: 10_000 })
    .catch(() => {});
  assert.equal(existsSync(`${launcher}.exit`), true);
  assert.equal(await result.exited(), true);
  assert.equal(existsSync(`${launcher}.exit`), false, "Station removes the record");
});

test("on Windows a console's Copilot is found once and then watched by process id", async () => {
  const cwd = tempDir("weft-launch-watch-");
  const lookups = [];
  const alive = new Set([11, 20]);
  const launchWith = (found) => launchCopilotSession({
    cwd, launchToken: TOKEN, platform: "win32", env: {},
    spawnFn(_command, argv) {
      cleanupFiles.push(argv.at(-1));
      cleanupFiles.push(readFileSync(argv.at(-1), "utf8").match(/\/k "([^"]+\.cmd)"/)[1]);
      const child = new EventEmitter();
      child.unref = () => {};
      setImmediate(() => child.emit("close", 0));
      return child;
    },
    findConsole: async (marker, options) => {
      lookups.push({ marker, options });
      return found.shift() ?? null;
    },
    isAlive: (pid) => alive.has(pid),
  });

  const running = await launchWith([null, { consolePid: 10, copilotPid: 11 }]);
  assert.equal(await running.exited(), false, "the console is not open yet");
  assert.equal(await running.exited(), false, "found: Copilot is running");
  assert.equal(await running.exited(), false);
  assert.equal(lookups.length, 2, "no further queries once found");
  assert.equal(lookups[0].marker, running.launchMarker);
  alive.delete(11);
  assert.equal(await running.exited(), true, "Copilot exited, or its console was closed");

  const crashed = await launchWith([{ consolePid: 20, copilotPid: 0 }, { consolePid: 20, copilotPid: 0 }]);
  assert.equal(await crashed.exited(), false, "a console running nothing is checked once more");
  assert.equal(await crashed.exited(), true);
});

// ---- launch state machine ----------------------------------------------------------------------

function manualTimers() {
  const timers = [];
  return {
    timers,
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => { timer.cleared = true; },
    fire: async (ms) => {
      for (const timer of timers.filter((item) => item.ms === ms && !item.cleared)) {
        timer.cleared = true;
        await timer.fn();
      }
    },
  };
}

test("the session that dials in with the launch token binds the request and stops watching the launch", async () => {
  const updates = [];
  const logs = [];
  const clock = manualTimers();
  let token;
  let checks = 0;
  const launcher = createLauncher({
    onUpdate: (update) => updates.push(update),
    launch: async (options) => {
      token = options.launchToken;
      return { ok: true, launchMarker: null, exited: async () => { checks += 1; return false; } };
    },
    diagnose: async () => null,
    pollMs: 2_000,
    log: (event, fields) => logs.push({ event, fields }),
    ...clock,
  });
  await launcher.launch({ requestId: "r1", cwd: "C:\\x", prompt: "hi" });
  await clock.fire(2_000);
  assert.equal(checks, 1);
  assert.deepEqual(launcher.bind(token, "s1"), { requestId: "r1", prompt: "hi" });
  assert.equal(launcher.bind(token, "s1"), null, "a token binds once");
  assert.deepEqual(updates.map((update) => update.state), [LAUNCH_STATE.LAUNCHING, LAUNCH_STATE.CONNECTED]);
  assert.equal(updates[1].sessionId, "s1");
  assert.ok(clock.timers.every((timer) => timer.cleared), "no poll or token timer is left");
  await clock.fire(2_000);
  assert.equal(checks, 1, "the liveness poll stopped");
  assert.deepEqual(logs.find((entry) => entry.event === "launch.result").fields,
    { kind: "start", state: LAUNCH_STATE.CONNECTED, reason: undefined, sessionId: "s1" });
});

test("a launched Copilot that exits before dialling in fails the launch at the next poll", async () => {
  const updates = [];
  const logs = [];
  const clock = manualTimers();
  const diagnoses = [];
  let exited = false;
  let diagnosis = null;
  const launcher = createLauncher({
    onUpdate: (update) => updates.push(update),
    launch: async () => ({ ok: true, launchMarker: "weft-launch-1-x.cmd", exited: async () => exited }),
    diagnose: async (options) => { diagnoses.push(options); return options.exited ? diagnosis : null; },
    closeConsole: async () => assert.fail("an exited launch leaves its console for the user to read"),
    pollMs: 2_000,
    tokenTtlMs: 120_000,
    now: () => 5_000,
    log: (event, fields) => logs.push({ event, fields }),
    ...clock,
  });
  await launcher.launch({ requestId: "a", cwd: "/x", resumeSessionId: "sid-1" });
  await clock.fire(2_000);
  assert.equal(updates.at(-1).state, LAUNCH_STATE.LAUNCHING, "still running: keep waiting");
  exited = true;
  await clock.fire(2_000);
  assert.deepEqual(updates.at(-1), {
    requestId: "a", state: LAUNCH_STATE.FAILED, reason: "copilot-exited",
    message: "Copilot closed on the laptop before it connected to Weft. Try again, or check its terminal on the laptop.",
  });
  assert.deepEqual(diagnoses.map((options) => options.exited), [false, true]);
  assert.ok(clock.timers.every((timer) => timer.cleared), "the token timer is cancelled too");
  assert.equal(launcher.pending, 0);
  assert.deepEqual(logs.find((entry) => entry.event === "launch.copilot_exited").fields, { kind: "resume", elapsedMs: 0 });
  assert.deepEqual(logs.find((entry) => entry.event === "launch.result").fields,
    { kind: "resume", state: LAUNCH_STATE.FAILED, reason: "copilot-exited", sessionId: "sid-1" });

  diagnosis = { cause: "session-in-use", message: "Copilot closed because this session is open in another Copilot window." };
  await launcher.launch({ requestId: "b", cwd: "/x" });
  await clock.fire(2_000);
  assert.deepEqual(updates.at(-1), {
    requestId: "b", state: LAUNCH_STATE.FAILED, reason: "copilot-exited", message: diagnosis.message,
  }, "a cause in Copilot's log explains the exit");
});

test("a real launched process that exits before dialling in fails within seconds", async () => {
  const cwd = tempDir("weft-launch-real-");
  const updates = [];
  let ticks = 0;
  const ticker = setInterval(() => { ticks += 1; }, 20);
  const startedAt = Date.now();
  try {
    const launcher = createLauncher({
      onUpdate: (update) => updates.push(update),
      // Node rejects Copilot's arguments and exits at once.
      launch: (options) => launchCopilotSession({
        ...options, platform: "linux", env: {}, copilotExecutable: process.execPath,
        spawnFn: (command, args, spawnOptions) => spawn(command, args, { ...spawnOptions, windowsHide: true }),
      }),
      diagnose: async () => null,
      pollMs: 100,
      tokenTtlMs: 30_000,
    });
    await launcher.launch({ requestId: "real", cwd, resumeSessionId: "sid-1" });
    while (!updates.some((update) => update.state !== LAUNCH_STATE.LAUNCHING) && Date.now() - startedAt < 5_000) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(updates.at(-1).reason, "copilot-exited");
    assert.ok(Date.now() - startedAt < 5_000);
    assert.ok(ticks > 0, "the event loop kept running throughout");
  } finally {
    clearInterval(ticker);
  }
});

test("no hello: a diagnosed cause closes the console and fails; otherwise the token times out", async () => {
  const closed = [];
  const clock = manualTimers();
  const updates = [];
  let diagnosis = { cause: "extensions-unavailable", message: "Copilot could not load extensions." };
  const launcher = createLauncher({
    onUpdate: (update) => updates.push(update),
    launch: async () => ({ ok: true, launchMarker: "weft-launch-1-x.cmd" }),
    diagnose: async () => diagnosis,
    closeConsole: async (marker) => closed.push(marker),
    pollMs: 30,
    tokenTtlMs: 120,
    ...clock,
  });
  await launcher.launch({ requestId: "a", cwd: "/x" });
  await clock.fire(30);
  assert.deepEqual(updates.at(-1), { requestId: "a", state: LAUNCH_STATE.FAILED, reason: "extensions-unavailable", message: "Copilot could not load extensions." });
  assert.deepEqual(closed, ["weft-launch-1-x.cmd"]);

  diagnosis = null;
  await launcher.launch({ requestId: "b", cwd: "/x" });
  await clock.fire(30);
  await clock.fire(30);
  assert.equal(updates.at(-1).state, LAUNCH_STATE.LAUNCHING, "no cause: keep waiting");
  await clock.fire(120);
  assert.equal(updates.at(-1).state, LAUNCH_STATE.TIMEOUT);
  assert.equal(launcher.pending, 0);
  assert.ok(clock.timers.every((timer) => timer.cleared), "the poll stops at the timeout");
});

test("a launch that cannot start fails at once, and stopping Station fails what is pending", async () => {
  const updates = [];
  const launcher = createLauncher({
    onUpdate: (update) => updates.push(update),
    launch: async ({ cwd }) => (cwd === "/bad" ? { ok: false, error: "spawn failed" } : { ok: true }),
    ...manualTimers(),
  });
  await launcher.launch({ requestId: "bad", cwd: "/bad" });
  assert.deepEqual(updates.at(-1), { requestId: "bad", state: LAUNCH_STATE.FAILED, reason: "launch-failed", message: "spawn failed" });
  await launcher.launch({ requestId: "pending", cwd: "/ok" });
  launcher.stop();
  assert.equal(updates.at(-1).requestId, "pending");
  assert.equal(updates.at(-1).reason, "station-stopping");
});
