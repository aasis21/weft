import type { DeviceSnapshotMsg, StationStatus } from '@aasis21/weft-shared';
import { preferencesStorage } from '@/services/persistence/preferencesStorage';
import type { StationPairingMaterial } from './weftClient';

const DEVICES_KEY = 'weft.devices.v1';
let mutationQueue: Promise<void> = Promise.resolve();

export interface DeviceHealthCache {
  capturedAt: number;
  effectiveIntervalMs: number;
  system: DeviceSnapshotMsg['system'];
  issues: DeviceSnapshotMsg['issues'];
}

/** A paired laptop: its Station pairing material plus what the phone remembers about it. */
export interface RegisteredDevice extends StationPairingMaterial {
  name?: string;
  savedAt: number;
  isDefault?: boolean;
  /** The folder the last session was started in, preselected next time. */
  lastFolderPath?: string;
  /** Last time anything arrived from this laptop, epoch ms. */
  lastSeenAt?: number;
  /** The laptop's Weft version, from the QR and then from every snapshot. */
  appVersion?: string;
  /** Station's last reported reachability, so a cold start can still name the problem. */
  stationStatus?: StationStatus;
  /** Last successful system-health sample. Application usage stays runtime-only. */
  cachedHealth?: DeviceHealthCache;
}

function normalizeCachedHealth(value: unknown): DeviceHealthCache | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const health = value as Partial<DeviceHealthCache>;
  if (
    typeof health.capturedAt !== 'number' ||
    typeof health.effectiveIntervalMs !== 'number' ||
    !health.system ||
    typeof health.system !== 'object' ||
    !Array.isArray(health.issues)
  ) {
    return undefined;
  }
  return health as DeviceHealthCache;
}

function isRegisteredDevice(value: unknown): value is RegisteredDevice {
  if (!value || typeof value !== 'object') return false;
  const device = value as Partial<RegisteredDevice>;
  return (
    typeof device.channelId === 'string' &&
    typeof device.pub === 'string' &&
    !!device.transport?.kind &&
    typeof device.publicKeyB64 === 'string' &&
    !!device.privateKeyJwk
  );
}

function normalize(parsed: unknown): RegisteredDevice[] {
  const raw = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { devices?: unknown }).devices)
      ? (parsed as { devices: unknown[] }).devices
      : [];
  const byChannel = new Map<string, RegisteredDevice>();
  for (const item of raw) {
    if (!isRegisteredDevice(item)) continue;
    const cachedHealth = normalizeCachedHealth(item.cachedHealth);
    const { cachedHealth: _dropped, ...rest } = item;
    byChannel.set(item.channelId, {
      ...rest,
      ...(cachedHealth ? { cachedHealth } : {}),
      savedAt: item.savedAt || Date.now(),
    });
  }
  const list = [...byChannel.values()];
  if (list.length > 0 && !list.some((d) => d.isDefault)) list[0] = { ...list[0]!, isDefault: true };
  return list;
}

async function read(): Promise<RegisteredDevice[]> {
  try {
    const raw = await preferencesStorage.getItem(DEVICES_KEY);
    if (!raw) return [];
    return normalize(JSON.parse(raw));
  } catch {
    return [];
  }
}

async function write(list: RegisteredDevice[]): Promise<void> {
  await preferencesStorage.setItem(DEVICES_KEY, JSON.stringify({ devices: normalize(list) }));
}

export async function loadDevices(): Promise<RegisteredDevice[]> {
  await mutationQueue;
  return read();
}

function mutateDevices(mutation: (list: RegisteredDevice[]) => RegisteredDevice[]): Promise<void> {
  const operation = mutationQueue.then(async () => {
    await write(mutation(await read()));
  });
  mutationQueue = operation.then(() => undefined, () => undefined);
  return operation;
}

export async function upsertDevice(device: RegisteredDevice): Promise<void> {
  await mutateDevices((list) => {
    const prior = list.find((d) => d.channelId === device.channelId);
    return [
      ...list.filter((d) => d.channelId !== device.channelId),
      { ...prior, ...device, isDefault: device.isDefault ?? prior?.isDefault ?? list.length === 0 },
    ];
  });
}

export async function removeDevice(channelId: string): Promise<void> {
  await mutateDevices((list) => {
    const next = list.filter((d) => d.channelId !== channelId);
    if (next.length > 0 && !next.some((d) => d.isDefault)) next[0] = { ...next[0]!, isDefault: true };
    return next;
  });
}

export async function setDefaultDevice(channelId: string): Promise<void> {
  await mutateDevices((list) => list.map((d) => ({ ...d, isDefault: d.channelId === channelId })));
}

export async function patchDevice(
  channelId: string,
  patch: Partial<Omit<RegisteredDevice, 'channelId'>>,
): Promise<void> {
  await mutateDevices((list) => list.map((d) => (d.channelId === channelId ? { ...d, ...patch } : d)));
}
