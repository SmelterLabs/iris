// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AgentsTab from './AgentsTab.svelte';
import { railRequests } from '../railRequests.svelte';
import SubagentStage from './SubagentStage.svelte';
import { subagentInspection } from '../subagentInspection.svelte';
import type { SessionSubagentRoster } from '../subagents';
import {
  appendTaskOutput,
  taskKey,
  TASK_LIST_POLL_MS,
  TASK_OUTPUT_CHUNK_CHARS,
  TASK_OUTPUT_KEEP_CHARS,
  type BackgroundTaskApi,
} from '../backgroundTasks';
import { confirmDialogState, settleConfirmDialog } from '../confirmDialog.svelte';
import type { RightRailContext } from '../rightRailTabs';
import type {
  BackgroundTask,
  BackgroundTaskControlResult,
  BackgroundTaskList,
  BackgroundTaskOutput,
  BackgroundTaskSource,
  SessionSummary,
} from '../types';
import BackgroundTasksPanel, {
  _resetBackgroundTaskScopeForTest,
} from './BackgroundTasksPanel.svelte';

const demoSession: SessionSummary = {
  id: 'sess-1',
  agentId: 'agent-alpha',
  agentName: 'Agent Alpha',
  agentColor: '#38bdf8',
  hostId: 'host-local',
  title: 'Demo Session',
  preview: '',
  projectName: 'demo-app',
  cwd: '/workspace/demo-app',
  gitBranch: 'main',
  model: null,
  provider: null,
  status: 'idle',
  messageCount: 4,
  createdAt: 1_797_000_000,
  updatedAt: 1_797_000_000,
  source: 'local',
  pinned: false,
  archived: false,
};

function task(overrides: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    id: 'proc_devserver001',
    agentId: 'agent-alpha',
    agentName: 'Agent Alpha',
    agentColor: '#38bdf8',
    hostId: 'host-local',
    hostName: 'Local',
    profile: 'default',
    sessionId: 'sess-1',
    sessionKey: null,
    command: 'pnpm run dev --port 5173',
    label: 'pnpm run dev --port 5173',
    cwd: '/workspace/demo-app',
    status: 'running',
    startedAt: 1_797_000_000,
    exitedAt: null,
    elapsedSecs: 65,
    pid: 4242,
    exitCode: null,
    completionReason: null,
    detached: false,
    lastOutputLine: 'ready in 412 ms',
    canStop: true,
    canPause: true,
    canResume: false,
    ...overrides,
  };
}

const betaTask = () =>
  task({
    id: 'proc_docsbuild003',
    agentId: 'agent-beta',
    agentName: 'Agent Beta',
    agentColor: '#f59e0b',
    profile: 'docs',
    sessionId: 'sess-9',
    command: 'pnpm run docs:watch',
    label: 'pnpm run docs:watch',
    elapsedSecs: 600,
    lastOutputLine: 'watching for changes',
    canPause: false,
  });

function source(overrides: Partial<BackgroundTaskSource> = {}): BackgroundTaskSource {
  return {
    agentId: 'agent-alpha',
    agentName: 'Agent Alpha',
    agentColor: '#38bdf8',
    hostId: 'host-local',
    hostName: 'Local',
    profile: 'default',
    supported: true,
    reason: null,
    message: null,
    capabilities: { stop: true, pause: true, log: true },
    truncated: false,
    ...overrides,
  };
}

const listOf = (tasks: BackgroundTask[], sources = [source()]): BackgroundTaskList => ({
  supported: sources.some((s) => s.supported),
  tasks,
  truncated: false,
  sources,
});

function output(overrides: Partial<BackgroundTaskOutput> = {}): BackgroundTaskOutput {
  return {
    supported: true,
    reason: null,
    message: null,
    found: true,
    id: 'proc_devserver001',
    status: 'running',
    exitCode: null,
    output: 'VITE ready in 412 ms\nLocal: http://localhost:5173/\n',
    cursor: 52,
    reset: false,
    truncated: false,
    task: null,
    ...overrides,
  };
}

function controlled(
  action: BackgroundTaskControlResult['action'],
  overrides: Partial<BackgroundTaskControlResult> = {},
): BackgroundTaskControlResult {
  return {
    supported: true,
    reason: null,
    found: true,
    ok: true,
    id: 'proc_devserver001',
    action,
    status: 'running',
    code: 'stopped',
    message: '',
    task: null,
    ...overrides,
  };
}

function fakeApi(overrides: Partial<BackgroundTaskApi> = {}) {
  const api = {
    list: vi.fn<BackgroundTaskApi['list']>(async () => listOf([task()])),
    listAll: vi.fn<BackgroundTaskApi['listAll']>(async () =>
      listOf(
        [task(), betaTask()],
        [source(), source({ agentId: 'agent-beta', agentName: 'Agent Beta' })],
      ),
    ),
    output: vi.fn<BackgroundTaskApi['output']>(async () => output()),
    control: vi.fn<BackgroundTaskApi['control']>(async (_agent, _id, action) => controlled(action)),
  } satisfies BackgroundTaskApi;
  return Object.assign(api, overrides) as typeof api;
}

let mounted: Record<string, unknown> | null = null;

/** Let the pending calls answer and the page catch up. */
async function settle() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  flushSync();
}

async function render(
  api: BackgroundTaskApi,
  context: Partial<RightRailContext> = {},
  active = true,
) {
  const props = $state({
    active,
    api,
    context: { session: demoSession, ...context } as RightRailContext,
  });
  mounted = mount(BackgroundTasksPanel, { target: document.body, props });
  flushSync();
  await settle();
  return props;
}

const q = <T extends HTMLElement = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector);
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-background-task]')];
const row = (id: string) => q(`[data-background-task="${id}"]`)!;

async function click(selector: string, within: ParentNode = document) {
  within.querySelector<HTMLButtonElement>(selector)!.click();
  flushSync();
  await settle();
}

beforeEach(() => {
  _resetBackgroundTaskScopeForTest();
});

afterEach(() => {
  if (mounted) {
    unmount(mounted);
    mounted = null;
  }
  railRequests.clear();
  subagentInspection.clear();
  settleConfirmDialog(false);
  document.body.innerHTML = '';
  vi.useRealTimers();
});

function requestTask(target = task()) {
  railRequests.showTask({
    agentId: demoSession.agentId, sessionId: demoSession.id,
    hostId: target.hostId, key: taskKey(target),
  });
  flushSync();
}

