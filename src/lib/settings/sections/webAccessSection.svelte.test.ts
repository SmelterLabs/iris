// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { PairedDevice, WebAccessInfo } from '../webAccess';

const transport = vi.hoisted(() => ({
  invokeCommand: vi.fn(),
  listenEvent: vi.fn(),
}));
vi.mock('../../transport', () => transport);
const ipc = vi.hoisted(() => ({ openExternalUrl: vi.fn() }));
vi.mock('../../ipc', () => ipc);
const dialog = vi.hoisted(() => ({
  confirmDialog: vi.fn(),
  quoteSubject: (name: string) => `"${name}"`,
}));
vi.mock('../../confirmDialog.svelte', () => dialog);

import { describeDevice, describeWebAccess, formatCountdown, parsePort, qrPath, spellCode } from '../webAccess';
import WebAccessSection from './WebAccessSection.svelte';

const NOW = Math.floor(Date.now() / 1000);
const PHONE: PairedDevice = { id: 'device-1', name: 'Android phone', pairedAtSecs: NOW - 5 * 86_400, lastSeenSecs: NOW - 3 * 86_400 };
const TABLET: PairedDevice = { id: 'device-2', name: 'iPad', pairedAtSecs: NOW - 86_400, lastSeenSecs: NOW - 60 };

const LINKS = {
  provider: 'Tailscale',
  providerSettingsUrl: 'https://provider.example/settings',
  guideUrl: 'https://docs.example/guide#set-up-a-private-address',
};
const OFF: WebAccessInfo = {
  enabled: false,
  port: 8760,
  startAtLogin: false,
  status: { state: 'off' },
  address: null,
  homeAddress: null,
  privateOnly: false,
  privateAddress: null,
  ...LINKS,
  pairing: null,
  devices: [],
};
/** On, on a computer without the provider's app: the home-network address is the best there is. */
const ON: WebAccessInfo = {
  ...OFF,
  enabled: true,
  status: { state: 'on', port: 8760 },
  address: 'http://192.0.2.20:8760',
  homeAddress: 'http://192.0.2.20:8760',
  privateAddress: { state: 'missing' },
};
const PRIVATE = 'https://my-computer.example-net.ts.net';
const READY: WebAccessInfo = {
  ...ON,
  address: PRIVATE,
  homeAddress: null,
  privateOnly: true,
  privateAddress: { state: 'ready', address: PRIVATE },
};
/** A private address was in use, and the last look did not find it. */
const CLOSED: WebAccessInfo = { ...READY, address: null, privateAddress: { state: 'signedOut' } };
const WITH_CODE: WebAccessInfo = {
  ...ON,
  pairing: { code: '042917', expiresAtSecs: NOW + 300, qr: ['101', '010', '111'] },
};

let mounted: ReturnType<typeof mount> | null = null;
/** What `get_web_access` answers. */
let current: WebAccessInfo = OFF;
/** What the next change answers: a value, or an error to reject with. */
let answer: WebAccessInfo | Error = ON;
/** When set, a change waits for `finish()`. */
let hold = false;
let release: (() => void) | null = null;
let onChanged: (() => void) | null = null;
let stopped = 0;

beforeEach(() => {
  current = OFF;
  answer = ON;
  hold = false;
  release = null;
  onChanged = null;
  stopped = 0;
  ipc.openExternalUrl.mockReset();
  dialog.confirmDialog.mockReset();
  dialog.confirmDialog.mockResolvedValue(true);
  transport.listenEvent.mockReset();
  transport.listenEvent.mockImplementation(async (_event: string, handler: () => void) => {
    onChanged = handler;
    return () => (stopped += 1);
  });
  transport.invokeCommand.mockReset();
  transport.invokeCommand.mockImplementation(async (command: string) => {
    if (command === 'get_web_access') return current;
    if (hold) await new Promise<void>((resolve) => (release = resolve));
    if (answer instanceof Error) throw answer.message;
    current = answer;
    return answer;
  });
});

