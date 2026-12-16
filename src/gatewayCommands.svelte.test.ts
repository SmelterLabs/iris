// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import { _resetContextMenuForTest } from './lib/contextMenu.svelte';
import * as ipc from './lib/ipc';
import { sendTurn } from './lib/attachmentsIpc';
import type { PersistedMessage, RunStreamPayload, SessionSummary } from './lib/types';

vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/attachmentsIpc', { spy: true });

const SAVE_USAGE =
  'Usage: `/save <format> [path]`\n\n' +
  'Export the current conversation to a file on disk without invoking the model.\n\n' +
  'Supported formats:\n' +
  '- `markdown`, `md` — Save as a readable Markdown transcript\n' +
  '- `json` — Save as structured JSON messages\n' +
  '- `html` — Save as a standalone HTML document\n\n' +
  'Examples:\n' +
  '- `/save md`\n' +
  '- `/save json ./exports/session.json`\n' +
  '- `/save html ./exports/session.html`\n\n' +
  'Tip: omit `[path]` to write into the default exports directory for the active profile.';

const STATUS_REPLY =
  'Session status\n' +
  '- Session ID: first\n' +
  '- Model: alpha-large (provider-alpha)\n' +
  '- Messages: 2\n' +
  '- State: idle';

const sessions: SessionSummary[] = ['First', 'Second'].map((title) => ({
  id: title.toLowerCase(),
  title,
  hostId: 'local',
  agentId: 'local-root',
  agentName: 'Primary',
  agentColor: '#6366f1',
  projectName: 'Demo',
  cwd: '/workspace/demo-app',
  gitBranch: 'main',
  model: 'alpha-large',
  provider: 'provider-alpha',
  preview: '',
  status: 'idle',
  pinned: false,
  archived: false,
  createdAt: 100,
  updatedAt: 100,
  messageCount: 2,
  source: 'api_server',
}));

const initialHistory: Record<string, PersistedMessage[]> = {
  first: [
    { id: 1, role: 'user', content: 'Hello', timestamp: 100 },
    { id: 2, role: 'assistant', content: 'Hi there!', timestamp: 101 },
  ],
  second: [
    { id: 10, role: 'user', content: 'Other chat', timestamp: 100 },
    { id: 11, role: 'assistant', content: 'Other reply', timestamp: 101 },
  ],
};

let storedBySession: Record<string, PersistedMessage[]>;
let app: ReturnType<typeof mount>;
let stream: (event: RunStreamPayload) => void;

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  flushSync();
}

const row = (title: string) =>
  [...document.querySelectorAll<HTMLElement>('aside button span.truncate.block')]
    .find((el) => el.textContent?.trim() === title)!
    .closest<HTMLElement>('[role="presentation"]')!;

const transcript = () => document.querySelector<HTMLElement>('[data-transcript-scroll]')!;

const reloadMenuItem = () =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (item) => item.textContent?.trim() === 'Reload transcript',
  );

function openMenu(target = row('First')) {
  target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  flushSync();
}

function typeDraft(text: string) {
  const input = document.querySelector<HTMLTextAreaElement>('textarea')!;
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  return input;
}

function emitFrame(runId: string, seq: number, json: Record<string, unknown>) {
  stream({
    kind: 'frame',
    agentId: 'local-root',
    runId,
    error: null,
    frame: { id: String(seq), event: null, data: JSON.stringify(json), json },
  });
}

beforeEach(async () => {
  vi.useFakeTimers();
  _resetContextMenuForTest({ desktop: true });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  storedBySession = {
    first: initialHistory.first.map((m) => ({ ...m })),
    second: initialHistory.second.map((m) => ({ ...m })),
  };
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions, errors: [] });
  vi.mocked(ipc.getSession).mockImplementation(async (_, id) => sessions.find((s) => s.id === id)!);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({
    model: 'alpha-large',
    provider: 'provider-alpha',
    providers: [],
  });
  vi.mocked(ipc.listSkills).mockResolvedValue([
    { name: 'save', description: 'Close out a session and save working state', category: 'workflow' },
    { name: 'review', description: 'Review an artifact', category: 'workflow' },
  ]);
  vi.mocked(ipc.listenRunEvents).mockImplementation(async (fn) => {
    stream = fn;
    return () => {};
  });
  vi.mocked(ipc.subscribeRunEvents).mockResolvedValue(undefined);
  vi.mocked(ipc.getSessionMessages).mockImplementation(async (_, id) => ({
    data: (storedBySession[id] ?? []).map((m) => ({ ...m })),
    session_id: id,
  }));

  app = mount(App, { target: document.body });
  await settle();
  row('First').querySelector('button')!.click();
  await settle();
});

