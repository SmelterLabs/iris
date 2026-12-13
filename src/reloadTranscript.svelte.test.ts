// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import * as ipc from './lib/ipc';
import { sendTurn } from './lib/attachmentsIpc';
import { buildContextMenu } from './lib/contextMenu';
import type { RunStreamPayload, SessionSummary } from './lib/types';

vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/attachmentsIpc', { spy: true });

const sessions: SessionSummary[] = ['First', 'Second'].map((title) => ({
  id: title.toLowerCase(), title, hostId: 'local', agentId: 'local-root', agentName: 'Primary',
  agentColor: '#6366f1', projectName: 'Demo', cwd: null, gitBranch: 'main', model: null,
  provider: null, preview: '', status: 'idle', pinned: false, archived: false,
  createdAt: 1, updatedAt: 1, messageCount: 2, source: 'api_server',
}));
const saved = (content: string) => ({ data: [{ id: 1, role: 'user', content }] });
const messages = vi.mocked(ipc.getSessionMessages);
let app: ReturnType<typeof mount>;
let stream: (event: RunStreamPayload) => void;

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  flushSync();
}

const row = (title: string) => [...document.querySelectorAll<HTMLElement>('aside button span.truncate.block')]
  .find((el) => el.textContent?.trim() === title)!.closest<HTMLElement>('[role="presentation"]')!;
const transcript = () => document.querySelector<HTMLElement>('[data-transcript-scroll]')!;
const reload = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
  .find((item) => item.textContent?.trim() === 'Reload transcript');

function openMenu(target = row('First')) {
  target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  flushSync();
  expect(document.querySelector('[role="menu"][aria-label="Session actions"]')).toBeTruthy();
}

function typeDraft(text: string) {
  const input = document.querySelector('textarea')!;
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  return input;
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions, errors: [] });
  vi.mocked(ipc.getSession).mockImplementation(async (_, id) => sessions.find((s) => s.id === id)!);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listenRunEvents).mockImplementation(async (fn) => { stream = fn; return () => {}; });
  vi.mocked(ipc.subscribeRunEvents).mockResolvedValue(undefined);
  messages.mockImplementation(async (_, id) => saved('Saved ' + id));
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

it('offers reload only on the open saved chat and reads its messages without refreshing hosts', async () => {
  const header = document.querySelector('.iris-chat-header')!;
  expect(header.textContent).not.toContain('Refresh');
  expect(header.textContent).not.toContain('Fork');
  expect(header.textContent).toContain('2 msgs');
  expect(transcript().textContent).toContain('Saved first');
  openMenu(row('Second'));
  expect(reload()).toBeUndefined();
  const input = typeDraft('Keep this draft');
  const listCalls = vi.mocked(ipc.listAllSessions).mock.calls.length;
  messages.mockResolvedValueOnce(saved('Updated'));
  openMenu();
  reload()!.click();
  await settle();
  expect(messages).toHaveBeenCalledTimes(2);
  expect(messages).toHaveBeenLastCalledWith('local-root', 'first', 200);
  expect(ipc.listAllSessions).toHaveBeenCalledTimes(listCalls);
  expect(transcript().textContent).toContain('Updated');
  expect(input.value).toBe('Keep this draft');
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', ctrlKey: true }));
  await settle();
  expect(ipc.listAllSessions).toHaveBeenCalledTimes(listCalls + 1);
  expect(messages).toHaveBeenCalledTimes(2);

  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true }));
  await settle();
  openMenu(document.querySelector('.iris-row-selected')!);
  expect(reload()).toBeUndefined();
  expect(messages).toHaveBeenCalledTimes(2);
});

const branch = () => transcript().querySelector<HTMLButtonElement>('button[aria-label="Fork from here"]')!;

it('opens only the separate fork, preserves the original and its draft, and never sends', async () => {
  const revision = 'a'.repeat(64);
  messages.mockResolvedValueOnce({ ...saved('Source'), session_id: 'first', forkRevision: revision });
  openMenu();
  reload()!.click();
  await settle();
  typeDraft('Unsent draft');
  vi.mocked(ipc.forkThroughMessage).mockResolvedValueOnce({ ...sessions[0], id: 'new-id', title: 'Branch' });
  branch().click();
  branch().click();
  await settle();
  expect(ipc.forkThroughMessage).toHaveBeenCalledExactlyOnceWith(
    'local-root', 'first', 1, revision, expect.stringMatching(/^[0-9a-f]{32}$/),
  );
  expect(transcript().textContent).toContain('Saved new-id');
  expect(row('Branch')).toBeTruthy();
  row('First').querySelector('button')!.click();
  await settle();
  expect(document.querySelector('textarea')!.value).toBe('Unsent draft');
  expect(sendTurn).not.toHaveBeenCalled();
  expect(ipc.forkSession).not.toHaveBeenCalled();
});

it('explains unsupported message forks without submitting or using the whole-session action', async () => {
  branch().click();
  await settle();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Use /fork');
  expect(ipc.forkThroughMessage).not.toHaveBeenCalled();
  expect(ipc.forkSession).not.toHaveBeenCalled();
  expect(sendTurn).not.toHaveBeenCalled();
  openMenu();
  expect(document.querySelector('[role="menu"]')?.textContent).toContain('Fork');
});

