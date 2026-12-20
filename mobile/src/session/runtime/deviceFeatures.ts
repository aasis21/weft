import {
  DEVICE_CAPABILITY,
  DEVICE_UTILITY_CODES,
  SUBTYPE,
  clipboardRead,
  clipboardResult,
  clipboardTextError,
  clipboardWrite,
  deviceMonitorStart,
  deviceMonitorStop,
  keepAwakeStart,
  keepAwakeStatus,
  keepAwakeStatusRequest,
  keepAwakeStop,
  normalizeKeepAwakeDuration,
  sessionListRequest,
} from '@aasis21/weft-shared';
import type {
  DeviceSnapshotMsg,
  DeviceUtilityCode,
  EventEnvelope,
  SessionListMsg,
  SessionListSort,
} from '@aasis21/weft-shared';
import { patchDevice, type DeviceHealthCache } from '@/lib/devices';
import type { AppStore } from '@/app/store';
import type { DeviceState } from '@/session/model';
import {
  deviceClipboardCleared,
  deviceClipboardOpened,
  deviceClipboardResultReceived,
  deviceClipboardStarted,
  deviceHealthCached,
  deviceKeepAwakeFailed,
  deviceKeepAwakeStarted,
  deviceKeepAwakeStatusReceived,
  deviceMonitoringFailed,
  deviceMonitoringStarted,
  deviceMonitoringStopped,
  deviceSessionListRefreshCancelled,
  deviceSessionListRefreshFailed,
  deviceSessionListRefreshStarted,
  deviceSessionsReceived,
  deviceSnapshotReceived,
  deviceUtilitiesCleared,
} from '@/session/sessionsSlice';
import { TerminalController, isTerminalEnvelope } from './terminalController';

const UTILITY_TIMEOUT_MS = 10_000;
const MONITOR_INTERVAL_MS = 10_000;
const MONITOR_LEASE_MS = 45_000;
const MONITOR_RENEW_MS = 30_000;
const HEALTH_CACHE_WRITE_MS = 60_000;
/** A session-list reply that never arrives must not leave the list spinning forever. */
const SESSION_LIST_TIMEOUT_MS = 8_000;

interface SessionListRequest {
  requestId: string;
  cwd: string | null;
  sort: SessionListSort;
}

interface MonitorLease {
  monitorId: string;
  expiresAt: number;
  renewal: ReturnType<typeof setInterval>;
}

export interface DeviceFeaturesHost {
  store: AppStore;
  clock(): number;
  foreground(): boolean;
  /** Send a device CONTROL message over that laptop's Station channel; rejects when offline. */
  send(channelId: string, message: EventEnvelope): Promise<void>;
}

/**
 * The laptop's device features on the Station channel: terminal, clipboard, keep-awake, live
 * telemetry and the resumable-session list. Each request carries its own id and fail-safe timer.
 */
export class DeviceFeatures {
  private readonly terminals = new Map<string, TerminalController>();
  private readonly monitors = new Map<string, MonitorLease>();
  private readonly utilityTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly healthCacheWrittenAt = new Map<string, number>();
  private readonly sessionListInflight = new Map<string, SessionListRequest & { timeout: ReturnType<typeof setTimeout> }>();
  private readonly sessionListQueued = new Map<string, SessionListRequest>();

  constructor(private readonly host: DeviceFeaturesHost) {}

  private device(channelId: string): DeviceState | undefined {
    return this.host.store.getState().sessions.devices.find((d) => d.channelId === channelId);
  }

  // --- connection -----------------------------------------------------------------------------
  connectionChanged(channelId: string, connected: boolean): void {
    this.terminals.get(channelId)?.setConnected(connected);
    if (!connected) {
      this.clearUtilities(channelId);
      const pending = this.sessionListInflight.get(channelId);
      if (pending) this.failSessionList(channelId, pending, 'request-failed');
      return;
    }
    this.terminals.get(channelId)?.reattach();
    if (this.device(channelId)?.capabilities?.includes(DEVICE_CAPABILITY.KEEP_AWAKE_V1)) this.refreshKeepAwake(channelId);
    const monitor = this.monitors.get(channelId);
    if (monitor) void this.sendMonitorStart(channelId, monitor.monitorId);
  }

