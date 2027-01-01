// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import { sendTurn } from './lib/attachmentsIpc';
import * as ipc from './lib/ipc';
import type { RunStreamPayload, SessionSummary } from './lib/types';

vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/attachmentsIpc', { spy: true });

const sessions: SessionSummary[] = ['First', 'Second'].map((title) => ({
  id: title.toLowerCase(), title, hostId: 'local', agentId: 'local-root', agentName: 'Primary',
  agentColor: '#6366f1', projectName: 'Demo', cwd: null, gitBranch: null, model: null,
  provider: null, preview: '', status: 'idle', pinned: false, archived: false,
  createdAt: 1, updatedAt: 1, messageCount: 2, source: 'api_server',
}));

let app: ReturnType<typeof mount>;
let stream: (event: RunStreamPayload) => void;
const query = (selector: string) => document.querySelector<HTMLElement>(selector)!;
/** Null while the bar has no count to show. */
const tokens = () =>
  document.querySelector('footer [data-segment="turn-tokens"] [aria-hidden]')?.textContent ?? null;

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  flushSync();
}

async function select(title: string) {
  const rows = Array.from(document.querySelectorAll<HTMLElement>('aside button span.truncate.block'));
  rows.find((row) => row.textContent?.trim() === title)!.click();
  await settle();
}

async function startTurn() {
  app = mount(App, { target: document.body });
  await settle();
  await select('First');
  const input = document.querySelector('textarea')!;
  input.value = 'Continue';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  // The existing recovery path can deliver a usage report before completion.
  stream({ kind: 'closed', agentId: 'local-root', runId: 'reply', error: null, frame: null });
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions, errors: [] });
  vi.mocked(ipc.getSession).mockImplementation(async (_, id) => sessions.find((s) => s.id === id)!);
  vi.mocked(ipc.getSessionMessages).mockResolvedValue([{ id: 1, role: 'user', content: 'Continue' }]);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listenRunEvents).mockImplementation(async (fn) => { stream = fn; return () => {}; });
  vi.mocked(ipc.subscribeRunEvents).mockResolvedValue(undefined);
  vi.mocked(sendTurn).mockResolvedValue({ runId: 'reply', status: 'running', inputText: 'Continue', images: [] });
  vi.mocked(ipc.getRun).mockResolvedValue({
    status: 'running', usage: { input_tokens: 12432, output_tokens: 5, cache_read_tokens: 2010 },
  });
  vi.mocked(ipc.getSessionMetrics).mockResolvedValue({
    bridgeAvailable: true, source: 'stored', tokenScope: 'session', capturedAt: null, gatewayNow: null,
    model: null, provider: null, context: null,
    cache: { warmUntil: null, tier: null, confidence: null, reason: null },
    tokens: { input: 90000, prompt: null, output: 8000, cacheRead: 50000, cacheWrite: null,
      reasoning: null, total: null, apiCalls: null },
  });
});

