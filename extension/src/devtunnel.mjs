// SPDX-License-Identifier: Apache-2.0
// The `devtunnel` CLI helpers Station needs: find the binary, read and refresh the sign-in,
// provision the one persistent tunnel (create, port, anonymous connect), parse the public URL a
// host prints, and find or kill `devtunnel host` processes. Hosting itself, health checks and
// repair live in station/devTunnelHost.mjs. The phone only ever sees the tunnel's wss:// URL;
// access is anonymous-connect because the channel is end-to-end encrypted and the URL travels in
// the pairing QR together with the keys.
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Persisted tunnel identity: { tunnelId, relayPort, baseUrl, updatedAt }. Keeps the URL stable. */
export const DEVTUNNEL_REGISTRY_FILE = "devtunnel.json";

export const DEVTUNNEL_LOGIN_HELP =
  "Sign in to Dev Tunnels with whichever account has access:\n" +
  "    • Microsoft (work / school or personal) account:  weft signin\n" +
  "    • GitHub account:                                 weft signin --github\n" +
  "    • On a headless box / over SSH (no browser):      weft signin --device-code";

export const DEVTUNNEL_INSTALL_HELP =
  "The devtunnel CLI is not installed or did not respond.\n" +
  "  Install it:  winget install Microsoft.devtunnel   (macOS/Linux: https://aka.ms/devtunnels/download)";

const COMMAND_TIMEOUT_MS = 60_000;
const PROBE_TIMEOUT_MS = 30_000;

function shouldUseShellForCommand(command, platform = process.platform) {
  if (platform !== "win32") return false;
  return /\.(?:cmd|bat)$/i.test(command) || (!/[\\/]/.test(command) && !/\.[a-z0-9]+$/i.test(command));
}

// winget installs devtunnel.exe here without adding it to PATH until the shell restarts.
function candidateBinaries() {
  const candidates = ["devtunnel"];
  if (process.env.WEFT_DEVTUNNEL_BIN) candidates.unshift(process.env.WEFT_DEVTUNNEL_BIN);
  if (process.env.LOCALAPPDATA) {
    candidates.push(`${process.env.LOCALAPPDATA}\\Microsoft\\WinGet\\Packages\\Microsoft.devtunnel_Microsoft.Winget.Source_8wekyb3d8bbwe\\devtunnel.exe`);
  }
  return candidates;
}

async function candidateVariants(candidate) {
  if (process.platform !== "win32" || candidate !== "devtunnel") return [candidate];
  try {
    const { stdout } = await execFileAsync("where.exe", [candidate], { windowsHide: true });
    const found = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return found.length ? found.sort((a, b) => Number(!/\.exe$/i.test(a)) - Number(!/\.exe$/i.test(b))) : [candidate];
  } catch {
    return [candidate];
  }
}

// Only a working binary is cached: a cold `devtunnel --version` can take over 10 s on a busy
// laptop, so a slow probe must not be remembered as "not installed".
let cachedBinary = null;
let pendingBinary = null;

/** Locate a working `devtunnel` binary, or null. */
export async function findDevTunnelBinary() {
  if (cachedBinary) return cachedBinary;
  pendingBinary ??= (async () => {
    for (const candidate of candidateBinaries()) {
      for (const variant of await candidateVariants(candidate)) {
        try {
          if (variant !== "devtunnel" && !existsSync(variant)) continue;
          await execFileAsync(variant, ["--version"], { shell: shouldUseShellForCommand(variant), timeout: PROBE_TIMEOUT_MS, windowsHide: true });
          cachedBinary = variant;
          return cachedBinary;
        } catch {
          // Try the next candidate.
        }
      }
    }
    return null;
  })().finally(() => { pendingBinary = null; });
  return pendingBinary;
}

