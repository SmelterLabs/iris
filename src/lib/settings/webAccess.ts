/**
 * Web and mobile access: the desktop app serving its own interface to a browser.
 *
 * The two commands exist in the desktop app only. The browser client has no route to them,
 * so a browser can neither read nor change this setting.
 */
import { invokeCommand } from '../transport';

/**
 * The one flag that keeps the "Web and mobile access" section out of Settings. The server
 * has no sign-in yet, so the section is for development only: start the app with
 * `VITE_IRIS_WEB_ACCESS_SETTINGS=1` to see it.
 */
export const WEB_ACCESS_SETTINGS_SHOWN: boolean =
  import.meta.env.VITE_IRIS_WEB_ACCESS_SETTINGS === '1';

export type WebAccessStatus =
  | { state: 'off' }
  | { state: 'starting' }
  /** `port` is a later one than the chosen port when that one was taken. */
  | { state: 'on'; port: number }
  /** `reason` is written for the person and shown as it is. */
  | { state: 'failed'; reason: string };

export interface WebAccessInfo {
  /** The saved choice. */
  enabled: boolean;
  /** The saved port. */
  port: number;
  status: WebAccessStatus;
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

/** The port a person typed, or `null` when it is not a whole number a person may choose. */
export function parsePort(text: string): number | null {
  const port = /^\d{1,5}$/.test(text.trim()) ? Number(text.trim()) : NaN;
  return port >= MIN_PORT && port <= MAX_PORT ? port : null;
}

export interface WebAccessSummary {
  tone: 'off' | 'busy' | 'on' | 'error';
  headline: string;
  detail: string;
  /** The address to open, while there is one. */
  address: string | null;
}

/** What the status card says, in plain words, for every state the server can be in. */
export function describeWebAccess(info: WebAccessInfo): WebAccessSummary {
  const { status } = info;
  switch (status.state) {
    case 'on':
      return {
        tone: 'on',
        headline: 'On',
        detail:
          status.port === info.port
            ? 'Open this address in a web browser on this computer.'
            : `Port ${info.port} is in use by another app, so Iris is using ${status.port}. Open this address in a web browser on this computer.`,
        address: `http://127.0.0.1:${status.port}`,
      };
    case 'starting':
      return { tone: 'busy', headline: 'Turning on…', detail: '', address: null };
    case 'failed':
      return { tone: 'error', headline: 'Could not turn on', detail: status.reason, address: null };
    case 'off':
      return {
        tone: 'off',
        headline: 'Off',
        detail: 'Iris can be used only in this window.',
        address: null,
      };
  }
}
