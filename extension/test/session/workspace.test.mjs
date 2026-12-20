// SPDX-License-Identifier: Apache-2.0
// A session's workspace view: browsing, previews, diffs, the files the session touched, and how
// the phone relay serves them. Sharing follows the phone access policy (station/policy.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, rm, symlink, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import {
  WORKSPACE_LIMITS,
  createLocalTransport, SecureChannel, generateKeyPair, deriveSessionKey, randomChannelId,
  workspaceRequest, watchRequest, ATTENTION_CAPABILITY, WORKSPACE_CAPABILITY, SESSION_FILES_CAPABILITY, interrupt, stateRequest,
} from "@aasis21/weft-shared";
import { createWorkspaceView } from "../../src/session/workspaceView.mjs";
import { createSessionFiles } from "../../src/session/sessionFiles.mjs";
import { attachRelay } from "../../src/session/phoneRelay.mjs";
import { createSessionStreamStore } from "../../src/session/streamStore.mjs";
import { savePhoneAccess } from "../../src/station/policy.mjs";

// The 0.2 "files" shape used by these scenarios, written as the equivalent phone access policy.
function saveFileSharingConfig({ enabled = false, roots = [], exclude = [] }, { baseDir }) {
  savePhoneAccess({ folders: roots.map((root) => ({ path: root.path, name: root.name, files: enabled === true })), exclude }, { baseDir });
}

async function fixture(t, options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "weft-workspace-")));
  const configBaseDir = join(root, ".weft");
  saveFileSharingConfig({ enabled: true, roots: [{ name: "Workspace", path: root }] }, { baseDir: configBaseDir });
  t.after(() => rm(root, { recursive: true, force: true }));
  const denied = new Set(), checked = [], approvals = [], events = [];
  let available = true, approve = true, primary = root, time = Date.now();
  const session = { rpc: {
    eventLog: { read: async ({ cursor, max }) => {
      const start = Number(cursor ?? 0), end = Math.min(events.length, start + max);
      return { cursorStatus: "ok", cursor: String(end), hasMore: end < events.length, events: events.slice(start, end) };
    } },
    permissions: { paths: {
      list: async () => ({ primary }),
      isPathWithinAllowedDirectories: async ({ path }) => {
        checked.push(path);
        return available ? { allowed: !denied.has(path) } : {};
      },
    } },
  } };
  let view;
  view = await createWorkspaceView({
    session, clock: () => time, configBaseDir,
    requestPermission: async (args) => {
      approvals.push(args);
      if (approve) await view.grant(args);
    },
    ...options,
  });
  t.after(() => view.close());
  let n = 0;
  const request = (value) => view.handle({ ...value, requestId: `test-${++n}` });
  const file = async (path, text) => {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), text);
    events.push({ type: "tool.execution_complete", data: {
      success: true, toolCallId: `file-${events.length}`, fileEdits: [{ path: join(root, path), kind: "create" }],
    } });
  };
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true });
  return { root, configBaseDir, session, view, request, file, git, checked, denied, approvals, events,
    policy(value) { available = value; }, approve(value) { approve = value; },
    primary(value) { primary = value; }, tick(value) { time += value; } };
}

test("keeps current-folder and session-touched listings separate, lazy and policy-filtered", async (t) => {
  const f = await fixture(t);
  f.git("init", "--quiet");
  await f.file("folder/nested.md", "# nested");
  await f.file("root.txt", "not in the listing");
  await f.file(".env", "never shared");
  await f.file(".git/private-data", "never shared");
  await f.file("restricted.md", "never shared");
  saveFileSharingConfig({ enabled: true, roots: [{ name: "Workspace", path: f.root }],
    exclude: ["restricted.md"] }, { baseDir: f.configBaseDir });
  await writeFile(join(f.root, "untouched.md"), "never shared");
  const page = await f.request({ action: "list", scope: "touched", path: "" });
  assert.deepEqual(page.entries.map((entry) => entry.path), ["folder/nested.md", "root.txt"]);
  assert.doesNotMatch(JSON.stringify(page), /not in the listing|untouched|restricted|never shared/);
  assert.equal(f.approvals.length, 1);
  assert.equal(page.scope, "touched");
  assert.equal(f.approvals[0].scope, "touched");
  await assert.rejects(f.request({ action: "list", scope: "touched", path: "folder" }), { code: "denied" });
  const current = await f.request({ action: "list", scope: "workspace", path: "" });
  assert.deepEqual(current.entries.map((entry) => entry.path), ["folder", "root.txt", "untouched.md"]);
  assert.equal(current.scope, "workspace");
  assert.equal(f.approvals.at(-1).scope, "workspace");
  assert.doesNotMatch(JSON.stringify(current), /nested.md|restricted|never shared|not in the listing/);
  const child = await f.request({ action: "list", scope: "workspace", path: "folder" });
  assert.deepEqual(child.entries.map((entry) => entry.path), ["folder/nested.md"]);
  assert.equal((await f.request({ action: "open", path: "untouched.md" })).text, "never shared");
});

