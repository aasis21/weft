#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname, homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { stdin as input, stdout as output } from "node:process";
import readline from "node:readline/promises";
import {
  isDiagnosticLoggingEnabled, loadDeviceName, loadSupabaseCredentials, loadTransportConfig,
  saveManagementSettings, supabaseCredentialsPath,
} from "../src/transportConfig.mjs";
import { isPidAlive, weftHome } from "../src/weftHome.mjs";
import {
  DEVTUNNEL_INSTALL_HELP, DEVTUNNEL_LOGIN_HELP, findDevTunnelBinary, readDevTunnelAuthentication,
  readDevTunnelLoginState, signInToDevTunnels,
} from "../src/devtunnel.mjs";
import { requestSigninCheck, resolveConfiguredTransport } from "../src/station/network.mjs";
import {
  describeExitCode, isStationStopRequested, readStationFailure, readStationRestarts, readStationService,
  recordStationFailure, runStationSupervisor, startEventLoopWatchdog, startStation, stopStation, waitForStationStatus,
} from "../src/station/lifecycle.mjs";
import { readStationStatusFile } from "../src/station/statusFile.mjs";
import { folderSummaries, loadPhoneAccess, migrateWeftConfig } from "../src/station/policy.mjs";
import { requestStationControl } from "../src/station/pipe.mjs";
import { pairingQrText } from "../src/pairingLink.mjs";
import QRCode from "qrcode";
import { enableStationLog, appendStationLog } from "../src/stationLog.mjs";
import { resolveVersion } from "../src/version.mjs";
import { attachTerminal } from "../src/terminalClient.mjs";
import { NATIVE_TARGETS, requiredNativeFiles, stageNativeRuntime } from "../../scripts/native-runtime.mjs";
import { commitStagedFiles } from "../../scripts/install-transaction.mjs";
import { RELEASE_BUNDLE_NAMES, RELEASE_SKILL_NAME, validateInstallDescriptor } from "../../scripts/release-layout.mjs";
import { installControlCenterShortcut } from "../src/controlCenterShortcut.mjs";
import { checkCopilotSetup } from "../src/copilotHealth.mjs";

const [, , command = "ui", ...args] = process.argv;
const CLI_PATH = fileURLToPath(import.meta.url);
const BACKGROUND_COMMANDS = ["__background-worker", "__station-supervisor", "__ui-host"];

// Management and Control Center are loaded on demand so commands that do not need them (on, off,
// status, signin, doctor, update) keep working even if those modules cannot load.
let managementInstance = null;
async function management() {
  if (!managementInstance) {
    const { createManagement } = await import("../src/management.mjs");
    managementInstance = createManagement({ cliPath: CLI_PATH });
  }
  return managementInstance;
}
const controlCenter = () => import("../src/controlCenter.mjs");

// Where the end-user installer drops Weft's code bundles (CODE only — all user data lives in
// ~/.weft). `weft update` refreshes these in place from the cloud; `weft reset` wipes both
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
  yellow: wrap(33, 39),
  red: wrap(31, 39),
};

function printHeader(title) {
  const bar = "─".repeat(title.length + 4);
  console.log(c.cyan(`┌${bar}┐`));
  console.log(`${c.cyan("│")}  ${c.bold(title)}  ${c.cyan("│")}`);
  console.log(c.cyan(`└${bar}┘`));
}

// A Station worker that is about to exit on a fatal error records it, so `weft status` can show
// what failed instead of only an exit code.
function recordStationWorkerFailure(error) {
  const [role, home] = args;
  if (command !== "__background-worker" || role !== "station" || !home || !isAbsolute(home)) return;
  try {
    if (isDiagnosticLoggingEnabled({ baseDir: home })) recordStationFailure(error, { baseDir: home });
  } catch {
    // Recording a failure must never hide the original one.
  }
}

// Background processes exit on an unhandled error so their supervisor restarts them cleanly;
// interactive commands report it and keep the original exit path.
process.on("unhandledRejection", (reason) => {
  console.error(`\n${c.red("✗ unhandled rejection:")}`, reason?.stack ?? reason);
  appendStationLog("process.unhandled_rejection", { error: reason?.name ?? "Error" }, { level: "error" });
  if (BACKGROUND_COMMANDS.includes(command)) {
    recordStationWorkerFailure(reason);
    process.exit(1);
  }
});
process.on("uncaughtException", (error) => {
  console.error(`\n${c.red("✗ uncaught exception:")}`, error?.stack ?? error);
  appendStationLog("process.uncaught_exception", { error: error?.name ?? "Error" }, { level: "error" });
  if (BACKGROUND_COMMANDS.includes(command)) {
    recordStationWorkerFailure(error);
    process.exit(1);
  }
});