afterEach(() => {
  if (mounted) void unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
});

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

async function render(start: WebAccessInfo = OFF) {
  current = start;
  mounted = mount(WebAccessSection, { target: document.body, props: {} });
  await settle();
}

async function finish() {
  release?.();
  release = null;
  await settle();
}

const one = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector);
const toggle = () => one<HTMLButtonElement>('[data-web-access-switch]')!;
const status = () => one('[data-web-access-status]')!;
const problem = () => one('[data-web-access-problem]');
const portField = () => one<HTMLInputElement>('#settings-web-access-port')!;
const codeButton = () => one<HTMLButtonElement>('[data-web-access-new-code]');
const devices = () => one('[data-web-access-devices]')!;
const connectArea = () => one('[data-web-access-connect]');
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === label)!;
const calls = (command: string) =>
  transport.invokeCommand.mock.calls.filter(([name]) => name === command).map(([, args]) => args);

async function typePort(text: string) {
  portField().value = text;
  portField().dispatchEvent(new Event('input', { bubbles: true }));
  portField().dispatchEvent(new FocusEvent('blur'));
  await settle();
}

describe('Settings → Web and mobile access: the switch', () => {
  it('starts off, says so in plain words, and offers no pairing', async () => {
    await render();
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    expect(status().dataset.webAccessStatus).toBe('off');
    expect(status().textContent).toContain(
      'Iris can be used only in this window. Turn this on to use it from your phone or tablet too.',
    );
    expect(one('[data-web-access-address]')).toBeNull();
    expect(one('[data-web-access-pairing]')).toBeNull();
    expect(connectArea()).toBeNull();
    expect(devices().textContent).toContain('No device is paired yet. Turn this on to pair one.');
    // Nothing technical before it is on.
    expect(one('#settings-web-access-port')).toBeNull();
  });

  it('turns on, shows what it is doing meanwhile, then the address and the way to pair', async () => {
    await render();
    hold = true;
    toggle().click();
    await settle();
    expect(calls('set_web_access')).toEqual([{ enabled: true, port: null }]);
    expect(status().textContent).toContain('Turning on…');
    expect(toggle().disabled).toBe(true);
    expect(one('[data-web-access-pairing]')).toBeNull();

    await finish();
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    expect(status().dataset.webAccessStatus).toBe('on');
    expect(status().textContent).toContain(
      'Paired devices can open Iris while this computer is on and you are signed in to it.',
    );
    expect(status().textContent).toContain('Closing this window keeps Iris running: open or quit it from the Iris icon in the tray.');
    expect(one('[data-web-access-address]')?.textContent?.trim()).toBe('http://192.0.2.20:8760');
    expect(codeButton()?.textContent?.trim()).toBe('Pair a device');
    expect(devices().textContent).toContain('Choose Pair a device above to add one.');
    const authorityNote = one('[data-web-access-authority-note]')?.textContent ?? '';
    expect(authorityNote).toContain('same workspace authority');
    expect(authorityNote).toContain('unencrypted HTTP');
    expect(authorityNote).toContain('encrypted HTTPS');
  });

  it('turns off and keeps the paired devices in view', async () => {
    await render({ ...ON, devices: [PHONE] });
    answer = { ...OFF, devices: [PHONE] };
    toggle().click();
    await settle();
    expect(calls('set_web_access')).toEqual([{ enabled: false, port: null }]);
    expect(status().textContent).toContain('Your paired devices are kept for when you turn this on again.');
    expect(devices().textContent).toContain('Android phone');
    expect(one('[data-web-access-pairing]')).toBeNull();
  });

  it('says so when this computer is on no network', async () => {
    await render({ ...ON, address: null, homeAddress: null });
    expect(status().textContent).toContain('not connected to a network right now');
    expect(connectArea()!.textContent).toContain('not connected to a network right now');
    expect(one('[data-web-access-address]')).toBeNull();
  });

  it('shows the reason when the server could not start, with the switch still on', async () => {
    answer = { ...ON, address: null, status: { state: 'failed', reason: 'Iris could not use any port from 8760 to 8769 on this computer.' } };
    await render();
    toggle().click();
    await settle();
    expect(status().dataset.webAccessStatus).toBe('error');
    expect(status().textContent).toContain('Could not turn on');
    expect(status().textContent).toContain('from 8760 to 8769');
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    expect(one('[data-web-access-pairing]')).toBeNull();
  });

  it('says when another port is in use instead of the chosen one', async () => {
    await render({ ...ON, address: 'http://192.0.2.20:8762', homeAddress: 'http://192.0.2.20:8762', status: { state: 'on', port: 8762 } });
    expect(status().textContent).toContain('Port 8760 is in use by another app, so Iris is using 8762.');
    expect(one('[data-web-access-address]')?.textContent?.trim()).toBe('http://192.0.2.20:8762');
  });

  it('shows a refused change and keeps what was there', async () => {
    answer = new Error('Could not save the setting.');
    await render();
    toggle().click();
    await settle();
    expect(problem()?.textContent).toBe('Could not save the setting.');
    expect(toggle().getAttribute('aria-checked')).toBe('false');
  });

  it('places Pair a device before How will you connect and keeps Port closed under Advanced', async () => {
    await render(ON);
    const pairing = one('[data-web-access-pairing]')!;
    const connect = connectArea()!;
    expect(pairing.compareDocumentPosition(connect) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const advanced = one<HTMLDetailsElement>('[data-web-access-advanced]')!;
    expect(advanced).not.toBeNull();
    expect(advanced.open).toBe(false);
    expect(advanced.contains(portField())).toBe(true);
  });

  it('saves a new port, and refuses one that is not a usable number without asking', async () => {
    await render(ON);
    const advanced = one<HTMLDetailsElement>('[data-web-access-advanced]')!;
    expect(advanced.open).toBe(false);
    advanced.open = true;
    flushSync();
    expect(portField().value).toBe('8760');
    for (const bad of ['', 'abc', '80', '70000', '87.6', '-8760']) {
      await typePort(bad);
      expect(problem()?.textContent, bad).toBe('Choose a port number from 1024 to 65535.');
    }
    await typePort('8760');
    expect(problem()).toBeNull();
    expect(calls('set_web_access')).toEqual([]);

    answer = { ...ON, port: 9100 };
    await typePort(' 9100 ');
    expect(calls('set_web_access')).toEqual([{ enabled: true, port: 9100 }]);
    expect(portField().value).toBe('9100');
  });
});

describe('Settings → Web and mobile access: pairing', () => {
  it('shows a code to scan and to type, and how long it is good for', async () => {
    await render(ON);
    answer = WITH_CODE;
    codeButton()!.click();
    await settle();
    expect(calls('web_access_new_code')).toHaveLength(1);
    expect(one('[data-web-access-code]')?.textContent?.trim()).toBe('042 917');
    expect(one('[data-web-access-qr] path')?.getAttribute('d')).toBe(qrPath(['101', '010', '111'], 4));
    expect(one('[data-web-access-qr]')?.getAttribute('viewBox')).toBe('0 0 11 11');
    expect(one('[data-web-access-code-life]')?.textContent).toMatch(/Good for [45]:\d\d more\./);
    const steps = one('[data-web-access-pairing]')!.textContent!;
    expect(steps).toContain('same Wi-Fi or network');
    expect(steps).toContain('http://192.0.2.20:8760');
    expect(codeButton()?.textContent?.trim()).toBe('Show a new code');
  });

  it('shows the code that is still good when Settings is opened again', async () => {
    await render(WITH_CODE);
    expect(one('[data-web-access-code]')?.textContent?.trim()).toBe('042 917');
    expect(calls('web_access_new_code')).toHaveLength(0);
  });

  it('shows the digits without a picture when there is no address to scan', async () => {
    await render({ ...WITH_CODE, address: null, homeAddress: null, pairing: { ...WITH_CODE.pairing!, qr: null } });
    expect(one('[data-web-access-qr]')).toBeNull();
    expect(one('[data-web-access-code]')?.textContent?.trim()).toBe('042 917');
    expect(one('[data-web-access-pairing]')!.textContent).toContain('Connect this computer to a network');
  });

  it('lists the device the moment it pairs, and takes the used code away', async () => {
    await render(WITH_CODE);
    expect(transport.listenEvent.mock.calls[0][0]).toBe('iris://web-access-changed');
    current = { ...ON, devices: [PHONE] };
    onChanged!();
    await settle();
    expect(one('[data-web-access-code]')).toBeNull();
    expect(devices().textContent).toContain('Android phone');
  });

  it('asks once when a code runs out, however long the answer takes', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    await render({ ...WITH_CODE, pairing: { ...WITH_CODE.pairing!, expiresAtSecs: Math.floor(Date.now() / 1000) + 2 } });
    const before = calls('get_web_access').length;
    // The answer is slow: looking at the computer's private address can take many seconds.
    let finish!: (info: WebAccessInfo) => void;
    transport.invokeCommand.mockImplementation(
      () => new Promise<WebAccessInfo>((resolve) => (finish = resolve)),
    );
    vi.advanceTimersByTime(12_000);
    await settle();
    expect(calls('get_web_access')).toHaveLength(before + 1);
    // The expired code stays put, counted down to zero, until the answer takes it away.
    expect(one('[data-web-access-code-life]')?.textContent).toContain('0:00');
    finish(ON);
    await settle();
    expect(one('[data-web-access-code]')).toBeNull();
    vi.advanceTimersByTime(5_000);
    await settle();
    expect(calls('get_web_access')).toHaveLength(before + 1);
  });

  it('takes a code off the screen when it runs out, and stops listening when closed', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    await render({ ...WITH_CODE, pairing: { ...WITH_CODE.pairing!, expiresAtSecs: Math.floor(Date.now() / 1000) + 2 } });
    expect(one('[data-web-access-code]')).not.toBeNull();
    current = ON;
    vi.advanceTimersByTime(3000);
    await settle();
    expect(one('[data-web-access-code]')).toBeNull();
    expect(codeButton()?.textContent?.trim()).toBe('Pair a device');

    void unmount(mounted!);
    mounted = null;
    await settle();
    expect(stopped).toBe(1);
  });
});