test("directory pagination is bounded and rejects changed cursors", async (t) => {
  const f = await fixture(t);
  await Promise.all(Array.from({ length: 110 }, (_, n) => f.file(`${String(n).padStart(3, "0")}.txt`, "x")));
  const first = await f.request({ action: "list", path: "." });
  assert.ok(first.entries.length > 0 && first.entries.length <= 100);
  let count = first.entries.length, cursor = first.cursor;
  while (cursor) {
    const next = await f.request({ action: "list", path: ".", cursor });
    count += next.entries.length; cursor = next.cursor;
  }
  assert.equal(count, 110);
  await f.file("new.txt", "new");
  await assert.rejects(f.request({ action: "list", path: ".", cursor: first.cursor }), { code: "changed" });
});

test("listing cursors cannot be reused between the two scopes or different folders", async (t) => {
  const f = await fixture(t);
  await Promise.all(Array.from({ length: 110 }, (_, n) => f.file(`${n}.txt`, "x")));
  await f.file("folder/child.md", "child");
  const current = await f.request({ action: "list", scope: "workspace", path: "" });
  await assert.rejects(f.request({ action: "list", scope: "touched", path: "", cursor: current.cursor }), { code: "changed" });
  await assert.rejects(f.request({ action: "list", scope: "workspace", path: "folder", cursor: current.cursor }), { code: "changed" });
  const touched = await f.request({ action: "list", scope: "touched", path: "" });
  await assert.rejects(f.request({ action: "list", scope: "workspace", path: "", cursor: touched.cursor }), { code: "changed" });
});

test("all reads fail closed for permissions, policy outages, traversal and scope changes", async (t) => {
  const f = await fixture(t);
  await f.file("allowed.md", "content");
  f.approve(false);
  await assert.rejects(f.request({ action: "open", path: "allowed.md" }), { code: "denied" });
  f.approve(true);
  f.policy(false);
  await assert.rejects(f.request({ action: "list", path: "" }), { code: "unavailable" });
  f.policy(true);
  f.denied.add(join(f.root, "allowed.md"));
  await assert.rejects(f.request({ action: "open", path: "allowed.md" }), { code: "denied" });
  for (const path of ["../outside", ".git/config", ".env", "\\\\server\\file", "file:///etc/passwd"]) {
    await assert.rejects(f.request({ action: "open", path }), { code: "denied" });
  }
  if (process.platform === "win32") {
    for (const path of ["allowed.md:hidden", ".git./config", ".env."]) {
      await assert.rejects(f.request({ action: "open", path }), { code: "denied" });
    }
  }
  f.primary(join(f.root, "different"));
  await assert.rejects(f.request({ action: "list", path: "" }), { code: "changed" });
});

test("symlinks are not followed or listed as accessible files", async (t) => {
  const f = await fixture(t);
  await f.file("target.txt", "private");
  try { await symlink(join(f.root, "target.txt"), join(f.root, "link.txt")); }
  catch (error) { if (error.code === "EPERM") { t.skip("This Windows account cannot create symlinks."); return; } throw error; }
  await assert.rejects(f.request({ action: "open", path: "link.txt" }), { code: "denied" });
  assert.equal((await f.request({ action: "list", path: "" })).entries.some((entry) => entry.name === "link.txt"), false);
});

test("snapshot pages stay at one revision, handle Unicode, and expire without rereading changed text", async (t) => {
  const f = await fixture(t);
  const original = "😀 first\n".repeat(1200);
  await f.file("large.txt", original);
  const opened = await f.request({ action: "open", path: "large.txt" });
  assert.ok(opened.nextOffset !== null);
  assert.ok(Buffer.byteLength(opened.text) <= WORKSPACE_LIMITS.pageBytes);
  await f.file("large.txt", "replacement");
  let text = opened.text, next = opened.nextOffset;
  while (next !== null) {
    const page = await f.request({ action: "page", previewId: opened.previewId, offset: next });
    assert.equal(page.revision, opened.revision);
    text += page.text; next = page.nextOffset;
  }
  assert.equal(text, original);
  f.tick(WORKSPACE_LIMITS.ttlMs + 1);
  await assert.rejects(f.request({ action: "page", previewId: opened.previewId, offset: 0 }), { code: "expired" });
});

test("size, encoding, and HTML limits never silently truncate", async (t) => {
  const f = await fixture(t);
  await f.file("big.txt", "x".repeat(WORKSPACE_LIMITS.fileBytes + 1));
  await f.file("big.html", "x".repeat(WORKSPACE_LIMITS.htmlBytes + 1));
  await f.file("binary.txt", Buffer.from([0, 1, 2]));
  await f.file("nonutf8.txt", Buffer.from([255]));
  for (const path of ["big.txt", "big.html"]) await assert.rejects(f.request({ action: "open", path }), { code: "too-large" });
  for (const path of ["binary.txt", "nonutf8.txt"]) await assert.rejects(f.request({ action: "open", path }), { code: "unsupported" });
});

