// SPDX-License-Identifier: Apache-2.0
// Station lifecycle: the Windows task and supervisor scripts, the macOS LaunchAgent, the Linux
// detached supervisor, the event-loop watchdog, wake detection and the status file. No real
// scheduled task, launchd job or child process is created.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEventLoopWatchdog, createNetworkFingerprintReader, createWakeDetector, describeExitCode, legacyRelayTaskName, networkFingerprint,
  nextSupervisorDelay, readStationRestarts, runStationSupervisor, STATION_LAUNCH_AGENT_LABEL, stationLaunchAgentPath,
  stationLaunchAgentPlist, stationServiceOperation, stationSupervisorScript, stationTaskName, stationTaskScript,
  stationStopMarkerPath, STATION_SUPERVISOR_FILE, startEventLoopWatchdog, waitForStationStatus,
} from "../../src/station/lifecycle.mjs";
import { blockingOperationSince, timeBlocking } from "../../src/slowOperations.mjs";
import { readStationStatusFile, writeStationStatusFile } from "../../src/station/statusFile.mjs";

const cliPath = process.platform === "win32" ? "C:\\Weft\\weft.mjs" : "/opt/weft/weft.mjs";

function withHome(run) {
  const baseDir = mkdtempSync(join(tmpdir(), "weft-lifecycle-"));
  return Promise.resolve(run(baseDir)).finally(() => rmSync(baseDir, { recursive: true, force: true }));
}

const decodeEncodedCommand = (text) => Buffer.from(/-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(text)[1], "base64").toString("utf16le");

function assertPowerShellParses(script) {
  if (process.platform !== "win32") return;
  const parser = "$errors=$null; [System.Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(), [ref]$null, [ref]$errors) | Out-Null; $errors.Count";
  const errors = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", parser], { input: script, encoding: "utf8", windowsHide: true });
  assert.equal(errors.trim(), "0", "the generated PowerShell must parse");
}

