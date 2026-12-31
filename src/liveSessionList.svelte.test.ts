// @vitest-environment jsdom
/** The session list follows running turns without being worked out again for every piece of a reply. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import { sendTurn } from './lib/attachmentsIpc';
import * as ipc from './lib/ipc';
import * as sessionLib from './lib/sessions';
import type { GatewayPendingApproval, RunStreamPayload, SessionSummary, SessionTurnEvent } from './lib/types';

vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/attachmentsIpc', { spy: true });
vi.mock('./lib/sessions', { spy: true });

const NOW = Date.UTC(2026, 5, 17, 15) / 1000;
const HOUR = 3600;

/** The first is opened and sent to, the second works in the background, the third is unread. */
let sessions: SessionSummary[];
let app: ReturnType<typeof mount>;
let stream: (event: RunStreamPayload) => void;
let startElsewhere: (turn: SessionTurnEvent) => void;
const seq: Record<string, number> = {};

const titles = () =>
  [...document.querySelectorAll('[data-session-row] span.truncate.block')].map((el) => el.textContent!.trim());
const row = (title: string) =>
  [...document.querySelectorAll<HTMLElement>('[data-session-row]')].find((el) => el.textContent!.includes(title))!;
const symbol = (title: string) => row(title).querySelector<HTMLElement>('[data-symbol]')!;
const age = (title: string) => row(title).querySelector('.whitespace-nowrap')!.textContent!.trim();

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flushSync();
}

async function emit(runId: string, body: Record<string, unknown>) {
  seq[runId] = (seq[runId] ?? 0) + 1;
  const json = { ...body, seq: seq[runId] };
  stream({ kind: 'frame', agentId: 'local-root', runId, error: null, frame: { id: String(seq[runId]), event: null, data: '', json } });
  // Streamed deltas commit on rAF or the 80 ms fallback timer.
  await settle(85);
}

/** The next pieces, all inside the second that is on the clock. */
async function pieces(runId: string, count: number) {
  for (let i = 0; i < count; i += 1) {
    seq[runId] = (seq[runId] ?? 0) + 1;
    const json = { event: 'message.delta', delta: 'more ', seq: seq[runId] };
    stream({ kind: 'frame', agentId: 'local-root', runId, error: null, frame: { id: String(seq[runId]), event: null, data: '', json } });
  }
  await settle(85);
}

/** Open the first chat and send to it, and let another client start a turn in the second. */
async function start() {
  app = mount(App, { target: document.body });
  await settle(1000);
  row('Open chat').querySelector('button')!.click();
  await settle();
  const input = document.querySelector('textarea')!;
  input.value = 'Continue';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  startElsewhere({
    agentId: 'local-root', sessionId: 'background', runId: 'elsewhere', origin: 'external',
    displayKind: null, displayText: null, text: 'Go on', inProgress: false,
  });
  await settle(1000);
  await pieces('here', 2);
  await pieces('elsewhere', 2);
  // Whatever the start of the turns set off has come back; the next pieces stand alone.
  await settle(5000);
  await pieces('here', 1);
  await pieces('elsewhere', 1);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW * 1000);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  for (const key of Object.keys(seq)) delete seq[key];
  sessions = ['Open chat', 'Background chat', 'Unread chat', ...Array.from({ length: 30 }, (_, i) => `Older chat ${i}`)]
    .map((title, i) => ({
      id: ['open', 'background', 'unread'][i] ?? `older-${i - 3}`, title, hostId: 'local', agentId: 'local-root',
      agentName: 'Primary', agentColor: '#6366f1', projectName: 'Demo', cwd: null, gitBranch: null, model: null,
      provider: null, preview: '', status: 'idle', pinned: false, archived: false,
      createdAt: NOW - 900 * HOUR, updatedAt: NOW - (i + 1) * HOUR + 30, messageCount: 2, source: 'api_server',
    }));
  vi.mocked(ipc.getSessionSeen).mockResolvedValue({ 'local-root:unread': { messageCount: 1, updatedAt: 1 } });
  vi.mocked(ipc.listAllSessions).mockImplementation(async () => ({ sessions, errors: [] }));
  vi.mocked(ipc.getSession).mockImplementation(async (_, id) => sessions.find((s) => s.id === id)!);
  vi.mocked(ipc.getSessionMessages).mockResolvedValue([{ id: 1, role: 'user', content: 'Earlier' }]);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listenRunEvents).mockImplementation(async (fn) => { stream = fn; return () => {}; });
  vi.mocked(ipc.listenSessionTurns).mockImplementation(async (fn) => { startElsewhere = fn; return () => {}; });
  vi.mocked(ipc.subscribeRunEvents).mockResolvedValue(undefined);
  vi.mocked(ipc.getRun).mockResolvedValue({ status: 'running' });
  vi.mocked(ipc.listPendingApprovals).mockResolvedValue({ approvals: [], coverage: [] });
  vi.mocked(sendTurn).mockResolvedValue({ runId: 'here', status: 'running', inputText: 'Continue', images: [] });
});