describe('task detail in Agents', () => {
  it('waits for the active tab and reveals the exact finished task in All profiles', async () => {
    const api = fakeApi();
    const props = await render(api);
    await click('[data-task-scope-all]');
    props.active = false;
    flushSync();
    const finished = task({ status: 'exited', canStop: false, canPause: false });
    const other = betaTask();
    other.hostId = 'host-other';
    other.id = finished.id;
    api.listAll.mockResolvedValue(listOf([other, finished]));
    requestTask(finished);
    expect(api.output).not.toHaveBeenCalled();
    props.active = true;
    flushSync();
    await settle();
    expect(railRequests.task).toBeNull();
    expect(q('[data-background-tasks]')!.dataset.taskScope).toBe('all');
    expect(q('[data-tasks-finished-toggle]')!.getAttribute('aria-expanded')).toBe('true');
    expect(q('.iris-task-row-open')!.getAttribute('data-task-status')).toBe('exited');
    expect(api.output).toHaveBeenCalledExactlyOnceWith(finished.agentId, finished.id, { tailLines: 300 });
    expect(document.activeElement).toBe(q('.iris-task-row-open [data-task-toggle-output]'));
  });

  it('honors the newest drawer click during an older list read and cancels on scope change', async () => {
    const api = fakeApi();
    let resolve!: (answer: BackgroundTaskList) => void;
    api.list.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    await render(api);
    const latest = task({ id: 'latest' });
    requestTask();
    requestTask(latest);
    api.list.mockResolvedValue(listOf([task(), latest]));
    resolve(listOf([task()]));
    await settle();
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(api.output).toHaveBeenCalledExactlyOnceWith(latest.agentId, latest.id, { tailLines: 300 });
    await click('[data-task-scope-all]');
    expect(q('[data-task-output]')).toBeNull();
    await click('[data-task-scope-chat]');
    expect(q('[data-task-output]')).toBeNull();
  });

  it('discards the old chat request and late list even if the new chat reuses the task id', async () => {
    const api = fakeApi();
    let resolve!: (answer: BackgroundTaskList) => void;
    api.list.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    requestTask();
    const props = await render(api);
    props.context = { session: { ...demoSession, id: 'new-chat' } };
    api.list.mockResolvedValue(listOf([task({ sessionId: 'new-chat', label: 'new command' })]));
    flushSync();
    resolve(listOf([task()]));
    await settle();
    requestTask();
    await settle();
    expect(rows()[0].textContent).toContain('new command');
    expect(api.output).not.toHaveBeenCalled();
    expect(railRequests.task).toBeNull();
  });

  it('keeps both details mounted during refresh and switches tasks independently', async () => {
    vi.useFakeTimers();
    const api = fakeApi();
    const second = task({ id: 'second' });
    api.list.mockResolvedValue(listOf([task(), second]));
    const subagents: SessionSubagentRoster = { supported: false, items: [{
      subagentId: 'worker', depth: 0, goal: 'Review logs', status: 'completed',
      live: false, acceptingSteer: false, toolCount: 0, recentTools: [], filesRead: [],
      filesWritten: [], startedAt: Date.now(), updatedAt: Date.now(),
    }] };
    const props = $state({ active: true, context: { session: demoSession, subagents }, taskApi: api });
    subagentInspection.select('worker');
    requestTask(second);
    mounted = mount(AgentsTab, { target: document.body, props });
    flushSync();
    await settle();
    const stream = q('[data-stream-pane]');
    const output = q('[data-task-output="second"]');
    expect(stream).toBeTruthy();
    expect(output).toBeTruthy();
    for (let i = 0; i < 3; i++) {
      props.context = { session: { ...demoSession }, subagents };
      flushSync();
      await vi.advanceTimersByTimeAsync(TASK_LIST_POLL_MS);
      expect(q('[data-stream-pane]')).toBe(stream);
      expect(q('[data-task-output]')).toBe(output);
    }
    await click('[data-task-toggle-output]', rows()[0]);
    expect(q('[data-task-output]')!.dataset.taskOutput).toBe(task().id);
    expect(q('[data-stream-pane]')).toBe(stream);
    await click('[data-stream-close]');
    expect(q('[data-task-output]')!.dataset.taskOutput).toBe(task().id);
  });
});

describe('scope', () => {
  it('lists the tasks of the open chat first', async () => {
    const api = fakeApi();
    await render(api);

    expect(api.list).toHaveBeenCalledWith('agent-alpha', { sessionId: 'sess-1', includeExited: true });
    expect(api.listAll).not.toHaveBeenCalled();
    expect(q('[data-background-tasks]')!.dataset.taskScope).toBe('chat');
    expect(q('[data-task-scope-chat]')!.getAttribute('aria-pressed')).toBe('true');
    expect(rows()).toHaveLength(1);

    const shown = row('proc_devserver001');
    expect(shown.textContent).toContain('Dev server (port 5173)');
    expect(shown.querySelector('[data-task-toggle-output]')!.getAttribute('title')).toBe(
      'pnpm run dev --port 5173',
    );
    expect(shown.querySelector('[data-task-state]')!.textContent).toBe('Running');
    expect(shown.querySelector('[data-task-elapsed]')!.textContent).toBe('1m 05s');
    expect(shown.querySelector('[data-task-last-line]')!.textContent).toContain('ready in 412 ms');
    // Every row belongs to this chat and its agent: neither is repeated on the row.
    expect(shown.querySelector('[data-task-agent]')).toBeNull();
    expect(shown.querySelector('[data-task-session]')).toBeNull();
    expect(q('[data-task-summary]')!.textContent).toBe('1 running');
  });

  it('lists the tasks of every profile with their agent and a link to their chat', async () => {
    const api = fakeApi();
    const openSession = vi.fn();
    const sessionTitle = vi.fn((_agent: string, id: string) =>
      id === 'sess-9' ? 'Write the migration guide' : null,
    );
    await render(api, { openSession, sessionTitle });
    await click('[data-task-scope-all]');

    expect(api.listAll).toHaveBeenCalledWith({ includeExited: true });
    expect(q('[data-background-tasks]')!.dataset.taskScope).toBe('all');
    expect(rows().map((el) => el.dataset.backgroundTask)).toEqual([
      'proc_devserver001',
      'proc_docsbuild003',
    ]);

    const own = row('proc_devserver001');
    expect(own.querySelector('[data-task-agent]')!.textContent).toContain('Agent Alpha');
    // The open chat is named, not linked.
    expect(own.querySelector('[data-task-session-current]')!.textContent).toBe('This chat');
    expect(own.querySelector('[data-task-session]')).toBeNull();

    const other = row('proc_docsbuild003');
    expect(other.querySelector('[data-task-agent]')!.textContent).toContain('Agent Beta');
    expect(other.querySelector<HTMLElement>('[data-task-agent]')!.title).toContain('profile docs');
    const link = other.querySelector<HTMLButtonElement>('[data-task-session]')!;
    expect(link.textContent).toContain('Write the migration guide');
    link.click();
    expect(openSession).toHaveBeenCalledExactlyOnceWith('agent-beta', 'sess-9');
  });

  it('goes back to the open chat and remembers the scope for the next time', async () => {
    const api = fakeApi();
    await render(api);
    await click('[data-task-scope-all]');
    await click('[data-task-scope-chat]');
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(rows()).toHaveLength(1);

    await click('[data-task-scope-all]');
    unmount(mounted!);
    mounted = null;
    document.body.innerHTML = '';
    await render(api);
    expect(q('[data-background-tasks]')!.dataset.taskScope).toBe('all');
  });

  it('shows every profile when no chat is open', async () => {
    const api = fakeApi();
    await render(api, { session: null });
    expect(api.listAll).toHaveBeenCalledTimes(1);
    expect(api.list).not.toHaveBeenCalled();
    expect(q<HTMLButtonElement>('[data-task-scope-chat]')!.disabled).toBe(true);
    expect(rows()).toHaveLength(2);
  });

  it('keeps finished tasks folded away under the running ones', async () => {
    const done = task({
      id: 'proc_typecheck005',
      label: 'pnpm run check',
      command: 'pnpm run check',
      status: 'exited',
      exitCode: 2,
      completionReason: 'exited',
      canStop: false,
      canPause: false,
    });
    await render(fakeApi({ list: vi.fn(async () => listOf([task(), done])) }));
    expect(rows()).toHaveLength(1);
    await click('[data-tasks-finished-toggle]');
    expect(rows()).toHaveLength(2);
    const finished = row('proc_typecheck005');
    expect(finished.querySelector('[data-task-state]')!.textContent).toBe('Failed (exit 2)');
    expect(finished.querySelector('[data-task-stop]')).toBeNull();
    expect(finished.querySelector('[data-task-pause]')).toBeNull();
  });

  it('says so when the chat has no background task', async () => {
    await render(fakeApi({ list: vi.fn(async () => listOf([])) }));
    expect(q('[data-tasks-empty]')!.textContent).toContain('No background tasks in this chat');
  });
});

