// @vitest-environment jsdom
/**
 * The sidebar and the workspace rail in the mounted app when the window is too small for both:
 * the sidebar gives up its place while the rail is open, slides over the workspace when it is
 * asked for, and comes back by itself. None of it changes the saved layout.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import * as ipc from './lib/ipc';
import type { SessionSummary, UpdateCheckResult } from './lib/types';

vi.mock('./lib/ipc', { spy: true });

const sessions: SessionSummary[] = ['First', 'Second'].map((title) => ({
  id: title.toLowerCase(), title, hostId: 'local', agentId: 'local-root', agentName: 'Primary',
  agentColor: '#6366f1', projectName: 'Demo', cwd: null, gitBranch: null, model: null,
  provider: null, preview: '', status: 'idle', pinned: false, archived: false,
  createdAt: 1, updatedAt: 1, messageCount: 2, source: 'api_server',
}));

const originalWidth = window.innerWidth;
let app: ReturnType<typeof mount>;
const query = (selector: string) => document.querySelector<HTMLElement>(selector);
const rail = () => query('[data-right-rail]');
const search = () => query('input[placeholder^="Search"]') as HTMLInputElement;
const drawer = () => query('[data-sidebar-drawer]');
const sidebarButton = () => query('header.iris-topbar [aria-label$=" sidebar"]')!;
/** Whether the sidebar is on screen, in its place or as a drawer. */
const sidebarShown = () => search().closest('.hidden') === null;

function setWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  window.dispatchEvent(new Event('resize'));
  flushSync();
}

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  flushSync();
}

async function toggleRail() {
  query('[data-rail-toggle]')!.click();
  await settle();
}

async function start(width: number) {
  setWidth(width);
  app = mount(App, { target: document.body });
  await settle();
  if (rail()) await toggleRail();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions, errors: [] });
  vi.mocked(ipc.getSession).mockImplementation(async (_, id) => sessions.find((s) => s.id === id)!);
  vi.mocked(ipc.getSessionMessages).mockResolvedValue([{ id: 1, role: 'user', content: 'Continue' }]);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
});

afterEach(async () => {
  await unmount(app);
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('keeps the sidebar beside the rail while the chat has room', async () => {
  await start(1280);
  await toggleRail();
  expect(rail()!.style.width).toBe('420px');
  expect(drawer()).toBeNull();
  expect(sidebarShown()).toBe(true);
});

it('closes the sidebar for the rail at 1024 and brings the same one back', async () => {
  await start(1024);
  expect(sidebarShown()).toBe(true);
  const field = search();
  await toggleRail();
  expect(rail()!.dataset.rightRail).toBe('docked');
  expect(rail()!.style.width).toBe('420px');
  expect(sidebarShown()).toBe(false);
  expect(sidebarButton().getAttribute('aria-expanded')).toBe('false');

  await toggleRail();
  expect(sidebarShown()).toBe(true);
  // Not mounted anew: what was typed in it and its filters are still there.
  expect(search()).toBe(field);
});

it('follows the window when it is resized with the rail open', async () => {
  await start(1280);
  await toggleRail();
  setWidth(1100);
  expect(sidebarShown()).toBe(false);
  setWidth(1280);
  expect(sidebarShown()).toBe(true);
});

it('slides the sidebar over the workspace when asked, and closes it on a session', async () => {
  await start(768);
  await toggleRail();
  // The narrowest rail still leaves the chat 448 pixels here, so it stays beside it.
  expect(rail()!.dataset.rightRail).toBe('docked');
  expect(rail()!.style.width).toBe('320px');

  sidebarButton().click();
  await settle();
  expect(sidebarShown()).toBe(true);
  expect(drawer()!.classList).toContain('fixed');
  expect(rail()).not.toBeNull();

  [...document.querySelectorAll<HTMLElement>('aside button span.truncate.block')]
    .find((row) => row.textContent?.trim() === 'First')!
    .click();
  await settle();
  expect(sidebarShown()).toBe(false);
  expect(rail()).not.toBeNull();
});

it('does not leave the drawer out for the next time the rail opens', async () => {
  await start(1024);
  await toggleRail();
  sidebarButton().click();
  await settle();
  expect(sidebarShown()).toBe(true);
  await toggleRail();
  await toggleRail();
  expect(sidebarShown()).toBe(false);
});

it('keeps the sidebar beside a maximized rail, which leaves no chat to squeeze', async () => {
  await start(1024);
  await toggleRail();
  query('[data-maximize-toggle]')!.click();
  await settle();
  expect(sidebarShown()).toBe(true);
});

it('never saves the sidebar as closed because of the rail', async () => {
  await start(1024);
  await toggleRail();
  sidebarButton().click();
  await settle();
  await vi.advanceTimersByTimeAsync(5000);
  const saved = JSON.stringify(vi.mocked(ipc.saveUiPreferences).mock.calls);
  expect(vi.mocked(ipc.saveUiPreferences)).toHaveBeenCalled();
  expect(saved).not.toContain('"sidebarCollapsed":true');
});

it.each([
  ['becomes a drawer', 'R', true],
  ['is closed', 'b', false],
])('ends a drag of its edge without saving when the sidebar %s', async (_, key, shiftKey) => {
  await start(1024);
  const handle = query('[aria-label="Resize sidebar"]')!;
  const width = handle.parentElement!.style.width;
  handle.setPointerCapture = vi.fn();
  const pointer = (type: string, clientX: number) => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 });
    Object.defineProperty(event, 'pointerId', { value: 1 });
    handle.dispatchEvent(event);
    flushSync();
  };
  pointer('pointerdown', 320);
  pointer('pointermove', 400);
  expect(document.body.style.cursor).toBe('col-resize');

  window.dispatchEvent(
    new KeyboardEvent('keydown', { key, ctrlKey: true, shiftKey, bubbles: true, cancelable: true }),
  );
  await settle();
  expect(sidebarShown()).toBe(false);
  expect(document.body.style.cursor).toBe('');
  expect(document.body.style.userSelect).toBe('');

  window.dispatchEvent(
    new KeyboardEvent('keydown', { key, ctrlKey: true, shiftKey, bubbles: true, cancelable: true }),
  );
  await settle();
  expect(sidebarShown()).toBe(true);
  expect(query('[aria-label="Resize sidebar"]')!.parentElement!.style.width).toBe(width);
});

it('has no status bar on a phone', async () => {
  await start(1024);
  expect(query('.iris-statusbar')).not.toBeNull();
  setWidth(384);
  expect(query('.iris-statusbar')).toBeNull();
});

it('marks the gear of a phone when an update waits, which the status bar says elsewhere', async () => {
  vi.mocked(ipc.checkAppUpdates).mockResolvedValue({
    channel: 'stable', currentVersion: '1.0.0', latestVersion: '1.1.0', updateAvailable: true,
  } as Partial<UpdateCheckResult> as never);
  await start(384);
  await vi.advanceTimersByTimeAsync(60_000);
  flushSync();
  expect(query('[data-topbar-update]')).not.toBeNull();
  expect(query('[aria-label="Settings, update available"]')).not.toBeNull();
  setWidth(1024);
  expect(query('[data-topbar-update]')).toBeNull();
  expect(query('.iris-topbar [aria-label="Settings"]')).not.toBeNull();
});