test("Changes pins HEAD, includes staged/unstaged/new/deleted files, and diffs without altering Git", async (t) => {
  const f = await fixture(t);
  f.git("init", "--quiet");
  await f.file("tracked.txt", "old\n"); await f.file("deleted.txt", "old\n");
  f.git("add", "."); f.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base");
  await f.file("tracked.txt", "staged\n"); f.git("add", "tracked.txt");
  await f.file("tracked.txt", "working\n"); await rm(join(f.root, "deleted.txt"));
  await f.file("new.txt", "new\n");
  const before = f.git("status", "--porcelain");
  const changes = await f.request({ action: "changes" });
  assert.ok(changes.entries.some((entry) => entry.path === "new.txt" && entry.status === "?"));
  assert.ok(changes.entries.some((entry) => entry.path === "deleted.txt" && entry.status === "D"));
  const diff = await f.request({ action: "open", path: "tracked.txt", format: "diff", base: changes.base });
  assert.match(diff.text, /\+working/); assert.match(diff.text, /-old/); assert.doesNotMatch(diff.text, /\+staged/);
  const deleted = await f.request({ action: "open", path: "deleted.txt", format: "diff", base: changes.base });
  assert.match(deleted.text, /-old/);
  assert.equal(f.git("status", "--porcelain"), before);
  assert.equal(await readFile(join(f.root, "tracked.txt"), "utf8"), "working\n");
});

test("a native permission result cannot forge an inactive request", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.view.grant({ requestId: "not-pending", action: "open", path: "file.txt" }), { code: "denied" });
});

test("native listing approval cannot switch a pending request to the other tree", async (t) => {
  let view;
  const f = await fixture(t, { requestPermission: async (args) => {
    await assert.rejects(view.grant({ ...args, scope: args.scope === "workspace" ? "touched" : "workspace" }), { code: "denied" });
    return view.grant(args);
  } });
  view = f.view;
  await f.file("report.md", "report");
  await f.request({ action: "list", scope: "workspace", path: "" });
  await f.request({ action: "list", scope: "touched", path: "" });
});

test("availability and reads do not require or invoke the experimental exclusion API", async (t) => {
  const f = await fixture(t);
  await f.file("report.md", "allowed preview");
  await f.view.checkAvailable();
  assert.equal(f.approvals.length, 0);
  let exclusionReads = 0;
  Object.defineProperty(f.session.rpc, "contentExclusion", { get() {
    exclusionReads++;
    throw new Error("The experimental API must not be consulted.");
  } });
  await f.view.checkAvailable();
  assert.deepEqual((await f.request({ action: "list", path: "" })).entries.map((entry) => entry.path), ["report.md"]);
  assert.equal((await f.request({ action: "open", path: "report.md" })).text, "allowed preview");
  assert.equal(exclusionReads, 0);
  f.denied.add(f.root);
  await assert.rejects(f.view.checkAvailable(), { code: "denied" });
  assert.equal(f.approvals.length, 2);
});

test("policy changes revoke existing snapshot pages and omit denied entries", async (t) => {
  const f = await fixture(t);
  await f.file("visible.txt", "first\n".repeat(1000));
  await f.file("denied.txt", "private");
  f.denied.add(join(f.root, "denied.txt"));
  assert.equal((await f.request({ action: "list", path: "" })).entries.some((entry) => entry.name === "denied.txt"), false);
  const opened = await f.request({ action: "open", path: "visible.txt" });
  saveFileSharingConfig({ enabled: true, roots: [{ name: "Workspace", path: f.root }],
    exclude: ["visible.txt"] }, { baseDir: f.configBaseDir });
  await assert.rejects(f.request({ action: "page", previewId: opened.previewId, offset: opened.nextOffset }), { code: "denied" });
});

test("nested workspace diffs never expose sibling repository paths", async (t) => {
  const f = await fixture(t);
  f.git("init", "--quiet");
  await f.file("scope/inside.txt", "old\n"); await f.file("scope/deleted.txt", "old\n"); await f.file("outside.txt", "old\n");
  f.git("add", "."); f.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base");
  await f.file("scope/inside.txt", "new\n"); await rm(join(f.root, "scope", "deleted.txt")); await f.file("outside.txt", "private\n");
  const primary = join(f.root, "scope");
  const session = { rpc: {
    eventLog: f.session.rpc.eventLog,
    permissions: { paths: { list: async () => ({ primary }), isPathWithinAllowedDirectories: async () => ({ allowed: true }) } },
  } };
  let view;
  view = await createWorkspaceView({ session, configBaseDir: f.configBaseDir, requestPermission: (args) => view.grant(args) });
  t.after(() => view.close());
  const changes = await view.handle({ requestId: "nested", action: "changes" });
  assert.deepEqual(changes.entries.map((entry) => entry.path), ["deleted.txt", "inside.txt"]);
  const diff = await view.handle({ requestId: "nested-open", action: "open", path: "inside.txt", format: "diff", base: changes.base });
  assert.match(diff.text, /\+new/);
  assert.doesNotMatch(diff.text, /outside|private/);
  const deleted = await view.handle({ requestId: "nested-delete", action: "open", path: "deleted.txt", format: "diff", base: changes.base });
  assert.match(deleted.text, /-old/);
});

