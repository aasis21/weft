// SPDX-License-Identifier: Apache-2.0
// The uninstall scripts stop Station and remove its service registrations (Windows Task Scheduler
// task and the 0.2 relay task, macOS LaunchAgent) as well as the installed code.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  STATION_LAUNCH_AGENT_LABEL, legacyRelayTaskName, stationLaunchAgentPath, stationTaskName,
} from "../extension/src/station/lifecycle.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const powershellScript = readFileSync(join(root, "uninstall.ps1"), "utf8");
const shellScript = readFileSync(join(root, "uninstall.sh"), "utf8");

test("the Windows uninstaller stops Station and unregisters the Station and legacy relay tasks", () => {
  const stationPrefix = stationTaskName({ baseDir: "C:\\Users\\me\\.weft", platform: "win32" }).replace(/[0-9a-f]{16}$/, "");
  const relayPrefix = legacyRelayTaskName({ baseDir: "C:\\Users\\me\\.weft", platform: "win32" }).replace(/[0-9a-f]{16}$/, "");
  assert.ok(powershellScript.includes(`'${stationPrefix}*'`), "matches Weft-station-<hash>");
  assert.ok(powershellScript.includes(`'${relayPrefix}*'`), "matches the 0.2 Weft-relay-<hash>");
  assert.match(powershellScript, /& node \$cli off/);
  assert.match(powershellScript, /Unregister-ScheduledTask -TaskName \$task\.TaskName -TaskPath '\\' -Confirm:\$false/);
  assert.match(powershellScript, /GetCurrent\(\)\.User\.Value/, "only this user's tasks are removed");
  assert.ok(powershellScript.indexOf("$cli off") < powershellScript.indexOf("Remove-Item -Recurse"), "Station stops before its code is removed");
});

test("the Windows uninstaller is valid PowerShell", { skip: process.platform !== "win32" }, () => {
  const script = join(root, "uninstall.ps1").replaceAll("'", "''");
  const check = `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${script}',[ref]$null,[ref]$e); $e.Count`;
  const result = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", check], { encoding: "utf8" });
  assert.equal(result.stdout.trim(), "0", result.stderr);
});

test("the macOS/Linux uninstaller stops Station and removes the LaunchAgent it registered", () => {
  assert.ok(shellScript.includes(`gui/$(id -u)/${STATION_LAUNCH_AGENT_LABEL}`));
  assert.equal(stationLaunchAgentPath({ userHome: "H" }), join("H", "Library", "LaunchAgents", `${STATION_LAUNCH_AGENT_LABEL}.plist`));
  assert.ok(shellScript.includes(`plist="$HOME/Library/LaunchAgents/${STATION_LAUNCH_AGENT_LABEL}.plist"`));
  assert.match(shellScript, /node "\$dest\/weft\.mjs" off/);
});

test("the macOS/Linux uninstaller removes code and skill but keeps ~/.weft", { skip: process.platform === "win32" }, () => {
  const home = mkdtempSync(join(tmpdir(), "weft-uninstall-"));
  try {
    const dest = join(home, ".copilot", "extensions", "weft");
    const skill = join(home, ".copilot", "skills", "weft-how-to-use");
    mkdirSync(dest, { recursive: true });
    mkdirSync(skill, { recursive: true });
    mkdirSync(join(home, ".weft"));
    writeFileSync(join(home, ".weft", "weft.config.json"), "{}");
    const result = spawnSync("bash", [join(root, "uninstall.sh")], { encoding: "utf8", env: { HOME: home, PATH: "/usr/bin:/bin" } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(dest), false);
    assert.equal(existsSync(skill), false);
    assert.equal(existsSync(join(home, ".weft", "weft.config.json")), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
