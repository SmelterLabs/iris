// @vitest-environment jsdom
/** The search over the window (Ctrl+K) in the mounted app. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import * as ipc from './lib/ipc';
import type { AppBootstrap, MessageSearchResult, SessionSummary } from './lib/types';

vi.mock('./lib/ipc', { spy: true });

const session = (id: string, title: string): SessionSummary => ({
  id, title, hostId: 'local', agentId: 'local-root', agentName: 'Primary', agentColor: '#6366f1',
  projectName: 'Demo', cwd: null, gitBranch: null, model: null, provider: null, preview: '',
  status: 'idle', pinned: false, archived: false, createdAt: 1, updatedAt: 1, messageCount: 2, source: 'local',
});
const listed = [session('first', 'First'), session('second', 'Second')];
const old = session('old', 'Theme work');

let app: ReturnType<typeof mount>;
const query = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector);
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const box = () => query<HTMLInputElement>('[data-search-dialog] input')!;
const rows = () => all('[data-search-result]').map((el) => el.dataset.searchResult);

async function settle(ms = 0) {
  for (let i = 0; i < 6; i += 1) {
    await vi.advanceTimersByTimeAsync(i === 0 ? ms : 0);
    flushSync();
  }
}

function press(key: string, init: KeyboardEventInit = {}, on: EventTarget = document.activeElement ?? window) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  on.dispatchEvent(event);
  flushSync();
  return event;
}

async function type(words: string) {
  box().value = words;
  box().dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  await settle(300);
}

const answer = (result: Partial<MessageSearchResult>) =>
  vi.mocked(ipc.searchMessages).mockResolvedValue({ supported: true, hits: [], ...result });

const flashHit = {
  sessionId: 'old', title: 'Theme work', snippet: 'a **>>>white** flash<<< on load', role: 'assistant',
  lastActive: 1, archived: false, exact: true,
};

let bootstrap: AppBootstrap;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  // A chat taller than the window, so nothing is read just to fill it.
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(5000);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500);
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions: listed, errors: [] });
  vi.mocked(ipc.getSession).mockImplementation(async (_, id) => [...listed, old].find((s) => s.id === id)!);
  vi.mocked(ipc.getSessionMessages).mockResolvedValue([{ id: 1, role: 'user', content: 'Continue' }]);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  answer({});
  app = mount(App, { target: document.body });
  await settle();
  bootstrap = (await vi.mocked(ipc.getAppBootstrap).mock.results[0].value) as AppBootstrap;
});

afterEach(async () => {
  await unmount(app);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('opens over the window with Ctrl+K, takes the focus and gives it back on Escape', async () => {
  const before = query<HTMLInputElement>('input[aria-label="Search sessions"]')!;
  before.focus();
  expect(press('k', { ctrlKey: true }).defaultPrevented).toBe(true);
  await settle();
  expect(document.activeElement).toBe(box());
  press('Escape');
  await settle();
  expect(query('[data-search-dialog]')).toBeNull();
  expect(document.activeElement).toBe(before);
});

it('finds chats by name, settings and actions, and opens a chat with Enter', async () => {
  press('k', { ctrlKey: true });
  await type('second');
  expect(rows()).toContain('chat:local-root:second');
  press('Enter');
  await settle();
  expect(query('[data-search-dialog]')).toBeNull();
  expect(query('[data-chat-header]')!.textContent).toContain('Second');

  press('k', { ctrlKey: true });
  await vi.dynamicImportSettled();
  await type('chat width');
  expect(rows()).toEqual(expect.arrayContaining(['action:app.cycleChatWidth', 'setting:appearance:Chat width']));
});

it('opens a setting on its page and marks it', async () => {
  press('k', { ctrlKey: true });
  await vi.dynamicImportSettled();
  await type('menu transparency');
  press('Enter');
  await settle();
  await vi.dynamicImportSettled();
  await settle();
  expect(query('.iris-settings-surface h1')!.textContent).toBe('Appearance');
  expect(query('[data-setting-found]')!.textContent).toContain('Menu transparency');
});

it('finds the Status page on a phone, in place of the settings of a status bar it does not have', async () => {
  const width = window.innerWidth;
  const setWidth = (value: number) => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value });
    window.dispatchEvent(new Event('resize'));
    flushSync();
  };
  const settings = () => rows().filter((key) => /^(page|setting):/.test(key ?? ''));
  try {
    press('k', { ctrlKey: true });
    await vi.dynamicImportSettled();
    await type('gpu');
    expect(settings()).toContain('setting:appearance:Status bar GPU status');
    expect(settings()).not.toContain('page:status');

    setWidth(384);
    expect(settings()).toContain('page:status');
    expect(settings()).not.toContain('setting:appearance:Status bar GPU status');

    query('[data-search-result="page:status"]')!.click();
    await settle();
    await vi.dynamicImportSettled();
    await settle();
    expect(query('.iris-settings-surface h1')!.textContent).toBe('Status');
  } finally {
    setWidth(width);
  }
});

it('finds a line in an old reply, reads back to it and shows that message', async () => {
  answer({ hits: [flashHit] });
  const page = (first: number, rows: object[], cursor: string | null) => ({
    messages: rows.map((row, i) => ({ id: first + i, role: i % 2 ? 'assistant' : 'user', ...row })),
    session_id: 'old',
    pagination: { has_more: cursor !== null, next_cursor: cursor },
  });
  vi.mocked(ipc.getSessionMessages).mockImplementation(async (_a, _s, _l, _o, cursor) =>
    cursor === 'c1' ? page(20, [{ content: 'Middle' }, { content: 'Nothing' }], 'c2')
    : cursor === 'c2' ? page(10, [{ content: 'Why?' }, { content: 'There is a **white** flash on load.' }], 'c3')
    : page(30, [{ content: 'Newest' }, { content: 'Done' }], 'c1'),
  );
  press('k', { ctrlKey: true });
  await type('white flash');
  const row = query('[data-search-result="message:local-root:old"]')!;
  expect(row.textContent).toContain('Theme work');
  expect(row.textContent).toContain('Primary: a white flash on load');
  expect(row.querySelector('mark')!.textContent).toBe('white flash');
  row.click();
  await settle(10);

  expect(query('[data-chat-header]')!.textContent).toContain('Theme work');
  const found = query('[data-message-found]')!;
  expect(found.dataset.blockId).toBe('m11');
  // Everything between the newest page and the message is there too, and no more was read.
  expect(all('[data-block-id]').map((el) => el.dataset.blockId)).toEqual(['m10', 'm11', 'm20', 'm21', 'm30', 'm31']);
  expect(vi.mocked(ipc.getSessionMessages).mock.calls.some((call) => call[4] === 'c3')).toBe(false);

  // The chat is older than the list reaches; a refresh does not close it.
  press('r', { ctrlKey: true }, window);
  await settle();
  expect(query('[data-chat-header]')?.textContent).toContain('Theme work');
});

it('says so when the message is not in the chat any more', async () => {
  answer({ hits: [flashHit] });
  press('k', { ctrlKey: true });
  await type('white flash');
  press('Enter');
  await settle(10);
  expect(document.body.textContent).toContain('could not be found in this chat');
});

it('names a machine that could not be searched instead of showing nothing', async () => {
  answer({ supported: false });
  press('k', { ctrlKey: true });
  await type('zebra');
  const host = bootstrap.config.hosts[0].name;
  expect(query('[data-search-note]')!.textContent).toContain(`Messages on ${host} were not searched`);

  vi.mocked(ipc.searchMessages).mockRejectedValue(new Error('The gateway is offline.'));
  await type('zebras');
  expect(query('[data-search-note]')!.textContent).toContain('The gateway is offline.');
});

/** A mouse press as a browser handles it: the focus leaves unless the press is cancelled. */
function mouseDown(el: HTMLElement): boolean {
  const kept = !el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  if (!kept && el !== document.activeElement) (document.activeElement as HTMLElement).blur();
  return kept;
}

