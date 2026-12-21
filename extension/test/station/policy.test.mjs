// SPDX-License-Identifier: Apache-2.0
// Phone access policy: visibility, migration from 0.2 settings, every check and its denial, and the
// file-sharing decision a session's workspace view uses.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import {
  DEFAULT_PHONE_ACCESS,
  checkFiles,
  checkResume,
  checkStart,
  checkTerminal,
  folderSummaries,
  isSessionVisible,
  loadFileSharingPolicy,
  loadPhoneAccess,
  migrateLegacyPhoneAccess,
  migrateWeftConfig,
  normalizePhoneAccess,
  savePhoneAccess,
  setSessionVisibility,
  watchPhoneAccess,
} from "../../src/station/policy.mjs";

let home;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "weft-policy-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const policyWith = (value, platform) => normalizePhoneAccess(value, { platform });
const configFile = () => join(home, "weft.config.json");
const git = (...args) => execFileSync("git", args, { windowsHide: true, encoding: "utf8" });

// ---- visibility -------------------------------------------------------------------------------

test("a session is visible inside a folder, case-insensitively and after resolving on Windows", () => {
  const policy = policyWith({ folders: [{ path: "C:\\Src\\App", start: true }] }, "win32");
  const visible = (cwd, sessionId = "s1") => isSessionVisible(policy, { sessionId, cwd }, { platform: "win32" });
  assert.equal(visible("C:\\Src\\App"), true);
  assert.equal(visible("c:\\src\\app\\packages\\web"), true);
  assert.equal(visible("C:\\Src\\App\\..\\App\\lib"), true);
  assert.equal(visible("C:\\Src\\Application"), false, "a sibling with a shared prefix is outside");
  assert.equal(visible("C:\\Src"), false);
  assert.equal(visible(""), false);
});

test("POSIX visibility is case-sensitive", () => {
  const policy = policyWith({ folders: [{ path: "/home/me/app" }] }, "linux");
  assert.equal(isSessionVisible(policy, { sessionId: "s", cwd: "/home/me/app/x" }, { platform: "linux" }), true);
  assert.equal(isSessionVisible(policy, { sessionId: "s", cwd: "/home/me/App/x" }, { platform: "linux" }), false);
});

test("pinned sessions are visible anywhere and hidden sessions nowhere", () => {
  const folder = join(home, "work");
  const policy = policyWith({ folders: [{ path: folder }], pinned: ["pinned", "both"], hidden: ["hidden", "both"] });
  assert.equal(isSessionVisible(policy, { sessionId: "pinned", cwd: join(home, "elsewhere") }), true);
  assert.equal(isSessionVisible(policy, { sessionId: "hidden", cwd: folder }), false);
  assert.equal(isSessionVisible(policy, { sessionId: "both", cwd: folder }), false, "hidden wins over pinned");
  assert.deepEqual(policy.pinned, ["pinned"]);
});

test("/weft show and /weft hide move a session between pinned and hidden and persist it", () => {
  setSessionVisibility("abc", true, { baseDir: home });
  assert.deepEqual(loadPhoneAccess({ baseDir: home }).pinned, ["abc"]);
  setSessionVisibility("abc", false, { baseDir: home });
  const policy = loadPhoneAccess({ baseDir: home });
  assert.deepEqual([policy.pinned, policy.hidden], [[], ["abc"]]);
  assert.throws(() => setSessionVisibility("bad id", true, { baseDir: home }), /Invalid session id/);
});

// ---- load, migrate, save ----------------------------------------------------------------------

test("with nothing configured the defaults apply: no folders, terminal on, allow-all launches", () => {
  assert.deepEqual(loadPhoneAccess({ baseDir: home }), { ...DEFAULT_PHONE_ACCESS });
});

