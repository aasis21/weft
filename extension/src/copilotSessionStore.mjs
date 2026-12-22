// SPDX-License-Identifier: Apache-2.0
// Read-only access to the Copilot CLI's own session store (~/.copilot/session-store.db)
// for the chat title (summary) and conversation history (turns). This is the SAME data
// the CLI session picker shows, so Weft's phone stays in sync with the terminal without
// depending on the experimental session-metadata RPC. node:sqlite ships built-in on
// Node 24 (no flag).
//
// node:sqlite is synchronous and the store is another process's live file, so every query (and
// the folder-exists check on its rows) runs on a worker thread (offThread.mjs) with a 5 s limit.
// A slow or locked store makes a read fail like an unreadable one ("store unavailable"); it never
// blocks Station's or a session's event loop.
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  HISTORY_PAGE_DEFAULT,
  HISTORY_PAGE_MAX,
  SESSION_LIST_DEFAULT,
  SESSION_LIST_MAX,
  clipText,
} from "@aasis21/weft-shared";
import { createOffThreadRunner } from "./offThread.mjs";
import { timeAsync } from "./slowOperations.mjs";

const DB_PATH = join(homedir(), ".copilot", "session-store.db");
export const SESSION_STORE_TIMEOUT_MS = 5_000;

// Runs inside the worker: self-contained by design (see offThread.mjs).
function querySessionStore({ dbPath, sql, params, mode, existingDirectoryColumn }) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const { statSync } = process.getBuiltinModule("node:fs");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const statement = db.prepare(sql);
    if (mode === "get") return statement.get(...params) ?? null;
    const rows = statement.all(...params);
    if (!existingDirectoryColumn) return rows;
    // A resumable session whose cwd was deleted (e.g. a removed worktree) can't be resumed.
    return rows.filter((row) => {
      const dir = row?.[existingDirectoryColumn];
      try {
        return typeof dir === "string" && dir.length > 0 && statSync(dir).isDirectory();
      } catch {
        return false;
      }
    });
  } finally {
    db.close();
  }
}

/** The store's worker. Tests may `configure({ handler, timeoutMs })` it to simulate a hung store. */
export const sessionStoreReader = createOffThreadRunner({
  name: "session_store.query", handler: querySessionStore, timeoutMs: SESSION_STORE_TIMEOUT_MS, idleMs: 30_000,
});

function query(dbPath, sql, params, { mode = "all", existingDirectoryColumn = null } = {}) {
  return timeAsync("session_store.query", () => sessionStoreReader.call({ dbPath, sql, params, mode, existingDirectoryColumn }));
}

/**
 * The chat title ("summary") the CLI derives for a session as the conversation grows.
 * Returns "" for an unknown session or if the store can't be read (older Node without
 * node:sqlite, missing DB, locked file, …) — the caller falls back to the cwd basename.
 */
export async function readSummary(sessionId, dbPath = DB_PATH) {
  if (!sessionId) return "";
  try {
    const row = await query(dbPath, "SELECT summary FROM sessions WHERE id = ?", [sessionId], { mode: "get" });
    return (row && row.summary) || "";
  } catch {
    return "";
  }
}

/**
 * A page of conversation history for a session. Reads the CLI's `turns` table (one row per
 * completed turn = user_message + final assistant_response, text only). Each turn yields up to two
 * HistoryItems: `{ turnIndex, role, text, ts }`, returned ascending for display. The in-flight turn
 * has a NULL assistant_response → its assistant item is skipped.
 *
 * Cursor-based pagination on `turn_index`, one of three directions (backward is the default):
 *  - `since` (exclusive)  — FORWARD catch-up: turns with `turn_index > since`, oldest-first. Takes
 *    precedence over `before` when both are given. `nextCursor` = highest turn_index in the page.
 *  - `before` (exclusive) — BACKWARD scrollback: turns with `turn_index < before`; null = latest.
 *    `nextCursor` = lowest turn_index in the page (the next older page's `before`).
 *  - `limit` — clamped to HISTORY_PAGE_MAX so each encrypted broadcast stays small.
 * Returns `{ items, nextCursor, hasMore }`; `nextCursor` continues in the SAME direction (or null
 * when nothing more remains). Returns an empty page on any read failure (missing DB, old Node, …).
 */