test("renamed-file diffs authorize both paths and revoked old paths cannot be paged", async (t) => {
  const f = await fixture(t);
  f.git("init", "--quiet");
  const original = "line\n".repeat(1000);
  await f.file("old.txt", original);
  f.git("add", "."); f.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base");
  f.git("mv", "old.txt", "new.txt");
  await f.file("new.txt", original + "added\n".repeat(300));
  const changes = await f.request({ action: "changes" });
  const renamed = changes.entries.find((entry) => entry.status === "R");
  assert.ok(renamed);
  const diff = await f.request({ action: "open", path: "new.txt", format: "diff", base: changes.base });
  assert.match(diff.text, /old.txt/);
  assert.ok(diff.nextOffset !== null);
  saveFileSharingConfig({ enabled: true, roots: [{ name: "Workspace", path: f.root }],
    exclude: ["old.txt"] }, { baseDir: f.configBaseDir });
  await assert.rejects(f.request({ action: "page", previewId: diff.previewId, offset: diff.nextOffset }), { code: "denied" });
});

test("external session files are exact, read-only targets with current permissions and exclusions", async (t) => {
  const f = await fixture(t);
  const other = await realpath(await mkdtemp(join(tmpdir(), "weft-session-external-")));
  t.after(() => rm(other, { recursive: true, force: true }));
  const path = join(other, "report.md"), untouched = join(other, "untouched.md");
  saveFileSharingConfig({ enabled: true, roots: [{ name: "Workspace", path: f.root },
    { name: "External", path: other }] }, { baseDir: f.configBaseDir });
  await writeFile(path, "outside\n".repeat(1000));
  await writeFile(untouched, "never shared");
  f.events.push({ type: "tool.execution_complete", data: { success: true, toolCallId: "external",
    fileEdits: [{ path, kind: "create" }] } });
  const listing = await f.request({ action: "list", scope: "touched", path: "" });
  assert.deepEqual(listing.entries, [{ path, name: "report.md", kind: "file", access: "written", external: true }]);
  assert.doesNotMatch(JSON.stringify(listing), /untouched|outside\n/);
  const opened = await f.request({ action: "open", path });
  assert.equal(opened.path, path);
  assert.match(opened.text, /^outside\n/);
  assert.equal(f.approvals.at(-1).path, path);
  await assert.rejects(f.request({ action: "open", path: untouched }), { code: "denied" });
  await assert.rejects(f.request({ action: "list", path: other }), { code: "denied" });
  assert.deepEqual((await f.request({ action: "list", scope: "workspace", path: "" })).entries, []);
  await assert.rejects(f.request({ action: "open", path, format: "diff", base: "a".repeat(40) }), { code: "unsupported" });
  saveFileSharingConfig({ enabled: true, roots: [{ name: "Workspace", path: f.root },
    { name: "External", path: other }], exclude: ["report.md"] }, { baseDir: f.configBaseDir });
  await assert.rejects(f.request({ action: "page", previewId: opened.previewId, offset: opened.nextOffset }), { code: "denied" });
  saveFileSharingConfig({ enabled: true, roots: [{ name: "Workspace", path: f.root },
    { name: "External", path: other }] }, { baseDir: f.configBaseDir });
  f.denied.add(path);
  assert.deepEqual((await f.request({ action: "list", scope: "touched", path: "" })).entries, []);
  await assert.rejects(f.request({ action: "open", path }), { code: "denied" });
});

test("Changes ignores files never touched by this session even if their Git state changed", async (t) => {
  const f = await fixture(t);
  f.git("init", "--quiet");
  await f.file("owned.txt", "old\n");
  await writeFile(join(f.root, "other.txt"), "old\n");
  f.git("add", "."); f.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base");
  await f.file("owned.txt", "new\n");
  await writeFile(join(f.root, "other.txt"), "private\n");
  const changes = await f.request({ action: "changes" });
  assert.deepEqual(changes.entries.map((entry) => entry.path), ["owned.txt"]);
  const checks = f.checked.length, approvals = f.approvals.length;
  await assert.rejects(f.request({ action: "open", path: "other.txt", format: "diff", base: changes.base }), { code: "denied" });
  assert.equal(f.checked.length, checks);
  assert.equal(f.approvals.length, approvals);
});