test("0.2 settings migrate once into phoneAccess and the old keys are removed", () => {
  const app = join(home, "app");
  const docs = join(home, "docs");
  writeFileSync(join(home, "projects.json"), JSON.stringify({ projects: [
    { name: "App", path: app, default: true },
    { name: "Docs", path: docs },
  ] }));
  writeFileSync(configFile(), JSON.stringify({
    transport: { kind: "devtunnel" },
    deviceName: "Laptop",
    terminal: { enabled: false },
    launch: { defaultPermissionMode: "default" },
    files: { enabled: true, roots: [{ name: "App files", path: app }, { name: "Notes", path: join(home, "notes") }], exclude: ["**/secrets/**"] },
  }));
  const policy = loadPhoneAccess({ baseDir: home });
  assert.deepEqual(policy.folders, [
    { path: app, name: "App", start: true, files: true, default: true },
    { path: docs, name: "Docs", start: true, files: false },
    { path: join(home, "notes"), name: "Notes", start: false, files: true },
  ]);
  assert.deepEqual(policy.exclude, ["**/secrets/**"]);
  assert.equal(policy.terminal, false);
  assert.equal(policy.launchPermissionMode, "ask");
  const saved = JSON.parse(readFileSync(configFile(), "utf8"));
  assert.deepEqual(Object.keys(saved).sort(), ["deviceName", "phoneAccess", "transport"]);
  assert.equal(existsSync(join(home, "projects.json")), false);
  // Later loads read phoneAccess and never migrate again.
  writeFileSync(join(home, "projects.json"), JSON.stringify({ projects: [{ name: "Late", path: join(home, "late") }] }));
  assert.equal(loadPhoneAccess({ baseDir: home }).folders.length, 3);
});

test("migrateWeftConfig renames the 0.3.2 launch mode default to ask and drops 0.2 leftovers, once", () => {
  const folder = join(home, "work");
  writeFileSync(configFile(), JSON.stringify({
    deviceName: "Laptop", pairing: { persistent: true }, terminal: { enabled: false },
    phoneAccess: { folders: [{ path: folder, start: true }], terminal: false, launchPermissionMode: "default" },
  }));
  assert.equal(loadPhoneAccess({ baseDir: home }).launchPermissionMode, "ask", "loading reads the old value as ask");
  assert.equal(JSON.parse(readFileSync(configFile(), "utf8")).phoneAccess.launchPermissionMode, "default", "loading alone does not rewrite");
  assert.equal(migrateWeftConfig({ baseDir: home }), true);
  const saved = JSON.parse(readFileSync(configFile(), "utf8"));
  assert.deepEqual(Object.keys(saved).sort(), ["deviceName", "phoneAccess"]);
  assert.equal(saved.phoneAccess.launchPermissionMode, "ask");
  assert.equal(saved.phoneAccess.terminal, false);
  assert.equal(migrateWeftConfig({ baseDir: home }), false, "idempotent");
  assert.throws(() => savePhoneAccess({ launchPermissionMode: "default" }, { baseDir: home }), { code: "invalid-policy" });
});

test("migration merges roots by path case-insensitively on Windows and ignores disabled sharing", () => {
  const migrated = migrateLegacyPhoneAccess({
    files: { enabled: false, roots: [{ name: "Repo", path: "C:\\Repo" }] },
  }, [{ name: "repo", path: "c:\\repo" }], { platform: "win32" });
  assert.equal(migrated.folders.length, 1);
  assert.equal(migrated.folders[0].start, true);
  assert.equal(migrated.folders[0].files, false);
  assert.equal(migrated.terminal, true);
  assert.equal(migrated.launchPermissionMode, "allow-all");
});

test("saving validates strictly and never overwrites the file with an invalid policy", () => {
  const folder = join(home, "work");
  savePhoneAccess({ folders: [{ path: folder, start: true }] }, { baseDir: home });
  const before = readFileSync(configFile(), "utf8");
  for (const invalid of [
    null,
    { folders: "nope" },
    { folders: [{ path: "relative" }] },
    { folders: [{ path: folder }, { path: folder }] },
    { folders: [{ path: parse(resolve(home)).root, files: true }] },
    { folders: [{ path: homedir(), files: true }] },
    { pinned: ["has space"] },
    { exclude: ["../escape"] },
    { exclude: ["dir\\file"] },
    { terminal: "yes" },
    { launchPermissionMode: "yolo" },
    { sessionsOutside: "visible" },
  ]) {
    assert.throws(() => savePhoneAccess(invalid, { baseDir: home }), { code: "invalid-policy" }, JSON.stringify(invalid));
    assert.equal(readFileSync(configFile(), "utf8"), before);
  }
});

test("a broken configuration file is reported, not silently treated as empty", () => {
  writeFileSync(configFile(), "{broken");
  assert.throws(() => loadPhoneAccess({ baseDir: home }), /not valid JSON/);
});

test("policy file edits are observed live", async () => {
  const changes = [];
  const watcher = watchPhoneAccess({ baseDir: home, debounceMs: 10, onChange: (policy) => changes.push(policy) });
  try {
    savePhoneAccess({ terminal: false }, { baseDir: home });
    const start = Date.now();
    while (!changes.length && Date.now() - start < 2000) await new Promise((r) => setTimeout(r, 10));
    assert.equal(changes.at(-1)?.terminal, false);
  } finally {
    watcher.stop();
  }
});

