// SPDX-License-Identifier: Apache-2.0
// The local management API behind Control Center: settings, folders and phone access, Station's
// live status (status file) and one-shot Station requests (pairing, traffic, reload).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createManagement, withManagementLock } from "../src/management.mjs";
import { saveTransportConfig } from "../src/transportConfig.mjs";
import { loadPhoneAccess } from "../src/station/policy.mjs";
import { shortcutScript, installControlCenterShortcut } from "../src/controlCenterShortcut.mjs";

async function home(t) {
  const dir = await mkdtemp(join(tmpdir(), "weft-management-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function managerFor(baseDir, overrides = {}) {
  const calls = [];
  const lifecycle = {
    start: async () => { calls.push("start"); return { state: "Running", outcome: "started" }; },
    stop: async () => { calls.push("stop"); return { state: "Stopped", wasRunning: true }; },
    read: async () => ({ state: "Ready", autostart: true, taskName: "Weft-station-test" }),
  };
  const manager = createManagement({
    baseDir, platform: "win32", lifecycle, readStatus: () => null, control: async () => null,
    authentication: async () => ({ state: "signed-in", provider: "GitHub", account: "me", checkedAt: Date.now() }),
    ...overrides,
  });
  return { manager, calls };
}

test("settings are validated, keep unrelated keys and detect concurrent edits", async (t) => {
  const baseDir = await home(t);
  await writeFile(join(baseDir, "weft.config.json"), JSON.stringify({ custom: "preserved" }));
  const { manager } = managerFor(baseDir);
  await manager.execute("settings.save", { deviceName: "Laptop", loggingEnabled: false });
  const config = JSON.parse(await readFile(join(baseDir, "weft.config.json"), "utf8"));
  assert.equal(config.custom, "preserved");
  assert.equal(config.deviceName, "Laptop");
  await assert.rejects(manager.execute("settings.save", { permissionMode: "allow-all" }), { code: "invalid-input" });
  await assert.rejects(manager.execute("settings.save", { transport: { kind: "devtunnel" } }), { code: "confirmation-required" });
  await manager.execute("settings.save", { transport: { kind: "devtunnel" }, confirmed: true });
  assert.equal(manager.settings().transport.kind, "devtunnel");
  const snapshot = await manager.state();
  await manager.execute("settings.save", { deviceName: "Changed through CLI" });
  await assert.rejects(manager.execute("settings.save", { deviceName: "Stale edit", expectedRevision: snapshot.settingsRevision }),
    { code: "settings-conflict" });
});

test("folder actions edit the phone access folders by name or path and never touch the folder itself", async (t) => {
  const baseDir = await home(t);
  const one = join(baseDir, "one");
  const two = join(baseDir, "two");
  await mkdir(one);
  await mkdir(two);
  await writeFile(join(one, "saved.txt"), "source");
  const { manager } = managerFor(baseDir);
  const added = await manager.execute("access.folder.add", { path: one, makeDefault: true }, { trustedCli: true });
  assert.deepEqual([added.name, added.isDefault, added.start, added.files], ["one", true, true, true], "name defaults to the folder name; start and files on");
  await assert.rejects(manager.execute("access.folder.add", { path: two, name: "Two" }), { code: "confirmation-required" }, "sharing files needs confirmation outside the CLI");
  await manager.execute("access.folder.add", { path: two, name: "Two", start: false, files: false });
  await assert.rejects(manager.execute("access.folder.add", { path: two, name: "one", files: false }), /already named one/);
  assert.deepEqual(manager.startFolders().map((folder) => [folder.name, folder.isDefault]), [["one", true]]);
  await manager.execute("access.folder.default", { folder: two });
  assert.deepEqual(loadPhoneAccess({ baseDir }).folders.map((folder) => [folder.name, folder.default === true]), [["one", false], ["Two", true]]);
  await assert.rejects(manager.execute("access.folder.remove", { folder: "Two" }), /Confirm/);
  await manager.execute("access.folder.remove", { folder: "Two", confirmed: true });
  assert.deepEqual(loadPhoneAccess({ baseDir }).folders.map((folder) => folder.name), ["one"]);
  await assert.rejects(manager.execute("access.folder.default", { folder: "missing" }), { code: "unknown-folder" });
  assert.equal(await readFile(join(one, "saved.txt"), "utf8"), "source");
  await assert.rejects(manager.execute("access.folder.add", { path: "relative" }), /absolute/);
  await assert.rejects(manager.execute("access.folder.add", { path: join(baseDir, "missing") }, { trustedCli: true }), /not an existing directory/);
  await assert.rejects(manager.execute("shell", { command: "unsafe" }), /not supported/);
});

test("saving phone access confirms wider access, rejects invalid policy and stale edits", async (t) => {
  const baseDir = await home(t);
  const folder = join(baseDir, "work");
  await mkdir(folder);
  const { manager } = managerFor(baseDir);
  const base = { folders: [{ path: folder, start: true }], terminal: false, launchPermissionMode: "ask" };
  await manager.execute("access.save", { phoneAccess: base });
  for (const wider of [{ ...base, terminal: true }, { ...base, launchPermissionMode: "allow-all" }, { ...base, folders: [{ path: folder, start: true, files: true }] }]) {
    await assert.rejects(manager.execute("access.save", { phoneAccess: wider }), { code: "confirmation-required" });
  }
  const saved = await manager.execute("access.save", { phoneAccess: { ...base, terminal: true }, confirmed: true });
  assert.equal(saved.phoneAccess.terminal, true);
  await assert.rejects(manager.execute("access.save", { phoneAccess: { folders: [{ path: "relative" }] } }), { code: "invalid-policy" });
  const state = await manager.state();
  await manager.execute("session.hide", { sessionId: "abc" });
  await assert.rejects(manager.execute("access.save", { phoneAccess: base, expectedRevision: state.phoneAccessRevision }), { code: "settings-conflict" });
  assert.deepEqual(loadPhoneAccess({ baseDir }).hidden, ["abc"]);
  await manager.execute("session.show", { sessionId: "abc" });
  assert.deepEqual([loadPhoneAccess({ baseDir }).pinned, loadPhoneAccess({ baseDir }).hidden], [["abc"], []]);
});

test("status comes from Station's status file while its process runs, never from guesses", async (t) => {
  const baseDir = await home(t);
  let status = null;
  const { manager } = managerFor(baseDir, { readStatus: () => status });
  const stopped = await manager.state();
  assert.equal(stopped.station.state, "stopped");
  assert.equal(stopped.station.service.autostart, true);
  assert.deepEqual(stopped.sessions, []);
  assert.ok(stopped.warnings.some((warning) => /No folders/.test(warning)));

  status = {
    status: "online", detail: null, since: 1, pid: process.pid, version: "0.3.0", startedAt: 1, updatedAt: 2,
    transport: { kind: "devtunnel", state: "online", url: "https://abc.devtunnels.ms/path" },
    sessions: { visible: 1, hidden: 1 },
    sessionList: [{ sessionId: "s1", title: "One", cwd: "C:\\x", host: "cli", visible: true }],
    phone: { connected: true, name: "Phone", lastSeenAt: 3 }, lease: { active: true, until: 4 },
  };
  const running = await manager.state();
  assert.equal(running.station.state, "running");
  assert.equal(running.station.status, "online");
  assert.equal(running.connection.endpoint, "https://abc.devtunnels.ms");
  assert.equal(running.sessions[0].sessionId, "s1");
  assert.equal(running.station.phone.connected, true);

  status = { ...status, pid: 2147483646 };
  assert.equal((await manager.state()).station.state, "stopped", "a status file of a dead process is ignored");
});

test("pairing, traffic and reloads are answered by the running Station", async (t) => {
  const baseDir = await home(t);
  const asked = [];
  let answers = {};
  const { manager } = managerFor(baseDir, {
    control: async (command, payload) => {
      asked.push([command, payload]);
      return answers[command] ?? null;
    },
  });
  assert.equal((await manager.pairing()).state, "stopped");
  answers = {
    pairing: { paired: false, reason: "pair", payload: { v: 2, channelId: "chan", pub: "cHVi", transport: { kind: "local" }, token: "t", expiresAt: Date.now() + 60_000 } },
    traffic: { entries: [{ id: 1, at: Date.now(), lastAt: Date.now(), direction: "in", key: "station:ping", count: 2, result: "received" }] },
    "sessions.reload": { requested: 2, current: 1 },
  };
  const pairing = await manager.pairing();
  assert.equal(pairing.state, "running");
  assert.equal(pairing.reason, "pair");
  assert.match(pairing.qr, /^data:image\/png;base64,/);
  assert.ok(pairing.code);
  // A trusted phone gets a QR only to learn a new address.
  answers.pairing = { ...answers.pairing, paired: true, reason: "new-address" };
  assert.equal((await manager.pairing()).reason, "new-address");
  answers.pairing = { ...answers.pairing, reason: null, payload: null };
  assert.deepEqual([(await manager.pairing()).qr, (await manager.pairing()).reason], [null, null]);
  const traffic = await manager.traffic();
  assert.equal(traffic.summary.received, 2);
  assert.equal(traffic.sources[0].state, "reporting");
  await assert.rejects(manager.execute("sessions.reloadAll", {}), /Confirm/);
  const reload = await manager.execute("sessions.reloadAll", { confirmed: true, installedVersion: "0.3.0" });
  assert.match(reload.message, /2 sessions will reload Weft once idle; 1 session already run/);
  assert.deepEqual(asked.at(-1), ["sessions.reload", { installedVersion: "0.3.0" }]);
});

test("Station lifecycle actions need a transport and confirmation for disruptive changes", async (t) => {
  const baseDir = await home(t);
  const { manager, calls } = managerFor(baseDir);
  await assert.rejects(manager.execute("station.start", {}), { code: "transport-required" });
  saveTransportConfig({ kind: "devtunnel" }, { baseDir });
  await manager.execute("station.start", { reason: "control-center" });
  await assert.rejects(manager.execute("station.stop", {}), /Confirm/);
  await manager.execute("station.restart", { confirmed: true });
  await manager.execute("station.stop", { confirmed: true });
  assert.deepEqual(calls, ["start", "stop", "start", "stop"]);
  await assert.rejects(manager.execute("pairing.rotate", { confirmed: true }), { code: "invalid-action" });
  await manager.execute("pairing.replace", { confirmed: true });
  assert.deepEqual(calls.slice(4), ["stop", "start"], "a new phone gets a restarted Station, never a stale QR");
});

test("starting a session from Control Center launches Copilot in a start folder", async (t) => {
  const baseDir = await home(t);
  const folder = join(baseDir, "work");
  await mkdir(folder);
  const launches = [];
  const { manager } = managerFor(baseDir, { launchSession: async (options) => { launches.push(options); return { ok: true }; } });
  await manager.execute("access.folder.add", { path: folder, files: false });
  await assert.rejects(manager.execute("session.start", { folderName: "work", mode: "allow-all" }), { code: "confirmation-required" });
  await assert.rejects(manager.execute("session.start", { folderName: "work", mode: "default" }), { code: "invalid-input" });
  await manager.execute("session.start", { folderName: "work", name: "Fix", mode: "allow-all", confirmed: true });
  assert.equal(launches[0].cwd, folder);
  assert.equal(launches[0].name, "Fix");
  assert.equal(launches[0].mode, "allow-all");
  assert.match(launches[0].launchToken, /^[A-Za-z0-9_-]{32}$/);
  await manager.execute("session.start", { folderName: "work" });
  assert.equal(launches[1].mode, "ask");
  await assert.rejects(manager.execute("session.start", { folderName: "other" }), { code: "unknown-folder" });
});

test("interrupted management ownership is explicit and is not automatically deleted", async (t) => {
  const baseDir = await home(t);
  await writeFile(join(baseDir, "management.lock"), JSON.stringify({ pid: 2147483647, token: "old" }));
  await assert.rejects(withManagementLock(baseDir, async () => {}), /stale lock/);
  assert.ok(await readFile(join(baseDir, "management.lock")));
});

test("shortcut targets the installed CLI, quotes paths, and guards unrelated links", () => {
  const script = shortcutScript({ installDir: "C:\\Weft's Install", directory: "C:\\Test Desktop" });
  assert.match(script, /Weft''s Install/);
  assert.match(script, /unrelated shortcut/);
  assert.match(script, /weft\.cmd/);
  assert.ok(!script.includes("/open/"));
  assert.match(shortcutScript({ installDir: "C:\\Weft", directory: "C:\\Test", remove: true }), /Remove-Item -LiteralPath/);
});

test("native Windows shortcut is created in an isolated folder and refuses unrelated ownership", {
  skip: process.platform !== "win32" || process.env.WEFT_NATIVE_CONTROL_TEST !== "1",
}, async (t) => {
  const baseDir = await home(t);
  await writeFile(join(baseDir, "weft.cmd"), "@echo off\r\n");
  await installControlCenterShortcut({ installDir: baseDir, directory: baseDir });
  const script = `$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${join(baseDir, "Weft Control Center.lnk").replaceAll("'", "''")}'); $s.Arguments; $s.TargetPath`;
  const { stdout } = await promisify(execFile)("powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]);
  assert.ok(stdout.includes("weft.cmd"));
  assert.ok(stdout.includes(" ui"));
  await assert.rejects(installControlCenterShortcut({ installDir: join(baseDir, "other"), directory: baseDir }));
});

test("packaged installation creates a branded shortcut with no checkout asset dependency", {
  skip: process.platform !== "win32" || process.env.WEFT_NATIVE_CONTROL_TEST !== "1",
}, async (t) => {
  const baseDir = await home(t);
  const dist = fileURLToPath(new URL("../dist/", import.meta.url));
  const cli = join(dist, "weft.mjs");
  const skill = fileURLToPath(new URL("../../mobile/public/weft-skill.md", import.meta.url));
  const installDir = join(baseDir, "code");
  await promisify(execFile)(process.execPath, [cli, "install", "--from", dist, "--skill", skill], {
    env: { ...process.env, WEFT_INSTALL_DIR: installDir, WEFT_SKILL_DIR: join(baseDir, "skill"), WEFT_SHORTCUT_DIR: baseDir },
  });
  const ico = await readFile(join(installDir, "weft-control-center.ico"));
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.subarray(22, 30).toString("hex"), "89504e470d0a1a0a");
  const script = `$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${join(baseDir, "Weft Control Center.lnk").replaceAll("'", "''")}'); $s.Arguments; $s.IconLocation`;
  const { stdout } = await promisify(execFile)("powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]);
  assert.ok(stdout.includes(join(installDir, "weft.cmd")));
  assert.ok(stdout.includes("weft-control-center.ico"));
});
