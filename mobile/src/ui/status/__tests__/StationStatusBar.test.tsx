import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { StationStatus } from '@aasis21/weft-shared';
import type { DeviceState } from '@/session/model';
import type { SessionView } from '@/session/view';
import { StationStatusBar, stationNotice } from '../StationStatusBar';
import { deviceStatus, laptopPresence } from '@/ui/screens/deviceDisplay';
import { deriveStatus } from '@/ui/sessions/sessionStatus';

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
    expect(notice).toMatchObject({ text: 'Offline · Laptop not reachable · last seen 5m ago', tone: 'warn', action: { id: 'reconnect' } });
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

  it('reads "Reconnecting…" without Retry while a dropped link is in its grace, even between dials', () => {
    for (const connecting of [true, false]) {
      const notice = stationNotice(session({ status: 'connecting' }), device({
        connected: false, connecting, reachability: 'reconnecting', lastSeenAt: NOW - 2_000,
      }), NOW);
      expect(notice).toEqual({ text: 'Reconnecting to your laptop…', tone: 'busy' });
    }
  });

  it('names why the laptop is offline: the phone has no internet, or the laptop is unreachable', () => {
    expect(stationNotice(session({ status: 'offline' }), device({
      connected: false, reachability: 'offline', phoneOffline: true, lastSeenAt: NOW - 60_000,
    }), NOW)).toMatchObject({ text: 'Offline · Phone has no internet', action: { id: 'reconnect', label: 'Retry' } });
    expect(stationNotice(session({ status: 'offline' }), device({ connected: false, reachability: 'offline' }), NOW))
      .toMatchObject({ text: 'Offline · Laptop not reachable', action: { id: 'reconnect' } });
  });

  it('shows "Connecting…" for a retry the user started from offline', () => {
    expect(stationNotice(session({ status: 'connecting' }), device({ connected: false, connecting: true, reachability: 'connecting' }), NOW))
      .toEqual({ text: 'Connecting to your laptop…', tone: 'busy' });
  });

  it('gives the header pill, the drawer device row and the bar the same laptop state', () => {
    const cases: Array<[Partial<DeviceState>, SessionView['status'], string, string, RegExp]> = [
      [{ connected: true, reachability: 'online' }, 'live', 'Online', 'Live', /^$/],
      [{ connected: false, reachability: 'reconnecting' }, 'connecting', 'Reconnecting…', 'Reconnecting…', /Reconnecting/],
      [{ connected: false, connecting: true, reachability: 'connecting' }, 'connecting', 'Connecting…', 'Connecting…', /Connecting/],
      [{ connected: false, reachability: 'offline' }, 'offline', 'Offline', 'Offline', /^Offline ·/],
    ];
    for (const [over, status, deviceLabelText, pill, bar] of cases) {
      const laptop = device(over);
      expect(deviceStatus(laptop).label).toBe(deviceLabelText);
      expect(deriveStatus({ status }, { laptop: laptopPresence(laptop, NOW).state }).label).toBe(pill);
      expect(stationNotice(session({ status }), laptop, NOW)?.text ?? '').toMatch(bar);
    }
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
