// SPDX-License-Identifier: Apache-2.0
// Tests for the relay's new behaviors: phone/terminal prompt-origin correlation,
// terminal user.message echoing, and serving history requests. The pure tracker is
// tested directly; the wiring is tested via lightweight fake session/channel objects.
//
// Everything on the wire is the standardized event envelope: messages are routed by
// (eventType, eventSubtype) and their payload lives under `msg`. The fakes therefore emit
// factory-built envelopes and assert on `m.eventSubtype` + `m.msg.*`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  EVENT_TYPE,
  SUBTYPE,
  prompt,
  historyRequest,
  stateRequest,
  interrupt,
  voiceMode,
  invokeCommand,
  elicitationResponse,
  approvalDecision,
  watchRequest,
  catchUpRequest,
  assistantMessage,
  assistantDelta,
  toolStart,
  toolComplete,
  logLine,
  userMessage,
  modelSet,
} from "@aasis21/weft-shared";
import {
  attachRelay as createRelay,
  createElicitationRelay,
  createExitPlanModeRelay,
  createPermissionRelay,
  createPromptOriginTracker,
  createWatchLease,
} from "../../src/session/phoneRelay.mjs";
import { createSessionStreamStore } from "../../src/session/streamStore.mjs";
import { createRecentTurns } from "../../src/session/recentTurns.mjs";

async function attachRelay(options) {
  const relay = await createRelay({
    ...options,
    streamStore: options.streamStore ?? await createSessionStreamStore({ persist: false }),
  });
  await watchInDetail(options.channel);
  return relay;
}

const flush = () => new Promise((r) => setTimeout(r, 15));

/** The phone opens the chat: a detail watch (bindings start at "off" until the phone asks). */
async function watchInDetail(channel) {
  if (!channel?.emit) return;
  channel.emit(EVENT_TYPE.CONTROL, watchRequest(`detail-${Math.random()}`, "detail", 120_000));
  await flush();
  for (let index = channel.sent.length - 1; index >= 0; index--) {
    if (channel.sent[index].eventSubtype === SUBTYPE.CONTROL.WATCH_STATE) channel.sent.splice(index, 1);
  }
}

function makeFakeChannel() {
  const handlers = new Map();
  const sent = [];
  return {
    sent,
    transport: { channelId: "chan-1" },
    async connect() {},
    async send(msg) {
      sent.push(msg);
    },
    async close() {},
    onEvent(event, fn) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(fn);
      return () => handlers.get(event)?.delete(fn);
    },
    emit(event, msg) {
      for (const fn of handlers.get(event) ?? []) fn(msg);
    },
  };
}

function makeFailingChannel({ failUntil = Infinity } = {}) {
  const channel = makeFakeChannel();
  let attempts = 0;
  channel.attempts = () => attempts;
  channel.send = async (msg) => {
    attempts += 1;
    if (attempts <= failUntil) throw new Error(`send failed ${attempts}`);
    channel.sent.push(msg);
  };
  return channel;
}

function makeFakeSession(sessionId = "unknown-session") {
  let handler = null;
  const prompts = [];
  const abortCalls = [];
  const elicitationResponses = [];
  const exitPlanResponses = [];
  const interestCalls = [];
  const invokedCommands = [];
  return {
    sessionId,
    cwd: "/repo",
    prompts,
    abortCalls,
    elicitationResponses,
    exitPlanResponses,
    interestCalls,
    invokedCommands,
    rpc: {
      commands: {
        async invoke(params) {
          invokedCommands.push(params);
          return { success: true };
        },
      },
      async abort(params) {
        abortCalls.push(params);
        return { success: true };
      },
      ui: {
        // The real runtime answers a pending elicitation here (not respondToElicitation).
        async handlePendingElicitation({ requestId, result }) {
          elicitationResponses.push({ requestId, result });
          return { success: true };
        },
        async handlePendingExitPlanMode({ requestId, response }) {
          exitPlanResponses.push({ requestId, response });
          return { success: true };
        },
      },
      async registerInterest(params) {
        interestCalls.push(params);
        return { handle: `handle-${interestCalls.length}` };
      },
      async releaseInterest() {},
    },
    on(fn) {
      handler = fn;
      return () => {
        handler = null;
      };
    },
    async send(payload) {
      prompts.push(payload);
    },
    emitEvent(event) {
      handler?.(event);
    },
  };
}

async function withRelay(run) {
  const channel = makeFakeChannel();
  const session = makeFakeSession();
  const relay = await attachRelay({
    session,
    channel,
    channelId: "chan-1",
    heartbeatMs: 10_000_000,
  });
  try {
    await run({ channel, session, relay });
  } finally {
    await relay.stop("test", { announce: false });
  }
}

