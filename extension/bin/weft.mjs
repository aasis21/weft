#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname, homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { stdin as input, stdout as output } from "node:process";
import readline from "node:readline/promises";
import QRCode from "qrcode";
import { pairingQrText } from "../src/pairingLink.mjs";
import { createStation } from "../src/station.mjs";
import { resolveTransportDescriptor } from "../src/transportFactory.mjs";
import {
  clearTransportConfig,
  saveTransportConfig,
  loadSupabaseCredentials,
  supabaseCredentialsPath,
  savePairingMode,
  isPersistentPairingEnabled,
  loadDefaultPermissionMode,
  saveDefaultPermissionMode,
  loadDeviceName,
  saveDeviceName,
} from "../src/transportConfig.mjs";
import { addProject, weftHome, listProjects, removeProject, setDefault } from "../src/projects.mjs";
import { getOrCreatePersistedIdentity, clearPersistedIdentity, rotatePersistedIdentity } from "../src/pairingIdentity.mjs";
import {
  ensureDevTunnelRelay,
  describeStage,
  healthyRegistryEntry,
  probePublicRelay,
  forceStopDevTunnel,
  findDevTunnelBinary,
  ensureDevTunnelLogin,
  DEVTUNNEL_REGISTRY_FILE,
} from "../src/devtunnel.mjs";
import { loadTransportConfig, isTerminalEnabled, isDiagnosticLoggingEnabled } from "../src/transportConfig.mjs";
import { readRegistry, isPidAlive, writeRegistryAtomic } from "../src/registryFile.mjs";
import { transportIdentity } from "@aasis21/weft-shared";
import { enableStationLog, appendStationLog, stationLogPath } from "../src/stationLog.mjs";
import { resolveVersion } from "../src/version.mjs";
import { parseStartOptions } from "../src/startOptions.mjs";
import {
  backgroundCommand, backgroundTaskOperation, createBackgroundControl,
  startBackground, stopBackground, summarizeWorkerError, workerFailureFileName,
  readWorkerCrashReport, readUnexpectedTaskExit, describeWorkerProblem, runBackgroundSupervisor,
} from "../src/backgroundLifecycle.mjs";
import { attachTerminal } from "../src/terminalClient.mjs";
import { NATIVE_TARGETS, requiredNativeFiles, stageNativeRuntime } from "../../scripts/native-runtime.mjs";
import { commitStagedFiles } from "../../scripts/install-transaction.mjs";
import { RELEASE_BUNDLE_NAMES, RELEASE_SKILL_NAME, validateInstallDescriptor } from "../../scripts/release-layout.mjs";
import { createManagement } from "../src/management.mjs";
import { openControlCenter, inspectControlCenter, stopControlCenter, createControlCenterHost } from "../src/controlCenter.mjs";
import { installControlCenterShortcut } from "../src/controlCenterShortcut.mjs";
import { decideStationAction, expectedStationIdentity, stationSummaryLines, cleanupNodePtyBackups } from "../src/ensureStation.mjs";
import { checkCopilotSetup } from "../src/copilotHealth.mjs";

const [, , command = "ui", ...args] = process.argv;
const management = createManagement({ cliPath: fileURLToPath(import.meta.url) });

// Where the end-user installer drops Weft's code bundles (CODE only — all user data lives in
// ~/.weft). `weft update` refreshes these in place from the cloud; `weft clean-install` wipes both
// this dir and ~/.weft, then re-runs the bootstrap installer. Both honor env overrides so they can
// be exercised against a local mirror without touching a real install or the network.
const INSTALL_BASE = (process.env.WEFT_INSTALL_BASE || "https://useweft.netlify.app").replace(/\/+$/, "");
function extensionInstallDir() {
  return process.env.WEFT_INSTALL_DIR || join(homedir(), ".copilot", "extensions", "weft");
}
function skillInstallDir() {
  return process.env.WEFT_SKILL_DIR || join(homedir(), ".copilot", "skills", "weft-how-to-use");
}

const supportsColor = Boolean(process.stdout.isTTY) && process.env.NO_COLOR === undefined;
const wrap = (open, close) => (text) => (supportsColor ? `\x1b[${open}m${text}\x1b[${close}m` : String(text));
const c = {
  bold: wrap(1, 22),
  dim: wrap(2, 22),
  cyan: wrap(36, 39),
  green: wrap(32, 39),
  brightGreen: wrap(92, 39),
  yellow: wrap(33, 39),
  red: wrap(31, 39),
};

function printHeader(title) {
  const width = title.length + 4;
  const bar = "─".repeat(width);
  console.log(c.cyan(`┌${bar}┐`));
  console.log(`${c.cyan("│")}  ${c.bold(title)}  ${c.cyan("│")}`);
  console.log(c.cyan(`└${bar}┘`));
}

// Print a (possibly multi-line) failure message consistently: the first line is the red headline,
// every following line (our error messages use indented "  • do this" bullets) is dimmed so the
// actionable steps read as guidance rather than noise. Used by the devtunnel/start paths whose
// errors carry step-by-step recovery instructions.
function printFailure(err) {
  const message = err?.message ?? String(err);
  const [headline, ...rest] = message.split("\n");
  console.error(`${c.red("✗")} ${c.bold(headline)}`);
  for (const line of rest) console.error(c.dim(line));
}

// A background worker that is about to exit on a fatal error records the error itself, so the
// dashboard and `weft status` can show what actually failed instead of only an exit code. Only the
// latest failure per worker is kept, locally, and only while local diagnostics are enabled.
function recordBackgroundWorkerFailure(error) {
  const [role, home] = args;
  if (command !== "__background-worker" || !["station", "relay"].includes(role) || !home || !isAbsolute(home)) return;
  try {
    if (!isDiagnosticLoggingEnabled({ baseDir: home })) return;
    writeRegistryAtomic(workerFailureFileName(role), {
      at: Date.now(), pid: process.pid, version: resolveVersion(), ...summarizeWorkerError(error),
    }, { baseDir: home });
  } catch {
    // Recording a failure must never hide the original one.
  }
}

// Last-resort safety net: `weft start` is a long-running station process — any stray unhandled
// rejection or synchronous throw from deep in the transport/heartbeat stack must never silently
// kill it (that's the "crashed 100s after the heartbeat fired, no stack trace" bug). We keep the
// process alive and print the real stack so the root cause is diagnosable, instead of Node's
// default --unhandled-rejections=throw behavior taking the whole station down.
process.on("unhandledRejection", (reason) => {
  console.error(`\n${c.red("✗ unhandled rejection (station kept running):")}`, reason?.stack ?? reason);
  appendStationLog("process.unhandled_rejection", { error: reason?.stack ?? String(reason) }, { level: "error" });
  if (["__background-worker", "__background-supervisor", "__ui-host"].includes(command)) {
    recordBackgroundWorkerFailure(reason);
    process.exit(1);
  }
});
process.on("uncaughtException", (err) => {
  console.error(`\n${c.red("✗ uncaught exception (station kept running):")}`, err?.stack ?? err);
  appendStationLog("process.uncaught_exception", { error: err?.stack ?? String(err) }, { level: "error" });
  if (["__background-worker", "__background-supervisor", "__ui-host"].includes(command)) {
    recordBackgroundWorkerFailure(err);
    process.exit(1);
  }
});

// Every command runs inside main(), which is CALLED AT THE VERY BOTTOM of this file — never
// inline here. Long-running commands (`weft start`, `weft devtunnel start`) never return, so a
// top-level `await` at this point would suspend module evaluation forever and leave every
// `const` below it permanently uninitialized. That is not theoretical: RELAY_HEALTH_INTERVAL_MS
// and friends live near the bottom, and while the dispatch ran here esbuild lowered them to
// `var`, so instead of a loud ReferenceError the watchdog silently got `undefined` — a 15ms
// timer that declared the relay wedged without probing it once, then died on an undefined
// `stamp()`. Keeping the call last means the whole module is initialized before any command
// starts. test/cliDispatch.test.mjs enforces it.
async function main() {
  try {
    if (command === "help" || command === "--help" || command === "-h") {
      usage();
    } else if (command === "version" || command === "--version" || command === "-v") {
      printVersion();
    } else if (command === "start") {
      const options = parseStartOptions(args);
      if (options.help) printStartHelp();
      else await startCommand(options);
    } else if (command === "stop") {
      await stationStop();
    } else if (command === "status") {
      await stationStatus();
    } else if (command === "ui") {
      if (args.length > 1 || args[0] && !["--browser", "status", "stop", "shortcut"].includes(args[0])) throw new Error("Usage: weft ui [--browser|status|stop|shortcut]");
      if (args[0] === "shortcut") {
        if (process.platform !== "win32") throw new Error("Windows desktop shortcuts require Windows.");
        await installControlCenterShortcut({ installDir: extensionInstallDir(), desktop: true });
        console.log("Weft Control Center desktop shortcut created.");
      } else
      if (args[0] === "stop") {
        await stopControlCenter();
        console.log("Control Center stopped. Station, relay, and Copilot are unchanged.");
      } else if (args[0] === "status") {
        const status = await inspectControlCenter();
        console.log(status ? `Control Center is running (pid ${status.pid}).` : "Control Center is not running.");
      } else {
        const opened = await openControlCenter({ cliPath: fileURLToPath(import.meta.url), browserMode: args[0] === "--browser" });
        console.log(opened?.presentation?.mode === "app-window"
          ? "Weft Control Center opened in its own app window. Closing it does not stop workloads."
          : "Weft Control Center opened in your browser. Closing it does not stop workloads.");
        if (opened?.presentation?.fallback) console.log("No supported Chromium browser was found for app-window mode. No browser was installed; the default browser was used.");
      }
    } else if (command === "__ui-host") {
      if (args.length !== 1 || !isAbsolute(args[0])) throw new Error("Invalid UI host invocation.");
      await createControlCenterHost({ baseDir: args[0], cliPath: fileURLToPath(import.meta.url) });
    } else if (command === "__background-worker") {
      await backgroundWorker(args);
    } else if (command === "__background-supervisor") {
      if (process.platform !== "darwin" || args.length !== 2) throw new Error("Invalid background supervisor invocation.");
      await runBackgroundSupervisor(args[0], args[1], { cliPath: fileURLToPath(import.meta.url) });
    } else if (command === "terminal") {
      if (args.length !== 1 || args[0] !== "attach") throw new Error("Usage: weft terminal attach (opened by Station)");
      await attachTerminal();
    } else if (command === "add-project") {
      const [name, path, ...rest] = args;
      if (!name || !path) throw new Error("Usage: weft add-project <name> <path> [--default]");
      const project = await management.execute("project.add", { name, path: resolve(path), makeDefault: rest.includes("--default") });
      console.log(`Added project ${project.name}: ${project.path}${project.default ? " (default)" : ""}`);
    } else if (command === "remove-project") {
      const [name] = args;
      if (!name) throw new Error("Usage: weft remove-project <name>");
      await management.execute("project.remove", { name, confirmed: true });
      console.log(`Removed project ${name}`);
    } else if (command === "list-projects") {
      printProjects(listProjects());
    } else if (command === "set-default") {
      const [name] = args;
      if (!name) throw new Error("Usage: weft set-default <name>");
      await management.execute("project.default", { name });
      console.log(`Default project set to ${name}`);
    } else if (command === "set-transport") {
      await setTransport(args);
    } else if (command === "show-transport") {
      showTransport();
    } else if (command === "set-name") {
      await setName(args);
    } else if (command === "show-name") {
      showName();
    } else if (command === "set-permission") {
      await setPermission(args);
    } else if (command === "set-logging") {
      if (args.length !== 1 || !["on", "off"].includes(args[0])) throw new Error("Usage: weft set-logging <on|off>");
      await management.execute("settings.save", { loggingEnabled: args[0] === "on" }, { trustedCli: true });
      console.log(`Local Weft diagnostic logging is ${args[0]} for this laptop. Existing logs and Copilot history are unchanged.`);
    } else if (command === "show-logging") {
      if (args.length) throw new Error("Usage: weft show-logging");
      console.log(`Local Weft diagnostic logging: ${isDiagnosticLoggingEnabled() ? "on" : "off"}`);
    } else if (command === "logs") {
      if (args.length) throw new Error("Usage: weft logs");
      const diagnostics = management.diagnostics();
      console.log(`Local diagnostics: ${diagnostics.enabled ? "on" : "off"} (latest ${diagnostics.entries.length} sanitized entries)`);
      for (const entry of diagnostics.entries) console.log(
        `${entry.timestamp} ${entry.level} ${entry.event} ${Object.entries(entry.fields).map(([key, value]) => `${key}=${value}`).join(" ")}`,
      );
    } else if (command === "doctor") {
      if (args.length) throw new Error("Usage: weft doctor");
      doctor();
    } else if (command === "show-permission") {
      showPermission();
    } else if (command === "set-pairing") {
      await setPairing(args);
    } else if (command === "rotate-pairing") {
      await rotatePairing();
    } else if (command === "devtunnel") {
      await devtunnelCommand(args);
    } else if (command === "update") {
      await update(args);
    } else if (command === "install") {
      await install(args);
    } else if (command === "clean-install") {
      await cleanInstall(args);
    } else {
      throw new Error(`Unknown command: ${command}`);
    }
  } catch (err) {
    appendStationLog("cli.failed", { code: err?.code ?? err?.name ?? "Error", phase: "cli" }, { level: "error" });
    recordBackgroundWorkerFailure(err);
    console.error(err?.message ?? String(err));
    if (command === "start") {
      console.error(
        "Pairing help: run `weft start --help`. For a different or refreshed phone, use " +
          "`weft start --new-device`.",
      );
    }
    process.exitCode = 1;
  }
}

