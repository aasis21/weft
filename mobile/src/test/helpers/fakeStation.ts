// Fake Station channel: stands in for the encrypted link to a laptop's Weft Station.
//
// setup.ts mocks `@/lib/weftClient` with `weftClientMock`, so `pairStation` / `connectStation`
// hand the runtime a FakeStationLink instead of a real SecureChannel. Tests drive the laptop side
// through the link (`emitStation`, `emit` for device CONTROL, `session(id).emit`) and read what the phone sent.
import { STATION_FRAME, STATION_TOPIC, parseSessionFrame, sessionFrame, stationPong } from '@aasis21/weft-shared';
import type { EventEnvelope } from '@aasis21/weft-shared';
import type { StationLink, StationOutboundFrame, StationPairing } from '@/lib/weftClient';

type FrameHandler = (frame: unknown) => void;
type StatusHandler = (status: 'connected' | 'disconnected') => void;
type SentFrame = StationOutboundFrame & Record<string, unknown>;

function payloadsOfKind(messages: Array<{ eventType: string; eventSubtype?: unknown; msg?: unknown }>, kind: string) {
  return messages
    .filter((m) => `${m.eventType}.${String(m.eventSubtype)}` === kind)
    .map((m) => m.msg as Record<string, unknown>);
}

/** One session's stream inside the fake link, shaped like the old per-session test client. */
export class FakeSessionView {
  /** Every envelope the phone sent to this session, in order. */
  readonly sent: EventEnvelope[] = [];

  constructor(private readonly link: FakeStationLink, readonly sessionId: string) {}

  /** Receives the phone's messages for this session; replace it to simulate a failing send. */
  send = async (message: EventEnvelope): Promise<void> => {
    this.sent.push(message);
  };

  /** Deliver a message from the session to the phone. */
  emit(message: EventEnvelope): void {
    this.link.emitSession(this.sessionId, message);
  }

  sentOfKind(kind: string): Record<string, unknown>[] {
    return payloadsOfKind(this.sent, kind);
  }

  get lastSent(): EventEnvelope | undefined {
    return this.sent[this.sent.length - 1];
  }

  voiceModeStates(): boolean[] {
    return this.sentOfKind('control.voice_mode')
      .map((msg) => msg.active)
      .filter((active): active is boolean => typeof active === 'boolean');
  }

  clearSent(): void {
    this.sent.length = 0;
  }
}

export class FakeStationLink implements StationLink {
  /** Every non-session frame the phone sent (station frames and device CONTROL). */
  readonly sent: SentFrame[] = [];
  closed = false;
  /** Set to observe raw inbound frames like the real link does (before decryption). */
  onInbound?: (handler: () => void) => () => void;
  /** Answer heartbeats like a healthy Station; turn off to test a silent laptop. */
  autoPong = true;
  private readonly handlers = new Map<string, Set<FrameHandler>>();
  private readonly statusHandlers = new Set<StatusHandler>();
  private readonly sessions = new Map<string, FakeSessionView>();

  constructor(readonly channelId: string) {}

  send = async (frame: StationOutboundFrame): Promise<void> => {
    if (this.closed) throw new Error('The link is closed.');
    const routed = parseSessionFrame(frame);
    if (routed) {
      await this.session(routed.sessionId).send(routed.message);
      return;
    }
    const sent = frame as SentFrame;
    this.sent.push(sent);
    if (this.autoPong && sent.eventType === STATION_TOPIC.STATION && sent.eventSubtype === STATION_FRAME.PING) {
      queueMicrotask(() => this.emitStation(stationPong(String(sent.id))));
    }
  };

  on = (topic: string, handler: FrameHandler): (() => void) => {
    const set = this.handlers.get(topic) ?? new Set<FrameHandler>();
    set.add(handler);
    this.handlers.set(topic, set);
    return () => set.delete(handler);
  };

  onStatus = (handler: StatusHandler): (() => void) => {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  };

  close = async (): Promise<void> => {
    this.closed = true;
    this.handlers.clear();
    this.statusHandlers.clear();
  };

