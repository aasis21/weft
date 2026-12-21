// SPDX-License-Identifier: Apache-2.0
// The `weft` CLI: module structure, command dispatch and help, the name, connection, logs and
// phone access commands, Station commands that need no running Station, and `weft update` (check,
// repair, integrity rollback, native runtime migration, the post-update step). Commands run the
// real bin/weft.mjs against temporary homes and loopback release servers.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { hostname, tmpdir } from "node:os";
import path, { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { resolveVersion } from "../src/version.mjs";
import { writeStationStatusFile } from "../src/station/statusFile.mjs";
import { RELEASE_BUNDLE_NAMES, RELEASE_SKILL_NAME, releaseInstallDescriptor } from "../../scripts/release-layout.mjs";
import { NATIVE_TARGETS, nativeAssetName, nativeRuntimeDescriptor, requiredNativeFiles } from "../../scripts/native-runtime.mjs";
import { packageNativeRuntime } from "../../scripts/package-native-runtime.mjs";

const execFileAsync = promisify(execFile);
const cliPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "bin", "weft.mjs");
const currentVersion = resolveVersion();
// Stands in for the newly installed weft.mjs: records how `weft update` hands over to it.
const AFTER_UPDATE_STUB = Buffer.from(
  "import { writeFileSync } from 'node:fs';\nwriteFileSync(new URL('./after-update.json', import.meta.url), JSON.stringify(process.argv.slice(2)));\n",
);

/** Run the CLI with WEFT_HOME (and optional extra environment) set; rejects on a non-zero exit. */
// Commands such as status query the scheduled task through a cold PowerShell, which takes 25-30 s on
// the Windows ARM runners.
const CLI_TIMEOUT_MS = 90_000;

function weft(home, args, env = {}) {
  return execFileAsync(process.execPath, [cliPath, ...args], {
    env: { ...process.env, NO_COLOR: "1", WEFT_HOME: home, ...env }, timeout: CLI_TIMEOUT_MS, windowsHide: true,
  });
}

// The command dispatch must be the LAST thing the module does. A long-running command awaited at
// the top level suspends module evaluation forever, so every top-level `const` below it stays
// uninitialized (esbuild lowers them to `var`, making them silently undefined in the bundle).
/** Statements at column 0 are module top level; anything indented is inside a function body. */
function topLevelAwaitLines(source) {
  return source
    .split(/\r?\n/)
    .map((text, index) => ({ text, line: index + 1 }))
    .filter(({ text }) => /^await\s/.test(text));
}

function lastMeaningfulLine(source) {
  const lines = source.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trim();
    if (trimmed === "" || trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
    return { text: trimmed, line: i + 1 };
  }
  return null;
}

test("the CLI's only top-level await is the main() call", () => {
  const source = readFileSync(cliPath, "utf8");
  const awaits = topLevelAwaitLines(source);

  assert.equal(
    awaits.length,
    1,
    `bin/weft.mjs must have exactly one top-level await (the main() call) but found ${awaits.length}: ` +
      `${awaits.map((a) => `line ${a.line}: ${a.text}`).join(" | ")}. A long-running command awaited at ` +
      `the top level suspends module evaluation forever, leaving every const below it undefined.`,
  );
  assert.match(
    awaits[0].text,
    /^await main\(\);?$/,
    `the single top-level await should be \`await main();\`, found: ${awaits[0].text}`,
  );
});

test("the main() call is the last statement in the CLI", () => {
  const source = readFileSync(cliPath, "utf8");
  const last = lastMeaningfulLine(source);
  assert.ok(last, "bin/weft.mjs appears to be empty");
  assert.equal(
    last.text,
    "await main();",
    `\`await main();\` must be the final statement of bin/weft.mjs so the whole module is initialized ` +
      `before any command runs — found \`${last.text}\` at line ${last.line}.`,
  );
});