// ---- checks -----------------------------------------------------------------------------------

test("start needs a folder with start enabled", () => {
  const app = join(home, "app");
  const docs = join(home, "docs");
  const policy = policyWith({ folders: [{ path: app, start: true }, { path: docs, files: true }] });
  assert.deepEqual(checkStart(policy, join(app, "pkg")).ok, true);
  assert.deepEqual(checkStart(policy, docs), { ok: false, reason: "start-not-allowed" });
  assert.deepEqual(checkStart(policy, join(home, "other")), { ok: false, reason: "folder-not-allowed" });
  assert.deepEqual(checkStart(policy, "relative"), { ok: false, reason: "folder-not-allowed" });
});

test("resume needs the saved session's cwd to be visible", () => {
  const app = join(home, "app");
  const policy = policyWith({ folders: [{ path: app, start: true }], hidden: ["gone"] });
  assert.equal(checkResume(policy, { sessionId: "a", cwd: join(app, "x") }).ok, true);
  assert.deepEqual(checkResume(policy, { sessionId: "b", cwd: join(home, "else") }), { ok: false, reason: "session-hidden" });
  assert.deepEqual(checkResume(policy, { sessionId: "gone", cwd: app }), { ok: false, reason: "session-hidden" });
  assert.deepEqual(checkResume(policy, null), { ok: false, reason: "session-not-found" });
  assert.deepEqual(checkResume(policy, { sessionId: "c" }), { ok: false, reason: "session-not-found" });
});

test("files are allowed in files folders and the browsed session's cwd, minus global excludes", () => {
  const shared = join(home, "shared");
  const app = join(home, "app");
  const policy = policyWith({ folders: [{ path: shared, files: true }, { path: app, start: true }], exclude: ["**/secrets/**", "*.pem"] });
  assert.equal(checkFiles(policy, join(shared, "readme.md")).ok, true);
  assert.deepEqual(checkFiles(policy, join(app, "readme.md")), { ok: false, reason: "files-not-allowed" });
  assert.equal(checkFiles(policy, join(app, "readme.md"), { sessionRoot: app }).ok, true);
  assert.deepEqual(checkFiles(policy, join(shared, "deep", "secrets", "a.txt")), { ok: false, reason: "files-not-allowed" });
  assert.deepEqual(checkFiles(policy, join(shared, "key.pem")), { ok: false, reason: "files-not-allowed" });
  assert.equal(checkFiles(policy, join(shared, "deep", "key.pem")).ok, true, "patterns are root-relative");
  assert.deepEqual(checkFiles(policy, join(homedir(), "x"), { sessionRoot: homedir() }), { ok: false, reason: "files-not-allowed" });
});

test("terminal follows the policy switch", () => {
  assert.deepEqual(checkTerminal(policyWith({})), { ok: true });
  assert.deepEqual(checkTerminal(policyWith({ terminal: false })), { ok: false, reason: "terminal-disabled" });
});

test("folder summaries mark the default, or else the first start folder", () => {
  const a = join(home, "a");
  const b = join(home, "b");
  assert.deepEqual(folderSummaries(policyWith({ folders: [{ path: a, files: true }, { path: b, start: true }] }))
    .map((folder) => [folder.name, folder.isDefault]), [["a", false], ["b", true]]);
  assert.deepEqual(folderSummaries(policyWith({ folders: [{ path: a, start: true }, { path: b, start: true, default: true }] }))
    .map((folder) => folder.isDefault), [false, true]);
});

// ---- workspace file sharing -------------------------------------------------------------------

test("a session's own cwd is shared with its workspace view even when no folder shares files", async () => {
  const root = await realpath(home);
  const app = join(root, "app");
  mkdirSync(app);
  savePhoneAccess({ folders: [{ path: app, start: true }], exclude: ["**/*.pem"] }, { baseDir: home });
  const policy = await loadFileSharingPolicy({ baseDir: home, sessionRoot: app });
  assert.deepEqual(await policy.allows([join(app, "a.md"), join(app, "key.pem"), join(root, "other.md")]), [true, false, false]);
  await assert.rejects(loadFileSharingPolicy({ baseDir: home }), { code: "denied" });
});

