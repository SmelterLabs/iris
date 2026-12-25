// @vitest-environment jsdom
/** The waiting list at the amber count and on the opening screen, in the mounted app. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import { SETTLED_SHOWN_MS } from './lib/components/WaitingList.svelte';
import * as ipc from './lib/ipc';
import { onEventStreamReconnected } from './lib/transport';
import type { AppBootstrap, GatewayPendingApproval, HostHealthStatus, JobRecord, RunStreamPayload, SessionSummary, SessionTurnEvent } from './lib/types';

vi.mock('./lib/transport', { spy: true });
vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/attachmentsIpc', { spy: true });

const sessions = ['One', 'Two', 'Three'].map((title, i): SessionSummary => ({
  id: title.toLowerCase(), title, hostId: 'local', agentId: 'local-root', agentName: 'Primary',
  agentColor: '#6366f1', projectName: 'Demo', cwd: null, gitBranch: null, model: null,
  provider: null, preview: '', status: 'idle', pinned: false, archived: false,
  createdAt: 1, updatedAt: 9 - i, messageCount: 2, source: 'api_server',
}));
const failedJob = {
  id: 'job-1', hostId: 'local', agentId: 'local-root', agentName: 'Primary', name: 'Nightly check', prompt: 'Check',
  scheduleDisplay: 'daily', schedule: null, enabled: true, state: 'scheduled', model: null, provider: null, nextRunAt: null,
  lastRunAt: '2026-01-02T03:50:00Z', pausedReason: null, lastStatus: 'error', lastError: 'Log not found',
} as JobRecord;
const listed = (sessionId: string, command: string): GatewayPendingApproval => ({
  agentId: 'local-root', hostId: 'local', sessionId, requestId: `req-${sessionId}`, runId: null,
  executionGeneration: 3, tool: 'terminal', command, description: null, reason: null, choices: ['once', 'always', 'session', 'deny'],
});

let app: ReturnType<typeof mount>;
let stream: (event: RunStreamPayload) => void;
let startTurn: (event: SessionTurnEvent) => void;
let reconnect: () => void;
let seq = 0;
const query = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector);
const popover = () => query('[data-waiting-popover]');
const opening = () => query('[data-new-chat-extras] [data-waiting-list]');
const count = () => [...document.querySelectorAll<HTMLButtonElement>('header button')].find((b) => /Pending|Waiting/.test(b.textContent!));
const items = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>('[data-waiting-item]')];
const buttons = (root: ParentNode) => [...root.querySelectorAll('button')].map((b) => b.textContent!.trim());
const press = (root: ParentNode, label: string) =>
  [...root.querySelectorAll('button')].find((b) => b.textContent!.trim() === label)!.click();
const openChat = () => vi.mocked(ipc.setActiveSessionHint).mock.lastCall?.[1];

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
const ask = async (id: string, seconds: number) => {
  await begin(id);
  await emit(id, { event: 'approval.request', request_id: `ask-${id}`, command: `run ${id}`, choices: ['once', 'session', 'always', 'deny'],
    execution_generation: 1, timeout_s: seconds });
};
async function start() {
  app = mount(App, { target: document.body });
  await settle();
  await settle();
}
async function openList() {
  count()!.click();
  await settle(1000);
}

beforeEach(() => {
  seq = 0;
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions, errors: [] });
  vi.mocked(ipc.getSession).mockImplementation(async (_agent, id) => sessions.find((s) => s.id === id)!);
  vi.mocked(ipc.getSessionMessages).mockResolvedValue([{ id: 1, role: 'user', content: 'Continue' }]);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listenRunEvents).mockImplementation(async (fn) => { stream = fn; return () => {}; });
  vi.mocked(ipc.listenSessionTurns).mockImplementation(async (fn) => { startTurn = fn; return () => {}; });
  vi.mocked(ipc.subscribeRunEvents).mockResolvedValue(undefined);
  vi.mocked(ipc.setActiveSessionHint).mockResolvedValue(undefined as never);
  vi.mocked(ipc.approveRun).mockResolvedValue({});
  vi.mocked(ipc.respondPendingApproval).mockResolvedValue({});
  vi.mocked(ipc.listPendingApprovals).mockResolvedValue([]);
  vi.mocked(ipc.listAllJobs).mockResolvedValue({ jobs: [], errors: [] });
  vi.mocked(onEventStreamReconnected).mockImplementation((fn) => { reconnect = fn; return () => {}; });
});

afterEach(async () => {
  await unmount(app);
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('opens the chat with one thing waiting, and the list with more', async () => {
  await start();
  await ask('two', 300);
  expect(count()!.textContent).toContain('1 Approval Pending');
  count()!.click();
  await settle();
  expect(popover()).toBeNull();
  expect(openChat()).toBe('two');

  await ask('one', 60);
  await begin('three');
  await emit('three', { event: 'clarify.request', request_id: 'q', execution_generation: 1, question: 'Which branch?', choices: ['main'] });
  vi.mocked(ipc.listAllJobs).mockResolvedValue({ jobs: [failedJob], errors: [] });
  await openList();
  // Still over the chat that was open; soonest first, a question without a deadline last.
  expect(openChat()).toBe('two');
  expect(items(popover()!).map((el) => el.querySelector('.font-semibold')!.textContent)).toEqual(['One', 'Two', 'Three']);
  const [first, , third] = items(popover()!);
  expect(first.textContent).toContain('run one');
  expect(first.querySelector('[data-time-left]')!.textContent).toMatch(/^0:5\d left$/);
  expect(buttons(first)).toEqual(['Deny', 'Open chat', 'Approve Once']);
  expect(third.textContent).toContain('Which branch?');
  expect(buttons(third)).toEqual(['Open chat']);
  expect(query('[data-failed-item]')!.textContent).toContain('Log not found');

  press(third, 'Open chat');
  await settle();
  expect(popover()).toBeNull();
  expect(openChat()).toBe('three');
  expect(ipc.approveRun).not.toHaveBeenCalled();
  expect(count()!.textContent).toContain('3 Waiting for You');
});

it('answers the request that was pressed, and never two with a double click', async () => {
  await start();
  await ask('one', 60);
  await ask('two', 300);
  await openList();
  press(items(popover()!)[0], 'Approve Once');
  await settle();
  // The answered row keeps its place with its buttons off.
  expect(items(popover()!)[0].textContent).toContain('Approved once.');
  press(items(popover()!)[0], 'Approve Once');
  press(items(popover()!)[0], 'Deny');
  await settle();
  expect(vi.mocked(ipc.approveRun).mock.calls.map((c) => [c[1], c[2]])).toEqual([
    ['run-one', { request_id: 'ask-one', execution_generation: 1, choice: 'once' }],
  ]);
  await settle(SETTLED_SHOWN_MS);
  expect(items(popover()!)).toHaveLength(1);
  // The rows just moved: a press this soon was meant for the one before.
  press(items(popover()!)[0], 'Approve Once');
  await settle();
  expect(ipc.approveRun).toHaveBeenCalledTimes(1);
  await settle(1000);
  press(items(popover()!)[0], 'Deny');
  await settle();
  expect(vi.mocked(ipc.approveRun).mock.calls[1][2]).toMatchObject({ request_id: 'ask-two', choice: 'deny' });
  await settle(SETTLED_SHOWN_MS);
  expect(popover()).toBeNull();
});

it('switches the buttons off when another device answered or the time ran out', async () => {
  await start();
  await ask('one', 60);
  await ask('two', 20);
  await openList();
  await emit('one', { event: 'approval.settled', request_id: 'ask-one', choice: 'once' });
  const row = (id: string) => items(popover()!).find((el) => el.textContent!.includes(`run ${id}`))!;
  const off = (id: string) => ['Deny', 'Approve Once'].map((label) =>
    [...row(id).querySelectorAll('button')].find((b) => b.textContent!.trim() === label)!.disabled);
  expect(off('one')).toEqual([true, true]);
  expect(row('one').textContent).toContain('answered in another app');
  expect(off('two')).toEqual([false, false]);
  await settle(20_000);
  expect(off('two')).toEqual([true, true]);
  expect(row('two').textContent).toContain('continued without running');
  expect(count()).toBeUndefined();
  expect(ipc.approveRun).not.toHaveBeenCalled();
});

it('says so when the answer came too late, and when it could not be sent', async () => {
  vi.mocked(ipc.listPendingApprovals).mockResolvedValue([listed('one', 'ls'), listed('two', 'pwd')]);
  await start();
  await openList();
  vi.mocked(ipc.respondPendingApproval).mockRejectedValueOnce(new Error('gateway returned HTTP 503'));
  press(items(popover()!)[0], 'Approve Once');
  await settle();
  expect(query('[data-answer-error]')!.textContent).toContain('HTTP 503');
  vi.mocked(ipc.respondPendingApproval).mockRejectedValueOnce(new Error('HTTP 409: approval_not_pending'));
  press(items(popover()!)[0], 'Approve Once');
  await settle();
  expect(query('[data-settled-note]')!.textContent).toContain('Your choice was not applied');
});

it('closes on Escape and on a press outside, and answers nothing', async () => {
  vi.mocked(ipc.listPendingApprovals).mockResolvedValue([listed('one', 'ls'), listed('two', 'pwd')]);
  await start();
  await openList();
  expect(document.activeElement).toBe(popover());
  for (const key of ['a', 'y', 'Enter']) document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await settle();
  expect(popover()).toBeNull();
  expect(document.activeElement).toBe(count());
  await openList();
  document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  await settle();
  expect(popover()).toBeNull();
  expect(ipc.respondPendingApproval).not.toHaveBeenCalled();
});

it('opens on a new chat with the saved requests and ideas, and leaves no row behind', async () => {
  await start();
  expect(query('[data-new-chat-heading]')!.textContent).toContain('What should Primary work on?');
  expect(document.activeElement).toBe(query('[data-composer] textarea'));
  expect(query('[data-ideas]')).not.toBeNull();
  expect(opening()).toBeNull();
  expect(query('[data-waiting-note]')).toBeNull();
  expect(query('aside')!.textContent).not.toContain('Untitled session');
  // Back from another view it is there again.
  window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', ctrlKey: true }));
  await settle();
  expect(query('[data-new-chat-heading]')).toBeNull();
  [...document.querySelectorAll<HTMLElement>('header nav button')][0].click();
  await settle();
  expect(query('[data-new-chat-heading]')).not.toBeNull();
});

it('lists what waits and failed under the box in place of the ideas, until a new chat is asked for', async () => {
  vi.mocked(ipc.listPendingApprovals).mockResolvedValue([listed('one', 'ls -la')]);
  vi.mocked(ipc.listAllJobs).mockResolvedValue({ jobs: [failedJob], errors: [] });
  await start();
  expect(opening()!.textContent).toContain('ls -la');
  expect(opening()!.textContent).toContain('Nightly check');
  expect(query('[data-ideas]')).toBeNull();
  expect(buttons(items(opening()!)[0])).not.toContain('Always Allow');

  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true }));
  await settle();
  expect(opening()).toBeNull();
  expect(query('[data-ideas]')).not.toBeNull();
});

it('names a host it cannot see and never lets its requests pass as answered', async () => {
  const bootstrap = (await vi.importActual<typeof ipc>('./lib/ipc').then((m) => m.getAppBootstrap())) as AppBootstrap;
  const host = bootstrap.config.hosts[0];
  const health = (online: boolean) => [{ hostId: host.id, name: host.name, online, status: online ? 'ok' : 'offline' } as HostHealthStatus];
  vi.mocked(ipc.getHostsHealth).mockResolvedValue(health(true));
  vi.mocked(ipc.listPendingApprovals).mockResolvedValue([{ ...listed('one', 'ls'), hostId: host.id }]);
  await start();
  expect(query('[data-waiting-note]')).toBeNull();
  vi.mocked(ipc.getHostsHealth).mockResolvedValue(health(false));
  vi.mocked(ipc.listPendingApprovals).mockResolvedValue([]);
  reconnect();
  await settle();
  expect(query('[data-waiting-note]')!.textContent).toContain(`${host.name} is offline`);
  expect(query('[data-settled-note]')!.textContent).toContain('stopped answering');
  await settle(SETTLED_SHOWN_MS);
  // With nothing left to list, the note stays under the ideas.
  expect(opening()).toBeNull();
  expect(query('[data-waiting-note]')!.textContent).toContain(`${host.name} is offline`);
});