// Every command runs inside main(), which is CALLED AT THE VERY BOTTOM of this file. Long-running
// commands never return, so a top-level `await` earlier would suspend module evaluation forever
// and leave every `const` below it uninitialized (esbuild lowers them to `var`, so they would be
// silently undefined). test/cli.test.mjs enforces it.
async function main() {
  try {
    if (command === "help" || command === "--help" || command === "-h") {
      usage();
    } else if (command === "version" || command === "--version" || command === "-v") {
      printVersion();
    } else if (command === "on") {
      expectNoArguments("on");
      await onCommand();
    } else if (command === "off") {
      expectNoArguments("off");
      await offCommand();
    } else if (command === "restart") {
      expectNoArguments("restart");
      await restartCommand();
    } else if (command === "run") {
      expectNoArguments("run");
      await runForegroundStation();
    } else if (command === "status") {
      expectNoArguments("status");
      await statusCommand();
    } else if (command === "signin") {
      await signinCommand(args);
    } else if (command === "doctor") {
      expectNoArguments("doctor");
      await doctor();
    } else if (command === "pair") {
      await pairCommand(args);
    } else if (command === "name") {
      await nameCommand(args);
    } else if (command === "access") {
      await accessCommand(args);
    } else if (command === "connection") {
      await connectionCommand(args);
    } else if (command === "logs") {
      await logsCommand(args);
    } else if (command === "update") {
      await update(args);
    } else if (command === "reset") {
      await reset(args);
    } else if (command === "install") {
      await install(args);
    } else if (command === "__after-update") {
      if (args.length > 1) throw new Error("Invalid post-update invocation.");
      await afterUpdate(args[0]);
    } else if (command === "start" && process.env.WEFT_START_REASON === "update" && !args.length) {
      // Upgrade path from 0.3.2 and earlier: their `weft update` runs `<new weft.mjs> start` with WEFT_START_REASON=update.
      await afterUpdate();
    } else if (command === "ui") {
      await uiCommand(args);
    } else if (command === "__ui-host") {
      if (args.length !== 1 || !isAbsolute(args[0])) throw new Error("Invalid UI host invocation.");
      await (await controlCenter()).createControlCenterHost({ baseDir: args[0], cliPath: CLI_PATH });
    } else if (command === "__background-worker") {
      await stationWorker(args);
    } else if (command === "__station-supervisor") {
      if (args.length !== 1 || !isAbsolute(args[0])) throw new Error("Invalid Station supervisor invocation.");
      process.exitCode = await runStationSupervisor({ baseDir: args[0], cliPath: CLI_PATH });
    } else if (command === "terminal") {
      if (args.length !== 1 || args[0] !== "attach") throw new Error("Usage: weft terminal attach (opened by Station)");
      await attachTerminal();
    } else {
      throw new Error(`Unknown command: ${command}.${command === "start" ? " Use \`weft on\`." : ""} Run \`weft help\` for the commands.`);
    }
  } catch (error) {
    appendStationLog("cli.failed", { code: error?.code ?? error?.name ?? "Error", phase: "cli" }, { level: "error" });
    recordStationWorkerFailure(error);
    const [headline, ...rest] = String(error?.message ?? error).split("\n");
    console.error(`${c.red("✗")} ${headline}`);
    for (const line of rest) console.error(c.dim(line));
    process.exitCode = 1;
  }
}

function expectNoArguments(name) {
  if (args.length) throw new Error(`Usage: weft ${name}`);
}

async function uiCommand(uiArgs) {
  if (uiArgs.length > 1 || uiArgs[0] && !["--browser", "status", "stop", "shortcut"].includes(uiArgs[0])) {
    throw new Error("Usage: weft ui [--browser|status|stop|shortcut]");
  }
  if (uiArgs[0] === "shortcut") {
    if (process.platform !== "win32") throw new Error("Windows desktop shortcuts require Windows.");
    await installControlCenterShortcut({ installDir: extensionInstallDir(), desktop: true });
    console.log("Weft Control Center desktop shortcut created.");
    return;
  }
  const center = await controlCenter();
  if (uiArgs[0] === "stop") {
    await center.stopControlCenter();
    console.log("Control Center stopped. Station and Copilot are unchanged.");
  } else if (uiArgs[0] === "status") {
    const status = await center.inspectControlCenter();
    console.log(status ? `Control Center is running (pid ${status.pid}).` : "Control Center is not running.");
  } else {
    const opened = await center.openControlCenter({ cliPath: CLI_PATH, browserMode: uiArgs[0] === "--browser" });
    console.log(opened?.presentation?.mode === "app-window"
      ? "Weft Control Center opened in its own app window. Closing it does not stop Station."
      : "Weft Control Center opened in your browser. Closing it does not stop Station.");
    if (opened?.presentation?.fallback) console.log("No supported Chromium browser was found for app-window mode. No browser was installed; the default browser was used.");
  }
}

const serviceOptions = (extra = {}) => ({ baseDir: weftHome(), cliPath: CLI_PATH, ...extra });

/** Make sure Dev Tunnels can host before Station starts, signing in interactively when possible. */
async function ensureDevTunnelsReady() {
  const bin = await findDevTunnelBinary();
  if (!bin) throw new Error(DEVTUNNEL_INSTALL_HELP);
  const login = await readDevTunnelLoginState(bin);
  if (login !== "signed-out") return;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log(c.yellow(`Dev Tunnels sign-in is required; Station will report "Sign-in required" until then.\n${DEVTUNNEL_LOGIN_HELP}`));
    return;
  }
  console.log("Dev Tunnels sign-in is required. A browser window opens for your Microsoft account…");
  if (await signInToDevTunnels(bin) !== "signed-in") throw new Error(`Dev Tunnels sign-in did not complete.\n${DEVTUNNEL_LOGIN_HELP}`);
}

/**
 * `weft on`: register Station to start at sign-in (plus the 5-minute self-start), start or replace the
 * running Station, print its status and a pairing QR when one is needed. `afterUpdate` reuses it.
 */
