// @vitest-environment jsdom
/** Alerts for work that ended, and going from one waiting chat to the next, in the whole app. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import { LONG_WORK_MS, alertHealth } from './lib/alerts.svelte';
import * as ipc from './lib/ipc';
import * as transport from './lib/transport';
import type { RunStreamPayload, SessionSummary, SessionTurnEvent } from './lib/types';

vi.mock('./lib/transport', { spy: true });
vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/attachmentsIpc', { spy: true });

const names = ['One', 'Two', 'Three', 'Four'];
const sessions = names.map((title, i): SessionSummary => ({
  id: title.toLowerCase(), title, hostId: 'local', agentId: 'local-root', agentName: 'Primary',
  agentColor: '#6366f1', projectName: 'Demo', cwd: null, gitBranch: null, model: null,
  provider: null, preview: '', status: 'idle', pinned: false, archived: false,
  createdAt: 1, updatedAt: 9 - i, messageCount: 2, source: 'api_server',
}));

class FakeNotification {
  static permission: NotificationPermission = 'granted';
  static requestPermission = vi.fn(async () => FakeNotification.permission);
  static shown: FakeNotification[] = [];
  onclick: (() => void) | null = null;
  close = vi.fn();
  constructor(readonly title: string, readonly options: NotificationOptions) {
    FakeNotification.shown.push(this);
  }
}
const alerts = () => FakeNotification.shown.map((n) => [n.title, n.options.body]);

let app: ReturnType<typeof mount>;
let stream: (event: RunStreamPayload) => void;
let startTurn: (event: SessionTurnEvent) => void;
let focused: boolean;
let seq = 0;

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flushSync();
}

async function begin(sessionId: string) {
  startTurn({ agentId: 'local-root', sessionId, runId: `run-${sessionId}`, origin: 'automation',
    displayKind: null, displayText: null, text: null, inProgress: false });
  await settle();
}

async function emit(sessionId: string, body: Record<string, unknown>) {
  seq += 1;
  const json = { ...body, seq };
  stream({ kind: 'frame', agentId: 'local-root', runId: `run-${sessionId}`, error: null,
    frame: { id: String(seq), event: null, data: JSON.stringify(json), json } });
  await settle();
}

/** The title of the chat that is open. */
const openChat = () => vi.mocked(ipc.setActiveSessionHint).mock.lastCall?.[1];
const press = async () => {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'A', ctrlKey: true, shiftKey: true }));
  await settle();
};
async function select(title: string) {
  [...document.querySelectorAll<HTMLElement>('aside button span.truncate.block')]
    .find((row) => row.textContent?.trim() === title)!.click();
  await settle();
}

beforeEach(async () => {
  seq = 0;
  focused = true;
  FakeNotification.shown = [];
  FakeNotification.permission = 'granted';
  alertHealth.problem = null;
  vi.useFakeTimers();
  vi.stubGlobal('Notification', FakeNotification);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
  vi.spyOn(window, 'focus').mockImplementation(() => {});
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions, errors: [] });
  vi.mocked(ipc.getSession).mockImplementation(async (_agent, id) => sessions.find((s) => s.id === id)!);
  vi.mocked(ipc.getSessionMessages).mockResolvedValue([{ id: 1, role: 'user', content: 'Continue' }]);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listenRunEvents).mockImplementation(async (fn) => { stream = fn; return () => {}; });
  vi.mocked(ipc.listenSessionTurns).mockImplementation(async (fn) => { startTurn = fn; return () => {}; });
  vi.mocked(ipc.subscribeRunEvents).mockResolvedValue(undefined);
  vi.mocked(ipc.setActiveSessionHint).mockResolvedValue(undefined as never);
  app = mount(App, { target: document.body });
  await settle();
  await select('Four');
});

