import { Preferences } from '@capacitor/preferences';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  STORAGE_SCHEMA_VERSION,
  estimateUsageChars,
  migrateStorageSchema,
  saveCriticalPreference,
  sweepStorage,
  usageSnapshot,
} from '@/lib/storageJanitor';
import { loadSessions, upsertSession, type SavedSession } from '@/lib/sessions';

const TRANSCRIPT = (ch: string) => `weft.transcript.v2.${ch}`;
const EVENTLOG = (ch: string) => `weft.eventlog.v2.${ch}`;
const PREF = (key: string) => `CapacitorStorage.${key}`;

function simulateBrowserQuota(cap: number): void {
  vi.spyOn(Preferences, 'get').mockImplementation(async ({ key }) => ({ value: localStorage.getItem(PREF(key)) }));
  vi.spyOn(Preferences, 'set').mockImplementation(async ({ key, value }) => localStorage.setItem(PREF(key), value));
  const real = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    let total = key.length + value.length;
    for (let i = 0; i < this.length; i++) {
      const existing = this.key(i);
      if (existing && existing !== key) total += existing.length + (this.getItem(existing)?.length ?? 0);
    }
    if (total > cap) throw new DOMException('quota', 'QuotaExceededError');
    real.call(this, key, value);
  });
}

/** Write a transcript-shaped envelope of roughly `size` chars for a channel, stamped `savedAt`. */
function putTranscript(ch: string, savedAt: number, size = 200): void {
  const data = { pad: 'x'.repeat(Math.max(0, size)) };
  localStorage.setItem(TRANSCRIPT(ch), JSON.stringify({ v: 1, savedAt, data }));
}
/** Write a realistically-shaped transcript with `items` + `history` arrays so compaction has
 *  something to trim. */
function putRealTranscript(ch: string, savedAt: number, itemCount: number, histCount: number): void {
  const data = {
    items: Array.from({ length: itemCount }, (_, i) => ({ id: `i${i}`, kind: 'assistant', text: 'z'.repeat(100) })),
    history: Array.from({ length: histCount }, (_, i) => ({ turnIndex: i, role: 'user', text: 'h'.repeat(100) })),
    historyCursor: null,
    historyHasMore: false,
    mode: 'interactive',
    title: 't',
    cwd: null,
    latestTurnIndex: null,
  };
  localStorage.setItem(TRANSCRIPT(ch), JSON.stringify({ v: 1, savedAt, data }));
}
function putEventLog(ch: string, savedAt: number, size = 200): void {
  const events = [{ pad: 'y'.repeat(Math.max(0, size)) }];
  localStorage.setItem(EVENTLOG(ch), JSON.stringify({ v: 1, savedAt, events }));
}

