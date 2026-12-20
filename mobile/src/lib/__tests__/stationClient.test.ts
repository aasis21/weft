import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  STATION_FRAME,
  STATION_TIMING,
  sessionFrame,
  stationSnapshot,
} from '@aasis21/weft-shared';
import { StationClient, RECONNECT_MAX_BACKGROUND_MS, SNAPSHOT_TIMEOUT_MS } from '@/lib/stationClient';
import { FakeStationLink } from '@/test/helpers/fakeStation';
import * as B from '@/test/helpers/builders';

function setup(opts: { failures?: number; foreground?: boolean } = {}) {
  const links: FakeStationLink[] = [];
  let failures = opts.failures ?? 0;
  const connect = vi.fn(async () => {
    if (failures > 0) {
      failures -= 1;
      throw new Error('unreachable');
    }
    const link = new FakeStationLink('laptop');
    links.push(link);
    return link;
  });
  const events = {
    connection: vi.fn(),
    stationFrame: vi.fn(),
    control: vi.fn(),
    unroutedSession: vi.fn(),
  };
  const client = new StationClient({
    connect,
    appVersion: '0.3.0',
    watch: { activeSessionId: 's1', foreground: opts.foreground ?? true },
    random: () => 0.5,
  }, events);
  return { client, connect, events, links, link: () => links[links.length - 1]! };
}

const snapshot = () => stationSnapshot({ stationVersion: '0.3.0', deviceName: 'Laptop', status: 'online' });

/** Fake timers run a zero-delay timer set during a tick 1 ms later. */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(1);
}