it('keeps the keyboard when a heading, a notice or the empty text is clicked', async () => {
  answer({ supported: false });
  press(',', { ctrlKey: true });
  await vi.dynamicImportSettled();
  await settle();
  press('k', { ctrlKey: true });
  await settle();
  mouseDown(query('[id^="search-group-"]')!);
  const selected = () => query('[data-search-dialog] [aria-selected="true"]')!.dataset.searchResult;
  const first = selected();
  press('ArrowDown');
  expect(selected()).not.toBe(first);

  await type('zzqqxx');
  const nothing = all('[data-search-dialog] p').find((el) => el.textContent!.includes('Nothing found'))!;
  for (const el of [nothing, query('[data-search-note]')!]) {
    mouseDown(el);
    expect(document.activeElement).toBe(box());
  }
  // Placing the cursor and selecting text in the input stay with the browser.
  expect(mouseDown(box())).toBe(false);

  press('Escape');
  await settle();
  expect(query('[data-search-dialog]')).toBeNull();
  expect(query('.iris-settings-surface')).not.toBeNull();
});

it('keeps the keyboard when a page underneath asks for it', async () => {
  press('k', { ctrlKey: true });
  await settle();
  const underneath = query<HTMLInputElement>('input[aria-label="Search sessions"]')!;
  underneath.focus();
  expect(document.activeElement).toBe(box());
  press('Escape');
  await settle();
  underneath.focus();
  expect(document.activeElement).toBe(underneath);
});

it('drops an answer to words that were changed since', async () => {
  let late!: (value: MessageSearchResult) => void;
  vi.mocked(ipc.searchMessages).mockImplementationOnce(() => new Promise((resolve) => (late = resolve)));
  press('k', { ctrlKey: true });
  await type('white');
  await type('zebra');
  late({ supported: true, hits: [flashHit] });
  await settle();
  expect(rows()).toEqual([]);
});

it('takes the words of the sidebar search along', async () => {
  const field = query<HTMLInputElement>('input[aria-label="Search sessions"]')!;
  field.value = 'white flash';
  field.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
  query('[data-search-messages]')!.click();
  await settle(300);
  expect(box().value).toBe('white flash');
  expect(ipc.searchMessages).toHaveBeenCalledWith('local-root', 'white flash');
});
