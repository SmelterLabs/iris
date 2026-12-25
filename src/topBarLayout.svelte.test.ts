// @vitest-environment jsdom
/**
 * The top bar and the main pane in the mounted app: the labelled host group stands clear of
 * the actions on the right, the workspace rail toggle is in the chat header and not in the
 * top bar, and the message count is in the status bar and not in the chat header.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import * as ipc from './lib/ipc';
import type { SessionSummary } from './lib/types';

vi.mock('./lib/ipc', { spy: true });

const sessions: SessionSummary[] = ['First', 'Second'].map((title) => ({
  id: title.toLowerCase(), title, hostId: 'local', agentId: 'local-root', agentName: 'Primary',
  agentColor: '#6366f1', projectName: 'Demo', cwd: null, gitBranch: null, model: null,
  provider: null, preview: '', status: 'idle', pinned: false, archived: false,
  createdAt: 1, updatedAt: 1, messageCount: 201, source: 'api_server',
}));

let app: ReturnType<typeof mount>;
const query = (selector: string) => document.querySelector<HTMLElement>(selector);
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const topBar = () => query('header.iris-topbar')!;
const railToggles = () => all('[data-rail-toggle]');
const rail = () => query('aside[aria-label="Workspace rail"]');

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  flushSync();
}

async function select(title: string) {
  const rows = all('aside button span.truncate.block');
  rows.find((row) => row.textContent?.trim() === title)!.click();
  await settle();
}

function pressRailShortcut() {
  const event = new KeyboardEvent('keydown', {
    key: 'R', code: 'KeyR', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
  });
  window.dispatchEvent(event);
  flushSync();
  return event;
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions, errors: [] });
  vi.mocked(ipc.getSession).mockImplementation(async (_, id) => sessions.find((s) => s.id === id)!);
  vi.mocked(ipc.getSessionMessages).mockResolvedValue([{ id: 1, role: 'user', content: 'Continue' }]);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  app = mount(App, { target: document.body });
  await settle();
});

afterEach(async () => {
  await unmount(app);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('puts the host group on the left of the top bar, clear of the actions on the right', () => {
  const hosts = topBar().querySelector<HTMLElement>('[data-topbar-hosts]')!;
  const actions = topBar().querySelector<HTMLElement>('[data-topbar-actions]')!;
  expect(hosts.querySelector('[data-host-filter]')!.getAttribute('role')).toBe('group');
  // The hosts take the free room and start at its left; the actions keep a margin of their own.
  expect([...hosts.classList]).toContain('flex-1');
  expect([...hosts.classList]).not.toContain('justify-end');
  expect([...actions.classList]).toEqual(expect.arrayContaining(['shrink-0', 'ml-2', 'sm:ml-5']));
  expect(hosts.nextElementSibling).toBe(actions);
  expect(actions.contains(hosts)).toBe(false);
  expect(actions.querySelector('[aria-label="Settings"]')).not.toBeNull();
});

it('leaves the version to the status bar', () => {
  const version = /v\d+\.\d+\.\d+/;
  expect(topBar().textContent).toContain('Iris');
  expect(topBar().textContent).not.toMatch(version);
  expect(query('footer')!.textContent).toMatch(version);
});

it('has no rail toggle in the top bar; the empty view keeps one in its corner', () => {
  expect(topBar().querySelector('[data-rail-toggle]')).toBeNull();
  expect(topBar().querySelector('[aria-label="Toggle workspace rail"]')).toBeNull();
  expect(railToggles().length).toBe(1);
  expect(query('main')!.contains(railToggles()[0])).toBe(true);
});

it('toggles the rail from the chat header, with the button and with Ctrl+Shift+R', async () => {
  await select('First');
  expect(railToggles().length).toBe(1);
  const toggle = railToggles()[0];
  expect(query('[data-chat-header]')!.contains(toggle)).toBe(true);
  expect(topBar().contains(toggle)).toBe(false);
  const wasOpen = rail() !== null;
  expect(toggle.getAttribute('aria-pressed')).toBe(String(wasOpen));

  toggle.click();
  await settle();
  expect(rail() !== null).toBe(!wasOpen);
  expect(toggle.getAttribute('aria-pressed')).toBe(String(!wasOpen));
  // The same button, still in the header.
  expect(railToggles()).toEqual([toggle]);

  expect(pressRailShortcut().defaultPrevented).toBe(true);
  await settle();
  expect(rail() !== null).toBe(wasOpen);
  expect(toggle.getAttribute('aria-pressed')).toBe(String(wasOpen));
});

it('keeps one toggle in the Schedules header', async () => {
  all('header.iris-topbar nav button').find((b) => b.textContent?.trim() === 'Schedules')!.click();
  await settle();
  expect(railToggles().length).toBe(1);
  expect(query('main .iris-chat-header')!.contains(railToggles()[0])).toBe(true);
});

it('shows the message count in the status bar, not in the chat header', async () => {
  // Iris opens on a new chat.
  expect(query('footer [data-segment="messages"] [aria-hidden]')!.textContent).toBe('0 msgs');
  await select('First');
  expect(query('footer [data-segment="messages"] [aria-hidden]')!.textContent).toBe('201 msgs');
  expect(query('[data-chat-header]')!.textContent).not.toMatch(/msgs/);
});
