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
  isDiagnosticLoggingEnabled, loadDeviceName, loadSupabaseCredentials,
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
import { loadPhoneAccess, savePhoneAccess } from "../src/station/policy.mjs";
import { requestStationControl } from "../src/station/pipe.mjs";
import { pairingQrText } from "../src/pairingLink.mjs";
import QRCode from "qrcode";
import { enableStationLog, appendStationLog } from "../src/stationLog.mjs";
import { resolveVersion } from "../src/version.mjs";
import { parseStartOptions } from "../src/startOptions.mjs";
import { attachTerminal } from "../src/terminalClient.mjs";
import { NATIVE_TARGETS, requiredNativeFiles, stageNativeRuntime } from "../../scripts/native-runtime.mjs";
import { commitStagedFiles } from "../../scripts/install-transaction.mjs";
import { RELEASE_BUNDLE_NAMES, RELEASE_SKILL_NAME, validateInstallDescriptor } from "../../scripts/release-layout.mjs";
import { installControlCenterShortcut } from "../src/controlCenterShortcut.mjs";
import { checkCopilotSetup } from "../src/copilotHealth.mjs";

const [, , command = "ui", ...args] = process.argv;
const CLI_PATH = fileURLToPath(import.meta.url);
const BACKGROUND_COMMANDS = ["__background-worker", "__station-supervisor", "__ui-host"];

