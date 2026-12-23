import {
  EVENT_TYPE,
  STATION_FRAME,
  STATION_TIMING,
  STATION_TOPIC,
  isValidEnvelope,
  parseSessionFrame,
  parseStationFrame,
  sessionFrame,
  stationHello,
  stationPing,
  stationWatch,
} from '@aasis21/weft-shared';
import type { EventEnvelope, StationFrame } from '@aasis21/weft-shared';
import type { StationLink, StationOutboundFrame } from './weftClient';

export type StationConnection = 'connecting' | 'connected' | 'offline';

export interface StationWatch {
  activeSessionId: string | null;
  foreground: boolean;
}

/** Background retries back off further than foreground ones: nobody is looking. */
export const RECONNECT_MAX_BACKGROUND_MS = 5 * 60_000;
const RECONNECT_BASE_MS = 1_000;
/**
 * How long a new link may stay without a snapshot before it is treated as dead. Station holds its
 * hello reply for about 6 s after a restart so that redialling sessions are included.
 */
export const SNAPSHOT_TIMEOUT_MS = 12_000;
/**
 * A link that missed a pong and delivered nothing else gets one immediate re-ping and this long to
 * answer before it is dropped. With the foreground ping cadence a dead socket is noticed within
 * PING_FOREGROUND_MS + PONG_TIMEOUT_MS + PONG_GRACE_MS (about 35 s, typically 15–25 s).
 */
export const PONG_GRACE_MS = 5_000;
/**
 * After a healthy link drops, the laptop reads "Reconnecting…" this long before "Offline": short
 * drops (tunnel blips, a busy phone) never flash Offline.
 */
export const OFFLINE_AFTER_MS = 30_000;

export interface StationClientOptions {
  /** Dial the Station and complete the pairing handshake. An aborted signal abandons the attempt. */
  connect(signal: AbortSignal): Promise<StationLink>;
  appVersion?: string | null;
  watch?: StationWatch;
  /** Jitter source, injectable for deterministic tests. */
  random?: () => number;
}

export interface StationClientEvents {
  connection?(state: StationConnection, error?: string): void;
  /** Every validated "station" frame except heartbeat replies. */
  stationFrame?(frame: StationFrame): void;
  /** Device-level CONTROL messages (terminal, files, keep-awake, telemetry, session list...). */
  control?(message: EventEnvelope): void;
  /** Session frames for a session nothing is subscribed to. */
  unroutedSession?(sessionId: string, message: EventEnvelope): void;
}

/**
 * One session's stream inside the Station channel. Shaped like a standalone channel so the
 * per-session message handling does not care that it is multiplexed.
 */
export interface SessionChannel {
  readonly sessionId: string;
  send(message: EventEnvelope): Promise<void>;
  subscribe(handler: (message: EventEnvelope) => void): () => void;
  /** Mirrors the Station channel: every session stream goes up and down with it. */
  onStatus(handler: (status: 'connected' | 'disconnected') => void): () => void;
}

/**
 * The phone's single connection to one paired laptop: handshake, hello, heartbeat, watch
 * renewal, reconnect triggers, and routing of the "station", "session" and device CONTROL topics.
 */
export class StationClient {
  private link: StationLink | null = null;
  private linkCleanup: Array<() => void> = [];
  private state: StationConnection = 'offline';
  private stopped = true;
  private attempt = 0;
  private dialing = 0;
  private failures = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setTimeout> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null;
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;
  private dialAbort: AbortController | null = null;
  private pingSeq = 0;
  /** The newest unanswered ping; a pong for any outstanding ping counts. */
  private awaitingPong: string | null = null;
  private readonly outstandingPings = new Set<string>();
  /**
   * Inbound frames seen on the current link, counted as they reach the socket (before decryption)
   * when the link reports that, else as they are handled. Any frame is proof of life: a busy or
   * throttled phone may still have the pong queued behind them.
   */
  private inbound = 0;
  private inboundAtPing = 0;
  private snapshotExtended = false;
  /** Something arrived on the current link, so it is known to work end to end. */
  private proven = false;
  private watch: StationWatch;
  private readonly random: () => number;
  private readonly sessionHandlers = new Map<string, Set<(message: EventEnvelope) => void>>();
  private readonly statusHandlers = new Set<(status: 'connected' | 'disconnected') => void>();
  private readonly sessionChannels = new Map<string, SessionChannel>();

