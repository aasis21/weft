// SPDX-License-Identifier: Apache-2.0
// Launching Copilot for the phone: argv, launch token handoff into the new terminal, cleanup, and
// the launch state machine (connected, diagnosed failure, timeout).
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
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
    await promisify(execFile)("/bin/bash", [launcher], { timeout: 5_000 });
    assert.deepEqual(JSON.parse(readFileSync(captured, "utf8")), {
      args: ["-n", "Mac's $session", "--experimental", "--allow-all"], cwd: realpathSync(cwd), token: TOKEN,
    });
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

test("the session that dials in with the launch token binds the request and cancels its timers", async () => {
  const updates = [];
  const clock = manualTimers();
  let token;
  const launcher = createLauncher({
    onUpdate: (update) => updates.push(update),
    launch: async (options) => {
      token = options.launchToken;
      return { ok: true, launchMarker: null };
    },
    ...clock,
  });
  await launcher.launch({ requestId: "r1", cwd: "C:\\x", prompt: "hi" });
  assert.deepEqual(launcher.bind(token, "s1"), { requestId: "r1", prompt: "hi" });
  assert.equal(launcher.bind(token, "s1"), null, "a token binds once");
  assert.deepEqual(updates.map((update) => update.state), [LAUNCH_STATE.LAUNCHING, LAUNCH_STATE.CONNECTED]);
  assert.equal(updates[1].sessionId, "s1");
  assert.ok(clock.timers.every((timer) => timer.cleared));
});

test("no hello: a diagnosed cause closes the console and fails; otherwise the token times out", async () => {
  const closed = [];
  const clock = manualTimers();
  const updates = [];
  let diagnosis = { cause: "extensions-unavailable", message: "Copilot could not load extensions." };
  const launcher = createLauncher({
    onUpdate: (update) => updates.push(update),
    launch: async () => ({ ok: true, launchMarker: "weft-launch-1-x.cmd" }),
    diagnose: () => diagnosis,
    closeConsole: async (marker) => closed.push(marker),
    diagnoseAfterMs: 30,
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
  assert.equal(updates.at(-1).state, LAUNCH_STATE.LAUNCHING, "no cause: keep waiting");
  await clock.fire(120);
  assert.equal(updates.at(-1).state, LAUNCH_STATE.TIMEOUT);
  assert.equal(launcher.pending, 0);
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
