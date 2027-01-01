// @vitest-environment jsdom
/** A choice on the approval card reaches the gateway for the request it was made on, or not at all. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import { sendTurn } from './lib/attachmentsIpc';
import * as ipc from './lib/ipc';
import { onEventsMissed } from './lib/transport';
import type { GatewayPendingApproval, RunStreamPayload, SessionSummary } from './lib/types';

vi.mock('./lib/transport', { spy: true });
vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/attachmentsIpc', { spy: true });

const session: SessionSummary = {
  id: 'first', title: 'First', hostId: 'local', agentId: 'local-root', agentName: 'Primary',
  agentColor: '#6366f1', projectName: 'Demo', cwd: null, gitBranch: null, model: null,
  provider: null, preview: '', status: 'idle', pinned: false, archived: false,
  createdAt: 1, updatedAt: 1, messageCount: 2, source: 'api_server',
};

let app: ReturnType<typeof mount>;
let stream: (event: RunStreamPayload) => void;
let refresh: () => void;
let seq = 0;
const card = () => document.querySelector<HTMLElement>('[data-approval-state="active"]');
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === label)!;

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flushSync();
}

async function emit(body: Record<string, unknown>) {
  seq += 1;
  const json = { ...body, seq };
  stream({ kind: 'frame', agentId: 'local-root', runId: 'reply', error: null,
    frame: { id: String(seq), event: null, data: JSON.stringify(json), json } });
  await settle();
}

const ask = (id: string, command: string, extra: Record<string, unknown> = { execution_generation: 1 }) =>
  emit({ event: 'approval.request', request_id: id, command, choices: ['once', 'deny'], ...extra });

async function open() {
  app = mount(App, { target: document.body });
  await settle();
  const rows = [...document.querySelectorAll<HTMLElement>('aside button span.truncate.block')];
  rows.find((row) => row.textContent?.trim() === 'First')!.click();
  await settle();
}

async function startTurn() {
  await open();
  const input = document.querySelector('textarea')!;
  input.value = 'Continue';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
}

beforeEach(() => {
  seq = 0;
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  // One answer brings a host's sessions with its state and its approvals.
  vi.mocked(ipc.listAllSessions).mockImplementation(async () => {
    const pending = await ipc.listPendingApprovals();
    return {
      sessions: [session],
      errors: [],
      health: (await ipc.getHostsHealth())[0],
      approvals: pending.approvals,
      approvalCoverage: pending.coverage,
    };
  });
  vi.mocked(ipc.getSession).mockResolvedValue(session);
  vi.mocked(ipc.getSessionMessages).mockResolvedValue([{ id: 1, role: 'user', content: 'Continue' }]);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listenRunEvents).mockImplementation(async (fn) => { stream = fn; return () => {}; });
  vi.mocked(ipc.subscribeRunEvents).mockResolvedValue(undefined);
  const listeners = new Set<() => void>();
  vi.mocked(onEventsMissed).mockImplementation((fn) => { listeners.add(fn); return () => listeners.delete(fn); });
  refresh = () => listeners.forEach((fn) => fn());
  vi.mocked(ipc.approveRun).mockResolvedValue({});
  vi.mocked(ipc.answerRunQuestion).mockResolvedValue({} as never);
  vi.mocked(ipc.respondPendingApproval).mockResolvedValue({});
  vi.mocked(sendTurn).mockResolvedValue({ runId: 'reply', status: 'running', inputText: 'Continue', images: [] });
});

afterEach(async () => {
  await unmount(app);
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('keeps the first request on the card and lets a double click answer only that one', async () => {
  await startTurn();
  await ask('req-1', 'ls build');
  await settle(1000);
  await ask('req-2', 'rm -rf build');
  expect(card()!.textContent).toContain('ls build');
  expect(card()!.textContent).toContain('1 more waiting');

  button('Approve Once').click();
  await settle();
  expect(card()!.textContent).toContain('rm -rf build');
  button('Approve Once').click();
  await settle();
  expect(vi.mocked(ipc.approveRun).mock.calls.map((call) => call[2])).toEqual([
    { request_id: 'req-1', execution_generation: 1, choice: 'once' },
  ]);

  await settle(1000);
  button('Deny').click();
  await settle();
  expect(vi.mocked(ipc.approveRun).mock.calls[1][2]).toEqual({
    request_id: 'req-2', execution_generation: 1, choice: 'deny',
  });
  expect(card()).toBeNull();
});

it('sends nothing when the request changed while the answer was being prepared', async () => {
  await startTurn();
  // Without a generation on the event the run is read first, which takes a moment.
  let answerPoll!: (run: Record<string, unknown>) => void;
  vi.mocked(ipc.getRun).mockReturnValue(new Promise((resolve) => (answerPoll = resolve)));
  await ask('req-1', 'ls build', {});
  await ask('req-2', 'rm -rf build', {});
  await settle(1000);
  button('Approve Once').click();
  await emit({ event: 'approval.settled', request_id: 'req-1' });
  expect(card()!.textContent).toContain('rm -rf build');
  answerPoll({ status: 'waiting_for_approval', execution_generation: 1 });
  await settle();
  expect(ipc.approveRun).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('Nothing was sent');
  expect(card()!.textContent).toContain('rm -rf build');
});

const askUnnamed = (command: string) =>
  emit({ event: 'approval.request', command, choices: ['once', 'session', 'always', 'deny'] });

it.each([
  ['lists one approval without its command', async () => ({
    status: 'waiting_for_approval', execution_generation: 1, pending_controls: [{ kind: 'approval', prompt_id: 'req-2' }],
  })],
  ['lists no approvals', async () => ({ status: 'waiting_for_approval' })],
  ['cannot be read', async () => { throw new Error('gateway returned HTTP 503'); }],
])('allows no unnamed request while another waits when the run status %s', async (_status, readRun) => {
  await startTurn();
  vi.mocked(ipc.getRun).mockImplementation(readRun);
  // The gateway may have given up on the first one without saying so.
  await askUnnamed('ls build');
  await askUnnamed('rm -rf build');
  await settle(1000);
  for (const label of ['Approve Once', 'Allow Session', 'Always Allow']) {
    button(label).click();
    await settle();
  }
  expect(ipc.getRun).toHaveBeenCalledTimes(3);
  expect(ipc.approveRun).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('Nothing was sent');
  expect(card()!.textContent).toContain('ls build');
});

it('allows an unnamed request once it is the only one, after the one before it was denied', async () => {
  await startTurn();
  vi.mocked(ipc.getRun).mockResolvedValue({ status: 'waiting_for_approval' });
  await askUnnamed('ls build');
  await askUnnamed('rm -rf build');
  await settle(1000);
  button('Deny').click();
  await settle();
  expect(card()!.textContent).toContain('rm -rf build');
  await settle(1000);
  button('Approve Once').click();
  await settle();
  expect(vi.mocked(ipc.approveRun).mock.calls.map((call) => call[2])).toEqual([{ choice: 'deny' }, { choice: 'once' }]);
  expect(card()).toBeNull();
});

it('allows an unnamed request only when the run can say that it is the one waiting', async () => {
  await startTurn();
  await askUnnamed('ls build');
  await settle(1000);
  vi.mocked(ipc.getRun).mockRejectedValueOnce(new Error('gateway returned HTTP 503'));
  button('Approve Once').click();
  await settle();
  expect(document.body.textContent).toContain('could not be asked what is waiting');
  vi.mocked(ipc.getRun).mockResolvedValueOnce({ status: 'waiting_for_approval', approval: { command: 'rm -rf build' } });
  button('Approve Once').click();
  await settle();
  expect(document.body.textContent).toContain('waiting on a different approval');
  expect(ipc.approveRun).not.toHaveBeenCalled();
  // A refusal runs nothing, so it is never held back.
  vi.mocked(ipc.getRun).mockRejectedValueOnce(new Error('gateway returned HTTP 503'));
  button('Deny').click();
  await settle();
  expect(vi.mocked(ipc.approveRun).mock.calls.map((call) => call[2])).toEqual([{ choice: 'deny' }]);
});

it('answers a question only while it is the one on the card', async () => {
  await startTurn();
  const askQuestion = (id: string, question: string) =>
    emit({ event: 'clarify.request', request_id: id, execution_generation: 1, question, choices: ['Yes', 'No'] });
  await askQuestion('q-1', 'Keep the notes?');
  await settle(1000);
  await askQuestion('q-2', 'Delete the notes?');
  button('Yes').click();
  await settle();
  expect(ipc.answerRunQuestion).not.toHaveBeenCalled();
  await settle(1000);
  button('Yes').click();
  await settle();
  expect(vi.mocked(ipc.answerRunQuestion).mock.calls.map((call) => [call[2], call[4]])).toEqual([['q-2', 'Yes']]);
});

it('allows no unnamed request when another one arrives while the run status is read', async () => {
  await startTurn();
  let answerPoll!: (run: Record<string, unknown>) => void;
  vi.mocked(ipc.getRun).mockReturnValue(new Promise((resolve) => (answerPoll = resolve)));
  await askUnnamed('ls build');
  await settle(1000);
  button('Approve Once').click();
  await askUnnamed('rm -rf build');
  answerPoll({ status: 'waiting_for_approval', execution_generation: 1, pending_controls: [{ kind: 'approval', prompt_id: 'req-2' }] });
  await settle();
  expect(ipc.approveRun).not.toHaveBeenCalled();
  expect(card()!.textContent).toContain('ls build');
});

it('answers listed approvals one by one, in the order they were first seen', async () => {
  const listed = (requestId: string, command: string): GatewayPendingApproval => ({
    agentId: 'local-root', hostId: 'local', sessionId: 'first', requestId, runId: null,
    executionGeneration: 3, tool: 'terminal', command, description: null, reason: null, choices: ['once', 'deny'],
  });
  vi.mocked(ipc.listPendingApprovals).mockResolvedValue({
    approvals: [listed('req-1', 'ls build')],
    coverage: [{ agentId: 'local-root', hostId: 'local', status: 'current' }],
  });
  await open();
  await settle(1000);
  vi.mocked(ipc.listPendingApprovals).mockResolvedValue({
    approvals: [listed('req-2', 'rm -rf build'), listed('req-1', 'ls build')],
    coverage: [{ agentId: 'local-root', hostId: 'local', status: 'current' }],
  });
  refresh();
  await settle();
  expect(card()!.textContent).toContain('ls build');
  button('Approve Once').click();
  await settle();
  expect(card()!.textContent).toContain('rm -rf build');
  button('Approve Once').click();
  await settle();
  expect(vi.mocked(ipc.respondPendingApproval).mock.calls.map((call) => call[1].requestId)).toEqual(['req-1']);
});