async function setPairing([mode]) {
  if (mode !== "persistent" && mode !== "ephemeral") {
    throw new Error("Usage: weft set-pairing <persistent|ephemeral>");
  }
  await management.execute("settings.save", { pairingMode: mode }, { trustedCli: true });
  if (mode === "persistent") {
    // Mint (or reuse) the persisted identity right away so `weft show-pairing`/`weft start`
    // has something concrete to report immediately, rather than waiting for the next start.
    console.log("Pairing set to persistent: the same channel + device identity are reused across every 'weft start'.");
    console.log("An already-paired phone will reconnect without rescanning. Run 'weft rotate-pairing' to force a fresh code.");
  } else {
    console.log("Pairing set to ephemeral: a fresh channel + key are minted every run.");
  }
}

async function rotatePairing() {
  await management.execute("pairing.rotate", { confirmed: true });
  console.log("Persisted pairing identity rotated — the next 'weft start' will show a new QR to (re)scan.");
}

// Standalone entry point for the shared devtunnel relay — usable independently of any paired
// phone or `/weft` session, for first-time setup or troubleshooting. Shares provisioning/
// discovery logic with the extension (src/devtunnel.mjs) so behavior is identical either way.
async function devtunnelCommand([sub, ...rest]) {
  if (sub === "start") {
    if (rest.some((arg) => arg !== "--foreground") || rest.length > 1) {
      throw new Error("Usage: weft devtunnel start [--foreground]");
    }
    if (!["win32", "darwin"].includes(process.platform) || rest.includes("--foreground")) return devtunnelStart();
    const status = await management.execute("relay.start", {}, { interactive: true });
    console.log(`Dev Tunnel relay ready in the background: ${status.baseUrl}\nUse \`weft devtunnel stop\` to stop it.`);
    return;
  }
  if (rest.length) throw new Error("Usage: weft devtunnel <start|status|stop>");
  if (sub === "status") return devtunnelStatus();
  if (sub === "stop") return devtunnelStop();
  throw new Error("Usage: weft devtunnel <start|status|stop>");
}

function backgroundOptions() {
  return { baseDir: weftHome(), cliPath: fileURLToPath(import.meta.url) };
}

async function prepareBackgroundRelay() {
  if (await healthyRegistryEntry(undefined, { verifyPublic: true })) return;
  const bin = await findDevTunnelBinary();
  if (!bin) throw new Error("The Dev Tunnel CLI was not found or did not respond to `devtunnel --version` within 30 seconds. Check it in a terminal, then retry.");
  await ensureDevTunnelLogin(bin);
}

async function startCommand(options) {
  if (!["win32", "darwin"].includes(process.platform) || options.foreground) return start(options);
  // `weft update` runs the newly installed CLI's start to restart a Station running older code.
  const reason = process.env.WEFT_START_REASON === "update" ? "update" : "start";
  resolveTransportDescriptor();
  if (reason !== "update") await ensureAtLeastOneProject();
  if (options.newDevice) {
    await management.execute("pairing.replace", { confirmed: true });
  }
  const printed = new Set();
  const onProgress = (event) => {
    if (!event?.step || printed.has(event.label)) return;
    printed.add(event.label);
    console.log(c.dim(event.label));
  };
  const run = (replaceForeground) => management.execute("station.start",
    { reason, ...(replaceForeground ? { replaceForeground: true } : {}) },
    { interactive: true, trustedCli: true, onProgress });
  let status;
  try {
    status = await run(false);
  } catch (error) {
    if (error?.code !== "foreground-owned" || !process.stdin.isTTY || !process.stdout.isTTY) throw error;
    const rl = readline.createInterface({ input, output });
    const answer = (await rl.question(`Station is running in a terminal (PID ${error.pid}). Stop it and run Station in the background instead? [y/N] `)).trim().toLowerCase();
    rl.close();
    if (answer !== "y" && answer !== "yes") {
      console.log("Left the terminal Station running. Nothing was changed.");
      return;
    }
    status = await run(true);
  }
  printStationSummary(status);
  // A restarted Station no longer holds the node-pty copy an earlier update had to keep.
  reportNodePtyCleanup(cleanupNodePtyBackups(extensionInstallDir()));
  if (reason === "update") await reloadSessionsAfterUpdate();
  if (!status.paired) {
    const pairing = await backgroundCommand("station");
    console.log(await renderPairingQr(pairing.pairingPayload));
  }
  else if (status.outcome !== "already-running") console.log("Your paired phone reconnects automatically; no new scan is needed.");
  console.log(c.dim("You can close this terminal."));
}

function printStationSummary(summary) {
  const [headline, ...details] = stationSummaryLines(summary);
  console.log(headline.startsWith("✓") ? c.green(headline) : c.bold(headline));
  for (const line of details) console.log(line);
}

function reportNodePtyCleanup(cleanup) {
  if (cleanup.removed.length) console.log(c.dim(`Removed ${cleanup.removed.length} leftover node-pty backup folder(s).`));
  if (cleanup.remaining.length) {
    console.log(c.yellow(`${cleanup.remaining.length} leftover node-pty backup folder(s) are still in use and were kept: ${cleanup.remaining.map((item) => item.name).join(", ")}.`));
    console.log(c.dim("They are removed by the next `weft start` or `weft update` once nothing uses them."));
  }
}

/** After an update, open sessions on an older Weft reload it, each when its current turn ends. */
async function reloadSessionsAfterUpdate(installedVersion) {
  try {
    const result = await management.execute("sessions.reloadAll", {
      confirmed: true, source: "update", ...(installedVersion ? { installedVersion } : {}),
    }, { trustedCli: true });
    if (result.reloaded + result.waiting + result.manual + result.unsupported + result.failed > 0) console.log(c.dim(result.message));
  } catch (error) {
    console.log(c.yellow(`Open sessions were not reloaded: ${error?.message ?? error}. Use Reload Weft in open sessions in Control Center.`));
  }
}