test("a files folder shares only its verified registered worktrees and honors exclusions in them", async () => {
  const root = await realpath(home);
  const repo = join(root, "repo");
  const linked = join(root, "linked");
  const later = join(root, "later");
  git("init", "--quiet", repo);
  writeFileSync(join(repo, "readme.md"), "base\n");
  git("-C", repo, "add", ".");
  git("-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base");
  git("-C", repo, "worktree", "add", "--quiet", "--detach", linked);
  savePhoneAccess({ folders: [{ path: repo, files: true }], exclude: ["**/secrets/**"] }, { baseDir: home });
  const policy = await loadFileSharingPolicy({ baseDir: home });
  assert.deepEqual(await policy.allows([
    join(repo, "readme.md"), join(linked, "readme.md"), join(later, "readme.md"),
    join(linked, "secrets", "key.txt"), join(root, "linked-sibling", "file.txt"),
  ]), [true, true, false, false, false]);
  git("-C", repo, "worktree", "add", "--quiet", "--detach", later);
  assert.deepEqual(await (await loadFileSharingPolicy({ baseDir: home })).allows([join(later, "readme.md")]), [true]);
});

test("a worktree that no longer belongs to the shared repository is reported and not shared", async () => {
  const root = await realpath(home);
  const repo = join(root, "repo");
  const linked = join(root, "linked");
  git("init", "--quiet", repo);
  git("-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "base");
  git("-C", repo, "worktree", "add", "--quiet", "--detach", linked);
  savePhoneAccess({ folders: [{ path: repo, files: true }] }, { baseDir: home });
  rmSync(join(linked, ".git"));
  git("init", "--quiet", linked);
  const policy = await loadFileSharingPolicy({ baseDir: home });
  assert.deepEqual(await policy.allows([join(linked, "file.md"), join(repo, "file.md")]), [false, true]);
  assert.equal(policy.worktreeIssues.length, 1);
  assert.match(policy.worktreeIssues[0].message, /no longer belongs/);
});

test("a missing folder is reported but does not block other shared folders", async () => {
  const root = await realpath(home);
  const other = join(root, "other");
  mkdirSync(other);
  savePhoneAccess({ folders: [{ path: join(root, "missing"), files: true }, { path: other, files: true }] }, { baseDir: home });
  const policy = await loadFileSharingPolicy({ baseDir: home });
  assert.deepEqual(await policy.allows([join(other, "a.md"), join(root, "missing", "a.md")]), [true, false]);
  assert.match(policy.worktreeIssues[0].message, /missing or inaccessible/);
});

test("symbolic links can neither alias a shared folder nor escape one", async (t) => {
  const root = await realpath(home);
  const shared = join(root, "shared");
  const outside = join(root, "outside");
  mkdirSync(shared);
  mkdirSync(outside);
  try {
    symlinkSync(outside, join(shared, "escape"), process.platform === "win32" ? "junction" : "dir");
    symlinkSync(shared, join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (error.code === "EPERM") {
      t.skip("Symlinks unavailable for this account.");
      return;
    }
    throw error;
  }
  savePhoneAccess({ folders: [{ path: shared, files: true }, { path: join(root, "alias"), files: true }] }, { baseDir: home });
  const policy = await loadFileSharingPolicy({ baseDir: home });
  assert.deepEqual(await policy.allows([join(shared, "escape", "missing.txt"), join(root, "alias", "a.md"), join(shared, "a.md")]), [false, false, true]);
});

test("exclusions match glob segments and Unicode without expanding access", async () => {
  const root = await realpath(home);
  const shared = join(root, "shared");
  mkdirSync(shared);
  savePhoneAccess({ folders: [{ path: shared, files: true }], exclude: ["**/key?.pem", "exact/\u{1f600}.txt", "**/a.b"] }, { baseDir: home });
  const policy = await loadFileSharingPolicy({ baseDir: home });
  assert.deepEqual(await policy.allows([
    join(shared, "key1.pem"), join(shared, "deep", "key2.pem"),
    join(shared, "key12.pem"), join(shared, "exact", "\u{1f600}.txt"),
    join(shared, "other", "\u{1f600}.txt"), join(shared, "a.b"), join(shared, "axb"),
  ]), [false, false, true, false, true, false, true]);
});

test("a policy change invalidates a workspace view's sharing snapshot", async () => {
  const root = await realpath(home);
  const shared = join(root, "shared");
  mkdirSync(shared);
  savePhoneAccess({ folders: [{ path: shared, files: true }] }, { baseDir: home });
  const policy = await loadFileSharingPolicy({ baseDir: home });
  savePhoneAccess({ folders: [{ path: shared, files: false }] }, { baseDir: home });
  await assert.rejects(policy.allows([join(shared, "readme.md")]), { code: "changed" });
});