test("a successful directory view never authorizes its children or a directory-wide Git diff", async (t) => {
  const f = await fixture(t);
  f.git("init", "--quiet");
  await mkdir(join(f.root, "folder"));
  await writeFile(join(f.root, "folder", "unread.txt"), "old\n");
  f.git("add", "."); f.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base");
  await writeFile(join(f.root, "folder", "unread.txt"), "never exposed\n");
  f.events.push(
    { type: "tool.execution_start", data: { toolCallId: "directory", toolName: "view", arguments: { path: join(f.root, "folder") } } },
    { type: "tool.execution_complete", data: { toolCallId: "directory", success: true } },
  );
  const changes = await f.request({ action: "changes" });
  assert.deepEqual(changes.entries, []);
  await assert.rejects(f.request({ action: "open", path: "folder", format: "diff", base: changes.base }), { code: "unsupported" });
  await assert.rejects(f.request({ action: "open", path: "folder/unread.txt", format: "diff", base: changes.base }), { code: "denied" });
  assert.equal((await f.request({ action: "open", path: "folder/unread.txt" })).text, "never exposed\n");
  await rm(join(f.root, "folder"), { recursive: true });
  assert.deepEqual((await f.request({ action: "changes" })).entries, []);
});

test("current-folder browsing does not read session history and rechecks policy for unopened files", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.root, "untouched.txt"), "current folder only");
  f.session.rpc.eventLog.read = async () => { throw new Error("History unavailable"); };
  const current = await f.request({ action: "list", scope: "workspace", path: "" });
  assert.deepEqual(current.entries.map((entry) => entry.path), ["untouched.txt"]);
  assert.equal((await f.request({ action: "open", path: "untouched.txt" })).text, "current folder only");
  saveFileSharingConfig({ enabled: true, roots: [{ name: "Workspace", path: f.root }],
    exclude: ["untouched.txt"] }, { baseDir: f.configBaseDir });
  await assert.rejects(f.request({ action: "open", path: "untouched.txt" }), { code: "denied" });
  assert.deepEqual((await f.request({ action: "list", scope: "workspace", path: "" })).entries, []);
  await assert.rejects(f.request({ action: "list", scope: "touched", path: "" }), { code: "unavailable" });
});

test("central file-sharing policy applies to both trees, diff requests and retained preview pages", async (t) => {
  const f = await fixture(t);
  await f.file("visible.md", "content\n".repeat(1000));
  await f.file("private/hidden.md", "private");
  saveFileSharingConfig({ enabled: true, roots: [{ name: "Workspace", path: f.root }],
    exclude: ["private/**"] }, { baseDir: f.configBaseDir });
  for (const scope of ["workspace", "touched"]) {
    const listing = await f.request({ action: "list", scope, path: "" });
    assert.equal(listing.entries.some((entry) => entry.path.startsWith("private")), false);
  }
  await assert.rejects(f.request({ action: "open", path: "private/hidden.md" }), { code: "denied" });
  const opened = await f.request({ action: "open", path: "visible.md" });
  saveFileSharingConfig({ enabled: true, roots: [{ name: "Workspace", path: f.root }],
    exclude: ["visible.md"] }, { baseDir: f.configBaseDir });
  await assert.rejects(f.request({ action: "page", previewId: opened.previewId, offset: opened.nextOffset }), { code: "denied" });
  // The session's own folder is always shared while it is visible; excluding everything turns it off.
  saveFileSharingConfig({ enabled: false, roots: [], exclude: ["**"] }, { baseDir: f.configBaseDir });
  const checks = f.checked.length;
  await assert.rejects(f.view.checkAvailable(), { code: "denied" });
  await assert.rejects(f.request({ action: "list", path: "" }), { code: "denied" });
  await assert.rejects(f.request({ action: "changes" }), { code: "denied" });
  assert.equal(f.checked.length, checks);
});

test("one central Git-root grant covers a session running in its registered worktree", async (t) => {
  const f = await fixture(t);
  f.git("init", "--quiet");
  await f.file("report.md", "base\n");
  f.git("add", "."); f.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base");
  const container = await realpath(await mkdtemp(join(tmpdir(), "weft-worktree-session-")));
  const linked = join(container, "linked");
  f.git("worktree", "add", "--quiet", "--detach", linked);
  t.after(() => rm(container, { recursive: true, force: true }));
  f.primary(linked);
  const session = f.session;
  let view;
  view = await createWorkspaceView({ session, configBaseDir: f.configBaseDir, requestPermission: (args) => view.grant(args) });
  t.after(() => view.close());
  const result = await view.handle({ requestId: "worktree-open", action: "open", path: "report.md" });
  assert.equal(result.text, await readFile(join(linked, "report.md"), "utf8"));
});