function readFileSyncSafe(path) {
  try { return readFileSync(path, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return ""; throw error; }
}

async function stationStatus() {
  if (!["win32", "darwin"].includes(process.platform)) throw new Error("Background Station management requires Windows or macOS. Use foreground Station on this platform.");
  const options = backgroundOptions();
  for (const role of ["station", "relay"]) {
    const label = role === "station" ? "Station" : "Relay";
    const workerStatus = await backgroundCommand(role);
    const crash = readWorkerCrashReport(role, { baseDir: options.baseDir, workerStartedAt: workerStatus?.startedAt });
    const task = workerStatus ? null : await backgroundTaskOperation("status", { ...options, role });
    const foregroundPid = role === "station"
      ? Number.parseInt(readFileSyncSafe(join(options.baseDir, "listener.lock")), 10) : null;
    if (!workerStatus && role === "station" && isPidAlive(foregroundPid)) {
      console.log(`Station: foreground (PID ${foregroundPid}).`);
      continue;
    }
    const unexpectedStop = task ? readUnexpectedTaskExit(role, task, { baseDir: options.baseDir }) : null;
    const problem = describeWorkerProblem(role, { crash, unexpectedStop });
    if (workerStatus && role === "station") {
      const looping = crash?.repeated && workerStatus.state !== "ready";
      if (looping) console.log("Station: crashing repeatedly.");
      else printStationSummary({
        outcome: "status", ...workerStatus, paired: workerStatus.paired === true,
        network: ["ready", "endpoint-refresh-needed"].includes(workerStatus.state) ? "ready" : "connecting",
      });
      const decision = decideStationAction({ ...workerStatus, state: looping ? "crash-looping" : workerStatus.state, expected: expectedStationIdentity(options.cliPath) });
      if (decision.action === "replace") {
        console.log(c.yellow(decision.reason === "update"
          ? `  Station runs ${decision.from}; ${decision.to} is installed. Run \`weft start\` to restart it on the installed version.`
          : "  Station runs from a different installation. Run `weft start` to restart it from this one."));
      }
    } else if (workerStatus) {
      const state = crash?.repeated && workerStatus.state !== "ready" ? "crashing repeatedly" : workerStatus.state;
      console.log(`${label}: ${state}${workerStatus.deviceName ? ` (${workerStatus.deviceName})` : ""}${workerStatus.error ? ` - ${workerStatus.error}` : ""}`);
    } else if (crash?.repeated) {
      console.log(`${label}: crashing repeatedly.`);
    } else if (task.state === "NotRegistered" || task.state === "Disabled") {
      if (role === "station") console.log("Station: stopped.");
      continue;
    } else {
      console.log(`${label}: ${unexpectedStop ? "stopped unexpectedly" : `not responding (task ${task.state})`}.`);
    }
    if (problem) console.log(`  ${problem}`);
  }
}

async function stationStop() {
  if (!["win32", "darwin"].includes(process.platform)) throw new Error("Use Ctrl+C in the foreground Station terminal on this platform.");
  const result = await management.execute("station.stop", { confirmed: true });
  console.log(`Background Station stopped.${result.error ? ` Graceful shutdown failed: ${result.error}` : ""} The shared relay remains available until \`weft devtunnel stop\`.`);
}

async function backgroundWorker([role, home, ...rest]) {
  if (!["win32", "darwin"].includes(process.platform) || rest.length || !["station", "relay"].includes(role) || !home || !isAbsolute(home)) {
    throw new Error("Invalid background worker invocation.");
  }
  process.env.WEFT_HOME = home;
  enableStationLog();
  appendStationLog("worker.start", { role, pid: process.pid, version: resolveVersion() });
  let state = { state: "starting", stage: role === "station" ? "starting-station" : "checking-cli", progressAt: Date.now() };
  let closing = false;
  let shutdown = null;
  let listener = null;
  const control = await createBackgroundControl(role, {
    activate: role === "station" ? (intent) => {
      if (!listener) throw new Error("Station is not ready.");
      return listener.openLocalSession(intent);
    } : undefined,
    traffic: role === "station" ? () => listener?.traffic?.() ?? { entries: [] } : undefined,
    status: () => role === "station" && listener && ["ready", "endpoint-refresh-needed"].includes(state.state)
      ? { ...state, state: listener.paired ? "ready" : state.state, pairingPayload: listener.pairingPayload, ...listener.managementStatus() }
      : state,
    stop: async () => {
      closing = true;
      state = { state: "stopping" };
      if (shutdown) await shutdown();
      if (role === "relay") await forceStopDevTunnel();
      await control.close();
      process.exit(0);
    },
  });
  if (role === "station") {
    try {
      await start({
        background: true,
        onProgress: (stage) => { state = { state: "starting", stage, progressAt: Date.now() }; },
        onReady: (value, stop) => {
          listener = value;
          shutdown = stop;
          state = { state: "ready", deviceName: value.deviceName };
        },
        onEndpointChanged: () => {
          state = { state: "endpoint-refresh-needed", deviceName: listener?.deviceName };
        },
      });
    } catch (error) {
      state = { state: "failed", error: error.message };
      await control.close();
      throw error;
    }
    return;
  }
  enableStationLog();
  let failures = 0;
  let needsProvision = true;
  let lastFailure = null;
  let lastHealthyAt = null;
  let provisionAttempts = 0;
  let previousState = null;
  while (!closing) {
    try {
      if (needsProvision) {
        state = { ...state, state: "starting", stage: "checking-cli", attempt: ++provisionAttempts, nextRetryAt: null, nextCheckAt: null, error: null };
        const result = await ensureDevTunnelRelay({
          interactive: false,
          onProgress: (stage) => { state = { ...state, stage, progressAt: Date.now() }; },
        });
        state = { state: "ready", baseUrl: result.baseUrl, stage: "ready", checkedAt: Date.now(), localHealth: "ok", forwarding: "not-checked" };
        needsProvision = false;
        failures = 0;
        lastFailure = null;
      } else {
        const local = await healthyRegistryEntry();
        const publicState = local ? await probePublicRelay(local.baseUrl) : "rejected";
        const checkedAt = Date.now();
        const health = { checkedAt, localHealth: local ? "ok" : "unhealthy", forwarding: publicState };
        if (publicState === "ok") {
          lastHealthyAt = checkedAt;
          state = { state: "ready", baseUrl: local.baseUrl, stage: "ready", ...health };
          failures = 0;
        } else if (publicState === "unreachable") {
          state = { state: "waiting-network", baseUrl: local.baseUrl, stage: "waiting-network", ...health };
          failures = 0;
        } else {
          failures++;
          state = { state: "recovering", baseUrl: state.baseUrl, stage: "checking-health", ...health };
          needsProvision = failures >= 3;
        }
      }
    } catch (error) {
      state = { state: "failed", error: error.message.split("\n")[0], stage: "retrying" };
      if (state.error !== lastFailure) {
        appendStationLog("background.relay_recovery_failed", { error: error.name }, { level: "error" });
        lastFailure = state.error;
      }
      needsProvision = true;
    }
    state = {
      ...state, lastHealthyAt,
      attempt: provisionAttempts,
      ...(state.state === "ready" ? { nextCheckAt: Date.now() + 30_000 } : { nextRetryAt: Date.now() + 30_000 }),
    };
    if (state.state !== previousState) {
      appendStationLog("worker.state", { role, state: state.state, stage: state.stage, attempt: provisionAttempts });
      previousState = state.state;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 30_000));
  }
}

async function devtunnelStart() {
  printHeader("WEFT DEVTUNNEL");

  // Provision-and-own vs attach-and-watch: ensureDevTunnelRelay returns `child: null` iff a
  // healthy relay was already running on this machine — this terminal then just watches, and
  // Ctrl+C exits the watcher without touching the relay. Otherwise `child` is the ChildProcess
  // this terminal spawned, whose lifetime is now tied to it (Ctrl+C or terminal close → tear it
  // all down, including the cloud tunnel).
  const status = createProvisionStatusLine();
  const existing = await healthyRegistryEntry(undefined, { verifyPublic: true });
  // Capture the URL a prior (possibly-preserved) run left behind BEFORE we provision, so after
  // startup we can tell the user whether the URL survived — in persistent mode a matching URL means
  // already-paired phones reconnect with no re-scan; a changed URL (e.g. port fallback) means they
  // must re-scan.
  const persistent = isPersistentPairingEnabled();
  const priorUrl = persistent ? readRegistry(DEVTUNNEL_REGISTRY_FILE)?.baseUrl ?? null : null;
  let child = null;
  let baseUrl;

  if (existing) {
    baseUrl = existing.baseUrl;
    console.log(`${c.green("✓")} ${c.bold("devtunnel already running")}  ${c.dim(baseUrl)}`);
    console.log(c.dim(`pid ${existing.pid} · owned by another terminal — this one is just watching.`));
    console.log(c.dim("Ctrl+C exits the watcher; the relay keeps running until its owning terminal closes."));
    await watchExistingRelay(existing.pid);
    return;
  }

  status.start();
  try {
    const result = await ensureDevTunnelRelay({
      onProgress: (stage) => status.setStage(stage),
      onRetry: (attempt, maxAttempts) => status.setRetry(attempt, maxAttempts),
    });
    status.stop();
    baseUrl = result.baseUrl;
    child = result.child;
  } catch (err) {
    status.stop();
    printFailure(err);
    process.exitCode = 1;
    return;
  }

  console.log(`${c.green("✓")} ${c.bold("devtunnel ready")}  ${c.dim(baseUrl)}`);
  if (persistent) {
    if (priorUrl && priorUrl === baseUrl) {
      console.log(c.dim("Same URL as before — already-paired phones reconnect without re-scanning."));
    } else if (priorUrl && priorUrl !== baseUrl) {
      console.log(`${c.yellow("!")} URL changed since last run — phones paired to the old URL must re-scan the QR.`);
    }
    console.log(c.dim("This terminal owns the relay. Keep it open — every `weft start` and `/weft`"));
    console.log(c.dim("on this machine will use this tunnel. Persistent pairing is ON: Ctrl+C stops the relay"));
    console.log(c.dim("but keeps the cloud tunnel so the next start reuses this same URL."));
  } else {
    console.log(c.dim("This terminal owns the relay. Keep it open — every `weft start` and `/weft`"));
    console.log(c.dim("on this machine will use this tunnel. Ctrl+C stops the relay and deletes the cloud tunnel."));
  }
  await ownAndBlock(child);
}

// The owning terminal blocks on child.exit; a Ctrl+C (or SIGTERM) triggers forceStopDevTunnel
// rather than a bare child.kill() because on Windows a forwarded signal is an immediate hard-kill
// that bypasses the child's own cleanup handler — forceStopDevTunnel does the cleanup itself
// (taskkill, delete cloud tunnel, clear registry), which is cross-platform correct.
async function ownAndBlock(child) {
  let shuttingDown = false;
  const stop = async (label) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(c.dim(`\nStopping relay (${label})…`));
    try {
      const { preserved } = await forceStopDevTunnel();
      shuttingDown = preserved ? "preserved" : "deleted";
    } catch (err) {
      console.error(c.red(`teardown failed: ${err?.message ?? err}`));
    }
  };
  process.once("SIGINT", () => void stop("SIGINT"));
  process.once("SIGTERM", () => void stop("SIGTERM"));

  await new Promise((resolve) => child.once("exit", () => resolve()));
  const released = shuttingDown === "preserved" ? "cloud tunnel preserved for reuse." : "cloud tunnel released.";
  console.log(`${c.green("✓")} ${c.bold("relay stopped")} ${c.dim(`· ${released}`)}`);
}

// The watching terminal polls the owning pid every second; when it disappears (owner closed
// their terminal, or ran `weft devtunnel stop`), we exit the watcher cleanly. Ctrl+C in this
// terminal exits the watcher without disturbing the relay — this is the "attach" path.
async function watchExistingRelay(pid) {
  await new Promise((resolve) => {
    const interval = setInterval(() => {
      if (!isPidAlive(pid)) {
        clearInterval(interval);
        console.log(`\n${c.yellow("○")} ${c.bold("relay stopped")} ${c.dim(`(pid ${pid} exited).`)}`);
        resolve();
      }
    }, 1000);
    interval.unref?.();
    process.once("SIGINT", () => {
      clearInterval(interval);
      console.log(c.dim("\nExiting watcher — relay keeps running (owned by another terminal)."));
      resolve();
    });
  });
}

async function devtunnelStatus() {
  if (["win32", "darwin"].includes(process.platform)) {
    const manager = await backgroundCommand("relay");
    if (manager) console.log(`Background relay: ${manager.state}${manager.error ? ` - ${manager.error}` : ""}.`);
  }
  const registryEntry = readRegistry(DEVTUNNEL_REGISTRY_FILE);
  if (!registryEntry) {
    console.log(`${c.yellow("○")} Not running. Run ${c.bold("weft devtunnel start")} to provision it.`);
    return;
  }
  if (!isPidAlive(registryEntry.pid)) {
    // A preserved persistent tunnel deliberately has no live pid (relay stopped, tunnel kept).
    // Report it as idle-but-reusable rather than a stale entry to be reprovisioned.
    if (registryEntry.alive === false && registryEntry.baseUrl) {
      console.log(`${c.yellow("○")} ${c.bold("idle")} ${c.dim("· relay not running.")}`);
      console.log(c.dim(`   tunnel preserved — ${c.bold("weft devtunnel start")} reuses ${registryEntry.baseUrl} (no re-scan).`));
      return;
    }
    console.log(`${c.yellow("○")} Stale entry (pid ${registryEntry.pid} no longer running). Run ${c.bold("weft devtunnel start")} to reprovision.`);
    return;
  }
  const healthy = await healthyRegistryEntry();
  if (!healthy) {
    console.log(`${c.yellow("!")} Registered (pid ${registryEntry.pid}) but not accepting connections on port ${registryEntry.relayPort}.`);
    console.log(c.dim(`Run ${c.bold("weft devtunnel stop")} then ${c.bold("weft devtunnel start")} to reset it.`));
    return;
  }
  // The local relay answering says nothing about whether the tunnel still forwards from the
  // internet — those are two separate processes, and the tunnel side is the half that silently
  // dies (auth expiry, sleep, network change). Report them separately so "running" never lies.
  const publicState = await probePublicRelay(healthy.baseUrl);
  if (publicState === "rejected") {
    console.log(`${c.red("✗")} ${c.bold("relay up, tunnel dead")}  ${c.dim(healthy.baseUrl)}`);
    console.log(c.dim(`   The local relay (pid ${registryEntry.pid}) is fine, but the public tunnel refuses connections —`));
    console.log(c.dim("   your phone would see a 404. The devtunnel host lost its cloud connection."));
    console.log(c.dim(`Run ${c.bold("weft devtunnel stop")} then ${c.bold("weft devtunnel start")} to reset it.`));
    return;
  }
  const upForMs = Date.now() - (registryEntry.startedAt ?? Date.now());
  console.log(`${c.green("●")} ${c.bold("running")}  ${c.dim(healthy.baseUrl)}`);
  console.log(c.dim(`   pid ${registryEntry.pid} · up ${Math.round(upForMs / 1000)}s · tunnel ${registryEntry.tunnelId ?? "?"}`));
  if (publicState === "unreachable") {
    console.log(c.yellow("   Couldn't reach the tunnel from here — this machine may be offline."));
  }
}