async function onCommand({ afterUpdateVersion = null } = {}) {
  const transport = resolveConfiguredTransport();
  if (transport.kind === "devtunnel") await ensureDevTunnelsReady();
  const startedAt = Date.now();
  const service = await startStation(serviceOptions());
  if (service.legacyRelayRemoved) console.log(c.dim("Removed the separate relay task from Weft 0.2; Station now hosts the tunnel itself."));
  const headline = service.outcome === "already-running" ? "✓ Weft Station is already on."
    : service.outcome === "restarted" ? `✓ Weft Station restarted on ${resolveVersion()}.` : "✓ Weft Station is on.";
  console.log(c.green(headline));
  const status = service.outcome === "already-running" ? readStationStatusFile()
    : await waitForStationStatus({ since: startedAt, timeoutMs: 30_000 });
  if (status) printStationStatus(status);
  else console.log(c.yellow("  Station has not reported yet; it keeps starting in the background. Check with `weft status`."));
  console.log(`  Autostart  ${service.autostart ? "on (starts when you sign in)" : process.platform === "linux" ? "not available on Linux" : "off"}`);
  reportNodePtyCleanup(cleanupNodePtyBackups(extensionInstallDir()));
  if (afterUpdateVersion) {
    migrateWeftConfig();
    await reloadSessionsAfterUpdate(afterUpdateVersion);
  }
  await printPairing({ waitMs: status ? 15_000 : 0 });
  console.log(c.dim("You can close this terminal."));
}

/**
 * `__after-update <version>`: run by the newly installed CLI once `weft update` placed it. Restarts a
 * running Station on this version (re-registering its task when the definition changed), migrates
 * ~/.weft/weft.config.json and reloads Weft in open sessions.
 */
async function afterUpdate(installedVersion = resolveVersion()) {
  if (!/^\d+\.\d+\.\d+[\w.+-]{0,40}$/.test(installedVersion)) throw new Error("Invalid post-update version.");
  const station = readStationStatusFile();
  if (station && isPidAlive(station.pid)) {
    console.log(`Station is running ${station.version ?? "an older version"}; restarting it on ${installedVersion}. Pairing is kept.`);
    await onCommand({ afterUpdateVersion: installedVersion });
    return;
  }
  migrateWeftConfig();
  reportNodePtyCleanup(cleanupNodePtyBackups(extensionInstallDir()));
  await reloadSessionsAfterUpdate(installedVersion);
  console.log(c.dim(`Station is not running; \`weft on\` starts it on ${installedVersion}.`));
}

/** `weft off`: stop Station; the stop marker keeps it off, also after sign-in, until `weft on`. */
async function offCommand() {
  const result = await stopStation(serviceOptions());
  console.log(result.wasRunning ? "✓ Weft Station is off. It stays off, also after sign-in, until `weft on`."
    : "Weft Station was not running. It stays off until `weft on`.");
}

/** Stop and start Station, keeping its autostart setting. */
async function restartStation() {
  const { autostart } = await readStationService(serviceOptions());
  await stopStation(serviceOptions());
  return startStation(serviceOptions({ autostart: autostart !== false }));
}

/** `weft restart`: restart Station now; refuses when it is off or not set up. */
async function restartCommand() {
  const service = await readStationService(serviceOptions());
  if (service.state === "NotRegistered" || isStationStopRequested()) throw new Error("Weft Station is off. Run `weft on` to turn it on.");
  const startedAt = Date.now();
  await restartStation();
  console.log(c.green(`✓ Weft Station restarted on ${resolveVersion()}.`));
  const status = await waitForStationStatus({ since: startedAt, timeoutMs: 30_000 });
  if (status) printStationStatus(status);
  else console.log(c.yellow("  Station has not reported yet; it keeps starting in the background. Check with `weft status`."));
}

/** Restart Station when it runs, so it picks up a changed name or connection. */
async function restartStationIfRunning(reason) {
  const status = readStationStatusFile();
  if (!status || !isPidAlive(status.pid)) return;
  await restartStation();
  console.log(c.dim(`Station restarted ${reason}.`));
}

/** `weft run`: run Station in this terminal (debugging; Ctrl+C stops it). */
async function runForegroundStation() {
  const running = readStationStatusFile();
  if (running && isPidAlive(running.pid) && running.pid !== process.pid) {
    throw new Error(`Station is already running in the background (pid ${running.pid}). Run \`weft off\` first.`);
  }
  printHeader(`WEFT STATION — ${loadDeviceName() ?? hostname()}`);
  console.log(c.dim("Station runs in this terminal; Ctrl+C stops it. Use `weft on` to run it in the background."));
  await stationWorker(["station", resolve(weftHome())], { foreground: true });
}

async function stationWorker([role, home, ...rest], { foreground = false } = {}) {
  if (role !== "station" || rest.length || !home || !isAbsolute(home)) throw new Error("Invalid background worker invocation.");
  process.env.WEFT_HOME = home;
  enableStationLog();
  if (!foreground && isStationStopRequested({ baseDir: home })) {
    appendStationLog("worker.stop_requested", { pid: process.pid });
    return;
  }
  appendStationLog("worker.start", { pid: process.pid, version: resolveVersion() });
  startEventLoopWatchdog({ baseDir: home });
  const { runStation } = await import("../src/station/main.mjs");
  await runStation({ log: (event, fields, level = "info") => appendStationLog(event, fields, { level }) });
}

const STATUS_LABELS = {
  online: "online",
  starting: "starting",
  "waiting-network": "waiting for internet",
  "tunnel-repairing": "repairing the tunnel",
  "auth-required": "Dev Tunnels sign-in required — run `weft signin`",
  "needs-new-qr": "address changed — run `weft pair` and scan it with your paired phone",
  "relay-unavailable": "relay unavailable, retrying",
};

const clockTime = (ms) => (Number.isFinite(ms) ? new Date(ms).toLocaleTimeString() : "unknown");

