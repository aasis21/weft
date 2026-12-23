import type { DeviceReachability, DeviceState } from '@/session/model';
import { stationStatusMessage } from '@/session/stationCopy';

export function deviceLabel(device: DeviceState): string {
  return device.name || `Device ${device.channelId.slice(0, 8)}`;
}

export interface LaptopPresence {
  state: DeviceReachability;
  /** Short label for device rows and headers: Online, Reconnecting…, Connecting…, Offline. */
  label: string;
  tone: 'online' | 'offline' | 'loading';
  /** Why the laptop is offline, in plain words. */
  reason?: string;
  /** Station itself reported why it is not online (it outranks the phone's own view). */
  stationReported?: boolean;
}

/**
 * The single source of truth for how a laptop's reachability is shown: the session header, the
 * drawer and device rows, and the bar above the composer all derive from this. The runtime's
 * `reachability` carries the hysteresis (a dropped link reads "Reconnecting…" before "Offline").
 */
export function laptopPresence(device: DeviceState, now: number = Date.now(), sessionConnecting = false): LaptopPresence {
  if (device.connected) return { state: 'online', label: 'Online', tone: 'online' };
  const stationText = stationStatusMessage(device.stationStatus);
  if (stationText) return { state: 'offline', label: 'Offline', tone: 'offline', reason: stationText, stationReported: true };
  const reachability = device.reachability && device.reachability !== 'online'
    ? device.reachability
    : device.connecting || sessionConnecting ? 'connecting' : 'offline';
  if (reachability === 'reconnecting') return { state: 'reconnecting', label: 'Reconnecting…', tone: 'loading' };
  if (reachability === 'connecting') return { state: 'connecting', label: 'Connecting…', tone: 'loading' };
  const seen = formatLastSeen(device.lastSeenAt, now);
  const reason = device.phoneOffline
    ? 'Phone has no internet'
    : seen ? `Laptop not reachable · last seen ${seen}` : 'Laptop not reachable';
  return { state: 'offline', label: 'Offline', tone: 'offline', reason };
}

export function deviceStatus(device: DeviceState): { label: string; tone: 'online' | 'offline' | 'loading' } {
  const { label, tone } = laptopPresence(device);
  return { label, tone };
}

/** The laptop's allowed folders, as a short count for device rows. */
export function folderCountLabel(device: DeviceState): string {
  if (!device.folders) return device.connected || device.connecting ? 'Loading folders…' : 'Folders appear when online';
  const count = device.folders.length;
  return count > 0 ? `${count} folder${count === 1 ? '' : 's'}` : 'No folders allowed yet';
}

export function formatLastSeen(ts?: number, now: number = Date.now()): string | null {
  if (!ts) return null;
  const diffMs = now - ts;
  if (diffMs < 45_000) return 'just now';
  const minutes = Math.round(diffMs / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

/** Devices sorted online-first, then default, then most-recently-seen — used by both the
 *  single-device StartSessionScreen picker and the full DevicesScreen list. */
export function sortDevices(devices: DeviceState[]): DeviceState[] {
  return [...devices].sort(
    (a, b) =>
      Number(b.connected) - Number(a.connected) ||
      Number(b.isDefault) - Number(a.isDefault) ||
      (b.lastSeenAt ?? b.savedAt) - (a.lastSeenAt ?? a.savedAt),
  );
}