  /** Station's snapshot changed what this laptop offers. */
  capabilitiesChanged(channelId: string): void {
    const capabilities = this.device(channelId)?.capabilities ?? [];
    if (!capabilities.includes(DEVICE_CAPABILITY.CLIPBOARD_V1)) this.clearTimer(channelId, 'clipboard');
    if (!capabilities.includes(DEVICE_CAPABILITY.KEEP_AWAKE_V1)) this.clearTimer(channelId, 'keepAwake');
    else this.refreshKeepAwake(channelId);
  }

  backgrounded(): void {
    for (const channelId of [...this.monitors.keys()]) this.stopMonitoring(channelId);
    for (const device of this.host.store.getState().sessions.devices) this.closeClipboard(device.channelId);
  }

  // --- inbound --------------------------------------------------------------------------------
  /** Handle a device CONTROL message. Returns false when it is not a device-feature message. */
  receive(channelId: string, message: EventEnvelope): boolean {
    if (isTerminalEnvelope(message)) {
      this.terminals.get(channelId)?.receive(message);
      return true;
    }
    switch (message.eventSubtype) {
      case SUBTYPE.CONTROL.CLIPBOARD_RESULT: {
        const result = message.msg as { requestId: string; operation: 'read' | 'write'; code: DeviceUtilityCode; text?: string };
        const clipboard = this.device(channelId)?.clipboard;
        if (!clipboard?.pending || result.requestId !== clipboard.requestId || result.operation !== clipboard.operation) return true;
        this.clearTimer(channelId, 'clipboard');
        this.host.store.dispatch(deviceClipboardResultReceived({
          channelId, result: clipboardResult(result.requestId, result.operation, result.code, result.text).msg,
        }));
        return true;
      }
      case SUBTYPE.CONTROL.KEEP_AWAKE_STATUS: {
        const status = message.msg as ReturnType<typeof keepAwakeStatus>['msg'];
        if (
          !Number.isSafeInteger(status.revision) || status.revision < 0 ||
          typeof status.active !== 'boolean' ||
          (status.requestId !== null && typeof status.requestId !== 'string') ||
          (status.leaseId !== null && typeof status.leaseId !== 'string') ||
          (status.active && (!status.leaseId || !Number.isFinite(status.expiresAt))) ||
          !DEVICE_UTILITY_CODES.includes(status.code)
        ) return true;
        if (status.requestId !== null && status.requestId === this.device(channelId)?.keepAwake?.requestId) {
          this.clearTimer(channelId, 'keepAwake');
        }
        this.host.store.dispatch(deviceKeepAwakeStatusReceived({ channelId, status: keepAwakeStatus(status.requestId, status).msg }));
        return true;
      }
      case SUBTYPE.CONTROL.DEVICE_SNAPSHOT:
        this.receiveTelemetry(channelId, message.msg as DeviceSnapshotMsg);
        return true;
      case SUBTYPE.CONTROL.SESSION_LIST:
        this.receiveSessionList(channelId, message.msg as SessionListMsg);
        return true;
      default:
        return false;
    }
  }

  // --- terminal -------------------------------------------------------------------------------
  terminalDenied(channelId: string, message: string): void {
    this.terminals.get(channelId)?.denied(message);
  }

  terminal(channelId: string): TerminalController {
    let terminal = this.terminals.get(channelId);
    if (!terminal) {
      terminal = new TerminalController({
        capabilities: () => this.device(channelId)?.capabilities ?? [],
        send: (message) => this.host.send(channelId, message),
      });
      terminal.setConnected(this.device(channelId)?.connected ?? false);
      this.terminals.set(channelId, terminal);
    }
    return terminal;
  }

  // --- clipboard ------------------------------------------------------------------------------
  openClipboard(channelId: string): void {
    this.closeClipboard(channelId);
    if (this.device(channelId)) this.host.store.dispatch(deviceClipboardOpened(channelId));
  }

  closeClipboard(channelId: string): void {
    this.clearTimer(channelId, 'clipboard');
    this.host.store.dispatch(deviceClipboardCleared(channelId));
  }