/** Run a `devtunnel` subcommand to completion and return its stdout. */
export async function runDevTunnel(bin, args, { timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
  const { stdout } = await execFileAsync(bin, args, {
    shell: shouldUseShellForCommand(bin), timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024,
  });
  return stdout;
}

/** Sign-in summary for Control Center and `weft doctor`. Never returns tokens. */
export async function readDevTunnelAuthentication({
  bin, findBinary = findDevTunnelBinary, execute = execFileAsync, now = Date.now,
} = {}) {
  const checkedAt = now();
  try {
    bin ??= await findBinary();
    if (!bin) return { state: "unavailable", provider: null, account: null, checkedAt, message: DEVTUNNEL_INSTALL_HELP };
    const { stdout } = await execute(bin, ["user", "show", "--json"], {
      shell: shouldUseShellForCommand(bin), timeout: 20_000, maxBuffer: 64 * 1024, windowsHide: true,
    });
    const raw = JSON.parse(stdout);
    const state = /^logged in$/i.test(raw.status ?? "") ? "signed-in"
      : /not logged|signed out|expired/i.test(raw.status ?? "") ? "signed-out" : "unavailable";
    const provider = /^github$/i.test(raw.provider ?? "") ? "GitHub"
      : /^microsoft$/i.test(raw.provider ?? "") ? "Microsoft" : null;
    const account = state === "signed-in" && typeof raw.username === "string"
      ? raw.username.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 256) : null;
    return { state, provider, account, checkedAt };
  } catch {
    return { state: "unavailable", provider: null, account: null, checkedAt,
      message: "Sign-in information could not be verified. Check `devtunnel user show` in a terminal." };
  }
}

// `devtunnel user show` exits 0 while printing "Login token expired." or "Not logged in.", so the
// output decides. Unrecognized output counts as signed in rather than prompting a signed-in user.
const SIGNED_OUT_PATTERN = /not logged in|not signed in|login token expired|token has expired|token expired|please log ?in|please sign ?in|no user is logged in/i;

/**
 * "signed-in", "signed-out", or "unavailable" when the CLI could not answer (missing, timed out
 * or crashed). Only "signed-out" means the user must sign in again.
 */
export async function readDevTunnelLoginState(bin, { run = runDevTunnel } = {}) {
  if (!bin) return "unavailable";
  let stdout;
  try {
    stdout = await run(bin, ["user", "show"], { timeoutMs: 30_000 });
  } catch (error) {
    return SIGNED_OUT_PATTERN.test(`${error?.stdout ?? ""}\n${error?.stderr ?? ""}`) ? "signed-out" : "unavailable";
  }
  const text = String(stdout ?? "").trim();
  return !text || SIGNED_OUT_PATTERN.test(text) ? "signed-out" : "signed-in";
}

/** Interactive Dev Tunnels sign-in for `weft signin` and a first `weft start`. */
export async function signInToDevTunnels(bin, {
  github = false, deviceCode = false, spawnLogin = spawn, run = runDevTunnel,
} = {}) {
  const args = ["user", "login", ...(github ? ["-g"] : []), ...(deviceCode ? ["-d"] : [])];
  await new Promise((resolve) => {
    const child = spawnLogin(bin, args, { stdio: "inherit", shell: shouldUseShellForCommand(bin) });
    child.once("error", resolve);
    child.once("exit", resolve);
  });
  // `user login` can exit 0 without signing in, so the answer comes from `user show`.
  return readDevTunnelLoginState(bin, { run });
}

/** "exists" or "missing". A tunnel this sign-in may not use counts as missing; other failures throw. */
export async function readTunnelExistence(bin, tunnelId, { run = runDevTunnel } = {}) {
  try {
    await run(bin, ["show", tunnelId]);
    return "exists";
  } catch (error) {
    const text = `${error?.message ?? ""}\n${error?.stdout ?? ""}\n${error?.stderr ?? ""}`;
    if (/\b404\b|not\s*found|does not exist|unauthorized|forbidden|\b403\b/i.test(text)) return "missing";
    throw new Error("The saved Dev Tunnel could not be checked.", { cause: error });
  }
}

export function parseTunnelPorts(output) {
  const parsed = JSON.parse(output);
  const values = Array.isArray(parsed) ? parsed
    : Array.isArray(parsed?.ports) ? parsed.ports
      : Array.isArray(parsed?.tunnelPorts) ? parsed.tunnelPorts : [];
  return values.map((value) => ({
    port: Number(value?.portNumber ?? value?.port),
    protocol: String(value?.protocol ?? "").toLowerCase(),
  })).filter(({ port }) => Number.isSafeInteger(port) && port > 0);
}

/** Leave exactly one http port mapping on the tunnel: the local relay port. */
export async function reconcileTunnelPort(bin, tunnelId, relayPort, { run = runDevTunnel } = {}) {
  const list = async () => parseTunnelPorts(await run(bin, ["port", "list", tunnelId, "--json"]));
  const isRelayMapping = ({ port, protocol }) => port === relayPort && (!protocol || protocol === "http");
  const existing = await list();
  for (const mapping of existing) {
    if (!isRelayMapping(mapping)) await run(bin, ["port", "delete", tunnelId, "-p", String(mapping.port)]);
  }
  if (!existing.some(isRelayMapping)) {
    await run(bin, ["port", "create", tunnelId, "-p", String(relayPort), "--protocol", "http"]);
  }
  const final = await list();
  if (final.length !== 1 || !isRelayMapping(final[0])) throw new Error(`devtunnel port reconciliation failed for ${tunnelId}`);
}