afterEach(async () => {
  await unmount(app);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('follows the selected chat through live usage, a background completion and a return', async () => {
  await startTurn();
  expect(tokens()).toBe('12.4k in · 5 out');
  const trigger = query('[data-segment="turn-tokens"]');
  trigger.focus();
  flushSync();
  const tip = document.getElementById(trigger.getAttribute('aria-describedby')!)!;
  expect(tip.getAttribute('role')).toBe('tooltip');
  expect(tip.hidden).toBe(false);
  expect(tip.textContent).toContain('Input: 12,432');
  expect(tip.textContent).toContain('Cache read: 2,010');
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  flushSync();
  expect(tip.hidden).toBe(true);

  await select('Second');
  expect(tokens()).toBeNull();
  const json = { event: 'run.completed', output: 'Done', seq: 1,
    usage: { input_tokens: 12432, output_tokens: 830 } };
  stream({ kind: 'frame', agentId: 'local-root', runId: 'reply', error: null,
    frame: { id: '1', event: null, data: JSON.stringify(json), json } });
  await settle();
  expect(tokens()).toBeNull();
  await select('First');
  expect(tokens()).toBe('12.4k in · 830 out');
  expect(query('[role="tooltip"]').textContent).toContain('Last reported turn');
});

it('keeps turn usage out of the header even with the bar disabled', async () => {
  const preview = await vi.importActual<typeof ipc>('./lib/ipc');
  const data = await preview.getAppBootstrap();
  data.config.ui.statusBarVisible = false;
  vi.mocked(ipc.getAppBootstrap).mockResolvedValue(data);
  await startTurn();
  expect(ipc.getRun).toHaveBeenCalled();
  expect(query('footer[aria-label="Status bar"]')).toBeNull();
  expect(document.body.textContent).not.toContain('12.4k in');
});

it('captures lastRate on completion and preserves it across session switches and history reloads', async () => {
  const rateText = () => document.querySelector('footer [data-segment="rate"] span[aria-hidden]')?.textContent ?? null;
  const rateTip = () => query('footer [data-segment="rate"]').getAttribute('title') ?? '';

  app = mount(App, { target: document.body });
  await settle();
  await select('First');
  expect(rateText()).toBeNull();

  const input = document.querySelector('textarea')!;
  input.value = 'Run checks';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();

  // Native WS flow: message.start -> 5s active model time -> non-streamed message.complete (300 output tokens).
  const startJson = { event: 'message.start', seq: 1 };
  stream({
    kind: 'frame',
    agentId: 'local-root',
    runId: 'reply',
    error: null,
    frame: { id: '1', event: null, data: JSON.stringify(startJson), json: startJson },
  });
  await vi.advanceTimersByTimeAsync(5000);
  const doneJson = {
    event: 'message.complete',
    status: 'completed',
    output: 'All checks passed.',
    seq: 2,
    usage: { input_tokens: 1200, output_tokens: 300 },
  };
  stream({
    kind: 'frame',
    agentId: 'local-root',
    runId: 'reply',
    error: null,
    frame: { id: '2', event: null, data: JSON.stringify(doneJson), json: doneJson },
  });
  await settle();

  expect(rateText()).toBe('~60 t/s');
  expect(rateTip()).toContain('300 output tokens in 5.0s of model time (tool and wait time excluded).');

  // Second has no rate yet, so the bar shows none; switching back to First preserves First's rate.
  await select('Second');
  expect(rateText()).toBeNull();
  await select('First');
  expect(rateText()).toBe('~60 t/s');
});

it('rejects a previous turn bridge snapshot in the rate fallback and accepts only a newer snapshot', async () => {
  const rateText = () => document.querySelector('footer [data-segment="rate"] span[aria-hidden]')?.textContent ?? null;
  const rateTip = () => query('footer [data-segment="rate"]').getAttribute('title') ?? '';

  // Fix fake clock to a known epoch so gateway seconds and local ms align cleanly.
  vi.setSystemTime(new Date('2026-12-16T12:00:00.000Z'));
  const t0Sec = Date.now() / 1000;

  let metricsResponse = {
    bridgeAvailable: true,
    source: 'last_turn' as const,
    tokenScope: 'turn' as const,
    capturedAt: t0Sec - 2,
    gatewayNow: t0Sec,
    model: 'demo',
    provider: 'test',
    context: null,
    cache: { warmUntil: null, tier: null, confidence: null, reason: null },
    tokens: {
      input: 500,
      prompt: 500,
      output: 900,
      cacheRead: null,
      cacheWrite: null,
      reasoning: null,
      total: 1400,
      apiCalls: 1,
    },
  };
  vi.mocked(ipc.getSessionMetrics).mockImplementation(async () => ({
    ...metricsResponse,
    gatewayNow: Date.now() / 1000,
  }));

  app = mount(App, { target: document.body });
  await settle();
  await select('First');

  // Turn B starts 2 seconds after Turn A's bridge snapshot and finishes 3 seconds later with NO stream usage.
  const input = document.querySelector('textarea')!;
  input.value = 'Second prompt';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();

  const startJson = { event: 'message.start', seq: 1 };
  stream({
    kind: 'frame',
    agentId: 'local-root',
    runId: 'reply',
    error: null,
    frame: { id: '1', event: null, data: JSON.stringify(startJson), json: startJson },
  });
  await vi.advanceTimersByTimeAsync(3000);
  const doneJson = {
    event: 'message.complete',
    status: 'completed',
    output: 'Done without stream usage.',
    seq: 2,
  };
  stream({
    kind: 'frame',
    agentId: 'local-root',
    runId: 'reply',
    error: null,
    frame: { id: '2', event: null, data: JSON.stringify(doneJson), json: doneJson },
  });
  await settle();

  // Bridge still returned Turn A's snapshot (captured 2s before Turn B started): MUST NOT apply Turn A's 900 tokens.
  expect(rateText()).toBeNull();

  // Now simulate a fresh Turn C completing after 4s where the bridge DOES record a new snapshot for Turn C.
  vi.mocked(sendTurn).mockResolvedValueOnce({
    runId: 'reply-2',
    status: 'running',
    inputText: 'Third prompt',
    images: [],
  });
  input.value = 'Third prompt';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();

  const start2 = { event: 'message.start', seq: 1 };
  stream({
    kind: 'frame',
    agentId: 'local-root',
    runId: 'reply-2',
    error: null,
    frame: { id: '1', event: null, data: JSON.stringify(start2), json: start2 },
  });
  await vi.advanceTimersByTimeAsync(4000);
  metricsResponse = {
    ...metricsResponse,
    capturedAt: Date.now() / 1000,
    tokens: { ...metricsResponse.tokens, output: 200 },
  };
  const done2 = {
    event: 'message.complete',
    status: 'completed',
    output: 'Done with fresh bridge metrics.',
    seq: 2,
  };
  stream({
    kind: 'frame',
    agentId: 'local-root',
    runId: 'reply-2',
    error: null,
    frame: { id: '2', event: null, data: JSON.stringify(done2), json: done2 },
  });
  await settle();

  expect(rateText()).toBe('~50 t/s');
  expect(rateTip()).toContain('200 output tokens in 4.0s of model time (tool and wait time excluded).');
});
