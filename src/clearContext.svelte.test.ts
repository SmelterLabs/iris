// @vitest-environment jsdom
/**
 * Clear context through the whole app: the confirmation, the call to the gateway, the
 * divider over the earlier messages, the ring going empty, and the session keeping its
 * place and name. The entry points are the ring's popover and the session actions menu.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import * as contextIpc from './lib/contextIpc';
import * as ipc from './lib/ipc';
import type { ContextHistory, SessionMetrics, SessionSummary } from './lib/types';

vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/attachmentsIpc', { spy: true });
vi.mock('./lib/contextIpc', () => ({ getSessionContextHistory: vi.fn(), clearSessionContext: vi.fn() }));

const sessions: SessionSummary[] = ['First', 'Second'].map((title) => ({
  id: title.toLowerCase(), title, hostId: 'local', agentId: 'local-root', agentName: 'Primary',
  agentColor: '#6366f1', projectName: 'Demo', cwd: null, gitBranch: 'main', model: null,
  provider: null, preview: '', status: 'idle', pinned: true, archived: false,
  createdAt: 1, updatedAt: 1, messageCount: 2, source: 'local',
}));

const figures = (context: SessionMetrics['context']): SessionMetrics => ({
  bridgeAvailable: true, source: context ? 'last_turn' : 'stored', tokenScope: 'turn', capturedAt: null,
  gatewayNow: null, model: null, provider: null, context,
  cache: { warmUntil: null, tier: null, confidence: null, reason: null },
  tokens: { input: null, prompt: null, output: null, cacheRead: null, cacheWrite: null,
    reasoning: null, total: null, apiCalls: null },
});
const USED = { used: 150_000, max: 200_000, estimated: false, maxDefaulted: false, compressions: 0 };
const SAVED = [
  { id: 1, role: 'user', content: 'Plan the demo release' },
  { id: 2, role: 'assistant', content: 'Here is the release plan.' },
];
const history = (over: Partial<ContextHistory> = {}): ContextHistory => ({
  sessionId: 'first', supported: true, reason: null, segments: [], truncated: false, ...over,
});

let app: ReturnType<typeof mount>;

async function settle() {
  for (let i = 0; i < 3; i += 1) {
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
  }
}

const row = (title: string) => [...document.querySelectorAll<HTMLElement>('aside button span.truncate.block')]
  .find((el) => el.textContent?.trim() === title)!.closest<HTMLElement>('[role="presentation"]')!;
const transcript = () => document.querySelector<HTMLElement>('[data-transcript-scroll]')!;
const ring = () => document.querySelector<HTMLElement>('[data-composer] [data-context-ring]')!;
const popover = () => document.querySelector<HTMLElement>('[data-context-popover]');
const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
const menuItem = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  .find((item) => item.textContent?.trim().startsWith('Clear context'));

function openMenu(target = row('First')) {
  target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  flushSync();
}

async function askToClearFromRing() {
  ring().querySelector('button')!.click();
  await settle();
  [...popover()!.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Clear context')!.click();
  await settle();
}

/** What the gateway answers once the context is cleared. */
function gatewayCleared() {
  vi.mocked(ipc.getSessionMessages).mockResolvedValue({ data: [], session_id: 'first' });
  vi.mocked(ipc.getSessionMetrics).mockResolvedValue(figures(null));
  vi.mocked(contextIpc.getSessionContextHistory).mockResolvedValue(
    history({ segments: [{ segmentId: 'first', clearedAt: 1_700_000_500, messages: SAVED }] }),
  );
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions, errors: [] });
  vi.mocked(ipc.getSession).mockImplementation(async (_, id) => sessions.find((s) => s.id === id)!);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listenRunEvents).mockResolvedValue(() => {});
  vi.mocked(ipc.subscribeRunEvents).mockResolvedValue(undefined);
  vi.mocked(ipc.getSessionMessages).mockResolvedValue({ data: SAVED, session_id: 'first' });
  vi.mocked(ipc.getSessionMetrics).mockResolvedValue(figures(USED));
  vi.mocked(contextIpc.getSessionContextHistory).mockResolvedValue(history());
  vi.mocked(contextIpc.clearSessionContext).mockResolvedValue(undefined);
  app = mount(App, { target: document.body });
  await settle();
  row('First').querySelector('button')!.click();
  await settle();
});

