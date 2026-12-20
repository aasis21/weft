import { describe, expect, it } from 'vitest';
import { stationSnapshot } from '@aasis21/weft-shared';
import * as B from '@/test/helpers/builders';
import { emptySession, type DeviceState, type Session, type SessionMeta } from '../model';
import sessionsReducer, {
  approvalDismissed,
  archivedSet,
  deviceClipboardOpened,
  deviceConnectionSet,
  deviceSnapshotApplied,
  devicesHydrated,
  endedSet,
  envelopeReceived,
  readySet,
  sessionActivated,
  sessionAdded,
  sessionSummaryApplied,
  statusSet,
  titleSet,
} from '../sessionsSlice';
import { selectManagerSnapshot } from '../selectors';

function makeSession(id: string, meta: Partial<SessionMeta> = {}): Session {
  return emptySession({
    key: `laptop:${id}`,
    deviceChannelId: 'laptop',
    sessionId: id,
    title: `Session ${id}`,
    cwd: null,
    kind: 'live',
    addedAt: 1,
    ...meta,
  });
}

function makeDevice(overrides: Partial<DeviceState> = {}): DeviceState {
  return {
    channelId: 'laptop',
    pub: 'pub',
    transport: { kind: 'local' },
    publicKeyB64: 'phone-pub',
    privateKeyJwk: { kty: 'EC' },
    savedAt: 1,
    folders: null,
    connected: true,
    connecting: false,
    events: [],
    ...overrides,
  };
}

