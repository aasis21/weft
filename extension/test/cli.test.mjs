// SPDX-License-Identifier: Apache-2.0
// The `weft` CLI: module structure, command dispatch, settings commands, Station command options,
// and `weft update` (check, repair, integrity rollback, native runtime migration). Commands run
// the real bin/weft.mjs against temporary homes and loopback release servers.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path, { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { resolveVersion } from "../src/version.mjs";
import { parseStartOptions } from "../src/startOptions.mjs";
import { RELEASE_BUNDLE_NAMES, RELEASE_SKILL_NAME, releaseInstallDescriptor } from "../../scripts/release-layout.mjs";
import { NATIVE_TARGETS, nativeAssetName, nativeRuntimeDescriptor, requiredNativeFiles } from "../../scripts/native-runtime.mjs";
import { packageNativeRuntime } from "../../scripts/package-native-runtime.mjs";

const execFileAsync = promisify(execFile);
const cliPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "bin", "weft.mjs");
const currentVersion = resolveVersion();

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

test("logging CLI commands persist the device switch without changing other configuration or history", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "weft-cli-logging-"));
  const configPath = path.join(home, "weft.config.json");
  const historyPath = path.join(home, "session.log");
  writeFileSync(configPath, JSON.stringify({ deviceName: "kept-device", custom: { retained: true } }));
  writeFileSync(historyPath, "untouched history");
  const run = (...args) => promisify(execFile)(process.execPath, [cliPath, ...args],
    { env: { ...process.env, WEFT_HOME: home }, timeout: 20_000, windowsHide: true });
  try {
    assert.match((await run("show-logging")).stdout, /logging: on/);
    await run("set-logging", "off");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(config.diagnostics.enabled, false);
    assert.equal(config.deviceName, "kept-device");
    assert.deepEqual(config.custom, { retained: true });
    assert.match((await run("show-logging")).stdout, /logging: off/);
    assert.match((await run("logs")).stdout, /Local diagnostics: off/);
    await assert.rejects(run("set-logging", "invalid"), /Usage: weft set-logging/);
    assert.equal(JSON.parse(readFileSync(configPath, "utf8")).diagnostics.enabled, false);
    await run("set-logging", "on");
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
  assert.match(stdout, /Run `weft update`, then restart Device Station and restart or reload Copilot \(CLI or app\)\./);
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
  const leftoverBackup = join(installDir, "node_modules", ".node-pty.123.456.backup");
  mkdirSync(join(leftoverBackup, "prebuilds"), { recursive: true });
  writeFileSync(join(leftoverBackup, "prebuilds", "pty.node"), "old native runtime");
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
    assert.equal(existsSync(leftoverBackup), false, "leftover node-pty backup folders are removed after the update");
    assert.match(result.stdout, /Removed 1 leftover node-pty backup folder/);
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
  const payloads = new Map(bundleNames.map((name) => [name, Buffer.from(`same-version:${name}`)]));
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

describe("Station commands", () => {
  test("start options accept --no-autostart, --foreground and --new-device and reject unknown flags", () => {
    assert.deepEqual(parseStartOptions(), { help: false, newDevice: false });
    assert.deepEqual(parseStartOptions(["--help"]), { help: true, newDevice: false });
    assert.deepEqual(parseStartOptions(["--no-autostart"]), { help: false, newDevice: false, noAutostart: true });
    assert.equal(parseStartOptions(["--foreground"]).foreground, true);
    assert.equal(parseStartOptions(["--rotate-pairing"]).newDevice, true);
    assert.throws(() => parseStartOptions(["--bogus"]), /Unknown option for weft start: --bogus[\s\S]*weft start --help/);
  });

  test("start help documents autostart and replacing an older Station", async () => {
    const { stdout } = await execFileAsync(process.execPath, [cliPath, "start", "--help"], { timeout: 20_000, windowsHide: true });
    assert.match(stdout, /--no-autostart/);
    assert.match(stdout, /replaces a Station from an earlier version or another installation/);
  });

  test("the 0.2 relay commands are gone and signin validates its options", async () => {
    await assert.rejects(execFileAsync(process.execPath, [cliPath, "devtunnel", "status"], { timeout: 20_000, windowsHide: true }),
      /Unknown command: devtunnel/);
    await assert.rejects(execFileAsync(process.execPath, [cliPath, "signin", "--bogus"], { timeout: 20_000, windowsHide: true }),
      /Usage: weft signin \[--github\] \[--device-code\]/);
    const { stdout } = await execFileAsync(process.execPath, [cliPath, "help"], { timeout: 20_000, windowsHide: true });
    assert.match(stdout, /weft signin/);
    assert.doesNotMatch(stdout, /weft devtunnel/);
  });

  test("set-transport writes the choice without starting Station when it is not running", async () => {
    const home = mkdtempSync(join(tmpdir(), "weft-cli-transport-"));
    try {
      const { stdout } = await execFileAsync(process.execPath, [cliPath, "set-transport", "devtunnel"],
        { env: { ...process.env, WEFT_HOME: home }, timeout: 20_000, windowsHide: true });
      assert.match(stdout, /Transport set to devtunnel/);
      assert.deepEqual(JSON.parse(readFileSync(join(home, "weft.config.json"), "utf8")).transport, { kind: "devtunnel" });
      assert.equal(existsSync(join(home, "station-status.json")), false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("launch permission mode is stored in the phone access policy, and pair needs a running Station", async () => {
    const home = mkdtempSync(join(tmpdir(), "weft-cli-permission-"));
    const run = (...argv) => execFileAsync(process.execPath, [cliPath, ...argv], { env: { ...process.env, WEFT_HOME: home }, timeout: 20_000, windowsHide: true });
    try {
      await run("set-permission", "default");
      assert.match((await run("show-permission")).stdout, /permissions: Default/);
      await run("set-permission", "allow-all");
      assert.match((await run("show-permission")).stdout, /permissions: Allow all/);
      await assert.rejects(run("set-permission", "everything"), /Usage: weft set-permission/);
      await assert.rejects(run("pair"), /Station is not running/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});