/** "connected · active until 11:20", "connected · idle" or "not connected · last seen 10:02". */
function describePhone(phone, lease) {
  const parts = [];
  if (phone) parts.push(phone.connected ? "connected" : "not connected");
  if (lease?.active) parts.push(`active until ${clockTime(lease.until)}`);
  else if (phone && !phone.connected) {
    if (Number.isFinite(phone.lastSeenAt)) parts.push(`last seen ${clockTime(phone.lastSeenAt)}`);
  } else if (lease) parts.push("idle");
  return parts.join(" · ");
}

function printStationStatus(status) {
  console.log(`  Status     ${STATUS_LABELS[status.status] ?? status.status ?? "unknown"}${status.detail ? c.dim(` (${status.detail})`) : ""}${Number.isFinite(status.since) ? c.dim(` since ${clockTime(status.since)}`) : ""}`);
  if (status.transport) {
    console.log(`  Connection ${status.transport.kind ?? "unknown"}${status.transport.state ? ` · ${status.transport.state}` : ""}${status.transport.url ? c.dim(` · ${status.transport.url}`) : ""}`);
  }
  if (status.sessions) console.log(`  Sessions   ${status.sessions.visible ?? 0} shown · ${status.sessions.hidden ?? 0} hidden`);
  const phone = describePhone(status.phone, status.lease);
  if (phone) console.log(`  Phone      ${phone}`);
  console.log(`  Version    ${status.version ?? "unknown"}${status.pid ? c.dim(` · pid ${status.pid}`) : ""}`);
}

async function statusCommand() {
  const service = await readStationService(serviceOptions());
  const status = readStationStatusFile();
  const alive = Boolean(status && isPidAlive(status.pid));
  if (alive) {
    console.log(c.bold("Weft Station is running."));
    printStationStatus(status);
    if (status.version && status.version !== resolveVersion()) {
      console.log(c.yellow(`  Station runs ${status.version}; ${resolveVersion()} is installed. Run \`weft restart\` to restart it on the installed version.`));
    }
  } else if (service.state === "Running") {
    console.log(c.yellow("Weft Station is starting or restarting (its service is running but it has not reported)."));
  } else if (isStationStopRequested()) {
    console.log("Weft Station is off. Run `weft on` to turn it on.");
  } else if (service.state === "NotRegistered") {
    console.log("Weft Station is not set up. Run `weft on`.");
  } else {
    console.log(c.yellow(`Weft Station is not running (service ${service.state}).`));
  }
  console.log(`  Autostart  ${service.autostart ? "on" : "off"}`);
  const restarts = readStationRestarts();
  if (restarts) {
    const exit = describeExitCode(restarts.lastExitCode);
    console.log(`  Restarts   ${restarts.restarts} · last exit ${exit.code}: ${exit.meaning} ${c.dim(`at ${clockTime(restarts.lastExitAt)}`)}`);
    const failure = readStationFailure();
    if (failure) console.log(`  Last error ${failure.name}: ${failure.message}${failure.location ? ` (${failure.location})` : ""}`);
  }
  if (service.legacyRelayTask) console.log(c.yellow("  The Weft 0.2 relay task is still registered. Run `weft on` to remove it."));
}

async function signinCommand(signinArgs) {
  if (signinArgs.some((arg) => !["--github", "--device-code"].includes(arg))) throw new Error("Usage: weft signin [--github] [--device-code]");
  const bin = await findDevTunnelBinary();
  if (!bin) throw new Error(DEVTUNNEL_INSTALL_HELP);
  const state = await signInToDevTunnels(bin, { github: signinArgs.includes("--github"), deviceCode: signinArgs.includes("--device-code") });
  if (state !== "signed-in") throw new Error(`Dev Tunnels sign-in did not complete.\n${DEVTUNNEL_LOGIN_HELP}`);
  requestSigninCheck();
  const status = readStationStatusFile();
  console.log(status && isPidAlive(status.pid)
    ? "✓ Signed in to Dev Tunnels. Station reconnects the tunnel within a few seconds."
    : "✓ Signed in to Dev Tunnels. Run `weft on` to start Station.");
}

/** After an update, open sessions on an older Weft reload it, each when its current turn ends. */
async function reloadSessionsAfterUpdate(installedVersion) {
  try {
    const result = await (await management()).execute("sessions.reloadAll", {
      confirmed: true, source: "update", ...(installedVersion ? { installedVersion } : {}),
    }, { trustedCli: true });
    if (result.reloaded + result.waiting + result.manual + result.unsupported + result.failed > 0) console.log(c.dim(result.message));
  } catch (error) {
    console.log(c.yellow(`Open sessions were not reloaded: ${error?.message ?? error}. Restart open Copilot sessions to load the new Weft.`));
  }
}

/**
 * Remove `node_modules/.node-pty.*.backup` folders left when an update could not delete the old
 * native runtime (for example EPERM while a running worker still had it loaded). Best effort.
 */
function cleanupNodePtyBackups(installDir, { remove = (path) => rmSync(path, { recursive: true, force: true }) } = {}) {
  const folder = join(installDir, "node_modules");
  let names;
  try { names = readdirSync(folder); }
  catch (error) { if (error.code === "ENOENT") return { removed: [], remaining: [] }; throw error; }
  const removed = [];
  const remaining = [];
  for (const name of names.filter((entry) => /^\.node-pty\..+\.backup$/.test(entry))) {
    try { remove(join(folder, name)); removed.push(name); }
    catch (error) { remaining.push({ name, code: error.code ?? error.name }); }
  }
  return { removed, remaining };
}