describe('Settings → Web and mobile access: starting with the computer', () => {
  const startSwitch = () => one<HTMLButtonElement>('[data-web-access-start-at-login]');

  it('is offered only once access is on, and is off until chosen', async () => {
    await render();
    expect(startSwitch()).toBeNull();
    toggle().click();
    await settle();
    expect(startSwitch()!.getAttribute('aria-checked')).toBe('false');
    expect(document.body.textContent).toContain('Start Iris when I sign in to this computer');
    expect(document.body.textContent).toContain('starts quietly in the tray, without opening its window');
  });

  it('turns on and off', async () => {
    await render(ON);
    answer = { ...ON, startAtLogin: true };
    startSwitch()!.click();
    await settle();
    expect(calls('web_access_set_start_at_login')).toEqual([{ enabled: true }]);
    expect(startSwitch()!.getAttribute('aria-checked')).toBe('true');

    answer = ON;
    startSwitch()!.click();
    await settle();
    expect(calls('web_access_set_start_at_login').at(-1)).toEqual({ enabled: false });
    expect(startSwitch()!.getAttribute('aria-checked')).toBe('false');
  });

  it('says why when the computer does not accept the setting, and stays as it was', async () => {
    await render(ON);
    answer = new Error('Windows did not accept the sign-in setting: Access is denied.');
    startSwitch()!.click();
    await settle();
    expect(problem()?.textContent).toBe('Windows did not accept the sign-in setting: Access is denied.');
    expect(startSwitch()!.getAttribute('aria-checked')).toBe('false');
  });

  it('shows the answer to the last thing asked, not an older answer that arrives late', async () => {
    await render(ON);
    // A refresh (a device paired, the tray changed something) is still on its way...
    let finishRefresh!: (info: WebAccessInfo) => void;
    transport.invokeCommand.mockImplementationOnce(
      () => new Promise<WebAccessInfo>((resolve) => (finishRefresh = resolve)),
    );
    onChanged!();
    await settle();
    // ...when the person turns the setting on, which answers at once.
    answer = { ...ON, startAtLogin: true };
    startSwitch()!.click();
    await settle();
    expect(startSwitch()!.getAttribute('aria-checked')).toBe('true');
    // The refresh was asked before the change and still says "off". It is not shown.
    finishRefresh(ON);
    await settle();
    expect(startSwitch()!.getAttribute('aria-checked')).toBe('true');
  });

  it('goes away with access, which also ends starting at sign-in', async () => {
    await render({ ...ON, startAtLogin: true });
    answer = OFF;
    toggle().click();
    await settle();
    expect(startSwitch()).toBeNull();
  });
});

