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

/**
 * What this computer has for a private https address: one that only the person's own
 * devices can open, at home or away, and that a phone can install Iris from.
 */
export type PrivateAddress =
  /** The provider's app is not on this computer. */
  | { state: 'missing' }
  | { state: 'signedOut' }
  /** The account does not hand out https addresses yet. */
  | { state: 'notPermitted' }
  /** One click sets it up. */
  | { state: 'available' }
  | { state: 'ready'; address: string }
  /** Only an administrator of the computer may set it up; `command` is what they run, once. */
  | { state: 'needsAdmin'; command: string }
  /** The provider answered in a way Iris does not understand; `detail` is shown as it is. */
  | { state: 'unreadable'; detail: string };

export interface WebAccessInfo {
  /** The saved choice. */
  enabled: boolean;
  /** The saved port. */
  port: number;
  /** Whether Iris starts, hidden in the tray, when the person signs in to the computer. */
  startAtLogin: boolean;
  status: WebAccessStatus;
  /** The best address another device can open right now; the pairing code leads here. */
  address: string | null;
  /** This computer's address on its own network: while on, on one, and answering there. */
  homeAddress: string | null;
  /**
   * Iris answers only through a private address, not on the home network. Stays so while
   * that address cannot be found, until the person gives it up or it is clearly gone.
   */
  privateOnly: boolean;
  /** What the last look found; null before the first look and while off. */
  privateAddress: PrivateAddress | null;
  /** Who provides private addresses, for labels. */
  provider: string;
  /** Where https addresses are turned on for the person's account with the provider. */
  providerSettingsUrl: string;
  /** The written guide to getting a private address. */
  guideUrl: string;
  pairing: WebAccessPairing | null;
  devices: PairedDevice[];
  /** Something to tell the person about the change just made, although it worked. */
  notice?: string | null;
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

/** Start Iris, hidden in the tray, when the person signs in to this computer, or stop. */
export function setStartAtLogin(enabled: boolean): Promise<WebAccessInfo> {
  return invokeCommand<WebAccessInfo>('web_access_set_start_at_login', { enabled });
}

/** Ask the provider for a private https address for the running server. */
export function setUpPrivateAddress(): Promise<WebAccessInfo> {
  return invokeCommand<WebAccessInfo>('web_access_set_up_private_address');
}

/**
 * Do without the private address: take it away when there is one, and answer on the home
 * network again. Nothing else the provider shares is touched.
 */
export function removePrivateAddress(): Promise<WebAccessInfo> {
  return invokeCommand<WebAccessInfo>('web_access_remove_private_address');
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
          ? `${moved}Paired devices can open Iris while this computer is on and you are signed in to it. Closing this window keeps Iris running: open or quit it from the Iris icon in the tray.`
          : info.privateOnly
            ? `${moved}Iris answers only through your private address, and could not find that address just now. See “How will you connect?” below.`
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
            : 'Iris can be used only in this window. Turn this on to use it from your phone or tablet too.',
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