test("phone sees the live model list and switches model or effort through the session RPC", async () => {
  await withRelay(async ({ session, channel }) => {
    const calls = [];
    let current = { modelId: "claude-opus-5.5", reasoningEffort: "high" };
    session.rpc.model = {
      async getCurrent() { return current; },
      async list() {
        return { list: [
          { id: "claude-opus-5.5", name: "Claude Opus 5.5", supportedReasoningEfforts: ["low", "medium", "high", "xhigh"], defaultReasoningEffort: "medium" },
          // Current CLIs pass the Copilot API shape through: levels live under capabilities.supports.
          { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", capabilities: { supports: { reasoning_effort: ["low", "medium", "high"] } } },
          { id: "blocked", name: "Blocked", policy: { state: "disabled" } },
        ] };
      },
      async switchTo(params) {
        calls.push(["switchTo", params]);
        current = { modelId: params.modelId, reasoningEffort: params.reasoningEffort ?? null };
        return { modelId: params.modelId };
      },
      async setReasoningEffort(params) {
        calls.push(["setReasoningEffort", params]);
        current = { ...current, reasoningEffort: params.reasoningEffort };
        return params;
      },
    };
    const latestModelState = () => channel.sent.filter((message) => message.eventSubtype === SUBTYPE.CONTROL.MODEL_STATE).at(-1)?.msg;
    channel.emit(EVENT_TYPE.CONTROL, stateRequest());
    await flush();
    assert.deepEqual(latestModelState().current, { modelId: "claude-opus-5.5", name: "Claude Opus 5.5", reasoningEffort: "high" });
    assert.deepEqual(latestModelState().models.map((model) => model.id), ["claude-opus-5.5", "gpt-6.1-sol"],
      "models disabled by policy are not offered");
    assert.deepEqual(latestModelState().models[1].efforts, ["low", "medium", "high"]);

    for (const change of [
      { modelId: "gpt-6.1-sol", reasoningEffort: "high" }, { reasoningEffort: "low" },
      { reasoningEffort: "xhigh" }, { modelId: "blocked" },
    ]) {
      channel.emit(EVENT_TYPE.CONTROL, modelSet(change));
      await flush();
    }
    assert.deepEqual(calls, [
      ["switchTo", { modelId: "gpt-6.1-sol", reasoningEffort: "high" }],
      ["setReasoningEffort", { reasoningEffort: "low" }],
    ], "unsupported efforts and unavailable models never reach the runtime");
    const lines = channel.sent.filter((message) => message.eventSubtype === SUBTYPE.STREAM.LOG).map((message) => message.msg.message);
    assert.ok(lines.includes("▷ Switched to GPT-6.1 Sol · High from your phone."));
    assert.ok(lines.includes("▷ Reasoning effort set to Low from your phone."));
    assert.ok(lines.includes("GPT-6.1 Sol doesn't support Extra high effort."));
    assert.ok(lines.includes("blocked isn't available for this session."));
    assert.deepEqual(latestModelState().current, { modelId: "gpt-6.1-sol", name: "GPT-6.1 Sol", reasoningEffort: "low" });

    current = { modelId: "claude-opus-5.5", reasoningEffort: "medium" };
    const before = channel.sent.length;
    session.emitEvent({ type: "session.model_change", data: { newModel: "claude-opus-5.5" } });
    await flush();
    assert.ok(channel.sent.slice(before).some((message) => message.eventSubtype === SUBTYPE.CONTROL.MODEL_STATE &&
      message.msg.current.modelId === "claude-opus-5.5"), "a change made at the laptop reaches the phone");
  });
});

test("phone sees and changes tool approvals within the session's policy", async () => {
  await withRelay(async ({ session, channel }) => {
    const calls = [];
    let mode = "manual";
    let caps = { assistedApproval: true, bypassPermissions: false };
    session.rpc.model = { async getCurrent() { return { modelId: "m" }; }, async list() { return { list: [{ id: "m", name: "M" }] }; } };
    session.rpc.permissions = {
      async getMode() { return { mode }; },
      async getCapabilities() { return caps; },
      async setMode(params) { calls.push(params); mode = params.mode; return { success: true, mode }; },
    };
    const latest = () => channel.sent.filter((message) => message.eventSubtype === SUBTYPE.CONTROL.MODEL_STATE).at(-1)?.msg;
    channel.emit(EVENT_TYPE.CONTROL, stateRequest());
    await flush();
    assert.deepEqual(latest().approvals, { mode: "manual", available: ["manual", "assisted"] },
      "allow-all is not offered while policy forbids it");

    channel.emit(EVENT_TYPE.CONTROL, modelSet({ approvalMode: "allow-all" }));
    await flush();
    channel.emit(EVENT_TYPE.CONTROL, modelSet({ approvalMode: "assisted" }));
    await flush();
    assert.deepEqual(calls, [{ mode: "assisted" }], "a mode the policy forbids never reaches the runtime");
    assert.deepEqual(latest().approvals, { mode: "assisted", available: ["manual", "assisted"] });
    const lines = channel.sent.filter((message) => message.eventSubtype === SUBTYPE.STREAM.LOG).map((message) => message.msg.message);
    assert.ok(lines.includes("Allow all isn't available for this session."));
    assert.ok(lines.includes("▷ Approvals set to AI review from your phone."));

    mode = "allow-all";
    caps = { assistedApproval: true, bypassPermissions: true };
    session.emitEvent({ type: "session.permissions_changed", data: {} });
    await flush();
    assert.deepEqual(latest().approvals, { mode: "allow-all", available: ["manual", "assisted", "allow-all"] },
      "/allow-all typed at the laptop reaches the phone");
  });
});

test("attention expires after sleep, respects cooldown, and fences an older watch", () => {
  let clock = 0;
  const lease = createWatchLease({ now: () => clock });
  assert.equal(lease.level, "off", "nothing streams until the phone asks");
  lease.update({ watchId: "old", level: "detail" });
  lease.update({ watchId: "new", level: "compact" });
  assert.equal(lease.update({ watchId: "old", level: "detail" }), null);
  assert.equal(lease.update({ watchId: "old", level: "off" }), null);
  lease.update({ watchId: "new", level: "off" });
  assert.equal(lease.level, "compact");
  clock += 5001;
  assert.equal(lease.level, "off");
  assert.equal(lease.update({ watchId: "new", level: "detail" }), null, "late renew cannot restart a stopped watch");
  lease.update({ watchId: "visible", level: "detail" });
  clock += 60_001;
  assert.equal(lease.level, "off", "elapsed wall-clock lease expires before wake-up sends");
});

test("compact watch suppresses tokens, counts unseen replies, and catch-up returns events as sent live", async () => {
  await withRelay(async ({ session, channel }) => {
    channel.emit(EVENT_TYPE.CONTROL, watchRequest("compact", "compact", 60_000, { epoch: null, cursor: 0 }));
    await flush();
    channel.sent.length = 0;
    session.emitEvent({ type: "assistant.message_delta", data: { deltaContent: "token" } });
    session.emitEvent({ type: "tool.execution_start", data: { toolCallId: "tool", toolName: "shell", arguments: { command: "npm test" } } });
    session.emitEvent({ type: "tool.execution_complete", data: { toolCallId: "tool", toolName: "shell", success: false, error: { message: "2 tests failed" } } });
    session.emitEvent({ type: "assistant.message", id: "answer", data: { content: "Finished" } });
    await flush();
    assert.equal(channel.sent.filter((message) => message.eventType === EVENT_TYPE.STREAM).length, 0);
    const statuses = channel.sent.filter((message) => message.eventSubtype === SUBTYPE.CONTROL.SESSION_STATUS);
    assert.equal(statuses.at(-1).msg.cursor, 3);
    assert.equal(statuses.at(-1).msg.unseenReplies, 1, "tool cards are not counted as new replies");
    channel.emit(EVENT_TYPE.CONTROL, catchUpRequest());
    await flush();
    const page = channel.sent.find((message) => message.eventSubtype === SUBTYPE.CONTROL.CATCH_UP_PAGE).msg;
    assert.equal(page.items.length, 3);
    assert.deepEqual(page.items[0].message.msg.args, { command: "npm test" });
    assert.equal(page.items[1].message.msg.resultPreview, "2 tests failed");
    assert.equal(page.items.at(-1).message.msg.content, "Finished");
    assert.equal(page.items.at(-1).sequence, 3);
    channel.emit(EVENT_TYPE.CONTROL, watchRequest("compact", "compact", 60_000, { epoch: page.epoch, cursor: 3 }));
    session.emitEvent({ type: "tool.execution_start", data: { toolCallId: "next", toolName: "view", arguments: {} } });
    await flush();
    assert.equal(channel.sent.filter((message) => message.eventSubtype === SUBTYPE.CONTROL.SESSION_STATUS).at(-1).msg.unseenReplies, 0);
  });
});

test("disconnect keeps capture and pending native approval until a fresh channel answers", async () => {
  await withRelay(async ({ session, channel, relay }) => {
    const approval = relay.onPermissionRequest({ kind: "shell", fullCommandText: "npm test" });
    await flush();
    const request = channel.sent.find((message) => message.eventSubtype === SUBTYPE.APPROVAL.REQUEST);
    assert.ok(request);
    relay.detach();
    assert.equal((await relay.onPermissionRequest({ kind: "shell" })).kind, "user-not-available");
    session.emitEvent({ type: "assistant.message", id: "missed", data: { content: "While disconnected" } });
    const replacement = makeFakeChannel();
    await relay.rebind(replacement);
    replacement.emit(EVENT_TYPE.CONTROL, stateRequest());
    await flush();
    const snapshot = replacement.sent.find((message) => message.eventSubtype === SUBTYPE.CONTROL.STATE_SNAPSHOT);
    assert.equal(snapshot.msg.approvals[0].requestId, request.msg.requestId);
    channel.emit(EVENT_TYPE.DECISION, approvalDecision(request.msg.requestId, "approve"));
    assert.equal(snapshot.msg.approvals.length, 1);
    replacement.emit(EVENT_TYPE.DECISION, approvalDecision(request.msg.requestId, "approve"));
    assert.equal((await approval).kind, "approve-once");
    replacement.emit(EVENT_TYPE.CONTROL, catchUpRequest());
    await flush();
    assert.ok(replacement.sent.find((message) => message.eventSubtype === SUBTYPE.CONTROL.CATCH_UP_PAGE)
      .msg.items.some((item) => item.message.msg.content === "While disconnected"));
  });
});

test("an old connection cannot deliver its delayed catch-up page to a replacement", async () => {
  const channel = makeFakeChannel();
  const replacement = makeFakeChannel();
  const streamStore = await createSessionStreamStore({ persist: false });
  await streamStore.capture(assistantMessage("Saved"));
  let release;
  let entered;
  const blocked = new Promise((resolve) => { release = resolve; });
  const requested = new Promise((resolve) => { entered = resolve; });
  const page = streamStore.page.bind(streamStore);
  streamStore.page = async (...args) => {
    entered();
    await blocked;
    return page(...args);
  };
  const relay = await attachRelay({
    session: makeFakeSession(), channel, streamStore, heartbeatMs: 10_000_000,
  });
  try {
    channel.emit(EVENT_TYPE.CONTROL, catchUpRequest());
    await requested;
    await relay.rebind(replacement);
    release();
    await flush();
    assert.ok(!replacement.sent.some((message) => message.eventSubtype === SUBTYPE.CONTROL.CATCH_UP_PAGE));
    replacement.emit(EVENT_TYPE.CONTROL, catchUpRequest());
    await flush();
    assert.equal(replacement.sent.find((message) => message.eventSubtype === SUBTYPE.CONTROL.CATCH_UP_PAGE).msg.items.length, 1);
  } finally {
    release();
    await relay.stop("test", { announce: false });
  }
});

test("session stream store is append-only, paged, durable, and survives an interrupted append", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "weft-stream-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storeFolder = join(dir, "session-streams");
  let store = await createSessionStreamStore({ sessionId: "durable", baseDir: dir });
  assert.equal(await store.capture(assistantDelta("streaming fragment")), null);
  await store.capture(toolStart("tool", "shell", { command: "npm test" }));
  await store.capture(toolComplete("tool", "shell", true, "42 passed"));
  const live = await store.capture(assistantMessage("Saved", "answer"));
  const epoch = live.streamEpoch;
  assert.equal(live.streamSequence, 3);
  await store.close();
  const [fileName] = await readdir(storeFolder);
  assert.match(fileName, /^[a-f0-9]{64}\.jsonl$/);
  const lines = (await readFile(join(storeFolder, fileName), "utf8")).trimEnd().split("\n");
  assert.equal(lines.length, 4, "a header line, then exactly one appended line per kept event");
  assert.ok(!lines.join("\n").includes("streaming fragment"));
  // An append interrupted by a crash leaves a partial last line; that event was never sent.
  await writeFile(join(storeFolder, fileName), lines.join("\n") + "\n" + '{"kind":"event","seq');
  store = await createSessionStreamStore({ sessionId: "durable", baseDir: dir });
  assert.equal(store.epoch, epoch);
  assert.equal(store.cursor, 3);
  const page = await store.page(epoch, 0, 2);
  assert.deepEqual(page.items.map((item) => item.sequence), [1, 2]);
  assert.deepEqual(page.items[0].message.msg.args, { command: "npm test" });
  assert.equal(page.items[1].message.msg.resultPreview, "42 passed");
  assert.equal(page.hasMore, true);
  assert.equal(page.gap, false);
  assert.equal((await store.page(epoch, page.cursor)).items[0].message.msg.content, "Saved");
  assert.equal((await store.page("different-epoch", 100)).gap, true);
  assert.equal(store.countUnseenReplies(epoch, 0), 1);
  assert.equal(store.countUnseenReplies(epoch, 3), 0);
  assert.equal((await store.capture(assistantMessage("Next", "next"))).streamSequence, 4, "sequence numbers are never reused");
  await store.close();

  const oldCacheFolder = join(dir, "recovery");
  await mkdir(oldCacheFolder);
  await writeFile(join(oldCacheFolder, `${"a".repeat(64)}.json`), "{}");
  await (await createSessionStreamStore({ sessionId: "other", baseDir: dir })).close();
  await assert.rejects(readdir(oldCacheFolder), { code: "ENOENT" }, "0.2.49 caches are removed, not migrated");
});

