// Contract tests for the 0.3 Station protocol (shared/stationProtocol.mjs).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  STATION_TOPIC,
  STATION_FRAME,
  STATION_STATUS,
  LAUNCH_STATE,
  sessionFrame,
  parseSessionFrame,
  parseStationFrame,
  stationHello,
  stationSnapshot,
  stationStatus,
  stationStart,
  stationResume,
  stationLaunch,
  stationDenied,
  stationPing,
  normalizeSessionSummary,
  normalizeFolderSummary,
  isValidSessionId,
} from "../stationProtocol.mjs";

describe("session frames", () => {
  test("wrap and unwrap a session event without changing it", () => {
    const message = { eventType: "stream", eventSubtype: "assistant_delta", msg: { text: "hi" } };
    const parsed = parseSessionFrame(sessionFrame("s-1", message));
    assert.deepEqual(parsed, { sessionId: "s-1", message });
  });

  test("ignore SecureChannel identity stamped on the outer frame", () => {
    const outer = { ...sessionFrame("s-1", { eventType: "prompt" }), sessionId: "spoofed", channelId: "c" };
    assert.equal(parseSessionFrame(outer).sessionId, "s-1");
  });

  test("reject malformed, nested and unsafe session frames", () => {
    assert.equal(parseSessionFrame(null), null);
    assert.equal(parseSessionFrame({ eventType: "session", routeSessionId: "s", message: "x" }), null);
    assert.equal(parseSessionFrame({ eventType: "session", routeSessionId: "../x", message: { eventType: "prompt" } }), null);
    assert.equal(parseSessionFrame({ eventType: "session", routeSessionId: "s", message: { eventType: "session" } }), null);
    assert.throws(() => sessionFrame("", { eventType: "prompt" }));
    assert.throws(() => sessionFrame("s", { nope: true }));
  });

  test("session ids reject separators, whitespace and oversize values", () => {
    assert.equal(isValidSessionId("0b9c-uuid"), true);
    for (const bad of ["", "a b", "a/b", "a\\b", "x".repeat(201), 5, null]) assert.equal(isValidSessionId(bad), false);
  });
});

describe("station frames", () => {
  test("every builder output passes the parser", () => {
    const frames = [
      stationHello({ appVersion: "0.3.0", activeSessionId: "s-1" }),
      stationSnapshot({ stationVersion: "0.3.0", deviceName: "laptop", status: STATION_STATUS.ONLINE }),
      stationStatus(STATION_STATUS.TUNNEL_REPAIRING, { detail: "restarting host" }),
      stationPing("1"),
      stationStart({ requestId: "r", folder: "C:\\repo" }),
      stationResume({ requestId: "r", sessionId: "s-1" }),
      stationLaunch({ requestId: "r", state: LAUNCH_STATE.CONNECTED, sessionId: "s-1" }),
      stationDenied({ request: "start", reason: "folder-not-allowed", requestId: "r" }),
    ];
    for (const f of frames) {
      assert.equal(f.eventType, STATION_TOPIC.STATION);
      assert.equal(f.v, 4);
      assert.ok(parseStationFrame(f), `parser rejected ${f.eventSubtype}`);
    }
  });

  test("parser rejects unknown subtypes, unknown states and missing fields", () => {
    assert.equal(parseStationFrame({ eventType: "station", eventSubtype: "explode" }), null);
    assert.equal(parseStationFrame({ eventType: "station", eventSubtype: STATION_FRAME.STATUS, status: "fine" }), null);
    assert.equal(parseStationFrame({ eventType: "station", eventSubtype: STATION_FRAME.START, requestId: "r", folder: "" }), null);
    assert.equal(parseStationFrame({ eventType: "station", eventSubtype: STATION_FRAME.RESUME, requestId: "r", sessionId: "a b" }), null);
    assert.equal(parseStationFrame({ eventType: "station", eventSubtype: STATION_FRAME.LAUNCH, requestId: "r", state: "maybe" }), null);
  });

  test("hello drops an invalid active session and defaults to foreground", () => {
    const hello = stationHello({ activeSessionId: "bad id" });
    assert.equal(hello.activeSessionId, null);
    assert.equal(hello.foreground, true);
  });

  test("snapshot drops invalid sessions and folders", () => {
    const snap = stationSnapshot({
      stationVersion: "0.3.0", deviceName: "d", status: STATION_STATUS.ONLINE,
      sessions: [{ sessionId: "ok" }, { sessionId: "" }, null],
      folders: [{ path: "C:\\a\\repo", start: true }, { path: "" }],
    });
    assert.deepEqual(snap.sessions.map((s) => s.sessionId), ["ok"]);
    assert.deepEqual(snap.folders.map((f) => f.name), ["repo"]);
  });
});

describe("summaries", () => {
  test("session summary fills safe defaults", () => {
    assert.deepEqual(normalizeSessionSummary({ sessionId: "s", host: "weird", pendingApprovals: -1, busy: "yes" }), {
      sessionId: "s", title: "", cwd: "", host: "cli", connectedAt: null, lastActivityAt: null,
      busy: null, pendingApprovals: 0, pendingForms: 0,
    });
  });

  test("folder summary derives a name from either separator", () => {
    assert.equal(normalizeFolderSummary({ path: "/home/me/proj/" }).name, "proj");
    assert.equal(normalizeFolderSummary({ path: "C:\\work\\axon", name: "Axon" }).name, "Axon");
  });
});