test("broken worktree diagnostics are count-only, deduplicated and do not block valid previews", async (t) => {
  const f = await fixture(t);
  f.git("init", "--quiet");
  await f.file("report.md", "visible\n");
  f.git("add", "."); f.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base");
  const container = await realpath(await mkdtemp(join(tmpdir(), "weft-broken-sharing-"))), broken = join(container, "broken");
  t.after(() => rm(container, { recursive: true, force: true }));
  f.git("worktree", "add", "--quiet", "--detach", broken);
  await rm(join(broken, ".git"));
  await writeFile(join(broken, ".git"), "gitdir: missing-directory\n");
  f.events.push({ type: "tool.execution_complete", data: { success: true, toolCallId: "broken-worktree",
    fileEdits: [{ path: join(broken, "report.md"), kind: "edit" }] } });
  const warnings = [], original = process.stderr.write;
  t.mock.method(process.stderr, "write", function (value, ...args) {
    if (String(value).startsWith("Weft:")) { warnings.push(String(value)); return true; }
    return original.call(this, value, ...args);
  });
  assert.equal((await f.request({ action: "open", path: "report.md" })).text, "visible\n");
  assert.deepEqual(warnings, []);
  await assert.rejects(f.request({ action: "open", path: join(broken, "report.md") }), { code: "denied" });
  await assert.rejects(f.request({ action: "open", path: join(broken, "report.md") }), { code: "denied" });
  assert.equal((await f.request({ action: "open", path: "report.md" })).text, "visible\n");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /1 worktree grants could not be verified/);
  assert.doesNotMatch(warnings[0], /weft-broken-sharing|broken|report\.md|visible/);
});


test("encrypted workspace round trip reads policy-approved snapshots while Stop remains usable", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "weft-workspace-wire-")));
  const configBaseDir = join(root, ".weft");
  saveFileSharingConfig({ enabled: true, roots: [{ name: "Workspace", path: root }] }, { baseDir: configBaseDir });
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "report.md"), "# Private synthetic report\n");
  const channelId = randomChannelId(), laptop = await generateKeyPair(), phone = await generateKeyPair();
  const laptopTransport = createLocalTransport({ channelId }), phoneTransport = createLocalTransport({ channelId });
  const wire = [];
  laptopTransport.subscribe("control", (value) => wire.push(value));
  const hostChannel = new SecureChannel({
    transport: laptopTransport, key: await deriveSessionKey(laptop.privateKey, phone.publicKeyB64),
    identity: { channelId, sessionId: "synthetic-workspace-session" },
  });

  const phoneChannel = new SecureChannel({
    transport: phoneTransport, key: await deriveSessionKey(phone.privateKey, laptop.publicKeyB64),
    identity: { channelId },
  });
  await phoneChannel.connect();
  const received = [];
  phoneChannel.onEvent("control", (value) => received.push(value));
  let approvals = 0, aborts = 0, view;
  const session = {
    sessionId: "synthetic-workspace-session", cwd: root, on: () => () => {}, log() {},
    rpc: {
      eventLog: { read: async () => ({ cursorStatus: "ok", cursor: "tail", hasMore: false, events: [
        { type: "tool.execution_complete", data: { toolCallId: "report", success: true,
          fileEdits: [{ path: join(root, "report.md"), kind: "create" }] } },
      ] }) },
      abort: async () => { aborts++; },
      permissions: { paths: {
        list: async () => ({ primary: root }),
        isPathWithinAllowedDirectories: async () => ({ allowed: true }),
      } },
      tools: { execute: async ({ name, arguments: args }) => {
        assert.equal(name, "weft_workspace_access"); approvals++;
        return view.grant(args);
      } },
    },
  };
  let experimentalReads = 0;
  Object.defineProperty(session.rpc, "contentExclusion", { get() {
    experimentalReads++;
    throw new Error("Do not consult the experimental exclusion API.");
  } });
  view = await createWorkspaceView({ session, configBaseDir, requestPermission: (args) =>
    session.rpc.tools.execute({ name: "weft_workspace_access", arguments: args }) });
  const relay = await attachRelay({ session, channel: hostChannel, channelId, heartbeatMs: 100000,
    streamStore: await createSessionStreamStore({ persist: false }),
    workspaceView: async () => view });
  t.after(async () => { view.close(); await relay.stop(); await phoneChannel.close(); });
  async function response(id) {
    for (let n = 0; n < 200; n++) {
      const result = received.find((message) => message.eventSubtype === "workspace_result" && message.msg.requestId === id);
      if (result) return result.msg;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail("No encrypted workspace reply");
  }
  await phoneChannel.send(workspaceRequest({ requestId: "list", action: "list", path: "" }));
  const listing = await response("list");
  assert.equal(listing.data.entries[0].path, "report.md");
  assert.equal(listing.data.text, undefined);
  assert.ok(received.find((message) => message.eventSubtype === "channel_up").msg.capabilities.includes(WORKSPACE_CAPABILITY));
  await phoneChannel.send(workspaceRequest({ requestId: "open", action: "open", path: "report.md" }));
  assert.equal((await response("open")).data.text, "# Private synthetic report\n");
  await phoneChannel.send(interrupt());
  for (let n = 0; n < 100 && !aborts; n++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(aborts, 1);
  assert.equal(approvals, 2);
  assert.equal(experimentalReads, 0);
  assert.doesNotMatch(JSON.stringify(wire), /Private synthetic report|report\.md/);
});

