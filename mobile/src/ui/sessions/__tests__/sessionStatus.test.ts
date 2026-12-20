import { describe, expect, it } from 'vitest';

import { deriveStatus, isWorking } from '../sessionStatus';
import type { ToolItem } from '@/session/model';

type View = Parameters<typeof deriveStatus>[0];

const view = (over: Partial<View>): View => ({ status: 'live', archived: false, ...over });

const tool = (status: ToolItem['status']): ToolItem => ({
  kind: 'tool',
  id: 't',
  name: 'x',
  status,
  startedAt: 1,
  ts: 1,
});

describe('isWorking (shared main-screen/sidebar busy derivation)', () => {
  it('is true when timeline.busy is set', () => {
    expect(isWorking({ busy: true, items: [] })).toBe(true);
  });
  it('falls back to a still-running tool even when busy is false (missed ACTIVITY edge)', () => {
    expect(isWorking({ busy: false, items: [tool('running')] })).toBe(true);
  });
  it('prefers authoritative compact idle over stale cached running tools', () => {
    expect(isWorking({ busy: false, compact: true, items: [tool('running')] })).toBe(false);
    expect(isWorking({ busy: true, compact: true, items: [tool('running')] })).toBe(true);
  });
  it('is false when idle with only settled tools', () => {
    expect(isWorking({ busy: false, items: [tool('success'), tool('error')] })).toBe(false);
  });
});

describe('deriveStatus (one source of truth for header and drawer)', () => {
  it('names a session closed on the laptop above everything else', () => {
    const s = deriveStatus(view({ status: 'ended', archived: true }), { busy: true });
    expect(s).toEqual({ label: 'Closed', tone: 'ended', active: false });
  });

  it('shows Offline (not Active) while the laptop cannot be reached', () => {
    expect(deriveStatus(view({ status: 'offline' }), { busy: true })).toEqual({ label: 'Offline', tone: 'error', active: false });
  });

  it('shows Working… for a busy live turn', () => {
    expect(deriveStatus(view({ status: 'live' }), { busy: true })).toEqual({ label: 'Working…', tone: 'busy', active: true });
  });

  it('shows Archived (calm, not error) for a session the user put away', () => {
    expect(deriveStatus(view({ status: 'live', archived: true }))).toEqual({ label: 'Archived', tone: 'archived', active: false });
    expect(deriveStatus(view({ status: 'connecting', archived: true }))).toEqual({ label: 'Archived', tone: 'archived', active: false });
  });

  it('maps the healthy states', () => {
    expect(deriveStatus(view({ status: 'live' }))).toEqual({ label: 'Live', tone: 'live', active: true });
    expect(deriveStatus(view({ status: 'connecting' }))).toEqual({ label: 'Connecting…', tone: 'connecting', active: true });
  });
});

describe('deriveStatus composer activity (#184)', () => {
  it('mirrors the mic and speech-out instead of a flat Live', () => {
    expect(deriveStatus(view({ status: 'live' }), { activity: 'listening' })).toEqual({ label: 'Listening…', tone: 'listening', active: true });
    expect(deriveStatus(view({ status: 'live' }), { activity: 'speaking' })).toEqual({ label: 'Speaking…', tone: 'speaking', active: true });
  });

  it('outranks busy — the open mic is the more urgent fact', () => {
    expect(deriveStatus(view({ status: 'live' }), { busy: true, activity: 'listening' }).label).toBe('Listening…');
  });

  it('never masks Offline or Closed', () => {
    expect(deriveStatus(view({ status: 'offline' }), { activity: 'listening' }).label).toBe('Offline');
    expect(deriveStatus(view({ status: 'ended' }), { activity: 'speaking' }).label).toBe('Closed');
  });
});