test("session stream store bounds large events, resets unreadable stores explicitly, and ages out events", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "weft-stream-store-limits-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let clock = Date.now();
  let store = await createSessionStreamStore({
    sessionId: "limits", baseDir: dir, now: () => clock, retentionMs: 1000, maxEventBytes: 1024,
  });
  await store.capture(assistantMessage("x".repeat(10_000), "large"));
  await store.capture(toolStart("big", "create", { path: "notes.md", file_text: "y".repeat(10_000) }));
  await store.capture(logLine("error", "Build failed: missing module"));
  await store.capture(logLine("info", "routine detail"));
  let page = await store.page(null, 0, 50);
  assert.equal(page.items.length, 3, "info logs are not kept");
  assert.ok(page.items[0].message.msg.content.includes("truncated in catch-up"));
  assert.equal(page.items[1].message.msg.args.path, "notes.md", "large arguments keep their short fields");
  assert.ok(page.items.every((item) => Buffer.byteLength(JSON.stringify(item.message)) <= 1024));
  assert.equal(page.items[2].message.msg.message, "Build failed: missing module", "errors are kept as sent live");
  assert.equal(page.gap, false, "a shortened event is not reported as missing activity");
  clock = Date.now() + 2000;
  page = await store.page(store.epoch, 0);
  assert.equal(page.items.length, 0);
  assert.equal(page.gap, true);
  await store.close();
  const [fileName] = await readdir(join(dir, "session-streams"));
  await writeFile(join(dir, "session-streams", fileName), "{broken\n");
  const issues = [];
  store = await createSessionStreamStore({ sessionId: "limits", baseDir: dir, onIssue: (error) => issues.push(error) });
  assert.equal(issues.length, 1);
  assert.equal((await store.page(null, 0)).gap, true);
  await store.capture(assistantMessage("Recovered"));
  assert.equal((await store.page(null, 0)).items[0].message.msg.content, "Recovered");
});

test("session stream store thins old tool cards before messages and rewrites only when mostly removed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "weft-stream-store-thin-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await createSessionStreamStore({ sessionId: "thin", baseDir: dir, maxSessionEvents: 6, recentEventsNeverThinned: 2 });
  await store.capture(userMessage("Run the tests", "phone", "u1"));
  await store.capture(toolStart("t1", "shell", { command: "npm test" }));
  await store.capture(toolComplete("t1", "shell", true, "ok"));
  await store.capture(assistantMessage("Tests pass", "a1"));
  await store.capture(toolStart("t2", "view", { path: "a.js" }));
  await store.capture(toolComplete("t2", "view", true, "contents"));
  await store.capture(assistantMessage("Done", "a2"));
  let page = await store.page(null, 0);
  assert.deepEqual(page.items.map((item) => item.message.msg.toolCallId ?? item.message.msg.messageId ?? item.message.msg.id),
    ["u1", "a1", "t2", "t2", "a2"], "the oldest tool card goes first, together with its partner");
  assert.equal(page.gap, false, "thinned tool cards are not reported as lost activity");
  for (let index = 0; index < 6; index++) await store.capture(assistantMessage(`Reply ${index}`, `r${index}`));
  page = await store.page(null, 0);
  assert.equal(page.items.length, 6);
  assert.ok(page.items.every((item) => item.message.eventSubtype === SUBTYPE.STREAM.ASSISTANT_MESSAGE));
  assert.equal(page.gap, true, "losing a conversation message is reported");
  await store.close();
  const [fileName] = await readdir(join(dir, "session-streams"));
  const lineCount = (await readFile(join(dir, "session-streams", fileName), "utf8")).trimEnd().split("\n").length;
  assert.equal(lineCount, 14, "small removals stay appended until they outweigh the kept events");
});

test("session stream stores of idle sessions expire and the least recently active go first over budget", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "weft-stream-store-budget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = { baseDir: dir, machineBytes: 3000 };
  const folder = join(dir, "session-streams");
  const oldest = await createSessionStreamStore({ ...options, sessionId: "oldest" });
  await oldest.capture(assistantMessage("x".repeat(1200)));
  await oldest.close();
  const older = await createSessionStreamStore({ ...options, sessionId: "older" });
  await older.capture(assistantMessage("x".repeat(1200)));
  await older.close();
  const hours = (count) => new Date(Date.now() - count * 60 * 60 * 1000);
  const files = await readdir(folder);
  await utimes(join(folder, files.find((name) => name === createHashName("oldest"))), hours(2), hours(2));
  await utimes(join(folder, files.find((name) => name === createHashName("older"))), hours(1), hours(1));
  const idle = `${"c".repeat(64)}.jsonl`;
  await writeFile(join(folder, idle), "{}\n");
  await utimes(join(folder, idle), hours(80), hours(80));
  const current = await createSessionStreamStore({ ...options, sessionId: "current" });
  await current.capture(assistantMessage("y".repeat(1200)));
  const kept = await readdir(folder);
  assert.ok(!kept.includes(idle), "a store idle for three days is removed");
  assert.ok(!kept.includes(createHashName("oldest")), "the least recently active session goes first");
  assert.ok(kept.includes(createHashName("older")));
  assert.ok(kept.includes(createHashName("current")));
  await current.close();
});

function createHashName(sessionId) {
  return `${createHash("sha256").update(sessionId).digest("hex")}.jsonl`;
}