describe('reading and timers', () => {
  it('keeps two running rows and open output mounted through chat replacements and slow polls', async () => {
    vi.useFakeTimers();
    const api = fakeApi();
    const pair = [task(), task({ id: 'watch' })];
    api.list.mockResolvedValue(listOf(pair));
    const props = await render(api);
    await click('[data-task-output-button]');
    const first = rows();
    const text = q('[data-task-output-text]')!;
    Object.defineProperty(text, 'scrollHeight', { value: 400 });
    text.scrollTop = 18;
    text.dispatchEvent(new Event('scroll'));
    const check = () => {
      expect(document.body.textContent).not.toContain('Reading background tasks');
      expect(rows()[0]).toBe(first[0]);
      expect(rows()[1]).toBe(first[1]);
      expect(q('[data-task-output-text]')).toBe(text);
      expect(text.scrollTop).toBe(18);
    };
    for (let i = 0; i < 3; i++) {
      props.context = { session: { ...demoSession } };
      flushSync();
      check();
    }
    expect(api.list).toHaveBeenCalledTimes(1);
    let resolve!: (list: BackgroundTaskList) => void;
    api.list.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    await vi.advanceTimersByTimeAsync(TASK_LIST_POLL_MS);
    check();
    resolve(listOf(pair.map(t => ({ ...t }))));
    await settle();
    check();
    api.list.mockRejectedValueOnce(new Error('offline'));
    await click('[data-tasks-refresh]');
    check();
    expect(q<HTMLButtonElement>('[data-task-stop]')!.disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(TASK_LIST_POLL_MS);
    check();
    expect(q<HTMLButtonElement>('[data-task-stop]')!.disabled).toBe(false);
    props.context = { session: { ...demoSession, hostId: 'host-other' } };
    flushSync();
    expect(rows()).toHaveLength(0);
    expect(q('[data-task-output]')).toBeNull();
  });

  it('keeps incomplete profiles stale while applying exits from healthy profiles', async () => {
    const api = fakeApi();
    await render(api);
    await click('[data-task-scope-all]');
    const retained = rows()[0];
    api.listAll.mockResolvedValue(listOf([{ ...betaTask(), status: 'exited' }], [
      source({ supported: false, reason: 'gateway_unavailable' }),
      source({ agentId: 'agent-beta' }),
    ]));
    await click('[data-tasks-refresh]');
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toBe(retained);
    expect(q('[data-task-state]')!.textContent).toBe('Stale');
    expect(q<HTMLButtonElement>('[data-task-stop]')!.disabled).toBe(true);
    expect(q('[data-tasks-finished-toggle]')!.textContent).toContain('(1)');
    api.listAll.mockResolvedValue(listOf([]));
    await click('[data-tasks-refresh]');
    expect(rows()).toHaveLength(0);
  });

  it('drops pending confirmations and late reads when switching scope', async () => {
    const api = fakeApi();
    await render(api);
    let resolve!: (list: BackgroundTaskList) => void;
    api.list.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    await click('[data-tasks-refresh]');
    await click('[data-task-stop]');
    await click('[data-task-scope-all]');
    settleConfirmDialog(true);
    resolve(listOf([]));
    await settle();
    expect(api.control).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(2);
  });

  it('reads again every few seconds only while a task is going and the list is on screen', async () => {
    vi.useFakeTimers();
    const api = fakeApi();
    const props = await render(api);
    expect(api.list).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5000);
    expect(api.list).toHaveBeenCalledTimes(2);

    props.active = false;
    flushSync();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it.each(['chat', 'all'])('discovers the first task mid-turn on the %s list without per-token reads', async (scope) => {
    vi.useFakeTimers();
    const api = fakeApi();
    api.list.mockResolvedValue(listOf([]));
    api.listAll.mockResolvedValue(listOf([]));
    const props = await render(api);
    if (scope === 'all') await click('[data-task-scope-all]');
    const list = scope === 'chat' ? api.list : api.listAll;
    list.mockClear();
    const running = { ...demoSession, status: 'running' as const };
    props.context.session = running;
    await settle();
    expect(q('[data-tasks-empty]')).toBeTruthy();
    list.mockResolvedValue(listOf([task()]));
    for (let i = 1; i <= 3; i++) {
      props.context.session = { ...running, updatedAt: running.updatedAt + i };
      await settle();
    }
    await vi.advanceTimersByTimeAsync(TASK_LIST_POLL_MS - 1);
    expect(list).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(rows()).toHaveLength(1);
    expect(list).toHaveBeenCalledTimes(2);

    list.mockResolvedValue(listOf([]));
    props.context.session = demoSession;
    await settle();
    expect(rows()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(3 * TASK_LIST_POLL_MS);
    expect(list).toHaveBeenCalledTimes(3);
  });

  it('does not poll an empty list during a hidden turn', async () => {
    vi.useFakeTimers();
    const api = fakeApi();
    api.list.mockResolvedValue(listOf([]));
    const props = await render(api, { session: { ...demoSession, status: 'running' } });
    props.active = false;
    flushSync();
    await vi.advanceTimersByTimeAsync(3 * TASK_LIST_POLL_MS);
    expect(api.list).toHaveBeenCalledTimes(1);
  });

  it('does not poll an empty list while the chat is idle', async () => {
    vi.useFakeTimers();
    const api = fakeApi({ list: vi.fn(async () => listOf([])) });
    await render(api);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.list).toHaveBeenCalledTimes(1);
  });

  it('reads nothing while it is not on screen', async () => {
    const api = fakeApi();
    const props = await render(api, {}, false);
    expect(api.list).not.toHaveBeenCalled();
    props.active = true;
    flushSync();
    await settle();
    expect(api.list).toHaveBeenCalledTimes(1);
  });

  it('advances the run time of a running task with the clock', async () => {
    vi.useFakeTimers();
    await render(fakeApi());
    const elapsed = () => row('proc_devserver001').querySelector('[data-task-elapsed]')!.textContent;
    expect(elapsed()).toBe('1m 05s');
    await vi.advanceTimersByTimeAsync(3000);
    flushSync();
    expect(elapsed()).not.toBe('1m 05s');
  });

  it('reads the list again on Refresh', async () => {
    const api = fakeApi();
    await render(api);
    await click('[data-tasks-refresh]');
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('keeps the selected output in place when a task finishes, then folds it on close', async () => {
    const api = fakeApi();
    await render(api);
    await click('[data-task-output-button]');
    const text = q('[data-task-output-text]');
    api.list.mockResolvedValue(listOf([task({
      status: 'exited', exitCode: 0, canPause: false, canStop: false,
    })]));
    await click('[data-tasks-refresh]');
    expect(q('[data-task-output-text]')).toBe(text);
    expect(q('[data-task-stop]')).toBeNull();
    expect(q('[data-task-state]')!.textContent).not.toBe('Running');
    await click('[data-task-output-button]');
    expect(rows()).toHaveLength(0);
    expect(q('[data-tasks-finished-toggle]')).toBeTruthy();
  });

  it('reports a list that could not be read', async () => {
    await render(fakeApi({ list: vi.fn(async () => Promise.reject(new Error('gateway offline'))) }));
    expect(q('[data-tasks-error]')!.textContent).toContain('gateway offline');
  });
});

describe('output', () => {
  it('shows the recent output of a task and reads it again on Refresh', async () => {
    const api = fakeApi();
    await render(api);
    expect(q('[data-task-output]')).toBeNull();

    await click('[data-task-output-button]');
    expect(api.output).toHaveBeenCalledExactlyOnceWith('agent-alpha', 'proc_devserver001', {
      tailLines: 300,
    });
    const text = q('[data-task-output-text]')!;
    expect(q('[data-task-output-command]')!.textContent?.trim()).toBe('pnpm run dev --port 5173');
    expect(text.textContent).toContain('Local: http://localhost:5173/');
    expect(q('[data-task-output-button]')!.getAttribute('aria-pressed')).toBe('true');

    api.output.mockResolvedValueOnce(output({ output: 'restarted\n', cursor: 10 }));
    await click('[data-task-output-refresh]');
    expect(api.output).toHaveBeenLastCalledWith('agent-alpha', 'proc_devserver001', { tailLines: 300 });
    expect(q('[data-task-output-text]')!.textContent).toBe('restarted\n');

    await click('[data-task-output-button]');
    expect(q('[data-task-output]')).toBeNull();
  });

  it('follows a running task from where the last answer ended', async () => {
    vi.useFakeTimers();
    const api = fakeApi();
    await render(api);
    await click('[data-task-output-button]');

    api.output.mockResolvedValueOnce(output({ output: 'page reload src/App.svelte\n', cursor: 79 }));
    await vi.advanceTimersByTimeAsync(2000);
    flushSync();
    expect(api.output).toHaveBeenLastCalledWith('agent-alpha', 'proc_devserver001', { since: 52 });
    const shown = q('[data-task-output-text]')!.textContent!;
    expect(shown).toContain('VITE ready in 412 ms');
    expect(shown.endsWith('page reload src/App.svelte\n')).toBe(true);
  });

  it('marks the place where the gateway left out part of a burst of output', async () => {
    vi.useFakeTimers();
    const api = fakeApi();
    await render(api);
    await click('[data-task-output-button]');

    // More was written between two reads than one answer carries: only its end arrives.
    api.output.mockResolvedValueOnce(
      output({ output: 'line 9000\n', cursor: 900_000, truncated: true }),
    );
    await vi.advanceTimersByTimeAsync(2000);
    flushSync();

    const shown = q('[data-task-output-text]')!.textContent!;
    expect(shown).toBe(
      'VITE ready in 412 ms\nLocal: http://localhost:5173/\n… some output is not shown here …\nline 9000\n',
    );
    // The line above the output is about its start, which is still complete.
    expect(q('[data-task-output]')!.textContent).not.toContain('earlier lines are not shown');
  });

  it('stays at the end until the user scrolls up, and offers the way back', async () => {
    await render(fakeApi());
    await click('[data-task-output-button]');
    const text = q<HTMLPreElement>('[data-task-output-text]')!;
    expect(text.dataset.following).toBe('true');
    expect(q('[data-task-output-latest]')).toBeNull();

    Object.defineProperty(text, 'scrollHeight', { configurable: true, value: 900 });
    Object.defineProperty(text, 'clientHeight', { configurable: true, value: 200 });
    text.scrollTop = 100;
    text.dispatchEvent(new Event('scroll'));
    flushSync();
    expect(text.dataset.following).toBe('false');

    await click('[data-task-output-latest]');
    expect(text.dataset.following).toBe('true');
    expect(text.scrollTop).toBe(900);
    expect(q('[data-task-output-latest]')).toBeNull();
  });

  it('says when the gateway no longer keeps the task', async () => {
    await render(fakeApi({ output: vi.fn(async () => output({ found: false, output: '', status: 'not_found' })) }));
    await click('[data-task-output-button]');
    expect(q('[data-task-output-notice]')!.textContent).toContain('no longer keeps this task');
  });

  it('appends new output as immutable chunk blocks without mutating historical chunk nodes', async () => {
    vi.useFakeTimers();
    const line = '[INFO] worker processed batch id=0123456789abcdef status=ok elapsed=14ms\n';
    const initText = line.repeat(Math.ceil(TASK_OUTPUT_KEEP_CHARS / line.length)).slice(0, TASK_OUTPUT_KEEP_CHARS);
    const delta = line.repeat(Math.ceil((TASK_OUTPUT_CHUNK_CHARS + 200) / line.length));
    let cursor = initText.length;
    const api = fakeApi({
      output: vi.fn(async (_aid, _id, opts) => {
        if (opts?.since === undefined) {
          return output({ output: initText, cursor, truncated: false });
        }
        cursor += delta.length;
        return output({ output: delta, cursor, truncated: false });
      }),
    });
    await render(api);
    await click('[data-task-output-button]');

    const pre = q<HTMLPreElement>('[data-task-output-text]')!;
    const initialChunks = [...pre.querySelectorAll<HTMLElement>('[data-task-output-chunk]')];
    expect(initialChunks.length).toBeGreaterThanOrEqual(20);
    expect(pre.textContent).toBe(initText);
    expect(initialChunks[0].classList.contains('iris-task-output-chunk-historical')).toBe(true);
    expect(initialChunks[initialChunks.length - 1].classList.contains('iris-task-output-chunk-historical')).toBe(false);

    // Observe a surviving interior chunk node; appending new output must cause 0 text/child mutations on it.
    const watched = initialChunks[10];
    let watchedMutations = 0;
    const observer = new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === 'characterData' || r.type === 'childList') watchedMutations += 1;
      }
    });
    observer.observe(watched, { characterData: true, childList: true, subtree: true });

    let expected = initText;
    for (let i = 0; i < 3; i += 1) {
      await vi.advanceTimersByTimeAsync(2000);
      flushSync();
      expected = appendTaskOutput(expected, delta).text;
      expect(pre.textContent).toBe(expected);
    }
    observer.disconnect();

    const afterChunks = [...pre.querySelectorAll<HTMLElement>('[data-task-output-chunk]')];
    expect(afterChunks).toContain(watched);
    expect(watchedMutations).toBe(0);
    expect(q('[data-task-output]')!.textContent).toContain('earlier lines are not shown');
  });

  it('keeps user scrolled up while new chunks stream, recovers from poll errors, and resets on task switch', async () => {
    vi.useFakeTimers();
    const second = task({ id: 'proc_second002', label: 'second task' });
    const api = fakeApi({
      list: vi.fn(async () => listOf([task(), second])),
    });
    api.output
      .mockResolvedValueOnce(output({ output: 'partial', cursor: 7 }))
      .mockResolvedValueOnce(output({ output: ' done\n', cursor: 13 }))
      .mockRejectedValueOnce(new Error('gateway timeout'))
      .mockResolvedValueOnce(output({ output: 'after recovery\n', cursor: 28 }))
      .mockResolvedValueOnce(output({ id: second.id, output: 'second output\n', cursor: 14 }));

    await render(api);
    await click('[data-task-output-button]', rows()[0]);
    const pre = q<HTMLPreElement>('[data-task-output-text]')!;
    expect(pre.textContent).toBe('partial');

    // Scroll up: following pauses and new chunks must not yank scrollTop back to bottom.
    Object.defineProperty(pre, 'scrollHeight', { configurable: true, value: 1200 });
    Object.defineProperty(pre, 'clientHeight', { configurable: true, value: 200 });
    pre.scrollTop = 120;
    pre.dispatchEvent(new Event('scroll'));
    flushSync();
    expect(pre.dataset.following).toBe('false');

    await vi.advanceTimersByTimeAsync(2000);
    flushSync();
    expect(pre.textContent).toBe('partial done\n');
    expect(pre.querySelectorAll('[data-task-output-chunk]')).toHaveLength(1);
    expect(pre.scrollTop).toBe(120);
    expect(pre.dataset.following).toBe('false');

    // Poll error shows notice without wiping chunks, then recovers on next poll.
    await vi.advanceTimersByTimeAsync(2000);
    flushSync();
    expect(q('[data-task-output-notice]')!.textContent).toContain('gateway timeout');
    expect(pre.textContent).toBe('partial done\n');

    await vi.advanceTimersByTimeAsync(2000);
    flushSync();
    expect(q('[data-task-output-notice]')).toBeNull();
    expect(pre.textContent).toBe('partial done\nafter recovery\n');

    // Switch to the second task: old chunks are cleared cleanly.
    await click('[data-task-output-button]', rows()[1]);
    expect(q('[data-task-output-text]')!.textContent).toBe('second output\n');
  });
});

