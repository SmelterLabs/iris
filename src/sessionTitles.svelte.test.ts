// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import * as ipc from './lib/ipc';
import { onEventsMissed } from './lib/transport';
import { sendTurn } from './lib/attachmentsIpc';
import { applyLocalStatePatch } from './lib/drafts';
import type { LocalSessionState, RunStreamPayload, SessionSummary, TitleResult } from './lib/types';

vi.mock('./lib/transport', { spy: true });
vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/attachmentsIpc', { spy: true });

let app: ReturnType<typeof mount>;
let row: SessionSummary;
let stream: (event: RunStreamPayload) => void;
let saved: LocalSessionState | undefined;
let turns: number;
let reconnect: () => void;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const result = (title: string | null): TitleResult => ({
  title, outcome: title ? 'ok' : 'unreachable', reason: null, model: null, provider: null,
  inputTokens: null, outputTokens: null,
});

async function drain() {
  await vi.advanceTimersByTimeAsync(0);
  flushSync();
}

async function open() {
  app = mount(App, { target: document.body });
  await drain();
  document.querySelector<HTMLElement>('button span.truncate.block')!.click();
  await drain();
}

async function send(text: string) {
  const input = document.querySelector('textarea')!;
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await drain();
}

async function complete() {
  const json = { event: 'run.completed', output: 'The migration finished.', seq: 1 };
  stream({ kind: 'frame', agentId: row.agentId, runId: String(turns), error: null,
    frame: { event: null, id: '1', data: JSON.stringify(json), json } });
  await drain();
}

function expectTitle(title: string) {
  expect(document.querySelector('h1')?.textContent?.trim()).toBe(title);
  expect(document.querySelector('button span.truncate.block')?.textContent?.trim()).toBe(title);
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  saved = undefined;
  turns = 0;
  row = {
    id: 'demo', hostId: 'local', agentId: 'local-root', agentName: 'Primary', agentColor: '#6366f1',
    title: 'Untitled session', titleOrigin: 'none', preview: '', projectName: 'Demo', cwd: null,
    gitBranch: null, model: null, provider: null, status: 'idle', pinned: true, archived: false,
    createdAt: 100, updatedAt: 100, messageCount: 0, source: 'api_server',
  };
  const listeners = new Set<() => void>();
  vi.mocked(onEventsMissed).mockImplementation((fn) => { listeners.add(fn); return () => listeners.delete(fn); });
  reconnect = () => listeners.forEach((fn) => fn());
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listenRunEvents).mockImplementation(async (fn) => { stream = fn; return () => {}; });
  vi.mocked(ipc.loadLocalSessionState).mockImplementation(async () => saved);
  vi.mocked(ipc.saveLocalSessionState).mockImplementation(async (state) => { saved = state; });
  vi.mocked(ipc.patchLocalSessionState).mockImplementation(async (patch) => {
    saved = applyLocalStatePatch(saved, patch);
    return saved.revision ?? 1;
  });
  vi.mocked(ipc.listAllSessions).mockImplementation(async () => ({ sessions: [{ ...row }], errors: [] }));
  vi.mocked(ipc.getSession).mockImplementation(async () => ({ ...row }));
  vi.mocked(ipc.getSessionMessages).mockImplementation(async () =>
    turns ? [{ id: 1, role: 'user', content: 'hello' }, { id: 2, role: 'assistant', content: 'Done' }] : []);
  vi.mocked(ipc.subscribeRunEvents).mockResolvedValue(undefined);
  vi.mocked(sendTurn).mockImplementation(async (_, request) => {
    row = { ...row, preview: row.preview || request.text, messageCount: row.messageCount + 2 };
    return { runId: String(++turns), status: 'running', inputText: request.text, images: [] };
  });
  vi.mocked(ipc.getTitleCapabilities).mockResolvedValue({
    available: true, bridgeAvailable: true, nativeEnabled: false, nativeModel: false,
  });
  vi.mocked(ipc.generateSessionTitle).mockResolvedValue(result('Reply based replacement'));
  vi.mocked(ipc.patchSession).mockImplementation(async (_, __, patch) => {
    row = { ...row, title: patch.title!, titleOrigin: 'gateway', titleSource: 'user' };
    return { ...row };
  });
});

