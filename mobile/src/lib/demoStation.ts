import {
  SecureChannel, EVENT_TYPE, SUBTYPE, DEVICE_CAPABILITY, LAUNCH_STATE, STATION_FRAME, STATION_STATUS,
  buildPairingPayload, createPairingGate, generateKeyPair,
  parseSessionFrame, parseStationFrame, randomChannelId, sessionFrame, stationLaunch, stationPong, stationSnapshot,
  waitForPeer, terminalState, terminalSnapshot, terminalOutput,
  type Envelope, type EventEnvelope, type TerminalRequestMsg, type TerminalStateMsg, type TerminalSnapshotMsg, type Transport,
} from '@aasis21/weft-shared';
import { pairStation, type StationLink, type StationPairing } from './weftClient';
import { DEMO_CWD, DEMO_SESSION_ID, runDemoSession } from './demoSimulator';
import { MAX_TERMINAL_SNAPSHOT_BYTES, terminalSnapshotPayloadBytes } from '@/session/runtime/terminalController';

export const DEMO_LAPTOP_NAME = 'Demo laptop';

type DemoSnapshotResult = { ok: true; snapshot: TerminalSnapshotMsg } | { ok: false; error: string };

/** The demo emits complete CRLF-delimited lines, not an arbitrary application VT stream. */
export function boundDemoSnapshot(snapshot: TerminalSnapshotMsg): DemoSnapshotResult {
  if (terminalSnapshotPayloadBytes(snapshot) <= MAX_TERMINAL_SNAPSHOT_BYTES) return { ok: true, snapshot };
  const lines = snapshot.data.split('\r\n');
  const trim = (first: number): TerminalSnapshotMsg => ({
    ...snapshot, data: lines.slice(first).join('\r\n'), truncated: true,
  });
  let low = 1;
  let high = Math.max(0, lines.length - snapshot.rows);
  if (high === 0 || terminalSnapshotPayloadBytes(trim(high)) > MAX_TERMINAL_SNAPSHOT_BYTES) {
    return { ok: false, error: 'The demo terminal screen exceeds the relay-safe 128 KiB snapshot limit. Close it and open a new demo terminal.' };
  }
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (terminalSnapshotPayloadBytes(trim(middle)) <= MAX_TERMINAL_SNAPSHOT_BYTES) high = middle;
    else low = middle + 1;
  }
  return { ok: true, snapshot: trim(low) };
}

/**
 * The demo's in-process transport: both ends of one demo share a bus that delivers messages in
 * publish order. The shared LocalTransport schedules every delivery as its own zero-delay timer,
 * which browsers can reorder (nested timers are clamped); SecureChannel then rightly drops the
 * older message as a replay, and the demo session would lose, say, its channel_up.
 */
export function createDemoBus(schedule: (run: () => void) => void = (run) => setTimeout(run, 0)): () => Transport {
  const subscribers = new Map<string, Set<(envelope: Envelope) => unknown>>();
  const queue: Array<() => void> = [];
  let scheduled = false;
  const drain = (): void => {
    scheduled = false;
    for (const deliver of queue.splice(0)) {
      try {
        deliver();
      } catch {
        // One failing subscriber must not stop delivery to the others.
      }
    }
  };

  return () => {
    const own = new Set<(envelope: Envelope) => unknown>();
    const statusHandlers = new Set<(status: 'connected' | 'disconnected') => void>();
    let connected = false;
    let closed = false;
    return {
      async connect() {
        connected = true;
        for (const handler of [...statusHandlers]) handler('connected');
      },
      async publish(event, envelope) {
        if (closed) throw new Error('The demo has ended.');
        for (const handler of subscribers.get(event) ?? []) {
          if (!own.has(handler)) queue.push(() => void handler(envelope));
        }
        if (!scheduled && queue.length) {
          scheduled = true;
          schedule(drain);
        }
      },
      subscribe(event, handler) {
        const set = subscribers.get(event) ?? new Set();
        subscribers.set(event, set);
        set.add(handler);
        own.add(handler);
        return () => {
          set.delete(handler);
          own.delete(handler);
        };
      },
      onStatus(handler) {
        if (closed) return () => {};
        statusHandlers.add(handler);
        if (connected) queueMicrotask(() => statusHandlers.has(handler) && handler('connected'));
        return () => statusHandlers.delete(handler);
      },
      async close() {
        closed = true;
        connected = false;
        for (const handler of [...statusHandlers]) handler('disconnected');
        statusHandlers.clear();
        for (const set of subscribers.values()) for (const handler of own) set.delete(handler);
        own.clear();
      },
    };
  };
}