// Management and Control Center are loaded on demand so commands that do not need them (start,
// stop, status, signin, doctor, update) keep working even if those modules cannot load.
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
    } else if (command === "start") {
      const options = parseStartOptions(args);
      if (options.help) printStartHelp();
      else await startCommand(options);
    } else if (command === "stop") {
      if (args.length) throw new Error("Usage: weft stop");
      await stopCommand();
    } else if (command === "status") {
      if (args.length) throw new Error("Usage: weft status");
      await statusCommand();
    } else if (command === "signin") {
      await signinCommand(args);
    } else if (command === "pair") {
      if (args.length) throw new Error("Usage: weft pair");
      await pairCommand();
    } else if (command === "doctor") {
      if (args.length) throw new Error("Usage: weft doctor");
      await doctor();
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
    } else if (command === "add-project") {
      const [name, path, ...rest] = args;
      if (!name || !path) throw new Error("Usage: weft add-project <name> <path> [--default]");
      const project = await (await management()).execute("project.add", { name, path: resolve(path), makeDefault: rest.includes("--default") });
      console.log(`Added project ${project.name}: ${project.path}${project.default ? " (default)" : ""}`);
    } else if (command === "remove-project") {
      const [name] = args;
      if (!name) throw new Error("Usage: weft remove-project <name>");
      await (await management()).execute("project.remove", { name, confirmed: true });
      console.log(`Removed project ${name}`);
    } else if (command === "list-projects") {
      printProjects((await management()).projects());
    } else if (command === "set-default") {
      const [name] = args;
      if (!name) throw new Error("Usage: weft set-default <name>");
      await (await management()).execute("project.default", { name });
      console.log(`Default project set to ${name}`);
    } else if (command === "set-transport") {
      await setTransport(args);
    } else if (command === "show-transport") {
      showTransport();
    } else if (command === "set-name") {
      setName(args);
    } else if (command === "show-name") {
      showName();
    } else if (command === "set-permission") {
      setPermission(args);
    } else if (command === "show-permission") {
      showPermission();
    } else if (command === "set-logging") {
      if (args.length !== 1 || !["on", "off"].includes(args[0])) throw new Error("Usage: weft set-logging <on|off>");
      saveManagementSettings({ loggingEnabled: args[0] === "on" });
      console.log(`Local Weft diagnostic logging is ${args[0]} for this laptop. Existing logs and Copilot history are unchanged.`);
    } else if (command === "show-logging") {
      if (args.length) throw new Error("Usage: weft show-logging");
      console.log(`Local Weft diagnostic logging: ${isDiagnosticLoggingEnabled() ? "on" : "off"}`);
    } else if (command === "logs") {
      if (args.length) throw new Error("Usage: weft logs");
      const { readStationDiagnostics } = await import("../src/stationLog.mjs");
      const enabled = isDiagnosticLoggingEnabled();
      const entries = readStationDiagnostics();
      console.log(`Local diagnostics: ${enabled ? "on" : "off"} (latest ${entries.length} sanitized entries)`);
      for (const entry of entries) console.log(
        `${entry.timestamp} ${entry.level} ${entry.event} ${Object.entries(entry.fields).map(([key, value]) => `${key}=${value}`).join(" ")}`,
      );
    } else if (command === "rotate-pairing") {
      await (await management()).execute("pairing.rotate", { confirmed: true });
      console.log("Phone trust rotated. Run `weft pair` and scan the new QR with the Weft app.");
    } else if (command === "update") {
      await update(args);
    } else if (command === "install") {
      await install(args);
    } else if (command === "clean-install") {
      await cleanInstall(args);
    } else {
      throw new Error(`Unknown command: ${command}`);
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

async function startCommand(options) {
  if (options.foreground) return runForegroundStation();
  const reason = process.env.WEFT_START_REASON === "update" ? "update" : "start";
  const transport = resolveConfiguredTransport();
  if (transport.kind === "devtunnel") await ensureDevTunnelsReady();
  if (options.newDevice) await (await management()).execute("pairing.replace", { confirmed: true });
  const startedAt = Date.now();
  const service = await startStation(serviceOptions({ autostart: !options.noAutostart }));
  if (service.legacyRelayRemoved) console.log(c.dim("Removed the separate relay task from Weft 0.2; Station now hosts the tunnel itself."));
  const headline = service.outcome === "already-running" ? "✓ Weft Station is already running."
    : service.outcome === "restarted" ? `✓ Weft Station restarted on ${resolveVersion()}.` : "✓ Weft Station started.";
  console.log(c.green(headline));
  const status = service.outcome === "already-running" ? readStationStatusFile()
    : await waitForStationStatus({ since: startedAt, timeoutMs: 30_000 });
  if (status) printStationStatus(status);
  else console.log(c.yellow("  Station has not reported yet; it keeps starting in the background. Check with `weft status`."));
  console.log(`  Autostart  ${service.autostart ? "on (starts when you sign in)" : process.platform === "linux" ? "not available on Linux" : "off (--no-autostart)"}`);
  reportNodePtyCleanup(cleanupNodePtyBackups(extensionInstallDir()));
  if (reason === "update") await reloadSessionsAfterUpdate();
  const { pairing, qr } = await pairingQrFromStation();
  if (qr) {
    console.log(`\n${pairingQrHeading(pairing)}`);
    console.log(qr);
  } else if (pairing?.paired) {
    console.log(c.dim("Your paired phone reconnects automatically; no new scan is needed."));
  } else {
    console.log(c.dim("Show the pairing QR any time with `weft pair` or in Control Center (weft ui)."));
  }
  console.log(c.dim("You can close this terminal."));
}

/** `weft start --foreground`: run Station in this terminal (diagnostics; Ctrl+C stops it). */
async function runForegroundStation() {
  const running = readStationStatusFile();
  if (running && isPidAlive(running.pid) && running.pid !== process.pid) {
    throw new Error(`Station is already running in the background (pid ${running.pid}). Run \`weft stop\` first.`);
  }
  printHeader(`WEFT STATION — ${loadDeviceName() ?? hostname()}`);
  console.log(c.dim("Station runs in this terminal; Ctrl+C stops it. Use `weft start` to run it in the background."));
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

async function stopCommand() {
  const result = await stopStation(serviceOptions());
  console.log(result.wasRunning ? "✓ Weft Station stopped. It stays stopped, also after sign-in, until `weft start`."
    : "Weft Station was not running. It stays stopped until `weft start`.");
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

function printStationStatus(status) {
  console.log(`  Status     ${STATUS_LABELS[status.status] ?? status.status ?? "unknown"}${status.detail ? c.dim(` (${status.detail})`) : ""}${Number.isFinite(status.since) ? c.dim(` since ${clockTime(status.since)}`) : ""}`);
  if (status.transport) {
    console.log(`  Transport  ${status.transport.kind ?? "unknown"}${status.transport.state ? ` · ${status.transport.state}` : ""}${status.transport.url ? c.dim(` · ${status.transport.url}`) : ""}`);
  }
  if (status.sessions) console.log(`  Sessions   ${status.sessions.visible ?? 0} on the phone · ${status.sessions.hidden ?? 0} hidden`);
  if (status.phone) console.log(`  Phone      ${status.phone.connected ? "connected" : `not connected${Number.isFinite(status.phone.lastSeenAt) ? ` · last seen ${clockTime(status.phone.lastSeenAt)}` : ""}`}`);
  if (status.lease) console.log(`  Lease      ${status.lease.active ? `active until ${clockTime(status.lease.until)}` : "idle"}`);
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
      console.log(c.yellow(`  Station runs ${status.version}; ${resolveVersion()} is installed. Run \`weft start\` to restart it on the installed version.`));
    }
  } else if (service.state === "Running") {
    console.log(c.yellow("Weft Station is starting or restarting (its service is running but it has not reported)."));
  } else if (isStationStopRequested()) {
    console.log("Weft Station is stopped. Run `weft start` to start it.");
  } else if (service.state === "NotRegistered") {
    console.log("Weft Station is not installed. Run `weft start`.");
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
  if (service.legacyRelayTask) console.log(c.yellow("  The Weft 0.2 relay task is still registered. Run `weft start` to remove it."));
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
    : "✓ Signed in to Dev Tunnels. Run `weft start` to start Station.");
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
    console.log(c.dim("They are removed by the next `weft start` or `weft update` once nothing uses them."));
  }
}

