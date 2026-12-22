// SPDX-License-Identifier: Apache-2.0
// copilotHealth: recognize "Copilot loaded no extensions" from its logs, close a failed launch's
// console, and the `weft doctor` checks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkCopilotSetup, closeLaunchedConsole, diagnoseCopilotLaunch, diagnoseLaunchedCopilot, findExtensionFailure,
  findLaunchedConsole, launchMarkerOf,
} from "../src/copilotHealth.mjs";

// Copied from real Copilot CLI 1.0.129 process logs (paths shortened): the debug-level
// reconciliation warning, and the loader error every default-level log has.
const RECONCILIATION_LINE = String.raw`2026-12-19T16:56:32.700Z [WARNING] [rust:protocol_execution::jsonrpc::engine::extension_host_policy] Deferred extension host reconciliation failed {"error":"Incomplete plugin manifest discovery in C:\\Program Files\\WindowsApps\\X\\wt-agent-hooks: Failed to parse plugin manifest for \"wt-agent-hooks\" at \"C:\\Program Files\\WindowsApps\\X\\plugin.json\": Access is denied. (os error 5)"}`;
const LOADER_LINE = String.raw`2026-12-19T16:42:41.611Z [ERROR] [rust:rt_customization_loader::loader] Failed to parse plugin manifest for "wt-agent-hooks" at "C:\Program Files\WindowsApps\X\plugin.json": Access is denied. (os error 5)`;
const SKILL_WARNING = String.raw`2026-12-19T16:56:31.085Z [WARNING] [rust:copilot_runtime::shared_api::skills] Skill load warning: Failed to parse plugin manifest at "C:\Program Files\WindowsApps\X\plugin.json": Access is denied. (os error 5)`;
const MARKER = "weft-launch-72340-546a3f24-4a98-4143-8c7a-4bd7e49db932.cmd";

