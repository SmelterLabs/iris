// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { alertHealth, raiseAlert, windowInFront, withdrawWaitingAlerts } from '../alerts.svelte';
import AlertSettings from './AlertSettings.svelte';

const runtime = vi.hoisted(() => ({
  desktop: false,
  commands: [] as [string, unknown][],
  access: 'ready',
  refusal: '',
}));
vi.mock('../transport', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isTauriRuntime: () => runtime.desktop,
  invokeCommand: async (cmd: string, args?: unknown) => {
    runtime.commands.push([cmd, args]);
    if (cmd === 'toast_access') return runtime.access;
    if (runtime.refusal) throw new Error(runtime.refusal);
  },
}));

const system = vi.hoisted(() => ({ focused: false }));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ isFocused: async () => system.focused }),
}));

let view: ReturnType<typeof mount> | null = null;
const text = () => document.body.textContent!.replace(/\s+/g, ' ');
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);

function stub(permission: NotificationPermission, create: () => object = () => ({})) {
  const Fake = Object.assign(vi.fn(function () { return create(); }), {
    permission,
    requestPermission: vi.fn(async () => (Fake.permission = 'granted')),
  });
  vi.stubGlobal('Notification', Fake);
  return Fake;
}

function show(muted: ('waiting' | 'finished' | 'failed')[] = []) {
  const onChange = vi.fn();
  view = mount(AlertSettings, { target: document.body, props: { muted, onChange } });
  flushSync();
  return onChange;
}

afterEach(() => {
  if (view) void unmount(view);
  view = null;
  document.body.innerHTML = '';
  alertHealth.problem = null;
  Object.assign(runtime, { desktop: false, commands: [], access: 'ready', refusal: '' });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('turns each kind off and on by itself', () => {
  stub('granted');
  const onChange = show(['failed']);
  const toggle = (label: string) =>
    document.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`)!;
  expect(toggle('Alert when work fails').getAttribute('aria-checked')).toBe('false');
  expect(toggle('Alert when long work finishes').getAttribute('aria-checked')).toBe('true');
  toggle('Alert when long work finishes').click();
  toggle('Alert when work fails').click();
  expect(onChange.mock.calls).toEqual([[['finished', 'failed']], [[]]]);
});

it('says where to undo a block in a browser, and offers no button that cannot work', () => {
  stub('denied');
  show();
  expect(text()).toContain("in the browser's site settings");
  expect(button('Allow alerts')).toBeUndefined();
});

/** The desktop app on Windows, which shows the system's own notifications. */
function onWindows(access = 'ready') {
  Object.assign(runtime, { desktop: true, access });
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
  return stub('denied');
}

it('shows a Windows notification with a link to the chat, not one of the page', async () => {
  const page = onWindows();
  await raiseAlert({ title: 'Failed · Alpha', body: 'Why', tag: 't', chat: { agentId: 'a&b', sessionId: 's/1 "x"' } });
  await raiseAlert({ title: 'Iris', body: 'Test', tag: 'u', waiting: true });
  expect(runtime.commands).toEqual([
    ['show_toast', { title: 'Failed · Alpha', body: 'Why', tag: 't', group: 'other',
      link: 'iris://session/s%2F1%20%22x%22?agent=a%26b' }],
    ['show_toast', { title: 'Iris', body: 'Test', tag: 'u', group: 'waiting', link: 'iris://open' }],
  ]);
  expect(page).not.toHaveBeenCalled();
});

it('says what is turned off in Windows, and notices when it is turned on again', async () => {
  onWindows('off-app');
  show();
  await vi.waitFor(() => expect(text()).toContain('notifications from Iris are turned off in Windows'));
  expect(button('Send a test alert')).toBeUndefined();
  expect(button('Allow alerts')).toBeUndefined();
  for (const [access, words] of [
    ['off-all', 'turned off in Windows for every app'],
    ['off-policy', 'administrator of this computer'],
    ['ready', 'Allowed.'],
  ]) {
    runtime.access = access;
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(text()).toContain(words));
  }
  expect(button('Send a test alert')).toBeDefined();
});

it('shows why Windows did not take a notification', async () => {
  onWindows();
  show();
  await vi.waitFor(() => expect(text()).toContain('Allowed.'));
  runtime.refusal = 'Element not found.';
  await raiseAlert({ title: 'Failed · Alpha', body: '', tag: 't' });
  flushSync();
  expect(text()).toContain('The last alert could not be shown: Element not found.');
});

it('leaves the desktop app on other systems with the alerts of the page', async () => {
  runtime.desktop = true;
  const page = stub('granted');
  await raiseAlert({ title: 'Failed · Alpha', body: '', tag: 't' });
  await withdrawWaitingAlerts('t');
  expect(page).toHaveBeenCalledOnce();
  expect(runtime.commands).toEqual([]);
});

it('explains an address or a browser that cannot show alerts', () => {
  show();
  expect(text()).toContain('This browser cannot show alerts');
  void unmount(view!);
  document.body.innerHTML = '';
  vi.stubGlobal('isSecureContext', false);
  show();
  expect(text()).toContain('opened over https');
});

it('believes the system, not the page, about whether the desktop window is in front', async () => {
  const page = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  expect(await windowInFront()).toBe(true);
  runtime.desktop = true;
  expect(await windowInFront()).toBe(false);
  page.mockRestore();
});

it('shows why the last alert failed instead of hiding it', async () => {
  stub('granted', () => {
    throw new Error('Illegal constructor');
  });
  show();
  await raiseAlert({ title: 'Failed · Alpha', body: '', tag: 't' });
  flushSync();
  expect(text()).toContain('The last alert could not be shown: Illegal constructor');
});