  readClipboard(channelId: string): void {
    this.sendClipboard(channelId, 'read');
  }

  writeClipboard(channelId: string, text: string): void {
    this.sendClipboard(channelId, 'write', text);
  }

  private sendClipboard(channelId: string, operation: 'read' | 'write', text?: string): void {
    const device = this.device(channelId);
    if (!device?.clipboard || device.clipboard.pending) return;
    const requestId = crypto.randomUUID();
    this.host.store.dispatch(deviceClipboardStarted({ channelId, requestId, operation }));
    const fail = (code: DeviceUtilityCode): void => {
      if (this.device(channelId)?.clipboard?.requestId !== requestId) return;
      this.clearTimer(channelId, 'clipboard');
      this.host.store.dispatch(deviceClipboardResultReceived({ channelId, result: clipboardResult(requestId, operation, code).msg }));
    };
    if (!device.capabilities?.includes(DEVICE_CAPABILITY.CLIPBOARD_V1)) return fail('unsupported');
    if (!device.connected) return fail('unavailable');
    if (operation === 'write') {
      const error = clipboardTextError(text);
      if (error) return fail(error);
    }
    const message = operation === 'read' ? clipboardRead(requestId) : clipboardWrite(requestId, text ?? '');
    this.armTimer(channelId, 'clipboard', () => fail('timeout'));
    void this.host.send(channelId, message).catch(() => fail('unavailable'));
  }

  // --- keep awake -----------------------------------------------------------------------------
  refreshKeepAwake(channelId: string): void {
    this.sendKeepAwake(channelId, 'status');
  }

  startKeepAwake(channelId: string, durationMs: number): void {
    this.sendKeepAwake(channelId, 'start', durationMs);
  }

  stopKeepAwake(channelId: string): void {
    this.sendKeepAwake(channelId, 'stop');
  }

  private sendKeepAwake(channelId: string, operation: 'status' | 'start' | 'stop', durationMs?: number): void {
    const device = this.device(channelId);
    if (!device || device.keepAwake?.pending) return;
    const requestId = crypto.randomUUID();
    this.host.store.dispatch(deviceKeepAwakeStarted({ channelId, requestId }));
    const fail = (code: DeviceUtilityCode): void => {
      if (this.device(channelId)?.keepAwake?.requestId !== requestId) return;
      this.clearTimer(channelId, 'keepAwake');
      this.host.store.dispatch(deviceKeepAwakeFailed({ channelId, requestId, code }));
    };
    if (!device.capabilities?.includes(DEVICE_CAPABILITY.KEEP_AWAKE_V1)) return fail('unsupported');
    if (!device.connected) return fail('unavailable');
    const duration = normalizeKeepAwakeDuration(durationMs ?? NaN);
    if (operation === 'start' && duration === null) return fail('invalid-request');
    const status = device.keepAwake?.status;
    const leaseId = status?.active ? status.leaseId : null;
    if (operation === 'stop' && !leaseId) return fail('lease-mismatch');
    const message = operation === 'status'
      ? keepAwakeStatusRequest(requestId)
      : operation === 'stop'
        ? keepAwakeStop(requestId, leaseId ?? '')
        : keepAwakeStart(requestId, leaseId ?? crypto.randomUUID(), duration ?? NaN);
    this.armTimer(channelId, 'keepAwake', () => fail('timeout'));
    void this.host.send(channelId, message).catch(() => fail('unavailable'));
  }

  private clearUtilities(channelId: string): void {
    this.clearTimer(channelId, 'clipboard');
    this.clearTimer(channelId, 'keepAwake');
    this.host.store.dispatch(deviceUtilitiesCleared(channelId));
  }

  private armTimer(channelId: string, name: 'clipboard' | 'keepAwake', fn: () => void): void {
    this.clearTimer(channelId, name);
    this.utilityTimers.set(`${channelId}|${name}`, setTimeout(fn, UTILITY_TIMEOUT_MS));
  }

  private clearTimer(channelId: string, name: 'clipboard' | 'keepAwake'): void {
    const key = `${channelId}|${name}`;
    const timer = this.utilityTimers.get(key);
    if (timer) clearTimeout(timer);
    this.utilityTimers.delete(key);
  }

