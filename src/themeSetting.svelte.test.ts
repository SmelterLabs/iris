// @vitest-environment jsdom
/** The theme in the mounted app: read from the saved preferences, chosen in Settings. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import * as ipc from './lib/ipc';

vi.mock('./lib/ipc', { spy: true });

let app: ReturnType<typeof mount> | null = null;
const theme = () => document.documentElement.getAttribute('data-theme');

async function settle(ms = 0) {
  for (let i = 0; i < 8; i += 1) {
    await vi.advanceTimersByTimeAsync(i === 0 ? ms : 0);
    flushSync();
  }
}

async function start(saved?: string) {
  const original = await vi.importActual<typeof ipc>('./lib/ipc');
  const bootstrap = await original.getAppBootstrap();
  const ui = { ...bootstrap.config.ui, theme: saved } as typeof bootstrap.config.ui;
  if (saved === undefined) delete ui.theme;
  vi.mocked(ipc.getAppBootstrap).mockResolvedValue({ ...bootstrap, config: { ...bootstrap.config, ui } });
  app = mount(App, { target: document.body });
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  localStorage.clear();
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions: [], errors: [] });
  vi.mocked(ipc.saveUiPreferences).mockResolvedValue(undefined as never);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('stays on Dusk for an installation that never chose a theme', async () => {
  await start();
  expect(theme()).toBe('dusk');
});

it('starts in the saved theme', async () => {
  await start('morning');
  expect(theme()).toBe('morning');
});

it('keeps the theme this window showed last until the preferences have been read', async () => {
  localStorage.setItem('iris.theme', 'morning');
  vi.mocked(ipc.getAppBootstrap).mockReturnValue(new Promise(() => {}));
  app = mount(App, { target: document.body });
  await settle();
  expect(theme()).toBe('morning');
});

it('changes at once in Settings, under Appearance, and is saved', async () => {
  await start();
  document.querySelector<HTMLElement>('button[aria-label="Settings"], button[title^="Settings"]')!.click();
  flushSync();
  await vi.dynamicImportSettled();
  await settle();
  const group = document.querySelector('[role="radiogroup"][aria-label="Theme"]')!;
  expect([...group.querySelectorAll('button')].map((button) => button.textContent?.trim())).toEqual([
    'System',
    'Dusk',
    'Morning',
  ]);
  group.querySelector<HTMLElement>('[data-choice="morning"]')!.click();
  await settle(2000);
  expect(theme()).toBe('morning');
  const saved = vi.mocked(ipc.saveUiPreferences).mock.calls.at(-1)?.[0].theme
    ?? JSON.parse(localStorage.getItem('iris.deviceLayout') ?? '{}').theme;
  expect(saved).toBe('morning');
});
