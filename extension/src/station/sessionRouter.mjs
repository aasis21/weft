// SPDX-License-Identifier: Apache-2.0
//
// Station's table of live Copilot sessions, built from pipe connections (pipe.mjs): hello opens an
// entry, meta keeps its summary fresh, bye or a closed pipe ends it. A connected pipe is the proof
// a session is alive; no registry files, no process probes.
//
// The router also decides, per session, whether the phone may see it right now:
//   routable = phone ready (bound and said hello) AND the policy shows the session.
// Each session is told with a `phone{connected, visible}` frame ONLY when that changes, so with
// no phone every session stays detached and nothing flows toward the channel.
import { normalizeSessionSummary, DENIAL_REASON } from "@aasis21/weft-shared";
import { PIPE_FRAME } from "./pipe.mjs";

export function createSessionRouter({
  isVisible = () => false,
  onSessionsChanged = () => {},
  onSessionMessage = () => {},
  onSessionConnected = () => {},
  onSessionEnded = () => {},
  onVisibilityRequest = () => {},
  now = Date.now,
} = {}) {
  /** sessionId -> entries, newest last; only the newest is active (a duplicate process waits). */
  const sessions = new Map();
  let phoneReady = false;

  const active = (sessionId) => sessions.get(sessionId)?.at(-1) ?? null;
  const summary = (entry) => ({
    sessionId: entry.sessionId,
    title: entry.meta.title || entry.hello.title || "",
    cwd: entry.hello.cwd,
    host: entry.hello.host,
    connectedAt: entry.connectedAt,
    lastActivityAt: entry.meta.lastActivityAt ?? null,
    busy: typeof entry.meta.busy === "boolean" ? entry.meta.busy : null,
    pendingApprovals: entry.meta.pendingApprovals ?? 0,
    pendingForms: entry.meta.pendingForms ?? 0,
  });
  const visibleNow = (entry) => {
    try {
      return isVisible({ sessionId: entry.sessionId, cwd: entry.hello.cwd }) === true;
    } catch {
      return false;
    }
  };

  function tell(entry) {
    const isActive = active(entry.sessionId) === entry;
    const visible = isActive && visibleNow(entry);
    const connected = isActive && phoneReady;
    if (entry.told && entry.told.connected === connected && entry.told.visible === visible) return;
    const first = entry.told === null;
    entry.told = { connected, visible };
    entry.connection.send(first
      ? { t: PIPE_FRAME.WELCOME, phoneConnected: connected, visible }
      : { t: PIPE_FRAME.PHONE, connected, visible });
  }

  function changed() {
    try {
      onSessionsChanged();
    } catch {
      // observers are best-effort
    }
  }

  function remove(entry, byeReason) {
    const list = sessions.get(entry.sessionId);
    if (!list) return;
    const index = list.indexOf(entry);
    if (index === -1) return;
    const wasActive = index === list.length - 1;
    list.splice(index, 1);
    if (!list.length) sessions.delete(entry.sessionId);
    if (wasActive && list.length) tell(list.at(-1));
    if (wasActive && !list.length) {
      try {
        onSessionEnded(entry.sessionId, { abnormal: byeReason === null, reason: byeReason ?? "closed" });
      } catch {
        // observers are best-effort
      }
    }
    changed();
  }

  return {
    /** A pipe connection passed hello (pipe.mjs onSession). */
    attach(connection) {
      const hello = connection.hello;
      const entry = {
        sessionId: hello.sessionId,
        hello,
        connection,
        connectedAt: now(),
        meta: { title: hello.title },
        told: null,
      };
      const list = sessions.get(entry.sessionId) ?? [];
      const previous = list.at(-1) ?? null;
      list.push(entry);
      sessions.set(entry.sessionId, list);
      if (previous) tell(previous);
      connection.onFrame((frame) => {
        if (frame.t === PIPE_FRAME.META) {
          const next = { ...entry.meta };
          if (typeof frame.title === "string") next.title = frame.title.slice(0, 200);
          if (typeof frame.busy === "boolean" || frame.busy === null) next.busy = frame.busy;
          for (const field of ["pendingApprovals", "pendingForms"]) {
            if (Number.isSafeInteger(frame[field]) && frame[field] >= 0) next[field] = frame[field];
          }
          if (Number.isFinite(frame.lastActivityAt)) next.lastActivityAt = frame.lastActivityAt;
          if (JSON.stringify(next) === JSON.stringify(entry.meta)) return;
          entry.meta = next;
          if (active(entry.sessionId) === entry) changed();
          return;
        }
        if (frame.t === PIPE_FRAME.MSG) {
          if (active(entry.sessionId) !== entry || !entry.told?.connected || !entry.told?.visible) return;
          if (!frame.m || typeof frame.m !== "object" || typeof frame.m.eventType !== "string") return;
          onSessionMessage(entry.sessionId, frame.m);
          return;
        }
        if (frame.t === PIPE_FRAME.VISIBILITY && typeof frame.visible === "boolean") {
          onVisibilityRequest(entry.sessionId, frame.visible);
        }
      });
      connection.onClose((byeReason) => remove(entry, byeReason));
      tell(entry);
      try {
        onSessionConnected(entry.sessionId, hello);
      } catch {
        // observers are best-effort
      }
      changed();
      return entry;
    },
    /** Phone ready state changed: tell every session whose routing changed. */
    setPhoneReady(ready) {
      if (phoneReady === ready) return;
      phoneReady = ready;
      for (const list of sessions.values()) for (const entry of list) tell(entry);
    },
    get phoneReady() {
      return phoneReady;
    },
    /** Policy changed: re-evaluate every session's visibility and refresh the session list. */
    refresh() {
      for (const list of sessions.values()) for (const entry of list) tell(entry);
      changed();
    },
    /**
     * Route one phone message to a session. Returns null when delivered, else a DENIAL_REASON.
     */
    deliver(sessionId, message) {
      const entry = active(sessionId);
      if (!entry) return DENIAL_REASON.SESSION_NOT_FOUND;
      if (!visibleNow(entry)) return DENIAL_REASON.SESSION_HIDDEN;
      if (!entry.told?.connected || !entry.told?.visible) return DENIAL_REASON.SESSION_HIDDEN;
      return entry.connection.send({ t: PIPE_FRAME.MSG, m: message }) ? null : DENIAL_REASON.SESSION_NOT_FOUND;
    },
    has(sessionId) {
      return Boolean(active(sessionId));
    },
    /** Send a pipe frame to a session's active connection (Station housekeeping, e.g. reload). */
    send(sessionId, frame) {
      return active(sessionId)?.connection.send(frame) === true;
    },
    /** Every active session's id and Weft version. */
    list() {
      return [...sessions.keys()].map((sessionId) => ({ sessionId, version: active(sessionId).hello.version }));
    },
    /** The active entry's hello and summary, or null. */
    get(sessionId) {
      const entry = active(sessionId);
      return entry ? { ...summary(entry), visible: visibleNow(entry), pid: entry.hello.pid, version: entry.hello.version } : null;
    },
    /** SessionSummary list. `visibleOnly` filters by policy (what the phone may see). */
    summaries({ visibleOnly = true } = {}) {
      const result = [];
      for (const sessionId of sessions.keys()) {
        const entry = active(sessionId);
        const visible = visibleNow(entry);
        if (visibleOnly && !visible) continue;
        const normalized = normalizeSessionSummary(summary(entry));
        if (normalized) result.push(visibleOnly ? normalized : { ...normalized, visible });
      }
      return result.sort((a, b) => (b.lastActivityAt ?? b.connectedAt ?? 0) - (a.lastActivityAt ?? a.connectedAt ?? 0));
    },
    counts() {
      let visible = 0;
      let hidden = 0;
      for (const sessionId of sessions.keys()) {
        if (visibleNow(active(sessionId))) visible += 1;
        else hidden += 1;
      }
      return { visible, hidden };
    },
    get size() {
      return sessions.size;
    },
    /** Station shutdown: drop every pipe. */
    closeAll() {
      for (const list of sessions.values()) for (const entry of list) entry.connection.close();
    },
  };
}