describe('StationClient', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('says hello first and counts as connected only once the snapshot arrives', async () => {
    const { client, events, link } = setup();
    const status = vi.fn();
    client.session('s1').onStatus(status);
    client.start();
    await settle();

    expect(link().sent[0]).toMatchObject({
      eventType: 'station', eventSubtype: STATION_FRAME.HELLO, appVersion: '0.3.0', activeSessionId: 's1', foreground: true,
    });
    expect(client.connection).toBe('connecting');
    // Station denies session frames until its snapshot is out (it may hold it during a restart).
    await expect(client.session('s1').send(B.prompt('too early'))).rejects.toThrow(/still connecting/);
    expect(link().session('s1').sent).toHaveLength(0);

    link().emitStation(snapshot());
    expect(events.connection).toHaveBeenLastCalledWith('connected', undefined);
    expect(status).toHaveBeenCalledWith('connected');
    await client.session('s1').send(B.prompt('now'));
    expect(link().session('s1').sent).toHaveLength(1);
  });

  it('routes station frames, device control messages and each session stream separately', async () => {
    const { client, events, link } = setup();
    client.start();
    await settle();
    const s1 = vi.fn();
    const s2 = vi.fn();
    client.session('s1').subscribe(s1);
    client.session('s2').subscribe(s2);

    const snapshot = stationSnapshot({ stationVersion: '0.3.0', deviceName: 'Laptop', status: 'online' });
    link().emitStation(snapshot);
    link().emit(B.deviceHeartbeat());
    link().emitTopic('session', sessionFrame('s1', B.assistantMessage('for s1', 'm1')));
    link().emitTopic('session', sessionFrame('s3', B.assistantMessage('for nobody', 'm3')));
    link().emitTopic('session', { eventType: 'session', routeSessionId: 's2', message: { eventType: 'stream' } });

    expect(events.stationFrame).toHaveBeenCalledWith(expect.objectContaining({ eventSubtype: STATION_FRAME.SNAPSHOT }));
    expect(events.control).toHaveBeenCalledWith(expect.objectContaining({ eventSubtype: 'device_heartbeat' }));
    expect(s1).toHaveBeenCalledTimes(1);
    expect(s1.mock.calls[0]![0]).toMatchObject({ eventSubtype: 'assistant_message', msg: { content: 'for s1' } });
    expect(s2).not.toHaveBeenCalled();
    expect(events.unroutedSession).toHaveBeenCalledWith('s3', expect.objectContaining({ eventSubtype: 'assistant_message' }));
  });

  it('wraps a session send in a session frame and mirrors the channel state on every stream', async () => {
    const { client, link } = setup();
    const status = vi.fn();
    client.session('s1').onStatus(status);
    client.start();
    await settle();
    link().emitStation(snapshot());

    await client.session('s1').send(B.prompt('hello'));
    expect(link().session('s1').sentOfKind('prompt.prompt')).toEqual([expect.objectContaining({ text: 'hello' })]);
    expect(link().session('s2').sent).toHaveLength(0);

    link().drop();
    expect(status.mock.calls.map(([s]) => s)).toEqual(['connected', 'disconnected']);
    await expect(client.session('s1').send(B.prompt('offline'))).rejects.toThrow(/offline/);
  });

  it('pings on the foreground cadence and reconnects when a pong does not arrive in time', async () => {
    const { client, connect, events, link } = setup();
    client.start();
    await settle();
    const first = link();
    first.emitStation(snapshot());

    await vi.advanceTimersByTimeAsync(STATION_TIMING.PING_FOREGROUND_MS);
    expect(first.stationFrames(STATION_FRAME.PING)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(STATION_TIMING.PING_FOREGROUND_MS);
    expect(first.stationFrames(STATION_FRAME.PING)).toHaveLength(2);

    first.autoPong = false;
    await vi.advanceTimersByTimeAsync(STATION_TIMING.PING_FOREGROUND_MS + STATION_TIMING.PONG_TIMEOUT_MS);

    expect(first.closed).toBe(true);
    expect(events.connection).toHaveBeenCalledWith('offline', 'The laptop stopped answering.');
    await settle();
    expect(connect).toHaveBeenCalledTimes(2);
    link().emitStation(snapshot());
    expect(client.connected).toBe(true);
  });

  it('slows the heartbeat in the background, tells Station, and renews the watch only in the foreground', async () => {
    const { client, link } = setup();
    client.start();
    await settle();
    link().emitStation(snapshot());

    await vi.advanceTimersByTimeAsync(STATION_TIMING.WATCH_RENEW_MS);
    expect(link().stationFrames(STATION_FRAME.WATCH)).toHaveLength(1);

    client.setWatch({ activeSessionId: 's1', foreground: false });
    expect(link().stationFrames(STATION_FRAME.WATCH).at(-1)).toMatchObject({ activeSessionId: 's1', foreground: false });
    const pings = link().stationFrames(STATION_FRAME.PING).length;
    const watches = link().stationFrames(STATION_FRAME.WATCH).length;

    await vi.advanceTimersByTimeAsync(STATION_TIMING.PING_BACKGROUND_MS - 1_000);
    expect(link().stationFrames(STATION_FRAME.PING)).toHaveLength(pings);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(link().stationFrames(STATION_FRAME.PING)).toHaveLength(pings + 1);
    expect(link().stationFrames(STATION_FRAME.WATCH)).toHaveLength(watches);

    client.setWatch({ activeSessionId: 's2', foreground: true });
    expect(link().stationFrames(STATION_FRAME.WATCH).at(-1)).toMatchObject({ activeSessionId: 's2', foreground: true });
    client.setWatch({ activeSessionId: 's2', foreground: true });
    expect(link().stationFrames(STATION_FRAME.WATCH)).toHaveLength(watches + 1);
  });

  it('redials when the hello cannot be sent', async () => {
    const { client, connect, events, links } = setup();
    const failing = new FakeStationLink('laptop');
    failing.send = () => Promise.reject(new Error('relay refused'));
    connect.mockResolvedValueOnce(failing);
    client.start();
    await settle();

    expect(failing.closed).toBe(true);
    expect(events.connection).toHaveBeenCalledWith('offline', 'Could not greet the laptop.');
    await vi.advanceTimersByTimeAsync(client.retryDelay(1));
    expect(connect).toHaveBeenCalledTimes(2);
    expect(links.at(-1)!.stationFrames(STATION_FRAME.HELLO)).toHaveLength(1);
  });

  it('redials a link that never answers hello with a snapshot, but keeps one that does', async () => {
    const { client, connect, events, link } = setup();
    client.start();
    await settle();
    const silent = link();

    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS - 10);
    expect(silent.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(10);
    expect(silent.closed).toBe(true);
    expect(events.connection).toHaveBeenCalledWith('offline', 'The laptop did not answer.');

    await vi.advanceTimersByTimeAsync(client.retryDelay(1));
    expect(connect).toHaveBeenCalledTimes(2);
    link().emitStation(snapshot());
    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS * 2);
    expect(link().closed).toBe(false);
    expect(client.connected).toBe(true);
  });

  it('backs off failed dials up to the foreground cap and dials at once when woken', async () => {
    const { client, connect } = setup({ failures: 100 });
    client.start();
    await settle();
    expect(connect).toHaveBeenCalledTimes(1);

    expect(client.retryDelay(1)).toBe(1_000);
    expect(client.retryDelay(3)).toBe(4_000);
    expect(client.retryDelay(20)).toBe(STATION_TIMING.RECONNECT_MAX_FOREGROUND_MS);
    client.setWatch({ activeSessionId: null, foreground: false });
    expect(client.retryDelay(20)).toBe(RECONNECT_MAX_BACKGROUND_MS);
    client.setWatch({ activeSessionId: null, foreground: true });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(connect).toHaveBeenCalledTimes(2);

    client.wake();
    await settle();
    expect(connect).toHaveBeenCalledTimes(3);
  });

  it('reconnects right away when a working link closes, and stops for good on stop()', async () => {
    const { client, connect, link } = setup();
    client.start();
    await settle();
    link().emitStation(snapshot());

    link().drop();
    await settle();
    expect(connect).toHaveBeenCalledTimes(2);
    link().emitStation(snapshot());
    expect(client.connected).toBe(true);

    await client.stop();
    expect(link().closed).toBe(true);
    link().drop();
    client.wake();
    await vi.advanceTimersByTimeAsync(STATION_TIMING.RECONNECT_MAX_FOREGROUND_MS);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('checks a live link with an immediate ping when woken', async () => {
    const { client, link } = setup();
    client.start();
    await settle();

    client.wake();
    expect(link().stationFrames(STATION_FRAME.PING)).toHaveLength(1);
  });
});