export interface DemoStation {
  pairing: StationPairing;
  /** The phone's end of the demo Station channel. */
  link: StationLink;
  stop(): Promise<void>;
}

/**
 * An encrypted, in-process Station with one scripted session and a simulated terminal. It speaks
 * the real Station protocol, so the demo exercises the same phone runtime as a paired laptop.
 * No laptop is involved and no OS shell runs.
 */
export async function startDemoStation(): Promise<DemoStation> {
  const channelId = randomChannelId();
  const keys = await generateKeyPair();
  const demoTransport = createDemoBus();
  const transport = demoTransport();
  const payload = buildPairingPayload({
    channelId, publicKeyB64: keys.publicKeyB64, transport: { kind: 'local' },
  });
  const peer = waitForPeer({
    transport, keyPair: keys, timeoutMs: 10_000, connect: false, channelId,
    pairingGate: createPairingGate({ pairingToken: payload.token, expiresAt: payload.expiresAt }),
  });
  await transport.connect();
  const { link, pairing } = await pairStation(payload, { transport: demoTransport() });
  const { key } = await peer;
  const station = new SecureChannel({
    transport, key, identity: { channelId, senderId: 'demo', senderName: DEMO_LAPTOP_NAME },
  });
  await station.connect();

  const sessionHandlers = new Map<string, Set<(message: EventEnvelope) => void>>();
  let stopSession: (() => void) | null = null;
  const demoSession = {
    sessionId: DEMO_SESSION_ID,
    title: 'Demo session',
    cwd: DEMO_CWD,
    host: 'cli' as const,
    connectedAt: Date.now(),
  };
  const snapshot = () => stationSnapshot({
    stationVersion: import.meta.env.VITE_APP_VERSION ?? 'dev',
    deviceName: DEMO_LAPTOP_NAME,
    status: STATION_STATUS.ONLINE,
    sessions: [demoSession],
    folders: [{ path: DEMO_CWD, name: 'my-project', start: true, files: true, isDefault: true }],
    capabilities: [DEVICE_CAPABILITY.TERMINAL_V1],
  });
  const unsubscribeStation = station.onEvent('station', (value) => {
    const frame = parseStationFrame(value);
    if (!frame) return;
    switch (frame.eventSubtype) {
      case STATION_FRAME.HELLO:
        void station.send(snapshot() as never);
        stopSession ??= runDemoSession({
          send: (message) => station.send(sessionFrame(DEMO_SESSION_ID, message) as never),
          onEvent: (eventType, handler) => {
            const handlers = sessionHandlers.get(eventType) ?? new Set();
            handlers.add(handler);
            sessionHandlers.set(eventType, handlers);
            return () => handlers.delete(handler);
          },
        });
        return;
      case STATION_FRAME.PING:
        void station.send(stationPong(frame.id) as never);
        return;
      case STATION_FRAME.START:
        void station.send(stationLaunch({
          requestId: frame.requestId,
          state: LAUNCH_STATE.FAILED,
          reason: 'demo',
          message: 'The demo laptop can’t start new sessions. Pair your laptop to start Copilot from here.',
        }) as never);
        return;
      case STATION_FRAME.RESUME:
        void station.send(stationLaunch(frame.sessionId === DEMO_SESSION_ID
          ? { requestId: frame.requestId, state: LAUNCH_STATE.CONNECTED, sessionId: DEMO_SESSION_ID }
          : { requestId: frame.requestId, state: LAUNCH_STATE.FAILED, reason: 'demo', message: 'This session is not on the demo laptop.' }) as never);
        return;
      default:
        return;
    }
  });
  const unsubscribeSessions = station.onEvent('session', (value) => {
    const parsed = parseSessionFrame(value);
    if (parsed?.sessionId !== DEMO_SESSION_ID) return;
    for (const handler of [...(sessionHandlers.get(parsed.message.eventType) ?? [])]) handler(parsed.message);
  });
  let state: TerminalStateMsg = {
    requestId: null, terminalId: null, status: 'closed', shell: 'Demo shell (simulated)',
    cwd: 'C:\\Demo', cols: 80, rows: 24, owner: 'phone', nextInputSeq: 1, error: null,
  };
  let seq = 0;
  let screen = '';
  let input = '';
  let attached = false;
  let truncated = false;
  let snapshotError: string | null = null;
  const prepareSnapshot = (): DemoSnapshotResult => {
    if (snapshotError) return { ok: false, error: snapshotError };
    return boundDemoSnapshot({
      terminalId: state.terminalId ?? '', seq, data: screen, cols: state.cols, rows: state.rows, truncated,
    });
  };
  const output = async (data: string): Promise<void> => {
    if (!snapshotError) {
      screen += data;
      if (screen.length > MAX_TERMINAL_SNAPSHOT_BYTES) {
        const result = prepareSnapshot();
        if (result.ok) {
          screen = result.snapshot.data;
          truncated = result.snapshot.truncated;
        } else {
          snapshotError = result.error;
          screen = '';
        }
      }
    }
    seq++;
    if (attached && state.terminalId) await station.send(terminalOutput({ terminalId: state.terminalId, seq, data }));
  };
  const handle = async (request: TerminalRequestMsg): Promise<void> => {
    state = { ...state, requestId: request.requestId, error: null };
    if (request.action === 'open' && state.status === 'closed') {
      state = { ...state, terminalId: crypto.randomUUID(), status: 'open', nextInputSeq: 1, owner: 'phone' };
      screen = '\x1b[36mWeft terminal demo\x1b[0m\r\nSimulated shell - no laptop commands execute.\r\nTry echo hello, pwd, history, stream, laptop, or exit.\r\nPS C:\\Demo> ';
      seq = 0;
      input = '';
      truncated = false;
      snapshotError = null;
    }
    if (request.action === 'open' || request.action === 'attach') attached = true;
    if (request.action === 'detach') attached = false;
    if (request.action === 'claim') state.owner = 'phone';
    if (request.action === 'resize') {
      state.cols = request.cols ?? state.cols;
      state.rows = request.rows ?? state.rows;
    }
    if (request.action === 'close') state.status = 'closed';
    if (request.action === 'input' && state.owner === 'phone' && request.inputSeq === state.nextInputSeq) {
      state.nextInputSeq++;
      for (const character of request.data ?? '') {
        if (character === '\x03') {
          input = '';
          await output('^C\r\nPS C:\\Demo> ');
        } else if (character === '\r') {
          const command = input;
          input = '';
          await output('\r\n');
          if (command === 'exit') state.status = 'closed';
          else if (command === 'laptop') state.owner = 'laptop';
          else if (command === 'pwd') await output('C:\\Demo\r\n');
          else if (command === 'history') await output('Command recall stays in phone memory only.\r\n');
          else if (command === 'stream') {
            for (let i = 1; i <= 80; i++) await output(`Output line ${i}\r\n`);
          } else if (command.startsWith('echo ')) await output(`${command.slice(5)}\r\n`);
          else if (command) await output(`Demo received: ${command}\r\n`);
          if (state.status === 'open') await output('PS C:\\Demo> ');
        } else if (character >= ' ') {
          input += character;
          await output(character);
        }
      }
    }
    if (request.action === 'open' || request.action === 'attach') {
      const result = prepareSnapshot();
      if (!result.ok) {
        await station.send(terminalState({ ...state, status: 'error', error: result.error }));
        return;
      }
      screen = result.snapshot.data;
      truncated = result.snapshot.truncated;
      await station.send(terminalState({ ...state }));
      await station.send(terminalSnapshot(result.snapshot));
    } else {
      await station.send(terminalState({ ...state }));
    }
  };
  let requests = Promise.resolve();
  const unsubscribeControl = station.onEvent(EVENT_TYPE.CONTROL, (message) => {
    if (message.eventSubtype === SUBTYPE.CONTROL.TERMINAL_REQUEST) {
      requests = requests.then(() => handle(message.msg as TerminalRequestMsg));
    }
  });
  return {
    pairing,
    link,
    async stop(): Promise<void> {
      stopSession?.();
      unsubscribeStation();
      unsubscribeSessions();
      unsubscribeControl();
      await requests;
      await station.close();
      await link.close();
    },
  };
}