describe('Settings → Web and mobile access: how will you connect', () => {
  const area = () => connectArea()!;
  const text = () => area().textContent!.replace(/\s+/g, ' ');

  it('says it is looking before the first answer', async () => {
    await render({ ...ON, privateAddress: null });
    expect(area().dataset.webAccessConnect).toBe('checking');
    expect(text()).toContain('Checking what this computer has…');
    expect(area().querySelector('button')).toBeNull();
  });

  it('with no private-address app: offers the home network, says its limits, and links the guide', async () => {
    await render(ON);
    expect(area().dataset.webAccessConnect).toBe('missing');
    expect(text()).toContain('Home network');
    expect(text()).toContain('Works in the browser of a phone or tablet on the same Wi-Fi as this computer.');
    expect(text()).toContain('It cannot be installed as an app, and it does not work away from home.');
    expect(text()).toContain('If your computer asks whether Iris may accept connections, allow it for private networks.');
    expect(one('[data-web-access-address]')?.textContent?.trim()).toBe('http://192.0.2.20:8760');
    expect(one('[data-web-access-private-setup]')).toBeNull();
    expect(text()).not.toContain('recommended');

    one<HTMLButtonElement>('[data-web-access-guide]')!.click();
    expect(ipc.openExternalUrl).toHaveBeenCalledWith(LINKS.guideUrl);
  });

  it('with the app signed in: sets the private address up with one click and puts it everywhere', async () => {
    await render({ ...ON, privateAddress: { state: 'available' } });
    expect(area().dataset.webAccessConnect).toBe('available');
    expect(text()).toContain('Private address (recommended)');
    expect(text()).toContain('Until then: home network');
    expect(text()).toContain('It cannot be installed as an app');

    hold = true;
    answer = { ...READY, pairing: WITH_CODE.pairing };
    const setUp = one<HTMLButtonElement>('[data-web-access-private-setup]')!;
    expect(setUp.textContent?.trim()).toBe('Set up private address');
    setUp.click();
    await settle();
    expect(calls('web_access_set_up_private_address')).toHaveLength(1);
    expect(setUp.textContent?.trim()).toBe('Setting up…');
    expect(setUp.disabled).toBe(true);

    await finish();
    expect(area().dataset.webAccessConnect).toBe('ready');
    expect(text()).toContain('In use');
    expect(text()).toContain('at home or away');
    expect(text()).toContain('Each device needs the Tailscale app, signed in to your account.');
    expect(one('[data-web-access-address]')?.textContent?.trim()).toBe(PRIVATE);
    // The home-network address is no longer offered, and pairing names the private one.
    expect(text()).not.toContain('192.0.2.20');
    const steps = one('[data-web-access-pairing]')!.textContent!;
    expect(steps).toContain(PRIVATE);
    expect(steps).toContain('Open the Tailscale app on the device and sign in to your account.');
    expect(steps).not.toContain('same Wi-Fi');
  });

  it('removes the private address again and goes back to the home network', async () => {
    await render(READY);
    hold = true;
    answer = { ...ON, privateAddress: { state: 'available' } };
    const remove = one<HTMLButtonElement>('[data-web-access-private-remove]')!;
    remove.click();
    await settle();
    expect(remove.textContent?.trim()).toBe('Removing…');
    await finish();
    expect(calls('web_access_remove_private_address')).toHaveLength(1);
    expect(area().dataset.webAccessConnect).toBe('available');
    expect(one('[data-web-access-address]')?.textContent?.trim()).toBe('http://192.0.2.20:8760');
  });

  it('with the app signed out: says exactly that and looks again on request', async () => {
    await render({ ...ON, privateAddress: { state: 'signedOut' } });
    expect(text()).toContain('Tailscale is on this computer, but it is not signed in or not connected.');
    expect(text()).toContain('Open Tailscale, sign in, then choose Check again.');
    expect(one('[data-web-access-private-setup]')).toBeNull();
    expect(text()).toContain('Until then: home network');

    current = { ...ON, privateAddress: { state: 'available' } };
    const before = calls('get_web_access').length;
    one<HTMLButtonElement>('[data-web-access-check]')!.click();
    await settle();
    expect(calls('get_web_access')).toHaveLength(before + 1);
    expect(area().dataset.webAccessConnect).toBe('available');
  });

  it('while the private address in use cannot be found: says the home network stays closed', async () => {
    await render({ ...CLOSED, pairing: { ...WITH_CODE.pairing!, qr: null } });
    expect(status().textContent).toContain('Iris answers only through your private address, and could not find that address just now.');
    expect(status().textContent).not.toContain('not connected to a network');
    expect(text()).toContain('Open Tailscale, sign in, then choose Check again.');
    expect(one('[data-web-access-home-closed]')!.textContent!.replace(/\s+/g, ' ')).toContain(
      'your home network, where the connection is not encrypted, stays closed until you choose it.',
    );
    expect(text()).not.toContain('Until then: home network');
    // No address is handed out that nothing answers on, and pairing does not blame the network.
    expect(one('[data-web-access-address]')).toBeNull();
    expect(one('[data-web-access-pairing]')!.textContent).toContain('Choose how to connect below');
    expect(one('[data-web-access-pairing]')!.textContent).not.toContain('Connect this computer to a network');
  });

  it.each(['missing', 'signedOut', 'notPermitted', 'available'] as const)(
    'opens the home network again only when the person asks for it (%s)',
    async (state) => {
      await render({ ...CLOSED, privateAddress: { state } });
      expect(calls('web_access_remove_private_address')).toHaveLength(0);
      answer = { ...ON, privateAddress: { state } };
      const open = one<HTMLButtonElement>('[data-web-access-home-open]')!;
      expect(open.textContent?.trim()).toBe('Use my home network instead');
      open.click();
      await settle();
      expect(calls('web_access_remove_private_address')).toHaveLength(1);
      expect(one('[data-web-access-home-closed]')).toBeNull();
      expect(one('[data-web-access-home-open]')).toBeNull();
      expect(one('[data-web-access-address]')?.textContent?.trim()).toBe('http://192.0.2.20:8760');
    },
  );

  it('with an account that hands out no secure addresses: says where to turn them on', async () => {
    await render({ ...ON, privateAddress: { state: 'notPermitted' } });
    expect(text()).toContain('Your Tailscale account does not hand out secure addresses yet.');
    expect(text()).toContain('turn on MagicDNS and HTTPS Certificates, then choose Check again.');
    button('Open Tailscale settings').click();
    expect(ipc.openExternalUrl).toHaveBeenCalledWith(LINKS.providerSettingsUrl);
    expect(one('[data-web-access-check]')).not.toBeNull();
  });

  it('with an answer Iris cannot read: shows it and falls back to the written guide', async () => {
    await render({ ...ON, privateAddress: { state: 'unreadable', detail: 'unknown flag --json' } });
    expect(text()).toContain('Iris could not read Tailscale\'s answer (“unknown flag --json”)');
    expect(text()).toContain('You can set it up yourself with the guide.');
    expect(one('[data-web-access-private-setup]')).toBeNull();
    button('Open the guide').click();
    expect(ipc.openExternalUrl).toHaveBeenCalledWith(LINKS.guideUrl);
    expect(one('[data-web-access-address]')?.textContent?.trim()).toBe('http://192.0.2.20:8760');
  });

  it('when only an administrator may set it up: gives the one command to run, to copy', async () => {
    const command = 'tailscale serve --bg --https=8760 http://127.0.0.1:8760';
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    await render({ ...ON, privateAddress: { state: 'needsAdmin', command } });
    expect(text()).toContain('lets only an administrator of this computer change what it shares');
    expect(text()).toContain('Open a terminal as administrator, run this command once, then choose Check again.');
    expect(one('[data-web-access-admin-command]')?.textContent?.trim()).toBe(command);
    // Not the guide: its steps would be refused the same way.
    expect(one('[data-web-access-guide]')).toBeNull();
    expect(one('[data-web-access-private-setup]')).toBeNull();
    button('Copy command').click();
    await settle();
    expect(writeText).toHaveBeenCalledWith(command);
    expect(one('[data-web-access-check]')).not.toBeNull();
    vi.unstubAllGlobals();
  });

  it('says what a port change means for paired devices, and not as an error', async () => {
    await render(ON);
    const notice =
      'The port is now 9100. Devices that open Iris on your home network open the new address and pair once more.';
    answer = { ...ON, port: 9100, status: { state: 'on', port: 9100 }, privateAddress: { state: 'available' }, notice };
    await typePort('9100');
    expect(calls('set_web_access')).toEqual([{ enabled: true, port: 9100 }]);
    expect(portField().value).toBe('9100');
    expect(document.querySelector('[data-web-access-notice]')?.textContent).toBe(notice);
    expect(problem()).toBeNull();
    expect(area().dataset.webAccessConnect).toBe('available');

    // The note goes away with the next change that has nothing to say.
    answer = { ...ON, port: 9100, status: { state: 'on', port: 9100 }, privateAddress: { state: 'available' } };
    current = answer;
    onChanged!();
    await settle();
    expect(document.querySelector('[data-web-access-notice]')).toBeNull();
  });

  it('shows a refusal in plain words and leaves the choice as it was', async () => {
    await render({ ...ON, privateAddress: { state: 'available' } });
    answer = new Error('Tailscale did not set up the address. It answered: “must be an administrator”.');
    one<HTMLButtonElement>('[data-web-access-private-setup]')!.click();
    await settle();
    expect(problem()?.textContent).toContain('Tailscale did not set up the address.');
    expect(area().dataset.webAccessConnect).toBe('available');
    expect(one<HTMLButtonElement>('[data-web-access-private-setup]')!.disabled).toBe(false);
  });
});

