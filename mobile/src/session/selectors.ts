import { createSelector } from '@reduxjs/toolkit';
import type { ManagerSnapshot, SessionView } from './view';
import type { TimelineState } from '@/lib/timeline';
import type { Session } from './model';
import { sessionsAdapter, type SessionsState } from './sessionsSlice';

export interface SessionsRootState {
  sessions: SessionsState;
}

type MaybeRootState = SessionsState | SessionsRootState;

function selectSessionsState(state: MaybeRootState): SessionsState {
  return 'sessions' in state ? state.sessions : state;
}

const adapterSelectors = sessionsAdapter.getSelectors(selectSessionsState);

export const selectAllSessions = adapterSelectors.selectAll;
export const selectSessionById = adapterSelectors.selectById;
export const selectActiveId = (state: MaybeRootState): string | null => selectSessionsState(state).activeId;
export const selectReady = (state: MaybeRootState): boolean => selectSessionsState(state).ready;
export const selectDevices = (state: MaybeRootState) => selectSessionsState(state).devices;

export const selectActiveSession = createSelector(
  [selectAllSessions, selectActiveId],
  (sessions, activeId) => sessions.find((session) => session.id === activeId),
);

export const selectTranscript = (id: string) =>
  createSelector([(state: MaybeRootState) => selectSessionById(state, id)], (session) => session?.transcript.items ?? []);
export const selectConnection = (id: string) =>
  createSelector([(state: MaybeRootState) => selectSessionById(state, id)], (session) => session?.connection);
export const selectRequests = (id: string) =>
  createSelector([(state: MaybeRootState) => selectSessionById(state, id)], (session) => session?.requests);
export const selectHistory = (id: string) =>
  createSelector([(state: MaybeRootState) => selectSessionById(state, id)], (session) => session?.history);

export function toTimelineState(session: Session): TimelineState {
  return {
    ...(session.connection.compact ? { compact: true } : {}),
    items: session.transcript.items,
    approvals: session.requests.approvals,
    approvalErrors: session.requests.approvalErrors,
    elicitations: session.requests.elicitations,
    elicitationErrors: session.requests.elicitationErrors,
    busy: session.connection.busy,
    busyFrom: session.connection.busyFrom,
    mode: session.connection.mode,
    pendingMode: session.connection.pendingMode,
    cwd: session.meta.cwd,
    title: session.meta.title || null,
    lastHeartbeat: session.connection.lastHeartbeat,
    sessionEnded: session.connection.ended,
    endedReason: session.connection.endedReason,
    history: session.history.items,
    historyCursor: session.history.cursor,
    historyHasMore: session.history.hasMore,
    historyLoading: session.history.loading,
    latestTurnIndex: session.history.latestTurnIndex,
  };
}

export function toSessionView(session: Session): SessionView {
  return {
    needsAttention: (session.connection.pendingApprovals ?? session.requests.approvals.length) +
      (session.connection.pendingForms ?? session.requests.elicitations.length),
    meta: { ...session.meta },
    ...(session.connection.model ? { model: session.connection.model } : {}),
    ...(session.workspaceCapabilities ? { workspaceCapabilities: session.workspaceCapabilities } : {}),
    status: session.connection.status,
    timeline: toTimelineState(session),
    ...(session.unread ? { unread: true } : {}),
    ...(session.unreadCount ? { unreadCount: session.unreadCount } : {}),
    ...(session.lastEventAt ? { lastEventAt: session.lastEventAt } : {}),
    ...(session.connection.settling ? { settling: true } : {}),
    ...(session.connection.archived ? { archived: true } : {}),
    ...(session.connection.intent ? { intent: session.connection.intent } : {}),
    ...(session.connection.thinkingSince
      ? { thinkingSince: session.connection.thinkingSince }
      : {}),
    ...(session.pinned ? { pinned: true } : {}),
    events: session.debug,
    error: session.connection.error,
    ...(session.connection.launch ? { launch: session.connection.launch } : {}),
  };
}

/**
 * Store sessions are immutable, so an unchanged session keeps its view (and the UI can skip it):
 * a frame for one session must not rebuild every session's view.
 */
const sessionViews = new WeakMap<Session, SessionView>();

function cachedSessionView(session: Session): SessionView {
  let view = sessionViews.get(session);
  if (!view) {
    view = toSessionView(session);
    sessionViews.set(session, view);
  }
  return view;
}

export const selectManagerSnapshot = createSelector(
  [selectReady, selectActiveId, selectAllSessions, selectDevices],
  (ready, activeId, sessions, devices): ManagerSnapshot => {
    const views = sessions.map(cachedSessionView);
    const active = activeId ? sessions.find((session) => session.id === activeId) : undefined;
    return { ready, activeId: active?.id ?? null, sessions: views, devices: [...devices] };
  },
);