describe('pause, resume and stop', () => {
  it('pauses and resumes without asking', async () => {
    const paused = task({ status: 'paused', canPause: false, canResume: true });
    const api = fakeApi();
    api.control.mockResolvedValueOnce(controlled('pause', { status: 'paused', code: 'paused', task: paused }));
    api.list.mockResolvedValueOnce(listOf([task()])).mockResolvedValue(listOf([paused]));
    await render(api);

    await click('[data-task-pause]');
    expect(confirmDialogState.current).toBeNull();
    expect(api.control).toHaveBeenCalledExactlyOnceWith('agent-alpha', 'proc_devserver001', 'pause');
    const shown = row('proc_devserver001');
    expect(shown.dataset.taskStatus).toBe('paused');
    expect(shown.querySelector('[data-task-state]')!.textContent).toBe('Paused');
    expect(shown.querySelector('[data-task-pause]')).toBeNull();

    api.list.mockResolvedValue(listOf([task()]));
    api.control.mockResolvedValueOnce(controlled('resume', { code: 'resumed', task: task() }));
    await click('[data-task-resume]');
    expect(confirmDialogState.current).toBeNull();
    expect(api.control).toHaveBeenLastCalledWith('agent-alpha', 'proc_devserver001', 'resume');
    expect(row('proc_devserver001').dataset.taskStatus).toBe('running');
  });

  it('offers Pause only where the gateway can pause the task', async () => {
    await render(fakeApi({ list: vi.fn(async () => listOf([task({ canPause: false })])) }));
    expect(q('[data-task-pause]')).toBeNull();
    expect(q('[data-task-stop]')).not.toBeNull();
  });

  it('asks before it stops a running task, and leaves it alone on Cancel', async () => {
    const api = fakeApi();
    await render(api);

    await click('[data-task-stop]');
    const asked = confirmDialogState.current!.options;
    expect(asked.title).toBe('Stop background task?');
    expect(asked.message).toContain('“Dev server (port 5173)”');
    expect(asked.message).toContain('still running');
    expect(asked.message).toContain('Agent Alpha');
    expect(asked.confirmLabel).toBe('Stop task');
    expect(asked.destructive).toBe(true);
    expect(api.control).not.toHaveBeenCalled();

    settleConfirmDialog(false);
    await settle();
    expect(api.control).not.toHaveBeenCalled();
    expect(row('proc_devserver001').dataset.taskStatus).toBe('running');
  });

  it('stops the task once the user confirms', async () => {
    const stopped = task({
      status: 'killed',
      exitCode: -15,
      completionReason: 'killed',
      canStop: false,
      canPause: false,
    });
    const api = fakeApi();
    api.control.mockResolvedValueOnce(controlled('stop', { status: 'killed', task: stopped }));
    api.list.mockResolvedValueOnce(listOf([task()])).mockResolvedValue(listOf([stopped]));
    await render(api);

    await click('[data-task-stop]');
    settleConfirmDialog(true);
    await settle();

    expect(api.control).toHaveBeenCalledExactlyOnceWith('agent-alpha', 'proc_devserver001', 'stop');
    // A stopped task is a finished one.
    expect(rows()).toHaveLength(0);
    await click('[data-tasks-finished-toggle]');
    expect(row('proc_devserver001').querySelector('[data-task-state]')!.textContent).toBe('Stopped');
  });

  it('shows why an action did not work', async () => {
    const api = fakeApi();
    api.control.mockResolvedValueOnce(
      controlled('pause', { ok: false, code: 'pause_failed', message: 'The process could not be suspended.' }),
    );
    await render(api);
    await click('[data-task-pause]');
    expect(q('[data-task-error]')!.textContent).toBe('The process could not be suspended.');
    expect(q('[data-task-error]')!.getAttribute('role')).toBe('alert');
  });
});