  constructor(
    private readonly options: StationClientOptions,
    private readonly events: StationClientEvents = {},
  ) {
    this.watch = options.watch ?? { activeSessionId: null, foreground: true };
    this.random = options.random ?? Math.random;
  }

  get connection(): StationConnection {
    return this.state;
  }

  get connected(): boolean {
    return this.state === 'connected';
  }

  /** Start connecting and keep reconnecting until {@link stop}. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.dial();
  }

  /** Close the channel and stop reconnecting. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.clearRetry();
    this.abortDial();
    this.attempt += 1;
    const link = this.link;
    this.detach();
    this.setState('offline');
    if (link) await link.close().catch(() => {});
  }

  /**
   * A reconnect trigger fired (app foreground, network online). Dial now if offline, resetting the
   * backoff. With a link, its liveness timers restart: after a suspension the timers and the
   * messages that arrived meanwhile are released together, so the messages are handled first (one
   * macrotask later), then the link is checked with a fresh ping.
   */
  wake(): void {
    if (this.stopped) return;
    const link = this.link;
    if (link) {
      this.clearLivenessTimers();
      if (this.snapshotTimer) this.armSnapshotTimer(link);
      if (this.resumeTimer) return;
      this.resumeTimer = setTimeout(() => {
        this.resumeTimer = null;
        if (link === this.link) this.ping();
      }, 0);
      return;
    }
    this.failures = 0;
    if (this.dialing) return;
    this.clearRetry();
    this.dial();
  }

  /**
   * The user asked to retry: redial right now with a fresh backoff, abandoning any dial in flight
   * and any link that has not delivered its snapshot yet. A working link is just checked.
   */
  retry(): void {
    if (this.stopped) return;
    this.failures = 0;
    this.clearRetry();
    if (this.link) {
      if (this.state === 'connected') {
        this.wake();
        return;
      }
      const link = this.link;
      this.detach();
      void link.close().catch(() => {});
    }
    this.abortDial();
    this.dial();
  }

  /** The phone's active session or foreground state changed. */
  setWatch(watch: StationWatch): void {
    const changed = watch.activeSessionId !== this.watch.activeSessionId || watch.foreground !== this.watch.foreground;
    const foregroundChanged = watch.foreground !== this.watch.foreground;
    this.watch = { ...watch };
    if (!changed || !this.link) return;
    this.sendWatch();
    if (foregroundChanged) {
      this.armRenewal();
      if (!this.awaitingPong && !this.resumeTimer) this.schedulePing();
    }
  }

  /** Send a device-level CONTROL envelope. */
  send(message: EventEnvelope): Promise<void> {
    return this.publish(message);
  }

  /** Send a "station" topic frame (start, resume...). */
  sendStation(frame: StationOutboundFrame): Promise<void> {
    return this.publish(frame);
  }

  sendSession(sessionId: string, message: EventEnvelope): Promise<void> {
    return this.publish(sessionFrame(sessionId, message));
  }

  /** The per-session view of this channel; the same object for the same session id. */
  session(sessionId: string): SessionChannel {
    let channel = this.sessionChannels.get(sessionId);
    if (!channel) {
      channel = {
        sessionId,
        send: (message) => this.sendSession(sessionId, message),
        subscribe: (handler) => {
          let handlers = this.sessionHandlers.get(sessionId);
          if (!handlers) {
            handlers = new Set();
            this.sessionHandlers.set(sessionId, handlers);
          }
          handlers.add(handler);
          return () => {
            handlers?.delete(handler);
            if (handlers?.size === 0) this.sessionHandlers.delete(sessionId);
          };
        },
        onStatus: (handler) => {
          this.statusHandlers.add(handler);
          return () => this.statusHandlers.delete(handler);
        },
      };
      this.sessionChannels.set(sessionId, channel);
    }
    return channel;
  }

  /** Station accepts phone frames only once its snapshot is out (it denies them during a restart hold). */
  private publish(frame: StationOutboundFrame): Promise<void> {
    if (!this.link) return Promise.reject(new Error('The laptop is offline.'));
    if (this.state !== 'connected') return Promise.reject(new Error('The laptop is still connecting.'));
    return this.link.send(frame);
  }