test("no top-level binding is declared after the main() call", () => {
  const source = readFileSync(cliPath, "utf8");
  const lines = source.split(/\r?\n/);
  const mainCall = lines.findIndex((text) => /^await main\(\);?$/.test(text.trim()));
  assert.ok(mainCall >= 0, "could not locate the main() call");

  const stragglers = lines
    .slice(mainCall + 1)
    .map((text, index) => ({ text, line: mainCall + 2 + index }))
    .filter(({ text }) => /^(const|let|var)\s/.test(text));

  assert.deepEqual(
    stragglers,
    [],
    `these top-level bindings sit after the main() call and would be undefined for any command that ` +
      `does not return: ${stragglers.map((s) => `line ${s.line}: ${s.text.trim()}`).join(" | ")}`,
  );
});

test("bare weft opens the dashboard while explicit help and UI status do not", async () => {
  const loader = `export async function load(url, context, nextLoad) {
    if (url.endsWith('/src/controlCenter.mjs')) return {
      format: 'module', shortCircuit: true,
      source: \`
        export async function openControlCenter(options) { console.log('TEST_CONTROL_CENTER_OPENED browser=' + options.browserMode); }
        export async function inspectControlCenter() { return null; }
        export async function stopControlCenter() {}
        export async function createControlCenterHost() {}
      \`
    };
    return nextLoad(url, context);
  }`;
  const registration = "import { register } from 'node:module'; register(" +
    JSON.stringify("data:text/javascript," + encodeURIComponent(loader)) + ");";
  const run = (args) => promisify(execFile)(process.execPath,
    ["--import", "data:text/javascript," + encodeURIComponent(registration), cliPath, ...args],
    { timeout: 20_000, windowsHide: true });
  for (const args of [[], ["ui"]]) {
    const { stdout } = await run(args);
    assert.match(stdout, /TEST_CONTROL_CENTER_OPENED/);
    assert.doesNotMatch(stdout, /Usage:/);
  }
  for (const args of [["help"], ["--help"], ["-h"]]) {
    const { stdout } = await run(args);
    assert.match(stdout, /Usage:/);
    assert.match(stdout, /same as weft ui/);
    assert.doesNotMatch(stdout, /TEST_CONTROL_CENTER_OPENED/);
  }
  const { stdout } = await run(["ui", "status"]);
  assert.match(stdout, /Control Center is not running/);
  assert.doesNotMatch(stdout, /TEST_CONTROL_CENTER_OPENED/);
  const browser = await run(["ui", "--browser"]);
  assert.match(browser.stdout, /TEST_CONTROL_CENTER_OPENED browser=true/);
});

