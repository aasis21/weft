import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { StationStatus } from '@aasis21/weft-shared';
import type { DeviceState } from '@/session/model';
import type { SessionView } from '@/session/view';
import { StationStatusBar, stationNotice } from '../StationStatusBar';

const NOW = Date.parse('2026-12-20T10:00:00Z');

function session(over: Partial<SessionView> = {}): SessionView {
  return {
    meta: { key: 'laptop:s1', deviceChannelId: 'laptop', sessionId: 's1', title: 'Fix login', cwd: null, kind: 'live', addedAt: 1 },
    status: 'live',
    timeline: {} as SessionView['timeline'],
    events: [],
    ...over,
  };
}

function device(over: Partial<DeviceState> = {}): DeviceState {
  return {
    channelId: 'laptop', pub: 'pub', transport: { kind: 'local' }, publicKeyB64: 'p', privateKeyJwk: {}, savedAt: 1,
    folders: [], connected: true, connecting: false, events: [], ...over,
  };
}

describe('stationNotice (status model)', () => {
  it('shows nothing while the channel is up and the session is live', () => {
    expect(stationNotice(session(), device(), NOW)).toBeNull();
  });

  it('says when the laptop was last seen when it went quiet while online', () => {
    const notice = stationNotice(session({ status: 'offline' }), device({
      connected: false, stationStatus: 'online', lastSeenAt: NOW - 5 * 60_000,
    }), NOW);
    expect(notice).toMatchObject({ text: 'Laptop offline · last seen 5m ago', tone: 'warn', action: { id: 'reconnect' } });
  });

  it.each<[StationStatus, string]>([
    ['waiting-network', 'Laptop has no internet'],
    ['tunnel-repairing', 'Reconnecting to laptop…'],
    ['auth-required', 'Sign in again on the laptop: run `weft signin`'],
    ['needs-new-qr', 'Laptop address changed · scan a new QR'],
    ['relay-unavailable', 'Relay unavailable'],
  ])('uses the wording for Station status %s', (status, text) => {
    const notice = stationNotice(session({ status: 'offline' }), device({ connected: false, stationStatus: status }), NOW);
    expect(notice?.text).toBe(text);
  });

  it('offers Resume for a session that closed on the laptop, and shows a failed resume', () => {
    expect(stationNotice(session({ status: 'ended' }), device(), NOW)).toMatchObject({
      text: 'Session closed on laptop', action: { id: 'resume', label: 'Resume' },
    });
    expect(stationNotice(session({ status: 'ended', launch: { requestId: 'r', state: 'launching' } }), device(), NOW))
      .toMatchObject({ tone: 'busy' });
    expect(stationNotice(session({
      status: 'ended', launch: { requestId: 'r', state: 'failed', message: 'Copilot could not load extensions.' },
    }), device(), NOW)).toMatchObject({ text: 'Copilot could not load extensions.', action: { id: 'resume' } });
  });

  it('shows a calm connecting row until the first snapshot lists the session', () => {
    expect(stationNotice(session({ status: 'connecting' }), device({ connected: false, connecting: true }), NOW))
      .toMatchObject({ text: 'Connecting to your laptop…', tone: 'busy' });
  });
});

describe('StationStatusBar', () => {
  it('renders the notice with its one action', async () => {
    const onAction = vi.fn();
    render(<StationStatusBar notice={{ text: 'Session closed on laptop', tone: 'warn', action: { id: 'resume', label: 'Resume' } }} onAction={onAction} />);

    expect(screen.getByRole('status')).toHaveTextContent('Session closed on laptop ·Resume');
    await userEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(onAction).toHaveBeenCalledWith('resume');
  });
});