afterEach(async () => {
  await unmount(app);
  document.body.innerHTML = '';
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each([true, false])('names a greeting once (reply first = %s)', async (replyFirst) => {
  const first = deferred<TitleResult>();
  vi.mocked(ipc.generateSessionTitle).mockReturnValueOnce(first.promise);
  await open();
  await send('hello');
  expect(document.querySelectorAll('[data-title-state="naming"]')).toHaveLength(2);
  if (replyFirst) await complete();
  first.resolve(result('Welcome'));
  await drain();
  if (!replyFirst) await complete();
  expectTitle('Welcome');
  await send('Run the migration');
  await complete();
  expect(turns).toBe(2);
  expectTitle('Welcome');
  expect(ipc.generateSessionTitle).toHaveBeenCalledTimes(1);
  expect(ipc.patchSession).toHaveBeenCalledTimes(1);
});

it('keeps a visible fallback through completion and reload', async () => {
  vi.mocked(ipc.generateSessionTitle).mockResolvedValueOnce(result(null));
  await open();
  await send('check the migration');
  expectTitle('Check the migration');
  await complete();
  expectTitle('Check the migration');
  await unmount(app);
  row = { ...row, title: 'Late automatic name', titleSource: 'llm', titleOrigin: 'gateway' };
  await open();
  expectTitle('Check the migration');
  expect(ipc.generateSessionTitle).toHaveBeenCalledTimes(1);
  expect(ipc.patchSession).not.toHaveBeenCalled();
});

it('accepts a native name while Naming is visible and discards the late request', async () => {
  const first = deferred<TitleResult>();
  vi.mocked(ipc.generateSessionTitle).mockReturnValueOnce(first.promise);
  await open();
  await send('test');
  row = { ...row, title: 'Native title', titleOrigin: 'gateway', titleSource: 'llm' };
  await vi.advanceTimersByTimeAsync(1200);
  expectTitle('Native title');
  row = { ...row, title: 'Post reply title', messageCount: 8 };
  await complete();
  first.resolve(result('Slow model'));
  await drain();
  expectTitle('Native title');
  expect(document.body.textContent).toContain('8 msgs');
  expect(ipc.patchSession).not.toHaveBeenCalled();
});

const noBridge = { available: false, bridgeAvailable: false, nativeEnabled: null, nativeModel: null };

it.each([
  ['investigate slow startup when loading a large project after an upgrade',
    'investigate slow startup when loading a large…', 'Project startup performance'],
  ['hello', 'hello', 'Welcome'],
  ['hello', 'Friendly greeting', 'Opening conversation'],
  ['hello', 'Friendly greeting #2', 'Opening conversation #2'],
  ['hello', 'hello #2', 'Welcome'],
  ['investigate slow startup when loading a large project after an upgrade',
    'investigate slow startup when loading a large… #12', 'Project startup performance'],
  ['Review issue #42', 'Review issue #42', 'Issue triage #42'],
])('waits for the first name after an unmarked native placeholder (case %#)', async (prompt, cut, name) => {
  vi.mocked(ipc.getTitleCapabilities).mockResolvedValue(noBridge);
  await open();
  await send(prompt);
  row = { ...row, title: cut, titleOrigin: 'gateway', titleSource: null };
  await vi.advanceTimersByTimeAsync(1200);
  await complete();
  expect(document.querySelectorAll('[data-title-state="naming"]')).toHaveLength(2);
  row = { ...row, title: name };
  await vi.advanceTimersByTimeAsync(1300);
  expectTitle(name);
  await unmount(app);
  row = { ...row, title: 'Later automatic change' };
  await open();
  expectTitle(name);
  expect(ipc.generateSessionTitle).not.toHaveBeenCalled();
  expect(ipc.patchSession).not.toHaveBeenCalled();
});

it.each(['llm', 'user'] as const)('trusts an explicit %s source even for a prompt echo', async (titleSource) => {
  const first = deferred<TitleResult>();
  vi.mocked(ipc.generateSessionTitle).mockReturnValueOnce(first.promise);
  await open();
  await send('Review invoices');
  row = { ...row, title: 'Review invoices', titleOrigin: 'gateway', titleSource };
  await complete();
  expectTitle('Review invoices');
  first.resolve(result('Slow model'));
  await drain();
  expectTitle('Review invoices');
  expect(ipc.patchSession).not.toHaveBeenCalled();
});

it.each(['hello', 'Friendly greeting #2'])('uses the fallback if "%s" never improves', async (title) => {
  vi.mocked(ipc.getTitleCapabilities).mockResolvedValue(noBridge);
  await open();
  await send('hello');
  row = { ...row, title, titleOrigin: 'gateway' };
  await vi.advanceTimersByTimeAsync(20_000);
  expectTitle('Hello');
  row = { ...row, title: 'Late model result' };
  await complete();
  expectTitle('Hello');
  expect(ipc.patchSession).not.toHaveBeenCalled();
});

it.each(['Welcome', null])('a stale Regenerate action preserves the first result (%s)', async (title) => {
  const first = deferred<TitleResult>();
  vi.mocked(ipc.generateSessionTitle).mockReturnValueOnce(first.promise).mockResolvedValue(result(null));
  await open();
  // The menu holds the row as it was when opened, before the send was accepted.
  document.querySelector<HTMLButtonElement>('[aria-label="Session actions"]')!.click();
  await drain();
  const regenerate = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    .find((button) => button.textContent?.includes('Regenerate title'))!;
  // The open menu owns the keyboard, so this message goes out through the Send button.
  const input = document.querySelector('textarea')!;
  input.value = 'hello';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  Array.from(document.querySelectorAll<HTMLButtonElement>('button'))
    .find((button) => button.textContent?.trim() === 'Send')!.click();
  await drain();
  expect(document.querySelectorAll('[data-title-state="naming"]')).toHaveLength(2);
  expect(regenerate.isConnected).toBe(true);
  regenerate.click();
  await drain();
  first.resolve(result(title));
  await vi.advanceTimersByTimeAsync(21_000);
  expectTitle(title ?? 'Hello');
  expect(ipc.generateSessionTitle).toHaveBeenCalledTimes(1);
  expect(ipc.patchSession).toHaveBeenCalledTimes(title ? 1 : 0);
});

it('keeps an existing preview through list replacement, then accepts a rename elsewhere', async () => {
  row = { ...row, preview: 'fix deploy', titleOrigin: 'preview', messageCount: 2 };
  await open();
  expectTitle('Fix deploy');
  row = { ...row, title: 'Automatic', titleOrigin: 'gateway', titleSource: 'llm' };
  reconnect();
  await drain();
  expectTitle('Fix deploy');
  row = { ...row, title: 'Chosen elsewhere', titleSource: 'user' };
  reconnect();
  await drain();
  expectTitle('Chosen elsewhere');
  expect(ipc.generateSessionTitle).not.toHaveBeenCalled();
  expect(ipc.patchSession).not.toHaveBeenCalled();
});

it('checks the gateway again before writing a late title', async () => {
  const first = deferred<TitleResult>();
  vi.mocked(ipc.generateSessionTitle).mockReturnValueOnce(first.promise);
  await open();
  await send('hello');
  await complete();
  row = { ...row, titleOrigin: 'gateway', titleSource: 'user', title: 'Chosen elsewhere' };
  first.resolve(result('Slow model'));
  await drain();
  expectTitle('Chosen elsewhere');
  expect(ipc.patchSession).not.toHaveBeenCalled();
});

it('honors /title during naming, then explicit regeneration and sidebar Rename', async () => {
  const first = deferred<TitleResult>();
  vi.mocked(ipc.generateSessionTitle).mockReturnValueOnce(first.promise);
  await open();
  await send('hello');
  await send('/title Project plan');
  first.resolve(result('Slow model'));
  await complete();
  expectTitle('Project plan');
  expect(ipc.patchSession).toHaveBeenCalledTimes(1);

  async function menu(action: string) {
    document.querySelector<HTMLButtonElement>('[aria-label="Session actions"]')!.click();
    await drain();
    Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find((button) => button.textContent?.includes(action))!.click();
    await drain();
  }
  await menu('Regenerate title');
  expectTitle('Reply based replacement');
  vi.mocked(ipc.generateSessionTitle).mockResolvedValueOnce(result(null));
  await menu('Regenerate title');
  expectTitle('Reply based replacement');
  await menu('Rename');
  const input = document.querySelector<HTMLInputElement>('[aria-label="Session title"]')!;
  input.value = 'Hand picked';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await drain();
  expectTitle('Hand picked');
  expect(ipc.patchSession).toHaveBeenCalledTimes(3);
});

it('leaves auto-naming off even across a reconnect and a second turn', async () => {
  const bootstrap = await ipc.getAppBootstrap();
  bootstrap.config.ui.newSessionDefaults = {
    autoName: false, namingModel: null, agentId: null, projectId: null, hostId: null,
  };
  vi.mocked(ipc.getAppBootstrap).mockResolvedValueOnce(bootstrap);
  await open();
  await send('hello');
  row = { ...row, titleOrigin: 'gateway', titleSource: 'derived', title: 'hello…' };
  await complete();
  reconnect();
  await drain();
  await send('continue');
  await complete();
  expectTitle('Hello');
  expect(ipc.generateSessionTitle).not.toHaveBeenCalled();
  expect(ipc.patchSession).not.toHaveBeenCalled();
});

it('remembers an opened gateway title when the next launch sees a different automatic name', async () => {
  row = { ...row, titleOrigin: 'gateway', titleSource: 'llm', title: 'Release plan', messageCount: 2 };
  await open();
  expectTitle('Release plan');
  await unmount(app);
  row = { ...row, title: 'After release', messageCount: 5 };
  await open();
  expectTitle('Release plan');
  expect(document.body.textContent).toContain('5 msgs');
  expect(ipc.patchSession).not.toHaveBeenCalled();
});

it('orders a manual rename after an automatic PATCH already in flight', async () => {
  const write = deferred<SessionSummary>();
  vi.mocked(ipc.patchSession).mockReturnValueOnce(write.promise);
  await open();
  await send('hello');
  expect(ipc.patchSession).toHaveBeenCalledTimes(1);
  await send('/title Chosen name');
  expect(ipc.patchSession).toHaveBeenCalledTimes(1);
  row = { ...row, titleOrigin: 'gateway', titleSource: 'user', title: 'First name' };
  write.resolve(row);
  await drain();
  await complete();
  expectTitle('Chosen name');
  expect(row.title).toBe('Chosen name');
});

it('never resumes an interrupted request after reload', async () => {
  const slow = deferred<TitleResult>();
  vi.mocked(ipc.generateSessionTitle).mockReturnValueOnce(slow.promise);
  await open();
  await send('hello');
  await complete();
  await unmount(app);
  await open();
  expectTitle('Hello');
  slow.resolve(result('Old response'));
  reconnect();
  await drain();
  expectTitle('Hello');
  expect(ipc.generateSessionTitle).toHaveBeenCalledTimes(1);
  expect(ipc.patchSession).not.toHaveBeenCalled();
});

it('gives an older unnamed session its first name from user text alone', async () => {
  row = { ...row, messageCount: 4 };
  vi.mocked(ipc.getSessionMessages).mockResolvedValue({ data: [
    { id: 1, role: 'user', content: 'hello' },
    { id: 2, role: 'assistant', content: 'Reply' },
    { id: 3, role: 'user', content: 'Another turn' },
  ] });
  vi.mocked(ipc.generateSessionTitle).mockResolvedValue(result('First greeting'));
  await open();
  expectTitle('First greeting');
  expect(ipc.generateSessionTitle).toHaveBeenCalledTimes(1);
  expect(vi.mocked(ipc.generateSessionTitle).mock.calls[0][1].messages).toEqual([
    { role: 'user', text: 'hello' },
  ]);
});

it('keeps a newer rename through overlapping completion and reconnect reads', async () => {
  row = { ...row, titleOrigin: 'gateway', titleSource: 'user', title: 'Original', messageCount: 2 };
  await open();
  await send('next');
  const stale = { ...row, messageCount: 11 };
  const summary = deferred<SessionSummary>();
  const list = deferred<Awaited<ReturnType<typeof ipc.listAllSessions>>>();
  vi.mocked(ipc.getSession).mockReturnValueOnce(summary.promise);
  vi.mocked(ipc.listAllSessions).mockReturnValueOnce(list.promise);
  await complete();
  reconnect();
  await drain();
  await send('/title New name');
  expectTitle('New name');
  reconnect();
  await drain();
  list.resolve({ sessions: [stale], errors: [] });
  await drain();
  expectTitle('New name');
  summary.resolve(stale);
  await drain();
  expectTitle('New name');
  expect(document.body.textContent).toContain('11 msgs');
  expect(ipc.generateSessionTitle).not.toHaveBeenCalled();
});

it('does not try a numbered variant once an external rename wins a conflict', async () => {
  vi.mocked(ipc.patchSession).mockImplementationOnce(async () => {
    row = { ...row, title: 'From another client', titleOrigin: 'gateway', titleSource: 'user' };
    throw new Error('HTTP 400 invalid_title');
  });
  await open();
  await send('hello');
  await complete();
  expectTitle('From another client');
  expect(ipc.patchSession).toHaveBeenCalledTimes(1);
});

it('never re-enters Naming after timeout, even with an unmarked gateway update', async () => {
  const slow = deferred<TitleResult>();
  vi.mocked(ipc.generateSessionTitle).mockReturnValueOnce(slow.promise);
  await open();
  await send('fix deploy');
  await vi.advanceTimersByTimeAsync(21_000);
  expectTitle('Fix deploy');
  row = { ...row, title: 'Updated title', titleOrigin: 'gateway', titleSource: null };
  await complete();
  slow.resolve(result('Too late'));
  await drain();
  expectTitle('Fix deploy');
  expect(ipc.generateSessionTitle).toHaveBeenCalledTimes(1);
  expect(ipc.patchSession).not.toHaveBeenCalled();
});