afterEach(async () => {
  await unmount(app);
  _resetContextMenuForTest();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('shows bare /save gateway usage once even with a same-name skill in autocomplete, and survives reload and session switching', async () => {
  vi.mocked(sendTurn).mockResolvedValueOnce({
    runId: 'adm_save_1',
    status: 'started',
    inputText: '/save',
    images: [],
  });

  // Typing /save shows the same-name skill in the slash palette; accepting inserts `/save `,
  // and pressing Enter submits bare `/save` to the gateway.
  const input = typeDraft('/save');
  expect(document.body.textContent).toContain('Commands & Agent Skills');
  expect(document.querySelector('.iris-float')?.textContent).toContain('/save');
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  flushSync();
  expect(input.value).toBe('/save ');

  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();

  expect(sendTurn).toHaveBeenCalledTimes(1);
  expect(vi.mocked(sendTurn).mock.calls[0][1].text).toBe('/save');
  expect(input.value).toBe('');

  // Gateway returns immediate command reply: message.start + message.complete with no deltas
  // and no rows written to session history.
  emitFrame('adm_save_1', 1, { event: 'message.start' });
  emitFrame('adm_save_1', 2, {
    event: 'message.complete',
    status: 'completed',
    output: SAVE_USAGE,
  });
  await settle();

  // Usage text appears once in the originating chat and session is not stuck running.
  const replies = [...transcript().querySelectorAll<HTMLElement>('[data-block="reply"]')];
  const usageMatches = replies.filter((el) => el.textContent?.includes('Usage: /save <format> [path]'));
  expect(usageMatches).toHaveLength(1);
  expect(document.querySelector('.iris-chat-header')?.textContent).not.toContain('Streaming');

  // Reloading transcript keeps the reply visible once (no vanish, no duplicate).
  openMenu();
  reloadMenuItem()!.click();
  await settle();
  const afterReload = [...transcript().querySelectorAll<HTMLElement>('[data-block="reply"]')].filter((el) =>
    el.textContent?.includes('Usage: /save <format> [path]'),
  );
  expect(afterReload).toHaveLength(1);

  // Switching to another session does not leak the command reply; switching back restores it once.
  row('Second').querySelector('button')!.click();
  await settle();
  expect(transcript().textContent).not.toContain('Usage: /save <format> [path]');
  expect(transcript().textContent).toContain('Other reply');

  row('First').querySelector('button')!.click();
  await settle();
  const afterReturn = [...transcript().querySelectorAll<HTMLElement>('[data-block="reply"]')].filter((el) =>
    el.textContent?.includes('Usage: /save <format> [path]'),
  );
  expect(afterReturn).toHaveLength(1);
});

it('shows multiple gateway command replies and keeps chronological order when a normal persisted turn follows', async () => {
  vi.mocked(sendTurn)
    .mockResolvedValueOnce({ runId: 'adm_save_1', status: 'started', inputText: '/save', images: [] })
    .mockResolvedValueOnce({ runId: 'adm_status_1', status: 'started', inputText: '/status', images: [] })
    .mockResolvedValueOnce({ runId: 'adm_turn_1', status: 'started', inputText: 'Explain this', images: [] });

  // 1. Bare /save
  typeDraft('/save ').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  emitFrame('adm_save_1', 1, { event: 'message.start' });
  emitFrame('adm_save_1', 2, { event: 'message.complete', status: 'completed', output: SAVE_USAGE });
  await settle();

  // 2. Another gateway command (/status)
  typeDraft('/status').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  emitFrame('adm_status_1', 3, { event: 'message.start' });
  emitFrame('adm_status_1', 4, { event: 'message.complete', status: 'completed', output: STATUS_REPLY });
  await settle();

  // 3. Normal persisted model turn afterwards
  typeDraft('Explain this').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  storedBySession.first = [
    ...storedBySession.first,
    { id: 3, role: 'user', content: 'Explain this', timestamp: 200 },
    { id: 4, role: 'assistant', content: 'Here is the explanation.', timestamp: 201 },
  ];
  emitFrame('adm_turn_1', 5, { event: 'message.start' });
  emitFrame('adm_turn_1', 6, { event: 'message.delta', delta: 'Here is the explanation.' });
  emitFrame('adm_turn_1', 7, {
    event: 'message.complete',
    status: 'completed',
    output: 'Here is the explanation.',
    persisted: true,
  });
  await settle();

  // Reload transcript and verify exact chronological order with zero duplicates.
  openMenu();
  reloadMenuItem()!.click();
  await settle();

  const userTexts = [...transcript().querySelectorAll<HTMLElement>('[data-block="user"] [data-sent-text]')].map((el) =>
    el.textContent?.trim(),
  );
  expect(userTexts).toEqual(['Hello', '/save', '/status', 'Explain this']);
  expect(transcript().textContent?.match(/Usage: \/save <format> \[path\]/g)).toHaveLength(1);
  expect(transcript().textContent?.match(/Session status/g)).toHaveLength(1);
  expect(transcript().textContent?.match(/Here is the explanation\./g)).toHaveLength(1);
});

it('shows gateway command errors once, keeps them across subsequent sends and dismiss, and preserves local Iris commands', async () => {
  vi.mocked(sendTurn)
    .mockResolvedValueOnce({
      runId: 'adm_cmd_err',
      status: 'started',
      inputText: '/save invalid-format',
      images: [],
    })
    .mockResolvedValueOnce({
      runId: 'adm_next_turn',
      status: 'started',
      inputText: 'Follow up question',
      images: [],
    });

  typeDraft('/save invalid-format').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();

  emitFrame('adm_cmd_err', 1, { event: 'message.start' });
  emitFrame('adm_cmd_err', 2, {
    event: 'message.complete',
    status: 'failed',
    error: 'Unsupported export format: invalid-format',
  });
  await settle();

  expect(transcript().textContent).toContain('Unsupported export format: invalid-format');
  expect(document.querySelector('.iris-chat-header')?.textContent).not.toContain('Streaming');

  // Reload keeps the error visible once without duplicating.
  openMenu();
  reloadMenuItem()!.click();
  await settle();
  expect(transcript().textContent?.match(/Unsupported export format: invalid-format/g)).toHaveLength(1);

  // Sending another message replaces activeRuns[key], yet the failed command and its error
  // stay in the transcript in chronological order without disappearing or duplicating.
  typeDraft('Follow up question').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  storedBySession.first = [
    ...storedBySession.first,
    { id: 3, role: 'user', content: 'Follow up question', timestamp: 200 },
    { id: 4, role: 'assistant', content: 'Follow up answer.', timestamp: 201 },
  ];
  emitFrame('adm_next_turn', 3, { event: 'message.start' });
  emitFrame('adm_next_turn', 4, { event: 'message.delta', delta: 'Follow up answer.' });
  emitFrame('adm_next_turn', 5, {
    event: 'message.complete',
    status: 'completed',
    output: 'Follow up answer.',
    persisted: true,
  });
  await settle();

  const userTexts = [...transcript().querySelectorAll<HTMLElement>('[data-block="user"] [data-sent-text]')].map((el) =>
    el.textContent?.trim(),
  );
  expect(userTexts).toEqual(['Hello', '/save invalid-format', 'Follow up question']);
  expect(transcript().textContent?.match(/Unsupported export format: invalid-format/g)).toHaveLength(1);
  expect(transcript().textContent?.match(/Follow up answer\./g)).toHaveLength(1);

  // Reload again to confirm both remain once each.
  openMenu();
  reloadMenuItem()!.click();
  await settle();
  expect(transcript().textContent?.match(/Unsupported export format: invalid-format/g)).toHaveLength(1);
  expect(transcript().textContent?.match(/Follow up answer\./g)).toHaveLength(1);

  // Local Iris built-in commands (e.g. /title, /model) stay local and never call sendTurn.
  vi.mocked(ipc.patchSession).mockResolvedValueOnce({ ...sessions[0], title: 'Renamed Locally' });
  typeDraft('/title Renamed Locally').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  expect(ipc.patchSession).toHaveBeenCalledWith('local-root', 'first', { title: 'Renamed Locally' });
  expect(sendTurn).toHaveBeenCalledTimes(2);
});

it('keeps an unpersisted failed command in the transcript when Dismiss clears its overlay notice', async () => {
  vi.mocked(sendTurn).mockResolvedValueOnce({
    runId: 'adm_cmd_dismiss',
    status: 'started',
    inputText: '/save bad',
    images: [],
  });

  typeDraft('/save bad').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  emitFrame('adm_cmd_dismiss', 1, { event: 'message.start' });
  emitFrame('adm_cmd_dismiss', 2, {
    event: 'message.complete',
    status: 'failed',
    error: 'Unsupported export format: bad',
  });
  await settle();

  const dismissBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (btn) => btn.textContent?.trim() === 'Dismiss',
  )!;
  expect(dismissBtn).toBeTruthy();
  dismissBtn.click();
  await settle();

  expect(
    [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Dismiss',
    ),
  ).toBeUndefined();
  expect(transcript().textContent).toContain('/save bad');
  expect(transcript().textContent?.match(/Unsupported export format: bad/g)).toHaveLength(1);
});

it('does not duplicate a saved cancelled or failed normal turn after Dismiss or a subsequent send', async () => {
  vi.mocked(sendTurn)
    .mockResolvedValueOnce({
      runId: 'adm_cancelled_saved',
      status: 'started',
      inputText: 'Write a long essay',
      images: [],
    })
    .mockResolvedValueOnce({
      runId: 'adm_failed_saved',
      status: 'started',
      inputText: 'Run provider call',
      images: [],
    })
    .mockResolvedValueOnce({
      runId: 'adm_after_saved',
      status: 'started',
      inputText: 'Final check',
      images: [],
    });

  // 1. Cancelled normal turn whose user message + partial reply were persisted by the gateway.
  typeDraft('Write a long essay').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  storedBySession.first = [
    ...storedBySession.first,
    { id: 3, role: 'user', content: 'Write a long essay', timestamp: 200 },
    { id: 4, role: 'assistant', content: 'Partial essay start.', timestamp: 201 },
    { id: 5, role: 'assistant', content: '', display_kind: 'hidden', finish_reason: 'interrupted', timestamp: 202 },
  ];
  emitFrame('adm_cancelled_saved', 1, { event: 'message.start' });
  emitFrame('adm_cancelled_saved', 2, { event: 'message.delta', delta: 'Partial essay start.' });
  emitFrame('adm_cancelled_saved', 3, { event: 'message.complete', status: 'cancelled' });
  await settle();

  expect(transcript().textContent?.match(/Write a long essay/g)).toHaveLength(1);
  expect(transcript().textContent?.match(/Partial essay start\./g)).toHaveLength(1);

  // Clicking Dismiss on the saved cancelled turn must NOT duplicate it.
  const dismissBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (btn) => btn.textContent?.trim() === 'Dismiss',
  )!;
  expect(dismissBtn).toBeTruthy();
  dismissBtn.click();
  await settle();
  expect(transcript().textContent?.match(/Write a long essay/g)).toHaveLength(1);
  expect(transcript().textContent?.match(/Partial essay start\./g)).toHaveLength(1);

  // 2. Failed normal turn whose rows were persisted by the gateway, followed directly by a new send.
  typeDraft('Run provider call').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  storedBySession.first = [
    ...storedBySession.first,
    { id: 6, role: 'user', content: 'Run provider call', timestamp: 210 },
    { id: 7, role: 'assistant', content: 'Provider quota exceeded', display_kind: 'failed_turn', timestamp: 211 },
  ];
  emitFrame('adm_failed_saved', 4, { event: 'message.start' });
  emitFrame('adm_failed_saved', 5, {
    event: 'message.complete',
    status: 'failed',
    error: 'Provider quota exceeded',
  });
  await settle();
  expect(transcript().textContent?.match(/Run provider call/g)).toHaveLength(1);
  expect(transcript().textContent?.match(/Provider quota exceeded/g)).toHaveLength(1);

  // Sending a new turn replaces the failed overlay without duplicating the saved failed turn.
  typeDraft('Final check').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  storedBySession.first = [
    ...storedBySession.first,
    { id: 8, role: 'user', content: 'Final check', timestamp: 220 },
    { id: 9, role: 'assistant', content: 'All clear.', timestamp: 221 },
  ];
  emitFrame('adm_after_saved', 6, { event: 'message.start' });
  emitFrame('adm_after_saved', 7, { event: 'message.delta', delta: 'All clear.' });
  emitFrame('adm_after_saved', 8, {
    event: 'message.complete',
    status: 'completed',
    output: 'All clear.',
    persisted: true,
  });
  await settle();

  // Reload and verify every saved turn appears exactly once.
  openMenu();
  reloadMenuItem()!.click();
  await settle();

  const userTexts = [...transcript().querySelectorAll<HTMLElement>('[data-block="user"] [data-sent-text]')].map((el) =>
    el.textContent?.trim(),
  );
  expect(userTexts).toEqual(['Hello', 'Write a long essay', 'Run provider call', 'Final check']);
  expect(transcript().textContent?.match(/Partial essay start\./g)).toHaveLength(1);
  expect(transcript().textContent?.match(/Provider quota exceeded/g)).toHaveLength(1);
  expect(transcript().textContent?.match(/All clear\./g)).toHaveLength(1);
});