  private dial(): void {
    if (this.stopped || this.link || this.dialing) return;
    const attempt = ++this.attempt;
    const abort = new AbortController();
    this.dialing = attempt;
    this.dialAbort = abort;
    this.setState('connecting');
    void this.options.connect(abort.signal).then(
      (link) => {
        if (this.stopped || attempt !== this.attempt) {
          void link.close().catch(() => {});
          return;
        }
        this.dialing = 0;
        this.dialAbort = null;
        this.attach(link);
      },
      (error: unknown) => {
        if (this.stopped || attempt !== this.attempt) return;
        this.dialing = 0;
        this.dialAbort = null;
        this.failures += 1;
        this.setState('offline', error instanceof Error ? error.message : 'Could not reach the laptop.');
        this.scheduleRetry();
      },
    );
  }

  /** Abandon the dial in flight: its late result is discarded and its socket closed. */
  private abortDial(): void {
    if (!this.dialing) return;
    this.dialAbort?.abort();
    this.dialAbort = null;
    this.dialing = 0;
    this.attempt += 1;
  }

  /** Delay before the next dial: immediate after a healthy link dropped, then exponential. */
  retryDelay(failures = this.failures): number {
    if (failures === 0) return 0;
    const cap = this.watch.foreground ? STATION_TIMING.RECONNECT_MAX_FOREGROUND_MS : RECONNECT_MAX_BACKGROUND_MS;
    const base = Math.min(RECONNECT_BASE_MS * 2 ** Math.min(failures - 1, 16), cap);
    return Math.min(cap, Math.round(base * (0.8 + 0.4 * this.random())));
  }