async function devtunnelStop() {
  if (["win32", "darwin"].includes(process.platform)) {
    const result = await stopBackground("relay", backgroundOptions());
    if (result.error) console.error(`Background relay required a forced stop: ${result.error}`);
  }
  const { stopped, entry, preserved } = await forceStopDevTunnel();
  if (!stopped) {
    console.log(c.dim("Nothing was running."));
    return;
  }
  console.log(`${c.green("✓")} Stopped the shared devtunnel relay${entry?.pid ? ` (was pid ${entry.pid})` : ""}.`);
  if (preserved && entry?.baseUrl) {
    console.log(c.dim(`   Persistent pairing ON — cloud tunnel ${entry.tunnelId ?? ""} preserved; next start reuses ${entry.baseUrl}.`));
  }
}

// Live status line for `weft devtunnel start`, shown while ensureDevTunnelRelay works
// through its stages. Mirrors createStatusLine's spinner/redraw approach below, but renders
// provisioning stage + retry-attempt text instead of device-connection state.
function createProvisionStatusLine() {
  const tty = Boolean(process.stdout.isTTY);
  const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let spinnerFrame = 0;
  let spinnerTimer = null;
  let label = "starting…";

  function render() {
    if (!tty) return;
    const spin = c.yellow(SPINNER_FRAMES[spinnerFrame % SPINNER_FRAMES.length]);
    process.stdout.write(`\r\x1b[2K${spin} ${c.dim(label)}`);
  }

  return {
    start() {
      if (!tty) {
        console.log("Setting up a devtunnel — this can take a couple of minutes on first run…");
        return;
      }
      spinnerTimer = setInterval(() => {
        spinnerFrame += 1;
        render();
      }, 120);
      spinnerTimer.unref?.();
      render();
    },
    setStage(stage) {
      label = describeStage(stage);
      if (!tty) console.log(label);
      else render();
    },
    setRetry(attempt, maxAttempts) {
      label = `still setting up (attempt ${attempt + 1}/${maxAttempts})…`;
      if (!tty) console.log(label);
      else render();
    },
    stop() {
      clearInterval(spinnerTimer);
      spinnerTimer = null;
      if (tty) process.stdout.write("\r\x1b[2K");
    },
  };
}

async function start({ newDevice = false, background = false, onReady = null, onEndpointChanged = null, onProgress = null } = {}) {
  const allowTerminal = isTerminalEnabled();
  const lock = acquireLock();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    lock.release();
  };

  // Turn on the persistent station log for this process (see stationLog.mjs). Only the standalone
  // `weft start` station does this — the in-session /weft path logs to the Copilot session log
  // instead — so the shared transport/socket code that calls appendStationLog stays silent there.
  enableStationLog();
  appendStationLog("station.start", { pid: process.pid, device: loadDeviceName() ?? hostname() });

  if (newDevice) {
    if (isPersistentPairingEnabled()) {
      await rotatePersistedIdentity();
      console.log(`${c.green("✓")} Pairing reset for a new or refreshed phone. Scan the new QR below.`);
      appendStationLog("pairing.rotated_for_new_device", {});
    } else {
      console.log(c.dim("Ephemeral pairing is already enabled, so this start uses a fresh identity."));
    }
  }

  const status = createStatusLine();
  const listener = createStation({
    allowTerminal,
    onProgress,
    onDeviceConnected: (peer) => {
      status.setConnected(true);
      appendStationLog("device.connected", { phone: peer?.senderName ?? peer?.deviceId ?? "unknown" });
    },
    onDeviceDisconnected: () => {
      status.setConnected(false);
      appendStationLog("device.disconnected", {}, { level: "warn" });
    },
    onHeartbeat: () => {
      status.pulse();
      appendStationLog("heartbeat", {});
    },
    onPairingPayloadChanged: (payload) => {
      if (background) return;
      void renderPairingQr(payload).then((qr) => {
        status.log(`${c.yellow("Pairing QR refreshed after 10 minutes.")}\n${qr}`);
        appendStationLog("pairing.refreshed", { channel: payload.channelId?.slice(0, 8) });
      });
    },
    // Persistent mode + a known-returning phone: the listener is ALREADY sending heartbeats to
    // the last-known channel before this run's phone has said anything — show that as
    // "connected" right away instead of a "waiting/reconnecting" spinner, since we're genuinely
    // not waiting on the phone for anything at this point.
    onOptimisticBind: () => {
      status.setConnected(true);
      appendStationLog("device.optimistic_bind", {});
    },
    onControl: ({ subtype }) => appendStationLog("phone.control", { subtype: subtype ?? "unknown" }),
    onSessionOffers: (offers) => {
      appendStationLog("session.offers", { count: Array.isArray(offers) ? offers.length : 0 });
    },
    onSessionClaimed: (channelId) => {
      status.log(`${c.cyan("→")} Session adopted by phone ${c.dim(`(${String(channelId).slice(0, 8)})`)}`);
      appendStationLog("session.claimed", { channel: String(channelId).slice(0, 8) });
    },
    onOpenRequest: ({ projectName, sessionId, mode, name }) => {
      const target = sessionId ? `session ${String(sessionId).slice(0, 8)}` : projectName || "default project";
      status.log(`${c.cyan("→")} Session request: ${c.bold(name || "(unnamed)")} on ${target} ${c.dim(`[${mode}]`)}`);
      appendStationLog("open.request", { name: name || "(unnamed)", project: projectName || null, session: sessionId ? String(sessionId).slice(0, 8) : null, mode });
    },
    onOpenStatus: ({ requestId, outcome, reason, result }) => {
      if (!outcome) return;
      const ok = outcome === "done";
      status.log(
        ok
          ? `${c.green("✓")} Session ready ${c.dim(`(${result?.action ?? "open"})`)}`
          : `${c.red("✗")} Session request ${outcome}${reason ? ` (${reason})` : ""}${result?.message ? `: ${result.message}` : ""}`,
      );
      appendStationLog("open.result", { request: String(requestId).slice(0, 12), outcome, reason }, { level: ok ? "info" : "warn" });
    },
  });

  printHeader(`WEFT DEVICE STATION — ${loadDeviceName() ?? hostname()}`);
  console.log(c.dim("Keep this window open to let your phone connect and drive Copilot sessions."));
  console.log(c.dim(`Diagnostic log: ${stationLogPath()}`));

  if (background && listProjects().length === 0) throw new Error("Register a project before starting background Station.");
  if (!background) await ensureAtLeastOneProject();

  // Auto-provision the shared devtunnel relay when that's the configured transport, so `weft
  // start` is genuinely one command: previously it would fail here with "no devtunnel relay is
  // running" and make the user go run `weft devtunnel start` in a second terminal first. If a
  // healthy relay is already up (its own terminal, or another station), we attach to it and
  // leave it alone; if we brought it up, this station owns it and tears it down on shutdown.
  const ownedRelay = background ? { owned: false, failed: false } : await ensureRelayForTransport();
  if (ownedRelay.failed) {
    await listener.stop().catch(() => {});
    release();
    process.exitCode = 1;
    return;
  }

  try {
    await listener.start();
  } catch (err) {
    // Most common cause: transport is set to "devtunnel" but no shared relay is running yet, so
    // resolveDevTunnelTransport threw with step-by-step recovery (run `weft devtunnel start`, or
    // switch to supabase). Surface that guidance instead of a bare stack, and shut the station
    // down cleanly rather than leaving a half-started listener holding the lock.
    status.stop();
    printFailure(err);
    await listener.stop().catch(() => {});
    release();
    if (background) throw err;
    process.exitCode = 1;
    return;
  }
  appendStationLog("station.ready", {
    channelId: listener.channelId,
    device: listener.deviceName,
    pairing: isPersistentPairingEnabled() ? "persistent" : "ephemeral",
    heartbeatMs: listener.heartbeatMs,
  });

  console.log(`\n${c.bold("1.")} Scan the QR code below with the Weft app to pair your phone:`);
  console.log(await renderPairingQr(listener.pairingPayload));
  console.log(`\n${c.bold("2.")} These identify this station for the pairing/session comms:`);
  console.log(`   ${c.cyan("Device ID")}   ${c.bold(listener.deviceId)}`);
  console.log(`   ${c.cyan("Channel ID")}  ${c.bold(listener.channelId)}`);
  const transport = transportIdentity(listener.transportDescriptor);
  console.log(
    `   ${c.cyan("Transport")}   ${c.bold(transport.kind)}  ${c.dim(transport.id)}` +
      c.dim(" — the phone shows this same id under its device comms identifiers."),
  );
  const persistent = isPersistentPairingEnabled();
  const everConnected = listener.everConnectedBeforeThisRun === true;
  const optimisticallyBound = listener.optimisticallyBound === true;
  console.log(
    `   ${c.cyan("Pairing")}     ${persistent ? c.green("persistent") : c.yellow("ephemeral")}` +
      c.dim(
        persistent
          ? everConnected
            ? " — same pairing identity as before; this phone should reconnect automatically, no rescan needed."
            : " — this pairing identity will be reused every start once a phone first scans it below."
          : " — a fresh channel/key every start; re-scan the QR each time (run `weft set-pairing persistent` to change).",
      ),
  );
  console.log(`   ${c.dim(`Heartbeat every ${Math.round(listener.heartbeatMs / 1000)}s keeps the pairing alive.`)}`);
  console.log(`\n${c.bold("3.")} Projects available to spawn sessions in:`);
  printProjects(listProjects());
  console.log(c.dim("   Hint: add projects with `weft add-project <name> <path> --default`."));
  // optimisticallyBound: the listener is ALREADY sending heartbeats to this phone's remembered
  // channel — we aren't actually waiting on anything from it, so say so plainly instead of
  // "reconnecting"/"waiting" wording that implies we're blocked. The live status line below
  // (driven by onOptimisticBind → status.setConnected(true)) already reflects this as
  // "device connected · last heartbeat Ns ago".
  const idleLabel = optimisticallyBound
    ? "heartbeat active on the last-known channel…"
    : persistent && everConnected
      ? "reconnecting a previously-paired phone…"
      : "waiting for phone to connect…";
  console.log(
    `\n${c.bold("4.")} ${
      optimisticallyBound
        ? "Already sending heartbeats on the last-known channel — your phone attaches silently, no waiting"
        : persistent && everConnected
          ? "Reconnecting — this phone paired here before, so it should attach automatically"
          : "Waiting for your phone to connect"
    }…`,
  );
  if (persistent && everConnected) {
    console.log(
      c.dim(
        "   Using a different phone, or did the phone lose/refresh its saved identity? " +
          "Stop with Ctrl+C, then run `weft start --new-device` and scan the new QR.",
      ),
    );
  } else {
    console.log(
      c.dim(
        "   If scanning says the laptop could not be reached, confirm `weft show-transport`, " +
          "then retry with `weft start --new-device`.",
      ),
    );
  }
  status.setIdleLabel(idleLabel);
  status.start();

  // Keep an eye on the relay we own for the rest of the station's life (no-op for supabase, and
  // for a relay some other terminal owns — that terminal is responsible for it).
  const relayWatchdog = startRelayHealthWatchdog(ownedRelay, {
    log: (line) => status.log(line),
    listener,
    onWaiting: () => status.setConnected(false),
  });
  let checkingEndpoint = false;
  const endpointWatchdog = listener.transportDescriptor?.kind === "devtunnel" ? setInterval(() => {
    if (checkingEndpoint) return;
    checkingEndpoint = true;
    void (async () => {
      const entry = await healthyRegistryEntry();
      if (!entry || entry.baseUrl === listener.transportDescriptor?.url) return;
      const result = await listener.rebindTransport({ kind: "devtunnel", url: entry.baseUrl });
      if (!result.changed) return;
      onEndpointChanged?.();
      if (!background) status.log("Weft endpoint changed. Run `weft start` to retrieve an updated pairing QR.");
      appendStationLog("endpoint.refresh_needed", {}, { level: "warn" });
    })().catch((error) => appendStationLog("endpoint.rebind_failed", { error: error.name }, { level: "error" }))
      .finally(() => { checkingEndpoint = false; });
  }, 15_000) : null;
  endpointWatchdog?.unref?.();

  const shutdown = async (signal) => {
    appendStationLog("station.stop", { signal: signal ?? "exit" });
    status.stop();
    relayWatchdog.stop();
    clearInterval(endpointWatchdog);
    await listener.stop();
    await releaseOwnedRelay(ownedRelay);
    release();
    if (signal) process.exit(0);
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("exit", release);
  onReady?.(listener, shutdown);
  await new Promise(() => {});
}