function reportNodePtyCleanup(cleanup) {
  if (cleanup.removed.length) console.log(c.dim(`Removed ${cleanup.removed.length} leftover node-pty backup folder(s).`));
  if (cleanup.remaining.length) {
    console.log(c.yellow(`${cleanup.remaining.length} leftover node-pty backup folder(s) are still in use and were kept: ${cleanup.remaining.map((item) => item.name).join(", ")}.`));
    console.log(c.dim("They are removed by the next `weft on` or `weft update` once nothing uses them."));
  }
}

/** `weft name [<name>]`: show this laptop's name, or set it and restart a running Station. */
async function nameCommand(nameParts) {
  const name = nameParts.join(" ").trim();
  if (!name) {
    const configured = loadDeviceName();
    if (configured) console.log(`Device name: ${configured}`);
    else console.log(`Device name: ${hostname()} ${c.dim("(the computer name; change it with `weft name <name>`)")}`);
    return;
  }
  const before = loadDeviceName();
  saveManagementSettings({ deviceName: name });
  console.log(`Device name set to "${loadDeviceName()}".`);
  if (before !== loadDeviceName()) await restartStationIfRunning("so phones see the new name");
}

function describeConnection(kind) {
  if (kind === "supabase") return "supabase (Supabase Realtime relay)";
  if (kind === "devtunnel") return "devtunnel (Microsoft Dev Tunnel hosted by Station — no cloud account)";
  if (kind === "local") return "local (same machine, tests only)";
  return kind;
}

/** `weft connection [devtunnel|supabase]`: show how the phone reaches this laptop, or switch it. */
async function connectionCommand([kind, ...rest]) {
  if (!kind) {
    let descriptor;
    try {
      descriptor = resolveConfiguredTransport();
    } catch (error) {
      console.log(error?.message ?? String(error));
      return;
    }
    console.log(`Connection  ${describeConnection(descriptor.kind)}`);
    const url = descriptor.kind === "supabase" ? descriptor.url : readStationStatusFile()?.transport?.url;
    if (url) console.log(`Public URL  ${url}`);
    console.log(c.dim(`Config      ${join(weftHome(), "weft.config.json")}`));
    if (descriptor.kind === "supabase") console.log(c.dim(`Credentials ${supabaseCredentialsPath()}`));
    return;
  }
  if (rest.length || !["supabase", "devtunnel"].includes(kind)) throw new Error("Usage: weft connection [devtunnel|supabase]");
  if (kind === "supabase" && !loadSupabaseCredentials()) {
    throw new Error(`Weft: hosted Supabase credentials not found at ${supabaseCredentialsPath()}. Re-run the installer to restore them.`);
  }
  if (loadTransportConfig()?.kind === kind) {
    console.log(`Connection is already ${kind}.`);
    return;
  }
  saveManagementSettings({ transport: { kind } });
  console.log(`Connection set to ${describeConnection(kind)}.`);
  if (kind === "devtunnel") console.log(c.dim("Station hosts the tunnel itself; it needs the devtunnel CLI and a sign-in (`weft signin`)."));
  await restartStationIfRunning("with the new connection");
  console.log("Run `weft pair` and scan its QR with your phone so it uses the new connection.");
}

/** `weft logs [on|off]`: show recent local diagnostics, or turn them on or off. */
async function logsCommand(logArgs) {
  if (logArgs.length > 1 || (logArgs[0] && !["on", "off"].includes(logArgs[0]))) throw new Error("Usage: weft logs [on|off]");
  if (logArgs[0]) {
    saveManagementSettings({ loggingEnabled: logArgs[0] === "on" });
    console.log(`Local Weft diagnostics are ${logArgs[0]} for this laptop. Existing logs and Copilot history are unchanged.`);
    return;
  }
  const { readStationDiagnostics } = await import("../src/stationLog.mjs");
  const enabled = isDiagnosticLoggingEnabled();
  const entries = readStationDiagnostics();
  console.log(`Local diagnostics: ${enabled ? "on" : "off"} (latest ${entries.length} sanitized entries; \`weft logs ${enabled ? "off" : "on"}\` to turn them ${enabled ? "off" : "on"})`);
  for (const entry of entries) console.log(
    `${entry.timestamp} ${entry.level} ${entry.event} ${Object.entries(entry.fields).map(([key, value]) => `${key}=${value}`).join(" ")}`,
  );
}

const ACCESS_USAGE = `Usage:
  weft access
  weft access add <path> [--name <name>] [--default] [--no-start] [--no-files]
  weft access remove <name-or-path>
  weft access default <name-or-path>
  weft access terminal <on|off>
  weft access permission <ask|allow-all>`;

