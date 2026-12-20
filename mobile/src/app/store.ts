import { configureStore, type Action, type ThunkAction } from '@reduxjs/toolkit';
import { sessionsReducer } from '@/session/sessionsSlice';

/**
 * The impure dependencies the store's thunks/runtime may reach: an injectable clock, so
 * timer-driven behaviour stays deterministic under fake timers in tests.
 */
export interface RuntimeDeps {
  clock: () => number;
}

export function makeStore(deps?: Partial<RuntimeDeps>) {
  const resolved: RuntimeDeps = {
    clock: deps?.clock ?? (() => Date.now()),
  };
  const store = configureStore({
    reducer: { sessions: sessionsReducer },
    devTools: {
      actionSanitizer: (action) => action.type.startsWith('sessions/deviceClipboard')
        ? { ...action, payload: undefined } : action,
      stateSanitizer: (state) => {
        if (!state || typeof state !== 'object' || !('sessions' in state)) return state;
        const sessions = state.sessions;
        if (!sessions || typeof sessions !== 'object' || !('devices' in sessions) || !Array.isArray(sessions.devices)) return state;
        return {
          ...state,
          sessions: {
            ...sessions,
            devices: sessions.devices.map((device: unknown) =>
              device && typeof device === 'object' ? { ...device, clipboard: undefined } : device),
          },
        };
      },
    },
    middleware: (getDefault) =>
      // Envelopes carry non-serializable payloads (image blobs, arbitrary tool args in the debug
      // log) and timers live outside the store, so the serializable/immutable dev checks are noise.
      getDefault({ thunk: { extraArgument: resolved }, serializableCheck: false, immutableCheck: false }),
  });
  return Object.assign(store, { deps: resolved });
}

export type AppStore = ReturnType<typeof makeStore>;
export type RootState = ReturnType<AppStore['getState']>;
export type AppDispatch = AppStore['dispatch'];
export type AppThunk<R = void> = ThunkAction<R, RootState, RuntimeDeps, Action>;