/**
 * Brings up whatever "server" the configured transport needs BEFORE the station starts listening,
 * so `weft start` is genuinely one command. Only the devtunnel transport has one: previously the
 * station just failed with "no devtunnel relay is running" and sent the user off to run `weft
 * devtunnel start` in a second terminal first.
 *
 * Returns `{ owned, child, baseUrl, failed }`. `owned` is true only when THIS process spawned the
 * relay — in that case the station's shutdown tears it down (same contract as `weft devtunnel
 * start`'s owning terminal). A relay that was already healthy (its own terminal, or another
 * station) is reused untouched, so the 10-tunnels-per-account quota still sees one shared relay.
 */
async function ensureRelayForTransport() {
  let configured = null;
  try {
    configured = loadTransportConfig();
  } catch {
    // Unset/unreadable config is the listener's error to raise (with its own set-transport
    // guidance) — don't pre-empt it with a worse message from here.
  }
  if (configured?.kind !== "devtunnel") return { owned: false, child: null, baseUrl: null, failed: false };

  // verifyPublic: this is the exact spot the "reusing the shared relay" line gets printed, and
  // reusing a relay whose tunnel has stopped forwarding is what makes every subsequent pairing
  // fail with a bare 404. Checking the public side here turns that into an automatic reprovision.
  const healthy = await healthyRegistryEntry(undefined, { verifyPublic: true });
  if (healthy) {
    console.log(
      `${c.green("✓")} ${c.bold("devtunnel relay ready")}  ${c.dim(healthy.baseUrl)}\n` +
        c.dim(`   Reusing the shared relay (pid ${healthy.pid}) — it stays up when this station exits.`),
    );
    appendStationLog("devtunnel.reused", { baseUrl: healthy.baseUrl, pid: healthy.pid });
    return { owned: false, child: null, baseUrl: healthy.baseUrl, failed: false };
  }

  const wedged = readRegistry(DEVTUNNEL_REGISTRY_FILE);
  if (wedged?.alive !== false && isPidAlive(wedged?.pid)) {
    console.log(c.yellow("\nThe shared relay stopped forwarding from the internet — replacing it…"));
    appendStationLog("devtunnel.wedged", { baseUrl: wedged?.baseUrl ?? null, pid: wedged?.pid ?? null });
  } else {
    console.log(c.dim("\nNo devtunnel relay running yet — starting one for this station…"));
  }
  const provision = createProvisionStatusLine();
  provision.start();
  try {
    const { baseUrl, child } = await ensureDevTunnelRelay({
      onProgress: (stage) => provision.setStage(stage),
      onRetry: (attempt, maxAttempts) => provision.setRetry(attempt, maxAttempts),
    });
    provision.stop();
    // child === null means the relay came up under someone else's ownership between our probe
    // and now (a racing terminal) — reuse it, but don't claim its lifetime.
    if (!child) {
      console.log(`${c.green("✓")} ${c.bold("devtunnel relay ready")}  ${c.dim(baseUrl)}`);
      appendStationLog("devtunnel.reused", { baseUrl });
      return { owned: false, child: null, baseUrl, failed: false };
    }
    console.log(`${c.green("✓")} ${c.bold("devtunnel relay started")}  ${c.dim(baseUrl)}`);
    console.log(
      c.dim(
        isPersistentPairingEnabled()
          ? "   This station owns it — closing this window stops the relay but keeps the tunnel for reuse."
          : "   This station owns it — closing this window stops the relay and deletes the cloud tunnel.",
      ),
    );
    appendStationLog("devtunnel.provisioned", { baseUrl, owned: true });
    return { owned: true, child, baseUrl, failed: false };
  } catch (err) {
    provision.stop();
    printFailure(err);
    appendStationLog("devtunnel.provision_failed", { error: err?.message ?? String(err) }, { level: "error" });
    return { owned: false, child: null, baseUrl: null, failed: true };
  }
}

// Periodic liveness check for a relay this station owns. A wedged relay (process alive but no
// longer accepting connections) or one that died outright would otherwise leave the station
// silently unreachable from the phone — with the spinner still cheerfully saying "waiting for
// phone to connect". We re-provision once; if the tunnel comes back on the SAME URL (persistent
// pairing reuses the tunnel identity) the paired phone reconnects on its own. If it comes back on
// a NEW URL, the QR already on screen points at a dead endpoint, so we rebind the listener onto
// the new one (same channel/identity) and print a fresh QR inline — the station stays usable without
// being restarted; the phone just re-scans.
const RELAY_HEALTH_INTERVAL_MS = 30_000;
// A single failed probe is NOT evidence of a wedged relay. probeRelay gives up after 1.5s, so a
// busy machine (a test suite, a build, anything pegging the CPU) can blow that deadline while the
// relay is perfectly fine — and the old code went straight from one timeout to "restarting it…".
// In practice that produced a stream of unhealthy→recovered pairs ~120ms apart against a relay
// that never actually stopped working. Demand several consecutive failures, probed a couple of
// seconds apart so a genuine outage is still caught within one tick rather than several.
const RELAY_HEALTH_FAILURES_BEFORE_ACTION = 3;
const RELAY_HEALTH_RETRY_DELAY_MS = 2_000;

/** Timestamp for watchdog lines. These are the one place the station prints repeatedly during an
 * otherwise idle session, so without a clock a handful of blips over an hour is indistinguishable
 * from a hot restart loop. */
const stamp = () => c.dim(new Date().toLocaleTimeString());

async function relayLooksWedged() {
  for (let attempt = 0; attempt < RELAY_HEALTH_FAILURES_BEFORE_ACTION; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, RELAY_HEALTH_RETRY_DELAY_MS));
    if (await healthyRegistryEntry()) return false;
  }
  return true;
}

function startRelayHealthWatchdog(relay, { log, listener, onWaiting } = {}) {
  if (!relay?.owned) return { stop() {} };
  let checking = false;
  const timer = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      if (!(await relayLooksWedged())) return;
      log(`${stamp()} ${c.yellow("!")} devtunnel relay stopped responding — restarting it…`);
      appendStationLog("devtunnel.unhealthy", { previousUrl: relay.baseUrl }, { level: "warn" });
      const { baseUrl, child } = await ensureDevTunnelRelay();
      const sameUrl = baseUrl === relay.baseUrl;
      relay.baseUrl = baseUrl;
      relay.child = child ?? relay.child;
      relay.owned = relay.owned || Boolean(child);
      if (sameUrl) {
        // `child` is null when ensureDevTunnelRelay found the existing relay healthy and simply
        // attached to it — nothing was restarted, so don't claim otherwise. Saying "restarted"
        // for a relay that recovered on its own sent us hunting a restart loop that wasn't one.
        log(
          child
            ? `${stamp()} ${c.green("✓")} devtunnel relay restarted on the same URL — your phone reconnects on its own.`
            : `${stamp()} ${c.green("✓")} devtunnel relay is answering again — no restart needed.`,
        );
        appendStationLog("devtunnel.recovered", { baseUrl, sameUrl, restarted: Boolean(child) }, { level: "info" });
        return;
      }
      await repairOnNewUrl({ log, listener, onWaiting, baseUrl });
    } catch (err) {
      log(`${stamp()} ${c.red("✗")} devtunnel relay is down and could not be restarted: ${err?.message?.split("\n")[0] ?? err}`);
      appendStationLog("devtunnel.recovery_failed", { error: err?.message ?? String(err) }, { level: "error" });
    } finally {
      checking = false;
    }
  }, RELAY_HEALTH_INTERVAL_MS);
  timer.unref?.();
  return {
    stop() {
      clearInterval(timer);
    },
  };
}

// The relay came back at a different address, so every pairing artifact on screen (and in the
// phone's memory) points somewhere dead. Move the live listener onto the new endpoint keeping its
// channel + keys, then reprint the QR right here in the scrollback: re-scanning that is the whole
// recovery, versus killing and re-running `weft start`. A rebind failure is reported but left
// non-fatal — the station keeps running, and the next tick retries.
async function repairOnNewUrl({ log, listener, onWaiting, baseUrl }) {
  try {
    const { changed, pairingPayload } = (await listener?.rebindTransport?.()) ?? {};
    if (!changed) {
      log(`${c.yellow("!")} devtunnel relay restarted on a NEW URL (${baseUrl}) — restart \`weft start\` and re-scan the QR.`);
      appendStationLog("devtunnel.recovered", { baseUrl, sameUrl: false, rebound: false }, { level: "warn" });
      return;
    }
    onWaiting?.();
    log(
      `${c.yellow("!")} devtunnel relay restarted on a NEW URL ${c.dim(`(${baseUrl})`)} — the old QR is dead.\n` +
        `${c.bold("Scan this new QR with the Weft app to reconnect")} ${c.dim("(same device, same channel — no re-setup):")}\n` +
        (await renderPairingQr(pairingPayload)),
    );
    appendStationLog("devtunnel.recovered", { baseUrl, sameUrl: false, rebound: true }, { level: "warn" });
  } catch (err) {
    log(
      `${c.red("✗")} devtunnel relay restarted on a NEW URL (${baseUrl}) but re-pairing failed: ` +
        `${err?.message?.split("\n")[0] ?? err} — restart \`weft start\` and re-scan the QR.`,
    );
    appendStationLog("devtunnel.rebind_failed", { baseUrl, error: err?.message ?? String(err) }, { level: "error" });
  }
}

/** Terminal-renderable QR for a pairing payload — shared by the station banner and the mid-run
 * re-pair path so a recovery QR is visually identical to the original one. */
async function renderPairingQr(payload) {
  const qr = await QRCode.toString(pairingQrText(payload), { type: "terminal", small: true });
  return qr.replace(/\n+$/, "");
}