test("workspace capabilities follow sharing grants and directory permissions without the experimental exclusion API", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "weft-workspace-policy-")));
  const configBaseDir = join(root, ".weft");
  saveFileSharingConfig({ enabled: false, roots: [], exclude: ["**"] }, { baseDir: configBaseDir });
  t.after(() => rm(root, { recursive: true, force: true }));
  const handlers = new Map(), sent = [];
  const channel = {
    connect: async () => {}, close: async () => {},
    send: async (message) => { sent.push(message); },
    onEvent(type, handler) {
      if (!handlers.has(type)) handlers.set(type, new Set());
      handlers.get(type).add(handler);
      return () => handlers.get(type).delete(handler);
    },
  };
  const emit = (message) => {
    for (const handler of handlers.get(message.eventType) ?? []) handler(message);
  };
  let allowed = true, broken = false, approvals = 0, aborts = 0, pathChecks = 0, historyReads = 0, view;
  const session = {
    sessionId: "synthetic-workspace-policy", cwd: root, on: () => () => {}, log() {},
    rpc: {
      eventLog: { read: async () => {
        historyReads++;
        return { cursorStatus: "ok", cursor: "tail", hasMore: false, events: [] };
      } },
      abort: async () => { aborts++; },
      permissions: { paths: {
        list: async () => ({ primary: root }),
        isPathWithinAllowedDirectories: async () => {
          pathChecks++;
          if (broken) throw Object.assign(new Error("synthetic-private-host-detail"), { code: "unavailable" });
          return { allowed };
        },
      } },
      tools: { execute: async ({ arguments: args }) => { approvals++; return view.grant(args); } },
    },
  };
  view = await createWorkspaceView({ session, configBaseDir, requestPermission: (args) =>
    session.rpc.tools.execute({ name: "weft_workspace_access", arguments: args }) });
  const relay = await attachRelay({ session, channel, channelId: "synthetic-policy", heartbeatMs: 100000,
    streamStore: await createSessionStreamStore({ persist: false }),
    workspaceView: async () => view });
  t.after(async () => { view.close(); await relay.stop(); });
  emit(watchRequest("open-chat", "detail", 120_000));
  assert.deepEqual(sent.find((message) => message.eventSubtype === "channel_up").msg.capabilities, [ATTENTION_CAPABILITY]);
  assert.equal(sent.filter((message) => message.eventSubtype === "log").length, 0);
  assert.equal(pathChecks, 0);
  assert.equal(historyReads, 0);
  assert.equal(approvals, 0);

  async function snapshot() {
    const count = sent.filter((message) => message.eventSubtype === "state_snapshot").length;
    emit(stateRequest());
    for (let n = 0; n < 200; n++) {
      const snapshots = sent.filter((message) => message.eventSubtype === "state_snapshot");
      if (snapshots.length > count) return snapshots.at(-1).msg;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail("No workspace capability snapshot");
  }
  await snapshot();
  saveFileSharingConfig({ enabled: true, roots: [{ name: "Workspace", path: root }], exclude: ["**"] }, { baseDir: configBaseDir });
  assert.deepEqual((await snapshot()).capabilities, [ATTENTION_CAPABILITY]);
  assert.equal(sent.filter((message) => message.eventSubtype === "log").length, 0);
  assert.equal(pathChecks, 0);
  assert.equal(historyReads, 0);
  saveFileSharingConfig({ enabled: true, roots: [{ name: "Workspace", path: root }] }, { baseDir: configBaseDir });
  assert.deepEqual((await snapshot()).capabilities, [ATTENTION_CAPABILITY, WORKSPACE_CAPABILITY, SESSION_FILES_CAPABILITY]);
  assert.equal(sent.filter((message) => message.eventSubtype === "log").length, 0);
  saveFileSharingConfig({ enabled: false, roots: [], exclude: ["**"] }, { baseDir: configBaseDir });
  assert.deepEqual((await snapshot()).capabilities, [ATTENTION_CAPABILITY]);
  assert.equal(sent.filter((message) => message.eventSubtype === "log").length, 0);
  saveFileSharingConfig({ enabled: true, roots: [{ name: "Workspace", path: root }] }, { baseDir: configBaseDir });
  allowed = false;
  assert.deepEqual((await snapshot()).capabilities, [ATTENTION_CAPABILITY]);
  assert.equal(sent.filter((message) => message.eventSubtype === "log").length, 0);
  allowed = true;
  assert.deepEqual((await snapshot()).capabilities, [ATTENTION_CAPABILITY, WORKSPACE_CAPABILITY, SESSION_FILES_CAPABILITY]);
  broken = true;
  assert.deepEqual((await snapshot()).capabilities, [ATTENTION_CAPABILITY]);
  assert.doesNotMatch(JSON.stringify(sent), /synthetic-private-host-detail/);
  assert.equal(sent.filter((message) => message.eventSubtype === "log").length, 1);
  await snapshot();
  assert.equal(sent.filter((message) => message.eventSubtype === "log").length, 1);
  await writeFile(join(configBaseDir, "weft.config.json"), "{broken");
  assert.deepEqual((await snapshot()).capabilities, [ATTENTION_CAPABILITY]);
  assert.match(sent.filter((message) => message.eventSubtype === "log").at(-1).msg.message, /phone access/);
  emit(interrupt());
  for (let n = 0; n < 100 && !aborts; n++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(aborts, 1);
  assert.equal(approvals, 0);
});