function printProjects(projects) {
  if (!projects.length) {
    console.log(c.dim("   No projects registered."));
    return;
  }
  for (const project of projects) {
    console.log(`   ${c.bold(project.name)}${project.default ? c.cyan(" (default)") : ""}  ${c.dim(resolve(project.path))}`);
  }
}

function describeTransport(descriptor) {
  if (descriptor.kind === "supabase") return `supabase (${descriptor.url})`;
  if (descriptor.kind === "devtunnel") return "devtunnel (Microsoft Dev Tunnel hosted by Station — no cloud account)";
  if (descriptor.kind === "local") return "local (same-machine, tests only)";
  return descriptor.kind;
}

/** Restart a running Station so it picks up a changed transport. */
async function restartStationIfRunning() {
  const status = readStationStatusFile();
  if (!status || !isPidAlive(status.pid)) return;
  await stopStation(serviceOptions());
  const service = await startStation(serviceOptions({ autostart: (await readStationService(serviceOptions())).autostart !== false }));
  console.log(c.dim(`Station ${service.outcome === "already-running" ? "is running" : "restarted"} with the new transport.`));
}

async function setTransport([kind, ...rest]) {
  if (rest.length || !["supabase", "devtunnel", "clear"].includes(kind)) throw new Error("Usage: weft set-transport <supabase|devtunnel|clear>");
  if (kind === "supabase" && !loadSupabaseCredentials()) {
    throw new Error(`Weft: hosted Supabase credentials not found at ${supabaseCredentialsPath()}. Re-run the installer to restore them.`);
  }
  saveManagementSettings({ transport: { kind } });
  if (kind === "clear") {
    console.log("Cleared the configured transport. Run `weft set-transport` again before starting Station.");
    return;
  }
  if (kind === "devtunnel") console.log(c.dim("Station hosts the tunnel itself; it needs the devtunnel CLI and a sign-in (`weft signin`)."));
  console.log(`Transport set to ${kind}. Then run \`weft pair\` and scan its QR with your paired phone so it uses the new address.`);
  await restartStationIfRunning();
}

function showTransport() {
  let descriptor;
  try {
    descriptor = resolveConfiguredTransport();
  } catch (error) {
    console.log(error?.message ?? String(error));
    return;
  }
  console.log(`Current transport: ${describeTransport(descriptor)}`);
  console.log(c.dim(`Source: ${join(weftHome(), "weft.config.json")}`));
  if (descriptor.kind === "supabase") console.log(c.dim(`Credentials: ${supabaseCredentialsPath()}`));
  const status = readStationStatusFile();
  if (descriptor.kind === "devtunnel" && status?.transport?.url) console.log(c.dim(`Public URL: ${status.transport.url}`));
}

function setName(nameParts) {
  const name = nameParts.join(" ").trim();
  if (!name) throw new Error("Usage: weft set-name <name>");
  saveManagementSettings({ deviceName: name });
  console.log(`Device name set to "${loadDeviceName()}". Phones see it after Station restarts (weft stop, weft start).`);
}

function showName() {
  const configured = loadDeviceName();
  if (configured) console.log(`Current device name: ${configured} ${c.dim("(from weft set-name)")}`);
  else console.log(`Current device name: ${hostname()} ${c.dim("(OS hostname — run `weft set-name <name>` to change)")}`);
}

function setPermission([rawMode, ...rest]) {
  const mode = rawMode === "normal" ? "default" : rawMode;
  if (rest.length || (mode !== "default" && mode !== "allow-all")) throw new Error("Usage: weft set-permission <default|allow-all>");
  savePhoneAccess({ ...loadPhoneAccess(), launchPermissionMode: mode });
  console.log(`Phone-launched sessions now use ${mode === "allow-all" ? "Allow all" : "Default"} permissions.`);
}