// Mirror of `weft devtunnel start`'s Ctrl+C teardown, for the relay a station brought up itself:
// kill the process tree, and delete or preserve the cloud tunnel according to the pairing mode.
// A relay we merely attached to is left running — its owning terminal decides when it goes.
async function releaseOwnedRelay(relay) {
  if (!relay?.owned) return;
  try {
    const { preserved } = await forceStopDevTunnel();
    console.log(
      `${c.green("✓")} ${c.bold("devtunnel relay stopped")} ${c.dim(
        preserved ? "· cloud tunnel preserved for reuse." : "· cloud tunnel released.",
      )}`,
    );
  } catch (err) {
    console.error(c.red(`devtunnel teardown failed: ${err?.message ?? err}`));
  }
}

function acquireLock() {
  const dir = weftHome();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // best-effort on Windows.
  }
  const file = join(dir, "listener.lock");
  let existing = null;
  try {
    existing = Number.parseInt(readFileSync(file, "utf8"), 10);
  } catch {
    // no lock
  }
  if (existing && isProcessAlive(existing)) {
    throw new Error(`A Weft Device Station is already running (pid ${existing}).`);
  }
  writeFileSync(file, String(process.pid), { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // best-effort on Windows.
  }
  return {
    release() {
      try {
        if (Number.parseInt(readFileSync(file, "utf8"), 10) === process.pid) unlinkSync(file);
      } catch {
        // best-effort
      }
    },
  };
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

// Renders a single, in-place status line under the QR/banner output so the terminal shows the
// Device Station's live connection + heartbeat state without growing the scrollback. Falls back to
// one plain, non-blinking log line when stdout isn't a TTY (e.g. piped to a file or `nohup`), since
// carriage-return redraws only make sense on an interactive terminal.
function createStatusLine({ idleLabel = "listening for phone…" } = {}) {
  const tty = Boolean(process.stdout.isTTY);
  const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let connected = false;
  let spinnerFrame = 0;
  let spinnerTimer = null;
  let tickTimer = null;
  let pulseTimer = null;
  let bright = false;
  let lastBeatAt = null;
  let label = idleLabel;

  function render() {
    if (!tty) return;
    let line;
    if (!connected) {
      // Spinner proves the station process itself is alive/listening even before any phone has
      // ever paired (the DEVICE_HEARTBEAT protocol only starts once a phone is bound).
      const spin = c.yellow(SPINNER_FRAMES[spinnerFrame % SPINNER_FRAMES.length]);
      line = `${spin} ${c.dim(label)}`;
    } else {
      const dot = bright ? c.brightGreen("●") : c.green("●");
      const agoMs = lastBeatAt ? Date.now() - lastBeatAt : null;
      const ago = agoMs === null ? "warming up…" : `last heartbeat ${Math.max(0, Math.round(agoMs / 1000))}s ago`;
      line = `${dot} ${c.bold("device connected")} ${c.dim(`· ${ago}`)}`;
    }
    process.stdout.write(`\r\x1b[2K${line}`);
  }

  function startSpinner() {
    stopSpinner();
    spinnerTimer = setInterval(() => {
      spinnerFrame += 1;
      render();
    }, 120);
    spinnerTimer.unref?.();
  }

  function stopSpinner() {
    clearInterval(spinnerTimer);
    spinnerTimer = null;
  }

  function startTicking() {
    stopTicking();
    tickTimer = setInterval(render, 1000);
    tickTimer.unref?.();
  }

  function stopTicking() {
    clearInterval(tickTimer);
    tickTimer = null;
  }

  return {
    start() {
      if (!tty) {
        // onOptimisticBind may already have fired `setConnected(true)` during listener.start()
        // (before this call) and logged "Device connected." — don't also print the stale idle
        // line on top of that.
        if (!connected) console.log(`${label.charAt(0).toUpperCase()}${label.slice(1).replace(/…$/, "")}…`);
        return;
      }
      // onOptimisticBind (persistent mode, known-returning phone) may have already called
      // setConnected(true) during listener.start(), before this runs — pick up ticking rather
      // than clobbering it with the idle spinner.
      if (connected) {
        startTicking();
      } else {
        startSpinner();
      }
      render();
    },
    setIdleLabel(next) {
      label = next;
      if (!connected) render();
    },
    setConnected(value) {
      connected = value;
      if (value) {
        lastBeatAt = Date.now();
        stopSpinner();
        startTicking();
      } else {
        lastBeatAt = null;
        stopTicking();
        startSpinner();
      }
      if (!tty) {
        console.log(value ? "Device connected." : "Device disconnected; waiting for phone…");
        return;
      }
      render();
    },
    // Print a one-off line (session request/result) above the live status line, then redraw it,
    // so events scroll normally while the connection/heartbeat indicator stays pinned at the bottom.
    log(line) {
      if (!tty) {
        console.log(line);
        return;
      }
      process.stdout.write(`\r\x1b[2K${line}\n`);
      render();
    },
    // Flash the dot brighter on every outgoing DEVICE_HEARTBEAT and reset the "Ns ago" ticker, so a
    // real beat is visible even though the interval (15s) is too long to rely on a single flash.
    pulse() {
      lastBeatAt = Date.now();
      if (!tty) return;
      bright = true;
      render();
      clearTimeout(pulseTimer);
      pulseTimer = setTimeout(() => {
        bright = false;
        render();
      }, 350);
      pulseTimer.unref?.();
    },
    stop() {
      stopSpinner();
      stopTicking();
      clearTimeout(pulseTimer);
      if (tty) process.stdout.write("\r\x1b[2K");
    },
  };
}

async function ensureAtLeastOneProject() {
  if (listProjects().length > 0) return;
  if (!process.stdin.isTTY) {
    console.log(c.dim("   No projects registered — run `weft add-project <name> <path> --default` to add one.\n"));
    return;
  }
  console.log(c.yellow("No projects are registered yet — your phone won't be able to start sessions until one is added.\n"));
  const rl = readline.createInterface({ input, output });
  try {
    for (;;) {
      const answer = (await rl.question(`   Folder to register as a project [${process.cwd()}]: `)).trim();
      const path = answer || process.cwd();
      const name = basename(resolve(path));
      try {
        const project = addProject(name, path, { makeDefault: true });
        console.log(c.green(`   Added project ${project.name}: ${project.path} (default)\n`));
        return;
      } catch (err) {
        console.log(c.red(`   ${err?.message ?? err}`));
      }
    }
  } finally {
    rl.close();
  }
}

function printProjects(projects) {
  if (!projects.length) {
    console.log(c.dim("   No projects registered."));
    return;
  }
  for (const p of projects) {
    const tag = p.default ? c.cyan(" (default)") : "";
    console.log(`   ${c.bold(p.name)}${tag}  ${c.dim(resolve(p.path))}`);
  }
}

function describeTransport(descriptor) {
  if (descriptor.kind === "supabase") return `supabase (${descriptor.url})`;
  if (descriptor.kind === "devtunnel") return "devtunnel (shared local relay via Microsoft Dev Tunnels — no cloud account)";
  // "local" is a harness/test-only kind, never offered by this CLI's own set-transport command
  // — still describe it plainly if somehow configured directly (e.g. by a test).
  if (descriptor.kind === "local") return "local (same-machine, no relay)";
  return descriptor.kind;
}

// Only "supabase" and "devtunnel" are offered here — Weft's two supported, documented transports.
// "local" remains fully implemented (transportConfig.mjs, transportFactory.mjs) for the harness/
// tests only (saveTransportConfig called directly, not through this CLI), just not surfaced by
// this command's usage text or accepted kinds. The transport CHOICE is persisted to the single
// ~/.weft/weft.config.json file; Supabase creds live separately in ~/.weft/supabase.json so
// flipping between kinds never destroys stored connection details.
async function setTransport(args) {
  const [kind] = args;
  if (kind === "supabase") {
    // Weft ships with hosted Supabase credentials seeded by the installer, so picking supabase
    // is a zero-config pointer flip — no url/anon-key to supply. If the creds file is somehow
    // missing, refuse rather than write a dangling pointer that would just throw at pairing time.
    if (!loadSupabaseCredentials()) {
      throw new Error(
        `Weft: hosted supabase credentials not found at ${supabaseCredentialsPath()}. ` +
          "Re-run the installer to seed them.",
      );
    }
    await management.execute("settings.save", { transport: { kind: "supabase" } }, { trustedCli: true });
  } else if (kind === "devtunnel") {
    await management.execute("settings.save", { transport: { kind: "devtunnel" } }, { trustedCli: true });
    console.log(
      c.dim(
        "Note: requires the `devtunnel` CLI installed and logged in (`devtunnel user login -g`). " +
          "The shared relay/tunnel is provisioned lazily on first pair, not right now.",
      ),
    );
  } else if (kind === "clear") {
    await management.execute("settings.save", { transport: { kind: "clear" } }, { trustedCli: true });
    console.log("Cleared the configured transport. Run `weft set-transport` again to choose one before pairing.");
    console.log(c.dim(`(Stored supabase credentials at ${supabaseCredentialsPath()} were left in place — delete that file manually to forget them.)`));
    return;
  } else {
    throw new Error("Usage: weft set-transport <supabase|devtunnel|clear>");
  }
  console.log(`Transport set to ${kind}. This is stamped into every pairing QR, so re-pair your phone to pick it up.`);
}

function showTransport() {
  let descriptor;
  try {
    descriptor = resolveTransportDescriptor();
  } catch (err) {
    console.log(err?.message ?? String(err));
    return;
  }
  console.log(`Current transport: ${describeTransport(descriptor)}`);
  console.log(c.dim(`Source: ${join(weftHome(), "weft.config.json")}`));
  if (descriptor.kind === "supabase") {
    console.log(c.dim(`Credentials: ${supabaseCredentialsPath()}`));
  }
}

// The display name shown to phones (DEVICES list entry, senderName on every message this
// listener/CLI sends). Defaults to os.hostname() until the user picks their own via `weft
// set-name` (offered interactively at install time, defaulting to the machine hostname).
async function setName([...nameParts]) {
  const name = nameParts.join(" ").trim();
  if (!name) throw new Error("Usage: weft set-name <name>");
  const saved = (await management.execute("settings.save", { deviceName: name }, { trustedCli: true })).settings.deviceName;
  console.log(`Device name set to "${saved}". Restart \`weft start\` / /weft for phones to see the new name.`);
}

function showName() {
  const configured = loadDeviceName();
  if (configured) {
    console.log(`Current device name: ${configured} ${c.dim("(from weft set-name)")}`);
  } else {
    console.log(`Current device name: ${hostname()} ${c.dim("(OS hostname — no custom name set, run `weft set-name <name>` to change)")}`);
  }
}

async function setPermission([rawMode]) {
  const mode = rawMode === "normal" ? "default" : rawMode;
  if (mode !== "default" && mode !== "allow-all") {
    throw new Error("Usage: weft set-permission <default|allow-all>");
  }
  await management.execute("settings.save", { permissionMode: mode }, { trustedCli: true });
  console.log(
    `Default session permissions set to ${mode === "allow-all" ? "Allow all" : "Default"}. ` +
    "Reopen Start/Resume on the phone to use it.",
  );
}

function showPermission() {
  const mode = loadDefaultPermissionMode();
  console.log(`Default session permissions: ${mode === "allow-all" ? "Allow all" : "Default"}`);
  console.log(c.dim(`Source: ${join(weftHome(), "weft.config.json")}`));
}

// Print the running Weft version and persist it to ~/.weft/version.json. The persisted record is
// the laptop's own note of "which build am I on" — handy for support/diagnostics and mirrors the
// version the phone sees over the pairing handshake. Best-effort: a failed write never fails the
// command (printing the version is the contract; saving is a convenience).
function printVersion() {
  const version = resolveVersion();
  const file = join(weftHome(), "version.json");
  try {
    mkdirSync(weftHome(), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ version, savedAt: new Date().toISOString() }, null, 2)}\n`);
    console.log(`weft ${version} ${c.dim(`(saved to ${file})`)}`);
  } catch {
    console.log(`weft ${version}`);
  }
}

// Download one file from the cloud release into `dest`, atomically (tmp + rename) so a partial
// or interrupted download can never leave a half-written bundle that Node would then try to run.
async function downloadTo(url, dest, { expectedSha256 } = {}) {
  const buf = await downloadBytes(url);
  if (expectedSha256) {
    const actual = createHash("sha256").update(buf).digest("hex");
    if (actual !== expectedSha256.toLowerCase()) {
      throw new Error(`Integrity check failed for ${url}: expected ${expectedSha256}, received ${actual}`);
    }
  }
  const tmp = `${dest}.${process.pid}.download.tmp`;
  try {
    writeFileSync(tmp, buf);
    renameSync(tmp, dest);
  } finally {
    rmSync(tmp, { force: true });
  }
}

async function downloadBytes(url, maxBytes = 32 * 1024 * 1024) {
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000), cache: "no-store" });
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}) for ${url}`);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of res.body) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error(`Download exceeds the ${maxBytes}-byte limit for ${url}`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

let releaseManifestPromise;
async function loadReleaseManifest() {
  if (releaseManifestPromise) return releaseManifestPromise;
  const url = `${INSTALL_BASE}/release-manifest.json`;
  releaseManifestPromise = (async () => {
    const manifest = JSON.parse((await downloadBytes(url, 2 * 1024 * 1024)).toString("utf8"));
    if (manifest?.schemaVersion !== 1 || typeof manifest?.version !== "string" || !manifest?.files) {
      throw new Error(`Invalid Weft release manifest from ${url}`);
    }
    return manifest;
  })();
  return releaseManifestPromise;
}

function expectedHash(manifest, name) {
  const sha256 = manifest?.files?.[name]?.sha256;
  if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(sha256)) {
    throw new Error(`Release manifest has no valid SHA-256 entry for ${name}`);
  }
  return sha256;
}

