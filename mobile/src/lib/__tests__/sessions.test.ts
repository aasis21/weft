import {
  forgetDismissals,
  loadSessions,
  patchSession,
  removeSessions,
  setLastActiveSession,
  upsertSession,
  type SavedSession,
} from '@/lib/sessions';

function saved(sessionId: string, overrides: Partial<SavedSession> = {}): SavedSession {
  return {
    key: `laptop:${sessionId}`,
    deviceChannelId: 'laptop',
    sessionId,
    title: `Title ${sessionId}`,
    cwd: `C:\\${sessionId}`,
    addedAt: 10,
    ...overrides,
  };
}

describe('saved sessions', () => {
  it('upserts by key, patches, remembers the last active session and removes', async () => {
    await expect(loadSessions()).resolves.toEqual({ sessions: [], lastActiveKey: null, dismissedKeys: [] });

    await upsertSession(saved('s1'));
    await upsertSession(saved('s2'));
    await upsertSession(saved('s1', { title: 'Renamed' }));
    await patchSession('laptop:s2', { pinned: true, unreadCount: 2 });
    await patchSession('laptop:missing', { pinned: true });
    await setLastActiveSession('laptop:s2');

    let store = await loadSessions();
    expect(store.sessions.map((s) => [s.key, s.title, s.pinned ?? false])).toEqual([
      ['laptop:s2', 'Title s2', true],
      ['laptop:s1', 'Renamed', false],
    ]);
    expect(store.lastActiveKey).toBe('laptop:s2');

    await removeSessions(['laptop:s2']);
    store = await loadSessions();
    expect(store.sessions.map((s) => s.key)).toEqual(['laptop:s1']);
    expect(store.lastActiveKey).toBeNull();
  });

  it('keeps dismissals until the session is saved again or the dismissal is forgotten', async () => {
    await upsertSession(saved('s1'));
    await removeSessions(['laptop:s1'], ['laptop:s1']);
    expect((await loadSessions()).dismissedKeys).toEqual(['laptop:s1']);

    await upsertSession(saved('s1'));
    expect((await loadSessions()).dismissedKeys).toEqual([]);

    await removeSessions(['laptop:s1'], ['laptop:s1']);
    await forgetDismissals(['laptop:s1']);
    expect((await loadSessions()).dismissedKeys).toEqual([]);
  });

  it('drops entries whose key does not match their laptop and session', async () => {
    localStorage.setItem('weft.sessions.v2', JSON.stringify({
      sessions: [saved('ok'), { ...saved('bad'), key: 'other:bad' }, { title: 'no ids' }],
      lastActiveKey: 'laptop:ok',
    }));

    const store = await loadSessions();
    expect(store.sessions.map((s) => s.key)).toEqual(['laptop:ok']);
    expect(store.lastActiveKey).toBe('laptop:ok');
  });
});