  // --- telemetry ------------------------------------------------------------------------------
  startMonitoring(channelId: string): void {
    if (!this.host.foreground()) return;
    const device = this.device(channelId);
    if (!device?.capabilities?.includes(DEVICE_CAPABILITY.MONITOR_V1)) return;
    const existing = this.monitors.get(channelId);
    if (existing && this.host.clock() < existing.expiresAt) {
      void this.sendMonitorStart(channelId, existing.monitorId);
      return;
    }
    if (existing) {
      clearInterval(existing.renewal);
      this.monitors.delete(channelId);
    }
    const monitorId = crypto.randomUUID();
    const renewal = setInterval(() => this.startMonitoring(channelId), MONITOR_RENEW_MS);
    this.monitors.set(channelId, { monitorId, expiresAt: this.host.clock() + MONITOR_LEASE_MS, renewal });
    this.host.store.dispatch(deviceMonitoringStarted({ channelId, monitorId, startedAt: this.host.clock() }));
    void this.sendMonitorStart(channelId, monitorId);
  }

  stopMonitoring(channelId: string): void {
    const lease = this.monitors.get(channelId);
    if (!lease) return;
    clearInterval(lease.renewal);
    this.monitors.delete(channelId);
    this.healthCacheWrittenAt.delete(channelId);
    this.host.store.dispatch(deviceMonitoringStopped({ channelId, monitorId: lease.monitorId }));
    // The Station's lease is the cleanup fallback when this stop cannot be delivered.
    void this.host.send(channelId, deviceMonitorStop(lease.monitorId)).catch(() => {});
  }

  private async sendMonitorStart(channelId: string, monitorId: string): Promise<void> {
    if (this.monitors.get(channelId)?.monitorId !== monitorId) return;
    if (!this.device(channelId)?.connected) {
      this.host.store.dispatch(deviceMonitoringFailed({ channelId, monitorId, error: 'Waiting for the laptop to reconnect.' }));
      return;
    }
    try {
      await this.host.send(channelId, deviceMonitorStart(monitorId, MONITOR_INTERVAL_MS, MONITOR_LEASE_MS));
      const current = this.monitors.get(channelId);
      if (current?.monitorId === monitorId) current.expiresAt = this.host.clock() + MONITOR_LEASE_MS;
    } catch (err) {
      this.host.store.dispatch(deviceMonitoringFailed({
        channelId, monitorId, error: err instanceof Error ? err.message : 'Could not start device monitoring.',
      }));
    }
  }

  private receiveTelemetry(channelId: string, snapshot: DeviceSnapshotMsg): void {
    if (snapshot.schemaVersion !== 1 || typeof snapshot.monitorId !== 'string' ||
        !Number.isInteger(snapshot.sequence) || snapshot.sequence < 0) return;
    const monitoring = this.device(channelId)?.monitoring;
    if (!monitoring || snapshot.monitorId !== monitoring.monitorId || snapshot.sequence <= monitoring.latestSequence) return;
    this.host.store.dispatch(deviceSnapshotReceived({ channelId, snapshot }));
    const cachedHealth: DeviceHealthCache = {
      capturedAt: snapshot.capturedAt,
      effectiveIntervalMs: snapshot.effectiveIntervalMs ?? MONITOR_INTERVAL_MS,
      system: snapshot.system,
      issues: snapshot.issues.filter((issue) => issue.component !== 'apps'),
    };
    this.host.store.dispatch(deviceHealthCached({ channelId, cachedHealth }));
    // Persist the first sample of a visit, then at most once a minute.
    const lastWrite = this.healthCacheWrittenAt.get(channelId);
    if (lastWrite === undefined || this.host.clock() - lastWrite >= HEALTH_CACHE_WRITE_MS) {
      this.healthCacheWrittenAt.set(channelId, this.host.clock());
      void patchDevice(channelId, { cachedHealth });
    }
  }