test("stalled live delivery does not block durable capture or catch-up requests", async () => {
  await withRelay(async ({ channel, session }) => {
    let release;
    const blocked = new Promise((resolve) => { release = resolve; });
    const send = channel.send.bind(channel);
    channel.send = async (message) => {
      if (message.eventType === EVENT_TYPE.STREAM) await blocked;
      await send(message);
    };
    try {
      session.emitEvent({ type: "assistant.message_delta", data: { deltaContent: "in flight", messageId: "slow" } });
      session.emitEvent({ type: "assistant.message_start", data: {} });
      session.emitEvent({ type: "assistant.message", id: "slow", data: { content: "Saved before delivery" } });
      for (let index = 0; index < 80; index++) {
        session.emitEvent({ type: "assistant.message", id: `queued-${index}`, data: { content: `Queued ${index}` } });
      }
      await flush();
      channel.emit(EVENT_TYPE.CONTROL, catchUpRequest(null, 0, 100));
      channel.emit(EVENT_TYPE.CONTROL, stateRequest());
      await flush();
      const recovered = channel.sent.find((message) => message.eventSubtype === SUBTYPE.CONTROL.CATCH_UP_PAGE).msg.items;
      assert.equal(recovered.length, 81, "trimmed wire frames remain available for replay");
      assert.ok(recovered.some((item) => item.message.msg.content === "Saved before delivery"));
      assert.equal(channel.sent.find((message) => message.eventSubtype === SUBTYPE.CONTROL.STATE_SNAPSHOT).msg.busy, true);
      release();
      await flush();
      const delivered = channel.sent.filter((message) => message.eventSubtype === SUBTYPE.STREAM.ASSISTANT_MESSAGE);
      assert.equal(delivered.length, 64, "stalled delivery bounds the pending frame queue");
      assert.equal(delivered.at(-1).msg.content, "Queued 79");
      assert.equal(channel.sent.find((message) => message.eventSubtype === SUBTYPE.CONTROL.SESSION_STATUS).msg.cursor, 81);
    } finally { release(); }
  });
});

test("relays exit_plan_mode.requested as a three-option approval and answers via the UI RPC", async () => {
  const channel = makeFakeChannel();
  const session = makeFakeSession();
  const relay = createExitPlanModeRelay({ session, channel });
  try {
    await relay.offer({
      requestId: "plan-1",
      summary: "Implement the approved plan.",
      actions: ["exit_only", "autopilot"],
      recommendedAction: "autopilot",
    });
    const req = channel.sent.find(
      (m) => m.eventType === EVENT_TYPE.APPROVAL && m.eventSubtype === SUBTYPE.APPROVAL.REQUEST,
    );
    assert.ok(req, "expected a plan-exit approval request to be sent to the phone");
    assert.equal(req.msg.toolName, "Exit Plan Mode");
    assert.equal(req.msg.timeoutMs, undefined);
    assert.equal(req.msg.expiresAt, undefined);
    assert.deepEqual(
      req.msg.options.map((o) => ({ id: o.id, label: o.label, recommended: o.recommended })),
      [
        { id: "exit_only", label: "Exit plan mode", recommended: false },
        { id: "autopilot", label: "Accept plan and build", recommended: true },
        { id: "suggest_changes", label: "Suggest changes", recommended: false },
      ],
    );

    await new Promise((r) => setTimeout(r, 45));
    assert.deepEqual(session.exitPlanResponses, []);
    assert.equal(
      channel.sent.find((m) => m.eventSubtype === SUBTYPE.APPROVAL.COMPLETE),
      undefined,
      "the plan-exit request must not be dismissed automatically",
    );

    channel.emit(EVENT_TYPE.DECISION, approvalDecision("plan-1", "autopilot"));
    await flush();
    assert.deepEqual(session.exitPlanResponses, [
      {
        requestId: "plan-1",
        response: { approved: true, selectedAction: "autopilot", autoApproveEdits: true },
      },
    ]);
  } finally {
    relay.close();
  }
});

test("attachRelay forwards exit_plan_mode events into the approval timeline", async () => {
  await withRelay(async ({ channel, session }) => {
    session.emitEvent({
      type: "exit_plan_mode.requested",
      id: "plan-event",
      data: {
        requestId: "plan-2",
        summary: "Ready",
        actions: ["exit_only", "autopilot"],
        recommendedAction: "autopilot",
      },
    });
    await flush();
    const req = channel.sent.find(
      (m) => m.eventType === EVENT_TYPE.APPROVAL && m.eventSubtype === SUBTYPE.APPROVAL.REQUEST,
    );
    assert.ok(req, "expected exit_plan_mode.requested to relay as an approval");
    assert.equal(req.msg.options.length, 3);
  });
});

// ---- pure tracker ----------------------------------------------------------

test("createPromptOriginTracker: unseen text is terminal, recorded text is phone (once)", () => {
  const t = createPromptOriginTracker();
  assert.equal(t.classify("never typed here"), "terminal");
  t.record("run the tests");
  assert.equal(t.size, 1);
  assert.equal(t.classify("run the tests"), "phone");
  // The match is consumed, so a later identical (terminal) prompt is not mis-attributed.
  assert.equal(t.classify("run the tests"), "terminal");
  assert.equal(t.size, 0);
});

test("createPromptOriginTracker: matches never expire on time (steering + queued alike)", () => {
  const t = createPromptOriginTracker();
  t.record("deploy please");
  // A steering prompt can sit until the current turn reaches a safe boundary, a queued one
  // until the whole turn ends — however long that takes, its echo is still the phone's.
  assert.equal(t.classify("deploy please"), "phone");
  assert.equal(t.size, 0);
});

test("createPromptOriginTracker: forget releases a prompt whose relay send failed", () => {
  const t = createPromptOriginTracker();
  t.record("never delivered");
  t.forget("never delivered");
  assert.equal(t.size, 0);
  assert.equal(t.classify("never delivered"), "terminal");
});

test("createPromptOriginTracker: pending correlations are capped, oldest dropped first", () => {
  const t = createPromptOriginTracker({ maxPending: 2 });
  t.record("one");
  t.record("two");
  t.record("three");
  assert.equal(t.size, 2);
  assert.equal(t.classify("one"), "terminal");
  assert.equal(t.classify("two"), "phone");
  assert.equal(t.classify("three"), "phone");
});

test("createPromptOriginTracker: ignores non-string input", () => {
  const t = createPromptOriginTracker();
  t.record(undefined);
  t.record(42);
  t.forget(undefined);
  assert.equal(t.size, 0);
});

// ---- relay wiring ----------------------------------------------------------

test("relays a terminal-typed user.message to the phone as origin=terminal", async () => {
  await withRelay(async ({ channel, session }) => {
    session.emitEvent({ type: "user.message", id: "e1", data: { content: "typed at laptop" } });
    await flush();
    const echo = channel.sent.find((m) => m.eventSubtype === SUBTYPE.STREAM.USER_MESSAGE);
    assert.ok(echo, "expected a user_message echo");
    assert.equal(echo.msg.text, "typed at laptop");
    assert.equal(echo.msg.origin, "terminal");
    assert.equal(echo.msg.id, "e1");
  });
});

test("does NOT re-broadcast a phone-relayed prompt's echoed user.message", async () => {
  await withRelay(async ({ channel, session }) => {
    // Phone sends a prompt; the relay records it and forwards into the session.
    channel.emit(EVENT_TYPE.PROMPT, prompt("from my phone"));
    await flush();
    assert.deepEqual(session.prompts.at(-1), { prompt: "from my phone", mode: "immediate" });

    // The session then echoes it back as a user.message — must NOT be re-broadcast.
    session.emitEvent({ type: "user.message", id: "e2", data: { content: "from my phone" } });
    await flush();
    const echoes = channel.sent.filter(
      (m) => m.eventSubtype === SUBTYPE.STREAM.USER_MESSAGE && m.msg.text === "from my phone"
    );
    assert.equal(echoes.length, 0);
  });
});

test("does NOT re-broadcast a phone STEERING prompt echoed long after it was relayed", async () => {
  // Regression: a steering prompt sent while the agent is busy is held by the CLI until the
  // current turn reaches a safe boundary. When correlations expired on a timer, a slow turn
  // meant the echo arrived unclaimed, was classed 'terminal', and re-broadcast — so the phone
  // showed the message twice (once optimistically, once as a 'Laptop' bubble).
  await withRelay(async ({ channel, session }) => {
    channel.emit(EVENT_TYPE.PROMPT, prompt("steer me"));
    await flush();

    // A whole turn's worth of unrelated activity happens before the prompt is admitted.
    session.emitEvent({ type: "user.message", id: "e-other", data: { content: "typed at laptop" } });
    session.emitEvent({ type: "assistant.message", id: "a1", data: { content: "working" } });
    session.emitEvent({ type: "tool.execution_start", id: "t1", data: { toolCallId: "t1", toolName: "bash" } });
    await flush();

    session.emitEvent({ type: "user.message", id: "e3", data: { content: "steer me" } });
    await flush();
    const echoes = channel.sent.filter(
      (m) => m.eventSubtype === SUBTYPE.STREAM.USER_MESSAGE && m.msg.text === "steer me"
    );
    assert.equal(echoes.length, 0);
  });
});

