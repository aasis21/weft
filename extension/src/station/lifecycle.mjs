// SPDX-License-Identifier: Apache-2.0
// Station lifecycle: how the one Station process is installed, started, kept alive and stopped.
//
// Windows: one Task Scheduler task `Weft-station-<hash>` per user and Weft home, running a hidden
// PowerShell supervisor that runs the Node worker (`weft __background-worker station <home>`).
// The task has a sign-in trigger (unless `weft start --no-autostart`), RestartCount 999,
// no time limit and IgnoreNew. The supervisor restarts the worker after ANY exit unless the stop
// marker exists, with jittered backoff from 1 s to 30 s that resets after a 60 s healthy run.
// `weft start` replaces a task or worker from another installation or version instead of
// refusing, and removes the 0.2 relay task `Weft-relay-<hash>` and that home's relay processes.
// macOS (best effort): a LaunchAgent ~/Library/LaunchAgents/dev.weft.station.plist with RunAtLoad
// and KeepAlive { SuccessfulExit = false }. Linux: a detached Node supervisor, no autostart.
//
// Inside the worker: an event-loop watchdog exits on a stalled loop so the supervisor restarts
// it, and a wake detector turns a sleep/resume or network change into an immediate network check.
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir, networkInterfaces } from "node:os";
import { isAbsolute, join, posix, resolve, win32 } from "node:path";
import { promisify } from "node:util";
import { appendStationLog } from "../stationLog.mjs";
import { resolveVersion } from "../version.mjs";
import { isPidAlive, readRegistry, weftHome, writeRegistryAtomic, clearRegistry } from "../weftHome.mjs";
import { readStationStatusFile } from "./statusFile.mjs";

const execFileAsync = promisify(execFile);

export const STATION_SUPERVISOR_TIMING = Object.freeze({
  restartDelayInitialMs: 1_000,
  restartDelayMaxMs: 30_000,
  healthyRunMs: 60_000,
});
export const STATION_STOP_MARKER_FILE = "station.stop";
export const STATION_RESTARTS_FILE = "station-restarts.json";
export const STATION_FAILURE_FILE = "station-failure.json";
export const STATION_SUPERVISOR_FILE = "station-supervisor.json";
export const STATION_LAUNCH_AGENT_LABEL = "dev.weft.station";
export const SELF_START_INTERVAL_MINUTES = 5;
const WORKER_ARGUMENTS = ["__background-worker", "station"];
// The 0.2 relay worker carries its Weft home on the command line; its relay server, watchdog and
// devtunnel host are found as its children, so another home's relay is never touched.
const LEGACY_RELAY_WORKER_MARKER = "__background-worker relay";

function homeHash(baseDir, platform) {
  const resolvedHome = resolve(baseDir);
  return createHash("sha256").update(platform === "win32" ? resolvedHome.toLowerCase() : resolvedHome).digest("hex").slice(0, 16);
}

export function stationTaskName({ baseDir = weftHome(), platform = process.platform } = {}) {
  return `Weft-station-${homeHash(baseDir, platform)}`;
}

/** The 0.2 relay task, removed whenever Station starts or stops. */
export function legacyRelayTaskName({ baseDir = weftHome(), platform = process.platform } = {}) {
  return `Weft-relay-${homeHash(baseDir, platform)}`;
}

/** Installation identity: the installed CLI folder plus the build version. */
export function stationInstallId({ cliPath, version = resolveVersion(), platform = process.platform } = {}) {
  if (!cliPath) return null;
  const paths = platform === "win32" ? win32 : posix;
  let path = paths.resolve(cliPath);
  if (platform === process.platform) {
    try { path = realpathSync(path); } catch { /* A missing path still identifies the install. */ }
  }
  const folder = paths.dirname(path);
  return createHash("sha256").update(`${platform === "win32" ? folder.toLowerCase() : folder}\n${version}`).digest("hex").slice(0, 16);
}

export function stationStopMarkerPath(baseDir = weftHome()) {
  return join(resolve(baseDir), STATION_STOP_MARKER_FILE);
}

export function isStationStopRequested({ baseDir = weftHome() } = {}) {
  return existsSync(stationStopMarkerPath(baseDir));
}

/** Next supervisor restart delay: 1 s doubling to 30 s, reset after a healthy run, ±20% jitter. */
export function nextSupervisorDelay({ previousBaseMs = 0, runMs = 0, random = Math.random,
  timing = STATION_SUPERVISOR_TIMING } = {}) {
  const baseMs = previousBaseMs <= 0 || runMs >= timing.healthyRunMs
    ? timing.restartDelayInitialMs : Math.min(timing.restartDelayMaxMs, previousBaseMs * 2);
  const delayMs = Math.round(Math.min(timing.restartDelayMaxMs,
    Math.max(timing.restartDelayInitialMs, baseMs * (0.8 + 0.4 * random()))));
  return { baseMs, delayMs };
}

function powerShellLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

/** The PowerShell loop the scheduled task runs. Mirrors nextSupervisorDelay. */
export function stationSupervisorScript({ baseDir = weftHome(), cliPath, nodePath = process.execPath,
  timing = STATION_SUPERVISOR_TIMING } = {}) {
  const home = resolve(baseDir);
  return `$ErrorActionPreference='Stop'
$nodeExecutable=${powerShellLiteral(nodePath)}
$weftCli=${powerShellLiteral(resolve(cliPath))}
$weftHome=${powerShellLiteral(home)}
$stopMarkerPath=${powerShellLiteral(win32.join(home, STATION_STOP_MARKER_FILE))}
$restartStatePath=${powerShellLiteral(win32.join(home, STATION_RESTARTS_FILE))}
$delayInitialMs=${Number(timing.restartDelayInitialMs)}
$delayMaxMs=${Number(timing.restartDelayMaxMs)}
$healthyRunSeconds=${Number(timing.healthyRunMs) / 1000}
$baseDelayMs=0
$restarts=0
while ($true) {
  if (Test-Path -LiteralPath $stopMarkerPath) { exit 0 }
  $workerStartedAt=[DateTime]::UtcNow
  $ErrorActionPreference='Continue'
  $global:LASTEXITCODE=1
  & $nodeExecutable $weftCli '${WORKER_ARGUMENTS[0]}' '${WORKER_ARGUMENTS[1]}' $weftHome > $null 2> $null
  $workerExitCode=$LASTEXITCODE
  $ErrorActionPreference='Stop'
  if (Test-Path -LiteralPath $stopMarkerPath) { exit 0 }
  $workerRunSeconds=([DateTime]::UtcNow-$workerStartedAt).TotalSeconds
  if ($baseDelayMs -le 0 -or $workerRunSeconds -ge $healthyRunSeconds) { $baseDelayMs=$delayInitialMs }
  else { $baseDelayMs=[Math]::Min($delayMaxMs,$baseDelayMs*2) }
  $delayMs=[int][Math]::Round([Math]::Min($delayMaxMs,[Math]::Max($delayInitialMs,$baseDelayMs*(0.8+0.4*(Get-Random -Minimum 0.0 -Maximum 1.0)))))
  $restarts++
  $exitedAt=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $restartState=@{ restarts=$restarts; lastExitCode=$workerExitCode; lastExitAt=$exitedAt
    lastRunSeconds=[Math]::Round($workerRunSeconds,1); nextRestartAt=$exitedAt+$delayMs } | ConvertTo-Json -Compress
  try {
    [IO.File]::WriteAllText("$restartStatePath.tmp",$restartState)
    Move-Item -LiteralPath "$restartStatePath.tmp" -Destination $restartStatePath -Force
  } catch { }
  Start-Sleep -Milliseconds $delayMs
}`;
}