function releaseInstallFiles(manifest) {
  if (!manifest.install) {
    return validateInstallDescriptor({
      schemaVersion: 1,
      bundles: Object.keys(manifest.files ?? {}).filter((name) => name.endsWith(".mjs")),
      skill: RELEASE_SKILL_NAME,
    });
  }
  return validateInstallDescriptor(manifest.install);
}

function fileMatchesManifest(path, manifest, name) {
  if (!existsSync(path)) return false;
  return createHash("sha256").update(readFileSync(path)).digest("hex") === expectedHash(manifest, name).toLowerCase();
}

function installationRepairReasons(manifest) {
  const { bundles, skill } = releaseInstallFiles(manifest);
  const reasons = [];
  for (const name of bundles) {
    if (!fileMatchesManifest(join(extensionInstallDir(), name), manifest, name)) reasons.push(name);
  }
  if (!fileMatchesManifest(join(skillInstallDir(), "SKILL.md"), manifest, skill)) reasons.push("SKILL.md");
  const target = `${process.platform}-${process.arch}`;
  if (NATIVE_TARGETS.includes(target)) {
    for (const name of requiredNativeFiles(target)) {
      if (!existsSync(join(extensionInstallDir(), "node_modules", "node-pty", "prebuilds", target, name))) {
        reasons.push(`node-pty/${name}`);
      }
    }
  }
  return reasons;
}

// On Windows, (re)create the `weft.cmd` PATH shim if it's missing so `weft` resolves to the just
// -refreshed weft.mjs. No-op on POSIX (that shim lives in ~/.local/bin and is owned by the
// bootstrap installer). Best-effort — never fails the caller.
function ensureWindowsShim(dir) {
  if (process.platform !== "win32") return;
  const shim = join(dir, "weft.cmd");
  if (existsSync(shim)) return;
  try {
    writeFileSync(shim, "@echo off\r\nnode \"%~dp0weft.mjs\" %*\r\n");
    console.log(`${c.green("✓")} weft.cmd`);
  } catch {
    // ignore — an existing PATH shim elsewhere still works
  }
}

// Single source of truth for placing Weft's code bundles into the extension install dir — either
// by DOWNLOADING them from the cloud release (default) or COPYING them from a local build dir
// (`fromDir`, used by the dev setup scripts against extension/dist). Overwrites in place; safe even
// for the live weft.mjs (Node doesn't lock its own running file). Shared by `install` and `update`
// so the dest dir + file list live in exactly one place instead of being duplicated across the
// PowerShell and bash installers.
async function placeRelease({ fromDir, skillFile } = {}) {
  const dir = extensionInstallDir();
  mkdirSync(dir, { recursive: true });
  const manifest = fromDir ? null : await loadReleaseManifest();
  const install = manifest ? releaseInstallFiles(manifest) :
    { bundles: [...RELEASE_BUNDLE_NAMES], skill: RELEASE_SKILL_NAME };
  const transactionId = `${process.pid}.${Date.now()}`;
  const staged = install.bundles.map((name) => ({
    name,
    dest: join(dir, name),
    stage: join(dir, `.${name}.${transactionId}.stage`),
    backup: join(dir, `.${name}.${transactionId}.backup`),
  }));
  const skillDir = skillInstallDir();
  mkdirSync(skillDir, { recursive: true });
  const skill = {
    name: "SKILL.md",
    dest: join(skillDir, "SKILL.md"),
    stage: join(skillDir, `.SKILL.md.${transactionId}.stage`),
    backup: join(skillDir, `.SKILL.md.${transactionId}.backup`),
  };
  const native = NATIVE_TARGETS.includes(`${process.platform}-${process.arch}`) ? {
    name: "node-pty",
    dest: join(dir, "node_modules", "node-pty"),
    stage: join(dir, "node_modules", `.node-pty.${transactionId}.stage`),
    backup: join(dir, "node_modules", `.node-pty.${transactionId}.backup`),
    recursive: true,
  } : null;
  const files = native ? [...staged, native, skill] : [...staged, skill];
  const lockPath = join(dir, ".install.lock");
  let lock;
  try { lock = openSync(lockPath, "wx"); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(`Another Weft install/update holds ${lockPath}. Wait for it to finish; remove this lock only if that installer is no longer running.`);
  }
  try {
    // Verify the complete release before touching any currently installed bundle.
    for (const file of staged) {
      if (fromDir) {
        const src = join(fromDir, file.name);
        if (!existsSync(src)) throw new Error(`Missing bundle: ${src} (did you run \`npm run build\`?)`);
        copyFileSync(src, file.stage);
      } else {
        await downloadTo(`${INSTALL_BASE}/${file.name}`, file.stage, {
          expectedSha256: expectedHash(manifest, file.name),
        });
      }
    }
    if (skillFile) {
      if (!existsSync(skillFile)) throw new Error(`Missing skill file: ${skillFile}`);
      copyFileSync(skillFile, skill.stage);
    } else if (fromDir) {
      throw new Error("A local install requires --skill <path>.");
    } else {
      await downloadTo(`${INSTALL_BASE}/${install.skill}`, skill.stage, {
        expectedSha256: expectedHash(manifest, install.skill),
      });
    }
    if (native) {
      mkdirSync(join(dir, "node_modules"), { recursive: true });
      await stageNativeRuntime({ fromDir, manifest, base: INSTALL_BASE, stageDir: native.stage });
    }
    commitStagedFiles(files);
    for (const file of files) {
      console.log(`${c.green("✓")} ${file.name}`);
    }
  } finally {
    try {
      for (const file of files) rmSync(file.stage, { force: true, recursive: Boolean(file.recursive) });
    } finally {
      closeSync(lock);
      rmSync(lockPath, { force: true });
    }
  }
  return dir;
}

// `weft install`: the single, cross-platform implementation of Weft's CODE placement (bundles +
// skill + Windows shim), shared by the dev `setup.*` scripts (via `--from <dist dir>`) and the
// cloud `install.*` bootstrappers (default = download from the cloud release). It deliberately
// does NOT touch ~/.weft config or register PATH — the thin shell installers own those OS-specific
// / interactive steps (PATH env, POSIX ~/.local/bin shim, transport + device-name prompts). This
// is what lets four scripts stop hand-duplicating the dest dir, file names, and download/copy
// logic. Idempotent.
async function install(cmdArgs) {
  const fromIdx = cmdArgs.indexOf("--from");
  const fromDir = fromIdx !== -1 ? cmdArgs[fromIdx + 1] : undefined;
  const skillIdx = cmdArgs.indexOf("--skill");
  const skillFile = skillIdx !== -1 ? cmdArgs[skillIdx + 1] : undefined;
  printHeader("WEFT INSTALL");
  console.log(c.dim(fromDir ? `Source: ${resolve(fromDir)} ${c.dim("(local build)")}` : `Source: ${INSTALL_BASE}`));
  console.log(c.dim(`Target: ${extensionInstallDir()}\n`));
  await placeRelease({ fromDir, skillFile });
  ensureWindowsShim(extensionInstallDir());
  if (!process.env.WEFT_INSTALL_DIR || process.env.WEFT_SHORTCUT_DIR) {
    await installControlCenterShortcut({ installDir: extensionInstallDir(), directory: process.env.WEFT_SHORTCUT_DIR });
  }
  console.log(`\n${c.green("Installed code.")} ${c.dim("(PATH + transport config are handled by the installer script.)")}`);
}

function compareVersions(left, right) {
  const parse = (value) => value.split("-", 1)[0].split(".").map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return left === right ? 0 : left.includes("-") ? -1 : 1;
}

// `weft update`: refresh ONLY the code bundles and the how-to-use skill from the cloud, overwriting
// them in place. It never touches ~/.weft, so your transport/device-name/identity/pairings all
// survive. Thin wrapper over the shared placement core with the cloud source.
async function update(cmdArgs = []) {
  printHeader("WEFT UPDATE");
  console.log(c.dim(`Source: ${INSTALL_BASE}`));
  console.log(c.dim(`Target: ${extensionInstallDir()}\n`));
  const manifest = await loadReleaseManifest();
  const current = resolveVersion();
  if (cmdArgs.includes("--check")) {
    const order = compareVersions(current, manifest.version);
    if (order === 0) {
      const repairs = installationRepairReasons(manifest);
      if (repairs.length) {
        console.log(`${c.yellow("Repair required:")} Weft ${current} is current, but ${repairs.join(", ")} is missing or corrupt.`);
        console.log("Run `weft update`, then restart Device Station and restart or reload Copilot (CLI or app).");
      } else {
        console.log(`${c.green("Up to date.")} Weft ${current} is the current hosted release.`);
      }
    } else if (order < 0) {
      console.log(`${c.yellow("Update available:")} ${current} → ${manifest.version}`);
      console.log("Run `weft update`, then restart Device Station and restart or reload Copilot (CLI or app).");
    } else {
      console.log(`${c.yellow("Development build:")} local Weft ${current} is newer than hosted ${manifest.version}.`);
    }
    return;
  }
  // An older updater may have installed this version's JavaScript without its native
  // assets. A non-check update must repair the full release even at the same version.
  await placeRelease();
  ensureWindowsShim(extensionInstallDir());
  console.log(`\n${c.green(`Updated to Weft ${manifest.version}.`)} ${c.dim("Your ~/.weft config was left untouched.")}`);
  let handedOff = false;
  if (["win32", "darwin"].includes(process.platform)) {
    let worker = null;
    try { worker = await backgroundCommand("station"); }
    catch { /* An unreadable control record is reported by weft status; never block the update. */ }
    if (worker && worker.version !== manifest.version) {
      // The new code is on disk; the newly installed CLI restarts Station, cleans up and reloads
      // open sessions (its `weft start` with reason=update).
      console.log(`\nStation is running ${worker.version ?? "an older version"}; restarting it on ${manifest.version}. Pairing is kept.`);
      const restarted = spawnSync(process.execPath, [join(extensionInstallDir(), "weft.mjs"), "start"], {
        stdio: "inherit", env: { ...process.env, WEFT_START_REASON: "update" },
      });
      handedOff = restarted.status === 0;
      if (!handedOff) console.log(c.yellow("Station was not restarted. Run `weft start` to restart it on the new version."));
    }
  }
  if (handedOff) return;
  reportNodePtyCleanup(cleanupNodePtyBackups(extensionInstallDir()));
  await reloadSessionsAfterUpdate(manifest.version);
}