afterEach(async () => {
  await unmount(app);
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it.each(['here', 'elsewhere'])('does not work the list out again for the pieces of a reply (%s)', async (runId) => {
  await start();
  vi.mocked(sessionLib.filterSessions).mockClear();
  vi.mocked(sessionLib.organizeSessions).mockClear();
  vi.mocked(ipc.getDelegationRouting).mockClear();
  vi.mocked(ipc.listAgentJobs).mockClear();
  await pieces(runId, 10);
  expect(sessionLib.filterSessions).not.toHaveBeenCalled();
  expect(sessionLib.organizeSessions).not.toHaveBeenCalled();
  // The open chat asked the gateway again each time it was given a new copy of its session.
  expect(ipc.getDelegationRouting).not.toHaveBeenCalled();
  expect(ipc.listAgentJobs).not.toHaveBeenCalled();

  // Once per second of a reply, for the time of last activity.
  await settle(1000);
  vi.mocked(sessionLib.organizeSessions).mockClear();
  await pieces(runId, 10);
  expect(sessionLib.organizeSessions).toHaveBeenCalledTimes(1);
});

it('leaves the groups alone while another chat waits for an approval Iris does not stream', async () => {
  const bootstrap = await (await vi.importActual<typeof ipc>('./lib/ipc')).getAppBootstrap();
  bootstrap.config.ui.groupBy = 'project';
  vi.mocked(ipc.getAppBootstrap).mockResolvedValue(bootstrap);
  const pendingApproval: GatewayPendingApproval = {
    agentId: 'local-root', hostId: 'local', sessionId: 'older-20', runId: null, requestId: 'r1', executionGeneration: null,
    tool: 'terminal', command: 'ls', description: null, reason: null, choices: ['once', 'deny'],
  };
  vi.mocked(ipc.listPendingApprovals).mockResolvedValue({ approvals: [pendingApproval], coverage: [] });
  vi.mocked(ipc.listAllSessions).mockImplementation(async () => ({ sessions, errors: [], approvals: [pendingApproval] }));
  await start();
  // A closed group shows its first sessions and the ones that wait for the user.
  expect(row('Older chat 20')).toBeTruthy();
  expect(row('Older chat 19')).toBeUndefined();
  vi.mocked(sessionLib.previewSessions).mockClear();
  await pieces('elsewhere', 10);
  expect(sessionLib.previewSessions).not.toHaveBeenCalled();
});

it('follows each state of a chat in the background: symbol, order and age', async () => {
  await start();
  expect(symbol('Background chat')).toMatchObject({ dataset: { symbol: 'writing' } });
  expect(age('Background chat')).toBe('now');
  expect(titles().slice(0, 4).sort()).toEqual(['Background chat', 'Older chat 0', 'Open chat', 'Unread chat'].sort());

  // Ten minutes without an event, then the next piece: the last to be active is first.
  await settle(600_000);
  await pieces('elsewhere', 1);
  expect(titles()[0]).toBe('Background chat');
  await settle(2000);
  await pieces('here', 1);
  expect(titles()[0]).toBe('Open chat');

  await emit('elsewhere', { event: 'tool.started', tool: 'read_file', tool_call_id: 'c1' });
  expect(symbol('Background chat').getAttribute('aria-label')).toBe('Using read file');
  await emit('elsewhere', { event: 'tool.completed', tool: 'read_file', tool_call_id: 'c1' });
  expect(symbol('Background chat').dataset.symbol).toBe('thinking');
  await emit('elsewhere', { event: 'clarify.request', request_id: 'q1', question: 'Tea or coffee?' });
  expect(symbol('Background chat').getAttribute('aria-label')).toBe('Waiting for your answer');
  await emit('elsewhere', { event: 'run.failed', error: 'No' });
  expect(symbol('Background chat').dataset.symbol).toBe('failed');
});

// One test for each thing a row takes from a run: a value missing from `ListedRun` would leave
// the row as it was. All events fall in the second that is already on the clock, so the time of
// last activity cannot be what brings the change in.
const label = () => symbol('Background chat').getAttribute('aria-label');

it('shows a new status of the run in its row', async () => {
  await start();
  expect(label()).toBe('Writing');
  await emit('elsewhere', { event: 'run.failed', error: 'No' });
  expect(label()).toBe('Failed');
});

it('shows a lost connection in its row, apart from a failure', async () => {
  await start();
  await emit('elsewhere', { event: 'run.interrupted' });
  expect(label()).toBe('Connection lost');
});

it('shows a new activity of the run in its row', async () => {
  await start();
  await emit('elsewhere', { event: 'reasoning.available', text: 'Hm' });
  expect(label()).toBe('Thinking');
});

it('shows the next tool in its row', async () => {
  await start();
  await emit('elsewhere', { event: 'tool.started', tool: 'read_file', tool_call_id: 'c1' });
  expect(label()).toBe('Using read file');
  await emit('elsewhere', { event: 'tool.started', tool: 'terminal', tool_call_id: 'c2' });
  expect(label()).toBe('Using terminal');
});

it('shows the model that answers in its row', async () => {
  await start();
  expect(row('Background chat').textContent).not.toContain('Sonnet');
  // The stream closed early, so Iris asks for the state of the run, which names the model.
  vi.mocked(ipc.getRun).mockResolvedValue({
    status: 'running', runtime: { model: 'claude-sonnet-5-5', provider: 'anthropic' },
  });
  stream({ kind: 'closed', agentId: 'local-root', runId: 'elsewhere', error: null, frame: null });
  await settle();
  expect(label()).toBe('Writing');
  expect(row('Background chat').textContent).toContain('Sonnet');
});

it('shows in its row whether a chat waits for an approval or for an answer', async () => {
  await start();
  await emit('elsewhere', { event: 'approval.request', request_id: 'a1', command: 'ls', choices: ['once', 'deny'] });
  expect(label()).toBe('Waiting for approval');
  await emit('elsewhere', { event: 'approval.responded', request_id: 'a1', choice: 'once' });
  await emit('elsewhere', { event: 'clarify.request', request_id: 'q1', question: 'Tea or coffee?' });
  expect(label()).toBe('Waiting for your answer');
});

it('shows the age of a running chat from its last event', async () => {
  await start();
  // The gateway's own entry for it is an hour old; only the run says it was active just now.
  expect(age('Background chat')).toBe('now');
  expect(age('Unread chat')).toBe('2h');
});

it('marks a background chat as unread once its turn has ended', async () => {
  await start();
  sessions = sessions.map((s) => (s.id === 'background' ? { ...s, messageCount: 4 } : s));
  await emit('elsewhere', { event: 'run.completed', output: 'Done' });
  await settle(2000);
  expect(symbol('Background chat').dataset.symbol).toBe('unread');
  expect(symbol('Unread chat').dataset.symbol).toBe('unread');
  expect(symbol('Older chat 0').dataset.symbol).toBe('read');
});

it('keeps the age of an unread chat current while another one streams', async () => {
  await start();
  expect(age('Unread chat')).toBe('2h');
  await settle(HOUR * 1000);
  await pieces('elsewhere', 1);
  expect(age('Unread chat')).toBe('3h');
});