/** `weft access …`: show or change what the paired phone may see and do (the phoneAccess policy). */
async function accessCommand([action, ...rest]) {
  if (!action) {
    printPhoneAccess(loadPhoneAccess());
    return;
  }
  const manager = await management();
  if (action === "add") {
    const options = { path: null, name: undefined, makeDefault: false, start: true, files: true };
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index];
      if (arg === "--name" && rest[index + 1] !== undefined) options.name = rest[++index];
      else if (arg === "--default") options.makeDefault = true;
      else if (arg === "--no-start") options.start = false;
      else if (arg === "--no-files") options.files = false;
      else if (!arg.startsWith("--") && options.path === null) options.path = resolve(arg);
      else throw new Error(ACCESS_USAGE);
    }
    if (!options.path) throw new Error(ACCESS_USAGE);
    const { name, ...payload } = options;
    const folder = await manager.execute("access.folder.add", { ...payload, ...(name !== undefined ? { name } : {}) }, { trustedCli: true });
    console.log(`Phone access: ${folder.name}${folder.isDefault ? " (default)" : ""} · ${folderAbilities(folder)} · ${folder.path}`);
  } else if ((action === "remove" || action === "default") && rest.length === 1) {
    const folder = await manager.execute(`access.folder.${action}`, { folder: rest[0], ...(action === "remove" ? { confirmed: true } : {}) });
    console.log(action === "remove" ? `The phone no longer has access to ${folder.name} (${folder.path}).` : `${folder.name} is now the default folder for new sessions.`);
  } else if (action === "terminal" && rest.length === 1 && ["on", "off"].includes(rest[0])) {
    await manager.execute("access.save", { phoneAccess: { ...loadPhoneAccess(), terminal: rest[0] === "on" } }, { trustedCli: true });
    console.log(`The phone ${rest[0] === "on" ? "may open" : "may not open"} a terminal on this laptop.`);
  } else if (action === "permission" && rest.length === 1 && ["ask", "allow-all"].includes(rest[0])) {
    await manager.execute("access.save", { phoneAccess: { ...loadPhoneAccess(), launchPermissionMode: rest[0] } }, { trustedCli: true });
    console.log(`Sessions started from the phone now ${describePermission(rest[0])}.`);
  } else {
    throw new Error(ACCESS_USAGE);
  }
}

const folderAbilities = (folder) => [folder.start && "start sessions", folder.files && "browse files"].filter(Boolean).join(" · ") || "sessions shown only";
const describePermission = (mode) => (mode === "allow-all" ? "allow all tools; your Copilot settings still apply" : "ask before tools run");

function printPhoneAccess(policy) {
  console.log(c.bold("Phone access"));
  console.log("  Folders");
  if (!policy.folders.length) console.log(c.dim("    None yet. Share one with `weft access add <path>`."));
  const folders = folderSummaries(policy);
  const label = (folder) => `${folder.name}${folder.isDefault ? " (default)" : ""}`;
  const width = Math.max(0, ...folders.map((folder) => label(folder).length));
  const abilitiesWidth = Math.max(0, ...folders.map((folder) => folderAbilities(folder).length));
  for (const folder of folders) {
    console.log(`    ${label(folder).padEnd(width)}  ${folderAbilities(folder).padEnd(abilitiesWidth)}  ${c.dim(folder.path)}`);
  }
  console.log(`  Terminal          ${policy.terminal ? "on" : "off"}`);
  console.log(`  Permission        ${policy.launchPermissionMode} ${c.dim(`(sessions started from the phone ${describePermission(policy.launchPermissionMode)})`)}`);
  console.log(`  Other sessions    ${policy.sessionsOutside} ${c.dim("(sessions outside these folders)")}`);
  console.log(`  Shown sessions    ${policy.pinned.length} ${c.dim("(/weft show)")}`);
  console.log(`  Hidden sessions   ${policy.hidden.length} ${c.dim("(/weft hide)")}`);
  console.log(`  Excluded files    ${policy.exclude.length ? policy.exclude.join(", ") : "none"}`);
  console.log(c.dim(`  Source: phoneAccess in ${join(weftHome(), "weft.config.json")}`));
}

/**
 * Terminal-renderable pairing QR from Station: to pair a first phone, or to give the paired phone
 * this laptop's new address (pairing.reason "new-address"). Null when no QR is needed.
 */
async function pairingQrFromStation() {
  const pairing = await requestStationControl("pairing", null, { timeoutMs: 5_000 }).catch(() => null);
  if (!pairing?.payload || !pairing.reason) return { pairing, qr: null };
  const qr = await QRCode.toString(pairingQrText(pairing.payload), { type: "terminal", small: true });
  return { pairing, qr: qr.replace(/\n+$/, "") };
}