afterEach(async () => {
  await unmount(app);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('shows in the composer the figure the status bar shows, from the one read of it', async () => {
  expect(ring().dataset.tone).toBe('warn');
  expect(ring().querySelector('button')!.getAttribute('aria-label')).toBe(
    'Context window: 75% used, 150k of 200k tokens',
  );
  expect(document.querySelector('footer [data-segment="context"]')!.textContent).toContain('75%');
  expect(ipc.getSessionMetrics).toHaveBeenCalledTimes(1);
});

it('asks first, says what will happen, and does nothing on Cancel', async () => {
  await askToClearFromRing();
  expect(dialog()).not.toBeNull();
  const said = dialog()!.textContent!.replace(/\s+/g, ' ');
  expect(said).toContain('Clear context?');
  expect(said).toContain('“First” continues with an empty context window.');
  expect(said).toContain('earlier messages stay in the transcript');
  expect(said).toContain('no longer sent to the model');
  expect(said).toContain('title, project, agent, model and pin are kept');

  dialog()!.querySelector<HTMLButtonElement>('[data-confirm-cancel]')!.click();
  await settle();
  expect(dialog()).toBeNull();
  expect(contextIpc.clearSessionContext).not.toHaveBeenCalled();
  expect(document.querySelector('[data-context-cleared]')).toBeNull();
  expect(ring().dataset.tone).toBe('warn');
});

it('clears the context, keeps the earlier messages above the divider and empties the ring', async () => {
  await askToClearFromRing();
  gatewayCleared();
  dialog()!.querySelector<HTMLButtonElement>('[data-confirm-accept]')!.click();
  await settle();

  expect(contextIpc.clearSessionContext).toHaveBeenCalledExactlyOnceWith('local-root', 'first');
  const shown = transcript().textContent!.replace(/\s+/g, ' ');
  expect(shown).toContain('Here is the release plan.');
  expect(shown.indexOf('Here is the release plan.')).toBeLessThan(shown.indexOf('Context cleared'));
  expect(document.querySelectorAll('[data-context-cleared]')).toHaveLength(1);

  // Empty, not a stale 75% and not a made-up 0%.
  expect(ring().dataset.tone).toBe('unknown');
  expect(ring().querySelector('.context-ring-arc')).toBeNull();
  expect(document.querySelector('footer [data-segment="context"]')!.textContent).not.toContain('75%');

  // The same session: its row is still the selected one, pinned, under its name.
  expect(document.querySelector('aside .iris-row-selected')!.textContent).toContain('First');
  expect(document.querySelectorAll('aside button span.truncate.block')).toHaveLength(sessions.length);
  expect(document.querySelector('.iris-chat-header')!.textContent).toContain('First');
  expect(ipc.createSession).not.toHaveBeenCalled();
  expect(ipc.forkSession).not.toHaveBeenCalled();
  expect(ipc.patchSession).not.toHaveBeenCalled();
});

it('discards figures that were being read while the context was cleared', async () => {
  row('Second').querySelector('button')!.click();
  await settle();
  vi.setSystemTime(Date.now() + 60_000);
  // Coming back reads the session's figures again; that read is still under way at the clear.
  let deliverOld: (value: SessionMetrics) => void = () => {};
  vi.mocked(ipc.getSessionMetrics).mockImplementationOnce(
    () => new Promise<SessionMetrics>((resolve) => { deliverOld = resolve; }),
  );
  const reads = vi.mocked(ipc.getSessionMetrics).mock.calls.length;
  row('First').querySelector('button')!.click();
  await settle();
  expect(vi.mocked(ipc.getSessionMetrics).mock.calls.length).toBe(reads + 1);
  expect(vi.mocked(ipc.getSessionMetrics).mock.lastCall).toEqual(['local-root', 'first']);

  await askToClearFromRing();
  gatewayCleared();
  dialog()!.querySelector<HTMLButtonElement>('[data-confirm-accept]')!.click();
  await settle();
  deliverOld(figures(USED));
  await settle();

  expect(ring().dataset.tone).toBe('unknown');
  expect(document.querySelector('footer [data-segment="context"]')!.textContent).not.toContain('75%');
});

it('offers Clear context in the session menu of the open session only', async () => {
  openMenu(row('Second'));
  expect(menuItem()).toBeUndefined();
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  flushSync();

  openMenu(row('First'));
  expect(menuItem()).toBeTruthy();
  expect(menuItem()!.getAttribute('aria-disabled')).not.toBe('true');
  menuItem()!.click();
  await settle();
  expect(dialog()!.textContent).toContain('Clear context?');

  gatewayCleared();
  dialog()!.querySelector<HTMLButtonElement>('[data-confirm-accept]')!.click();
  await settle();
  expect(contextIpc.clearSessionContext).toHaveBeenCalledExactlyOnceWith('local-root', 'first');
  expect(document.querySelectorAll('[data-context-cleared]')).toHaveLength(1);
});

it('disables the menu item with the reason when the gateway cannot clear context', async () => {
  vi.mocked(contextIpc.getSessionContextHistory).mockResolvedValue(
    history({ sessionId: 'second', supported: false, reason: 'plugin_missing' }),
  );
  row('Second').querySelector('button')!.click();
  await settle();

  openMenu(row('Second'));
  const item = menuItem()!;
  expect(item.getAttribute('aria-disabled')).toBe('true');
  expect(item.getAttribute('title')).toContain('iris-gateway-bridge');
  item.click();
  await settle();
  expect(dialog()).toBeNull();
  expect(contextIpc.clearSessionContext).not.toHaveBeenCalled();
});

it('reports a refusal by the gateway and leaves the transcript as it was', async () => {
  vi.mocked(contextIpc.clearSessionContext).mockRejectedValue(
    new Error('This session is still working. Wait for the turn to finish, then clear its context.'),
  );
  await askToClearFromRing();
  dialog()!.querySelector<HTMLButtonElement>('[data-confirm-accept]')!.click();
  await settle();

  expect(document.body.textContent).toContain('This session is still working.');
  expect(document.querySelector('[data-context-cleared]')).toBeNull();
  expect(ring().dataset.tone).toBe('warn');
  expect(transcript().textContent).toContain('Here is the release plan.');
});