// `weft clean-install`: nuke BOTH the code dir (~/.copilot/extensions/weft) and ALL user data
// (~/.weft — config, identity, pairings, logs), then re-run the bootstrap installer from scratch
// for a from-basics setup. Destructive and irreversible for your config, so it confirms first
// unless --yes/-y is passed. Deleting the running weft.mjs is fine — Node has it in memory and the
// installer recreates it.
async function cleanInstall(cmdArgs) {
  const assumeYes = cmdArgs.includes("--yes") || cmdArgs.includes("-y");
  const dir = extensionInstallDir();
  const home = weftHome();
  printHeader("WEFT CLEAN INSTALL");
  console.log("This will permanently DELETE:");
  console.log(`  ${c.red("•")} ${home}  ${c.dim("(config, identity, pairings, logs)")}`);
  console.log(`  ${c.red("•")} ${dir}  ${c.dim("(extension + weft CLI code)")}`);
  console.log(`then run a fresh install from ${INSTALL_BASE}.\n`);
  if (!assumeYes) {
    const rl = readline.createInterface({ input, output });
    const answer = (await rl.question(`Type ${c.bold("yes")} to proceed (anything else aborts): `)).trim().toLowerCase();
    rl.close();
    if (answer !== "yes" && answer !== "y") {
      console.log("Aborted — nothing was deleted.");
      return;
    }
  }
  rmSync(home, { recursive: true, force: true });
  console.log(`${c.green("✓")} removed ${home}`);
  rmSync(dir, { recursive: true, force: true });
  console.log(`${c.green("✓")} removed ${dir}`);
  console.log(`\n${c.cyan("Running the fresh installer…")}\n`);
  runBootstrapInstaller();
}

// Fetch-and-run the platform bootstrap installer, inheriting stdio so its interactive prompts
// (transport / device name) work. This is exactly the documented one-liner users run for a first
// install (`irm .../install.ps1 | iex` on Windows, `curl -fsSL .../install.sh | bash` on POSIX).
// NB: install.sh is a bash script (it uses bash arrays), so it MUST be piped to `bash`, not `sh`
// — on Debian/Ubuntu `/bin/sh` is dash and would choke on the array syntax.
//
// cwd MUST be an explicitly-existing directory: `weft clean-install` calls this right after
// deleting the extension dir, which is often the caller's own working directory (the weft.cmd shim
// lives there). Spawning a child inherits the parent's cwd, and on Windows spawning with a cwd that
// no longer exists fails hard with EPERM / "The system cannot find the path specified" — so we pin
// cwd to the home directory, which is never the dir we just removed.
function runBootstrapInstaller() {
  const isWin = process.platform === "win32";
  const bin = isWin ? "powershell.exe" : "bash";
  const cmdArgs = isWin
    ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `irm ${INSTALL_BASE}/install.ps1 | iex`]
    : ["-c", `curl -fsSL ${INSTALL_BASE}/install.sh | bash`];
  const res = spawnSync(bin, cmdArgs, { stdio: "inherit", cwd: homedir() });
  if (res.error) {
    const oneLiner = isWin
      ? `irm ${INSTALL_BASE}/install.ps1 | iex`
      : `curl -fsSL ${INSTALL_BASE}/install.sh | bash`;
    console.error(
      `\n${c.red("✗")} Could not launch the installer automatically (${res.error.code || res.error.message}).\n` +
        `  Run this one-liner to finish the fresh install:\n\n    ${c.bold(oneLiner)}\n`,
    );
    throw res.error;
  }
  if (res.status !== 0) throw new Error(`Installer exited with code ${res.status}`);
}

/** Check the Copilot setup Weft runs inside: a phone launch fails when Copilot loads no extensions. */
function doctor() {
  const findings = checkCopilotSetup({ extensionDir: extensionInstallDir() });
  const version = spawnSync("copilot", ["--version"], { encoding: "utf8", timeout: 20_000, windowsHide: true });
  const versionLine = String(version.stdout ?? "").split(/\r?\n/).find((line) => line.trim());
  findings.unshift(versionLine
    ? { level: "ok", check: "Copilot CLI", detail: versionLine.trim() }
    : { level: "error", check: "Copilot CLI", detail: "`copilot --version` did not run; is Copilot CLI on PATH?" });
  const label = { ok: "OK   ", warn: "WARN ", error: "ERROR" };
  for (const finding of findings) console.log(`${label[finding.level]} ${finding.check}: ${finding.detail}`);
  if (findings.some((finding) => finding.level === "error")) process.exitCode = 1;
}

function usage() {
  console.log(`Usage:
  weft                              Open Control Center in its own window (same as weft ui)
  weft start [--new-device] [--foreground]
  weft status
  weft stop
  weft ui [--browser|status|stop|shortcut]
  weft terminal attach
  weft add-project <name> <path> [--default]
  weft remove-project <name>
  weft list-projects
  weft set-default <name>
  weft set-transport <supabase|devtunnel|clear>
  weft show-transport
  weft set-name <name>
  weft show-name
  weft set-permission <default|allow-all>
  weft show-permission
  weft set-logging <on|off>
  weft show-logging
  weft logs
  weft doctor
  weft rotate-pairing
  weft devtunnel start [--foreground]
  weft devtunnel <status|stop>
  weft version
  weft update [--check]
  weft install [--from <dir>] [--skill <file>]
  weft clean-install [--yes]
  weft help

Run \`weft\` to manage this laptop in an app-style window using installed Chromium.
Use \`weft ui --browser\` for an ordinary browser tab. If Chromium is unavailable,
Weft reports the default-browser fallback; it never installs a browser automatically.
Control shows Station/connection/mobile status and explicit Start/Stop/Restart.
Setup combines project registration, transport and access settings.
Local diagnostics default on. Use \`weft set-logging off|on\`, or Setup's logging checkbox.
\`weft show-logging\` checks it; \`weft logs\` reads up to 100 sanitized local entries.
\`weft doctor\` checks the Copilot setup Weft runs inside, such as a plugin that stops
Copilot from loading extensions (phone-started sessions then never report in).
Updated Weft writers apply the switch live; existing logs and Copilot history remain unchanged.
Opening or closing the dashboard does not start or stop Station, relay or Copilot.
Use \`weft help\` (or --help / -h) for this command reference.

Your transport CHOICE lives in ~/.weft/weft.config.json (written by \`weft set-transport\`).
Supabase's connection details live separately in ~/.weft/supabase.json — the installer seeds it
once with Weft's hosted defaults, so \`weft set-transport supabase\` is a zero-config pointer flip.
There is no .env / WEFT_TRANSPORT env var — reinstalling or rebuilding the extension never touches
either file, so your chosen transport always survives.

Terminal access: Enabled by default on supported Windows laptops.
To disable it, set "terminal": {"enabled": false} in ~/.weft/weft.config.json
and restart Station. Commands run with your local account permissions, not Copilot approvals.

Your device's display name (shown to phones in the DEVICES list) defaults to your OS hostname
until you set your own with \`weft set-name <name>\` — the installer offers this as an
interactive prompt (default: your hostname) the first time you install.

Phone-launched Start/Resume defaults to normal permission prompts. Run
\`weft set-permission allow-all\` to preselect Allow all for this laptop, or
\`weft set-permission default\` to restore the safer default. The phone can still override it
for one launch.

By default, \`weft start\` reuses the same channel + device identity so an already-paired phone reconnects
without rescanning. Run \`weft start --new-device\` to reset the saved phone trust and immediately
start with a fresh QR. Run \`weft rotate-pairing\` to rotate without starting, or
\`weft set-pairing ephemeral\` to mint a new identity on every station start. The in-session
\`/weft\` command remains per-session and always uses a fresh channel + key.

On Windows and macOS, \`weft start\` and \`weft devtunnel start\` run as manually
started, per-user background workloads. Closing this terminal does not stop them.
There are no boot/sign-in triggers. Crashes restart automatically, and the shared relay
recovers network/tunnel failures, preferring its saved endpoint. First-time sign-in is
handled before launching the worker.

\`weft stop\` disables Station restart and stops Station; it leaves the shared relay available.
\`weft devtunnel stop\` disables relay restart and stops the shared relay.
\`weft status\` and \`weft devtunnel status\` report current health.
Use \`--foreground\` for terminal-owned diagnostics; other platforms retain foreground mode.
Direct \`/weft\` connects only its session and never starts Station or a missing relay.

\`weft update\` refreshes just the code bundles (extension + relay + this CLI) and the
how-to-use skill from the cloud, in place — it never touches ~/.weft, so all your config
survives. \`weft clean-install\` is the nuclear option: it DELETES both ~/.weft and the
extension code dir, then re-runs the bootstrap installer for a fresh from-basics setup
(pass --yes to skip the confirmation).`);
}

function printStartHelp() {
  console.log(`Usage:
  weft start
  weft start --new-device
  weft start --foreground

Options:
  --new-device       Forget the previously trusted phone, create a fresh persistent
                     pairing identity, and start the Device Station with a new QR.
  --rotate-pairing   Alias for --new-device.
  --foreground      Keep Station owned by this terminal (the default outside Windows/macOS).
                     Windows uses a Scheduled Task; macOS uses a manually bootstrapped launchd job.
                     No machine-boot or sign-in startup is registered.
Terminal access:
  Enabled by default on supported Windows laptops, with your local account permissions.
  To disable, set "terminal": {"enabled": false} in ~/.weft/weft.config.json
  and restart Station. No startup flag is required. The workspace is NOT a sandbox.
  Stopping Station ends the shell; leaving the phone page does not.
  In foreground mode, closing its terminal also ends Station.
  -h, --help         Show this help without starting the station.

Use plain \`weft start\` when the same phone still has its saved Weft identity; it reconnects
automatically. Use \`weft start --new-device\` for a different phone, after clearing browser/app
storage, after reinstalling the phone app, or when a valid QR repeatedly reports no laptop ACK.

Older updaters install JavaScript only. If terminal runtime is unavailable after an update,
run \`weft update\` once more, then restart Station. No new pairing is required.

If pairing still fails:
  1. Run \`weft show-transport\` and confirm the QR and phone use that transport.
  2. Scan the newly printed QR; keep the terminal open only in foreground mode.
  3. Run \`weft update --check\` to confirm the laptop is current.
  4. For devtunnel, run \`weft devtunnel status\`; Supabase needs no local relay.`);
}


// Everything above is now fully initialized — run the requested command. This call MUST stay the
// last statement in the file; see the comment on main().
await main();