export async function allowAnonymousConnect(bin, tunnelId, { run = runDevTunnel } = {}) {
  try {
    await run(bin, ["access", "create", tunnelId, "--anonymous", "--scopes", "connect"]);
  } catch (error) {
    if (!/already|exists|conflict/i.test(`${error?.message ?? ""}${error?.stderr ?? ""}`)) throw error;
  }
}

/** Create a new persistent tunnel forwarding the relay port with anonymous connect. Returns its id. */
export async function createPersistentTunnel(bin, relayPort, { run = runDevTunnel } = {}) {
  const tunnelId = JSON.parse(await run(bin, ["create", "--json"])).tunnel.tunnelId;
  await run(bin, ["port", "create", tunnelId, "-p", String(relayPort), "--protocol", "http"]);
  await allowAnonymousConnect(bin, tunnelId, { run });
  return tunnelId;
}

/** The wss:// base URL for the relay port in `devtunnel host` output, or null while ambiguous. */
export function selectTunnelBaseUrl(output, relayPort) {
  const urls = [...String(output ?? "").matchAll(/https:\/\/\S+?\.devtunnels\.ms\/?/g)].map(([url]) => url.replace(/\/$/, ""));
  const matching = urls.find((url) => new URL(url).hostname.includes(`-${relayPort}.`));
  const selected = matching ?? (urls.length === 1 ? urls[0] : null);
  return selected?.replace(/^https:/, "wss:") ?? null;
}

/** Start `devtunnel host <tunnelId>` as a child of this process. */
export function spawnDevTunnelHostProcess(bin, tunnelId, { spawnProcess = spawn } = {}) {
  return spawnProcess(bin, ["host", tunnelId], {
    stdio: ["ignore", "pipe", "pipe"], shell: shouldUseShellForCommand(bin), windowsHide: true,
  });
}

/** Kill a process and its children. Best effort. */
export async function killProcessTreeByPid(pid, { platform = process.platform, execute = execFileAsync } = {}) {
  if (!pid) return;
  if (platform === "win32") {
    try { await execute("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true }); } catch { /* Already gone. */ }
    return;
  }
  try { process.kill(-pid); } catch { /* Not a process-group leader. */ }
  try { process.kill(pid); } catch { /* Already gone. */ }
}

export async function listProcessesWithCommandLines({ platform = process.platform, execute = execFileAsync } = {}) {
  if (platform === "win32") {
    const script = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress";
    const { stdout } = await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
      { maxBuffer: 16 * 1024 * 1024, windowsHide: true, timeout: 60_000 });
    if (!stdout.trim()) return [];
    const parsed = JSON.parse(stdout);
    return (Array.isArray(parsed) ? parsed : [parsed]).map((entry) => ({
      pid: Number(entry.ProcessId), ppid: Number(entry.ParentProcessId), commandLine: String(entry.CommandLine ?? ""),
    }));
  }
  const { stdout } = await execute("ps", ["-eo", "pid=,ppid=,command="], { maxBuffer: 16 * 1024 * 1024 });
  return stdout.split(/\r?\n/).map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter(Boolean).map((match) => ({ pid: Number(match[1]), ppid: Number(match[2]), commandLine: match[3] }));
}

function isDevTunnelHostCommand(commandLine) {
  const text = String(commandLine ?? "").toLowerCase();
  return /\b(?:fake-)?devtunnel(?:\.exe|\.cmd|\.mjs)?\b/.test(text) && /\shost(?:\s|$)/.test(text);
}

/**
 * `devtunnel host` processes Station must not leave running: any host of `tunnelId` other than
 * `keepPid` (a previous Station or a 0.2 relay), and any host whose parent has exited.
 */
export function selectStrayTunnelHosts(processes, { tunnelId = null, keepPid = null, platform = process.platform } = {}) {
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
  return processes.filter((entry) => {
    if (!Number.isSafeInteger(entry.pid) || entry.pid <= 0 || entry.pid === keepPid) return false;
    if (!isDevTunnelHostCommand(entry.commandLine)) return false;
    if (tunnelId && entry.commandLine.includes(tunnelId)) return true;
    return platform === "win32" ? Boolean(entry.ppid) && !byPid.has(entry.ppid) : entry.ppid === 1;
  });
}