describe('hosts that cannot list background tasks', () => {
  it('explains what is missing instead of a list', async () => {
    const api = fakeApi({
      list: vi.fn(async () => listOf([], [source({ supported: false, reason: 'bridge_missing' })])),
    });
    await render(api);
    const notice = q('[data-tasks-unsupported]')!;
    expect(notice.textContent).toContain('Gateway plugin required');
    expect(notice.textContent).toContain('iris-gateway-bridge');
    expect(rows()).toHaveLength(0);
    expect(q('[data-tasks-empty]')).toBeNull();
  });

  it('names the HTTP API connection as the reason', async () => {
    const api = fakeApi({
      list: vi.fn(async () => listOf([], [source({ supported: false, reason: 'legacy_http_api' })])),
    });
    await render(api);
    expect(q('[data-tasks-unsupported]')!.textContent).toContain('Session connection required');
  });

  it('shows a general notice where nothing can be asked at all', async () => {
    const api = fakeApi({ list: vi.fn(async () => listOf([], [])) });
    await render(api);
    expect(q('[data-tasks-unsupported]')!.textContent).toContain('Background tasks are not available');
  });

  it('lists what it can for every profile and names the agents it cannot ask', async () => {
    const api = fakeApi({
      listAll: vi.fn(async () =>
        listOf(
          [task()],
          [
            source(),
            source({ agentId: 'agent-gamma', agentName: 'Agent Gamma', supported: false, reason: 'legacy_http_api' }),
            source({ agentId: 'agent-delta', agentName: 'Agent Delta', supported: false, reason: 'connecting' }),
          ],
        ),
      ),
    });
    await render(api, { session: null });
    expect(rows()).toHaveLength(1);
    expect(q('[data-tasks-unsupported]')).toBeNull();
    const note = q('[data-tasks-not-listed]')!.textContent!;
    expect(note).toContain('Agent Gamma (session connection required)');
    // Still connecting is not a lasting reason.
    expect(note).not.toContain('Agent Delta');
  });
});