/** PowerShell that starts, stops or inspects the Station task. Prints one JSON object. */
export function stationTaskScript(operation, {
  baseDir = weftHome(), cliPath, nodePath = process.execPath, autostart = true,
  systemRoot = process.env.SystemRoot || "C:\\Windows",
} = {}) {
  if (!["start", "stop", "status"].includes(operation)) throw new Error("Invalid Station task operation.");
  const home = resolve(baseDir);
  const taskName = stationTaskName({ baseDir, platform: "win32" });
  const legacyTaskName = legacyRelayTaskName({ baseDir, platform: "win32" });
  const installId = stationInstallId({ cliPath, platform: "win32" }) ?? "unknown";
  const prelude = `$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$taskName=${powerShellLiteral(taskName)}
$legacyRelayTaskName=${powerShellLiteral(legacyTaskName)}
$weftHome=${powerShellLiteral(home)}
$stopMarkerPath=${powerShellLiteral(win32.join(home, STATION_STOP_MARKER_FILE))}
$currentUserSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
function Get-WeftTask([string]$name) {
  $task=Get-ScheduledTask -TaskPath '\\' | Where-Object { $_.TaskName -eq $name }
  if ($task) {
    $ownerSid=[string]$task.Principal.UserId
    if ($ownerSid -notmatch '^S-\\d+-') { $ownerSid=([Security.Principal.NTAccount]$ownerSid).Translate([Security.Principal.SecurityIdentifier]).Value }
    if ($ownerSid -ne $currentUserSid) { throw 'The Weft task belongs to another identity; no changes were made.' }
  }
  return $task
}
function Test-LogonTrigger($task) {
  return [bool]($task -and ($task.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' }))
}
function Test-SelfStartTrigger($task) {
  return [bool]($task -and ($task.Triggers | Where-Object { $_.Repetition -and [string]$_.Repetition.Interval -eq 'PT${SELF_START_INTERVAL_MINUTES}M' }))
}
function Wait-TaskStopped([string]$name) {
  $deadline=[DateTime]::UtcNow.AddSeconds(10)
  do {
    $current=Get-ScheduledTask -TaskName $name -TaskPath '\\'
    if ([string]$current.State -ne 'Running') { return }
    Start-Sleep -Milliseconds 100
  } while ([DateTime]::UtcNow -lt $deadline)
  throw "Task $name did not stop."
}
# Ends Weft Node processes (and their children, such as devtunnel host) that a stopped task left behind.
function Stop-WeftProcesses([string[]]$markers, [bool]$requireHome) {
  $all=@(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine)
  $homeText=$weftHome.ToLowerInvariant()
  $targets=@($all | Where-Object {
    $commandLine=([string]$_.CommandLine).ToLowerInvariant()
    $_.ProcessId -ne $PID -and $_.Name -eq 'node.exe' -and (-not $requireHome -or $commandLine.Contains($homeText)) -and
      @($markers | Where-Object { $commandLine.Contains($_.ToLowerInvariant()) }).Count -gt 0
  } | ForEach-Object { $_.ProcessId })
  $pending=[System.Collections.Generic.List[int]]::new()
  foreach ($target in $targets) { $pending.Add([int]$target) }
  $index=0
  while ($index -lt $pending.Count) {
    foreach ($child in @($all | Where-Object { $_.ParentProcessId -eq $pending[$index] })) {
      if (-not $pending.Contains([int]$child.ProcessId)) { $pending.Add([int]$child.ProcessId) }
    }
    $index++
  }
  foreach ($processId in $pending) { Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue }
  return $targets.Count
}
function Remove-LegacyRelayTask {
  $legacy=Get-WeftTask $legacyRelayTaskName
  if ($legacy) {
    if ([string]$legacy.State -eq 'Running') { Stop-ScheduledTask -TaskName $legacyRelayTaskName -TaskPath '\\'; Wait-TaskStopped $legacyRelayTaskName }
    Unregister-ScheduledTask -TaskName $legacyRelayTaskName -TaskPath '\\' -Confirm:$false
  }
  $legacyProcesses=Stop-WeftProcesses @(${powerShellLiteral(LEGACY_RELAY_WORKER_MARKER)}) $true
  return [bool]$legacy -or $legacyProcesses -gt 0
}
`;
  if (operation === "status") {
    return `${prelude}
$existingTask=Get-WeftTask $taskName
$legacy=[bool](Get-ScheduledTask -TaskPath '\\' | Where-Object { $_.TaskName -eq $legacyRelayTaskName })
if ($existingTask) {
  $lastTaskResult=$null
  try { $lastTaskResult=[int64](Get-ScheduledTaskInfo -TaskName $taskName -TaskPath '\\').LastTaskResult } catch { }
  $taskInstallId=$null
  if ([string]$existingTask.Description -match 'installId=([0-9a-f]+)') { $taskInstallId=$Matches[1] }
  @{state=[string]$existingTask.State; taskName=$taskName; lastResult=$lastTaskResult; installId=$taskInstallId; autostart=(Test-LogonTrigger $existingTask); legacyRelayTask=$legacy} | ConvertTo-Json -Compress
} else { @{state='NotRegistered'; taskName=$taskName; autostart=$false; legacyRelayTask=$legacy} | ConvertTo-Json -Compress }`;
  }
  if (operation === "stop") {
    return `${prelude}
[IO.Directory]::CreateDirectory($weftHome) | Out-Null
[IO.File]::WriteAllText($stopMarkerPath,'stopped')
$existingTask=Get-WeftTask $taskName
$wasRunning=[bool]($existingTask -and [string]$existingTask.State -eq 'Running')
if ($wasRunning) { Stop-ScheduledTask -TaskName $taskName -TaskPath '\\'; Wait-TaskStopped $taskName }
$strayWorkers=Stop-WeftProcesses @(${powerShellLiteral(WORKER_ARGUMENTS.join(" "))}) $true
$legacyRelayRemoved=Remove-LegacyRelayTask
@{state='Stopped'; taskName=$taskName; wasRunning=($wasRunning -or $strayWorkers -gt 0); legacyRelayRemoved=$legacyRelayRemoved} | ConvertTo-Json -Compress`;
  }
  // A headless conhost owns the supervisor's console, so Windows Terminal (the default console host on
  // Windows 11) never adopts it and closing a terminal window cannot send it Ctrl+C or close events.
  const powerShellExecutable = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const consoleHostExecutable = win32.join(systemRoot, "System32", "conhost.exe");
  const supervisorArguments = `--headless "${powerShellExecutable}" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ` +
    Buffer.from(stationSupervisorScript({ baseDir, cliPath, nodePath }), "utf16le").toString("base64");
  const description = `Weft Station. ${autostart ? `Starts at sign-in and is re-checked every ${SELF_START_INTERVAL_MINUTES} minutes.` : "Manual start only."} installId=${installId}`;
  return `${prelude}
$wantAutostart=$${autostart ? "true" : "false"}
$actionExecutable=${powerShellLiteral(consoleHostExecutable)}
$actionArguments=${powerShellLiteral(supervisorArguments)}
$taskDescription=${powerShellLiteral(description)}
$legacyRelayRemoved=Remove-LegacyRelayTask
$existingTask=Get-WeftTask $taskName
$definitionMatches=[bool]($existingTask -and $existingTask.Actions.Count -eq 1 -and
  $existingTask.Actions[0].Execute -eq $actionExecutable -and $existingTask.Actions[0].Arguments -eq $actionArguments -and
  [string]$existingTask.Description -eq $taskDescription -and (Test-LogonTrigger $existingTask) -eq $wantAutostart -and
  (Test-SelfStartTrigger $existingTask) -eq $wantAutostart)
if (Test-Path -LiteralPath $stopMarkerPath) { Remove-Item -LiteralPath $stopMarkerPath -Force }
if ($definitionMatches -and [string]$existingTask.State -eq 'Running') {
  $outcome='already-running'
} else {
  $outcome='started'
  if ($existingTask -and [string]$existingTask.State -eq 'Running') {
    Stop-ScheduledTask -TaskName $taskName -TaskPath '\\'
    Wait-TaskStopped $taskName
    $outcome='restarted'
  }
  if ((Stop-WeftProcesses @(${powerShellLiteral(WORKER_ARGUMENTS.join(" "))}) $true) -gt 0) { $outcome='restarted' }
  foreach ($previousRunFile in @(${powerShellLiteral(win32.join(home, STATION_RESTARTS_FILE))}, ${powerShellLiteral(win32.join(home, STATION_FAILURE_FILE))})) {
    if (Test-Path -LiteralPath $previousRunFile) { Remove-Item -LiteralPath $previousRunFile -Force }
  }
  if (-not $definitionMatches) {
    $taskAction=New-ScheduledTaskAction -Execute $actionExecutable -Argument $actionArguments
    $taskPrincipal=New-ScheduledTaskPrincipal -UserId $currentUserSid -LogonType Interactive -RunLevel Limited
    $taskSettings=New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -Hidden
    if ($wantAutostart) {
      $logonTrigger=New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name)
      # Safety net: if Station was killed outright, the next tick starts it; IgnoreNew skips a tick while it runs.
      $selfStartTrigger=New-ScheduledTaskTrigger -Once -At ([DateTime]::Now.AddMinutes(1)) -RepetitionInterval (New-TimeSpan -Minutes ${SELF_START_INTERVAL_MINUTES})
      $taskDefinition=New-ScheduledTask -Action $taskAction -Principal $taskPrincipal -Settings $taskSettings -Trigger @($logonTrigger, $selfStartTrigger) -Description $taskDescription
    } else {
      $taskDefinition=New-ScheduledTask -Action $taskAction -Principal $taskPrincipal -Settings $taskSettings -Description $taskDescription
    }
    Register-ScheduledTask -TaskName $taskName -TaskPath '\\' -InputObject $taskDefinition -Force | Out-Null
  } elseif ([string]$existingTask.State -eq 'Disabled') {
    Enable-ScheduledTask -TaskName $taskName -TaskPath '\\' | Out-Null
  }
  Start-ScheduledTask -TaskName $taskName -TaskPath '\\'
}
@{state='Running'; taskName=$taskName; outcome=$outcome; autostart=$wantAutostart; legacyRelayRemoved=$legacyRelayRemoved} | ConvertTo-Json -Compress`;
}