test("weft logs shows and switches local diagnostics without changing other configuration or history", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "weft-cli-logging-"));
  const configPath = path.join(home, "weft.config.json");
  const historyPath = path.join(home, "session.log");
  writeFileSync(configPath, JSON.stringify({ deviceName: "kept-device", custom: { retained: true } }));
  writeFileSync(historyPath, "untouched history");
  try {
    assert.match((await weft(home, ["logs"])).stdout, /Local diagnostics: on/);
    await weft(home, ["logs", "off"]);
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(config.diagnostics.enabled, false);
    assert.equal(config.deviceName, "kept-device");
    assert.deepEqual(config.custom, { retained: true });
    assert.match((await weft(home, ["logs"])).stdout, /Local diagnostics: off/);
    await assert.rejects(weft(home, ["logs", "invalid"]), /Usage: weft logs \[on\|off\]/);
    assert.equal(JSON.parse(readFileSync(configPath, "utf8")).diagnostics.enabled, false);
    await weft(home, ["logs", "on"]);
    assert.equal(JSON.parse(readFileSync(configPath, "utf8")).diagnostics.enabled, true);
    assert.equal(readFileSync(historyPath, "utf8"), "untouched history");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

function adjacentVersion(direction) {
  const [major, minor, patch] = currentVersion
    .split("-", 1)[0]
    .split(".")
    .map((part) => Number.parseInt(part, 10) || 0);
  if (direction > 0) return `${major}.${minor}.${patch + 1}`;
  if (patch > 0) return `${major}.${minor}.${patch - 1}`;
  if (minor > 0) return `${major}.${minor - 1}.999`;
  return `${Math.max(0, major - 1)}.999.999`;
}

async function runUpdateCheck(hostedVersion) {
  const requests = [];
  const payloads = Object.fromEntries(
    [...RELEASE_BUNDLE_NAMES, RELEASE_SKILL_NAME].map((name) => [name, Buffer.from(`payload:${name}`)]),
  );
  const files = Object.fromEntries(Object.entries(payloads).map(([name, bytes]) => [
    name, { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") },
  ]));
  const server = createServer((req, res) => {
    requests.push(req.url);
    if (req.url !== "/release-manifest.json") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      schemaVersion: 1,
      version: hostedVersion,
      files,
      install: releaseInstallDescriptor(),
    }));
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));

  const root = mkdtempSync(join(tmpdir(), "weft-update-check-"));
  const installDir = join(root, "extension");
  const skillDir = join(root, "skill");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    if (hostedVersion === currentVersion) {
      mkdirSync(installDir, { recursive: true });
      mkdirSync(skillDir, { recursive: true });
      for (const name of RELEASE_BUNDLE_NAMES) writeFileSync(join(installDir, name), payloads[name]);
      writeFileSync(join(skillDir, "SKILL.md"), payloads[RELEASE_SKILL_NAME]);
      const target = `${process.platform}-${process.arch}`;
      if (NATIVE_TARGETS.includes(target)) {
        for (const name of requiredNativeFiles(target)) {
          const path = join(installDir, "node_modules", "node-pty", "prebuilds", target, name);
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, "native fixture");
        }
      }
    }
    const result = await execFileAsync(process.execPath, [cliPath, "update", "--check"], {
      env: {
        ...process.env,
        NO_COLOR: "1",
        WEFT_HOME: join(root, "home"),
        WEFT_INSTALL_BASE: `http://127.0.0.1:${address.port}`,
        WEFT_INSTALL_DIR: installDir,
        WEFT_SKILL_DIR: skillDir,
      },
      timeout: 10_000,
    });

    assert.deepEqual(requests, ["/release-manifest.json"]);
    if (hostedVersion !== currentVersion) {
      assert.equal(existsSync(installDir), false, "--check must not place or download bundles");
      assert.equal(existsSync(skillDir), false, "--check must not install the Copilot skill");
    }
    return result.stdout;
  } finally {
    await new Promise((resolveClose, rejectClose) => {
      server.close((error) => (error ? rejectClose(error) : resolveClose()));
    });
    rmSync(root, { recursive: true, force: true });
  }
}

test("weft update --check reports an up-to-date local build without installing", async () => {
  const stdout = await runUpdateCheck(currentVersion);

  assert.match(stdout, new RegExp(`Up to date\\. Weft ${currentVersion.replaceAll(".", "\\.")} is the current hosted release\\.`));
});

test("weft update --check reports an available hosted update without installing", async () => {
  const hostedVersion = adjacentVersion(1);
  const stdout = await runUpdateCheck(hostedVersion);

  assert.match(stdout, new RegExp(`Update available: ${currentVersion.replaceAll(".", "\\.")} → ${hostedVersion.replaceAll(".", "\\.")}`));
  assert.match(stdout, /Run `weft update`; it restarts Station and reloads Weft in open Copilot sessions\./);
});

test("weft update --check reports a newer local development build without installing", async () => {
  const hostedVersion = adjacentVersion(-1);
  const stdout = await runUpdateCheck(hostedVersion);

  assert.match(
    stdout,
    new RegExp(
      `Development build: local Weft ${currentVersion.replaceAll(".", "\\.")} is newer than hosted ${hostedVersion.replaceAll(".", "\\.")}\\.`,
    ),
  );
});

