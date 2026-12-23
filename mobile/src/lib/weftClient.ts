import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { Capacitor } from '@capacitor/core';
import {
  SecureChannel,
  createLocalTransport,
  createSupabaseTransport,
  createRelayTransport,
  decodePairingInput,
  generateKeyPair,
  importKeyPair,
  parsePairingPayload,
  sayHello,
} from '@aasis21/weft-shared';
import type { PairingPayload, Transport, TransportDescriptor } from '@aasis21/weft-shared';

/** A handshake that never completes (wedged or suspended socket) must fail instead of hanging. */
const CONNECT_TIMEOUT_MS = 15_000;
/** A send whose relay acknowledgement never arrives must reject so optimistic UI can recover. */
const SEND_TIMEOUT_MS = 10_000;
const FIRST_PAIRING_TIMEOUT_MS = 20_000;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** Any frame published on the Station channel: its `eventType` is the transport topic. */
export interface StationOutboundFrame {
  eventType: string;
}

/**
 * One end-to-end encrypted channel to a laptop's Weft Station. Everything (session streams,
 * Station frames and device control messages) rides this one link; topics separate them.
 */
export interface StationLink {
  send(frame: StationOutboundFrame): Promise<void>;
  /** Receive decrypted frames published on one topic. */
  on(topic: string, handler: (frame: unknown) => void): () => void;
  /** Socket drop / rejoin after connect; transports that cannot detect it never call back. */
  onStatus(handler: (status: 'connected' | 'disconnected') => void): () => void;
  /**
   * Every inbound frame as it reaches the socket, before it is decrypted and handled: a busy phone
   * can have frames (even the pong) queued, and they still prove the link is alive.
   */
  onInbound?(handler: () => void): () => void;
  close(): Promise<void>;
}

/** The phone's stored pairing material for one Station (persisted in the device list). */
export interface StationPairingMaterial {
  channelId: string;
  /** Pairing protocol used by the Station QR. Missing means legacy version 1. */
  pairVersion?: 1 | 2;
  /** The Station's public key from its QR. */
  pub: string;
  /** This phone's own keypair from the first pairing; reused so Station recognises the phone. */
  publicKeyB64: string;
  privateKeyJwk: JsonWebKey;
  transport: TransportDescriptor;
}

export interface StationPairing extends StationPairingMaterial {
  /** The laptop's Weft version from the QR, when it reports one. */
  appVersion?: string;
}

/**
 * First pairing with a Station QR. Pass `identity` to keep this phone's existing keypair when the
 * same Station is scanned again.
 */
export async function pairStation(
  raw: string | PairingPayload,
  opts: {
    transport?: Transport;
    identity?: { publicKeyB64: string; privateKeyJwk: JsonWebKey };
    timeoutMs?: number;
  } = {},
): Promise<{ link: StationLink; pairing: StationPairing }> {
  const payload = parsePairingPayload(raw);
  if (!opts.identity && payload.expiresAt !== undefined && Date.now() >= payload.expiresAt) {
    throw new Error('This pairing code has expired. Show a fresh QR on the laptop and scan it again.');
  }
  const keyPair = opts.identity
    ? await importKeyPair({ privateKeyJwk: opts.identity.privateKeyJwk })
    : await generateKeyPair();
  const transport = opts.transport ?? createTransportFromDescriptor(payload.transport, payload.channelId);
  let link: StationLink;
  try {
    const { key, protocolVersion } = await sayHello({
      transport,
      keyPair,
      peerPublicKeyB64: payload.publicKeyB64,
      deviceId: getStableDeviceId(),
      senderName: getSenderName(),
      channelId: payload.channelId,
      waitForAck: true,
      timeoutMs: opts.timeoutMs ?? FIRST_PAIRING_TIMEOUT_MS,
      pairingToken: payload.pairingToken,
      pairVersion: payload.pairVersion,
    });
    link = await openLink(payload.channelId, key, transport, protocolVersion);
  } catch (err) {
    void transport.close().catch(() => {});
    throw err;
  }
  const pairing: StationPairing = {
    channelId: payload.channelId,
    pub: payload.publicKeyB64,
    publicKeyB64: keyPair.publicKeyB64,
    privateKeyJwk: await crypto.subtle.exportKey('jwk', keyPair.privateKey),
    transport: payload.transport,
    ...(payload.pairVersion ? { pairVersion: payload.pairVersion } : {}),
    ...(payload.appVersion ? { appVersion: payload.appVersion } : {}),
  };
  return { link, pairing };
}

/**
 * Reconnect to a paired Station with this phone's stored keypair. The challenge still derives a
 * fresh session key for every connection.
 */
