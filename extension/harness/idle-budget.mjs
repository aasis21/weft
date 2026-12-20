// SPDX-License-Identifier: Apache-2.0
//
// Idle budget (LLD section 13): Station with N connected Copilot sessions and no phone must send
// zero channel frames and stay within its memory budget. The budget applies to what Station adds
// over a bare Node.js process on this machine (a bare process alone is ~40-55 MB RSS on Windows). Sessions run as separate processes that
// dial Station's real pipe; Station runs in this process on an in-process transport.
//
//   node harness/idle-budget.mjs [--sessions 15] [--idle-ms 5000] [--rss-budget-mb 30]
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { EVENT_TYPE, STATION_STATUS, createLocalTransport, generateKeyPair } from "@aasis21/weft-shared";
import { createStation } from "../src/station/station.mjs";
import { savePhoneAccess } from "../src/station/policy.mjs";

function option(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = Number.parseInt(process.argv[index + 1], 10);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid --${name}`);
  return value;
}

const SESSIONS = option("sessions", 15);
const IDLE_MS = option("idle-ms", 5_000);
const RSS_BUDGET_BYTES = option("rss-budget-mb", 30) * 1024 * 1024;
const megabytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

// A session process: dial Station, report meta now and then, and do nothing toward the phone.
const SESSION_SCRIPT = `
const [clientUrl, address, secret, sessionId, cwd] = process.argv.slice(1);
const { connectSessionToStation } = await import(clientUrl);
const relay = { rebind() { process.send?.({ bound: true }); return Promise.resolve(); }, detach() {} };
const client = connectSessionToStation({
  identity: { sessionId, host: "cli", cwd, version: "idle-budget", title: sessionId },
  relay,
  pipeOptions: { address, readSecret: () => secret },
  onStateChange: (state) => { if (state.stationConnected) process.send?.({ connected: true }); },
});
client.start();
let tick = 0;
setInterval(() => client.updateMeta({ busy: (tick++ % 2) === 0, lastActivityAt: Date.now() }), 500);
process.on("message", async (message) => { if (message === "stop") { await client.close("harness_end"); process.exit(0); } });
`;

function bareNodeRss() {
  const result = spawnSync(process.execPath, ["--expose-gc", "-e", "globalThis.gc(); process.stdout.write(String(process.memoryUsage().rss))"], { encoding: "utf8" });
  return Number.parseInt(result.stdout, 10) || 0;
}

async function main() {
  const home = mkdtempSync(join(tmpdir(), "weft-idle-budget-"));
  const folder = join(home, "work");
  mkdirSync(folder, { recursive: true });
  savePhoneAccess({ folders: [{ path: folder, start: true, files: true }] }, { baseDir: home });
  const channelId = `idle-${randomBytes(6).toString("hex")}`;
  const transport = createLocalTransport({ channelId });
  const frames = [];
  const publish = transport.publish.bind(transport);
  transport.publish = async (event, envelope) => {
    if (event !== EVENT_TYPE.PAIR) frames.push(event);
    return publish(event, envelope);
  };
  const network = {
    kind: "local", transport,
    start: async () => transport.connect(), stop: async () => transport.close(),
    descriptor: () => ({ kind: "local", channelId }),
    status: () => ({ status: STATION_STATUS.ONLINE, detail: null, since: Date.now() }),
    onStatus: () => () => {}, check: async () => {}, setIdle() {}, signalWake() {}, acknowledgeNewEndpoint() {},
  };
  const address = process.platform === "win32" ? `\\\\.\\pipe\\weft-idle-${randomBytes(8).toString("hex")}` : join(home, "s.sock");
  const secret = randomBytes(32).toString("hex");
  const station = createStation({
    network, baseDir: home, log: () => {}, identity: { channelId, keyPair: await generateKeyPair(), peerPublicKeyB64: null },
    deviceId: "idle-budget", deviceName: "Idle budget", pipeAddress: address, pipeSecret: secret,
    sessionsApi: { readSession: async () => null, listSessions: async () => [] },
    clipboardApi: { supported: false }, keepAwakeApi: { supported: false },
    telemetryApi: { collectDeviceSnapshot: async () => ({}) },
    terminalHostFactory: () => ({ supported: false, initialize: async () => {}, handle: async () => {}, disconnectPhone() {}, stop: async () => {} }),
  });
  await network.start();
  await station.start();

  const clientUrl = new URL("../src/session/stationClient.mjs", import.meta.url).href;
  const children = [];
  let connected = 0;
  let bound = 0;
  for (let index = 0; index < SESSIONS; index += 1) {
    const child = spawn(process.execPath, ["--input-type=module", "-e", SESSION_SCRIPT, clientUrl, address, secret, `idle-${index}`, folder], {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    child.on("message", (message) => {
      if (message?.connected) connected += 1;
      if (message?.bound) bound += 1;
    });
    children.push(child);
  }
  try {
    const deadline = Date.now() + 20_000;
    while (station.status().sessionList.length < SESSIONS && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(station.status().sessionList.length, SESSIONS, "every session connected to Station");
    globalThis.gc?.();
    const before = process.memoryUsage().rss;
    const framesBefore = frames.length;
    await new Promise((resolve) => setTimeout(resolve, IDLE_MS));
    globalThis.gc?.();
    const rss = process.memoryUsage().rss;
    const baseline = bareNodeRss();
    const report = {
      sessions: SESSIONS,
      idleMs: IDLE_MS,
      channelFrames: frames.length - framesBefore,
      totalChannelFrames: frames.length,
      sessionsBoundToPhone: bound,
      stationRss: megabytes(rss),
      bareNodeRss: megabytes(baseline),
      stationOverBareNode: megabytes(Math.max(0, rss - baseline)),
      stationRssGrowthWhileIdle: megabytes(Math.max(0, rss - before)),
      heapUsed: megabytes(process.memoryUsage().heapUsed),
      rssBudget: megabytes(RSS_BUDGET_BYTES),
    };
    console.log(JSON.stringify(report, null, 2));
    assert.equal(frames.length, 0, "no channel frames without a phone");
    assert.equal(bound, 0, "no session binds to the phone without one");
    if (rss - baseline > RSS_BUDGET_BYTES) {
      console.warn(`Station uses ${megabytes(rss - baseline)} over a bare Node.js process, above the ${megabytes(RSS_BUDGET_BYTES)} budget.`);
      process.exitCode = 1;
    }
  } finally {
    for (const child of children) child.send?.("stop");
    await Promise.all(children.map((child) => new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill(); resolve(); }, 3_000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
    })));
    await station.stop();
    await network.stop();
    rmSync(home, { recursive: true, force: true });
  }
}

await main();
