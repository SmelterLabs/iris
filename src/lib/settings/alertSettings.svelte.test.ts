// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { alertHealth, raiseAlert, windowInFront } from '../alerts.svelte';
import AlertSettings from './AlertSettings.svelte';

const runtime = vi.hoisted(() => ({ desktop: false, commands: [] as string[] }));
vi.mock('../transport', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isTauriRuntime: () => runtime.desktop,
  invokeCommand: async (cmd: string) => {
    runtime.commands.push(cmd);
    if (cmd === 'allow_notifications') Object.assign(Notification, { permission: 'granted' });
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
  Object.assign(runtime, { desktop: false, commands: [] });
  vi.unstubAllGlobals();
});

it('turns each kind off and on by itself', () => {
  stub('granted');
  const onChange = show(['failed']);
  const choice = (label: string, value: string) =>
    document.querySelector<HTMLElement>(`[aria-label="${label}"] [data-choice="${value}"]`)!;
  expect(choice('Alert when work fails', 'off').getAttribute('aria-checked')).toBe('true');
  choice('Alert when long work finishes', 'off').click();
  choice('Alert when work fails', 'on').click();
  expect(onChange.mock.calls).toEqual([[['finished', 'failed']], [[]]]);
});

it('says where to undo a block in a browser, and offers no button that cannot work', () => {
  stub('denied');
  show();
  expect(text()).toContain("in the browser's site settings");
  expect(button('Allow alerts')).toBeUndefined();
});

it('allows alerts itself in the desktop app, whose webview refuses them without asking', async () => {
  runtime.desktop = true;
  const fake = stub('denied');
  show();
  expect(text()).toContain('Blocked: Iris may not show alerts');
  button('Allow alerts')!.click();
  await vi.waitFor(() => expect(text()).toContain('Allowed.'));
  expect(runtime.commands).toEqual(['allow_notifications']);
  expect(fake.requestPermission).not.toHaveBeenCalled();
});

it('shows the first alert of the desktop app without a visit to Settings', async () => {
  runtime.desktop = true;
  const fake = stub('denied');
  await raiseAlert({ title: 'Failed · Alpha', body: '', tag: 't' });
  expect(fake).toHaveBeenCalledOnce();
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
