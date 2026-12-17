/**
 * Web and mobile access: the desktop app serving its own interface to paired devices.
 *
 * These commands exist in the desktop app only. The browser client has no route to them, so
 * a browser, paired or not, can neither switch access nor pair or remove a device.
 */
import { invokeCommand } from '../transport';

/** Sent to the desktop window when a device pairs or a pairing code is used up. */
export const WEB_ACCESS_CHANGED_EVENT = 'iris://web-access-changed';

export type WebAccessStatus =
  | { state: 'off' }
  | { state: 'starting' }
  /** `port` is a later one than the chosen port when that one was taken. */
  | { state: 'on'; port: number }
  /** `reason` is written for the person and shown as it is. */
  | { state: 'failed'; reason: string };

/** The code a browser can pair with right now. */
export interface WebAccessPairing {
  /** Six digits. */
  code: string;
  expiresAtSecs: number;
  /** The QR code of the pairing address, one string of `1` (dark) and `0` per row. */
  qr: string[] | null;
}

export interface PairedDevice {
  id: string;
  name: string;
  pairedAtSecs: number;
  /** Written about once an hour while the device is in use. */
  lastSeenSecs: number;
}

export interface WebAccessInfo {
  /** The saved choice. */
  enabled: boolean;
  /** The saved port. */
  port: number;
  status: WebAccessStatus;
  /** Where another device opens Iris: while on, and while this computer is on a network. */
  address: string | null;
  pairing: WebAccessPairing | null;
  devices: PairedDevice[];
}

export const MIN_PORT = 1024;
export const MAX_PORT = 65535;

export function getWebAccess(): Promise<WebAccessInfo> {
  return invokeCommand<WebAccessInfo>('get_web_access');
}

/** Save the choice and start or stop the server at once. `port` is left as it is when omitted. */
export function setWebAccess(enabled: boolean, port?: number): Promise<WebAccessInfo> {
  return invokeCommand<WebAccessInfo>('set_web_access', { enabled, port: port ?? null });
}

/** Show a new pairing code; the one shown before stops working. */
export function newPairingCode(): Promise<WebAccessInfo> {
  return invokeCommand<WebAccessInfo>('web_access_new_code');
}

export function renameDevice(deviceId: string, name: string): Promise<WebAccessInfo> {
  return invokeCommand<WebAccessInfo>('web_access_rename_device', { deviceId, name });
}

/** Remove one device, or every device when none is named. Its access ends at once. */
export function removeDevices(deviceId: string | null): Promise<WebAccessInfo> {
  return invokeCommand<WebAccessInfo>('web_access_remove_devices', { deviceId });
}

/** The port a person typed, or `null` when it is not a whole number a person may choose. */
export function parsePort(text: string): number | null {
  const port = /^\d{1,5}$/.test(text.trim()) ? Number(text.trim()) : NaN;
  return port >= MIN_PORT && port <= MAX_PORT ? port : null;
}

export interface WebAccessSummary {
  tone: 'off' | 'busy' | 'on' | 'error';
  headline: string;
  detail: string;
}

/** What the status card says, in plain words, for every state the server can be in. */
export function describeWebAccess(info: WebAccessInfo): WebAccessSummary {
  const { status } = info;
  switch (status.state) {
    case 'on': {
      const moved =
        status.port === info.port
          ? ''
          : `Port ${info.port} is in use by another app, so Iris is using ${status.port}. `;
      return {
        tone: 'on',
        headline: 'On',
        detail: info.address
          ? `${moved}A paired device on the same Wi-Fi or network as this computer opens Iris at this address.`
          : `${moved}This computer is not connected to a network right now, so no other device can reach it.`,
      };
    }
    case 'starting':
      return { tone: 'busy', headline: 'Turning on…', detail: '' };
    case 'failed':
      return { tone: 'error', headline: 'Could not turn on', detail: status.reason };
    case 'off':
      return {
        tone: 'off',
        headline: 'Off',
        detail:
          info.devices.length > 0
            ? 'No device can open Iris. Your paired devices are kept for when you turn this on again.'
            : 'Iris can be used only in this window.',
      };
  }
}

/** The six digits as people read them out: `123 456`. */
export function spellCode(code: string): string {
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

/** Time left on a pairing code, as `4:05`. */
export function formatCountdown(secondsLeft: number): string {
  const left = Math.max(0, Math.ceil(secondsLeft));
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
}

/** The dark cells of a QR code as one SVG path, inside a quiet margin of `margin` cells. */
export function qrPath(rows: string[], margin: number): string {
  let path = '';
  rows.forEach((row, y) => {
    for (const run of row.matchAll(/1+/g)) {
      path += `M${run.index + margin} ${y + margin}h${run[0].length}v1h-${run[0].length}z`;
    }
  });
  return path;
}

const DAY_SECS = 86_400;

function formatDay(secs: number): string {
  return new Date(secs * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/** "Paired 17 Dec 2026 · Last used 3 days ago". Last use is known to the hour at best. */
export function describeDevice(device: PairedDevice, nowSecs: number): string {
  const ago = Math.max(0, nowSecs - device.lastSeenSecs);
  const lastUsed =
    ago < 2 * 3600
      ? 'in the last hour'
      : ago < DAY_SECS
        ? `${Math.floor(ago / 3600)} hours ago`
        : ago < 2 * DAY_SECS
          ? 'yesterday'
          : ago < 60 * DAY_SECS
            ? `${Math.floor(ago / DAY_SECS)} days ago`
            : `on ${formatDay(device.lastSeenSecs)}`;
  return `Paired ${formatDay(device.pairedAtSecs)} · Last used ${lastUsed}`;
}