async function runWindowsTaskOperation(operation, options, exec) {
  const encoded = Buffer.from(stationTaskScript(operation, options), "utf16le").toString("base64");
  let stdout;
  try {
    ({ stdout } = await exec("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { windowsHide: true, encoding: "utf8", timeout: 90_000 }));
  } catch (error) {
    const detail = /<S S="Error">([^<]+)/.exec(error.stderr ?? "")?.[1]?.split("_x000D_")[0]
      ?.replaceAll("&amp;", "&")?.replaceAll("&lt;", "<")?.replaceAll("&gt;", ">");
    throw new Error(`Weft Station ${operation} failed: ${detail || "Task Scheduler could not complete the operation."}`, { cause: error });
  }
  const result = JSON.parse(String(stdout).trim().split(/\r?\n/).pop());
  if (typeof result?.state !== "string" || typeof result?.taskName !== "string") throw new Error("Task Scheduler returned an invalid Weft status.");
  return result;
}

function xmlText(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

export function stationLaunchAgentPath({ userHome = homedir() } = {}) {
  return join(userHome, "Library", "LaunchAgents", `${STATION_LAUNCH_AGENT_LABEL}.plist`);
}

/** The macOS LaunchAgent: runs the worker directly; launchd restarts it after a failed exit. */
export function stationLaunchAgentPlist({ baseDir = weftHome(), cliPath, nodePath = process.execPath, autostart = true } = {}) {
  if (!cliPath || !posix.isAbsolute(cliPath)) throw new Error("An absolute Weft CLI path is required.");
  const home = posix.resolve(baseDir);
  const programArguments = [nodePath, posix.resolve(cliPath), ...WORKER_ARGUMENTS, home]
    .map((value) => `<string>${xmlText(value)}</string>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${STATION_LAUNCH_AGENT_LABEL}</string>
<key>ProgramArguments</key><array>${programArguments}</array>
<key>RunAtLoad</key><${autostart ? "true" : "false"}/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>10</integer>
<key>ProcessType</key><string>Background</string>
<key>StandardOutPath</key><string>/dev/null</string>
<key>StandardErrorPath</key><string>/dev/null</string>
<key>EnvironmentVariables</key><dict><key>WEFT_HOME</key><string>${xmlText(home)}</string><key>WEFT_INSTALL_ID</key><string>${xmlText(stationInstallId({ cliPath }) ?? "")}</string></dict>
</dict></plist>
`;
}

function launchDomain(uid) {
  if (!Number.isInteger(uid) || uid < 0) throw new Error("A logged-in macOS user session is required for Station.");
  return `gui/${uid}`;
}

const isMissingLaunchService = (error) => /could not find service|service not found|no such process|not loaded/i
  .test(`${error?.stderr ?? ""}\n${error?.stdout ?? ""}\n${error?.message ?? ""}`);

async function launchdState(target, exec) {
  try {
    const { stdout } = await exec("launchctl", ["print", target], { encoding: "utf8", timeout: 30_000 });
    const state = /^\s*state\s*=\s*(.+?)\s*$/mi.exec(stdout)?.[1]?.toLowerCase();
    const lastExit = /^\s*last exit code\s*=\s*(-?\d+)/mi.exec(stdout)?.[1];
    return { loaded: true, running: state === "running", lastResult: lastExit ? Number(lastExit) : null };
  } catch (error) {
    if (isMissingLaunchService(error)) return { loaded: false, running: false, lastResult: null };
    throw new Error(`launchctl could not report Station: ${error.message}`, { cause: error });
  }
}

async function runLaunchdOperation(operation, { baseDir = weftHome(), cliPath, nodePath, autostart = true,
  userHome = homedir(), uid = process.getuid?.() } = {}, exec) {
  const domain = launchDomain(uid);
  const target = `${domain}/${STATION_LAUNCH_AGENT_LABEL}`;
  const plistPath = stationLaunchAgentPath({ userHome });
  const current = await launchdState(target, exec);
  let installed = null;
  try { installed = readFileSync(plistPath, "utf8"); } catch { /* Not installed yet. */ }
  if (operation === "status") {
    return {
      state: current.running ? "Running" : current.loaded ? "Ready" : "NotRegistered", taskName: STATION_LAUNCH_AGENT_LABEL,
      lastResult: current.lastResult, autostart: /<key>RunAtLoad<\/key><true\/>/.test(installed ?? ""),
      installId: /<key>WEFT_INSTALL_ID<\/key><string>([0-9a-f]+)<\/string>/.exec(installed ?? "")?.[1] ?? null,
      legacyRelayTask: false,
    };
  }
  if (operation === "stop") {
    mkdirSync(resolve(baseDir), { recursive: true, mode: 0o700 });
    writeFileSync(stationStopMarkerPath(baseDir), "stopped", { mode: 0o600 });
    if (current.loaded) {
      try { await exec("launchctl", ["bootout", target], { encoding: "utf8", timeout: 30_000 }); }
      catch (error) { if (!isMissingLaunchService(error)) throw error; }
    }
    return { state: "Stopped", taskName: STATION_LAUNCH_AGENT_LABEL, wasRunning: current.running, legacyRelayRemoved: false };
  }
  const desired = stationLaunchAgentPlist({ baseDir, cliPath, nodePath, autostart });
  rmSync(stationStopMarkerPath(baseDir), { force: true });
  if (installed === desired && current.running) {
    return { state: "Running", taskName: STATION_LAUNCH_AGENT_LABEL, outcome: "already-running", autostart, legacyRelayRemoved: false };
  }
  if (current.loaded) {
    try { await exec("launchctl", ["bootout", target], { encoding: "utf8", timeout: 30_000 }); }
    catch (error) { if (!isMissingLaunchService(error)) throw error; }
  }
  if (installed !== desired) {
    mkdirSync(join(userHome, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(plistPath, desired, { mode: 0o644 });
  }
  clearRegistry(STATION_RESTARTS_FILE, { baseDir });
  clearRegistry(STATION_FAILURE_FILE, { baseDir });
  await exec("launchctl", ["bootstrap", domain, plistPath], { encoding: "utf8", timeout: 30_000 });
  await exec("launchctl", ["kickstart", target], { encoding: "utf8", timeout: 30_000 });
  return { state: "Running", taskName: STATION_LAUNCH_AGENT_LABEL, outcome: current.running ? "restarted" : "started", autostart, legacyRelayRemoved: false };
}

async function runDetachedOperation(operation, { baseDir = weftHome(), cliPath, nodePath = process.execPath } = {}, {
  spawnProcess = spawn, isAlive = isPidAlive, kill = (pid) => process.kill(pid),
} = {}) {
  const record = readRegistry(STATION_SUPERVISOR_FILE, { baseDir });
  const supervisorAlive = isAlive(record?.pid);
  const installId = stationInstallId({ cliPath });
  const killStation = () => {
    for (const pid of [record?.pid, readStationStatusFile({ baseDir })?.pid]) {
      if (isAlive(pid)) { try { kill(pid); } catch { /* Already gone. */ } }
    }
  };
  if (operation === "status") {
    return { state: supervisorAlive ? "Running" : "NotRegistered", taskName: "detached", lastResult: null,
      autostart: false, installId: record?.installId ?? null, legacyRelayTask: false };
  }
  if (operation === "stop") {
    mkdirSync(resolve(baseDir), { recursive: true, mode: 0o700 });
    writeFileSync(stationStopMarkerPath(baseDir), "stopped", { mode: 0o600 });
    killStation();
    clearRegistry(STATION_SUPERVISOR_FILE, { baseDir });
    return { state: "Stopped", taskName: "detached", wasRunning: supervisorAlive, legacyRelayRemoved: false };
  }
  rmSync(stationStopMarkerPath(baseDir), { force: true });
  if (supervisorAlive && record.installId === installId) {
    return { state: "Running", taskName: "detached", outcome: "already-running", autostart: false, legacyRelayRemoved: false };
  }
  if (supervisorAlive) killStation();
  const child = spawnProcess(nodePath, [resolve(cliPath), "__station-supervisor", resolve(baseDir)], {
    detached: true, stdio: "ignore", env: { ...process.env, WEFT_HOME: resolve(baseDir) },
  });
  child.unref?.();
  writeRegistryAtomic(STATION_SUPERVISOR_FILE, { pid: child.pid, installId, startedAt: Date.now() }, { baseDir });
  return { state: "Running", taskName: "detached", outcome: supervisorAlive ? "restarted" : "started", autostart: false, legacyRelayRemoved: false };
}

/**
 * Run a lifecycle operation ("start" | "stop" | "status") on this platform's service manager.
 * Result: { state, taskName, outcome?, autostart, installId?, lastResult?, legacyRelayRemoved?, legacyRelayTask? }.
 */
export async function stationServiceOperation(operation, options = {}, {
  platform = process.platform, exec = execFileAsync, detached = {},
} = {}) {
  const normalized = { baseDir: weftHome(), nodePath: process.execPath, ...options };
  const pathRules = platform === "win32" ? win32 : { isAbsolute };
  if (operation !== "status" && operation !== "stop" && (!normalized.cliPath || !pathRules.isAbsolute(normalized.cliPath))) {
    throw new Error("An absolute Weft CLI path is required.");
  }
  if (platform === "win32") return runWindowsTaskOperation(operation, normalized, exec);
  if (platform === "darwin") return runLaunchdOperation(operation, normalized, exec);
  return runDetachedOperation(operation, normalized, detached);
}

/** `weft start`: install or repair the service definition, then run Station. */
export function startStation(options, dependencies) {
  return stationServiceOperation("start", options, dependencies);
}

/** `weft stop`: set the stop marker and end Station (it stays stopped across sign-in). */
export function stopStation(options, dependencies) {
  return stationServiceOperation("stop", options, dependencies);
}

export function readStationService(options, dependencies) {
  return stationServiceOperation("status", options, dependencies);
}

/** Supervisor restart history written after each worker exit, or null. */
export function readStationRestarts({ baseDir = weftHome() } = {}) {
  const value = readRegistry(STATION_RESTARTS_FILE, { baseDir });
  return value && Number.isFinite(value.lastExitAt) ? value : null;
}

/**
 * Wait until Station's status file shows a live process that wrote it after `since`.
 * Returns the status, or null when it did not appear within `timeoutMs`.
 */
export async function waitForStationStatus({ baseDir = weftHome(), since = Date.now(), timeoutMs = 20_000,
  pollMs = 250, now = Date.now, sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  readStatus = () => readStationStatusFile({ baseDir }), isAlive = isPidAlive } = {}) {
  const deadline = now() + timeoutMs;
  for (;;) {
    const status = readStatus();
    if (status && isAlive(status.pid) && Number(status.updatedAt) >= since) return status;
    if (now() >= deadline) return null;
    await sleep(pollMs);
  }
}

/** Node supervisor for Linux, with the same backoff as the Windows supervisor. */
export async function runStationSupervisor({ baseDir, cliPath, nodePath = process.execPath, spawnWorker = spawn,
  now = Date.now, random = Math.random, sleep = (ms) => new Promise((done) => setTimeout(done, ms)) } = {}) {
  if (!baseDir || !isAbsolute(baseDir) || !cliPath || !isAbsolute(cliPath)) throw new Error("Invalid Station supervisor invocation.");
  const home = resolve(baseDir);
  let baseMs = 0;
  let restarts = 0;
  for (;;) {
    if (isStationStopRequested({ baseDir: home })) return 0;
    const startedAt = now();
    const exit = await new Promise((resolveExit) => {
      const child = spawnWorker(nodePath, [resolve(cliPath), ...WORKER_ARGUMENTS, home], {
        stdio: "ignore", windowsHide: true, env: { ...process.env, WEFT_HOME: home },
      });
      child.once("error", () => resolveExit({ code: 1 }));
      child.once("exit", (code, signal) => resolveExit({ code, signal }));
    });
    if (isStationStopRequested({ baseDir: home })) return 0;
    const exitedAt = now();
    const next = nextSupervisorDelay({ previousBaseMs: baseMs, runMs: exitedAt - startedAt, random });
    baseMs = next.baseMs;
    restarts += 1;
    writeRegistryAtomic(STATION_RESTARTS_FILE, {
      restarts, lastExitCode: exit.code ?? null, lastSignal: exit.signal ?? null, lastExitAt: exitedAt,
      lastRunSeconds: Math.round((exitedAt - startedAt) / 100) / 10, nextRestartAt: exitedAt + next.delayMs,
    }, { baseDir: home });
    await sleep(next.delayMs);
  }
}

/** Stable fingerprint of this machine's external network addresses; changes on a network switch. */
export function networkFingerprint(interfaces = networkInterfaces()) {
  return Object.values(interfaces).flat().filter((entry) => entry && !entry.internal)
    .map((entry) => `${entry.family}:${entry.address}`).sort().join(",");
}

/**
 * Wake and network-change detector: a 10 s timer. A gap over 60 s between ticks means the laptop
 * slept, so `onWake` fires; a changed set of addresses fires `onNetworkChange`.
 */
export function createWakeDetector({
  onWake = () => {}, onNetworkChange = () => {}, intervalMs = 10_000, gapMs = 60_000,
  now = Date.now, readNetworkFingerprint = () => networkFingerprint(),
  setTimer = (callback, ms) => setInterval(callback, ms), clearTimer = (timer) => clearInterval(timer),
} = {}) {
  let lastTickAt = null;
  let lastFingerprint = null;
  let timer = null;
  const safeFingerprint = () => {
    try { return readNetworkFingerprint(); } catch { return lastFingerprint; }
  };
  const detector = {
    tick() {
      const at = now();
      const gap = lastTickAt === null ? 0 : at - lastTickAt;
      const woke = gap > gapMs;
      lastTickAt = at;
      const fingerprint = safeFingerprint();
      const networkChanged = lastFingerprint !== null && fingerprint !== lastFingerprint;
      lastFingerprint = fingerprint;
      if (woke) onWake({ gapMs: gap });
      else if (networkChanged) onNetworkChange();
      return { woke, networkChanged };
    },
    start() {
      lastTickAt = now();
      lastFingerprint = safeFingerprint();
      timer = setTimer(() => detector.tick(), intervalMs);
      timer?.unref?.();
      return () => detector.stop();
    },
    stop() {
      if (timer) clearTimer(timer);
      timer = null;
    },
  };
  return detector;
}

/**
 * Event-loop watchdog: a 5 s timer measures how late it fires. Three consecutive lags over 15 s,
 * or one over 60 s that is not a sleep/resume, call `onStall` (the worker then exits non-zero and
 * the supervisor restarts it). A long lag is a resume when the monotonic clock did not advance
 * with the wall clock; Windows' monotonic clock keeps counting during sleep, so there any single
 * long lag is treated as a resume and only the sustained-lag rule applies.
 */
export function createEventLoopWatchdog({
  onStall = () => {}, onResume = () => {}, intervalMs = 5_000, stallMs = 60_000, slowMs = 15_000, slowTicksBeforeStall = 3,
  now = Date.now, monotonicNow = () => performance.now(), platform = process.platform,
  setTimer = (callback, ms) => setInterval(callback, ms), clearTimer = (timer) => clearInterval(timer),
} = {}) {
  let lastWall = null;
  let lastMonotonic = null;
  let slowTicks = 0;
  let timer = null;
  const watchdog = {
    tick() {
      const wall = now();
      const monotonic = monotonicNow();
      const lagMs = wall - lastWall - intervalMs;
      const monotonicLagMs = monotonic - lastMonotonic - intervalMs;
      lastWall = wall;
      lastMonotonic = monotonic;
      if (lagMs > stallMs) {
        const suspended = platform === "win32" || monotonicLagMs < lagMs - stallMs / 2;
        slowTicks = 0;
        if (suspended) {
          onResume({ lagMs });
          return "resumed";
        }
        onStall({ lagMs, reason: "event-loop-blocked" });
        return "stalled";
      }
      slowTicks = lagMs > slowMs ? slowTicks + 1 : 0;
      if (slowTicks >= slowTicksBeforeStall) {
        onStall({ lagMs, reason: "event-loop-slow" });
        return "stalled";
      }
      return "ok";
    },
    start() {
      lastWall = now();
      lastMonotonic = monotonicNow();
      timer = setTimer(() => watchdog.tick(), intervalMs);
      timer?.unref?.();
      return () => watchdog.stop();
    },
    stop() {
      if (timer) clearTimer(timer);
      timer = null;
    },
  };
  return watchdog;
}

/** Start the worker's event-loop watchdog: a stall is logged, then the process exits with code 70. */
export function startEventLoopWatchdog({ baseDir, exit = (code) => process.exit(code) } = {}) {
  return createEventLoopWatchdog({
    onStall: ({ lagMs, reason }) => {
      appendStationLog("station.event_loop_stalled", { delayMs: Math.round(lagMs), reason }, { level: "error", ...(baseDir ? { baseDir } : {}) });
      exit(70);
    },
  }).start();
}

const EXIT_CODE_MEANINGS = new Map([
  [1, "Weft exited because of an error."],
  [70, "The event-loop watchdog restarted Station because it stopped responding."],
  [0xC000013A, "The worker's console was interrupted or closed (Ctrl+C, console close or Windows sign-out)."],
  [0xC0000005, "Native crash: access violation."],
  [0xC00000FD, "Native crash: stack overflow."],
  [0xC0000409, "Native crash: the process stopped itself after detecting a fatal error."],
  [0xC0000142, "Windows could not initialize the process, often because the session is ending."],
  [0x41306, "Task Scheduler terminated the task."],
]);

/** Exit code as Windows shows it (hex for status codes) plus a plain-English meaning. */
export function describeExitCode(exitCode) {
  if (!Number.isInteger(exitCode)) return { code: "unknown", meaning: "No exit code was reported." };
  const unsigned = exitCode >>> 0;
  return {
    code: unsigned > 0xFFFF ? `0x${unsigned.toString(16).toUpperCase()}` : String(unsigned),
    meaning: EXIT_CODE_MEANINGS.get(unsigned) ?? "Station exited with an unexpected code.",
  };
}

/** A safe, one-line summary of a fatal worker error: no stack, credentials or addresses. */
export function summarizeWorkerError(error) {
  const text = (value, limit) => String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/https?:\/\/\S+|wss?:\/\/\S+/gi, "[address]")
    .replace(/\b(Bearer|token|secret|password|api[-_]?key)(\s*[:= ]\s*)\S+/gi, "$1$2[redacted]")
    .trim().slice(0, limit);
  const firstLine = String(error?.message ?? error ?? "Unknown error").split(/\r?\n/)[0];
  const frame = String(error?.stack ?? "").split(/\r?\n/).slice(1)
    .map((line) => /\(?([^()\s]+?):(\d+):\d+\)?\s*$/.exec(line.trim())).find(Boolean);
  return {
    name: text(error?.name ?? "Error", 60) || "Error",
    code: typeof error?.code === "string" || Number.isInteger(error?.code) ? text(error.code, 60) : null,
    message: text(firstLine, 500) || "Unknown error",
    location: frame ? `${text(frame[1].split(/[\\/]/).pop(), 80)}:${frame[2]}` : null,
  };
}

/** Record the worker's fatal error for `weft status`. Never throws. */
export function recordStationFailure(error, { baseDir = weftHome(), now = Date.now } = {}) {
  try {
    writeRegistryAtomic(STATION_FAILURE_FILE, { at: now(), pid: process.pid, version: resolveVersion(), ...summarizeWorkerError(error) }, { baseDir });
  } catch {
    // Recording a failure must never hide the original one.
  }
}

export function readStationFailure({ baseDir = weftHome() } = {}) {
  const value = readRegistry(STATION_FAILURE_FILE, { baseDir });
  return value && typeof value.message === "string" ? value : null;
}