test("re-broadcasts a phone prompt whose relay send failed, if it is later typed at the laptop", async () => {
  await withRelay(async ({ channel, session }) => {
    session.send = async () => {
      throw new Error("session gone");
    };
    channel.emit(EVENT_TYPE.PROMPT, prompt("never delivered"));
    await flush();

    // The prompt never reached the session, so this user.message really is terminal-typed.
    session.emitEvent({ type: "user.message", id: "e4", data: { content: "never delivered" } });
    await flush();
    const echo = channel.sent.find(
      (m) => m.eventSubtype === SUBTYPE.STREAM.USER_MESSAGE && m.msg.text === "never delivered"
    );
    assert.ok(echo, "expected the undelivered prompt's correlation to have been released");
    assert.equal(echo.msg.origin, "terminal");
  });
});

test("relays a queued phone prompt with enqueue delivery", async () => {
  await withRelay(async ({ channel, session }) => {
    channel.emit(EVENT_TYPE.PROMPT, prompt("after this", null, "enqueue"));
    await flush();
    assert.deepEqual(session.prompts.at(-1), { prompt: "after this", mode: "enqueue" });
  });
});

test("voice mode prefixes relayed prompts with a spoken-response directive, and stops when off", async () => {
  await withRelay(async ({ channel, session }) => {
    channel.emit(EVENT_TYPE.PROMPT, prompt("hello there"));
    await flush();
    assert.equal(session.prompts.at(-1).prompt, "hello there");

    channel.emit(EVENT_TYPE.CONTROL, voiceMode(true));
    await flush();
    channel.emit(EVENT_TYPE.PROMPT, prompt("what changed"));
    await flush();
    const spoken = session.prompts.at(-1).prompt;
    assert.match(spoken, /^\[Voice Mode is on/, "prompt is prefixed while voice mode is on");
    assert.ok(spoken.endsWith("what changed"), "the user's text is preserved after the directive");

    channel.emit(EVENT_TYPE.CONTROL, voiceMode(false));
    await flush();
    channel.emit(EVENT_TYPE.PROMPT, prompt("done now"));
    await flush();
    assert.equal(session.prompts.at(-1).prompt, "done now");
  });
});

test("skips skill-injected (source) and autopilot-continuation user messages", async () => {
  await withRelay(async ({ channel, session }) => {
    session.emitEvent({
      type: "user.message",
      id: "e3",
      data: { content: "hidden skill prompt", source: "skill-pdf" },
    });
    session.emitEvent({
      type: "user.message",
      id: "e4",
      data: { content: "auto continue", isAutopilotContinuation: true },
    });
    await flush();
    assert.equal(
      channel.sent.filter((m) => m.eventSubtype === SUBTYPE.STREAM.USER_MESSAGE).length,
      0,
    );
  });
});

test("answers a HISTORY_REQUEST with a control.history message", async () => {
  await withRelay(async ({ channel }) => {
    channel.emit(EVENT_TYPE.CONTROL, historyRequest(null, 50));
    await flush();
    const hist = channel.sent.find((m) => m.eventSubtype === SUBTYPE.CONTROL.HISTORY);
    assert.ok(hist, "expected a control.history response");
    // Unknown session id → empty page, but the shape must be correct.
    assert.deepEqual(hist.msg.items, []);
    assert.equal(hist.msg.nextCursor, null);
    assert.equal(hist.msg.hasMore, false);
    // A latest/backward request carries no forward cursor to echo.
    assert.equal(hist.msg.since, null);
  });
});

test("echoes the forward `since` cursor on a catch-up HISTORY_REQUEST", async () => {
  await withRelay(async ({ channel }) => {
    channel.emit(EVENT_TYPE.CONTROL, historyRequest(null, 50, 12));
    await flush();
    const hist = channel.sent.find((m) => m.eventSubtype === SUBTYPE.CONTROL.HISTORY);
    assert.ok(hist, "expected a control.history response");
    // The echo lets the phone route this page to forward catch-up (append) vs scrollback.
    assert.equal(hist.msg.since, 12);
  });
});

// ---- state snapshot (unified sync: connect-time truth) ----------------------
// On (re)connect / refresh / resume the phone sends a STATE_REQUEST; the ext replies with a
// state_snapshot so a fresh or MID-TURN join immediately shows working-vs-ready, the mode, and
// any prompts still pending at the terminal — instead of waiting for the next live event.

test("answers a STATE_REQUEST with a control.state_snapshot (safe idle defaults)", async () => {
  await withRelay(async ({ channel }) => {
    channel.emit(EVENT_TYPE.CONTROL, stateRequest());
    await flush();
    const snap = channel.sent.find((m) => m.eventSubtype === SUBTYPE.CONTROL.STATE_SNAPSHOT);
    assert.ok(snap, "expected a control.state_snapshot response");
    // The fake session exposes no metadata RPC → idle defaults, no pending prompts.
    assert.equal(snap.msg.busy, false);
    assert.equal(snap.msg.abortable, false);
    assert.equal(snap.msg.mode, null);
    assert.deepEqual(snap.msg.approvals, []);
    assert.deepEqual(snap.msg.elicitations, []);
  });
});

test("a STATE_REQUEST replays a still-open ask_user prompt to a late-joining phone", async () => {
  await withRelay(async ({ channel, session }) => {
    session.emitEvent({
      type: "elicitation.requested",
      id: "elX",
      data: {
        requestId: "req-late",
        message: "Still deciding?",
        mode: "form",
        requestedSchema: { type: "object", properties: {} },
      },
    });
    await flush();
    channel.emit(EVENT_TYPE.CONTROL, stateRequest());
    await flush();
    const snap = channel.sent
      .filter((m) => m.eventSubtype === SUBTYPE.CONTROL.STATE_SNAPSHOT)
      .at(-1);
    assert.ok(snap, "expected a state snapshot");
    // Pending prompts are carried as FLAT payloads (msg), so the phone reuses its renderers.
    assert.equal(snap.msg.elicitations.length, 1);
    assert.equal(snap.msg.elicitations[0].requestId, "req-late");
    assert.equal(snap.msg.elicitations[0].message, "Still deciding?");
  });
});

test("a STATE_REQUEST reflects busy/mode from the session metadata RPC when present", async () => {
  const channel = makeFakeChannel();
  const session = makeFakeSession();
  session.rpc.metadata = {
    async activity() {
      return { hasActiveWork: true, abortable: true };
    },
    async snapshot() {
      return { currentMode: "plan" };
    },
  };
  const relay = await attachRelay({ session, channel, channelId: "chan-1", heartbeatMs: 10_000_000 });
  try {
    channel.emit(EVENT_TYPE.CONTROL, stateRequest());
    await flush();
    const snap = channel.sent.find((m) => m.eventSubtype === SUBTYPE.CONTROL.STATE_SNAPSHOT);
    assert.ok(snap, "expected a state snapshot");
    assert.equal(snap.msg.busy, true);
    assert.equal(snap.msg.abortable, true);
    assert.equal(snap.msg.mode, "plan");
  } finally {
    await relay.stop("test", { announce: false });
  }
});

test("the heartbeat re-asserts busy from the activity RPC so a lost idle self-corrects", async () => {
  const channel = makeFakeChannel();
  const session = makeFakeSession();
  session.rpc.metadata = {
    async activity() {
      return { hasActiveWork: true, abortable: true };
    },
  };
  const relay = await attachRelay({ session, channel, channelId: "chan-1", heartbeatMs: 20 });
  try {
    await new Promise((r) => setTimeout(r, 55));
    const beat = channel.sent.find((m) => m.eventSubtype === SUBTYPE.CONTROL.HEARTBEAT);
    assert.ok(beat, "expected a heartbeat to be emitted");
    assert.equal(beat.msg.busy, true);
  } finally {
    await relay.stop("test", { announce: false });
  }
});

test("the heartbeat sends busy=null (unknown) when the host exposes no activity RPC", async () => {
  const channel = makeFakeChannel();
  const session = makeFakeSession(); // no metadata RPC
  const relay = await attachRelay({ session, channel, channelId: "chan-1", heartbeatMs: 20 });
  try {
    await new Promise((r) => setTimeout(r, 55));
    const beat = channel.sent.find((m) => m.eventSubtype === SUBTYPE.CONTROL.HEARTBEAT);
    assert.ok(beat, "expected a heartbeat to be emitted");
    // null, not false — the phone must keep its live busy rather than be forced idle each beat.
    assert.equal(beat.msg.busy, null);
  } finally {
    await relay.stop("test", { announce: false });
  }
});

test("the heartbeat re-affirms idle once after assistant.idle even when activity is unknown", async () => {
  const channel = makeFakeChannel();
  const session = makeFakeSession(); // no metadata RPC
  const relay = await attachRelay({ session, channel, channelId: "chan-1", heartbeatMs: 20 });
  try {
    session.emitEvent({ type: "assistant.idle", id: "idle-1", data: {} });
    await new Promise((r) => setTimeout(r, 35));
    const beat = channel.sent.find((m) => m.eventSubtype === SUBTYPE.CONTROL.HEARTBEAT);
    assert.ok(beat, "expected a heartbeat to be emitted");
    assert.equal(beat.msg.busy, false);
  } finally {
    await relay.stop("test", { announce: false });
  }
});

test("createElicitationRelay.snapshotPending replays open ask_user payloads, cleared on complete", async () => {
  const channel = makeFakeChannel();
  const session = makeFakeSession();
  const relay = createElicitationRelay({ session, channel });
  try {
    await relay.offer({
      requestId: "req-open",
      message: "Which env?",
      mode: "form",
      requestedSchema: { type: "object", properties: { env: { type: "string" } } },
    });
    // snapshotPending returns FLAT payloads (msg), ready to drop into a state snapshot.
    const snap = relay.snapshotPending();
    assert.equal(snap.length, 1);
    assert.equal(snap[0].requestId, "req-open");
    assert.equal(snap[0].message, "Which env?");
    // Resolving it (here or at the terminal) removes it from the snapshot.
    await relay.complete({ requestId: "req-open", action: "accept" });
    assert.deepEqual(relay.snapshotPending(), []);
  } finally {
    relay.close();
  }
});

test("relays a control.interrupt to the SDK turn-abort and notifies the phone", async () => {
  await withRelay(async ({ channel, session }) => {
    channel.emit(EVENT_TYPE.CONTROL, interrupt());
    await flush();
    assert.deepEqual(session.abortCalls, [{ reason: "remote_command" }]);
    const notice = channel.sent.find(
      (m) => m.eventSubtype === SUBTYPE.STREAM.LOG && /stopped from your phone/i.test(m.msg.message ?? "")
    );
    assert.ok(notice, "expected a stop notice to be relayed to the phone");
  });
});

test("invokes a whitelisted phone command via session.rpc.commands.invoke and relays success", async () => {
  await withRelay(async ({ channel, session }) => {
    channel.emit(EVENT_TYPE.CONTROL, invokeCommand("rename", "My Session"));
    await flush();
    assert.deepEqual(session.invokedCommands, [{ name: "rename", input: "My Session" }]);
    const ok = channel.sent.find(
      (m) => m.eventSubtype === SUBTYPE.STREAM.LOG && /Ran \/rename My Session/.test(m.msg.message ?? "")
    );
    assert.ok(ok, "expected a success notice relayed to the phone");
  });
});

test("omits input when invoking a no-arg command", async () => {
  await withRelay(async ({ channel, session }) => {
    channel.emit(EVENT_TYPE.CONTROL, invokeCommand("review"));
    await flush();
    assert.deepEqual(session.invokedCommands, [{ name: "review" }]);
  });
});

test("refuses a non-whitelisted command and never touches the SDK", async () => {
  await withRelay(async ({ channel, session }) => {
    channel.emit(EVENT_TYPE.CONTROL, invokeCommand("resume"));
    await flush();
    assert.deepEqual(session.invokedCommands, []);
    const warn = channel.sent.find(
      (m) => m.eventSubtype === SUBTYPE.STREAM.LOG && /isn't allowed from the phone/i.test(m.msg.message ?? "")
    );
    assert.ok(warn, "expected a not-allowed warning relayed to the phone");
  });
});

test("refuses a required-arg command with no argument", async () => {
  await withRelay(async ({ channel, session }) => {
    channel.emit(EVENT_TYPE.CONTROL, invokeCommand("rename"));
    await flush();
    assert.deepEqual(session.invokedCommands, []);
    const warn = channel.sent.find(
      (m) => m.eventSubtype === SUBTYPE.STREAM.LOG && /needs an argument/i.test(m.msg.message ?? "")
    );
    assert.ok(warn, "expected a needs-an-argument warning relayed to the phone");
  });
});

test("mode and model are session controls, not CLI commands the phone can run", async () => {
  await withRelay(async ({ channel, session }) => {
    channel.emit(EVENT_TYPE.CONTROL, invokeCommand("model", "auto"));
    channel.emit(EVENT_TYPE.CONTROL, invokeCommand("plan"));
    await flush();
    assert.deepEqual(session.invokedCommands, []);
    const refusals = channel.sent.filter(
      (m) => m.eventSubtype === SUBTYPE.STREAM.LOG && /isn't allowed from the phone/i.test(m.msg.message ?? ""),
    );
    assert.equal(refusals.length, 2);
  });
});

test("relays a resolved SDK command failure without a success-shaped fallback", async () => {
  await withRelay(async ({ channel, session }) => {
    session.rpc.commands.invoke = async (params) => {
      session.invokedCommands.push(params);
      return { success: false, error: { message: "Nothing to compact yet" } };
    };

    channel.emit(EVENT_TYPE.CONTROL, invokeCommand("compact"));
    await flush();

    const logs = channel.sent.filter((m) => m.eventSubtype === SUBTYPE.STREAM.LOG);
    assert.ok(logs.some((m) => /\/compact failed: Nothing to compact yet/i.test(m.msg.message ?? "")));
    assert.equal(logs.some((m) => /Ran \/compact/i.test(m.msg.message ?? "")), false);
  });
});

test("forwards turn lifecycle as activity busy=true on message_start, false on idle", async () => {
  await withRelay(async ({ channel, session }) => {
    // A turn begins with the assistant streaming text (no tool yet) — Stop must show here.
    session.emitEvent({ type: "assistant.message_start", id: "m1", data: {} });
    await flush();
    const start = channel.sent.find((m) => m.eventSubtype === SUBTYPE.STREAM.ACTIVITY);
    assert.ok(start, "expected an activity message on message_start");
    assert.equal(start.msg.busy, true);

    // The agent's loop goes idle → the turn is over, nothing left to abort.
    session.emitEvent({ type: "assistant.idle", id: "i1", data: {} });
    await flush();
    const idle = channel.sent.filter((m) => m.eventSubtype === SUBTYPE.STREAM.ACTIVITY).at(-1);
    assert.equal(idle.msg.busy, false);
  });
});

test("a tool-first turn still reports activity busy=true on tool start", async () => {
  await withRelay(async ({ channel, session }) => {
    session.emitEvent({
      type: "tool.execution_start",
      id: "t1",
      data: { toolCallId: "t1", toolName: "powershell", arguments: { command: "ls" } },
    });
    await flush();
    const busy = channel.sent.find((m) => m.eventSubtype === SUBTYPE.STREAM.ACTIVITY);
    assert.ok(busy && busy.msg.busy === true, "expected activity busy=true alongside the tool start");
  });
});

// ---- ask_user / elicitation (#64) ------------------------------------------
// The runtime emits elicitation.requested when the agent needs a structured answer.
// The relay must ferry the form to the phone, feed the phone's answer back into the
// SDK via respondToElicitation, dismiss the phone when any side answers, and never let
// a walked-away phone hang the turn (fail-safe cancel on timeout).

test("relays an elicitation.requested to the phone as an elicitation request envelope", async () => {
  await withRelay(async ({ channel, session }) => {
    session.emitEvent({
      type: "elicitation.requested",
      id: "el1",
      data: {
        requestId: "req-1",
        message: "Where should I deploy?",
        mode: "form",
        requestedSchema: { type: "object", properties: { env: { type: "string" } }, required: ["env"] },
        toolCallId: "tc-1",
      },
    });
    await flush();
    const req = channel.sent.find(
      (m) => m.eventType === EVENT_TYPE.ELICITATION && m.eventSubtype === SUBTYPE.ELICITATION.REQUEST,
    );
    assert.ok(req, "expected an elicitation.request relayed to the phone");
    assert.equal(req.msg.requestId, "req-1");
    assert.equal(req.msg.message, "Where should I deploy?");
    assert.equal(req.msg.requestedSchema.properties.env.type, "string");
  });
});

test("feeds a phone elicitation answer back into the SDK via handlePendingElicitation", async () => {
  await withRelay(async ({ channel, session }) => {
    session.emitEvent({
      type: "elicitation.requested",
      id: "el2",
      data: { requestId: "req-2", message: "Pick", mode: "form", requestedSchema: { type: "object", properties: {} } },
    });
    await flush();
    channel.emit(
      EVENT_TYPE.ELICITATION_RESPONSE,
      elicitationResponse("req-2", "accept", { env: "staging", migrate: true }),
    );
    await flush();
    assert.deepEqual(session.elicitationResponses, [
      { requestId: "req-2", result: { action: "accept", content: { env: "staging", migrate: true } } },
    ]);
  });
});

test("dismisses the phone form when any side completes the elicitation", async () => {
  await withRelay(async ({ channel, session }) => {
    session.emitEvent({
      type: "elicitation.completed",
      id: "el3",
      data: { requestId: "req-3", action: "accept" },
    });
    await flush();
    const done = channel.sent.find((m) => m.eventSubtype === SUBTYPE.ELICITATION.COMPLETE);
    assert.ok(done, "expected an elicitation.complete dismiss relayed to the phone");
    assert.equal(done.msg.requestId, "req-3");
    assert.equal(done.msg.action, "accept");
  });
});

test("keeps an unanswered elicitation pending until it is explicitly completed", async () => {
  const channel = makeFakeChannel();
  const session = makeFakeSession();
  const relay = createElicitationRelay({ session, channel });
  try {
    await relay.offer({
      requestId: "req-4",
      message: "still there?",
      mode: "form",
      requestedSchema: { type: "object", properties: {} },
    });
    await new Promise((r) => setTimeout(r, 45));
    assert.deepEqual(session.elicitationResponses, []);
    assert.equal(
      channel.sent.find((m) => m.eventSubtype === SUBTYPE.ELICITATION.COMPLETE),
      undefined,
      "the phone form must not be dismissed automatically",
    );
    assert.equal(relay.snapshotPending()[0]?.requestId, "req-4");

    await relay.complete({ requestId: "req-4", action: "cancel" });
    assert.deepEqual(relay.snapshotPending(), []);
  } finally {
    relay.close();
  }
});

// ---- permission decisions → native CLI decision kinds ----------------------
// The Copilot CLI native runtime (>= 1.0.66) only accepts the kebab-case decision
// kinds approve-once / approve-for-session / reject / user-not-available; returning
// the older "approved" / "denied-*" kinds throws "permission host returned malformed
// payload: unknown variant `approved`". These lock the phone decision → native mapping.

async function decideWith(optionId, raw) {
  const channel = makeFakeChannel();
  const relay = createPermissionRelay({ channel });
  try {
    const pending = relay.onPermissionRequest({ kind: "shell", toolName: "powershell" });
    await flush();
    const req = channel.sent.find((m) => m.eventSubtype === SUBTYPE.APPROVAL.REQUEST);
    assert.ok(req, "expected an approval request to be sent to the phone");
    channel.emit(EVENT_TYPE.DECISION, approvalDecision(req.msg.requestId, optionId, raw));
    return await pending;
  } finally {
    relay.close();
  }
}

test("an approve decision resolves to the native approve-once kind", async () => {
  assert.deepEqual(await decideWith("approved"), { kind: "approve-once" });
});

test("a deny decision resolves to the native reject kind with feedback", async () => {
  const result = await decideWith("denied-interactively-by-user");
  assert.equal(result.kind, "reject");
  assert.equal(typeof result.feedback, "string");
});

test("an exact native decision in raw is passed through, unknown raw kinds are not", async () => {
  assert.deepEqual(await decideWith("whatever", { kind: "approve-for-session", approval: {} }), {
    kind: "approve-for-session",
    approval: {},
  });
  // A stale/unknown raw kind must never leak to the runtime — it falls back to reject.
  const result = await decideWith("nope", { kind: "approved" });
  assert.equal(result.kind, "reject");
});

test("keeps a permission request pending until the phone decides", async () => {
  const channel = makeFakeChannel();
  const relay = createPermissionRelay({ channel });
  try {
    const resultPromise = relay.onPermissionRequest({ kind: "shell", toolName: "powershell" });
    await new Promise((r) => setTimeout(r, 45));
    const req = channel.sent.find((m) => m.eventSubtype === SUBTYPE.APPROVAL.REQUEST);
    assert.ok(req, "expected an approval request to be sent to the phone");
    assert.equal(req.msg.timeoutMs, undefined);
    assert.equal(req.msg.expiresAt, undefined);
    assert.equal(
      channel.sent.find((m) => m.eventSubtype === SUBTYPE.APPROVAL.COMPLETE),
      undefined,
      "the approval must not be dismissed automatically",
    );

    channel.emit(EVENT_TYPE.DECISION, approvalDecision(req.msg.requestId, "denied-interactively-by-user"));
    const result = await resultPromise;
    assert.equal(result.kind, "reject");
    const done = channel.sent.find((m) => m.eventSubtype === SUBTYPE.APPROVAL.COMPLETE);
    assert.equal(done?.msg.decision, "denied-interactively-by-user");
  } finally {
    relay.close();
  }
});

test("approval requests infer shell commands from nested invocation input before raw request fallback", async () => {
  const channel = makeFakeChannel();
  const logs = [];
  const relay = createPermissionRelay({ channel, logger: (message, options) => logs.push({ message, options }) });
  try {
    void relay.onPermissionRequest(
      { kind: "shell", toolCallId: "toolu_123" },
      { toolInput: { command: "npm test -w extension" } },
    );
    await flush();
    const req = channel.sent.find((m) => m.eventSubtype === SUBTYPE.APPROVAL.REQUEST);
    assert.ok(req, "expected an approval request to be sent to the phone");
    assert.deepEqual(req.msg.toolArgs, { command: "npm test -w extension" });
    assert.equal(logs.length, 0, "raw approval arguments must not be written to host diagnostics");
  } finally {
    relay.close();
  }
});

test("a phone decision echoes an approval_complete so other devices dismiss the banner", async () => {
  const channel = makeFakeChannel();
  const relay = createPermissionRelay({ channel });
  try {
    const pending = relay.onPermissionRequest({ kind: "shell", toolName: "powershell" });
    await flush();
    const req = channel.sent.find((m) => m.eventSubtype === SUBTYPE.APPROVAL.REQUEST);
    channel.emit(EVENT_TYPE.DECISION, approvalDecision(req.msg.requestId, "approved"));
    await pending;
    const done = channel.sent.find((m) => m.eventSubtype === SUBTYPE.APPROVAL.COMPLETE);
    assert.ok(done, "expected an approval_complete after the decision");
    assert.equal(done.msg.requestId, req.msg.requestId);
  } finally {
    relay.close();
  }
});

test("createPermissionRelay.snapshotPending replays pending approval payloads verbatim", async () => {
  const channel = makeFakeChannel();
  const relay = createPermissionRelay({ channel });
  try {
    void relay.onPermissionRequest({ kind: "shell", toolName: "powershell" });
    await flush();
    // snapshotPending returns FLAT payloads (msg).
    const snap = relay.snapshotPending();
    assert.equal(snap.length, 1);
    assert.equal(snap[0].toolName, "powershell");
    // The replayed payload reuses the SAME requestId sent to the phone, so a decision on the
    // replayed prompt still resolves the original pending entry.
    const sent = channel.sent.find((m) => m.eventSubtype === SUBTYPE.APPROVAL.REQUEST);
    assert.equal(snap[0].requestId, sent.msg.requestId);
    // Answering it removes it from the snapshot.
    channel.emit(EVENT_TYPE.DECISION, approvalDecision(sent.msg.requestId, "approved"));
    await flush();
    assert.deepEqual(relay.snapshotPending(), []);
  } finally {
    relay.close();
  }
});

// ---- recent turns buffer -----------------------------------------------------------------

test("records user/assistant entries in chronological order", () => {
  const buf = createRecentTurns();
  buf.recordUser("hi", 100, "u1");
  buf.recordAssistant("hello", 200, "a1");
  assert.deepEqual(buf.snapshot(), [
    { role: "user", text: "hi", ts: 100, id: "u1" },
    { role: "assistant", text: "hello", ts: 200, id: "a1" },
  ]);
});

test("recordAssistant replaces the last entry when the id matches (delta -> final)", () => {
  const buf = createRecentTurns();
  buf.recordUser("q", 1, "u1");
  buf.recordAssistant("partial", 2, "a1");
  buf.recordAssistant("partial and final", 3, "a1"); // same id -> replace, not append
  assert.equal(buf.size, 2);
  assert.deepEqual(buf.snapshot().at(-1), { role: "assistant", text: "partial and final", ts: 3, id: "a1" });
});

test("recordAssistant concatenates a distinct same-id segment instead of truncating (#116)", () => {
  const buf = createRecentTurns();
  buf.recordUser("q", 1, "u1");
  buf.recordAssistant("Let me check the file.", 2, "a1");
  // Same messageId resumes after an interleaved tool with a NON-superset segment → must not be lost.
  buf.recordAssistant("Done — it looks correct.", 3, "a1");
  assert.equal(buf.size, 2);
  assert.deepEqual(buf.snapshot().at(-1), {
    role: "assistant",
    text: "Let me check the file.\nDone — it looks correct.",
    ts: 3,
    id: "a1",
  });
});

test("recordAssistant appends a new bubble when the id differs", () => {
  const buf = createRecentTurns();
  buf.recordUser("q", 1, "u1");
  buf.recordAssistant("first", 2, "a1");
  buf.recordAssistant("second", 3, "a2");
  assert.equal(buf.size, 3);
  assert.deepEqual(
    buf.snapshot().map((e) => e.text),
    ["q", "first", "second"],
  );
});

test("ignores blank text and trims", () => {
  const buf = createRecentTurns();
  buf.recordUser("   ", 1, "u1");
  buf.recordAssistant("", 2, "a1");
  buf.recordUser("  spaced  ", 3, "u2");
  assert.equal(buf.size, 1);
  assert.deepEqual(buf.snapshot()[0], { role: "user", text: "spaced", ts: 3, id: "u2" });
});

test("caps to the last `max` TURNS (a user message starts a turn)", () => {
  const buf = createRecentTurns({ max: 2 });
  for (let i = 1; i <= 4; i++) {
    buf.recordUser(`u${i}`, i * 10, `u${i}`);
    buf.recordAssistant(`a${i}`, i * 10 + 1, `a${i}`);
  }
  // Only the last 2 turns survive.
  assert.deepEqual(
    buf.snapshot().map((e) => e.text),
    ["u3", "a3", "u4", "a4"],
  );
});

test("snapshot(limit) returns only the last N turns, ascending", () => {
  const buf = createRecentTurns();
  for (let i = 1; i <= 3; i++) {
    buf.recordUser(`u${i}`, i * 10, `u${i}`);
    buf.recordAssistant(`a${i}`, i * 10 + 1, `a${i}`);
  }
  assert.deepEqual(
    buf.snapshot(1).map((e) => e.text),
    ["u3", "a3"],
  );
  assert.deepEqual(
    buf.snapshot(2).map((e) => e.text),
    ["u2", "a2", "u3", "a3"],
  );
});

test("snapshot returns defensive copies (mutation does not corrupt the buffer)", () => {
  const buf = createRecentTurns();
  buf.recordUser("hi", 1, "u1");
  const snap = buf.snapshot();
  snap[0].text = "mutated";
  assert.equal(buf.snapshot()[0].text, "hi");
});

test("seed primes the buffer only when empty", () => {
  const buf = createRecentTurns();
  buf.seed([
    { role: "user", text: "seeded q", ts: 5, turnIndex: 1 },
    { role: "assistant", text: "seeded a", ts: 6, turnIndex: 1 },
  ]);
  assert.deepEqual(
    buf.snapshot().map((e) => e.text),
    ["seeded q", "seeded a"],
  );
  assert.deepEqual(
    buf.snapshot().map((e) => e.id),
    ["seed-1-user", "seed-1-assistant"],
  );

  // A second seed is a no-op once live turns exist.
  buf.recordUser("live q", 10, "u1");
  buf.seed([{ role: "user", text: "should be ignored", ts: 11, turnIndex: 2 }]);
  assert.ok(!buf.snapshot().some((e) => e.text === "should be ignored"));
});

test("falls back to the injected clock when ts is missing", () => {
  let clock = 4242;
  const buf = createRecentTurns({ now: () => clock });
  buf.recordUser("no ts", undefined, "u1");
  assert.equal(buf.snapshot()[0].ts, 4242);
});

// ---- watch levels after a rebind ---------------------------------------------------------------

test("a freshly bound relay streams nothing and keeps approvals at the laptop until the phone watches", async () => {
  const channel = makeFakeChannel();
  const session = makeFakeSession();
  const relay = await createRelay({ session, channel, heartbeatMs: 10_000_000, streamStore: await createSessionStreamStore({ persist: false }) });
  try {
    await flush();
    assert.ok(channel.sent.some((message) => message.eventSubtype === SUBTYPE.CONTROL.CHANNEL_UP), "the binding is announced");
    session.emitEvent({ type: "assistant.message", id: "a1", data: { content: "not yet" } });
    await flush();
    assert.equal(channel.sent.filter((message) => message.eventType === EVENT_TYPE.STREAM).length, 0);
    assert.equal((await relay.onPermissionRequest({ kind: "shell" })).kind, "user-not-available");

    // A dismissed session stays quiet after a reconnect, too: rebinding resets to "off".
    await watchInDetail(channel);
    const fresh = makeFakeChannel();
    await relay.rebind(fresh);
    session.emitEvent({ type: "assistant.message", id: "a2", data: { content: "still quiet" } });
    await flush();
    assert.equal(fresh.sent.filter((message) => message.eventType === EVENT_TYPE.STREAM).length, 0);

    await watchInDetail(fresh);
    session.emitEvent({ type: "assistant.message", id: "a3", data: { content: "now visible" } });
    await flush();
    assert.ok(fresh.sent.some((message) => message.msg?.content === "now visible"));
  } finally {
    await relay.stop("test", { announce: false });
  }
});

test("compact watches get one session_status per summary change and no heartbeats", async () => {
  const channel = makeFakeChannel();
  const session = makeFakeSession();
  const relay = await createRelay({ session, channel, heartbeatMs: 20, streamStore: await createSessionStreamStore({ persist: false }) });
  try {
    channel.emit(EVENT_TYPE.CONTROL, watchRequest("list", "compact", 60_000, { epoch: null, cursor: 0 }));
    await flush();
    const statuses = () => channel.sent.filter((message) => message.eventSubtype === SUBTYPE.CONTROL.SESSION_STATUS);
    assert.equal(statuses().length, 1, "the list starts from the current summary");
    session.emitEvent({ type: "assistant.message_start", data: {} });
    for (let index = 0; index < 5; index++) {
      session.emitEvent({ type: "tool.execution_start", data: { toolCallId: `t${index}`, toolName: "view", arguments: {} } });
      session.emitEvent({ type: "tool.execution_complete", data: { toolCallId: `t${index}`, toolName: "view", success: true } });
    }
    await flush();
    assert.deepEqual(statuses().map((message) => message.msg.busy), [null, true], "busy flips once; tool cards change nothing");
    session.emitEvent({ type: "assistant.message", id: "done", data: { content: "Finished" } });
    session.emitEvent({ type: "assistant.idle", data: {} });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(statuses().slice(2).map((message) => [message.msg.busy, message.msg.unseenReplies]), [[true, 1], [false, 1]]);
    assert.equal(channel.sent.filter((message) => message.eventSubtype === SUBTYPE.CONTROL.HEARTBEAT).length, 0);
  } finally {
    await relay.stop("test", { announce: false });
  }
});

test("compact watches last at least six minutes; detail watches at most two", () => {
  let clock = 0;
  const lease = createWatchLease({ now: () => clock });
  assert.equal(lease.update({ watchId: "list", level: "compact", leaseMs: 60_000 }).leaseMs, 6 * 60_000);
  assert.equal(lease.update({ watchId: "list", level: "compact" }).leaseMs, 6 * 60_000);
  assert.equal(lease.update({ watchId: "list", level: "compact", leaseMs: 60 * 60_000 }).leaseMs, 15 * 60_000);
  clock += 6 * 60_000 - 1;
  assert.equal(lease.level, "compact");
  assert.equal(lease.update({ watchId: "chat", level: "detail", leaseMs: 10 * 60_000 }).leaseMs, 120_000);
  assert.equal(lease.update({ watchId: "chat", level: "detail" }).leaseMs, 60_000);
});