describe("Windows scheduled task", () => {
  test("one task per Weft home, with the same naming as the 0.2 task it replaces", () => {
    const name = stationTaskName({ baseDir: "C:\\Users\\a\\.weft", platform: "win32" });
    assert.match(name, /^Weft-station-[0-9a-f]{16}$/);
    assert.equal(stationTaskName({ baseDir: "c:\\users\\A\\.WEFT", platform: "win32" }), name, "Windows paths compare case-insensitively");
    assert.equal(legacyRelayTaskName({ baseDir: "C:\\Users\\a\\.weft", platform: "win32" }), name.replace("station", "relay"));
  });

  test("start registers a limited interactive task with a sign-in trigger, restart policy and no time limit", () => {
    const script = stationTaskScript("start", { baseDir: "C:\\Users\\a\\.weft", cliPath: "C:\\Weft\\weft.mjs", nodePath: "C:\\node\\node.exe" });
    assert.match(script, /\$wantAutostart=\$true/);
    assert.match(script, /New-ScheduledTaskTrigger -AtLogOn -User \(\[Security\.Principal\.WindowsIdentity\]::GetCurrent\(\)\.Name\)/);
    assert.match(script, /-LogonType Interactive -RunLevel Limited/);
    assert.match(script, /-RestartCount 999/);
    assert.match(script, /-ExecutionTimeLimit \(\[TimeSpan\]::Zero\)/);
    assert.match(script, /-MultipleInstances IgnoreNew/);
    assert.match(script, /Starts at sign-in and is re-checked every 5 minutes\. installId=[0-9a-f]{16}/);
    assertPowerShellParses(script);
  });

  test("start without autostart registers no trigger", () => {
    const script = stationTaskScript("start", { baseDir: "C:\\Users\\a\\.weft", cliPath: "C:\\Weft\\weft.mjs", autostart: false });
    assert.match(script, /\$wantAutostart=\$false/);
    assert.match(script, /Manual start only\./);
    assert.match(script, /\$definitionMatches=[\s\S]*\(Test-SelfStartTrigger \$existingTask\) -eq \$wantAutostart/);
  });

  test("autostart also re-starts a killed Station every 5 minutes without doubling a running one", () => {
    const script = stationTaskScript("start", { baseDir: "C:\\Users\\a\\.weft", cliPath: "C:\\Weft\\weft.mjs" });
    assert.match(script, /New-ScheduledTaskTrigger -Once -At \(\[DateTime\]::Now\.AddMinutes\(1\)\) -RepetitionInterval \(New-TimeSpan -Minutes 5\)/);
    assert.match(script, /-Trigger @\(\$logonTrigger, \$selfStartTrigger\)/);
    assert.match(script, /-MultipleInstances IgnoreNew/);
    assert.match(script, /Repetition\.Interval -eq 'PT5M'/);
    assertPowerShellParses(script);
  });

  test("start removes the 0.2 relay task and replaces a task from another version instead of refusing", () => {
    const script = stationTaskScript("start", { baseDir: "C:\\Users\\a\\.weft", cliPath: "C:\\Weft\\weft.mjs" });
    const legacyName = legacyRelayTaskName({ baseDir: "C:\\Users\\a\\.weft", platform: "win32" });
    assert.ok(script.includes(`$legacyRelayTaskName='${legacyName}'`));
    assert.match(script, /Unregister-ScheduledTask -TaskName \$legacyRelayTaskName/);
    assert.ok(script.indexOf("$legacyRelayRemoved=Remove-LegacyRelayTask") < script.indexOf("Register-ScheduledTask"));
    assert.doesNotMatch(script, /different installation or an earlier Weft version/);
    assert.match(script, /Stop-ScheduledTask -TaskName \$taskName[\s\S]*\$outcome='restarted'[\s\S]*Register-ScheduledTask/);
    assert.match(script, /Stop-WeftProcesses @\('__background-worker station'\) \$true/);
  });

  test("the 0.2 relay cleanup stops only this Weft home's relay worker and its children, never another home's", () => {
    for (const operation of ["start", "stop"]) {
      const script = stationTaskScript(operation, { baseDir: "C:\\Users\\a\\.weft", cliPath: "C:\\Weft\\weft.mjs" });
      assert.ok(script.includes("Stop-WeftProcesses @('__background-worker relay') $true"), operation);
      assert.doesNotMatch(script, /Stop-WeftProcesses @\([^)]*\) \$false/, `${operation} never stops Weft processes of any home`);
      assertPowerShellParses(script);
    }
  });

  test("the task action runs the hidden supervisor under a headless console that no terminal window can host or close", () => {
    const script = stationTaskScript("start", { baseDir: "C:\\Users\\a\\.weft", cliPath: "C:\\Weft\\weft.mjs", nodePath: "C:\\node\\node.exe" });
    const supervisor = decodeEncodedCommand(script);
    assert.equal(supervisor, stationSupervisorScript({ baseDir: "C:\\Users\\a\\.weft", cliPath: "C:\\Weft\\weft.mjs", nodePath: "C:\\node\\node.exe" }));
    assert.match(script, /-WindowStyle Hidden -EncodedCommand/);
    assert.ok(script.includes("$actionExecutable='C:\\Windows\\System32\\conhost.exe'"));
    assert.match(script, /--headless "C:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe" -NoLogo/);
  });

  test("stop writes the stop marker before ending the task and its leftover worker processes", () => {
    const script = stationTaskScript("stop", { baseDir: "C:\\Users\\a\\.weft", cliPath: "C:\\Weft\\weft.mjs" });
    assert.ok(script.indexOf("[IO.File]::WriteAllText($stopMarkerPath,'stopped')") < script.indexOf("Stop-ScheduledTask -TaskName $taskName"));
    assert.match(script, /Stop-WeftProcesses @\('__background-worker station'\) \$true/);
    assert.match(script, /Remove-LegacyRelayTask/);
    assert.doesNotMatch(script, /Disable-ScheduledTask/, "a stopped Station keeps its sign-in trigger; the marker keeps it stopped");
    assertPowerShellParses(script);
  });

  test("stop and a replacing start end this home's supervisors; an already running Station is left alone", () => {
    const stop = stationTaskScript("stop", { baseDir: "C:\\Users\\a\\.weft", cliPath: "C:\\Weft\\weft.mjs" });
    assert.ok(stop.indexOf("Stop-ScheduledTask -TaskName $taskName") < stop.indexOf("$straySupervisors=Stop-WeftSupervisors"));
    assert.ok(stop.indexOf("$straySupervisors=Stop-WeftSupervisors") < stop.indexOf("$strayWorkers=Stop-WeftProcesses"), "no supervisor is left to restart a worker");
    assert.ok(stop.includes("$supervisorRecordPath='C:\\Users\\a\\.weft\\station-supervisor.json'"));
    assert.ok(stop.includes("$supervisorHomeMarker='$weftHome=''C:\\Users\\a\\.weft'''"));
    assert.ok(stop.includes("$supervisorWorkerMarker='& $nodeExecutable $weftCli ''__background-worker'' ''station'' $weftHome'"));
    assert.match(stop, /\$recorded\.ProcessName -eq 'powershell' -and \[string\]\$recorded\.StartTime\.ToFileTimeUtc\(\) -eq \[string\]\$record\.processStartedAt/,
      "a recorded PID counts only while it is still that powershell.exe");
    const start = stationTaskScript("start", { baseDir: "C:\\Users\\a\\.weft", cliPath: "C:\\Weft\\weft.mjs" });
    const replace = start.slice(start.indexOf("$outcome='started'"));
    assert.ok(replace.indexOf("Wait-TaskStopped $taskName") < replace.indexOf("if ((Stop-WeftSupervisors) -gt 0)"));
    assert.ok(replace.indexOf("if ((Stop-WeftSupervisors) -gt 0)") < replace.indexOf("Start-ScheduledTask"));
    assert.equal(start.slice(0, start.indexOf("$outcome='started'")).match(/^\s*(?:if \(\()?Stop-WeftSupervisors/m), null, "the already-running branch keeps its supervisor");
    assertPowerShellParses(stop);
    assertPowerShellParses(start);
  });

  test("status reports the trigger, installation and leftover relay task", () => {
    const script = stationTaskScript("status", { baseDir: "C:\\Users\\a\\.weft", cliPath: "C:\\Weft\\weft.mjs" });
    assert.match(script, /autostart=\(Test-LogonTrigger \$existingTask\)/);
    assert.match(script, /legacyRelayTask=\$legacy/);
    assertPowerShellParses(script);
  });

  test("operations run PowerShell from a private script file that never hits the command-line limit, and return its JSON or a readable error", async () => {
    const home = mkdtempSync(join(tmpdir(), "weft-task-op-"));
    try {
      const calls = [];
      const result = await stationServiceOperation("start", { baseDir: home, cliPath: "C:\\Weft\\weft.mjs" }, {
        platform: "win32",
        exec: async (file, argv) => {
          const scriptPath = argv.at(-1);
          calls.push({ file, argv, scriptPath, script: readFileSync(scriptPath, "utf8") });
          return { stdout: '{"state":"Running","taskName":"Weft-station-x","outcome":"restarted","autostart":true}\r\n' };
        },
      });
      assert.equal(result.outcome, "restarted");
      assert.equal(calls[0].file, "powershell.exe");
      assert.deepEqual(calls[0].argv.slice(-2, -1), ["-File"]);
      assert.ok(!calls[0].argv.includes("-EncodedCommand"));
      assert.match(calls[0].script, /Register-ScheduledTask/);
      assert.ok(calls[0].argv.join(" ").length < 1_000, "the command line stays short however large the script is");
      assert.equal(existsSync(calls[0].scriptPath), false, "the script file is removed afterwards");
      const action = /\$actionArguments='([^']*)'/.exec(calls[0].script)?.[1] ?? "";
      assert.ok(action.length > 0 && action.length < 16_000, `the task action (${action.length} chars) stays well under the 32,767-character limit`);
      await assert.rejects(stationServiceOperation("stop", { baseDir: home }, {
        platform: "win32",
        exec: async () => { throw Object.assign(new Error("failed"), { stderr: '<S S="Error">Access is denied._x000D__x000A_</S>' }); },
      }), /Weft Station stop failed: Access is denied\./);
      await assert.rejects(stationServiceOperation("stop", { baseDir: home }, {
        platform: "win32",
        exec: async () => { throw Object.assign(new Error("spawn ENAMETOOLONG"), { code: "ENAMETOOLONG", stderr: "" }); },
      }), /Weft Station stop failed: ENAMETOOLONG/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("supervisor", () => {
  test("backs off 1 s doubling to 30 s with jitter, and resets after a healthy minute", () => {
    const delays = [];
    let baseMs = 0;
    for (let crash = 0; crash < 7; crash += 1) {
      const next = nextSupervisorDelay({ previousBaseMs: baseMs, runMs: 2_000, random: () => 0.5 });
      baseMs = next.baseMs;
      delays.push(next.delayMs);
    }
    assert.deepEqual(delays, [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
    assert.equal(nextSupervisorDelay({ previousBaseMs: 30_000, runMs: 60_000, random: () => 0.5 }).delayMs, 1_000);
    assert.equal(nextSupervisorDelay({ previousBaseMs: 8_000, runMs: 0, random: () => 1 }).delayMs, 19_200);
    assert.equal(nextSupervisorDelay({ previousBaseMs: 0, runMs: 0, random: () => 0 }).delayMs, 1_000, "never below 1 s");
  });

  test("the Windows supervisor script restarts after any exit unless the stop marker exists", () => {
    const script = stationSupervisorScript({ baseDir: "C:\\Users\\a\\.weft", cliPath: "C:\\Weft\\weft.mjs", nodePath: "C:\\node\\node.exe" });
    assert.match(script, /& \$nodeExecutable \$weftCli '__background-worker' 'station' \$weftHome/);
    assert.doesNotMatch(script, /if \(\$workerExitCode -eq 0\) \{ exit 0 \}/);
    assert.match(script, /if \(Test-Path -LiteralPath \$stopMarkerPath\) \{ exit 0 \}/);
    assert.match(script, /\$delayInitialMs=1000[\s\S]*\$delayMaxMs=30000[\s\S]*\$healthyRunSeconds=60/);
    assert.match(script, /Get-Random -Minimum 0\.0 -Maximum 1\.0/);
    assert.ok(script.includes("$supervisorRecordPath='C:\\Users\\a\\.weft\\station-supervisor.json'"));
    assert.match(script, /pid=\$PID; processStartedAt=\[string\]\(Get-Process -Id \$PID\)\.StartTime\.ToFileTimeUtc\(\)/);
    assert.equal(script.match(/if \(Test-ConsoleHostGone\) \{ exit 0 \}/g).length, 2, "checked before each worker and after it exits");
    assertPowerShellParses(script);
  });

  test("the Node supervisor restarts the worker after every exit with backoff and stops at the marker", () => withHome(async (baseDir) => {
    const spawned = [];
    const sleeps = [];
    let clock = 0;
    const spawnWorker = (node, argv) => {
      const child = new EventEmitter();
      spawned.push(argv);
      queueMicrotask(() => {
        clock += 1_000;
        if (spawned.length === 3) writeFileSync(stationStopMarkerPath(baseDir), "stopped");
        child.emit("exit", spawned.length === 1 ? 0 : 1, null);
      });
      return child;
    };
    const exitCode = await runStationSupervisor({ baseDir, cliPath: join(baseDir, "weft.mjs"), spawnWorker,
      now: () => clock, random: () => 0.5, sleep: async (ms) => { sleeps.push(ms); } });
    assert.equal(exitCode, 0);
    assert.equal(spawned.length, 3, "a clean exit (code 0) is restarted too");
    assert.deepEqual(spawned[0].slice(1), ["__background-worker", "station", baseDir]);
    assert.deepEqual(sleeps, [1_000, 2_000]);
    assert.equal(readStationRestarts({ baseDir }).restarts, 2);
  }));

  test("exit codes are explained", () => {
    assert.deepEqual(describeExitCode(70), { code: "70", meaning: "The event-loop watchdog restarted Station because it stopped responding." });
    assert.equal(describeExitCode(0xC000013A).code, "0xC000013A");
    assert.equal(describeExitCode(null).code, "unknown");
  });
});

// Real Windows supervisors and the real stop script against temporary homes only. The worker is a fixture,
// and the stop script finds no scheduled task for these homes, so no task is created or changed.
describe("Windows supervisor processes", { skip: process.platform !== "win32" }, () => {
  const WORKER = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
const home = process.argv[4];
const mode = process.env.WEFT_TEST_WORKER;
if (mode === "stop") writeFileSync(join(home, "station.stop"), "stopped");
else if (mode === "sleep") { writeFileSync(join(home, "worker.pid"), String(process.pid)); setTimeout(() => {}, 120_000); }
else setTimeout(() => {}, 300);
`;
  const encoded = (script) => Buffer.from(script, "utf16le").toString("base64");
  const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const killTree = (pid) => { try { execFileSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); } catch { /* Already gone. */ } };
  const startTime = (pid) => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`], { encoding: "utf8", windowsHide: true }).trim();
  async function until(check, what, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((done) => setTimeout(done, 200));
    }
  }
  function fixture(root, name) {
    const home = join(root, name);
    mkdirSync(home, { recursive: true });
    const worker = join(root, "worker.mjs");
    writeFileSync(worker, WORKER);
    return { home, worker };
  }
  function startSupervisor({ home, worker }, mode, { pids }) {
    const script = stationSupervisorScript({ baseDir: home, cliPath: worker, nodePath: process.execPath });
    const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(script)], {
      env: { ...process.env, WEFT_TEST_WORKER: mode }, stdio: "ignore", windowsHide: true,
    });
    pids.push(child.pid);
    return child;
  }
  const recordOf = (home) => { try { return JSON.parse(readFileSync(join(home, STATION_SUPERVISOR_FILE), "utf8")); } catch { return null; } };

  test("the supervisor records its PID and start time, and exits at the stop marker", { timeout: 60_000 }, () => withHome(async (root) => {
    const pids = [];
    try {
      const target = fixture(root, "home");
      const child = startSupervisor(target, "stop", { pids });
      const [code] = await new Promise((done) => child.once("exit", (...result) => done(result)));
      assert.equal(code, 0);
      const record = recordOf(target.home);
      assert.equal(record.pid, child.pid);
      assert.match(record.processStartedAt, /^\d{17,}$/, "Windows file time of the process start");
    } finally {
      pids.forEach(killTree);
    }
  }));

  test("stop ends this home's recorded supervisor, orphans and their workers, never another home's", { timeout: 90_000 }, () => withHome(async (root) => {
    const pids = [];
    try {
      const target = fixture(root, "home");
      const other = fixture(root, "other");
      const orphan = startSupervisor(target, "sleep", { pids });
      const decoy = startSupervisor(other, "sleep", { pids });
      await until(() => existsSync(join(target.home, "worker.pid")) && existsSync(join(other.home, "worker.pid")), "both workers");
      const worker = Number(readFileSync(join(target.home, "worker.pid"), "utf8"));
      // The record names an unrelated PowerShell with its true start time: ended through the record alone.
      const recorded = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Start-Sleep -Seconds 120"], { stdio: "ignore", windowsHide: true });
      pids.push(recorded.pid);
      await until(() => { try { startTime(recorded.pid); return true; } catch { return false; } }, "recorded process");
      writeFileSync(join(target.home, STATION_SUPERVISOR_FILE), JSON.stringify({ pid: recorded.pid, processStartedAt: startTime(recorded.pid) }));
      // The other home's record names its supervisor with a wrong start time: a reused PID is never trusted.
      writeFileSync(join(other.home, STATION_SUPERVISOR_FILE), JSON.stringify({ pid: decoy.pid, processStartedAt: "1" }));
      const stop = stationTaskScript("stop", { baseDir: target.home, cliPath: target.worker });
      const output = execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(stop)], { encoding: "utf8", windowsHide: true });
      assert.equal(JSON.parse(output.trim().split(/\r?\n/).pop()).wasRunning, true);
      await until(() => !isAlive(orphan.pid) && !isAlive(worker) && !isAlive(recorded.pid), "this home's supervisor tree to end", 15_000);
      assert.equal(isAlive(decoy.pid), true, "another home's supervisor keeps running");
      assert.equal(isAlive(Number(readFileSync(join(other.home, "worker.pid"), "utf8"))), true, "and so does its worker");
      assert.equal(existsSync(join(target.home, STATION_SUPERVISOR_FILE)), false);
    } finally {
      pids.forEach(killTree);
    }
  }));

  test("a supervisor whose console host is gone exits instead of restarting workers forever", { timeout: 90_000 }, () => withHome(async (root) => {
    const pids = [];
    try {
      const target = fixture(root, "home");
      const script = stationSupervisorScript({ baseDir: target.home, cliPath: target.worker, nodePath: process.execPath });
      // A short-lived parent stands in for the headless conhost that Stop-ScheduledTask ends. Start-Process
      // gives the supervisor its own (hidden) console, which outlives the parent like the real orphan did.
      const parent = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
        `Start-Process -FilePath powershell.exe -WindowStyle Hidden -ArgumentList '-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand','${encoded(script)}'; Start-Sleep -Seconds 6`,
      ], { env: { ...process.env, WEFT_TEST_WORKER: "quick" }, stdio: "ignore", windowsHide: true });
      pids.push(parent.pid);
      await until(() => recordOf(target.home), "supervisor record");
      const supervisor = recordOf(target.home).pid;
      pids.push(supervisor);
      assert.equal(isAlive(supervisor), true);
      await until(() => !isAlive(parent.pid), "parent exit", 15_000);
      await until(() => !isAlive(supervisor), "supervisor exit", 20_000);
      assert.equal(existsSync(stationStopMarkerPath(target.home)), false, "it exited on the missing console, not the stop marker");
    } finally {
      pids.forEach(killTree);
    }
  }));
});

