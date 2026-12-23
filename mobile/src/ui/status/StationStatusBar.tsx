import type { JSX } from 'react';
import { STATION_STATUS } from '@aasis21/weft-shared';
import type { DeviceState } from '@/session/model';
import type { SessionView } from '@/session/view';
import { SESSION_CLOSED_MESSAGE } from '@/session/stationCopy';
import { laptopPresence } from '@/ui/screens/deviceDisplay';
import '@/ui/status/stationStatus.css';

export type StationNoticeAction = 'resume' | 'reconnect' | 'scan';

export interface StationNotice {
  text: string;
  /** `busy`: something is in progress; `warn`: the user should know or act. */
  tone: 'busy' | 'warn';
  action?: { id: StationNoticeAction; label: string };
}

/**
 * What the bar above the composer says for a session (LLD §9). A healthy, live session shows
 * nothing. The laptop's reachability outranks the session's own state: while the laptop can't be
 * reached, the phone can't know more about the session.
 */
export function stationNotice(session: SessionView, device: DeviceState | undefined, now = Date.now()): StationNotice | null {
  if (session.launch?.state === 'launching') return { text: 'Reopening the session on your laptop…', tone: 'busy' };
  if (!device) return null;
  if (!device.connected) {
    const presence = laptopPresence(device, now, session.status === 'connecting');
    if (presence.stationReported) {
      return {
        text: presence.reason!,
        tone: device.stationStatus === STATION_STATUS.TUNNEL_REPAIRING ? 'busy' : 'warn',
        ...(device.stationStatus === STATION_STATUS.NEEDS_NEW_QR ? { action: { id: 'scan' as const, label: 'Scan QR' } } : {}),
      };
    }
    if (presence.state === 'reconnecting') return { text: 'Reconnecting to your laptop…', tone: 'busy' };
    if (presence.state === 'connecting') return { text: 'Connecting to your laptop…', tone: 'busy' };
    return {
      text: `Offline · ${presence.reason}`,
      tone: 'warn',
      action: { id: 'reconnect', label: 'Retry' },
    };
  }
  if (session.launch?.state === 'failed') {
    return {
      text: session.launch.message ?? 'Copilot could not start on the laptop.',
      tone: 'warn',
      action: { id: 'resume', label: 'Resume' },
    };
  }
  if (session.status === 'ended') {
    return { text: SESSION_CLOSED_MESSAGE, tone: 'warn', action: { id: 'resume', label: 'Resume' } };
  }
  if (session.status === 'connecting') return { text: 'Connecting to your laptop…', tone: 'busy' };
  return null;
}

export function StationStatusBar({ notice, onAction }: {
  notice: StationNotice;
  onAction(action: StationNoticeAction): void;
}): JSX.Element {
  const action = notice.action;
  return (
    <div className={`station-status tone-${notice.tone}`} role="status" aria-live="polite">
      {notice.tone === 'busy' ? <span className="station-status-progress" aria-hidden="true" /> : null}
      <span className="station-status-icon" aria-hidden="true">{notice.tone === 'busy' ? '↻' : '!'}</span>
      <span className="station-status-text">{action ? `${notice.text} ·` : notice.text}</span>
      {action ? (
        <button type="button" className="station-status-action" onClick={() => onAction(action.id)}>
          {action.label}
        </button>
      ) : null}
    </div>
  );
}