function pairingQrHeading(pairing) {
  return pairing?.reason === "new-address"
    ? "This laptop's address changed. Scan this QR with Weft on your paired phone; it keeps its pairing:"
    : "Scan this QR with the Weft app to pair your phone:";
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Print Station's pairing QR, waiting up to `waitMs` for it while Station's connection starts. */
async function printPairing({ waitMs = 0 } = {}) {
  const deadline = Date.now() + waitMs;
  let result = await pairingQrFromStation();
  while (!result.qr && !(result.pairing?.paired && !result.pairing.reason) && Date.now() < deadline) {
    await sleep(1_000);
    result = await pairingQrFromStation();
  }
  const { pairing, qr } = result;
  if (qr) {
    console.log(`\n${pairingQrHeading(pairing)}`);
    console.log(qr);
  } else if (pairing?.paired) {
    console.log(c.dim("Your paired phone reconnects automatically; no new scan is needed."));
  } else {
    console.log(c.dim("Show the pairing QR any time with `weft pair` or in Control Center (weft ui)."));
  }
  return result;
}

/** `weft pair [--new-phone]`: show the pairing QR, or replace the paired phone. */
async function pairCommand(pairArgs) {
  if (pairArgs.length > 1 || (pairArgs.length && pairArgs[0] !== "--new-phone")) throw new Error("Usage: weft pair [--new-phone]");
  if (pairArgs[0] === "--new-phone") {
    await pairNewPhone();
    return;
  }
  const { pairing, qr } = await pairingQrFromStation();
  if (!pairing) throw new Error("Station is not running. Run `weft on` first.");
  if (qr) {
    console.log(pairingQrHeading(pairing));
    console.log(qr);
  } else if (pairing.paired) {
    console.log(`${pairing.phoneName ?? "A phone"} is paired${pairing.phoneConnected ? " and connected" : ""}; no new scan is needed. To pair a different phone, run \`weft pair --new-phone\`.`);
  } else {
    console.log("Station has no pairing code yet; its connection is still starting. Try again shortly, or check `weft status`.");
  }
}

/** `weft pair --new-phone`: new laptop identity, Station restarted, then the new QR. The old phone loses access. */
async function pairNewPhone() {
  const transport = resolveConfiguredTransport();
  if (transport.kind === "devtunnel") await ensureDevTunnelsReady();
  console.log("Pairing a new phone. The phone paired now loses access; Copilot sessions keep running.");
  const startedAt = Date.now();
  await (await management()).execute("pairing.replace", { confirmed: true }, { onProgress: ({ label }) => console.log(c.dim(label)) });
  const status = await waitForStationStatus({ since: startedAt, timeoutMs: 30_000 });
  if (status) printStationStatus(status);
  const { qr } = await printPairing({ waitMs: status ? 30_000 : 0 });
  if (!qr) console.log(c.yellow("Station has not shown the new QR yet. Run `weft pair` in a moment."));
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
  console.log(`\n${c.green("Installed code.")} ${c.dim("(PATH and the connection are set up by the installer script.)")}`);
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

// `weft update`: refresh the code bundles and the how-to-use skill from the cloud in place, then hand
// over to the NEW CLI's `__after-update <version>` (restart a running Station, migrate settings,
// reload open sessions). Settings, identity and pairing are kept.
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
        console.log("Run `weft update`; it restarts Station and reloads Weft in open Copilot sessions.");
      } else {
        console.log(`${c.green("Up to date.")} Weft ${current} is the current hosted release.`);
      }
    } else if (order < 0) {
      console.log(`${c.yellow("Update available:")} ${current} → ${manifest.version}`);
      console.log("Run `weft update`; it restarts Station and reloads Weft in open Copilot sessions.");
    } else {
      console.log(`${c.yellow("Development build:")} local Weft ${current} is newer than hosted ${manifest.version}.`);
    }
    return;
  }
  // An older updater may have installed this version's JavaScript without its native
  // assets. A non-check update must repair the full release even at the same version.
  await placeRelease();
  ensureWindowsShim(extensionInstallDir());
  console.log(`\n${c.green(`Updated to Weft ${manifest.version}.`)} ${c.dim("Your settings and pairing are kept.")}`);
  // The newly installed CLI finishes the update: it restarts a running Station on the new version,
  // migrates ~/.weft and reloads Weft in open sessions.
  const finished = spawnSync(process.execPath, [join(extensionInstallDir(), "weft.mjs"), "__after-update", manifest.version], { stdio: "inherit" });
  if (finished.status !== 0) {
    console.log(c.yellow("The update's final step did not finish. If Station is on, run `weft restart` to restart it on the new version; then restart open Copilot sessions."));
    process.exitCode = 1;
  }
}

