// Device-channel protocol: pairing kind, keypair export/import and the saved-session, forget and
// voice control factories. Kept dependency-free (node:test).
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  generateKeyPair,
  exportKeyPair,
  importKeyPair,
  deriveSessionKey,
  encryptJSON,
  decryptJSON,
} from "../crypto.mjs";
import { buildPairingPayload, parsePairingPayload, PAIR_KIND } from "../pairing.mjs";
import {
  EVENT_TYPE,
  SUBTYPE,
  sessionListRequest,
  sessionList,
  forgetDevice,
  voiceMode,
  isValidEnvelope,
} from "../messages.mjs";

test("pairing payloads are always Station (listener) payloads", () => {
  const payload = buildPairingPayload({ channelId: "c1", publicKeyB64: "AAAA", transport: { kind: "local" } });
  assert.equal(payload.kind, PAIR_KIND.LISTENER);
  const parsed = parsePairingPayload(JSON.stringify(payload));
  assert.equal(parsed.kind, PAIR_KIND.LISTENER);
  assert.equal(parsed.channelId, "c1");

  // A payload without a kind still parses as a Station payload.
  assert.equal(
    parsePairingPayload({ v: 1, channelId: "c2", pub: "x", transport: { kind: "local" } }).kind,
    PAIR_KIND.LISTENER,
  );
});

test("exportKeyPair -> importKeyPair round-trips a working ECDH identity", async () => {
  const laptop = await generateKeyPair();
  const exported = await exportKeyPair(laptop);
  assert.equal(exported.publicKeyB64, laptop.publicKeyB64);
  assert.ok(exported.privateKeyJwk && typeof exported.privateKeyJwk === "object");

  // Simulate the identity file surviving JSON serialization.
  const restored = await importKeyPair(JSON.parse(JSON.stringify({ privateKeyJwk: exported.privateKeyJwk })));
  assert.equal(restored.publicKeyB64, laptop.publicKeyB64, "public key survives export/import");

  // A phone deriving against the ORIGINAL public key must match the RESTORED private key.
  const phone = await generateKeyPair();
  const phoneKey = await deriveSessionKey(phone.privateKey, restored.publicKeyB64);
  const restoredKey = await deriveSessionKey(restored.privateKey, phone.publicKeyB64);
  const enc = await encryptJSON(phoneKey, { hello: "spawned" });
  assert.deepEqual(await decryptJSON(restoredKey, enc), { hello: "spawned" });
});

test("forgetDevice builds a valid CONTROL envelope", () => {
  const env = forgetDevice();
  assert.equal(env.eventType, EVENT_TYPE.CONTROL);
  assert.equal(env.eventSubtype, SUBTYPE.CONTROL.FORGET_DEVICE);
  assert.deepEqual(env.msg, {});
  assert.ok(isValidEnvelope(env));
});

test("voiceMode builds a CONTROL envelope with a boolean active flag", () => {
  const on = voiceMode(true);
  assert.equal(on.eventType, EVENT_TYPE.CONTROL);
  assert.equal(on.eventSubtype, SUBTYPE.CONTROL.VOICE_MODE);
  assert.equal(on.msg.active, true);
  assert.equal(voiceMode(0).msg.active, false, "coerces to boolean");
  assert.ok(isValidEnvelope(on));
});

test("sessionListRequest carries an optional clamped limit", () => {
  const bare = sessionListRequest();
  assert.equal(bare.eventType, EVENT_TYPE.CONTROL);
  assert.equal(bare.eventSubtype, SUBTYPE.CONTROL.SESSION_LIST_REQUEST);
  assert.ok(isValidEnvelope(bare));
  assert.equal("limit" in bare.msg, false, "omits limit when not given");
  assert.equal(sessionListRequest(20).msg.limit, 20);
  assert.equal("limit" in sessionListRequest(0).msg, false, "drops a non-positive limit");
  assert.equal("limit" in sessionListRequest(-5).msg, false);
  assert.equal(sessionListRequest(20, "/repo", "created").msg.sort, "created");
  assert.equal(sessionListRequest(20, "/repo", "created", "list-1").msg.requestId, "list-1");
  assert.equal("sort" in bare.msg, false, "older stations retain activity sorting");
});

test("sessionList filters malformed rows and normalizes fields", () => {
  const env = sessionList([
    { sessionId: "s1", title: "Fix bug", cwd: "/repo/web", repository: "web", branch: "main", updatedAt: 1000 },
    { sessionId: "s2", title: "", cwd: "/repo/api", repository: "", branch: "", updatedAt: undefined }, // blanks -> null
    { sessionId: "s3" }, // no cwd -> dropped
    { cwd: "/repo/no-id" }, // no sessionId -> dropped
    null, // junk -> dropped
  ]);
  assert.equal(env.eventType, EVENT_TYPE.CONTROL);
  assert.equal(env.eventSubtype, SUBTYPE.CONTROL.SESSION_LIST);
  assert.ok(isValidEnvelope(env));
  assert.equal(env.msg.sessions.length, 2, "only rows with sessionId AND cwd survive");
  assert.deepEqual(env.msg.sessions[0], {
    sessionId: "s1", title: "Fix bug", cwd: "/repo/web", repository: "web", branch: "main", updatedAt: 1000,
  });
  assert.deepEqual(env.msg.sessions[1], {
    sessionId: "s2", title: null, cwd: "/repo/api", repository: null, branch: null, updatedAt: null,
  });
  assert.deepEqual(sessionList(null).msg.sessions, [], "tolerates a nullish list");
  assert.equal(sessionList([{ sessionId: "app-session", cwd: "/repo", running: true }]).msg.sessions[0].running, true);
  assert.equal(sessionList([{ sessionId: "unknown", cwd: "/repo", running: "true" }]).msg.sessions[0].running, undefined);
  assert.equal(sessionList([{ sessionId: "dated", cwd: "/repo", createdAt: 500 }]).msg.sessions[0].createdAt, 500);
  assert.deepEqual(sessionList([], [{ cwd: "/repo", count: 2, updatedAt: 10 }], {
    requestId: "list-2",
    cwd: "/repo",
    sort: "created",
  }).msg, {
    requestId: "list-2",
    cwd: "/repo",
    sort: "created",
    sessions: [],
    folders: [{ cwd: "/repo", count: 2, updatedAt: 10 }],
  });
  assert.equal(sessionList([], null, { errorCode: "session-store-unavailable" }).msg.errorCode, "session-store-unavailable");
});