describe('Settings → Web and mobile access: paired devices', () => {
  it('lists each device with when it was paired and last used', async () => {
    await render({ ...ON, devices: [PHONE, TABLET] });
    const rows = [...document.querySelectorAll('[data-web-access-device]')].map((row) => row.textContent ?? '');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('Android phone');
    expect(rows[0]).toContain('Last used 3 days ago');
    expect(rows[1]).toContain('iPad');
    expect(rows[1]).toContain('Last used in the last hour');
  });

  it('renames a device', async () => {
    await render({ ...ON, devices: [PHONE, TABLET] });
    button('Rename Android phone').click();
    await settle();
    const field = one<HTMLInputElement>('input[aria-label="Device name"]')!;
    expect(field.value).toBe('Android phone');
    field.value = 'Hallway phone';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    answer = { ...ON, devices: [{ ...PHONE, name: 'Hallway phone' }, TABLET] };
    button('Save').click();
    await settle();
    expect(calls('web_access_rename_device')).toEqual([{ deviceId: 'device-1', name: 'Hallway phone' }]);
    expect(one('input[aria-label="Device name"]')).toBeNull();
    expect(devices().textContent).toContain('Hallway phone');
  });

  it('keeps the name field open with the reason when a name is refused', async () => {
    await render({ ...ON, devices: [PHONE] });
    button('Rename Android phone').click();
    await settle();
    answer = new Error('Type a name for the device.');
    button('Save').click();
    await settle();
    expect(problem()?.textContent).toBe('Type a name for the device.');
    expect(one('input[aria-label="Device name"]')).not.toBeNull();
    button('Cancel').click();
    await settle();
    expect(one('input[aria-label="Device name"]')).toBeNull();
  });

  it('removes one device after asking, and not when the answer is no', async () => {
    await render({ ...ON, devices: [PHONE, TABLET] });
    dialog.confirmDialog.mockResolvedValueOnce(false);
    button('Remove Android phone').click();
    await settle();
    expect(dialog.confirmDialog.mock.calls[0][0]).toMatchObject({
      title: 'Remove device?',
      message: '"Android phone" will be signed out of Iris at once.',
      confirmLabel: 'Remove',
      destructive: true,
    });
    expect(calls('web_access_remove_devices')).toEqual([]);

    answer = { ...ON, devices: [TABLET] };
    button('Remove Android phone').click();
    await settle();
    expect(calls('web_access_remove_devices')).toEqual([{ deviceId: 'device-1' }]);
    expect(devices().textContent).not.toContain('Android phone');
    expect(devices().textContent).toContain('iPad');
  });

  it('removes all devices after asking', async () => {
    await render({ ...ON, devices: [PHONE, TABLET] });
    answer = ON;
    one<HTMLButtonElement>('[data-web-access-remove-all]')!.click();
    await settle();
    expect(dialog.confirmDialog.mock.calls[0][0]).toMatchObject({ title: 'Remove all devices?', confirmLabel: 'Remove all' });
    expect(calls('web_access_remove_devices')).toEqual([{ deviceId: null }]);
    expect(devices().textContent).toContain('No device is paired yet.');
    expect(one('[data-web-access-remove-all]')).toBeNull();
  });
});