// `weft reset`: delete BOTH the code dir (~/.copilot/extensions/weft) and ALL user data
// (~/.weft — settings, phone access, pairing, logs), then re-run the bootstrap installer from
// scratch. Destructive and irreversible, so it confirms first unless --yes/-y is passed. Deleting
// the running weft.mjs is fine — Node has it in memory and the installer recreates it.
async function reset(cmdArgs) {
  if (cmdArgs.some((arg) => !["--yes", "-y"].includes(arg))) throw new Error("Usage: weft reset [--yes]");
  const assumeYes = cmdArgs.length > 0;
  const dir = extensionInstallDir();
  const home = weftHome();
  printHeader("WEFT RESET");
  console.log(`This deletes your pairing ${c.bold("and all Weft settings")}, then reinstalls Weft from scratch.`);
  console.log(`Your phone loses access and must pair again; folders shared with the phone, the laptop name and the connection are reset.\n`);
  console.log("Permanently deleted:");
  console.log(`  ${c.red("•")} ${home}  ${c.dim("(settings, phone access, pairing, logs)")}`);
  console.log(`  ${c.red("•")} ${dir}  ${c.dim("(extension + weft CLI code)")}`);
  console.log(`Then a fresh install runs from ${INSTALL_BASE}. Copilot and its session history are not touched.\n`);
  if (!assumeYes) {
    const rl = readline.createInterface({ input, output });
    const answer = (await rl.question(`Type ${c.bold("yes")} to proceed (anything else aborts): `)).trim().toLowerCase();
    rl.close();
    if (answer !== "yes" && answer !== "y") {
      console.log("Aborted — nothing was deleted.");
      return;
    }
  }
  // Station keeps files open in ~/.weft (pipe, logs); stop it before deleting them.
  await stopStation(serviceOptions()).catch(() => {});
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
// cwd MUST be an explicitly-existing directory: `weft reset` calls this right after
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


/** `weft doctor`: the Copilot setup Weft runs inside, Station autostart and the Dev Tunnels sign-in. */
async function doctor() {
  const findings = checkCopilotSetup({ extensionDir: extensionInstallDir() });
  const version = spawnSync("copilot", ["--version"], { encoding: "utf8", timeout: 20_000, windowsHide: true });
  const versionLine = String(version.stdout ?? "").split(/\r?\n/).find((line) => line.trim());
  findings.unshift(versionLine
    ? { level: "ok", check: "Copilot CLI", detail: versionLine.trim() }
    : { level: "error", check: "Copilot CLI", detail: "`copilot --version` did not run; is Copilot CLI on PATH?" });
  findings.push(...await stationFindings());
  const label = { ok: "OK   ", warn: "WARN ", error: "ERROR" };
  for (const finding of findings) console.log(`${label[finding.level]} ${finding.check}: ${finding.detail}`);
  if (findings.some((finding) => finding.level === "error")) process.exitCode = 1;
}

async function stationFindings() {
  const findings = [];
  try {
    const service = await readStationService(serviceOptions());
    if (service.state === "NotRegistered") findings.push({ level: "warn", check: "Station autostart", detail: "Station is not set up. Run `weft on`." });
    else if (service.autostart) findings.push({ level: "ok", check: "Station autostart", detail: "Station starts when you sign in." });
    else if (process.platform === "linux") findings.push({ level: "ok", check: "Station autostart", detail: "Not available on Linux; run `weft on` after signing in." });
    else findings.push({ level: "warn", check: "Station autostart", detail: "No sign-in trigger. Run `weft on` to add it." });
    if (service.legacyRelayTask) findings.push({ level: "warn", check: "Weft 0.2 relay task", detail: "Still registered. Run `weft on` to remove it." });
  } catch (error) {
    findings.push({ level: "warn", check: "Station autostart", detail: `Could not read the Station service: ${error.message}` });
  }
  let transport = null;
  try { transport = resolveConfiguredTransport(); }
  catch (error) { findings.push({ level: "error", check: "Connection", detail: error.message }); }
  if (transport?.kind === "devtunnel") {
    const auth = await readDevTunnelAuthentication();
    findings.push(auth.state === "signed-in"
      ? { level: "ok", check: "Dev Tunnels sign-in", detail: `${auth.provider ?? "Signed in"}${auth.account ? ` · ${auth.account}` : ""}` }
      : auth.state === "signed-out"
        ? { level: "error", check: "Dev Tunnels sign-in", detail: "Signed out or expired. Run `weft signin`." }
        : { level: "warn", check: "Dev Tunnels sign-in", detail: auth.message ?? "Could not be verified." });
  }
  const status = readStationStatusFile();
  if (status && isPidAlive(status.pid) && status.status !== "online") {
    findings.push({ level: "warn", check: "Station status", detail: STATUS_LABELS[status.status] ?? String(status.status) });
  }
  return findings;
}

// `weft help`. Hidden on purpose: install (used by the installers), terminal attach (opened by
// Station), __after-update and the other __ internals, and the 0.3.2 updater's `start`.
const USAGE_GROUPS = [
  ["", [
    ["weft", "Open Control Center in its own window (same as weft ui)"],
  ]],
  ["Station", [
    ["weft on", "Turn Station on now and at every sign-in; shows the pairing QR when needed"],
    ["weft off", "Turn Station off; it stays off, also after sign-in, until weft on"],
    ["weft restart", "Restart Station now"],
    ["weft run", "Run Station in this terminal for debugging (Ctrl+C stops it)"],
    ["weft status", "Show Station, connection, sessions and phone"],
    ["weft doctor", "Check Copilot, Station autostart and the Dev Tunnels sign-in"],
    ["weft signin [--github] [--device-code]", "Renew the Dev Tunnels sign-in"],
  ]],
  ["Phone", [
    ["weft pair", "Show the pairing QR"],
    ["weft pair --new-phone", "Pair a different phone; the current phone loses access"],
    ["weft name [<name>]", "Show or set the name phones see for this laptop"],
  ]],
  ["Phone access", [
    ["weft access", "Show what the phone may see and do"],
    ["weft access add <path> [--name <name>] [--default] [--no-start] [--no-files]", "Share a folder: start sessions and browse files in it"],
    ["weft access remove <folder>", "Stop sharing a folder (its name or path)"],
    ["weft access default <folder>", "Use this folder for new sessions by default"],
    ["weft access terminal <on|off>", "Allow the phone to open a terminal on this laptop"],
    ["weft access permission <ask|allow-all>", "Approvals for sessions started from the phone"],
  ]],
  ["Connection", [
    ["weft connection", "Show how the phone reaches this laptop"],
    ["weft connection <devtunnel|supabase>", "Switch it and restart Station; then pair again with weft pair"],
  ]],
  ["Logs", [
    ["weft logs", "Show recent local diagnostics and whether they are on"],
    ["weft logs <on|off>", "Turn local diagnostics on or off"],
  ]],
  ["Install", [
    ["weft update [--check]", "Update Weft, restart Station on it and reload open sessions"],
    ["weft reset [--yes]", "Delete pairing and all Weft settings, then reinstall"],
    ["weft ui [--browser|status|stop|shortcut]", "Open, check or stop Control Center, or add a desktop shortcut"],
    ["weft version", "Print the installed version"],
    ["weft help", "Show this help"],
  ]],
];

function usage() {
  const width = 32;
  const lines = ["Usage: weft [command]"];
  for (const [group, commands] of USAGE_GROUPS) {
    lines.push("", ...(group ? [group] : []));
    for (const [syntax, meaning] of commands) {
      if (syntax.length + 2 < width) lines.push(`  ${syntax.padEnd(width)}${meaning}`);
      else lines.push(`  ${syntax}`, `  ${"".padEnd(width)}${meaning}`);
    }
  }
  lines.push("", "Settings live in ~/.weft/weft.config.json. `weft update` keeps them and your pairing.");
  console.log(lines.join("\n"));
}

// Everything above is now fully initialized — run the requested command. This call MUST stay the
// last statement in the file; see the comment on main().
await main();
