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

export interface StationClientOptions {
  /** Dial the Station and complete the pairing handshake. */
  connect(): Promise<StationLink>;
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
  private pingSeq = 0;
  private awaitingPong: string | null = null;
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
    this.dialing = 0;
    this.attempt += 1;
    const link = this.link;
    this.detach();
    this.setState('offline');
    if (link) await link.close().catch(() => {});
  }

  /**
   * A reconnect trigger fired (app foreground, network online). Dial now if offline, resetting the
   * backoff; if connected, check the link with an immediate ping.
   */
  wake(): void {
    if (this.stopped) return;
    if (this.link) {
      if (!this.awaitingPong) this.ping();
      return;
    }
    this.failures = 0;
    if (this.dialing) return;
    this.clearRetry();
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
      if (!this.awaitingPong) this.schedulePing();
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
    this.dialing = attempt;
    this.setState('connecting');
    void this.options.connect().then(
      (link) => {
        if (this.stopped || attempt !== this.attempt) {
          void link.close().catch(() => {});
          return;
        }
        this.dialing = 0;
        this.attach(link);
      },
      (error: unknown) => {
        if (this.stopped || attempt !== this.attempt) return;
        this.dialing = 0;
        this.failures += 1;
        this.setState('offline', error instanceof Error ? error.message : 'Could not reach the laptop.');
        this.scheduleRetry();
      },
    );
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
    this.linkCleanup = [
      link.on(STATION_TOPIC.STATION, (frame) => this.onStationFrame(link, frame)),
      link.on(STATION_TOPIC.SESSION, (frame) => this.onSessionFrame(link, frame)),
      link.on(EVENT_TYPE.CONTROL, (message) => {
        if (link !== this.link || !isValidEnvelope(message)) return;
        this.markProven();
        this.events.control?.(message as EventEnvelope);
      }),
      link.onStatus((status) => {
        if (status === 'disconnected' && link === this.link) this.drop('The connection to the laptop dropped.');
      }),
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
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null;
      if (link === this.link) this.drop('The laptop did not answer.');
    }, SNAPSHOT_TIMEOUT_MS);
    this.schedulePing();
    this.armRenewal();
  }

  private detach(): void {
    for (const cleanup of this.linkCleanup) cleanup();
    this.linkCleanup = [];
    this.link = null;
    this.awaitingPong = null;
    if (this.pingTimer) clearTimeout(this.pingTimer);
    if (this.pongTimer) clearTimeout(this.pongTimer);
    if (this.renewTimer) clearInterval(this.renewTimer);
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
    this.snapshotTimer = null;
    this.pingTimer = null;
    this.pongTimer = null;
    this.renewTimer = null;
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

  private ping(): void {
    const link = this.link;
    if (!link) return;
    if (this.pingTimer) clearTimeout(this.pingTimer);
    this.pingTimer = null;
    const id = String(++this.pingSeq);
    this.awaitingPong = id;
    void link.send(stationPing(id)).catch(() => {});
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      if (link === this.link) this.drop('The laptop stopped answering.');
    }, STATION_TIMING.PONG_TIMEOUT_MS);
  }

  private onPong(id: string): void {
    if (id !== this.awaitingPong) return;
    this.awaitingPong = null;
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.pongTimer = null;
    this.schedulePing();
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