describe('web access helpers', () => {
  it('reads only whole port numbers a person may choose', () => {
    expect(parsePort('1024')).toBe(1024);
    expect(parsePort(' 65535 ')).toBe(65535);
    for (const bad of ['1023', '65536', '0', '', ' ', '8e3', '0x2238', '8760.0', '123456']) {
      expect(parsePort(bad), bad).toBeNull();
    }
  });

  it('describes a server that is still starting', () => {
    expect(describeWebAccess({ ...ON, status: { state: 'starting' } })).toEqual({
      tone: 'busy',
      headline: 'Turning on…',
      detail: '',
    });
  });

  it('spells a code and counts its time down', () => {
    expect(spellCode('004200')).toBe('004 200');
    expect(formatCountdown(300)).toBe('5:00');
    expect(formatCountdown(64.2)).toBe('1:05');
    expect(formatCountdown(9)).toBe('0:09');
    expect(formatCountdown(-3)).toBe('0:00');
  });

  it('draws each run of dark cells of a QR code once, inside the margin', () => {
    expect(qrPath(['1101', '0000', '0110'], 4)).toBe('M4 4h2v1h-2zM7 4h1v1h-1zM5 6h2v1h-2z');
    expect(qrPath([], 4)).toBe('');
  });

  it('says when a device was last used, no finer than it is known', () => {
    const at = (secondsAgo: number) => describeDevice({ ...PHONE, lastSeenSecs: NOW - secondsAgo }, NOW);
    expect(at(0)).toContain('Last used in the last hour');
    expect(at(7199)).toContain('Last used in the last hour');
    expect(at(5 * 3600)).toContain('Last used 5 hours ago');
    expect(at(30 * 3600)).toContain('Last used yesterday');
    expect(at(40 * 86_400)).toContain('Last used 40 days ago');
    expect(at(200 * 86_400)).toMatch(/Last used on .*\d{4}$/);
    expect(at(0)).toMatch(/^Paired .*\d{4} · /);
  });
});
