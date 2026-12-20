import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@capacitor/app', () => ({
  App: { addListener: vi.fn().mockResolvedValue({ remove: vi.fn() }) },
}));
import { App } from '@capacitor/app';
import { stations } from '@/test/helpers/fakeStation';
import { makeRuntime, type RuntimeHarness, offerCapabilities } from '@/test/helpers/runtimeHarness';
import { loadDevices } from '@/lib/devices';
import * as B from '@/test/helpers/builders';

function listenerQr(channelId: string): string {
  return JSON.stringify({
    v: 1,
    channelId,
    pub: `listener-pub-${channelId}`,
    kind: 'listener',
    transport: { kind: 'devtunnel', url: 'wss://relay.example.ms' },
  });
}

function snapshot(monitorId: string, sequence: number, capturedAt = Date.now()) {
  return B.deviceSnapshot({
    monitorId,
    sequence,
    capturedAt,
    effectiveIntervalMs: 10_000,
    leaseExpiresAt: capturedAt + 45_000,
    system: {
      cpuPercent: 25,
      memoryUsedBytes: 4,
      memoryTotalBytes: 8,
      uptimeSeconds: 60,
      diskUsedBytes: 5,
      diskTotalBytes: 10,
      batteryPercent: null,
      batteryCharging: null,
    },
    apps: [],
    observedAt: { system: capturedAt, disk: capturedAt, battery: null, apps: capturedAt },
    issues: [],
  });
}

describe('device telemetry', () => {
  let h: RuntimeHarness | undefined;

  beforeEach(() => {
    vi.mocked(App.addListener).mockResolvedValue({ remove: vi.fn() });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    h = makeRuntime();
  });

  afterEach(() => {
    h?.dispose();
    vi.useRealTimers();
  });

  it('stops telemetry on hide and does not renew it in the background', async () => {
    await h!.init();
    await h!.manager.pairLaptop(listenerQr('listener-hide'));
    const client = stations.get('listener-hide')!;
    client.emitStation(offerCapabilities(['device-monitor-v1']));
    h!.manager.startDeviceMonitoring('listener-hide');
    await h!.flush();
    expect(client.sentOfKind('control.device_monitor_start')).toHaveLength(1);
    window.dispatchEvent(new Event('pagehide'));
    expect(client.sentOfKind('control.device_monitor_stop')).toHaveLength(1);
    client.clearSent();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(client.sentOfKind('control.device_monitor_start')).toHaveLength(0);
    expect(h!.snapshot().devices[0]?.connected).toBe(true);
  });
  it('removes a native foreground listener even when its registration settles after disposal', async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    let register!: (handle: { remove: typeof remove }) => void;
    vi.mocked(App.addListener).mockImplementationOnce(() => new Promise((resolve) => { register = resolve; }));
    await h!.init();
    h!.dispose();
    register({ remove });
    await h!.flush();
    expect(remove).toHaveBeenCalledOnce();
  });

  it('gates by capability, renews one lease, stops it, and accepts only ordered matching snapshots', async () => {
    await h!.init();
    await h!.manager.pairLaptop(listenerQr('listener-1'));
    await h!.flush();
    const client = stations.get('listener-1')!;

    h!.manager.startDeviceMonitoring('listener-1');
    expect(client.sentOfKind('control.device_monitor_start')).toHaveLength(0);

    client.emitStation(offerCapabilities(['device-monitor-v1']));
    await h!.flush();

    h!.manager.startDeviceMonitoring('listener-1');
    await h!.flush();
    const starts = client.sentOfKind('control.device_monitor_start');
    expect(starts).toHaveLength(1);
    const monitorId = starts[0]!.monitorId as string;

    h!.manager.startDeviceMonitoring('listener-1');
    await h!.flush();
    expect(client.sentOfKind('control.device_monitor_start')).toHaveLength(2);
    expect(client.sentOfKind('control.device_monitor_start')[1]!.monitorId).toBe(monitorId);
    expect(client.sentOfKind('control.device_monitor_stop')).toHaveLength(0);

    client.emit(snapshot('old-monitor', 100));
    client.emit(snapshot(monitorId, 2));
    client.emit(snapshot(monitorId, 1));
    await h!.flush();
    expect(h!.snapshot().devices[0]!.monitoring?.snapshot?.sequence).toBe(2);
    expect(h!.snapshot().devices[0]!.cachedHealth).toMatchObject({
      capturedAt: expect.any(Number),
      system: { cpuPercent: 25 },
    });
    expect((await loadDevices())[0]!.cachedHealth).toMatchObject({
      capturedAt: expect.any(Number),
      effectiveIntervalMs: 10_000,
      system: { cpuPercent: 25 },
      issues: [],
    });
    expect((await loadDevices())[0]!.cachedHealth).not.toHaveProperty('apps');
    const snapshotEvents = h!.snapshot().devices[0]!.events.filter(
      (event) => event.eventSubtype === 'device_snapshot',
    );
    expect(snapshotEvents).toHaveLength(1);
    expect(snapshotEvents[0]!.msg).toMatchObject({ monitorId, sequence: 1 });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.sentOfKind('control.device_monitor_start')).toHaveLength(3);
    expect(client.sentOfKind('control.device_monitor_start')[2]!.monitorId).toBe(monitorId);

    vi.setSystemTime(new Date('2026-01-01T00:01:20Z'));
    h!.manager.startDeviceMonitoring('listener-1');
    await h!.flush();
    const restarted = client.sentOfKind('control.device_monitor_start').at(-1)!.monitorId as string;
    expect(restarted).not.toBe(monitorId);

    h!.manager.stopDeviceMonitoring('listener-1');
    await h!.flush();
    expect(client.sentOfKind('control.device_monitor_stop')).toEqual([{ monitorId: restarted }]);
    expect(h!.snapshot().devices[0]!.monitoring).toBeUndefined();
    expect(h!.snapshot().devices[0]!.cachedHealth?.system.cpuPercent).toBe(25);
  });
});
