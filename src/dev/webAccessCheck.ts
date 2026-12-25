/**
 * Entry of the Web and mobile access check (`/dev-checks/web-access.html` under
 * `pnpm run dev`). Not imported by the app, so it is not part of the production bundle.
 *
 * It mounts the real Settings section over an invented backend, so every state of "How
 * will you connect?" can be looked at without the private-address tool being installed,
 * signed out or misbehaving on the computer at hand:
 *
 *   ?connect=missing | available | ready | signedOut | notPermitted | unreadable | refused
 *
 * `refused` starts as `available` and answers "Set up private address" with a refusal.
 * `&off=1` starts with the switch off, `&code=1` with a pairing code on screen and
 * `&devices=1` with two paired devices. `&closed=1` starts as an Iris that had a private
 * address before, so the home network stays closed. The buttons work against the invented
 * state.
 */
import { mount } from 'svelte';
import '../app.css';
import type { PrivateAddress, WebAccessInfo } from '../lib/settings/webAccess';
import WebAccessCheck from './WebAccessCheck.svelte';

const query = new URLSearchParams(window.location.search);
const scenario = query.get('connect') ?? 'missing';
const HOME = 'http://192.0.2.20:8760';
const PRIVATE = 'https://my-computer.example-net.ts.net';
const now = () => Math.floor(Date.now() / 1000);

const STATES: Record<string, PrivateAddress> = {
  missing: { state: 'missing' },
  available: { state: 'available' },
  refused: { state: 'available' },
  ready: { state: 'ready', address: PRIVATE },
  signedOut: { state: 'signedOut' },
  notPermitted: { state: 'notPermitted' },
  unreadable: { state: 'unreadable', detail: 'flag provided but not defined: -json' },
};

let enabled = !query.has('off');
let startAtLogin = false;
let privateAddress: PrivateAddress = STATES[scenario] ?? STATES.missing;
let privateOnly = privateAddress.state === 'ready' || query.has('closed');
let code: { code: string; expiresAtSecs: number } | null = query.has('code')
  ? { code: '042917', expiresAtSecs: now() + 290 }
  : null;
let devices = query.has('devices')
  ? [
      { id: 'device-1', name: 'Android phone', pairedAtSecs: now() - 5 * 86_400, lastSeenSecs: now() - 1800 },
      { id: 'device-2', name: 'iPad', pairedAtSecs: now() - 40 * 86_400, lastSeenSecs: now() - 3 * 86_400 },
    ]
  : [];

/** Cells that look like a code to scan. A sample for layout only: it does not decode. */
const sampleQr = Array.from({ length: 29 }, (_, y) =>
  Array.from({ length: 29 }, (_, x) => {
    const corner = (cx: number, cy: number) => {
      const dx = Math.abs(x - cx);
      const dy = Math.abs(y - cy);
      return Math.max(dx, dy) <= 3 ? (Math.max(dx, dy) === 2 ? '0' : '1') : null;
    };
    return corner(3, 3) ?? corner(25, 3) ?? corner(3, 25) ?? ((x * 7 + y * 13 + ((x * y) % 5)) % 3 === 0 ? '1' : '0');
  }).join(''),
);

function info(): WebAccessInfo {
  const ready = enabled && privateAddress.state === 'ready' ? privateAddress.address : null;
  const home = enabled && !privateOnly ? HOME : null;
  return {
    enabled,
    port: 8760,
    startAtLogin: enabled && startAtLogin,
    status: enabled ? { state: 'on', port: 8760 } : { state: 'off' },
    address: ready ?? home,
    homeAddress: home,
    privateOnly,
    privateAddress: enabled ? privateAddress : null,
    provider: 'Tailscale',
    providerSettingsUrl: 'https://provider.example/settings',
    guideUrl: 'https://docs.example/USER-GUIDE.md#set-up-a-private-address',
    pairing: enabled && code ? { ...code, qr: (ready ?? home) ? sampleQr : null } : null,
    devices,
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const fakeBackend = {
  transformCallback: () => 0,
  invoke: async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (command === 'plugin:event|listen') return 0;
    if (command === 'set_web_access') enabled = Boolean(args?.enabled);
    if (command === 'web_access_set_start_at_login') startAtLogin = Boolean(args?.enabled);
    if (command === 'web_access_new_code') code = { code: '586103', expiresAtSecs: now() + 300 };
    if (command === 'web_access_rename_device') {
      devices = devices.map((d) => (d.id === args?.deviceId ? { ...d, name: String(args?.name) } : d));
    }
    if (command === 'web_access_remove_devices') {
      devices = devices.filter((d) => args?.deviceId != null && d.id !== args.deviceId);
    }
    if (command === 'web_access_set_up_private_address') {
      await wait(900);
      if (scenario === 'refused') {
        throw 'Tailscale did not set up the address. It answered: “sending serve config: 401 Unauthorized: must be a Windows local admin to serve a path or Unix socket”. Tailscale needs administrator rights to change what it shares on this computer. You can set it up yourself with the guide.';
      }
      privateAddress = { state: 'ready', address: PRIVATE };
      privateOnly = true;
    }
    if (command === 'web_access_remove_private_address') {
      await wait(600);
      if (privateAddress.state === 'ready') privateAddress = { state: 'available' };
      privateOnly = false;
    }
    if (command === 'open_external_url') {
      console.info('[dev check] would open', args?.url);
      return null;
    }
    return info();
  },
};
(window as unknown as { __TAURI_INTERNALS__: typeof fakeBackend }).__TAURI_INTERNALS__ = fakeBackend;

const target = document.getElementById('app');
if (!target) {
  throw new Error('Root #app mount element not found');
}

mount(WebAccessCheck, { target });