afterEach(async () => {
  await unmount(app);
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it('raises one alert for a long job in another chat, and a click opens that chat', async () => {
  await begin('one');
  await settle(LONG_WORK_MS);
  await emit('one', { event: 'run.completed', output: '**Tests pass.**\nMore.' });
  await emit('one', { event: 'run.completed', output: '**Tests pass.**\nMore.' });
  expect(alerts()).toEqual([['Finished · Primary', 'Tests pass.']]);
  expect(openChat()).toBe('four');
  FakeNotification.shown[0].onclick!();
  await settle();
  expect(openChat()).toBe('one');
});

it('raises none for a short reply, but one for a short failure', async () => {
  await begin('one');
  await emit('one', { event: 'run.completed', output: 'Done.' });
  expect(alerts()).toEqual([]);
  await begin('two');
  await emit('two', { event: 'run.failed', error: 'No credits left.' });
  expect(alerts()).toEqual([['Failed · Primary', 'No credits left.']]);
});

it('stays quiet about the chat in front, unless the window is not', async () => {
  await begin('four');
  await emit('four', { event: 'run.failed', error: 'Seen on screen.' });
  expect(alerts()).toEqual([]);
  focused = false;
  await begin('three');
  await select('Three');
  await emit('three', { event: 'run.failed', error: 'Not seen.' });
  expect(alerts()).toEqual([['Failed · Primary', 'Not seen.']]);
});

it.each([['Settings', ','], ['Schedules', '2']])('alerts about the selected chat while %s covers it', async (_name, key) => {
  const ask = (id: string) => emit('four', { event: 'approval.request', request_id: id, command: id,
    choices: ['once', 'deny'], execution_generation: 1, timeout_s: 300 });
  await begin('four');
  await ask('seen');
  expect(alerts()).toEqual([]);
  await emit('four', { event: 'approval.settled', request_id: 'seen', choice: 'once' });
  window.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, cancelable: true }));
  await settle();
  await ask('covered');
  await emit('four', { event: 'run.failed', error: 'No credits left.' });
  expect(alerts()).toEqual([['Approval needed · Primary', 'covered'], ['Failed · Primary', 'No credits left.']]);
});

it('raises nothing while alerts are blocked', async () => {
  FakeNotification.permission = 'denied';
  await begin('one');
  await emit('one', { event: 'run.failed', error: 'No credits left.' });
  expect(alerts()).toEqual([]);
  expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
});

it('keeps one Windows notification per open request, and takes it back once it is settled', async () => {
  const calls: string[] = [];
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
  vi.mocked(transport.isTauriRuntime).mockReturnValue(true);
  vi.mocked(transport.invokeCommand).mockImplementation(async (cmd, args) => {
    if (cmd === 'show_toast') calls.push(`show ${args!.body} ${args!.tag}`);
    if (cmd === 'withdraw_toasts') calls.push(`withdraw ${args!.tag}`);
    return undefined as never;
  });
  const ask = (id: string, command: string) => emit('one', { event: 'approval.request', request_id: id, command,
    choices: ['once', 'deny'], execution_generation: 1, timeout_s: 300 });
  await begin('one');
  await ask('ask-1', 'ls');
  await ask('ask-1', 'ls');
  // Waits behind the first one.
  await ask('ask-2', 'pwd');
  expect(calls).toEqual(['show ls iris-approval-run-one']);

  // Answered on another device: the next request takes its place.
  await emit('one', { event: 'approval.settled', request_id: 'ask-1', choice: 'once' });
  expect(calls.splice(0)).toEqual([
    'show ls iris-approval-run-one', 'withdraw iris-approval-run-one', 'show pwd iris-approval-run-one',
  ]);
  await emit('one', { event: 'approval.settled', request_id: 'ask-2', choice: 'deny' });
  expect(calls.splice(0)).toEqual(['withdraw iris-approval-run-one']);

  // One nobody answered is taken back when the turn ends.
  await ask('ask-3', 'whoami');
  await emit('one', { event: 'run.cancelled' });
  expect(calls).toEqual(['show whoami iris-approval-run-one', 'withdraw iris-approval-run-one']);
});

it('visits three waiting chats with three presses of Ctrl+Shift+A, soonest deadline first', async () => {
  const waits = { one: 300, two: 60, three: 120 };
  for (const [id, seconds] of Object.entries(waits)) {
    await begin(id);
    await emit(id, { event: 'approval.request', request_id: `ask-${id}`, command: 'ls', choices: ['once', 'deny'],
      execution_generation: 1, timeout_s: seconds });
  }
  const visited: unknown[] = [];
  for (let i = 0; i < 4; i += 1) {
    await press();
    visited.push(openChat());
  }
  expect(visited).toEqual(['two', 'three', 'one', 'two']);
});