test("weft update --check reports same-version missing or corrupt mandatory files", async () => {
  const payloads = Object.fromEntries(
    [...RELEASE_BUNDLE_NAMES, RELEASE_SKILL_NAME].map((name) => [name, Buffer.from(`payload:${name}`)]),
  );
  const files = Object.fromEntries(Object.entries(payloads).map(([name, bytes]) => [
    name, { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") },
  ]));
  const server = createServer((req, res) => {
    if (req.url === "/release-manifest.json") {
      res.end(JSON.stringify({
        schemaVersion: 1, version: currentVersion, files, install: releaseInstallDescriptor(),
      }));
    } else res.writeHead(404).end();
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const root = mkdtempSync(join(tmpdir(), "weft-update-check-repair-"));
  const installDir = join(root, "extension");
  const skillDir = join(root, "skill");
  mkdirSync(installDir);
  mkdirSync(skillDir);
  for (const name of RELEASE_BUNDLE_NAMES) writeFileSync(join(installDir, name), payloads[name]);
  writeFileSync(join(installDir, "extension.mjs"), "corrupt");
  writeFileSync(join(skillDir, "SKILL.md"), payloads[RELEASE_SKILL_NAME]);
  try {
    const result = await execFileAsync(process.execPath, [cliPath, "update", "--check"], {
      env: {
        ...process.env, NO_COLOR: "1", WEFT_HOME: join(root, "home"),
        WEFT_INSTALL_BASE: `http://127.0.0.1:${server.address().port}`,
        WEFT_INSTALL_DIR: installDir, WEFT_SKILL_DIR: skillDir,
      },
      timeout: 10_000,
    });
    assert.match(result.stdout, /Repair required:.*extension\.mjs/);
    assert.equal(readFileSync(join(installDir, "extension.mjs"), "utf8"), "corrupt");
  } finally {
    await new Promise((resolveClose, rejectClose) => server.close((error) => error ? rejectClose(error) : resolveClose()));
    rmSync(root, { recursive: true, force: true });
  }
});

test("new updater repairs an expanded same-version bundle set left incomplete by an old updater", async () => {
  const futureBundle = "futureRuntime.mjs";
  const bundles = [...RELEASE_BUNDLE_NAMES, futureBundle];
  const root = mkdtempSync(join(tmpdir(), "weft-expanded-bundle-repair-"));
  const releaseDir = join(root, "release");
  const installDir = join(root, "extension");
  const skillDir = join(root, "skill");
  const home = join(root, "home");
  mkdirSync(releaseDir);
  mkdirSync(installDir);
  mkdirSync(skillDir);
  mkdirSync(home);
  const payloads = Object.fromEntries(
    [...bundles, RELEASE_SKILL_NAME].map((name) => [name, Buffer.from(`expanded:${name}`)]),
  );
  payloads["weft.mjs"] = AFTER_UPDATE_STUB;
  for (const name of packageNativeRuntime(releaseDir)) payloads[name] = readFileSync(join(releaseDir, name));
  const files = Object.fromEntries(Object.entries(payloads).map(([name, bytes]) => [
    name, { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") },
  ]));
  const manifest = {
    schemaVersion: 1,
    version: currentVersion,
    files,
    install: { schemaVersion: 1, bundles, skill: RELEASE_SKILL_NAME },
    nativeRuntime: nativeRuntimeDescriptor(),
  };
  const server = createServer((req, res) => {
    if (req.url === "/release-manifest.json") res.end(JSON.stringify(manifest));
    else {
      const bytes = payloads[req.url?.slice(1)];
      if (bytes) res.end(bytes);
      else res.writeHead(404).end();
    }
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  for (const name of RELEASE_BUNDLE_NAMES) writeFileSync(join(installDir, name), payloads[name]);
  writeFileSync(join(installDir, "extension.mjs"), "corrupt old transaction");
  writeFileSync(join(skillDir, "SKILL.md"), payloads[RELEASE_SKILL_NAME]);
  writeFileSync(join(home, "pairing-sentinel.json"), '{"paired":true}');
  try {
    const result = await execFileAsync(process.execPath, [cliPath, "update"], {
      env: {
        ...process.env, NO_COLOR: "1", WEFT_HOME: home,
        WEFT_INSTALL_BASE: `http://127.0.0.1:${server.address().port}`,
        WEFT_INSTALL_DIR: installDir, WEFT_SKILL_DIR: skillDir,
      },
      timeout: 30_000,
    });
    assert.match(result.stdout, new RegExp(`Updated to Weft ${currentVersion.replaceAll(".", "\\.")}`));
    assert.deepEqual(JSON.parse(readFileSync(join(installDir, "after-update.json"), "utf8")), ["__after-update", currentVersion],
      "the newly installed CLI finishes the update");
    assert.deepEqual(readFileSync(join(installDir, futureBundle)), payloads[futureBundle]);
    assert.deepEqual(readFileSync(join(installDir, "extension.mjs")), payloads["extension.mjs"]);
    assert.equal(readFileSync(join(home, "pairing-sentinel.json"), "utf8"), '{"paired":true}');
  } finally {
    await new Promise((resolveClose, rejectClose) => server.close((error) => error ? rejectClose(error) : resolveClose()));
    rmSync(root, { recursive: true, force: true });
  }
});

test("weft update keeps the complete prior release when the staged skill fails integrity", async () => {
  const bundleNames = ["extension.mjs", "weft.mjs"];
  const payloads = Object.fromEntries(bundleNames.map((name) => [name, `new:${name}`]));
  const files = Object.fromEntries(
    bundleNames.map((name) => [
      name,
      {
        sha256: createHash("sha256").update(payloads[name]).digest("hex"),
      },
    ]),
  );
  files["weft-skill.md"] = {
    sha256: createHash("sha256").update("different skill bytes").digest("hex"),
  };
  const server = createServer((req, res) => {
    if (req.url === "/release-manifest.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ schemaVersion: 1, version: currentVersion, files }));
      return;
    }
    const name = req.url?.slice(1);
    if (name && payloads[name]) {
      res.writeHead(200, { "content-type": "application/javascript" });
      res.end(payloads[name]);
      return;
    }
    if (req.url === "/weft-skill.md") {
      res.writeHead(200, { "content-type": "text/markdown" });
      res.end("new skill");
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const root = mkdtempSync(join(tmpdir(), "weft-update-rollback-"));
  const installDir = join(root, "extension");
  const skillDir = join(root, "skill");
  mkdirSync(installDir, { recursive: true });
  mkdirSync(skillDir, { recursive: true });
  for (const name of bundleNames) writeFileSync(join(installDir, name), `old:${name}`);
  writeFileSync(join(skillDir, "SKILL.md"), "old skill");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    await assert.rejects(
      execFileAsync(process.execPath, [cliPath, "update"], {
        env: {
          ...process.env,
          NO_COLOR: "1",
          WEFT_HOME: join(root, "home"),
          WEFT_INSTALL_BASE: `http://127.0.0.1:${address.port}`,
          WEFT_INSTALL_DIR: installDir,
          WEFT_SKILL_DIR: skillDir,
        },
        timeout: 10_000,
      }),
      /Integrity check failed/,
    );
    for (const name of bundleNames) {
      assert.equal(readFileSync(join(installDir, name), "utf8"), `old:${name}`);
    }
    assert.equal(readFileSync(join(skillDir, "SKILL.md"), "utf8"), "old skill");
  } finally {
    await new Promise((resolveClose, rejectClose) => {
      server.close((error) => (error ? rejectClose(error) : resolveClose()));
    });
    rmSync(root, { recursive: true, force: true });
  }
});

test("same-version update repairs a legacy JavaScript-only installation", {
  skip: !NATIVE_TARGETS.includes(`${process.platform}-${process.arch}`),
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "weft-legacy-native-repair-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const release = join(root, "release");
  const installDir = join(root, "installed");
  const skillDir = join(root, "skill");
  const home = join(root, "home");
  mkdirSync(installDir);
  mkdirSync(home);
  const bundleNames = ["extension.mjs", "weft.mjs"];
  const payloads = new Map(bundleNames.map((name) => [name, name === "weft.mjs" ? AFTER_UPDATE_STUB : Buffer.from(`same-version:${name}`)]));
  payloads.set("weft-skill.md", Buffer.from("fixture skill"));
  for (const name of packageNativeRuntime(release)) payloads.set(name, readFileSync(join(release, name)));
  for (const name of bundleNames) writeFileSync(join(installDir, name), payloads.get(name));
  writeFileSync(join(home, "pairing-sentinel"), "preserve pairing");
  const manifest = {
    schemaVersion: 1, version: resolveVersion(), nativeRuntime: nativeRuntimeDescriptor(),
    files: Object.fromEntries([...payloads].map(([name, bytes]) => [
      name, { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") },
    ])),
  };
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    if (req.url === "/release-manifest.json") {
      res.end(JSON.stringify(manifest));
    } else {
      const bytes = payloads.get(req.url?.slice(1));
      if (bytes) res.end(bytes);
      else res.writeHead(404).end();
    }
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  try {
    const target = `${process.platform}-${process.arch}`;
    assert.equal(existsSync(join(installDir, "node_modules", "node-pty")), false);
    const cliPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "bin", "weft.mjs");
    const result = await promisify(execFile)(process.execPath, [cliPath, "update"], {
      env: {
        ...process.env, NO_COLOR: "1", WEFT_HOME: home,
        WEFT_INSTALL_BASE: `http://127.0.0.1:${server.address().port}`,
        WEFT_INSTALL_DIR: installDir, WEFT_SKILL_DIR: skillDir,
      },
      timeout: 15000,
    });
    assert.match(result.stdout, /Updated to Weft/);
    assert.equal(requests.filter((url) => url.startsWith("/native-runtime-")).length, 1);
    assert.ok(requests.includes(`/${nativeAssetName(target)}`));
    for (const name of requiredNativeFiles(target)) {
      assert.ok(existsSync(join(installDir, "node_modules", "node-pty", "prebuilds", target, name)));
    }
    assert.equal(readFileSync(join(home, "pairing-sentinel"), "utf8"), "preserve pairing");
    assert.equal(existsSync(join(installDir, ".install.lock")), false);
  } finally {
    await new Promise((resolveClose, rejectClose) => server.close((error) => error ? rejectClose(error) : resolveClose()));
  }
});

describe("commands", () => {
  const scratch = mkdtempSync(join(tmpdir(), "weft-cli-scratch-"));
  after(() => rmSync(scratch, { recursive: true, force: true }));

  test("help groups the command set and hides internals and removed commands", async () => {
    const { stdout } = await weft(scratch, ["help"]);
    for (const heading of ["Station", "Phone", "Phone access", "Connection", "Logs", "Install"]) assert.match(stdout, new RegExp(`^${heading}$`, "m"));
    for (const command of ["weft on", "weft off", "weft restart", "weft run", "weft pair --new-phone", "weft name [<name>]",
      "weft access add <path>", "weft access permission <ask|allow-all>", "weft connection <devtunnel|supabase>", "weft logs <on|off>", "weft reset [--yes]"]) {
      assert.ok(stdout.includes(command), command);
    }
    assert.doesNotMatch(stdout, /weft start|weft stop|weft install|terminal attach|__after-update|set-|show-|project|rotate|clean-install/);
  });

  test("removed commands are unknown; start is only the 0.3.2 updater's entry into the post-update step", async () => {
    const home = mkdtempSync(join(tmpdir(), "weft-cli-removed-"));
    try {
      for (const command of ["stop", "set-transport", "show-name", "add-project", "list-projects", "set-permission", "rotate-pairing", "clean-install", "set-logging"]) {
        await assert.rejects(weft(home, [command]), new RegExp(`Unknown command: ${command}\\. Run \`weft help\``));
      }
      await assert.rejects(weft(home, ["start"]), /Unknown command: start\. Use `weft on`/);
      await assert.rejects(weft(home, ["start"], { WEFT_START_REASON: "manual" }), /Unknown command: start\. Use `weft on`/);
      await assert.rejects(weft(home, ["start", "--new-device"], { WEFT_START_REASON: "update" }), /Unknown command: start/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("the post-update step migrates settings and cleans up, from both the new and the 0.3.2 updater", async () => {
    for (const entry of [["__after-update", currentVersion], ["start"]]) {
      const root = mkdtempSync(join(tmpdir(), "weft-cli-after-update-"));
      const home = join(root, "home");
      const installDir = join(root, "extension");
      mkdirSync(home);
      writeFileSync(join(home, "weft.config.json"), JSON.stringify({
        pairing: { persistent: true }, phoneAccess: { folders: [], launchPermissionMode: "default" },
      }));
      const leftoverBackup = join(installDir, "node_modules", ".node-pty.123.456.backup");
      mkdirSync(leftoverBackup, { recursive: true });
      try {
        const { stdout } = await weft(home, entry, { WEFT_INSTALL_DIR: installDir, ...(entry[0] === "start" ? { WEFT_START_REASON: "update" } : {}) });
        assert.match(stdout, /Station is not running; `weft on` starts it/, entry[0]);
        assert.match(stdout, /Removed 1 leftover node-pty backup folder/);
        assert.equal(existsSync(leftoverBackup), false);
        const config = JSON.parse(readFileSync(join(home, "weft.config.json"), "utf8"));
        assert.equal(config.phoneAccess.launchPermissionMode, "ask");
        assert.equal("pairing" in config, false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
    await assert.rejects(weft(scratch, ["__after-update", "not a version"]), /Invalid post-update version/);
  });

  test("signin validates its options", async () => {
    await assert.rejects(weft(scratch, ["signin", "--bogus"]), /Usage: weft signin \[--github\] \[--device-code\]/);
  });

  test("name shows the computer name until one is set, and a stopped Station is not started", async () => {
    const home = mkdtempSync(join(tmpdir(), "weft-cli-name-"));
    try {
      assert.match((await weft(home, ["name"])).stdout, new RegExp(`Device name: ${hostname().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(the computer name`));
      assert.match((await weft(home, ["name", "Work", "laptop"])).stdout, /Device name set to "Work laptop"\./);
      assert.equal((await weft(home, ["name"])).stdout.trim(), "Device name: Work laptop");
      assert.equal(existsSync(join(home, "station-status.json")), false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("connection shows and switches the connection without starting a stopped Station", async () => {
    const home = mkdtempSync(join(tmpdir(), "weft-cli-connection-"));
    try {
      assert.match((await weft(home, ["connection"])).stdout, /no connection configured\. Run `weft connection devtunnel`/);
      const { stdout } = await weft(home, ["connection", "devtunnel"]);
      assert.match(stdout, /Connection set to devtunnel/);
      assert.match(stdout, /Run `weft pair`/);
      assert.deepEqual(JSON.parse(readFileSync(join(home, "weft.config.json"), "utf8")).transport, { kind: "devtunnel" });
      assert.match((await weft(home, ["connection", "devtunnel"])).stdout, /Connection is already devtunnel/);
      assert.match((await weft(home, ["connection"])).stdout, /Connection {2}devtunnel/);
      await assert.rejects(weft(home, ["connection", "supabase"]), /Supabase credentials not found/);
      await assert.rejects(weft(home, ["connection", "clear"]), /Usage: weft connection \[devtunnel\|supabase\]/);
      assert.equal(existsSync(join(home, "station-status.json")), false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("access shows and edits the phone access policy", async () => {
    const home = mkdtempSync(join(tmpdir(), "weft-cli-access-"));
    const folder = join(home, "my-app");
    mkdirSync(folder);
    try {
      assert.match((await weft(home, ["access"])).stdout, /None yet\. Share one with `weft access add <path>`/);
      assert.match((await weft(home, ["access", "add", folder, "--default", "--no-files"])).stdout, /Phone access: my-app \(default\) · start sessions · /);
      await weft(home, ["access", "add", folder, "--name", "App"]);
      await weft(home, ["access", "terminal", "off"]);
      await weft(home, ["access", "permission", "ask"]);
      const shown = (await weft(home, ["access"])).stdout;
      assert.match(shown, /App \(default\) {2}start sessions · browse files {2}\S/);
      assert.match(shown, /Terminal {10}off/);
      assert.match(shown, /Permission {8}ask/);
      assert.match(shown, /Other sessions {4}hidden/);
      const policy = JSON.parse(readFileSync(join(home, "weft.config.json"), "utf8")).phoneAccess;
      assert.deepEqual([policy.terminal, policy.launchPermissionMode, policy.folders[0].name, policy.folders[0].files], [false, "ask", "App", true]);
      await assert.rejects(weft(home, ["access", "permission", "default"]), /Usage:[\s\S]*weft access permission <ask\|allow-all>/);
      await assert.rejects(weft(home, ["access", "add", join(home, "missing")]), /not an existing directory/);
      await assert.rejects(weft(home, ["access", "remove", "Nope"]), /No phone access folder is named or located at Nope/);
      assert.match((await weft(home, ["access", "default", folder])).stdout, /App is now the default folder/);
      assert.match((await weft(home, ["access", "remove", "App"])).stdout, /no longer has access to App/);
      assert.deepEqual(JSON.parse(readFileSync(join(home, "weft.config.json"), "utf8")).phoneAccess.folders, []);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("status reads Connection, shown sessions and one phone line", async () => {
    const home = mkdtempSync(join(tmpdir(), "weft-cli-status-"));
    const status = (phone, lease) => writeStationStatusFile({
      status: "online", transport: { kind: "devtunnel", state: "online", url: "wss://x.devtunnels.ms" },
      sessions: { visible: 2, hidden: 1 }, phone, lease,
    }, { baseDir: home });
    try {
      status({ connected: true }, { active: true, until: Date.now() + 60_000 });
      const connected = (await weft(home, ["status"])).stdout;
      assert.match(connected, /Connection devtunnel · online/);
      assert.match(connected, /Sessions {3}2 shown · 1 hidden/);
      assert.match(connected, /Phone {6}connected · active until /);
      assert.doesNotMatch(connected, /Transport|Lease|on the phone/);
      status({ connected: false, lastSeenAt: Date.now() - 60_000 }, { active: false });
      assert.match((await weft(home, ["status"])).stdout, /Phone {6}not connected · last seen [^\n·]+\n/);
      status({ connected: true }, { active: false });
      assert.match((await weft(home, ["status"])).stdout, /Phone {6}connected · idle\n/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("pair and restart need a Station that is on", async () => {
    const home = mkdtempSync(join(tmpdir(), "weft-cli-pair-"));
    try {
      await assert.rejects(weft(home, ["pair"]), /Station is not running\. Run `weft on` first/);
      await assert.rejects(weft(home, ["pair", "--new-device"]), /Usage: weft pair \[--new-phone\]/);
      await assert.rejects(weft(home, ["restart"]), /Weft Station is off\. Run `weft on`/);
      await assert.rejects(weft(home, ["on", "--no-autostart"]), /Usage: weft on/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
