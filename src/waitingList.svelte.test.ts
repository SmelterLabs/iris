// @vitest-environment jsdom
/** The waiting list at the amber count and on the opening screen, in the mounted app. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import { SETTLED_SHOWN_MS } from './lib/components/WaitingList.svelte';
import * as ipc from './lib/ipc';
import { onEventsMissed } from './lib/transport';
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
let missEvents: () => void;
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
  // One answer brings a host's sessions with its state and its approvals.
  vi.mocked(ipc.listAllSessions).mockImplementation(async (_opts, hostId) => {
    const allHealth = await ipc.getHostsHealth();
    return {
      sessions: hostId ? sessions.filter((s) => s.hostId === hostId) : sessions,
      errors: [],
      health: (hostId ? allHealth.find((h) => h.hostId === hostId) : allHealth[0]) ?? allHealth[0],
      approvals: await ipc.listPendingApprovals(),
    };
  });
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
  vi.mocked(ipc.listAgentJobs).mockResolvedValue([]);
  const missedListeners = new Set<() => void>();
  vi.mocked(onEventsMissed).mockImplementation((fn) => {
    missedListeners.add(fn);
    return () => missedListeners.delete(fn);
  });
  missEvents = () => missedListeners.forEach((fn) => fn());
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
  vi.mocked(ipc.listAgentJobs).mockResolvedValue([failedJob]);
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

it('closes when the last failed job goes by itself', async () => {
  vi.mocked(ipc.listPendingApprovals).mockResolvedValue([listed('one', 'ls'), listed('two', 'pwd')]);
  vi.mocked(ipc.listAgentJobs).mockResolvedValue([failedJob]);
  await start();
  await openList();
  vi.mocked(ipc.listPendingApprovals).mockResolvedValue([]);
  missEvents();
  await settle();
  await settle(SETTLED_SHOWN_MS);
  expect(items(popover()!)).toHaveLength(0);
  expect(popover()!.querySelector('[data-failed-item]')).not.toBeNull();
  vi.mocked(ipc.listAgentJobs).mockResolvedValue([{ ...failedJob, lastStatus: 'ok', lastError: null }]);
  window.dispatchEvent(new Event('focus'));
  await settle(10_000);
  expect(popover()).toBeNull();
});

it('reads approvals and jobs again after missed updates', async () => {
  vi.mocked(ipc.listPendingApprovals).mockResolvedValue([listed('one', 'ls'), listed('two', 'pwd')]);
  await start();
  await openList();
  expect(query('[data-failed-item]')).toBeNull();
  vi.mocked(ipc.listPendingApprovals).mockResolvedValue([listed('two', 'pwd'), listed('three', 'whoami')]);
  vi.mocked(ipc.listAgentJobs).mockResolvedValue([failedJob]);
  missEvents();
  await settle(10_000);
  expect(items(popover()!).map((el) => el.querySelector('.font-semibold')!.textContent)).toEqual(['Two', 'Three']);
  expect(popover()!.querySelector('[data-failed-item]')!.textContent).toContain('Log not found');
});

it('allows a long command only once its end was in view, and denies it from the start', async () => {
  // jsdom has no layout: a command's box shows 100 of its 500 pixels.
  const isLong = (el: Element) => el.matches('[data-approval-text="command"]') && el.textContent!.includes('long');
  const heights = [
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(() => 100),
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
      return isLong(this) ? 500 : 100;
    }),
  ];
  try {
    vi.mocked(ipc.listPendingApprovals).mockResolvedValue([listed('one', 'long one'), listed('two', 'long two')]);
    await start();
    await openList();
    const button = (row: number, label: string) =>
      [...items(popover()!)[row].querySelectorAll('button')].find((b) => b.textContent!.trim() === label)!;
    const scrollTo = async (top: number) => {
      const box = items(popover()!)[0].querySelector<HTMLElement>('[data-approval-text="command"]')!;
      box.scrollTop = top;
      box.dispatchEvent(new Event('scroll'));
      await settle();
    };
    const states = () => [0, 1].map((row) => [button(row, 'Deny').disabled, button(row, 'Approve Once').disabled]);
    const hints = () => items(popover()!).map((row) => row.querySelector('[data-approval-unread]') !== null);
    expect(states()).toEqual([[false, true], [false, true]]);
    expect(hints()).toEqual([true, true]);
    await scrollTo(200);
    button(0, 'Approve Once').click();
    await settle();
    expect(ipc.respondPendingApproval).not.toHaveBeenCalled();
    await scrollTo(400);
    // Only the command that was read.
    expect(states()).toEqual([[false, false], [false, true]]);
    expect(hints()).toEqual([false, true]);
    button(1, 'Deny').click();
    await settle();
    button(0, 'Approve Once').click();
    await settle();
    expect(vi.mocked(ipc.respondPendingApproval).mock.calls.map((c) => c[1])).toMatchObject([
      { requestId: 'req-two', choice: 'deny' }, { requestId: 'req-one', choice: 'once' },
    ]);
  } finally {
    heights.forEach((spy) => spy.mockRestore());
  }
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

it('does not ask an agent for its models over and over when it cannot answer', async () => {
  vi.mocked(ipc.getHostsHealth).mockImplementation(async () =>
    [{ hostId: 'local', name: 'Local Gateway', online: false, status: 'offline' } as HostHealthStatus]);
  // Stops a loop, which would otherwise never give the test a chance to fail.
  vi.mocked(ipc.getModelOptions).mockImplementation(() =>
    vi.mocked(ipc.getModelOptions).mock.calls.length > 20 ? new Promise(() => {}) : Promise.reject(new Error('offline')));
  await start();
  await settle(5000);
  const asked = vi.mocked(ipc.getModelOptions).mock.calls.length;
  expect(asked).toBeGreaterThan(0);
  expect(asked).toBeLessThan(5);
  // Once the hosts are read again, it is asked again.
  missEvents();
  await settle(1000);
  expect(vi.mocked(ipc.getModelOptions).mock.calls.length).toBeGreaterThan(asked);
});

it('lists what waits and failed under the box in place of the ideas, until a new chat is asked for', async () => {
  vi.mocked(ipc.listPendingApprovals).mockResolvedValue([listed('one', 'ls -la')]);
  vi.mocked(ipc.listAgentJobs).mockResolvedValue([failedJob]);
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
  missEvents();
  await settle();
  expect(query('[data-waiting-note]')!.textContent).toContain(`${host.name} is offline`);
  expect(query('[data-settled-note]')!.textContent).toContain('stopped answering');
  await settle(SETTLED_SHOWN_MS);
  // With nothing left to list, the note stays under the ideas.
  expect(opening()).toBeNull();
  expect(query('[data-waiting-note]')!.textContent).toContain(`${host.name} is offline`);
});

it('shows a healthy agent failed job immediately while another agent job read is hung', async () => {
  const baseBootstrap = (await vi.importActual<typeof ipc>('./lib/ipc').then((m) => m.getAppBootstrap())) as AppBootstrap;
  const multiBootstrap: AppBootstrap = {
    ...baseBootstrap,
    config: {
      ...baseBootstrap.config,
      hosts: [
        baseBootstrap.config.hosts[0],
        { id: 'remote', name: 'Remote Host', baseUrl: 'http://127.0.0.1:15004', secretRef: 'iris:host:remote' },
      ],
      agents: [
        baseBootstrap.config.agents[0],
        { id: 'remote-hung', hostId: 'remote', profile: null, name: 'Remote Agent', color: '#ef4444', defaultProject: null },
      ],
    },
  };
  vi.mocked(ipc.getAppBootstrap).mockResolvedValue(multiBootstrap);
  vi.mocked(ipc.getHostsHealth).mockResolvedValue([
    { hostId: 'local', name: baseBootstrap.config.hosts[0].name, online: true, status: 'ok' } as HostHealthStatus,
    { hostId: 'remote', name: 'Remote Host', online: true, status: 'ok' } as HostHealthStatus,
  ]);
  let rejectHung!: (err: Error) => void;
  vi.mocked(ipc.listAgentJobs).mockImplementation((agentId) => {
    if (agentId === 'local-root') return Promise.resolve([failedJob]);
    return new Promise((_, reject) => (rejectHung = reject));
  });
  await start();
  expect(ipc.listAllJobs).not.toHaveBeenCalled();
  expect(ipc.listAgentJobs).toHaveBeenCalledTimes(2);
  expect(opening()!.textContent).toContain('Nightly check');

  rejectHung(new Error('timed out'));
  await settle();
  expect(opening()!.textContent).toContain('Nightly check');
  expect(query('[data-waiting-note]')!.textContent).toContain('Not everything on Remote Host could be read');
});