export async function connectStation(
  material: StationPairingMaterial,
  opts: { transport?: Transport; signal?: AbortSignal } = {},
): Promise<StationLink> {
  if (opts.signal?.aborted) throw new Error('Connection attempt cancelled.');
  const privateKey = await crypto.subtle.importKey(
    'jwk',
    material.privateKeyJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );
  const transport = opts.transport ?? createTransportFromDescriptor(material.transport, material.channelId);
  let onAbort: (() => void) | undefined;
  try {
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error('Connection attempt cancelled.'));
      if (opts.signal?.aborted) onAbort();
      else opts.signal?.addEventListener('abort', onAbort, { once: true });
    });
    aborted.catch(() => {});
    return await withTimeout(
      Promise.race([(async () => {
        const { key, protocolVersion } = await sayHello({
          transport,
          keyPair: { privateKey, publicKeyB64: material.publicKeyB64 },
          peerPublicKeyB64: material.pub,
          deviceId: getStableDeviceId(),
          senderName: getSenderName(),
          channelId: material.channelId,
          waitForAck: true,
          pairVersion: material.pairVersion ?? 1,
        });
        return openLink(material.channelId, key, transport, protocolVersion);
      })(), aborted]),
      CONNECT_TIMEOUT_MS,
      'Couldn’t reach the laptop. Weft keeps trying.',
    );
  } catch (err) {
    void transport.close().catch(() => {});
    throw err;
  } finally {
    if (onAbort) opts.signal?.removeEventListener('abort', onAbort);
  }
}

/** Counts every inbound transport delivery for {@link StationLink.onInbound}, before decryption. */
function observeInbound(transport: Transport): { transport: Transport; onInbound(handler: () => void): () => void } {
  const handlers = new Set<() => void>();
  return {
    transport: {
      ...transport,
      subscribe: (event, handler) => transport.subscribe(event, (payload) => {
        for (const notify of handlers) notify();
        return handler(payload);
      }),
    },
    onInbound(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
  };
}

async function openLink(
  channelId: string,
  key: CryptoKey,
  transport: Transport,
  protocolVersion?: 1 | 2,
): Promise<StationLink> {
  const observed = observeInbound(transport);
  const channel = new SecureChannel({
    transport: observed.transport,
    key,
    identity: { channelId, senderId: getStableDeviceId(), senderName: getSenderName() },
    ...(protocolVersion ? { protocolVersion } : {}),
  });
  await channel.connect();
  return {
    send: (frame) =>
      withTimeout(
        channel.send(frame as never),
        SEND_TIMEOUT_MS,
        'Message timed out — the connection may be down. Try again.',
      ),
    on: (topic, handler) => channel.onEvent(topic, handler as never),
    onStatus: (handler) => channel.onStatus(handler as (status: string) => void),
    onInbound: (handler) => observed.onInbound(handler),
    close: () => channel.close(),
  };
}

// One Supabase client (one WebSocket) per distinct relay; Realtime multiplexes channels on it.
const sharedSupabaseClients = new Map<string, SupabaseClient>();

function getSupabaseClient(url: string, anonKey: string): SupabaseClient {
  const cacheKey = `${url}::${anonKey}`;
  let client = sharedSupabaseClients.get(cacheKey);
  if (!client) {
    client = createClient(url, anonKey, {
      // Weft authorizes Realtime with the anon key (private-channel RLS); no Supabase user session
      // exists, and auth refresh events would otherwise call setAuth() with the wrong token.
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    client.realtime.setAuth(anonKey);
    sharedSupabaseClients.set(cacheKey, client);
  }
  return client;
}

/** The same socket endpoint as the real transport. Contains the public API key; do not render it. */
export function supabaseProbeEndpoint(raw: string): string | null {
  try {
    const { transport } = parsePairingPayload(decodePairingInput(raw));
    if (transport.kind !== 'supabase') return null;
    const endpoint = new URL(getSupabaseClient(transport.url, transport.anonKey).realtime.endpointURL());
    return endpoint.protocol === 'wss:' && !endpoint.username && !endpoint.password ? endpoint.href : null;
  } catch {
    return null;
  }
}

/** Build the transport the laptop described in its QR. The phone carries no relay config of its own. */
function createTransportFromDescriptor(descriptor: TransportDescriptor, channelId: string): Transport {
  if (!descriptor?.kind) {
    throw new Error('This laptop pairing has no transport info. Scan a fresh QR from the laptop.');
  }
  if (descriptor.kind === 'local') return createLocalTransport({ channelId });
  if (descriptor.kind === 'supabase') {
    return createSupabaseTransport({
      client: getSupabaseClient(descriptor.url, descriptor.anonKey),
      channelId,
      ...(Capacitor.getPlatform() === 'android' ? { initialReconnectGraceMs: 4_000 } : {}),
    });
  }
  if (descriptor.kind === 'devtunnel') {
    // The relay matches this socket to the laptop's room by `?channelId=`.
    const socket = new WebSocket(withChannelId(descriptor.url, channelId));
    return createRelayTransport({ socket, channelId });
  }
  throw new Error(`Unknown transport kind "${(descriptor as { kind: string }).kind}".`);
}

function withChannelId(baseUrl: string, channelId: string): string {
  const sep = baseUrl.includes('?') ? '&' : '?';
  return `${baseUrl}${sep}channelId=${encodeURIComponent(channelId)}`;
}

/** The phone's display label on the wire: "App" in the installed app, "WebApp" in a browser. */
export function getSenderName(): string {
  try {
    return Capacitor.isNativePlatform() ? 'App' : 'WebApp';
  } catch {
    return 'WebApp';
  }
}

export function getStableDeviceId(): string {
  const key = 'weft.deviceId.v1';
  const existing = globalThis.localStorage?.getItem(key);
  if (existing) return existing;
  const next = `phone-${crypto.randomUUID?.() ?? Math.random().toString(36).slice(2)}`;
  globalThis.localStorage?.setItem(key, next);
  return next;
}
