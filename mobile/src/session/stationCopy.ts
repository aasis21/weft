import { DENIAL_REASON, LAUNCH_STATE, STATION_STATUS } from '@aasis21/weft-shared';
import type { StationLaunchFrame, StationStatus } from '@aasis21/weft-shared';

/** What the phone says when the laptop cannot be reached and Station last reported `status`. */
export function stationStatusMessage(status: StationStatus | undefined): string | null {
  switch (status) {
    case STATION_STATUS.WAITING_NETWORK:
      return 'Laptop has no internet';
    case STATION_STATUS.TUNNEL_REPAIRING:
      return 'Reconnecting to laptop…';
    case STATION_STATUS.AUTH_REQUIRED:
      return 'Sign in again on the laptop: run `weft signin`';
    case STATION_STATUS.NEEDS_NEW_QR:
      return 'Laptop address changed · scan a new QR';
    case STATION_STATUS.RELAY_UNAVAILABLE:
      return 'Relay unavailable';
    default:
      return null;
  }
}

const DENIALS: Record<string, string> = {
  [DENIAL_REASON.FOLDER_NOT_ALLOWED]: "Not allowed on this laptop: folder not in Weft's allowed folders",
  [DENIAL_REASON.START_NOT_ALLOWED]: 'Not allowed on this laptop: starting sessions is off for this folder',
  [DENIAL_REASON.SESSION_HIDDEN]: 'Not allowed on this laptop: this session is hidden from your phone',
  [DENIAL_REASON.SESSION_NOT_FOUND]: 'This session is no longer on the laptop',
  [DENIAL_REASON.FILES_NOT_ALLOWED]: 'Not allowed on this laptop: file sharing is off for this folder',
  [DENIAL_REASON.TERMINAL_DISABLED]: 'Not allowed on this laptop: the terminal is turned off',
};

/** A short sentence for a `denied` frame. */
export function deniedMessage(reason: string): string {
  return DENIALS[reason] ?? "Not allowed by this laptop's Weft settings";
}

/** A short sentence for a failed or timed-out `launch` frame. */
export function launchFailureMessage(frame: Pick<StationLaunchFrame, 'state' | 'message'>): string {
  if (frame.message) return frame.message;
  return frame.state === LAUNCH_STATE.TIMEOUT
    ? 'Copilot did not start on the laptop in time. Check the laptop and try again.'
    : 'Copilot could not start on the laptop.';
}

export const SESSION_CLOSED_MESSAGE = 'Session closed on laptop';