function copilotHome(t) {
  const home = mkdtempSync(join(tmpdir(), "weft-copilot-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, "logs"));
  return home;
}

function writeLog(home, name, text, modifiedAt) {
  const file = join(home, "logs", name);
  writeFileSync(file, text);
  utimesSync(file, modifiedAt / 1000, modifiedAt / 1000);
}

test("Copilot's extension-loading failure names the unreadable plugin at any log level", () => {
  assert.deepEqual(findExtensionFailure(`noise\n${RECONCILIATION_LINE}\nmore`), { plugin: "wt-agent-hooks" });
  assert.deepEqual(findExtensionFailure(`[LOG] start\n${LOADER_LINE}\n`), { plugin: "wt-agent-hooks" });
  assert.deepEqual(findExtensionFailure("Deferred extension host reconciliation failed {}"), { plugin: null });
  assert.equal(findExtensionFailure(SKILL_WARNING), null, "a skills-loader warning alone is not the failure");
});

test("a launch is diagnosed only from Copilot processes started since it was dispatched", (t) => {
  const home = copilotHome(t);
  const dispatchedAt = Date.now() - 60_000;
  writeLog(home, `process-${dispatchedAt - 3_600_000}-11.log`, RECONCILIATION_LINE, dispatchedAt - 3_600_000);
  writeLog(home, `process-${dispatchedAt - 86_400_000}-12.log`, RECONCILIATION_LINE, dispatchedAt + 30_000);
  assert.equal(diagnoseCopilotLaunch({ since: dispatchedAt, home }), null,
    "an older failure, even in a long-running session's log still being written, says nothing about this launch");
  writeLog(home, `process-${dispatchedAt + 1_000}-13.log`, "[LOG] started\n", dispatchedAt + 1_000);
  assert.equal(diagnoseCopilotLaunch({ since: dispatchedAt, home }), null);
  writeLog(home, `process-${dispatchedAt + 2_000}-14.log`, LOADER_LINE, dispatchedAt + 2_000);
  const finding = diagnoseCopilotLaunch({ since: dispatchedAt, home });
  assert.equal(finding.reason, "launch-failed", "uses an existing protocol reason older phones understand");
  assert.equal(finding.cause, "extensions-unavailable");
  assert.equal(finding.plugin, "wt-agent-hooks");
  assert.match(finding.message, /"wt-agent-hooks"/);
  assert.doesNotMatch(finding.message, /WindowsApps|Program Files/, "no file paths reach the phone");
});

test("Station's launch diagnosis reads logs asynchronously and explains an exit only once Copilot is gone", async (t) => {
  const home = copilotHome(t);
  const dispatchedAt = Date.now() - 60_000;
  // Copied from a real Copilot CLI 1.0.129 log that closed 9 s after a phone resume.
  writeLog(home, `process-${dispatchedAt + 2_000}-62184.log`, [
    String.raw`2026-12-22T19:46:18.353Z [ERROR] [rust:copilot_runtime::protocol::jsonrpc::method_invoker] failed to roll back session telemetry preparation {"error":"Standalone managed telemetry preparation failed: SDK connection closed"}`,
    String.raw`2026-12-22T19:46:18.359Z [ERROR] [shutdown] Failed dispose: cliRuntimeCompleteShutdown (53ms): Error: SDK stop: Shared cleanup and SDK close: Runtime host close: runtime host connection close failed: runtime host shutdown failed: stop failed: RPC error -32000: SERVER_SHUTTING_DOWN`,
  ].join("\n"), dispatchedAt + 11_000);
  assert.equal(await diagnoseLaunchedCopilot({ since: dispatchedAt, home }), null, "a running Copilot is not judged by shutdown lines");
  const shutdown = await diagnoseLaunchedCopilot({ since: dispatchedAt, home, exited: true });
  assert.equal(shutdown.cause, "copilot-shutdown");
  assert.doesNotMatch(shutdown.message, /SERVER_SHUTTING_DOWN|rust:|\\/, "no log text reaches the phone");

  writeLog(home, `process-${dispatchedAt + 1_000}-7.log`,
    "Error: Session 732decd3 is in use by another Copilot process. Resuming it here would interleave both processes' writes.", dispatchedAt + 1_000);
  assert.equal((await diagnoseLaunchedCopilot({ since: dispatchedAt, home, exited: true })).cause, "session-in-use");

  writeLog(home, `process-${dispatchedAt + 3_000}-8.log`, LOADER_LINE, dispatchedAt + 3_000);
  assert.equal((await diagnoseLaunchedCopilot({ since: dispatchedAt, home })).cause, "extensions-unavailable",
    "the extension failure is found while Copilot still runs");
  assert.equal(await diagnoseLaunchedCopilot({ since: dispatchedAt, home: join(home, "missing") }), null);
});

test("finding a launched console runs one asynchronous query for that marker only", async () => {
  const scripts = [];
  const exec = async (_command, args) => {
    scripts.push(Buffer.from(args.at(-1), "base64").toString("utf16le"));
    return { stdout: "120 345\r\n" };
  };
  assert.deepEqual(await findLaunchedConsole(MARKER, { platform: "win32", exec }), { consolePid: 120, copilotPid: 345 });
  assert.match(scripts[0], new RegExp(MARKER.replaceAll(".", "\\.")));
  assert.match(scripts[0], /conhost\.exe/, "the console host is not Copilot");
  assert.deepEqual(await findLaunchedConsole(MARKER, { platform: "win32", exec: async () => ({ stdout: "0 0" }) }),
    { consolePid: 0, copilotPid: 0 });
  assert.equal(await findLaunchedConsole(MARKER, { platform: "win32", exec: async () => { throw new Error("timeout"); } }), null);
  assert.equal(await findLaunchedConsole("x'; Remove-Item C:\\ #", { platform: "win32", exec }), null);
  assert.equal(await findLaunchedConsole(MARKER, { platform: "darwin", exec }), null);
  assert.equal(scripts.length, 1);
});

test("only a Weft launch script name is accepted as a launch marker", () => {
  assert.equal(launchMarkerOf(`C:\\Temp\\${MARKER}`), MARKER);
  assert.equal(launchMarkerOf(`/tmp/${MARKER.replace(".cmd", ".sh")}`), MARKER.replace(".cmd", ".sh"));
  assert.equal(launchMarkerOf("C:\\Temp\\other.cmd"), null);
  assert.equal(launchMarkerOf(null), null);
});

test("closing a launched console runs one bounded query for that marker only", async () => {
  const calls = [];
  const exec = async (command, args) => {
    calls.push({ command, script: Buffer.from(args.at(-1), "base64").toString("utf16le") });
    return { stdout: "7\r\n" };
  };
  assert.deepEqual(await closeLaunchedConsole(MARKER, { platform: "win32", exec }), { ok: true, stopped: 7 });
  assert.equal(calls[0].command, "powershell.exe");
  assert.match(calls[0].script, new RegExp(MARKER.replaceAll(".", "\\.")));
  assert.match(calls[0].script, /\.broker\.cmd/, "the already-exited broker is never targeted");
  assert.deepEqual(await closeLaunchedConsole("x'; Remove-Item C:\\ #", { platform: "win32", exec }),
    { ok: false, reason: "no-launch-marker" }, "anything but a launch marker never reaches PowerShell");
  assert.deepEqual(await closeLaunchedConsole(MARKER, { platform: "linux", exec }), { ok: false, reason: "unsupported-platform" });
  assert.equal(calls.length, 1);
  assert.deepEqual(await closeLaunchedConsole(MARKER, { platform: "win32", exec: async () => ({ stdout: "0" }) }),
    { ok: false, reason: "not-found" });
});

test("weft doctor flags turned-off extensions, Windows app folder plugins and recent failures", (t) => {
  const home = copilotHome(t);
  writeFileSync(join(home, "settings.json"), JSON.stringify({
    extensions: { enabled: false },
    enabledPlugins: { "wt-agent-hooks@wt-local": true, "other@market": true, "off@wt-local": false },
    extraKnownMarketplaces: {
      "wt-local": { source: { source: "directory", path: "C:\\Program Files\\WindowsApps\\Pkg\\copilot" } },
      market: { source: { source: "github", repo: "o/r" } },
    },
  }));
  writeLog(home, `process-${Date.now() - 60_000}-1.log`, RECONCILIATION_LINE, Date.now() - 60_000);
  const findings = checkCopilotSetup({ home });
  const byCheck = (check) => findings.filter((finding) => finding.check === check);
  assert.equal(byCheck("Copilot extensions")[0].level, "error");
  const plugins = byCheck("Copilot plugins");
  assert.equal(plugins.length, 1, "only the enabled plugin from a Windows app folder is flagged");
  assert.match(plugins[0].detail, /"wt-agent-hooks"/);
  assert.equal(byCheck("Recent Copilot starts")[0].level, "error");
});

test("weft doctor reports a healthy setup as OK", (t) => {
  const home = copilotHome(t);
  writeFileSync(join(home, "settings.json"), JSON.stringify({ experimental: true, enabledPlugins: {} }));
  const extensionDir = join(home, "weft");
  mkdirSync(extensionDir);
  writeFileSync(join(extensionDir, "extension.mjs"), "");
  const findings = checkCopilotSetup({ home, extensionDir });
  assert.deepEqual(findings.map((finding) => finding.level), ["ok", "ok", "ok"]);
});