it.each(['command', 'menu', 'read-only send'])('keeps the whole-session path for %s', async (entry) => {
  vi.mocked(ipc.forkSession).mockResolvedValue({ ...sessions[0], id: 'whole', title: 'Full history' });
  if (entry === 'menu') {
    openMenu();
    [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((item) => item.textContent?.includes('Fork session'))!.click();
  } else {
    if (entry === 'read-only send') {
      vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions: [{ ...sessions[0], source: 'cli' }], errors: [] });
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', ctrlKey: true }));
      await settle();
      vi.mocked(sendTurn).mockResolvedValue({ runId: 'reply', status: 'running', inputText: 'Continue', images: [] });
    }
    typeDraft(entry === 'command' ? '/fork' : 'Continue').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  }
  await settle();
  expect(ipc.forkSession).toHaveBeenCalledExactlyOnceWith('local-root', 'first');
  expect(ipc.forkThroughMessage).not.toHaveBeenCalled();
  expect(sendTurn).toHaveBeenCalledTimes(entry === 'read-only send' ? 1 : 0);
  expect(messages).toHaveBeenLastCalledWith('local-root', 'whole', 200);
});

it('supports keyboard activation, keeps the reading position on failure and retries in place', async () => {
  const scroller = transcript();
  Object.defineProperties(scroller, { scrollHeight: { value: 2000 }, clientHeight: { value: 300 } });
  scroller.scrollTop = 320;
  scroller.dispatchEvent(new Event('scroll'));
  const input = typeDraft('Still editing');
  const opener = row('First').querySelector<HTMLButtonElement>('[aria-label="Session actions"]')!;
  opener.focus();
  opener.click();
  await settle();
  for (let i = 0; i < 3; i++) {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  }
  expect(document.activeElement).toBe(reload());
  messages.mockRejectedValueOnce(new Error('Gateway unavailable'));
  reload()!.click();
  await settle();
  expect(document.activeElement).toBe(opener);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Gateway unavailable');
  expect(transcript().textContent).toContain('Saved first');
  messages.mockResolvedValueOnce(saved('Recovered'));
  document.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
  await settle();
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(transcript().textContent).toContain('Recovered');
  expect(transcript().scrollTop).toBe(320);
  expect(document.querySelector('textarea')).toBe(input);
  expect(input.value).toBe('Still editing');
});

it('blocks overlapping manual reads and ignores a late response after switching chats', async () => {
  let finish!: (value: unknown) => void;
  messages.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  openMenu();
  reload()!.click();
  await settle();
  openMenu();
  expect(reload()!.disabled).toBe(true);
  reload()!.click();
  expect(messages).toHaveBeenCalledTimes(2);
  messages.mockRejectedValueOnce(new Error('Second unavailable'));
  row('Second').querySelector('button')!.click();
  await settle();
  expect(transcript().textContent).not.toContain('Saved first');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Second unavailable');
  openMenu(row('Second'));
  reload()!.click();
  await settle();
  finish(saved('Late reply'));
  await settle();
  expect(transcript().textContent).toContain('Saved second');
  expect(transcript().textContent).not.toContain('Late reply');
  expect(messages).toHaveBeenCalledTimes(4);
});

it('deduplicates a live turn on reload and still loads saved history at completion', async () => {
  vi.mocked(sendTurn).mockResolvedValue({ runId: 'reply', status: 'running', inputText: 'Continue', images: [] });
  typeDraft('Continue').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  const data = [...saved('Saved first').data, { id: 2, role: 'user', content: 'Continue' }];
  messages.mockResolvedValueOnce({ data });
  openMenu();
  reload()!.click();
  await settle();
  expect(transcript().textContent?.match(/Continue/g)).toHaveLength(1);
  expect(transcript().querySelectorAll('[data-block="user"]')).toHaveLength(2);
  messages.mockResolvedValueOnce({ data: [...data, { id: 3, role: 'assistant', content: 'Saved answer' }] });
  const json = { event: 'run.completed', output: 'Done', seq: 1 };
  stream({ kind: 'frame', agentId: 'local-root', runId: 'reply', error: null,
    frame: { id: '1', event: null, data: JSON.stringify(json), json } });
  await settle();
  expect(messages).toHaveBeenCalledTimes(3);
  expect(transcript().textContent).toContain('Saved answer');
  expect(transcript().textContent?.match(/Continue/g)).toHaveLength(1);
});

it('adds a message\'s own actions to the right-click menu, and nothing outside the transcript', async () => {
  const writeText = vi.fn(async (_text: string) => {});
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const bubble = document.querySelector<HTMLElement>('[data-block="user"]')!;
  const groups = buildContextMenu(bubble.querySelector('div:last-of-type') ?? bubble);
  expect(groups).toHaveLength(1);
  expect(groups[0][0].label).toBe('Copy message');
  await groups[0][0].run();
  expect(writeText).toHaveBeenCalledWith('Saved first');
  expect(buildContextMenu(row('Second'))).toEqual([]);
  expect(buildContextMenu(document.querySelector('.iris-chat-header')!)).toEqual([]);
});
