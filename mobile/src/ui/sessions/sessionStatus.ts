import type { SessionView } from '@/session/view';
import type { DeviceReachability } from '@/session/model';
import type { TimelineState } from '@/lib/timeline';

/**
 * Whether a session's agent is mid-turn ("Working…"). The authoritative `timeline.busy` (set/cleared
 * by ACTIVITY / HEARTBEAT / STATE_SNAPSHOT) is the primary signal; a still-`running` tool item is a
 * safe fallback so a tool-first turn whose ACTIVITY(true) edge was missed still reads as working.
 * The fallback can't wedge: an authoritative idle settles any lingering running tool to `error`
 * (see applyEnvelope.noteBusySignal). Shared by the main SessionScreen (Stop control) AND the
 * sidebar/header pill so they can never disagree.
 */
export function isWorking(timeline: Pick<TimelineState, 'busy' | 'items' | 'compact'>): boolean {
  return timeline.busy || (!timeline.compact && timeline.items.some((i) => i.kind === 'tool' && i.status === 'running'));
}


/** The visual tone of a status pill — maps 1:1 to a `.status-line.<tone>` CSS class. */
export type StatusTone =
  | 'live'
  | 'busy'
  | 'listening'
  | 'speaking'
  | 'connecting'
  | 'archived'
  | 'error'
  | 'ended';

/**
 * What the composer is doing right now, when that's more specific than "the agent is busy".
 * Fed by Vox (mic on / speaking aloud) and by plain dictation, so the header pill mirrors the
 * composer rather than sitting on a flat "Live" while the phone is clearly listening (#184).
 */
export type ComposerActivity = 'listening' | 'speaking';

export interface DerivedStatus {
  /** Human label shown in the pill (e.g. "Live", "Offline", "Archived"). */
  label: string;
  /** CSS tone/class for the pill + dot. */
  tone: StatusTone;
  /** True when the session belongs in the drawer's **Active** group. */
  active: boolean;
}

/**
 * The single source of truth for how a session's state is presented. The header and the drawer
 * both derive their pill from this, so they can never disagree.
 *
 * - **Offline** — the laptop can't be reached right now; the session comes back by itself.
 * - **Closed** — the session ended on the laptop; Resume reopens it.
 * - **Archived** — the user put it away; opening it brings it back.
 *
 * `activity` (Vox listening / speaking) outranks `busy`: "the phone has your mic open" is the more
 * urgent fact (#184).
 */
export function deriveStatus(
  view: Pick<SessionView, 'status' | 'archived'>,
  opts: { busy?: boolean; activity?: ComposerActivity; laptop?: DeviceReachability } = {},
): DerivedStatus {
  const { status, archived } = view;
  if (status === 'ended') return { label: 'Closed', tone: 'ended', active: false };
  // The laptop's own state (with its reconnect grace) speaks for every session it is not serving.
  if (status !== 'live' && opts.laptop === 'reconnecting') return { label: 'Reconnecting…', tone: 'connecting', active: true };
  if (status !== 'live' && opts.laptop === 'offline') return { label: 'Offline', tone: 'error', active: false };
  if (status === 'offline') return { label: 'Offline', tone: 'error', active: false };
  if (archived) return { label: 'Archived', tone: 'archived', active: false };
  if (status === 'connecting') return { label: 'Connecting…', tone: 'connecting', active: true };
  if (opts.activity === 'listening') return { label: 'Listening…', tone: 'listening', active: true };
  if (opts.activity === 'speaking') return { label: 'Speaking…', tone: 'speaking', active: true };
  if (opts.busy) return { label: 'Working…', tone: 'busy', active: true };
  return { label: 'Live', tone: 'live', active: true };
}