function showPermission() {
  console.log(`Phone-launched session permissions: ${loadPhoneAccess().launchPermissionMode === "allow-all" ? "Allow all" : "Default"}`);
  console.log(c.dim(`Source: phoneAccess in ${join(weftHome(), "weft.config.json")}`));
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

async function pairCommand() {
  const { pairing, qr } = await pairingQrFromStation();
  if (!pairing) throw new Error("Station is not running. Run `weft start` first.");
  if (qr) {
    console.log(pairingQrHeading(pairing));
    console.log(qr);
  } else if (pairing.paired) {
    console.log(`A phone${pairing.phoneName ? ` (${pairing.phoneName})` : ""} is already paired${pairing.phoneConnected ? " and connected" : ""}. Run \`weft start --new-device\` to pair a different phone.`);
  } else {
    console.log("Station has no pairing code yet; its connection is still starting. Try again shortly, or check `weft status`.");
  }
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
  console.log(`\n${c.green(`Updated to Weft ${manifest.version}.`)} ${c.dim("Your ~/.weft config was left untouched.")}`);
  let handedOff = false;
  const station = readStationStatusFile();
  if (station && isPidAlive(station.pid) && station.version !== manifest.version) {
    // The new code is on disk; the newly installed CLI restarts Station (its `weft start` with
    // reason=update replaces the task and worker running the older version).
    console.log(`\nStation is running ${station.version ?? "an older version"}; restarting it on ${manifest.version}. Pairing is kept.`);
    const restarted = spawnSync(process.execPath, [join(extensionInstallDir(), "weft.mjs"), "start"], {
      stdio: "inherit", env: { ...process.env, WEFT_START_REASON: "update" },
    });
    handedOff = restarted.status === 0;
    if (!handedOff) console.log(c.yellow("Station was not restarted. Run `weft start` to restart it on the new version."));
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
    if (service.state === "NotRegistered") findings.push({ level: "warn", check: "Station autostart", detail: "Station is not installed. Run `weft start`." });
    else if (service.autostart) findings.push({ level: "ok", check: "Station autostart", detail: "Station starts when you sign in." });
    else if (process.platform === "linux") findings.push({ level: "ok", check: "Station autostart", detail: "Not available on Linux; run `weft start` after signing in." });
    else findings.push({ level: "warn", check: "Station autostart", detail: "No sign-in trigger. Run `weft start` (without --no-autostart) to add it." });
    if (service.legacyRelayTask) findings.push({ level: "warn", check: "Weft 0.2 relay task", detail: "Still registered. Run `weft start` to remove it." });
  } catch (error) {
    findings.push({ level: "warn", check: "Station autostart", detail: `Could not read the Station service: ${error.message}` });
  }
  let transport = null;
  try { transport = resolveConfiguredTransport(); }
  catch (error) { findings.push({ level: "error", check: "Transport", detail: error.message }); }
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

function usage() {
  console.log(`Usage:
  weft                              Open Control Center in its own window (same as weft ui)
  weft start [--no-autostart] [--new-device] [--foreground]
  weft stop
  weft status
  weft signin [--github] [--device-code]
  weft pair
  weft doctor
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
  weft rotate-pairing
  weft version
  weft update [--check]
  weft install [--from <dir>] [--skill <file>]
  weft clean-install [--yes]
  weft help

Station is Weft's one background process. \`weft start\` installs it as a per-user service that
starts when you sign in (Windows Task Scheduler; macOS LaunchAgent) and runs it now; crashes and
hangs restart it automatically. It hosts the Dev Tunnel itself and repairs it after sleep,
network changes or a stale tunnel. \`weft start --no-autostart\` skips the sign-in trigger.
\`weft stop\` stops Station until the next \`weft start\`, also across sign-in.
\`weft status\` shows Station, connection, sessions and phone lease. \`weft signin\` renews the
Dev Tunnels sign-in when Station reports "Sign-in required". \`weft doctor\` checks Copilot,
Station autostart and the Dev Tunnels sign-in.

Run \`weft pair\` (or open Control Center with \`weft\`) to show the pairing QR for a phone.
Your transport choice lives in ~/.weft/weft.config.json (\`weft set-transport\`); Supabase
connection details live in ~/.weft/supabase.json, seeded by the installer.
Local diagnostics default on (\`weft set-logging off|on\`); \`weft logs\` shows recent entries.

\`weft update\` refreshes the code bundles and the how-to-use skill in place and restarts Station
on the new version; it never touches ~/.weft. \`weft clean-install\` DELETES ~/.weft and the
extension code, then re-runs the installer (pass --yes to skip the confirmation).`);
}

function printStartHelp() {
  console.log(`Usage:
  weft start [--no-autostart] [--new-device] [--foreground]

Options:
  --no-autostart     Run Station now without the sign-in trigger.
  --new-device       Forget the trusted phone and show a new pairing QR.
  --rotate-pairing   Alias for --new-device.
  --foreground       Run Station in this terminal instead of the background (diagnostics).
  -h, --help         Show this help.

\`weft start\` replaces a Station from an earlier version or another installation, and removes
the separate relay task Weft 0.2 used.`);
}

// Everything above is now fully initialized — run the requested command. This call MUST stay the
// last statement in the file; see the comment on main().
await main();