  private scheduleRetry(): void {
    if (this.stopped) return;
    this.clearRetry();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.dial();
    }, this.retryDelay());
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private attach(link: StationLink): void {
    this.link = link;
    this.proven = false;
    this.inbound = 0;
    this.inboundAtPing = 0;
    this.snapshotExtended = false;
    this.linkCleanup = [
      link.on(STATION_TOPIC.STATION, (frame) => this.onStationFrame(link, frame)),
      link.on(STATION_TOPIC.SESSION, (frame) => this.onSessionFrame(link, frame)),
      link.on(EVENT_TYPE.CONTROL, (message) => {
        if (link !== this.link) return;
        this.inbound += 1;
        if (!isValidEnvelope(message)) return;
        this.markProven();
        this.events.control?.(message as EventEnvelope);
      }),
      link.onStatus((status) => {
        if (status === 'disconnected' && link === this.link) this.drop('The connection to the laptop dropped.');
      }),
      ...(link.onInbound ? [link.onInbound(() => {
        if (link === this.link) this.inbound += 1;
      })] : []),
    ];
    // Station expects hello first; later sends queue behind it on the channel. A hello that cannot
    // be sent, or that gets no snapshot back, leaves a link that only looks alive: redial instead.
    void link.send(stationHello({
      appVersion: this.options.appVersion ?? null,
      activeSessionId: this.watch.activeSessionId,
      foreground: this.watch.foreground,
    })).catch(() => {
      if (link === this.link) this.drop('Could not greet the laptop.');
    });
    this.armSnapshotTimer(link);
    this.schedulePing();
    this.armRenewal();
  }

  /**
   * A link with no snapshot after SNAPSHOT_TIMEOUT_MS is dead, unless frames are arriving (the
   * snapshot is queued behind them on a busy phone) or the timer itself ran late (the app was
   * suspended): then it gets one more window.
   */
  private armSnapshotTimer(link: StationLink): void {
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
    const due = Date.now() + SNAPSHOT_TIMEOUT_MS;
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null;
      if (link !== this.link) return;
      const late = Date.now() - due > PONG_GRACE_MS;
      if (!this.snapshotExtended && (this.inbound > 0 || late)) {
        this.snapshotExtended = true;
        this.armSnapshotTimer(link);
        return;
      }
      this.drop('The laptop did not answer.');
    }, SNAPSHOT_TIMEOUT_MS);
  }

  private clearLivenessTimers(): void {
    if (this.pingTimer) clearTimeout(this.pingTimer);
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.pingTimer = null;
    this.pongTimer = null;
    this.awaitingPong = null;
  }

  private detach(): void {
    for (const cleanup of this.linkCleanup) cleanup();
    this.linkCleanup = [];
    this.link = null;
    this.clearLivenessTimers();
    this.outstandingPings.clear();
    if (this.renewTimer) clearInterval(this.renewTimer);
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    this.snapshotTimer = null;
    this.renewTimer = null;
    this.resumeTimer = null;
  }

  /** Close a dead or failed link and reconnect. */
  private drop(reason: string): void {
    const link = this.link;
    if (!link) return;
    // A link that never delivered anything counts as a failed attempt, so a Station that accepts
    // and immediately drops connections is retried with backoff rather than in a tight loop.
    if (!this.proven) this.failures += 1;
    this.detach();
    void link.close().catch(() => {});
    this.setState('offline', reason);
    for (const handler of [...this.statusHandlers]) handler('disconnected');
    this.scheduleRetry();
  }

  private markProven(): void {
    this.proven = true;
    this.failures = 0;
  }

  private onStationFrame(link: StationLink, value: unknown): void {
    if (link !== this.link) return;
    this.inbound += 1;
    const frame = parseStationFrame(value);
    if (!frame) return;
    this.markProven();
    if (frame.eventSubtype === STATION_FRAME.PONG) {
      this.onPong(frame.id);
      return;
    }
    if (frame.eventSubtype === STATION_FRAME.SNAPSHOT) this.onSnapshot();
    this.events.stationFrame?.(frame);
  }

  /** The first snapshot on a link means Station is ready for this phone: only now is it connected. */
  private onSnapshot(): void {
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
    this.snapshotTimer = null;
    if (this.state === 'connected') return;
    this.setState('connected');
    for (const handler of [...this.statusHandlers]) handler('connected');
  }

  private onSessionFrame(link: StationLink, value: unknown): void {
    if (link !== this.link) return;
    this.inbound += 1;
    const parsed = parseSessionFrame(value);
    if (!parsed || !isValidEnvelope(parsed.message)) return;
    this.markProven();
    const handlers = this.sessionHandlers.get(parsed.sessionId);
    if (!handlers?.size) {
      this.events.unroutedSession?.(parsed.sessionId, parsed.message);
      return;
    }
    for (const handler of [...handlers]) handler(parsed.message);
  }

  private pingInterval(): number {
    return this.watch.foreground ? STATION_TIMING.PING_FOREGROUND_MS : STATION_TIMING.PING_BACKGROUND_MS;
  }

  private schedulePing(): void {
    if (this.pingTimer) clearTimeout(this.pingTimer);
    this.pingTimer = setTimeout(() => {
      this.pingTimer = null;
      this.ping();
    }, this.pingInterval());
  }

  /**
   * Ping and wait PONG_TIMEOUT_MS. Any frame in that window proves the link alive (the pong may
   * be queued behind it). Silence gets one immediate re-ping and PONG_GRACE_MS more; still
   * nothing, and the link is dropped.
   */
  private ping(grace = false): void {
    const link = this.link;
    if (!link) return;
    if (this.pingTimer) clearTimeout(this.pingTimer);
    this.pingTimer = null;
    const id = String(++this.pingSeq);
    this.awaitingPong = id;
    this.outstandingPings.add(id);
    this.inboundAtPing = this.inbound;
    void link.send(stationPing(id)).catch(() => {});
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      if (link !== this.link) return;
      if (this.inbound > this.inboundAtPing) {
        this.livenessProven();
        return;
      }
      if (!grace) {
        this.ping(true);
        return;
      }
      this.drop('The laptop stopped answering.');
    }, grace ? PONG_GRACE_MS : STATION_TIMING.PONG_TIMEOUT_MS);
  }

  private onPong(id: string): void {
    if (!this.outstandingPings.has(id)) return;
    this.livenessProven();
  }

  private livenessProven(): void {
    this.outstandingPings.clear();
    this.awaitingPong = null;
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.pongTimer = null;
    if (!this.resumeTimer) this.schedulePing();
  }
  private sendWatch(): void {
    if (!this.link) return;
    void this.link.send(stationWatch(this.watch)).catch(() => {});
  }

  /** A foreground app renews the Station lease with "watch" on a fixed cadence. */
  private armRenewal(): void {
    if (this.renewTimer) clearInterval(this.renewTimer);
    this.renewTimer = null;
    if (!this.link || !this.watch.foreground) return;
    this.renewTimer = setInterval(() => this.sendWatch(), STATION_TIMING.WATCH_RENEW_MS);
  }

  private setState(state: StationConnection, error?: string): void {
    if (state === this.state && !error) return;
    this.state = state;
    this.events.connection?.(state, error);
  }
}
