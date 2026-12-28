// @vitest-environment jsdom
/** Progressive newest-turns-first mounting in ChatWorkspace inside the mounted app. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import { sendTurn } from './lib/attachmentsIpc';
import * as ipc from './lib/ipc';
import { INITIAL_MIN_TURNS, INTERACTION_DEFER_MS } from './lib/turnWindow';
import type { PersistedMessage, RunStreamPayload, SessionSummary } from './lib/types';

vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/attachmentsIpc', { spy: true });

function makeSession(id: string, title: string): SessionSummary {
  return {
    id,
    title,
    hostId: 'local',
    agentId: 'local-root',
    agentName: 'Primary',
    agentColor: '#6366f1',
    projectName: 'Demo',
    cwd: null,
    gitBranch: 'main',
    model: null,
    provider: null,
    preview: '',
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    messageCount: 200,
    source: 'api_server',
  };
}

function makeDenseMessages(turnCount: number, prefix: string, replySize = 3200): PersistedMessage[] {
  const out: PersistedMessage[] = [];
  const filler = 'alpha beta gamma delta epsilon zeta eta theta '.repeat(Math.ceil(replySize / 46)).slice(0, replySize);
  for (let i = 0; i < turnCount; i += 1) {
    const baseId = i * 2 + 1;
    out.push({ id: baseId, role: 'user', content: `${prefix} question ${i}` });
    out.push({
      id: baseId + 1,
      role: 'assistant',
      content: `## ${prefix} reply ${i}\n\n${filler}`,
    });
  }
  return out;
}

function makeShortMessages(turnCount: number, prefix: string): PersistedMessage[] {
  const out: PersistedMessage[] = [];
  for (let i = 0; i < turnCount; i += 1) {
    const baseId = i * 2 + 1;
    out.push({ id: baseId, role: 'user', content: `${prefix} q${i}` });
    out.push({ id: baseId + 1, role: 'assistant', content: `${prefix} short reply ${i}` });
  }
  return out;
}

const sessions = [
  makeSession('dense', 'Dense Chat'),
  makeSession('short', 'Short Chat'),
  makeSession('other', 'Other Chat'),
];

let app: ReturnType<typeof mount>;
let stream: (event: RunStreamPayload) => void;
const getMessages = vi.mocked(ipc.getSessionMessages);

const rowButton = (title: string) =>
  [...document.querySelectorAll<HTMLElement>('aside button span.truncate.block')]
    .find((el) => el.textContent?.trim() === title)!
    .closest<HTMLButtonElement>('button')!;

const transcript = () => document.querySelector<HTMLElement>('[data-transcript-scroll]')!;
const renderedTurnEls = () => [...document.querySelectorAll<HTMLElement>('[data-turn]')];

async function settleMicrotasks() {
  for (let i = 0; i < 4; i += 1) {
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
  }
}

async function selectChat(title: string) {
  rowButton(title).click();
  await settleMicrotasks();
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions, errors: [] });
  vi.mocked(ipc.getSession).mockImplementation(async (_, id) => sessions.find((s) => s.id === id)!);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listenRunEvents).mockImplementation(async (fn) => {
    stream = fn;
    return () => {};
  });
  vi.mocked(ipc.subscribeRunEvents).mockResolvedValue(undefined);
  vi.mocked(sendTurn).mockResolvedValue({
    runId: 'live-1',
    status: 'running',
    inputText: 'Follow-up',
    images: [],
  });
  vi.mocked(ipc.searchMessages).mockResolvedValue({ supported: true, hits: [] });

  const denseMsgs = makeDenseMessages(40, 'Dense');
  const shortMsgs = makeShortMessages(15, 'Short');
  const otherMsgs = makeShortMessages(3, 'Other');
  getMessages.mockImplementation(async (_aid, sid) => {
    if (sid === 'dense') {
      return {
        session_id: 'dense',
        messages: denseMsgs,
        pagination: { has_more: true, next_cursor: 'cur-older' },
      };
    }
    if (sid === 'short') return { session_id: 'short', messages: shortMsgs };
    return { session_id: 'other', messages: otherMsgs };
  });

  app = mount(App, { target: document.body });
  await settleMicrotasks();
});

afterEach(async () => {
  await unmount(app);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('mounts only the newest turns on frame 1 for a dense chat and backfills all older turns in order', async () => {
  await selectChat('Dense Chat');

  // Holds the win by a deterministic DOM count: without progressive mounting all 40 mount immediately.
  expect(renderedTurnEls().length).toBe(INITIAL_MIN_TURNS);
  expect(transcript().textContent).toContain('Dense reply 39');
  expect(transcript().textContent).not.toContain('Dense reply 0');
  // Older-history bar stays hidden while local loaded turns remain unmounted.
  expect(document.querySelector('[data-older-history-bar]')).toBeNull();

  // Advance frames until backfill completes.
  await vi.advanceTimersByTimeAsync(2000);
  flushSync();

  const allTurns = renderedTurnEls();
  expect(allTurns.length).toBe(40);
  expect(allTurns[0].textContent).toContain('Dense reply 0');
  expect(allTurns[39].textContent).toContain('Dense reply 39');
  expect(document.querySelector('[data-older-history-bar]')).not.toBeNull();
});

it('bypasses progressive mounting completely for typical short chats (<= 20 short turns)', async () => {
  await selectChat('Short Chat');
  // All 15 turns mount immediately on frame 1 without waiting for backfill timers.
  expect(renderedTurnEls().length).toBe(15);
  expect(transcript().textContent).toContain('Short short reply 0');
  expect(transcript().textContent).toContain('Short short reply 14');
});

it('anchors scrollTop by delta scrollHeight during backfill when pinned at bottom and when scrolled up', async () => {
  await selectChat('Dense Chat');
  const scroller = transcript();
  const TURN_HEIGHT = 400;
  Object.defineProperty(scroller, 'clientHeight', { value: 800, configurable: true });
  Object.defineProperty(scroller, 'scrollHeight', {
    get: () => renderedTurnEls().length * TURN_HEIGHT,
    configurable: true,
  });
  // Start pinned at the exact bottom of the initial 3 turns (scrollHeight 1200, clientHeight 800 -> scrollTop 400).
  scroller.scrollTop = 400;

  // Step through the first backfill chunk.
  await vi.advanceTimersByTimeAsync(64);
  flushSync();
  const afterFirstChunk = renderedTurnEls().length;
  expect(afterFirstChunk).toBeGreaterThan(INITIAL_MIN_TURNS);
  expect(afterFirstChunk).toBeLessThan(40);
  // Snapped to the new bottom (scrollHeight).
  expect(scroller.scrollTop).toBe(afterFirstChunk * TURN_HEIGHT);

  // Now simulate the user scrolling up mid-chat (away from both top threshold and bottom).
  const prevCount = renderedTurnEls().length;
  const prevHeight = prevCount * TURN_HEIGHT;
  scroller.scrollTop = 1000;
  scroller.dispatchEvent(new Event('scroll'));
  flushSync();
  // Ensure no eager top-mount ran because scrollTop (1000) > clientHeight (800).
  expect(renderedTurnEls().length).toBe(prevCount);

  // Next idle chunk mounts above the viewport: scrollTop must advance by exact delta scrollHeight.
  await vi.advanceTimersByTimeAsync(48);
  flushSync();
  const nextCount = renderedTurnEls().length;
  expect(nextCount).toBeGreaterThan(prevCount);
  const delta = (nextCount - prevCount) * TURN_HEIGHT;
  expect(scroller.scrollTop).toBe(1000 + delta);
  expect(scroller.scrollHeight - scroller.scrollTop).toBe(prevHeight - 1000);
});

it('flushes all loaded turns synchronously on Ctrl+F without preventing default', async () => {
  await selectChat('Dense Chat');
  expect(renderedTurnEls().length).toBe(INITIAL_MIN_TURNS);

  const scroller = transcript();
  const TURN_HEIGHT = 400;
  Object.defineProperty(scroller, 'clientHeight', { value: 800, configurable: true });
  Object.defineProperty(scroller, 'scrollHeight', {
    get: () => renderedTurnEls().length * TURN_HEIGHT,
    configurable: true,
  });
  scroller.scrollTop = 400;

  const event = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true });
  window.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(false);
  expect(renderedTurnEls().length).toBe(40);
  expect(transcript().textContent).toContain('Dense reply 0');
  expect(scroller.scrollTop).toBe(40 * TURN_HEIGHT);
});

it('flushes all turns immediately when opening a dense chat from a Ctrl+K search jump', async () => {
  vi.mocked(ipc.searchMessages).mockResolvedValue({
    supported: true,
    hits: [
      {
        sessionId: 'dense',
        title: 'Dense Chat',
        snippet: 'Dense >>>question 0<<<',
        role: 'user',
        lastActive: 1,
        archived: false,
        exact: true,
      },
    ],
  });

  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
  flushSync();
  await settleMicrotasks();
  const box = document.querySelector<HTMLInputElement>('[data-search-dialog] input')!;
  box.value = 'question 0';
  box.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  await vi.advanceTimersByTimeAsync(350);
  flushSync();
  await settleMicrotasks();

  const hitRow = document.querySelector<HTMLElement>('[data-search-result="message:local-root:dense"]')!;
  hitRow.click();
  await settleMicrotasks();

  // All 40 turns must be mounted immediately and the oldest message highlighted.
  expect(renderedTurnEls().length).toBe(40);
  const found = document.querySelector<HTMLElement>('[data-message-found]');
  expect(found).not.toBeNull();
  expect(found!.textContent).toContain('Dense question 0');
});

it('mounts older local chunks eagerly on early scroll-up without prematurely fetching a gateway page', async () => {
  await selectChat('Dense Chat');
  expect(renderedTurnEls().length).toBe(INITIAL_MIN_TURNS);
  const callsAfterOpen = getMessages.mock.calls.length;

  const scroller = transcript();
  const TURN_HEIGHT = 400;
  Object.defineProperty(scroller, 'clientHeight', { value: 800, configurable: true });
  Object.defineProperty(scroller, 'scrollHeight', {
    get: () => renderedTurnEls().length * TURN_HEIGHT,
    configurable: true,
  });

  // User scrolls near the top before idle backfill completes.
  scroller.scrollTop = 100;
  scroller.dispatchEvent(new Event('scroll'));
  flushSync();

  expect(renderedTurnEls().length).toBeGreaterThan(INITIAL_MIN_TURNS);
  // ScrollTop jumped forward by the mounted chunk height, keeping reading position anchored.
  expect(scroller.scrollTop).toBeGreaterThan(800);
  // Must NOT call getSessionMessages for older gateway page while local turns remain unmounted.
  expect(getMessages.mock.calls.length).toBe(callsAfterOpen);
});

it('cancels pending backfill cleanly when switching chats mid-backfill and restarts cleanly on return', async () => {
  await selectChat('Dense Chat');
  expect(renderedTurnEls().length).toBe(INITIAL_MIN_TURNS);

  // Switch away mid-backfill before any timer fires.
  await selectChat('Other Chat');
  expect(renderedTurnEls().length).toBe(3);
  expect(transcript().textContent).toContain('Other short reply 2');

  // Let any leaked timers run — must never corrupt Other Chat.
  await vi.advanceTimersByTimeAsync(2000);
  flushSync();
  expect(renderedTurnEls().length).toBe(3);
  expect(transcript().textContent).not.toContain('Dense reply');

  // Returning to Dense Chat starts newest-turns-first again.
  await selectChat('Dense Chat');
  expect(renderedTurnEls().length).toBe(INITIAL_MIN_TURNS);
  expect(transcript().textContent).toContain('Dense reply 39');
});

it('streams a live reply immediately at the bottom without disturbing in-flight backfill', async () => {
  await selectChat('Dense Chat');
  expect(renderedTurnEls().length).toBe(INITIAL_MIN_TURNS);

  const input = document.querySelector('textarea')!;
  input.value = 'Follow-up';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settleMicrotasks();

  // Stream a delta right while backfill is still pending.
  const delta = { event: 'message.delta', delta: 'Streaming answer now', seq: 1 };
  stream({
    kind: 'frame',
    agentId: 'local-root',
    runId: 'live-1',
    error: null,
    frame: { id: '1', event: null, data: JSON.stringify(delta), json: delta },
  });
  // Streamed deltas coalesce once per animation frame (~16 ms); advance one frame.
  await vi.advanceTimersByTimeAsync(20);
  flushSync();

  // Live turn is immediately visible alongside the newest stored turns.
  expect(transcript().textContent).toContain('Streaming answer now');
  expect(renderedTurnEls().length).toBe(INITIAL_MIN_TURNS + 1);

  // Backfill finishes all 40 stored turns + 1 live turn = 41.
  await vi.advanceTimersByTimeAsync(2000);
  flushSync();
  expect(renderedTurnEls().length).toBe(41);
  expect(transcript().textContent).toContain('Dense reply 0');
  expect(transcript().textContent).toContain('Streaming answer now');
});

it('disables native overflow-anchor while backfilling dense chats and restores it after settling', async () => {
  await selectChat('Short Chat');
  expect(transcript().style.overflowAnchor).toBe('');

  await selectChat('Dense Chat');
  expect(renderedTurnEls().length).toBe(INITIAL_MIN_TURNS);
  expect(transcript().style.overflowAnchor).toBe('none');

  // Still disabled after synchronous flush until the paint frame completes.
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
  expect(renderedTurnEls().length).toBe(40);
  expect(transcript().style.overflowAnchor).toBe('none');

  await vi.advanceTimersByTimeAsync(64);
  flushSync();
  expect(transcript().style.overflowAnchor).toBe('');
});

it('ignores its own async programmatic scroll event and never fires premature loadOlderHistory on the boundary chunk', async () => {
  await selectChat('Dense Chat');
  const scroller = transcript();
  Object.defineProperty(scroller, 'clientHeight', { value: 1200, configurable: true });
  Object.defineProperty(scroller, 'scrollHeight', {
    get: () => 1500 + renderedTurnEls().length * 100,
    configurable: true,
  });
  // Scrolled up near the top (unpinned): scrollTop 100, scrollHeight 1800, clientHeight 1200.
  scroller.scrollTop = 100;
  // Let the first backfill chunk run (2 rAFs @ 16ms + 16ms fallback timer = 48ms), before the post-paint rAF clears the expectation.
  const callsAfterOpen = getMessages.mock.calls.length;
  await vi.advanceTimersByTimeAsync(50);
  flushSync();
  const countAfterChunk = renderedTurnEls().length;
  expect(countAfterChunk).toBeGreaterThan(INITIAL_MIN_TURNS);
  expect(countAfterChunk).toBeLessThan(40);
  // Anchored scrollTop (500) is still <= clientHeight (1200); queued scroll event must NOT cascade eager mounts.
  expect(scroller.scrollTop).toBeLessThan(1200);
  scroller.dispatchEvent(new Event('scroll'));
  flushSync();
  expect(renderedTurnEls().length).toBe(countAfterChunk);
  expect(getMessages.mock.calls.length).toBe(callsAfterOpen);

  // Advance until only one chunk of turns remains, then scroll to top to mount the final local chunk.
  while (renderedTurnEls().length < 34) {
    await vi.advanceTimersByTimeAsync(48);
    flushSync();
  }
  expect(renderedTurnEls().length).toBeLessThan(40);
  // Make the last local chunk growth tiny so scrollTop stays <= TOP_LOAD_THRESHOLD_PX (160).
  Object.defineProperty(scroller, 'scrollHeight', { value: 950, configurable: true });
  scroller.scrollTop = 10;
  scroller.dispatchEvent(new Event('scroll'));
  flushSync();
  expect(renderedTurnEls().length).toBe(40);
  // Even though scrollTop stayed <= 160 in the same event, local turns were just mounted: no premature gateway fetch.
  expect(getMessages.mock.calls.length).toBe(callsAfterOpen);

  // A subsequent user scroll at the true top (with all local turns already mounted) DOES fetch older history.
  scroller.scrollTop = 5;
  scroller.dispatchEvent(new Event('scroll'));
  await settleMicrotasks();
  expect(getMessages.mock.calls.length).toBe(callsAfterOpen + 1);
});

it('defers idle backfill during active touch drag, pointer drag, and wheel gestures, then resumes cleanly', async () => {
  await selectChat('Dense Chat');
  const scroller = transcript();
  expect(renderedTurnEls().length).toBe(INITIAL_MIN_TURNS);

  // Touch drag holds backfill paused until finger lifts + cooldown.
  scroller.dispatchEvent(new Event('touchstart'));
  await vi.advanceTimersByTimeAsync(500);
  flushSync();
  expect(renderedTurnEls().length).toBe(INITIAL_MIN_TURNS);

  window.dispatchEvent(new Event('touchend'));
  // Still inside INTERACTION_DEFER_MS cooldown.
  await vi.advanceTimersByTimeAsync(INTERACTION_DEFER_MS - 40);
  flushSync();
  expect(renderedTurnEls().length).toBe(INITIAL_MIN_TURNS);

  // After cooldown, chunk mounts.
  await vi.advanceTimersByTimeAsync(200);
  flushSync();
  const afterTouch = renderedTurnEls().length;
  expect(afterTouch).toBeGreaterThan(INITIAL_MIN_TURNS);
  expect(afterTouch).toBeLessThan(40);

  // Mouse pointerdown (scrollbar/selection drag) pauses until pointerup.
  const pDown = new Event('pointerdown');
  Object.defineProperty(pDown, 'pointerType', { value: 'mouse' });
  scroller.dispatchEvent(pDown);
  await vi.advanceTimersByTimeAsync(500);
  flushSync();
  expect(renderedTurnEls().length).toBe(afterTouch);

  window.dispatchEvent(new Event('pointerup'));
  await vi.advanceTimersByTimeAsync(250);
  flushSync();
  const afterPointer = renderedTurnEls().length;
  expect(afterPointer).toBeGreaterThan(afterTouch);

  // Wheel gesture defers briefly and resumes once quiet.
  scroller.dispatchEvent(new Event('wheel'));
  await vi.advanceTimersByTimeAsync(INTERACTION_DEFER_MS - 40);
  flushSync();
  expect(renderedTurnEls().length).toBe(afterPointer);

  await vi.advanceTimersByTimeAsync(2500);
  flushSync();
  expect(renderedTurnEls().length).toBe(40);
});

it('works with requestIdleCallback undefined (WebKit/Safari fallback) and cancels idle handles when present', async () => {
  // Explicit WebKit/Safari path: requestIdleCallback absent.
  vi.stubGlobal('requestIdleCallback', undefined);
  vi.stubGlobal('cancelIdleCallback', undefined);
  await selectChat('Dense Chat');
  expect(renderedTurnEls().length).toBe(INITIAL_MIN_TURNS);
  await vi.advanceTimersByTimeAsync(2000);
  flushSync();
  expect(renderedTurnEls().length).toBe(40);

  // Switch away and now stub requestIdleCallback + cancelIdleCallback to verify cancellation.
  await selectChat('Other Chat');
  const cancelIdle = vi.fn();
  let nextId = 1;
  const reqIdle = vi.fn(() => nextId++);
  vi.stubGlobal('requestIdleCallback', reqIdle);
  vi.stubGlobal('cancelIdleCallback', cancelIdle);

  await selectChat('Dense Chat');
  // Advance past the two initial animation frames so requestIdleCallback is scheduled.
  await vi.advanceTimersByTimeAsync(64);
  flushSync();
  expect(reqIdle).toHaveBeenCalled();

  // Switch chats mid-idle: cancelIdleCallback must fire cleanly.
  await selectChat('Other Chat');
  expect(cancelIdle).toHaveBeenCalled();
  expect(renderedTurnEls().length).toBe(3);
});

it('flushes on Home, Ctrl+G, transcript Ctrl+A, and beforeprint, and mounts a chunk on PageUp without disturbing composer typing', async () => {
  await selectChat('Dense Chat');
  const input = document.querySelector('textarea')!;
  // Home and Ctrl+A inside the composer must NOT prematurely flush turns.
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true }));
  expect(renderedTurnEls().length).toBe(INITIAL_MIN_TURNS);

  // PageUp outside composer near the top mounts an older chunk synchronously.
  const scroller = transcript();
  Object.defineProperty(scroller, 'clientHeight', { value: 800, configurable: true });
  Object.defineProperty(scroller, 'scrollHeight', {
    get: () => renderedTurnEls().length * 400,
    configurable: true,
  });
  scroller.scrollTop = 200;
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true, cancelable: true }));
  const afterPageUp = renderedTurnEls().length;
  expect(afterPageUp).toBeGreaterThan(INITIAL_MIN_TURNS);
  expect(afterPageUp).toBeLessThan(40);

  // Home outside composer flushes all 40 turns immediately without preventing default.
  const homeEvt = new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true });
  window.dispatchEvent(homeEvt);
  expect(homeEvt.defaultPrevented).toBe(false);
  expect(renderedTurnEls().length).toBe(40);

  // Ctrl+G flushes all turns immediately.
  await selectChat('Other Chat');
  await selectChat('Dense Chat');
  expect(renderedTurnEls().length).toBe(INITIAL_MIN_TURNS);
  const ctrlG = new KeyboardEvent('keydown', { key: 'g', ctrlKey: true, bubbles: true, cancelable: true });
  window.dispatchEvent(ctrlG);
  expect(ctrlG.defaultPrevented).toBe(false);
  expect(renderedTurnEls().length).toBe(40);

  // Ctrl+A inside transcript flushes all turns immediately.
  await selectChat('Other Chat');
  await selectChat('Dense Chat');
  expect(renderedTurnEls().length).toBe(INITIAL_MIN_TURNS);
  renderedTurnEls()[0].dispatchEvent(
    new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true }),
  );
  expect(renderedTurnEls().length).toBe(40);

  // beforeprint flushes all turns immediately.
  await selectChat('Other Chat');
  await selectChat('Dense Chat');
  expect(renderedTurnEls().length).toBe(INITIAL_MIN_TURNS);
  window.dispatchEvent(new Event('beforeprint'));
  expect(renderedTurnEls().length).toBe(40);
});

it('flushes and highlights turn #0 when Ctrl+K jumps within the already-open dense chat mid-backfill', async () => {
  await selectChat('Dense Chat');
  expect(renderedTurnEls().length).toBe(INITIAL_MIN_TURNS);

  vi.mocked(ipc.searchMessages).mockResolvedValue({
    supported: true,
    hits: [
      {
        sessionId: 'dense',
        title: 'Dense Chat',
        snippet: 'Dense >>>question 0<<<',
        role: 'user',
        lastActive: 1,
        archived: false,
        exact: true,
      },
    ],
  });

  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
  flushSync();
  await settleMicrotasks();
  const box = document.querySelector<HTMLInputElement>('[data-search-dialog] input')!;
  box.value = 'question 0';
  box.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  await vi.advanceTimersByTimeAsync(350);
  flushSync();
  await settleMicrotasks();

  document.querySelector<HTMLElement>('[data-search-result="message:local-root:dense"]')!.click();
  await settleMicrotasks();

  expect(renderedTurnEls().length).toBe(40);
  const found = document.querySelector<HTMLElement>('[data-message-found]');
  expect(found).not.toBeNull();
  expect(found!.textContent).toContain('Dense question 0');
});

it('preserves active text selection and handles viewport resize cleanly during backfill', async () => {
  await selectChat('Dense Chat');
  const scroller = transcript();
  let viewportHeight = 800;
  Object.defineProperty(scroller, 'clientHeight', { get: () => viewportHeight, configurable: true });
  Object.defineProperty(scroller, 'scrollHeight', {
    get: () => renderedTurnEls().length * 400,
    configurable: true,
  });
  scroller.scrollTop = 400;

  // Select text inside the newest rendered turn.
  const lastTurn = renderedTurnEls().at(-1)!;
  const walker = document.createTreeWalker(lastTurn, NodeFilter.SHOW_TEXT);
  const textNode = walker.nextNode()!;
  const range = document.createRange();
  range.selectNodeContents(textNode);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  const selectedBefore = sel.toString();
  expect(selectedBefore.length).toBeGreaterThan(0);

  // Resize the pane mid-backfill and let all turns mount.
  viewportHeight = 500;
  window.dispatchEvent(new Event('resize'));
  await vi.advanceTimersByTimeAsync(2500);
  flushSync();

  expect(renderedTurnEls().length).toBe(40);
  expect(sel.toString()).toBe(selectedBefore);
  expect(sel.anchorNode?.isConnected).toBe(true);
  sel.removeAllRanges();
});