  // --- laptop side ------------------------------------------------------------------------------
  emitTopic(topic: string, frame: unknown): void {
    for (const handler of [...(this.handlers.get(topic) ?? [])]) handler(frame);
  }

  emitStation(frame: object): void {
    this.emitTopic(STATION_TOPIC.STATION, frame);
  }

  /** Deliver a device CONTROL message (terminal, clipboard, telemetry...) from the laptop. */
  emit(message: EventEnvelope): void {
    this.emitTopic('control', message);
  }

  emitSession(sessionId: string, message: EventEnvelope): void {
    this.emitTopic(STATION_TOPIC.SESSION, sessionFrame(sessionId, message));
  }

  /** The socket dropped. */
  drop(): void {
    for (const handler of [...this.statusHandlers]) handler('disconnected');
  }

  /** Old-style socket control: only a drop has an effect; the runtime reconnects by itself. */
  setStatus(status: 'connected' | 'disconnected'): void {
    if (status === 'disconnected') this.drop();
  }

  session(sessionId: string): FakeSessionView {
    let view = this.sessions.get(sessionId);
    if (!view) {
      view = new FakeSessionView(this, sessionId);
      this.sessions.set(sessionId, view);
    }
    return view;
  }

  /** Station frames the phone sent, optionally of one subtype. */
  stationFrames(subtype?: string): SentFrame[] {
    return this.sent.filter((f) => f.eventType === STATION_TOPIC.STATION && (!subtype || f.eventSubtype === subtype));
  }

  /** Device CONTROL payloads the phone sent, e.g. `control.terminal_request`. */
  sentOfKind(kind: string): Record<string, unknown>[] {
    return payloadsOfKind(this.sent as Array<{ eventType: string; eventSubtype?: unknown; msg?: unknown }>, kind);
  }

  clearSent(): void {
    this.sent.length = 0;
  }
}

class FakeStationRegistry {
  private readonly byChannel = new Map<string, FakeStationLink>();
  private all: FakeStationLink[] = [];
  connectFailures = 0;

  create(channelId: string): FakeStationLink {
    const link = new FakeStationLink(channelId);
    this.byChannel.set(channelId, link);
    this.all.push(link);
    return link;
  }

  /** The newest link for a laptop (every reconnect makes a new one). */
  get(channelId: string): FakeStationLink | undefined {
    return this.byChannel.get(channelId);
  }

  forChannel(channelId: string): FakeStationLink[] {
    return this.all.filter((link) => link.channelId === channelId);
  }

  reset(): void {
    this.byChannel.clear();
    this.all = [];
    this.connectFailures = 0;
  }
}

export const stations = new FakeStationRegistry();

export function fakeStationPairing(channelId: string): StationPairing {
  return {
    channelId,
    pub: `peer-${channelId}`,
    publicKeyB64: `pub-${channelId}`,
    privateKeyJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'd' } as JsonWebKey,
    transport: { kind: 'supabase', url: 'https://relay.example', anonKey: 'anon' },
    pairVersion: 2,
  };
}

/** Tests pass a bare channel id (or a JSON payload with one) as the scanned QR. */
function channelIdFromRaw(raw: unknown): string {
  if (typeof raw !== 'string') return (raw as { channelId: string }).channelId;
  try {
    const parsed = JSON.parse(raw) as { channelId?: string };
    if (parsed?.channelId) return parsed.channelId;
  } catch {
    /* not JSON — use as-is */
  }
  return raw;
}

/** The module mock installed for `@/lib/weftClient` in setup.ts. */
export const weftClientMock = {
  supabaseProbeEndpoint: () => null,
  getSenderName: () => 'WebApp',
  getStableDeviceId: () => 'phone-test-device',
  async pairStation(raw: unknown): Promise<{ link: FakeStationLink; pairing: StationPairing }> {
    const channelId = channelIdFromRaw(raw);
    return { link: stations.create(channelId), pairing: fakeStationPairing(channelId) };
  },
  async connectStation(material: { channelId: string }): Promise<FakeStationLink> {
    if (stations.connectFailures > 0) {
      stations.connectFailures -= 1;
      throw new Error('Couldn’t reach the laptop.');
    }
    return stations.create(material.channelId);
  },
};