describe("event-loop watchdog", () => {
  function createWatchdogHarness(options = {}) {
    const time = { wall: 0, monotonic: 0 };
    const events = [];
    const watchdog = createEventLoopWatchdog({
      now: () => time.wall, monotonicNow: () => time.monotonic, setTimer: () => null, clearTimer: () => {},
      onStall: (info) => events.push(["stall", info.reason]), onResume: () => events.push(["resume"]), ...options,
    });
    watchdog.start();
    const tick = (wallMs, monotonicMs = wallMs) => {
      time.wall += wallMs;
      time.monotonic += monotonicMs;
      return watchdog.tick();
    };
    return { tick, events };
  }

  test("three consecutive lags over 15 s exit; isolated slow ticks do not", () => {
    const { tick, events } = createWatchdogHarness({ platform: "win32" });
    assert.equal(tick(25_000), "ok");
    assert.equal(tick(5_000), "ok");
    assert.equal(tick(25_000), "ok");
    assert.equal(tick(25_000), "ok");
    assert.equal(tick(25_000), "stalled");
    assert.deepEqual(events, [["stall", "event-loop-slow"]]);
  });

  test("a lag over 60 s right after a sleep is a resume, not a stall", () => {
    const { tick, events } = createWatchdogHarness({ platform: "linux" });
    assert.equal(tick(10 * 60_000, 5_000), "resumed");
    assert.deepEqual(events, [["resume"]]);
  });

  test("a lag over 60 s while the process was awake exits", () => {
    const { tick, events } = createWatchdogHarness({ platform: "darwin" });
    assert.equal(tick(90_000, 90_000), "stalled");
    assert.deepEqual(events, [["stall", "event-loop-blocked"]]);
  });

  test("on Windows a single long lag counts as a resume because its monotonic clock includes sleep", () => {
    const { tick } = createWatchdogHarness({ platform: "win32" });
    assert.equal(tick(90_000, 90_000), "resumed");
  });

  test("a lag over 2 s is reported once per tick, below the stall rule", () => {
    const lags = [];
    const { tick, events } = createWatchdogHarness({ platform: "win32", onLag: ({ lagMs }) => lags.push(lagMs) });
    assert.equal(tick(6_000), "ok");
    assert.equal(tick(8_000), "ok");
    assert.deepEqual(lags, [3_000]);
    assert.deepEqual(events, []);
  });

  test("lag and stall lines name the wrapped operation that blocked the loop", async () => {
    const busy = (ms) => { const until = Date.now() + ms; while (Date.now() < until) { /* block the loop */ } };
    const lines = [];
    const log = (event, fields) => lines.push({ event, ...fields });
    blockingOperationSince();
    const stopLag = startEventLoopWatchdog({ log, exit: () => {}, intervalMs: 50, lagWarnMs: 150, slowMs: 60_000 });
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      timeBlocking("test.blocking_read", () => busy(300));
      timeBlocking("test.quick_read", () => {});
      await new Promise((resolve) => setTimeout(resolve, 120));
    } finally {
      stopLag();
    }
    const lag = lines.find((line) => line.event === "station.event_loop_lag");
    assert.ok(lag, "the lag was reported");
    assert.equal(lag.lastOperation, "test.blocking_read", "the slowest synchronous call, not merely the latest");
    assert.ok(lag.lastOperationMs >= 300 && lag.delayMs >= 150);
    // Station's own CPU time in the interval tells a busy loop from a starved process (about 0 ms);
    // shared CI runners give a 300 ms busy loop well under 300 ms of CPU.
    assert.ok(lag.cpuMs >= 100, `the blocking call used CPU (cpuMs=${lag.cpuMs})`);
    assert.ok(Number.isInteger(lag.gcMs) && Number.isInteger(lag.heapMb) && lag.heapMb > 0);

    const exits = [];
    const stopStall = startEventLoopWatchdog({ log, exit: (code) => exits.push(code), intervalMs: 50, slowMs: 150, slowTicksBeforeStall: 1 });
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      timeBlocking("test.stalling_call", () => busy(300));
      await new Promise((resolve) => setTimeout(resolve, 120));
    } finally {
      stopStall();
    }
    const stall = lines.find((line) => line.event === "station.event_loop_stalled");
    assert.deepEqual(exits.slice(0, 1), [70]);
    assert.equal(stall.reason, "event-loop-slow");
    assert.equal(stall.lastOperation, "test.stalling_call");
  });
});