describe('floating background tasks on the chat stage', () => {
  const pane = () => q('[data-task-pane]');
  const tuck = '[data-task-pane-tuck]';
  const handle = '[data-task-pane-handle]';
  const collapse = '[data-task-pane-collapse]';
  const closedToggle = '[data-task-pane-closed-toggle]';
  const storageKey = 'iris.taskPaneDismissed:agent-alpha::sess-1';

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.removeItem(storageKey);
  });

  afterEach(() => {
    subagentInspection.clear();
    localStorage.removeItem(storageKey);
  });

  async function stage(taskApi: BackgroundTaskApi, roster: SessionSubagentRoster | null = null) {
    const props = $state({
      taskApi, roster, agentId: 'agent-alpha', sessionId: 'sess-1',
      turnActive: false, updatedAt: 1,
    });
    mounted = mount(SubagentStage, { target: document.body, props });
    flushSync();
    await settle();
    return props;
  }

  async function poll() {
    await vi.advanceTimersByTimeAsync(TASK_LIST_POLL_MS);
    await settle();
  }

  it('shows the Background tasks heading, quiet count, header controls, and single-line spinning rows', async () => {
    const api = fakeApi({
      list: vi.fn(async () =>
        listOf([
          task(),
          task({ id: 'proc_paused', command: 'pnpm run check', label: 'pnpm run check', status: 'paused', canPause: false, canResume: true }),
        ]),
      ),
    });
    await stage(api);

    // Header has semibold "Background tasks" + quiet normal-weight count, no terminal SVG or pulse dot.
    const summaryEl = q('[data-task-pane-summary]')!;
    expect(summaryEl.querySelector('.iris-agent-pane-heading')?.textContent).toBe('Background tasks');
    expect(summaryEl.querySelector('.iris-agent-pane-count')?.textContent?.trim()).toBe('· 1 running · 1 paused');
    expect(q('.iris-agent-pane-head .iris-agent-pane-pulse')).toBeNull();
    expect(q(handle)).toBeNull();
    expect(q(tuck)?.getAttribute('title')).toBe('Tuck the background tasks pane away');

    // Single-line compact rows: no second metadata line, spinning ring for running (no green dot), pause bars for paused.
    expect(q('.iris-task-meta')).toBeNull();
    expect(q('.iris-task-dot-running')).toBeNull();
    const runningRow = row('proc_devserver001');
    expect(runningRow.querySelector('[data-task-indicator]')?.getAttribute('data-task-indicator')).toBe('running');
    expect(runningRow.querySelector('[data-task-spinner]')).not.toBeNull();
    const pausedRow = row('proc_paused');
    expect(pausedRow.querySelector('[data-task-indicator]')?.getAttribute('data-task-indicator')).toBe('paused');
    expect(pausedRow.querySelector('[data-task-spinner]')).toBeNull();
  });

  it('replaces the green dot with a spinning indicator in the right-rail panel too', async () => {
    await render(fakeApi());
    const runningRow = row('proc_devserver001');
    expect(runningRow.querySelector('.iris-task-dot-running')).toBeNull();
    expect(runningRow.querySelector('[data-task-indicator]')?.getAttribute('data-task-indicator')).toBe('running');
    expect(runningRow.querySelector('[data-task-spinner]')).not.toBeNull();
  });

  it('folds closed tasks behind a collapsible footer when active tasks exist and shows them directly when none are active', async () => {
    const doneOk = task({
      id: 'proc_done', command: 'pnpm run build', label: 'pnpm run build',
      status: 'exited', exitCode: 0, canStop: false, canPause: false,
    });
    const doneFail = task({
      id: 'proc_fail', command: 'pnpm run test', label: 'pnpm run test',
      status: 'exited', exitCode: 1, canStop: false, canPause: false,
    });
    const stopped = task({
      id: 'proc_stop', command: 'python serve.py', label: 'python serve.py',
      status: 'killed', exitCode: -15, canStop: false, canPause: false,
    });
    const api = fakeApi({
      list: vi.fn(async () => listOf([task(), doneOk, doneFail, stopped])),
    });
    await stage(api);

    // Active row at top; closed rows collapsed by default behind `3 finished`.
    expect(q('[data-task-pane-summary]')?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Background tasks · 1 running');
    expect(rows().map((el) => el.dataset.backgroundTask)).toEqual(['proc_devserver001']);
    const toggle = q<HTMLButtonElement>(closedToggle)!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent?.replace(/\s+/g, ' ').trim()).toBe('3 finished');

    // Expand closed rows inline: dimmed rows with distinct state indicators.
    await click(closedToggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(rows().map((el) => el.dataset.backgroundTask)).toEqual([
      'proc_devserver001', 'proc_done', 'proc_fail', 'proc_stop',
    ]);
    expect(row('proc_done').dataset.taskClosed).toBe('true');
    expect(row('proc_done').querySelector('[data-task-indicator]')?.getAttribute('data-task-indicator')).toBe('done');
    expect(row('proc_fail').querySelector('[data-task-indicator]')?.getAttribute('data-task-indicator')).toBe('failed');
    expect(row('proc_stop').querySelector('[data-task-indicator]')?.getAttribute('data-task-indicator')).toBe('stopped');

    // Collapse closed rows again.
    await click(closedToggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(rows()).toHaveLength(1);

    // When active tasks finish leaving only closed tasks, no duplicate sub-header appears and header collapse works cleanly.
    api.list.mockResolvedValue(listOf([doneOk, doneFail]));
    await poll();
    expect(q('[data-task-pane-summary]')?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Background tasks · 2 finished');
    expect(q(closedToggle)).toBeNull();
    expect(rows().map((el) => el.dataset.backgroundTask)).toEqual(['proc_done', 'proc_fail']);
    await click(collapse);
    expect(rows()).toHaveLength(0);
    await click(collapse);
    expect(rows()).toHaveLength(2);
  });

  it('keeps drawer summaries on partial reads and accepts a confirmed exit', async () => {
    const api = fakeApi();
    api.list.mockResolvedValue(listOf([task(), task({ id: 'watch' })]));
    await stage(api);
    const first = rows()[0];
    api.list.mockRejectedValueOnce(new Error('offline'));
    await poll();
    expect(first.dataset.taskStale).toBe('true');
    expect(first.querySelector('[data-task-indicator]')?.getAttribute('data-task-indicator')).toBe('stale');
    expect(first.querySelector('[data-task-toggle-output]')?.getAttribute('title')).toContain('Stale');
    api.list.mockResolvedValueOnce(listOf([task({ id: 'watch', status: 'exited', exitCode: 0 })],
      [source({ truncated: true })]));
    await poll();
    expect(rows()[0]).toBe(first);
    expect(q(closedToggle)?.textContent).toContain('1 finished');
    await poll();
    expect(first.dataset.taskStale).toBeUndefined();
    expect(first.querySelector('[data-task-indicator]')?.getAttribute('data-task-indicator')).toBe('running');
  });

  it('discovers a task mid-turn without idle or per-token reads, then holds the final row', async () => {
    const api = fakeApi();
    api.list.mockResolvedValue(listOf([]));
    const props = await stage(api);
    await poll();
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(api.list).toHaveBeenCalledWith('agent-alpha', { sessionId: 'sess-1', includeExited: true });
    expect(api.listAll).not.toHaveBeenCalled();
    expect(pane()).toBeNull();

    props.turnActive = true;
    await settle();
    props.updatedAt++;
    await settle();
    expect(api.list).toHaveBeenCalledTimes(2);
    api.list.mockResolvedValue(listOf([task()]));
    await poll();
    expect(pane()?.dataset.tucked).toBe('false');
    expect(q('[data-agent-pane]')).toBeNull();
    expect(q('[data-task-elapsed]')?.textContent).toBe('1m 05s');
    // Compact rows keep full command, status, and latest output on the hover tooltip.
    expect(q('[data-task-last-line]')).toBeNull();
    expect(q('[data-task-toggle-output]')?.getAttribute('title')).toContain('ready in 412 ms');
    api.list.mockResolvedValue(listOf([task({ lastOutputLine: 'compiled module' })]));
    await poll();
    expect(q('[data-task-toggle-output]')?.getAttribute('title')).toContain('compiled module');
    expect(api.output).not.toHaveBeenCalled();

    api.list.mockResolvedValue(listOf([task({ status: 'exited' })]));
    props.turnActive = false;
    await settle();
    expect(pane()?.textContent).toContain('1 finished');
    expect(pane()?.dataset.tucked).toBe('false');
    api.list.mockClear();
    await poll();
    expect(api.list).not.toHaveBeenCalled();
  });

  it('queues a final read behind a slow list and stops retrying an idle unavailable gateway', async () => {
    const api = fakeApi();
    let resolve!: (list: BackgroundTaskList) => void;
    api.list.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const props = await stage(api);
    props.turnActive = true;
    await settle();
    props.turnActive = false;
    await settle();
    expect(api.list).toHaveBeenCalledTimes(1);
    api.list.mockResolvedValue(listOf([], [source({ supported: false, reason: 'gateway_unavailable' })]));
    resolve(listOf([]));
    await settle();
    expect(api.list).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10 * TASK_LIST_POLL_MS);
    expect(api.list).toHaveBeenCalledTimes(5);
    api.list.mockResolvedValue(listOf([task()]));
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(pane()?.dataset.tucked).toBe('false');
  });

  it('remembers a tucked set across mounts, shows Handle 1 micro chip when tucked, expands for overlapping starts and drops expired rows', async () => {
    const api = fakeApi();
    await stage(api);
    await click(collapse);
    expect(rows()).toHaveLength(0);
    await click(collapse);
    expect(rows()).toHaveLength(1);
    await click(tuck);
    expect(q(handle)?.getAttribute('aria-expanded')).toBe('false');
    expect(q('[data-task-pane-spinner]')).not.toBeNull();
    expect(q('[data-task-pane-count]')?.textContent?.trim()).toBe('1');
    await unmount(mounted!);
    document.body.innerHTML = '';
    await stage(api);
    expect(pane()?.dataset.tucked).toBe('true');
    await click(handle);
    expect(pane()?.dataset.tucked).toBe('false');
    expect(q(handle)).toBeNull();
    await click(collapse);
    await click(tuck);
    api.list.mockResolvedValue(listOf([task({ status: 'paused' })]));
    await poll();
    expect(pane()?.dataset.tucked).toBe('true');
    expect(q('[data-task-pane-count]')?.textContent?.trim()).toBe('1');
    api.list.mockResolvedValue(listOf([task({ id: 'new' }), task()]));
    await poll();
    expect(pane()?.dataset.tucked).toBe('false');
    expect(rows()).toHaveLength(2);
    await click(tuck);
    expect(q('[data-task-pane-count]')?.textContent?.trim()).toBe('2');
    api.list.mockResolvedValue(listOf([task()]));
    await poll();
    expect(pane()?.dataset.tucked).toBe('true');
    expect(q('[data-task-pane-count]')?.textContent?.trim()).toBe('1');
    api.list.mockResolvedValue(listOf([task({ status: 'exited', exitCode: 0 })]));
    await poll();
    expect(pane()?.dataset.tucked).toBe('true');
    // Idle tucked handle switches to quiet chevron (no spinner or count).
    expect(q('[data-task-pane-spinner]')).toBeNull();
    expect(q('[data-task-pane-count]')).toBeNull();
    expect(q(handle)?.classList.contains('iris-agent-pane-handle-idle')).toBe(true);
    api.list.mockResolvedValue(listOf([]));
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(pane()).toBeNull();
  });

  describe('beside a chat with little room', () => {
    let widths: { stage: number; column: number };
    let resize: () => void;

    beforeEach(() => {
      vi.stubGlobal('ResizeObserver', class {
        constructor(run: () => void) { resize = run; }
        observe() {}
        disconnect() {}
      });
      vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
        if (this.matches('[data-task-room-probe]')) return widths.stage;
        return this.matches('[data-task-room-probe] > .iris-chat-column') ? widths.column : 0;
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    const fit = async (stageWidth: number, column: number) => {
      widths = { stage: stageWidth, column };
      resize();
      await settle();
    };

    it('starts as the count, opens on a click, and does not remember that as a choice', async () => {
      widths = { stage: 1120, column: 768 };
      const api = fakeApi();
      await stage(api);
      expect(pane()?.dataset.tucked).toBe('true');
      expect(q('[data-task-pane-count]')?.textContent?.trim()).toBe('1');

      // A new task only changes the count: the box still covers nothing.
      api.list.mockResolvedValue(listOf([task({ id: 'new' }), task()]));
      await poll();
      expect(pane()?.dataset.tucked).toBe('true');
      expect(q('[data-task-pane-count]')?.textContent?.trim()).toBe('2');

      await click(handle);
      expect(pane()?.dataset.tucked).toBe('false');
      await click(tuck);
      expect(pane()?.dataset.tucked).toBe('true');
      expect(localStorage.getItem(storageKey)).toBeNull();
    });

    it('shows the box while it fits and tucks it when a panel takes the room', async () => {
      widths = { stage: 1600, column: 768 };
      await stage(fakeApi());
      expect(pane()?.dataset.tucked).toBe('false');
      await fit(1267, 768);
      expect(pane()?.dataset.tucked).toBe('true');
      await fit(1268, 768);
      expect(pane()?.dataset.tucked).toBe('false');
    });

    it('starts as the count again when the room goes a second time', async () => {
      widths = { stage: 1120, column: 768 };
      await stage(fakeApi());
      await click(handle);
      expect(pane()?.dataset.tucked).toBe('false');
      // Still small at another size: the box stays as the user left it.
      await fit(1000, 768);
      expect(pane()?.dataset.tucked).toBe('false');
      await fit(1600, 768);
      expect(pane()?.dataset.tucked).toBe('false');
      await fit(1120, 768);
      expect(pane()?.dataset.tucked).toBe('true');
    });
  });

  it('stacks below workers and stays in place when inspecting one', async () => {
    await stage(fakeApi(), { supported: true, items: [{
      subagentId: 'worker', depth: 0, goal: 'Review logs', status: 'running',
      live: true, acceptingSteer: false, toolCount: 0, recentTools: [], filesRead: [],
      filesWritten: [], startedAt: Date.now(), updatedAt: Date.now(),
    }] });
    const layer = q('.iris-working-stack > [data-agent-pane-layer] + [data-task-pane-layer]')!;
    expect(layer.isConnected).toBe(true);
    await click('[data-agent-pane-row]');
    expect(q('[data-stream-pane]')).toBeNull();
    expect(pane()?.dataset.tucked).toBe('false');
    expect(layer.isConnected).toBe(true);
    expect(q('[data-agent-pane]')?.dataset.tucked).toBe('false');
  });

  it('requests rail detail from the drawer without mounting another output reader', async () => {
    const api = fakeApi();
    await stage(api);
    await click('[data-task-toggle-output]');
    expect(railRequests.task).toEqual({
      agentId: demoSession.agentId, sessionId: demoSession.id,
      hostId: task().hostId, key: taskKey(task()),
    });
    expect(q('[data-task-output]')).toBeNull();
    expect(q('[data-task-stop]')).toBeNull();
    expect(q('[data-task-pause]')).toBeNull();
    await poll();
    expect(api.output).not.toHaveBeenCalled();
    expect(api.control).not.toHaveBeenCalled();
  });
});