export async function readHistory(
  sessionId,
  { before = null, since = null, limit } = {},
  dbPath = DB_PATH,
) {
  const empty = { items: [], nextCursor: null, hasMore: false };
  if (!sessionId) return empty;
  const pageSize = clampLimit(limit);
  const forward = Number.isFinite(since);
  try {
    // Fetch one extra row to detect whether more turns remain (hasMore).
    let sql;
    let params;
    if (forward) {
      // Forward catch-up: turns NEWER than `since`, oldest-first so gap pages fill in order.
      sql =
        "SELECT turn_index, user_message, assistant_response, timestamp FROM turns " +
        "WHERE session_id = ? AND turn_index > ? ORDER BY turn_index ASC LIMIT ?";
      params = [sessionId, since, pageSize + 1];
    } else {
      const hasCursor = Number.isFinite(before);
      sql =
        "SELECT turn_index, user_message, assistant_response, timestamp FROM turns " +
        "WHERE session_id = ?" +
        (hasCursor ? " AND turn_index < ?" : "") +
        " ORDER BY turn_index DESC LIMIT ?";
      params = hasCursor ? [sessionId, before, pageSize + 1] : [sessionId, pageSize + 1];
    }
    const rows = await query(dbPath, sql, params);

    const hasMore = rows.length > pageSize;
    const page = hasMore ? rows.slice(0, pageSize) : rows;
    // Cursor to continue in the SAME direction: forward pages end on the NEWEST turn (highest
    // index), backward pages end on the OLDEST turn (lowest index) — both are page[last].
    const nextCursor = hasMore ? page[page.length - 1].turn_index : null;

    if (!forward) page.reverse(); // backward pages come DESC; flip to ascending for display
    const items = [];
    for (const r of page) {
      const ts = parseTs(r.timestamp);
      const u = (r.user_message || "").trim();
      const a = (r.assistant_response || "").trim();
      if (u) items.push({ turnIndex: r.turn_index, role: "user", text: clipText(u), ts });
      if (a) items.push({ turnIndex: r.turn_index, role: "assistant", text: clipText(a), ts });
    }
    return { items, nextCursor, hasMore };
  } catch {
    return empty;
  }
}

/**
 * The highest `turn_index` recorded for a session (its most recent committed turn), or null when
 * the session has no turns yet or the store can't be read. Used as the phone's forward cursor so a
 * post-away catch-up knows where "now" is (carried on the heartbeat and in the state snapshot).
 */
export async function readLatestTurnIndex(sessionId, dbPath = DB_PATH) {
  if (!sessionId) return null;
  try {
    const row = await query(dbPath, "SELECT MAX(turn_index) AS maxTurn FROM turns WHERE session_id = ?", [sessionId], { mode: "get" });
    const max = row && row.maxTurn;
    return Number.isFinite(max) ? max : null;
  } catch {
    return null;
  }
}

function clampLimit(limit) {
  const n = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : HISTORY_PAGE_DEFAULT;
  return Math.min(n, HISTORY_PAGE_MAX);
}

function clampSessionLimit(limit) {
  const n = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : SESSION_LIST_DEFAULT;
  return Math.min(n, SESSION_LIST_MAX);
}

/**
 * The machine's most-recently-active resumable CLI sessions, newest-first, for the phone's
 * "Resume a session" list. Reads the CLI's `sessions` table directly (same store the terminal
 * session picker uses) so the phone stays in sync without any CLI RPC. Each row maps to
 * `{ sessionId, title, cwd, repository, branch, updatedAt }`:
 *  - `title` is the CLI-derived chat summary, falling back to the cwd basename when empty.
 *  - `updatedAt` is epoch ms of the session's last activity (store `updated_at`), for "2h ago".
 * Sessions whose `cwd` no longer exists on disk are filtered out (a resume needs a valid working
 * directory). `limit` is clamped to SESSION_LIST_MAX. Pass `cwd` to restrict the query to one
 * folder: the cap applies to the *result*, so filtering here rather than on the phone is the
 * difference between seeing a busy folder's whole history and seeing whichever two of its sessions
 * happened to survive a global newest-50 cut. Returns [] on any read failure (older Node without
 * node:sqlite, missing/locked/slow DB, …) so the caller degrades to an empty list; `strict` throws instead.
 */