describe("wake detection", () => {
  test("a gap over 60 s between 10 s ticks signals a wake; a new address set signals a network change", () => {
    let now = 0;
    let fingerprint = "IPv4:10.0.0.2";
    const events = [];
    const detector = createWakeDetector({
      now: () => now, readNetworkFingerprint: () => fingerprint, setTimer: () => null, clearTimer: () => {},
      onWake: ({ gapMs }) => events.push(["wake", gapMs]), onNetworkChange: () => events.push(["network"]),
    });
    detector.start();
    now += 10_000;
    detector.tick();
    now += 15 * 60_000;
    detector.tick();
    now += 10_000;
    fingerprint = "IPv4:192.168.1.5";
    detector.tick();
    assert.deepEqual(events, [["wake", 15 * 60_000], ["network"]]);
  });

  test("the network fingerprint ignores loopback and address order", () => {
    const first = networkFingerprint({ lo: [{ family: "IPv4", address: "127.0.0.1", internal: true }],
      wifi: [{ family: "IPv4", address: "10.0.0.2", internal: false }, { family: "IPv6", address: "fe80::1", internal: false }] });
    const second = networkFingerprint({ wifi: [{ family: "IPv6", address: "fe80::1", internal: false }, { family: "IPv4", address: "10.0.0.2", internal: false }] });
    assert.equal(first, second);
    assert.equal(first, "IPv4:10.0.0.2,IPv6:fe80::1");
  });

  test("the fingerprint is read off the event loop and a later address change is noticed", async () => {
    const read = createNetworkFingerprintReader();
    try {
      assert.equal(await read(), networkFingerprint());
    } finally {
      read.stop();
    }
    let fingerprint = "IPv4:10.0.0.2";
    const changes = [];
    const detector = createWakeDetector({
      readNetworkFingerprint: async () => fingerprint, setTimer: () => null, clearTimer: () => {},
      onNetworkChange: () => changes.push("network"),
    });
    detector.start();
    await new Promise((resolve) => setImmediate(resolve));
    fingerprint = "IPv4:192.168.1.5";
    detector.tick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(changes, ["network"]);
  });

  test("a hung network read does not block the event loop; it times out, is reported, and is not repeated", async () => {
    const slow = [];
    // Runs on the worker thread: holds it the way a stalled GetAdaptersAddresses would.
    const hang = function () {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);
      return {};
    };
    const read = createNetworkFingerprintReader({ timeoutMs: 600, handler: hang, log: (fields) => slow.push(fields) });
    const changes = [];
    const detector = createWakeDetector({ readNetworkFingerprint: read, setTimer: () => null, clearTimer: () => {},
      onNetworkChange: () => changes.push("network") });
    let maxLagMs = 0;
    let last = Date.now();
    const probe = setInterval(() => {
      const now = Date.now();
      maxLagMs = Math.max(maxLagMs, now - last - 10);
      last = now;
    }, 10);
    try {
      detector.start();
      await new Promise((resolve) => setTimeout(resolve, 150));
      detector.tick();
      await new Promise((resolve) => setTimeout(resolve, 650));
      detector.tick();
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      clearInterval(probe);
      detector.stop();
    }
    // A blocked loop would lag by the whole hang (2 s); shared CI runners add a few hundred ms of noise.
    assert.ok(maxLagMs < 1_000, `event loop lag ${maxLagMs} ms while the read hung`);
    assert.equal(slow.length, 1, "one timed-out read is reported; a tick during it does not start another");
    assert.deepEqual({ name: slow[0].name, sync: slow[0].sync, ok: slow[0].ok, error: slow[0].error },
      { name: "network.interfaces", sync: false, ok: false, error: "ETIMEDOUT" });
    assert.deepEqual(changes, []);
  });
});

