import { preferencesStorage } from '@/services/persistence/preferencesStorage';
import { saveCriticalPreference } from './storageJanitor';

const SESSIONS_KEY = 'weft.sessions.v2';
let mutationQueue: Promise<void> = Promise.resolve();

/** What the phone remembers about one session across app restarts. */
export interface SavedSession {
  /** `${deviceChannelId}:${sessionId}` (see sessionKey). */
  key: string;
  deviceChannelId: string;
  sessionId: string;
  title: string | null;
  /** Most recent real title reported by Copilot, retained separately from a phone-local label. */
  reportedTitle?: string | null;
  /** True once the user renamed this session on the phone. */
  renamed?: boolean;
  cwd: string | null;
  addedAt: number;
  /** Last real host activity (ms), for ordering and "N ago". */
  lastEventAt?: number | null;
  /** When the phone last saw the session closed on the laptop; drives the auto-delete. */
  endedAt?: number | null;
  pinned?: boolean;
  archived?: boolean;
  unread?: boolean;
  unreadCount?: number;
}

export interface SessionsStore {
  sessions: SavedSession[];
  lastActiveKey: string | null;
  /** Sessions the user removed while the laptop still lists them; not re-added until they end. */
  dismissedKeys: string[];
}

const EMPTY: SessionsStore = { sessions: [], lastActiveKey: null, dismissedKeys: [] };

function isSavedSession(value: unknown): value is SavedSession {
  const session = value as Partial<SavedSession> | undefined;
  return !!session && typeof session === 'object' &&
    typeof session.key === 'string' && typeof session.deviceChannelId === 'string' &&
    typeof session.sessionId === 'string' && session.key === `${session.deviceChannelId}:${session.sessionId}`;
}

async function readStore(): Promise<SessionsStore> {
  try {
    const raw = await preferencesStorage.getItem(SESSIONS_KEY);
    if (!raw) return { ...EMPTY };
    const parsed = JSON.parse(raw) as { sessions?: unknown; lastActiveKey?: unknown; dismissedKeys?: unknown };
    return {
      sessions: Array.isArray(parsed.sessions) ? parsed.sessions.filter(isSavedSession) : [],
      lastActiveKey: typeof parsed.lastActiveKey === 'string' ? parsed.lastActiveKey : null,
      dismissedKeys: Array.isArray(parsed.dismissedKeys)
        ? parsed.dismissedKeys.filter((key): key is string => typeof key === 'string')
        : [],
    };
  } catch {
    return { ...EMPTY };
  }
}

async function writeStore(store: SessionsStore): Promise<void> {
  await saveCriticalPreference(SESSIONS_KEY, JSON.stringify(store), {
    validChannelIds: store.sessions.map((s) => s.key),
    protectChannelIds: store.lastActiveKey ? [store.lastActiveKey] : [],
  });
}

function mutate(change: (store: SessionsStore) => SessionsStore | null): Promise<void> {
  const update = mutationQueue.then(async () => {
    const next = change(await readStore());
    if (next) await writeStore(next);
  });
  mutationQueue = update.catch(() => {});
  return update;
}

export async function loadSessions(): Promise<SessionsStore> {
  await mutationQueue;
  return readStore();
}

export async function setLastActiveSession(key: string | null): Promise<void> {
  await mutate((store) => ({ ...store, lastActiveKey: key }));
}

export async function upsertSession(session: SavedSession): Promise<void> {
  await mutate((store) => ({
    ...store,
    sessions: [...store.sessions.filter((s) => s.key !== session.key), session],
    dismissedKeys: store.dismissedKeys.filter((key) => key !== session.key),
  }));
}

export type SavedSessionPatch = Partial<Omit<SavedSession, 'key' | 'deviceChannelId' | 'sessionId'>>;

export async function patchSession(key: string, patch: SavedSessionPatch): Promise<void> {
  await mutate((store) => {
    if (!store.sessions.some((s) => s.key === key)) return null;
    return { ...store, sessions: store.sessions.map((s) => (s.key === key ? { ...s, ...patch } : s)) };
  });
}

/** Forget sessions; `dismiss` keeps still-listed ones from being re-added. */
export async function removeSessions(keys: Iterable<string>, dismiss: Iterable<string> = []): Promise<void> {
  const doomed = new Set(keys);
  const dismissed = new Set(dismiss);
  await mutate((store) => ({
    sessions: store.sessions.filter((s) => !doomed.has(s.key)),
    lastActiveKey: store.lastActiveKey && doomed.has(store.lastActiveKey) ? null : store.lastActiveKey,
    dismissedKeys: [...new Set([...store.dismissedKeys, ...dismissed])],
  }));
}

/** Drop dismissals that no longer apply (the session ended or was explicitly reopened). */
export async function forgetDismissals(keys: Iterable<string>): Promise<void> {
  const forget = new Set(keys);
  await mutate((store) => {
    if (!store.dismissedKeys.some((key) => forget.has(key))) return null;
    return { ...store, dismissedKeys: store.dismissedKeys.filter((key) => !forget.has(key)) };
  });
}