const root = resolve("synthetic-session");
const start = (id, toolName, path, extra = {}) => ({ type: "tool.execution_start",
  data: { toolCallId: id, toolName, arguments: { path }, ...extra } });
const complete = (id, success = true, extra = {}) => ({ type: "tool.execution_complete",
  data: { toolCallId: id, success, ...extra } });
function journal(events, batchSize = 500) {
  const calls = [];
  const session = { rpc: { eventLog: { read: async (args) => {
    calls.push(args);
    const offset = Number(args.cursor ?? 0), next = Math.min(events.length, offset + batchSize);
    return { cursorStatus: "ok", events: events.slice(offset, next), cursor: String(next), hasMore: next < events.length };
  } } } };
  return { session, calls };
}

test("records only successful known local file reads and authoritative committed writes", async () => {
  const read = join(root, "read.md"), write = join(root, "write.md"), partial = join(root, "partial.md");
  const events = [
    start("read", "view", read), complete("read"),
    start("write", "edit", write), complete("write", true, { fileEdits: [{ path: write, kind: "edit" }] }),
    start("failed", "view", join(root, "failed.md")), complete("failed", false),
    start("denied", "view", join(root, "denied.md")), complete("denied", true, { error: { message: "denied" } }),
    start("directory", "glob", root), complete("directory"),
    start("shell", "powershell", join(root, "shell.md")), complete("shell"),
    start("mcp", "view", join(root, "remote.md"), { mcpServerName: "remote" }), complete("mcp"),
    start("relative", "view", "relative.md"), complete("relative"),
    start("sandbox", "view", join(root, "sandbox.md")), complete("sandbox", true, { sandboxed: true }),
    complete("partial", false, { fileEdits: [{ path: partial, kind: "create" }] }),
    start("again", "view", write), complete("again"),
  ];
  const { session, calls } = journal(events, 2);
  const files = createSessionFiles({ session });
  await files.sync();
  assert.deepEqual(files.entries().map((file) => file.path), [read, write, partial]);
  assert.deepEqual(files.entries().find((file) => file.path === write), { path: write, read: true, written: true });
  assert.ok(calls.every((call) => call.waitMs === 0 && call.includeEphemeral === false &&
    call.agentScope === "all" && call.types.length === 2));
  assert.equal(files.has(join(root, "failed.md")), false);
});

test("rebuilds from host history on reload and incrementally picks up later external files", async () => {
  const inside = join(root, "read.md"), outside = resolve("other-folder", "outside.md");
  const events = [start("first", "view", inside), complete("first")];
  const { session } = journal(events);
  const files = createSessionFiles({ session });
  await files.sync();
  events.push(complete("second", true, { fileEdits: [{ path: outside, kind: "create" }] }));
  await files.sync();
  assert.equal(files.has(outside), true);
  const reloaded = createSessionFiles({ session });
  await reloaded.sync();
  assert.deepEqual(reloaded.entries(), files.entries());
  const anotherSession = createSessionFiles({ session: journal([]).session });
  await anotherSession.sync();
  assert.equal(anotherSession.has(outside), false);
});

test("expired history revokes previously recorded paths and is rebuilt only from the new journal", async () => {
  const path = join(root, "previous.md");
  const { session } = journal([start("old", "view", path), complete("old")]);
  const files = createSessionFiles({ session });
  await files.sync();
  session.rpc.eventLog.read = async () => ({ cursorStatus: "expired" });
  await assert.rejects(files.sync(), { code: "changed" });
  assert.equal(files.has(path), false);
  session.rpc.eventLog.read = journal([]).session.rpc.eventLog.read;
  await files.sync();
  assert.deepEqual(files.entries(), []);
});

test("unavailable and malformed host history fail explicitly without reconstructing shell arguments", async () => {
  await assert.rejects(createSessionFiles({ session: {} }).sync(), { code: "unsupported" });
  const session = { rpc: { eventLog: { read: async () => { throw new Error("private host detail"); } } } };
  await assert.rejects(createSessionFiles({ session }).sync(), {
    code: "unavailable", message: /session file history could not be read/,
  });
  session.rpc.eventLog.read = async () => ({ events: [], cursor: "same", hasMore: true, cursorStatus: "ok" });
  await assert.rejects(createSessionFiles({ session }).sync(), { code: "unavailable" });
});