describe("macOS LaunchAgent", () => {
  test("the plist runs the worker at load and restarts it only after a failed exit", () => {
    const plist = stationLaunchAgentPlist({ baseDir: "/Users/a/.weft", cliPath: "/opt/weft/weft.mjs", nodePath: "/usr/local/bin/node" });
    assert.match(plist, new RegExp(`<key>Label</key><string>${STATION_LAUNCH_AGENT_LABEL}</string>`));
    assert.match(plist, /<string>\/usr\/local\/bin\/node<\/string><string>\/opt\/weft\/weft\.mjs<\/string><string>__background-worker<\/string><string>station<\/string><string>\/Users\/a\/\.weft<\/string>/);
    assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
    assert.match(plist, /<key>KeepAlive<\/key><dict><key>SuccessfulExit<\/key><false\/><\/dict>/);
    assert.match(stationLaunchAgentPlist({ baseDir: "/Users/a/.weft", cliPath: "/opt/weft/weft.mjs", autostart: false }), /<key>RunAtLoad<\/key><false\/>/);
    assert.equal(stationLaunchAgentPath({ userHome: "/Users/a" }).replaceAll("\\", "/"), "/Users/a/Library/LaunchAgents/dev.weft.station.plist");
  });

  test("start installs and bootstraps the agent, then leaves a current running agent alone; stop boots it out", () => withHome(async (baseDir) => {
    const userHome = join(baseDir, "user");
    const calls = [];
    let loaded = false;
    const exec = async (file, argv) => {
      calls.push(argv.join(" "));
      if (argv[0] === "print") {
        if (!loaded) throw Object.assign(new Error("Could not find service"), { stderr: "Could not find service" });
        return { stdout: "state = running\nlast exit code = 0\n" };
      }
      if (argv[0] === "bootstrap") loaded = true;
      if (argv[0] === "bootout") loaded = false;
      return { stdout: "" };
    };
    const options = { baseDir, cliPath: "/opt/weft/weft.mjs", userHome, uid: 501 };
    const started = await stationServiceOperation("start", options, { platform: "darwin", exec });
    assert.equal(started.outcome, "started");
    assert.ok(existsSync(stationLaunchAgentPath({ userHome })));
    assert.deepEqual(calls.slice(1).map((call) => call.split(" ")[0]), ["bootstrap", "kickstart"]);
    calls.length = 0;
    assert.equal((await stationServiceOperation("start", options, { platform: "darwin", exec })).outcome, "already-running");
    assert.deepEqual(calls, [`print gui/501/${STATION_LAUNCH_AGENT_LABEL}`]);
    const status = await stationServiceOperation("status", options, { platform: "darwin", exec });
    assert.equal(status.autostart, true);
    calls.length = 0;
    await stationServiceOperation("stop", options, { platform: "darwin", exec });
    assert.ok(existsSync(stationStopMarkerPath(baseDir)));
    assert.ok(calls.includes(`bootout gui/501/${STATION_LAUNCH_AGENT_LABEL}`));
  }));

  test("start replaces an agent from another installation or version", () => withHome(async (baseDir) => {
    const userHome = join(baseDir, "user");
    mkdirSync(join(userHome, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(stationLaunchAgentPath({ userHome }), "<plist>older version</plist>");
    const calls = [];
    const exec = async (_file, argv) => {
      calls.push(argv[0]);
      return { stdout: argv[0] === "print" ? "state = running\n" : "" };
    };
    const result = await stationServiceOperation("start", { baseDir, cliPath: "/opt/weft/weft.mjs", userHome, uid: 501 }, { platform: "darwin", exec });
    assert.equal(result.outcome, "restarted");
    assert.deepEqual(calls, ["print", "bootout", "bootstrap", "kickstart"]);
    assert.match(readFileSync(stationLaunchAgentPath({ userHome }), "utf8"), /__background-worker/);
  }));
});

describe("Linux detached supervisor", () => {
  test("start spawns one detached supervisor, reuses it, and stop ends it", () => withHome(async (baseDir) => {
    const spawned = [];
    const killed = [];
    const alive = new Set();
    const detached = {
      spawnProcess: (node, argv, options) => {
        spawned.push({ argv, options });
        alive.add(4242);
        return { pid: 4242, unref() {} };
      },
      isAlive: (pid) => alive.has(pid),
      kill: (pid) => { killed.push(pid); alive.delete(pid); },
    };
    const options = { baseDir, cliPath };
    assert.equal((await stationServiceOperation("start", options, { platform: "linux", detached })).outcome, "started");
    assert.equal(spawned[0].options.detached, true);
    assert.deepEqual(spawned[0].argv.slice(1), ["__station-supervisor", baseDir]);
    assert.equal((await stationServiceOperation("start", options, { platform: "linux", detached })).outcome, "already-running");
    assert.equal(spawned.length, 1);
    await stationServiceOperation("stop", options, { platform: "linux", detached });
    assert.deepEqual(killed, [4242]);
    assert.ok(existsSync(stationStopMarkerPath(baseDir)));
  }));
});

describe("status file", () => {
  test("round-trips Station status, session list, phone and lease without extra fields", () => withHome((baseDir) => {
    assert.equal(readStationStatusFile({ baseDir }), null);
    assert.ok(writeStationStatusFile({
      status: "online", detail: null, since: 5, transport: { kind: "devtunnel", state: "hosting", url: "wss://x", token: "secret" },
      sessions: { visible: 2, hidden: 1 }, lease: { active: true, until: 99 }, phone: { connected: true, name: "Pixel", lastSeenAt: 7 },
      sessionList: [{ sessionId: "s1", title: "T", cwd: "C:\\p", host: "app", visible: true, busy: false, pendingApprovals: 1, pendingForms: 0, connectedAt: 1, lastActivityAt: 2, prompt: "private" }, { title: "no id" }],
    }, { baseDir, now: () => 123 }));
    const status = readStationStatusFile({ baseDir });
    assert.equal(status.status, "online");
    assert.deepEqual(status.transport, { kind: "devtunnel", state: "hosting", url: "wss://x" });
    assert.deepEqual(status.sessionList, [{ sessionId: "s1", title: "T", cwd: "C:\\p", visible: true, busy: false, pendingApprovals: 1, pendingForms: 0, connectedAt: 1, lastActivityAt: 2 }]);
    assert.deepEqual(status.phone, { connected: true, name: "Pixel", lastSeenAt: 7 });
    assert.deepEqual(status.lease, { active: true, until: 99 });
    assert.equal(status.pid, process.pid);
    assert.equal(status.updatedAt, 123);
  }));

  test("weft on waits for a live Station that reported after the start", async () => {
    let reads = 0;
    let now = 1_000;
    const status = await waitForStationStatus({
      since: 1_000, timeoutMs: 5_000, now: () => now, sleep: async (ms) => { now += ms; },
      readStatus: () => (++reads < 3 ? { pid: 1, updatedAt: 500 } : { pid: 1, updatedAt: 1_200 }), isAlive: () => true,
    });
    assert.equal(status.updatedAt, 1_200);
    assert.equal(await waitForStationStatus({ since: 0, timeoutMs: 1_000, now: () => now, sleep: async (ms) => { now += ms; },
      readStatus: () => ({ pid: 1, updatedAt: 1 }), isAlive: () => false }), null);
  });
});