export async function listSessions({ limit, cwd, sort = "activity", strict = false } = {}, dbPath = DB_PATH) {
  const pageSize = clampSessionLimit(limit);
  const folder = typeof cwd === "string" && cwd.trim() ? cwd.trim() : null;
  const orderColumn = sort === "created" ? "created_at" : "updated_at";
  try {
    const columns = "SELECT id, cwd, repository, branch, summary, created_at, updated_at FROM sessions ";
    const rows = folder
      ? await query(dbPath, `${columns}WHERE cwd = ? ORDER BY ${orderColumn} DESC, id LIMIT ?`, [folder, pageSize], { existingDirectoryColumn: "cwd" })
      : await query(dbPath, `${columns}WHERE cwd IS NOT NULL ORDER BY ${orderColumn} DESC, id LIMIT ?`, [pageSize], { existingDirectoryColumn: "cwd" });
    const sessions = [];
    for (const r of rows) {
      if (!r || !r.id || !r.cwd) continue;
      const title = (r.summary || "").trim() || basename(r.cwd) || r.cwd;
      sessions.push({
        sessionId: r.id,
        title,
        cwd: r.cwd,
        repository: (r.repository || "").trim() || null,
        branch: (r.branch || "").trim() || null,
        updatedAt: parseTs(r.updated_at),
        createdAt: parseTs(r.created_at) || null,
      });
    }
    return sessions;
  } catch (error) {
    if (strict) throw new Error("Copilot session store could not be read.", { cause: error });
    return [];
  }
}

/**
 * Real per-folder session counts across the WHOLE store, newest folder first. The phone's folder
 * picker used to count whatever page it happened to be given, so a folder with a hundred sessions
 * could advertise "(2)" simply because the newest fifty rows belonged to somewhere else. Folders
 * whose directory no longer exists are omitted, matching listSessions.
 */
export async function listSessionFolders(dbPath = DB_PATH, { strict = false } = {}) {
  try {
    const rows = await query(dbPath,
      "SELECT cwd, COUNT(*) AS n, MAX(updated_at) AS newest FROM sessions " +
        "WHERE cwd IS NOT NULL GROUP BY cwd ORDER BY newest DESC",
      [], { existingDirectoryColumn: "cwd" });
    const folders = [];
    for (const r of rows) {
      if (!r || !r.cwd) continue;
      folders.push({ cwd: r.cwd, count: Number(r.n) || 0, updatedAt: parseTs(r.newest) });
    }
    return folders;
  } catch (error) {
    if (strict) throw new Error("Copilot folder list could not be read.", { cause: error });
    return [];
  }
}

/**
 * The working directory recorded for a single CLI session id, or null when the session is unknown
 * or the store can't be read. Used by the listener to spawn `copilot --resume=<id>` in the session's
 * own cwd (and to re-validate that cwd still exists at resume time, guarding against a worktree
 * deleted between listing and resuming).
 */
export async function readSessionCwd(sessionId, dbPath = DB_PATH) {
  if (!sessionId) return null;
  try {
    const row = await query(dbPath, "SELECT cwd FROM sessions WHERE id = ?", [sessionId], { mode: "get" });
    return (row && row.cwd) || null;
  } catch {
    return null;
  }
}

export async function readSession(sessionId, dbPath = DB_PATH) {
  if (!sessionId) return null;
  try {
    const row = await query(dbPath,
      "SELECT id, cwd, repository, branch, summary, created_at, updated_at FROM sessions WHERE id = ?", [sessionId], { mode: "get" });
    if (!row?.id || !row.cwd) return null;
    return {
      sessionId: row.id,
      title: (row.summary || "").trim() || basename(row.cwd) || row.cwd,
      cwd: row.cwd,
      repository: (row.repository || "").trim() || null,
      branch: (row.branch || "").trim() || null,
      updatedAt: parseTs(row.updated_at),
      createdAt: parseTs(row.created_at) || null,
    };
  } catch {
    return null;
  }
}

/** CLI stores `timestamp` as ISO-8601 text; normalize to epoch ms (0 if unparseable). */
function parseTs(raw) {
  if (raw == null) return 0;
  if (typeof raw === "number") return raw;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? 0 : ms;
}
