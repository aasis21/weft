import type { ModelStateMsg } from '@aasis21/weft-shared';
import type { TimelineState } from '@/lib/timeline';
import type { DebugEvent, DeviceState, SessionConnection, SessionMeta, SessionStatus } from './model';

export type { SessionMeta, SessionStatus };

/**
 * The immutable, React-facing projection of ONE session. Components only read this shape, never
 * the internal `Session` aggregate.
 */
export interface SessionView {
  needsAttention?: number;
  /** Current model and effort, and the models this session can switch to (reported by the laptop). */
  model?: ModelStateMsg;
  workspaceCapabilities?: string[];
  meta: SessionMeta;
  status: SessionStatus;
  /** The flat timeline the thread renders (items + history + mode + cwd/title). */
  timeline: TimelineState;
  unread?: boolean;
  unreadCount?: number;
  /** Last real host activity (phone clock). Survives reload. */
  lastEventAt?: number;
  /** Brief post-live grace while the first page is still arriving. */
  settling?: boolean;
  /** The user archived this session. */
  archived?: boolean;
  /** The agent's live one-line "what I'm doing now". Never persisted. */
  intent?: string;
  /** Local-clock start of the current thinking block. */
  thinkingSince?: number;
  pinned?: boolean;
  /** Raw wire events exchanged with the session, oldest-first. */
  events: DebugEvent[];
  /** Why the session is not live, in plain words. */
  error?: string;
  /** A resume of this closed session that is running or failed. */
  launch?: SessionConnection['launch'];
}

/** The whole app state the SHELL subscribes to: readiness, the active session, sessions and laptops. */
export interface ManagerSnapshot {
  ready: boolean;
  activeId: string | null;
  sessions: SessionView[];
  devices: DeviceState[];
}
