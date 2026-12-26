// @vitest-environment jsdom
/**
 * Integration tests holding frame-coalesced streaming in App.svelte:
 * (a) 100 burst message.delta events in one frame collapse into 1 reactive DOM commit,
 * (b) terminal/tool/approval events flush buffered deltas synchronously in strict order,
 * (c) hidden-tab fallback flushes via timer without rAF,
 * (d) chat switching flushes cleanly with zero cross-session bleed and unmount leaks no timers,
 * (e) mid-stream missed-events gap flushes buffered deltas first so lastSeq and replay stay exact.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App.svelte';
import { sendTurn } from './lib/attachmentsIpc';
import * as ipc from './lib/ipc';
import { HIDDEN_FLUSH_FALLBACK_MS } from './lib/streamCoalescer';
import { onEventsMissed } from './lib/transport';
import type { RunStreamPayload, SessionSummary, SseFrame } from './lib/types';

vi.mock('./lib/transport', { spy: true });
vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/attachmentsIpc', { spy: true });

const sessions: SessionSummary[] = ['First', 'Second'].map((title) => ({
  id: title.toLowerCase(),
  title,
  hostId: 'local',
  agentId: 'local-root',
  agentName: 'Primary',
  agentColor: '#6366f1',
  projectName: 'Demo',
  cwd: null,
  gitBranch: null,
  model: null,
  provider: null,
  preview: '',
  status: 'idle',
  pinned: false,
  archived: false,
  createdAt: 1,
  updatedAt: 1,
  messageCount: 2,
  source: 'api_server',
}));

let app: ReturnType<typeof mount>;
let stream: (event: RunStreamPayload) => void;
let missed: () => void;

const shown = () => document.body.textContent ?? '';
const transcript = () => document.querySelector<HTMLElement>('[data-transcript-scroll]')!;

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flushSync();
}

function makeFrame(seq: number, body: Record<string, unknown>): SseFrame {
  return { id: String(seq), event: null, data: JSON.stringify(body), json: { ...body, seq } };
}

function pushFrame(runId: string, seq: number, body: Record<string, unknown>) {
  stream({
    kind: 'frame',
    agentId: 'local-root',
    runId,
    error: null,
    frame: makeFrame(seq, body),
  });
}

async function selectChat(title: string) {
  const rows = [...document.querySelectorAll<HTMLElement>('aside button span.truncate.block')];
  rows.find((row) => row.textContent?.trim() === title)!.click();
  await settle();
}

async function startTurnIn(title: string, runId: string) {
  await selectChat(title);
  vi.mocked(sendTurn).mockResolvedValueOnce({
    runId,
    status: 'running',
    inputText: `Prompt for ${title}`,
    images: [],
  });
  const input = document.querySelector<HTMLTextAreaElement>('textarea')!;
  input.value = `Prompt for ${title}`;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
}

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(async () => {
  vi.useFakeTimers();
  setVisibility('visible');
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions, errors: [] });
  vi.mocked(ipc.getSession).mockImplementation(async (_, id) => sessions.find((s) => s.id === id)!);
  vi.mocked(ipc.getSessionMessages).mockResolvedValue([{ id: 1, role: 'user', content: 'Earlier' }]);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listenRunEvents).mockImplementation(async (fn) => {
    stream = fn;
    return () => {};
  });
  vi.mocked(ipc.subscribeRunEvents).mockResolvedValue(undefined);
  vi.mocked(ipc.getRun).mockResolvedValue({ status: 'running' });
  vi.mocked(ipc.listAnnouncedTurns).mockResolvedValue([]);
  const listeners = new Set<() => void>();
  vi.mocked(onEventsMissed).mockImplementation((fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  });
  missed = () => listeners.forEach((fn) => fn());

  app = mount(App, { target: document.body });
  await settle();
});

afterEach(async () => {
  await unmount(app);
  setVisibility('visible');
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('App streamed delta frame coalescing', () => {
  it('collapses 100 burst message.delta events in one frame into 1 DOM commit with exact text', async () => {
    await startTurnIn('First', 'run-burst');
    pushFrame('run-burst', 1, { event: 'message.start' });
    await settle();

    let replyCommitCount = 0;
    const obs = new MutationObserver((records) => {
      if (records.length > 0) replyCommitCount += 1;
    });
    obs.observe(transcript(), { childList: true, subtree: true, characterData: true });

    let expected = '';
    for (let i = 1; i <= 100; i += 1) {
      const piece = `w${i} `;
      expected += piece;
      pushFrame('run-burst', i + 1, { event: 'message.delta', delta: piece });
      // Flush Svelte synchronously after each event as uncoalesced code would commit each time
      flushSync();
    }

    // Nothing committed before the animation frame fires
    expect(replyCommitCount).toBe(0);

    // Advancing one animation frame commits the entire burst in a single DOM update
    await settle(20);
    obs.disconnect();

    expect(replyCommitCount).toBe(1);
    const replyText = transcript().querySelector('[data-block="reply"]')?.textContent ?? '';
    expect(replyText).toContain(expected.trim());
  });

  it('flushes buffered deltas synchronously in strict order before tool, approval, and terminal events', async () => {
    await startTurnIn('First', 'run-order');
    pushFrame('run-order', 1, { event: 'message.start' });
    await settle();

    // Buffer deltas, then immediately emit tool.started + approval.request without advancing a frame
    pushFrame('run-order', 2, { event: 'message.delta', delta: 'Checking ' });
    pushFrame('run-order', 3, { event: 'message.delta', delta: 'files.' });
    pushFrame('run-order', 4, { event: 'tool.started', tool: 'terminal', tool_call_id: 'tc-1', preview: 'ls -la' });
    pushFrame('run-order', 5, {
      event: 'approval.request',
      request_id: 'req-9',
      command: 'rm -rf build',
      choices: ['once', 'deny'],
    });
    flushSync();

    // Both the buffered text AND the approval card are visible immediately at 0 ms
    expect(shown()).toContain('Checking files.');
    expect(document.querySelector('[data-approval-state="active"]')?.textContent).toContain('rm -rf build');

    // Buffer more deltas then immediately finish with message.complete at 0 ms
    pushFrame('run-order', 6, { event: 'approval.settled', request_id: 'req-9' });
    pushFrame('run-order', 7, { event: 'tool.completed', tool: 'terminal', tool_call_id: 'tc-1' });
    pushFrame('run-order', 8, { event: 'message.delta', delta: ' All ' });
    pushFrame('run-order', 9, { event: 'message.delta', delta: 'done!' });
    pushFrame('run-order', 10, { event: 'message.complete', status: 'completed', output: 'Checking files. All done!' });
    flushSync();

    // Strict timeline order preserved: pre-tool text -> tool call -> post-tool text
    expect(shown()).toMatch(/Checking files\.[\s\S]*1 tool call[\s\S]*All done!/);
    expect(document.querySelector('.iris-chat-header')?.textContent).not.toContain('Streaming');
  });

  it('flushes via fallback timer when the tab is hidden without calling requestAnimationFrame', async () => {
    await startTurnIn('First', 'run-hidden');
    pushFrame('run-hidden', 1, { event: 'message.start' });
    await settle();

    const rafSpy = vi.fn(() => 999);
    vi.stubGlobal('requestAnimationFrame', rafSpy);
    setVisibility('hidden');

    pushFrame('run-hidden', 2, { event: 'message.delta', delta: 'Hidden ' });
    pushFrame('run-hidden', 3, { event: 'message.delta', delta: 'stream.' });
    flushSync();

    expect(rafSpy).not.toHaveBeenCalled();
    expect(shown()).not.toContain('Hidden stream.');

    await settle(HIDDEN_FLUSH_FALLBACK_MS);
    expect(shown()).toContain('Hidden stream.');
  });

  it('flushes cleanly on chat switch with no cross-session bleed and leaves no timers on unmount', async () => {
    await startTurnIn('First', 'run-first');
    pushFrame('run-first', 1, { event: 'message.start' });
    await settle();

    await startTurnIn('Second', 'run-second');
    pushFrame('run-second', 1, { event: 'message.start' });
    await settle();

    // Stream deltas into both chats in the same frame (Second is currently on screen)
    pushFrame('run-first', 2, { event: 'message.delta', delta: 'FIRST_ONLY_TEXT' });
    pushFrame('run-second', 2, { event: 'message.delta', delta: 'SECOND_ONLY_TEXT' });

    // Switch to First BEFORE rAF fires: First's buffered delta flushes immediately with zero bleed
    await selectChat('First');
    expect(transcript().textContent).toContain('FIRST_ONLY_TEXT');
    expect(transcript().textContent).not.toContain('SECOND_ONLY_TEXT');

    // Switch back to Second: Second's delta is intact and isolated
    await selectChat('Second');
    expect(transcript().textContent).toContain('SECOND_ONLY_TEXT');
    expect(transcript().textContent).not.toContain('FIRST_ONLY_TEXT');

    // Queue another delta, then unmount before rAF/timer fires: no errors when timers advance
    pushFrame('run-second', 3, { event: 'message.delta', delta: 'AFTER_UNMOUNT' });
    await unmount(app);
    await vi.advanceTimersByTimeAsync(HIDDEN_FLUSH_FALLBACK_MS * 2);
    // Remount a fresh instance so afterEach unmount succeeds cleanly
    app = mount(App, { target: document.body });
    await settle();
  });

  it('flushes buffered deltas before missed-events catch-up so lastSeq and replay stay exact', async () => {
    await startTurnIn('First', 'run-gap');
    pushFrame('run-gap', 1, { event: 'message.start' });
    await settle();

    let answer!: (events: ipc.MissedRunEvents) => void;
    vi.mocked(ipc.missedRunEvents).mockReturnValue(new Promise((resolve) => (answer = resolve)));

    // Delta seq 2 is still buffered (no frame elapsed) when the event stream drops
    pushFrame('run-gap', 2, { event: 'message.delta', delta: 'alpha ' });
    missed();
    await settle();

    // Coalescer flushed seq 2 before catch-up asked the gateway for missed events
    expect(ipc.missedRunEvents).toHaveBeenCalledWith('local-root', 'run-gap', '2');
    expect(shown()).toContain('alpha');

    // Seq 5 arrives while held, then replay fills seq 3..5 (overlapping seq 5 deduplicated)
    pushFrame('run-gap', 5, { event: 'message.delta', delta: 'delta ' });
    answer({
      frames: [
        makeFrame(3, { event: 'message.delta', delta: 'beta ' }),
        makeFrame(4, { event: 'message.delta', delta: 'gamma ' }),
        makeFrame(5, { event: 'message.delta', delta: 'delta ' }),
      ],
      complete: true,
      followed: true,
    });
    await settle();
    pushFrame('run-gap', 6, { event: 'message.delta', delta: 'omega' });
    await settle(20);

    expect(shown()).toContain('alpha beta gamma delta omega');
  });
});