describe('sessionsSlice', () => {
  it('dismisses approval requests through the slice API', () => {
    let state = sessionsReducer(undefined, sessionAdded(makeSession('s1')));
    const req = B.stamp(B.approvalRequest('a1', 'shell', { cmd: 'pwd' }, [{ id: 'allow', label: 'Allow' }]), { ts: 10 });

    state = sessionsReducer(state, envelopeReceived({ id: 'laptop:s1', envelope: req }));
    expect(state.entities['laptop:s1']?.requests.approvals).toEqual([req.msg]);

    state = sessionsReducer(state, approvalDismissed({ id: 'laptop:s1', requestId: 'a1' }));
    expect(state.entities['laptop:s1']?.requests.approvals).toEqual([]);
  });

  it('marks and clears a phone-local rename', () => {
    let state = sessionsReducer(undefined, sessionAdded(makeSession('s1')));
    state = sessionsReducer(state, titleSet({ id: 'laptop:s1', title: 'Custom', renamed: true }));
    expect(state.entities['laptop:s1']?.meta).toMatchObject({ title: 'Custom', renamed: true });
    state = sessionsReducer(state, titleSet({ id: 'laptop:s1', title: 'Session s1', renamed: false }));
    expect(state.entities['laptop:s1']?.meta.renamed).toBe(false);
  });

  it('projects sessions keyed by laptop and session id', () => {
    let state = sessionsReducer(undefined, readySet(true));
    state = sessionsReducer(state, sessionAdded(makeSession('one', { title: 'One', cwd: 'C:\\one' })));
    state = sessionsReducer(state, sessionAdded(makeSession('two', { title: 'Two' })));
    state = sessionsReducer(state, sessionActivated('laptop:one'));
    state = sessionsReducer(state, envelopeReceived({ id: 'laptop:one', envelope: B.stamp(B.assistantDelta('hi', 'm1'), { ts: 50 }) }));

    const snap = selectManagerSnapshot(state);
    expect(snap).toMatchObject({ ready: true, activeId: 'laptop:one' });
    expect(snap.sessions.map((s) => s.meta.key)).toEqual(['laptop:one', 'laptop:two']);
    expect(snap.sessions[0]).toMatchObject({
      meta: { deviceChannelId: 'laptop', sessionId: 'one', title: 'One', cwd: 'C:\\one', kind: 'live' },
      status: 'live',
      timeline: { busy: false, items: [{ kind: 'assistant', id: 'm1', text: 'hi', ts: 50 }] },
    });
  });

  it('counts unread activity off the active session and resets it on select', () => {
    let state = sessionsReducer(undefined, sessionAdded(makeSession('one')));
    state = sessionsReducer(state, sessionAdded(makeSession('two')));
    state = sessionsReducer(state, sessionActivated('laptop:one'));

    state = sessionsReducer(state, envelopeReceived({ id: 'laptop:two', envelope: B.stamp(B.assistantDelta('a', 'm1'), { ts: 10 }) }));
    state = sessionsReducer(state, envelopeReceived({ id: 'laptop:two', envelope: B.stamp(B.assistantDelta('b', 'm2'), { ts: 11 }) }));
    state = sessionsReducer(state, envelopeReceived({ id: 'laptop:one', envelope: B.stamp(B.assistantDelta('c', 'm3'), { ts: 12 }) }));
    expect(state.entities['laptop:two']).toMatchObject({ unread: true, unreadCount: 2 });
    expect(state.entities['laptop:one']).toMatchObject({ unread: false, unreadCount: 0 });

    state = sessionsReducer(state, sessionActivated('laptop:two'));
    expect(state.entities['laptop:two']).toMatchObject({ unread: false, unreadCount: 0 });
  });

  it('applies a Station session summary without overriding a phone-local rename', () => {
    let state = sessionsReducer(undefined, sessionAdded(makeSession('s1', { title: 'My label', renamed: true, reportedTitle: 'Old' })));
    state = sessionsReducer(state, endedSet({ id: 'laptop:s1' }));
    state = sessionsReducer(state, sessionSummaryApplied({
      id: 'laptop:s1',
      summary: {
        sessionId: 's1', title: 'Old', cwd: 'C:\\repo', host: 'app', connectedAt: 1, lastActivityAt: 2,
        busy: true, pendingApprovals: 1, pendingForms: 2,
      },
    }));

    const session = state.entities['laptop:s1']!;
    expect(session.meta).toMatchObject({ title: 'My label', renamed: true, cwd: 'C:\\repo', host: 'app' });
    expect(session.connection).toMatchObject({ busy: true, pendingApprovals: 1, pendingForms: 2, ended: false });
  });

  it('ends a session, an offline status stops the working indicator, and coming back clears the end', () => {
    let state = sessionsReducer(undefined, sessionAdded(makeSession('s1')));
    state = sessionsReducer(state, envelopeReceived({ id: 'laptop:s1', envelope: B.activity(true) }));
    state = sessionsReducer(state, statusSet({ id: 'laptop:s1', status: 'offline', error: 'Laptop offline' }));
    expect(state.entities['laptop:s1']?.connection).toMatchObject({ status: 'offline', error: 'Laptop offline', busy: false });

    state = sessionsReducer(state, endedSet({ id: 'laptop:s1', reason: 'Session closed on laptop' }));
    expect(state.entities['laptop:s1']?.connection).toMatchObject({ status: 'ended', ended: true, error: undefined });

    state = sessionsReducer(state, statusSet({ id: 'laptop:s1', status: 'live' }));
    expect(state.entities['laptop:s1']?.connection).toMatchObject({ status: 'live', ended: false, endedReason: undefined });

    state = sessionsReducer(state, archivedSet({ id: 'laptop:s1', on: true }));
    expect(state.entities['laptop:s1']?.connection.archived).toBe(true);
  });

  it('takes allowed folders and features from the snapshot and clears utilities when the laptop drops', () => {
    let state = sessionsReducer(undefined, devicesHydrated([makeDevice()]));
    const snapshot = stationSnapshot({
      stationVersion: '0.3.1', deviceName: 'Desk', status: 'online',
      folders: [{ path: 'C:\\repo', start: true }], capabilities: ['device-clipboard-v1'],
    });
    state = sessionsReducer(state, deviceSnapshotApplied({
      channelId: 'laptop',
      folders: snapshot.folders,
      capabilities: snapshot.capabilities,
      deviceName: snapshot.deviceName,
      defaultPermissionMode: 'allow-all',
      stationVersion: snapshot.stationVersion,
      stationStatus: snapshot.status,
      receivedAt: 5,
    }));
    state = sessionsReducer(state, deviceClipboardOpened('laptop'));
    expect(state.devices[0]).toMatchObject({
      name: 'Desk', appVersion: '0.3.1', defaultPermissionMode: 'allow-all', lastSeenAt: 5,
      folders: [{ path: 'C:\\repo', name: 'repo', start: true, files: false }], clipboard: { pending: false },
    });

    state = sessionsReducer(state, deviceConnectionSet({ channelId: 'laptop', connected: false, connecting: false, error: 'gone' }));
    expect(state.devices[0]).toMatchObject({ connected: false, error: 'gone', clipboard: undefined });
  });
});