function session(sessionId: string): SavedSession {
  return { key: `laptop:${sessionId}`, deviceChannelId: 'laptop', sessionId, title: sessionId, cwd: null, addedAt: 10 };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('storageJanitor.sweepStorage', () => {
  it('evicts orphaned transcripts/event-logs but keeps live channels and precious keys', async () => {
    localStorage.setItem('weft.sessions.v2', JSON.stringify({ sessions: [], lastActiveKey: null }));
    localStorage.setItem('weft.devices.v1', 'devices');
    localStorage.setItem('weft.settings.v1', 'settings');
    putTranscript('live', 100);
    putEventLog('live', 100);
    putTranscript('orphan', 100);
    putEventLog('orphan', 100);

    const res = await sweepStorage({ validChannelIds: ['live'], protectChannelIds: ['live'] });

    expect(res.evicted).toBe(2);
    expect(localStorage.getItem(TRANSCRIPT('orphan'))).toBeNull();
    expect(localStorage.getItem(EVENTLOG('orphan'))).toBeNull();
    expect(localStorage.getItem(TRANSCRIPT('live'))).toBeTruthy();
    expect(localStorage.getItem(EVENTLOG('live'))).toBeTruthy();
    // Precious keys are never touched.
    expect(localStorage.getItem('weft.sessions.v2')).toBeTruthy();
    expect(localStorage.getItem('weft.devices.v1')).toBe('devices');
    expect(localStorage.getItem('weft.settings.v1')).toBe('settings');
  });

  it('trims oldest cold entries toward budget while protecting the active channel', async () => {
    putTranscript('active', 500, 4000);
    putTranscript('cold-new', 300, 4000);
    putTranscript('cold-old', 100, 4000);

    const res = await sweepStorage({
      validChannelIds: ['active', 'cold-new', 'cold-old'],
      protectChannelIds: ['active'],
      budgetChars: 9000, // room for ~2 of the ~4000-char entries
    });

    expect(res.evicted).toBeGreaterThanOrEqual(1);
    expect(localStorage.getItem(TRANSCRIPT('active'))).toBeTruthy(); // protected
    expect(localStorage.getItem(TRANSCRIPT('cold-old'))).toBeNull(); // oldest evicted first
    expect(estimateUsageChars()).toBeLessThanOrEqual(9000);
  });

  it('compacts a cold transcript to its recent tail instead of dropping the whole chat', async () => {
    putRealTranscript('archived', 100, 100, 100); // 100 items + 100 history

    const res = await sweepStorage({
      validChannelIds: ['archived'],
      protectChannelIds: [], // cold/archived (not warm) → eligible for compaction
      budgetChars: 8000,
    });

    const raw = localStorage.getItem(TRANSCRIPT('archived'));
    expect(raw).toBeTruthy(); // chat preserved, NOT evicted
    expect(res.compacted).toBe(1);
    expect(res.evicted).toBe(0);

    const data = JSON.parse(raw as string).data;
    expect(data.items).toHaveLength(40); // trimmed to the last 40 items
    expect(data.items[0].id).toBe('i60'); // kept the most recent tail (i60..i99)
    expect(data.history).toHaveLength(0); // history dropped (re-pulls from laptop)
    expect(data.historyHasMore).toBe(true); // UI can offer to load older turns again
  });

  it('reports usage via usageSnapshot', () => {
    putTranscript('a', 1, 1000);
    const snap = usageSnapshot();
    expect(snap.chars).toBeGreaterThan(1000);
    expect(snap.bytes).toBe(snap.chars * 2);
  });
});

describe('storageJanitor.saveCriticalPreference', () => {
  it('evicts only enough prunable entries for a quota-limited write to succeed', async () => {
    putTranscript('orphan-1', 100, 2000);
    putTranscript('orphan-2', 200, 2000);
    putTranscript('orphan-3', 300, 2000);

    // Simulate a real ~2500-char cap: a write throws while the OTHER keys already exceed it, and only
    // starts fitting once enough prunable weight is evicted.
    simulateBrowserQuota(2500);
    await saveCriticalPreference('weft.sessions.v2', 'the-list', {
      validChannelIds: [],
      protectChannelIds: [],
    });

    expect(localStorage.getItem('weft.sessions.v2')).toBe('the-list');
    // Two oldest orphans were sacrificed to make room; the newest survives.
    expect(localStorage.getItem(TRANSCRIPT('orphan-1'))).toBeNull();
    expect(localStorage.getItem(TRANSCRIPT('orphan-2'))).toBeNull();
    expect(localStorage.getItem(TRANSCRIPT('orphan-3'))).toBeTruthy();
  });
});

describe('sessions.ts quota-safe write', () => {
  it('keeps the session list on a QuotaExceededError by evicting regenerable transcripts', async () => {
    // A heavy orphan transcript occupies the store; the session-list write hits quota, the janitor
    // frees the orphan, and the retry lands — so the list survives the refresh.
    putTranscript('orphan', 100, 5000);

    simulateBrowserQuota(4000);

    await upsertSession(session('ch1'));

    const loaded = await loadSessions();
    expect(loaded.sessions.map((s) => s.key)).toEqual(['laptop:ch1']);
    expect(localStorage.getItem(TRANSCRIPT('orphan'))).toBeNull();
  });
});

describe('storage schema migration', () => {
  it('wipes 0.2 session pairings, launch records, transcripts and event logs once, keeping laptops and settings', async () => {
    localStorage.setItem('weft.sessions.v1', JSON.stringify({ sessions: [{ pairing: { channelId: 'old' } }] }));
    localStorage.setItem('weft.pairing.v1', 'session-pairing');
    localStorage.setItem('weft.pendingOperations.v1', '[]');
    localStorage.setItem('weft.sessionAccess.v1', '{}');
    localStorage.setItem('weft.transcript.v1.old', 'old-transcript');
    await Preferences.set({ key: 'weft.eventlog.v1.old', value: 'old-events' });
    localStorage.setItem('weft.devices.v1', 'devices');
    localStorage.setItem('weft.settings.v1', 'settings');
    putTranscript('laptop:new', 100);

    expect(await migrateStorageSchema()).toBe(6);

    for (const key of ['weft.sessions.v1', 'weft.pairing.v1', 'weft.pendingOperations.v1', 'weft.sessionAccess.v1', 'weft.transcript.v1.old']) {
      expect(localStorage.getItem(key)).toBeNull();
    }
    expect((await Preferences.get({ key: 'weft.eventlog.v1.old' })).value).toBeNull();
    expect(localStorage.getItem('weft.devices.v1')).toBe('devices');
    expect(localStorage.getItem('weft.settings.v1')).toBe('settings');
    expect(localStorage.getItem(TRANSCRIPT('laptop:new'))).toBeTruthy();
    expect((await Preferences.get({ key: 'weft.storageSchema' })).value).toBe(String(STORAGE_SCHEMA_VERSION));
  });

  it('runs only once per schema version', async () => {
    await migrateStorageSchema();
    localStorage.setItem('weft.pairing.v1', 'written-later');

    expect(await migrateStorageSchema()).toBe(0);
    expect(localStorage.getItem('weft.pairing.v1')).toBe('written-later');
  });
});