  // --- resumable sessions ---------------------------------------------------------------------
  /** One request per laptop at a time; a newer folder/sort replaces any queued one. */
  refreshSessions(channelId: string, cwd?: string | null, sort: SessionListSort = 'activity'): void {
    const request: SessionListRequest = { requestId: crypto.randomUUID(), cwd: cwd ?? null, sort };
    const pending = this.sessionListInflight.get(channelId);
    if (pending?.cwd === request.cwd && pending.sort === request.sort) return;
    const queued = this.sessionListQueued.get(channelId);
    if (queued?.cwd === request.cwd && queued.sort === request.sort) return;
    this.host.store.dispatch(deviceSessionListRefreshStarted({ channelId, ...request }));
    if (pending) {
      if (queued) this.host.store.dispatch(deviceSessionListRefreshCancelled({ channelId, ...queued }));
      this.sessionListQueued.set(channelId, request);
      return;
    }
    this.startSessionList(channelId, request);
  }

  private startSessionList(channelId: string, request: SessionListRequest): void {
    const timeout = setTimeout(() => {
      const active = this.sessionListInflight.get(channelId);
      if (active?.requestId === request.requestId) this.failSessionList(channelId, active, 'request-timeout');
    }, SESSION_LIST_TIMEOUT_MS);
    const active = { ...request, timeout };
    this.sessionListInflight.set(channelId, active);
    void this.host.send(channelId, sessionListRequest(null, request.cwd, request.sort, request.requestId)).catch(() => {
      if (this.sessionListInflight.get(channelId) === active) this.failSessionList(channelId, active, 'request-failed');
    });
  }

  private failSessionList(
    channelId: string,
    active: SessionListRequest & { timeout: ReturnType<typeof setTimeout> },
    error: 'request-timeout' | 'request-failed' | 'session-store-unavailable',
  ): void {
    this.host.store.dispatch(deviceSessionListRefreshFailed({
      channelId, requestId: active.requestId, cwd: active.cwd, sort: active.sort, error,
    }));
    this.finishSessionList(channelId, active);
  }

  private finishSessionList(channelId: string, active: SessionListRequest & { timeout: ReturnType<typeof setTimeout> }): void {
    if (this.sessionListInflight.get(channelId) !== active) return;
    clearTimeout(active.timeout);
    this.sessionListInflight.delete(channelId);
    const queued = this.sessionListQueued.get(channelId);
    if (!queued) return;
    this.sessionListQueued.delete(channelId);
    this.startSessionList(channelId, queued);
  }

  private receiveSessionList(channelId: string, msg: SessionListMsg): void {
    const active = this.sessionListInflight.get(channelId);
    if (!active || (msg.requestId ?? active.requestId) !== active.requestId) return;
    if (msg.errorCode === 'session-store-unavailable') {
      this.failSessionList(channelId, active, 'session-store-unavailable');
      return;
    }
    const sessions = (msg.sessions ?? []).filter(
      (s) => s && typeof s.sessionId === 'string' && s.sessionId && typeof s.cwd === 'string' && s.cwd,
    );
    this.host.store.dispatch(deviceSessionsReceived({
      channelId,
      requestId: active.requestId,
      cwd: active.cwd,
      sort: active.sort,
      receivedAt: this.host.clock(),
      sessions,
      ...(msg.folders ? { folders: msg.folders } : {}),
    }));
    this.finishSessionList(channelId, active);
  }

  // --- teardown -------------------------------------------------------------------------------
  forget(channelId: string): void {
    this.terminals.get(channelId)?.dispose();
    this.terminals.delete(channelId);
    this.clearUtilities(channelId);
    const lease = this.monitors.get(channelId);
    if (lease) clearInterval(lease.renewal);
    this.monitors.delete(channelId);
    const pending = this.sessionListInflight.get(channelId);
    if (pending) clearTimeout(pending.timeout);
    this.sessionListInflight.delete(channelId);
    this.sessionListQueued.delete(channelId);
  }

  dispose(): void {
    for (const terminal of this.terminals.values()) terminal.dispose();
    this.terminals.clear();
    for (const lease of this.monitors.values()) clearInterval(lease.renewal);
    this.monitors.clear();
    for (const timer of this.utilityTimers.values()) clearTimeout(timer);
    this.utilityTimers.clear();
    for (const pending of this.sessionListInflight.values()) clearTimeout(pending.timeout);
    this.sessionListInflight.clear();
    this.sessionListQueued.clear();
  }
}
