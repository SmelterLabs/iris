// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetContextMenuForTest } from '../contextMenu.svelte';
import { chooseMenuItem, menuLabels, rightClick } from '../contextMenus/menuTestKit';
import { INITIAL_VISIBLE_ROWS, VISIBLE_ROWS_STEP } from '../initialListWindow';
import { railRequests } from '../railRequests.svelte';
import type { RightRailContext } from '../rightRailTabs';
import { subagentInspection } from '../subagentInspection.svelte';
import type { SessionSubagentRoster, SubagentState } from '../subagents';
import { taskKey, type BackgroundTaskApi } from '../backgroundTasks';
import type { BackgroundTask, BackgroundTaskList, BackgroundTaskSource, SessionSummary } from '../types';
import AgentsTab from './AgentsTab.svelte';
import AgentWorkingPane from './AgentWorkingPane.svelte';
import BackgroundTasksPanel, {
  _resetBackgroundTaskScopeForTest,
} from './BackgroundTasksPanel.svelte';

const NOW = 1_800_000_000_000;

let mounted: Record<string, unknown>[] = [];

function makeSession(id = 'sess-1'): SessionSummary {
  return {
    id,
    agentId: 'agent-alpha',
    agentName: 'Agent Alpha',
    agentColor: '#38bdf8',
    hostId: 'host-local',
    title: `Session ${id}`,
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
}

function makeWorker(index: number, overrides: Partial<SubagentState> = {}): SubagentState {
  const active = overrides.status === 'running' || overrides.status === 'queued';
  return {
    subagentId: `sub-${index}`,
    delegationId: `del-${Math.floor(index / 5)}`,
    depth: 0,
    goal: `Investigate module ${index}`,
    model: index % 2 === 0 ? 'anthropic/claude-opus-5-5' : 'gemini-4-neon',
    provider: index % 2 === 0 ? 'anthropic' : 'google',
    status: 'completed',
    live: active,
    acceptingSteer: active,
    toolCount: 4,
    recentTools: [],
    filesRead: [],
    filesWritten: [],
    summary: `Finished check ${index}`,
    durationSeconds: 10,
    startedAt: NOW - (1000 - index) * 1000,
    endedAt: active ? undefined : NOW - (999 - index) * 1000,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeRoster(
  total: number,
  opts: { activeAtEnd?: number; activeAtStart?: number; singleDelegation?: boolean } = {},
): SessionSubagentRoster {
  const activeAtEnd = opts.activeAtEnd ?? 0;
  const activeAtStart = opts.activeAtStart ?? 0;
  return {
    supported: true,
    items: Array.from({ length: total }, (_, i) => {
      const isActive = i < activeAtStart || i >= total - activeAtEnd;
      return makeWorker(i, {
        delegationId: opts.singleDelegation ? 'del-latest' : `del-${Math.floor(i / 5)}`,
        status: isActive ? 'running' : 'completed',
        live: isActive,
        acceptingSteer: isActive,
      });
    }),
  };
}

function makeTask(index: number, status: BackgroundTask['status'] = 'exited'): BackgroundTask {
  const active = status === 'running' || status === 'paused';
  return {
    id: `proc_${index}`,
    agentId: 'agent-alpha',
    agentName: 'Agent Alpha',
    agentColor: '#38bdf8',
    hostId: 'host-local',
    hostName: 'Local',
    profile: 'default',
    sessionId: 'sess-1',
    sessionKey: null,
    command: `python scripts/job_${index}.py`,
    label: `job_${index}.py`,
    cwd: '/workspace/demo-app',
    status,
    startedAt: 1_797_000_000 + index,
    exitedAt: active ? null : 1_797_000_100 + index,
    elapsedSecs: 15,
    pid: 10000 + index,
    exitCode: active ? null : 0,
    completionReason: null,
    detached: false,
    lastOutputLine: 'done',
    canStop: active,
    canPause: active,
    canResume: false,
  };
}

function emptyTaskApi(tasks: BackgroundTask[] = []): BackgroundTaskApi {
  const source: BackgroundTaskSource = {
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
  };
  const payload: BackgroundTaskList = {
    supported: true,
    tasks,
    truncated: false,
    sources: [source],
  };
  return {
    list: vi.fn(async () => payload),
    listAll: vi.fn(async () => payload),
    output: vi.fn<BackgroundTaskApi['output']>(async (_agent, id) => ({
      supported: true,
      reason: null,
      message: null,
      found: true,
      id,
      status: 'exited',
      exitCode: 0,
      output: 'ok\n',
      cursor: 3,
      reset: false,
      truncated: false,
      task: null,
    })),
    control: vi.fn<BackgroundTaskApi['control']>(async (_agent, id, action) => ({
      supported: true,
      reason: null,
      found: true,
      ok: true,
      id,
      action,
      status: 'exited',
      code: 'stopped',
      message: '',
      task: null,
    })),
  };
}

async function settle() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  flushSync();
}

beforeEach(() => {
  _resetContextMenuForTest({ desktop: true });
  _resetBackgroundTaskScopeForTest();
});

afterEach(() => {
  for (const c of mounted) unmount(c);
  mounted = [];
  document.body.innerHTML = '';
  localStorage.clear();
  railRequests.clear();
  subagentInspection.clear();
  subagentInspection.bindSession(null);
  _resetContextMenuForTest();
});

describe('AgentsTab initial windowing', () => {
  it('renders all rows with zero windowing chrome when items <= 40', () => {
    const props = $state({
      active: true,
      context: { session: makeSession(), subagents: makeRoster(40, { activeAtEnd: 2 }) } as RightRailContext,
      taskApi: emptyTaskApi(),
    });
    mounted.push(mount(AgentsTab, { target: document.body, props }));
    flushSync();

    expect(document.querySelectorAll('[data-rail-subagent]')).toHaveLength(40);
    expect(document.querySelector('[data-rail-subagents-window]')).toBeNull();
    expect(document.querySelector('[data-rail-subagents-more]')).toBeNull();
    expect(document.querySelector('[data-rail-subagents-all]')).toBeNull();
  });

  it('bounds initial DOM to 40 rows, keeps tail active rows visible, expands by +80/all, and resets on session switch', () => {
    const props = $state({
      active: true,
      context: {
        session: makeSession('sess-1'),
        subagents: makeRoster(150, { activeAtEnd: 5 }),
        onCompareSubagents: vi.fn(),
      } as RightRailContext,
      taskApi: emptyTaskApi(),
    });
    mounted.push(mount(AgentsTab, { target: document.body, props }));
    flushSync();

    // Count-based win assertion: 40 rows mounted instead of 150 (DOM nodes bounded).
    const initialRows = document.querySelectorAll('[data-rail-subagent]');
    expect(initialRows).toHaveLength(INITIAL_VISIBLE_ROWS);
    expect(document.querySelectorAll('[data-agents-tab] *').length).toBeLessThan(900);
    // Header summary still counts all 150 workers.
    expect(document.body.textContent).toContain('150 workers · 5 working · 145 returned');

    // All 5 active workers at the tail (sub-145..sub-149) remain visible above the cut.
    for (let i = 145; i < 150; i += 1) {
      expect(document.querySelector(`[data-rail-subagent="sub-${i}"]`)).not.toBeNull();
    }

    // Context menu on a visible row still works with full roster peers.
    rightClick(document.querySelector<HTMLButtonElement>('[data-rail-subagent="sub-149"]')!);
    expect(menuLabels()).toEqual(['Open stream', 'Steer…', 'Compare…', 'Copy output', '—', 'Stop']);
    chooseMenuItem('compare');
    expect(props.context.onCompareSubagents).toHaveBeenCalledTimes(1);

    // Show more reveals +80 rows (40 -> 120, 30 remaining).
    const moreBtn = document.querySelector<HTMLButtonElement>('[data-rail-subagents-more]')!;
    expect(moreBtn.textContent?.trim()).toBe('Show more (110 remaining)');
    moreBtn.click();
    flushSync();
    expect(document.querySelectorAll('[data-rail-subagent]')).toHaveLength(
      INITIAL_VISIBLE_ROWS + VISIBLE_ROWS_STEP,
    );
    expect(document.querySelector('[data-rail-subagents-more]')?.textContent?.trim()).toBe(
      'Show more (30 remaining)',
    );

    // Show all reveals all 150 rows and removes window controls.
    document.querySelector<HTMLButtonElement>('[data-rail-subagents-all]')!.click();
    flushSync();
    expect(document.querySelectorAll('[data-rail-subagent]')).toHaveLength(150);
    expect(document.querySelector('[data-rail-subagents-window]')).toBeNull();

    // Switching sessions resets the window cleanly back to 40.
    props.context = {
      session: makeSession('sess-2'),
      subagents: makeRoster(150, { activeAtStart: 3 }),
    } as RightRailContext;
    flushSync();
    expect(document.querySelectorAll('[data-rail-subagent]')).toHaveLength(INITIAL_VISIBLE_ROWS);
    expect(document.querySelector('[data-rail-subagents-more]')?.textContent?.trim()).toBe(
      'Show more (110 remaining)',
    );
  });

  it('auto-expands the window for a deeply selected sub-agent so Escape restores focus to its row', () => {
    const props = $state({
      active: true,
      context: {
        session: makeSession('sess-1'),
        subagents: makeRoster(150, { activeAtEnd: 2 }),
      } as RightRailContext,
      taskApi: emptyTaskApi(),
    });
    mounted.push(mount(AgentsTab, { target: document.body, props }));
    flushSync();
    expect(document.querySelector('[data-rail-subagent="sub-120"]')).toBeNull();

    // Deep-link/select a sub-agent beyond the initial window.
    subagentInspection.select('sub-120');
    flushSync();
    expect(document.querySelector('[data-stream-worker="sub-120"]')).not.toBeNull();

    // Closing detail returns to the roster with sub-120 rendered and focused.
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSync();
    const targetRow = document.querySelector<HTMLButtonElement>('[data-rail-subagent="sub-120"]');
    expect(targetRow).not.toBeNull();
    expect(document.activeElement).toBe(targetRow);
  });
});

describe('AgentWorkingPane initial windowing', () => {
  it('renders <= 40 current and earlier rows with zero windowing chrome', () => {
    const items = [
      ...Array.from({ length: 15 }, (_, i) =>
        makeWorker(i, { subagentId: `old-${i}`, delegationId: `del-old-${Math.floor(i / 5)}` }),
      ),
      ...Array.from({ length: 15 }, (_, i) =>
        makeWorker(100 + i, { subagentId: `cur-${i}`, delegationId: 'del-latest', status: 'running', live: true }),
      ),
    ];
    mounted.push(
      mount(AgentWorkingPane, {
        target: document.body,
        props: { roster: { supported: true, items }, sessionKey: 'agent-alpha::sess-1' },
      }),
    );
    flushSync();

    expect(document.querySelectorAll('[data-agent-pane-row]')).toHaveLength(15);
    expect(document.querySelector('[data-agent-pane-current-window]')).toBeNull();

    document.querySelector<HTMLButtonElement>('[data-agent-pane-earlier-toggle]')!.click();
    flushSync();
    expect(document.querySelectorAll('[data-agent-pane-row]')).toHaveLength(30);
    expect(document.querySelector('[data-agent-pane-earlier-window]')).toBeNull();
  });

  it('windows large current runs while keeping active rows visible, auto-expands on selection, and resets on session switch', () => {
    const props = $state({
      roster: makeRoster(150, { activeAtEnd: 5, singleDelegation: true }),
      sessionKey: 'agent-alpha::sess-1',
    });
    mounted.push(mount(AgentWorkingPane, { target: document.body, props }));
    flushSync();

    expect(document.querySelectorAll('[data-agent-pane-row]')).toHaveLength(INITIAL_VISIBLE_ROWS);
    expect(document.querySelectorAll('[data-agent-pane] *').length).toBeLessThan(900);
    // All 5 active workers at the end remain visible.
    for (let i = 145; i < 150; i += 1) {
      expect(document.querySelector(`[data-agent-pane-row="sub-${i}"]`)).not.toBeNull();
    }

    // Deep selection expands the current window so the selected row stays visible.
    subagentInspection.select('sub-95');
    flushSync();
    const selected = document.querySelector<HTMLButtonElement>('[data-agent-pane-row="sub-95"]');
    expect(selected).not.toBeNull();
    expect(selected!.getAttribute('aria-pressed')).toBe('true');

    // Show all reveals every row.
    document.querySelector<HTMLButtonElement>('[data-agent-pane-all-rows]')!.click();
    flushSync();
    expect(document.querySelectorAll('[data-agent-pane-row]')).toHaveLength(150);
    expect(document.querySelector('[data-agent-pane-current-window]')).toBeNull();

    // Switching sessionKey resets back to 40.
    subagentInspection.clear();
    props.sessionKey = 'agent-alpha::sess-2';
    props.roster = makeRoster(150, { activeAtStart: 3, singleDelegation: true });
    flushSync();
    expect(document.querySelectorAll('[data-agent-pane-row]')).toHaveLength(INITIAL_VISIBLE_ROWS);
    expect(document.querySelector('[data-agent-pane-more-rows]')?.textContent?.trim()).toBe(
      'Show more (110 remaining)',
    );
  });

  it('windows expanded Earlier runs to 40 rows, expands by +80/all, and auto-expands for deep earlier selection', () => {
    const earlierItems = Array.from({ length: 150 }, (_, i) =>
      makeWorker(i, {
        subagentId: `old-${i}`,
        delegationId: `del-old-${Math.floor(i / 5)}`,
        startedAt: NOW - (300 - i) * 1000,
      }),
    );
    const latestItems = Array.from({ length: 3 }, (_, i) =>
      makeWorker(500 + i, {
        subagentId: `cur-${i}`,
        delegationId: 'del-latest',
        status: 'running',
        live: true,
        startedAt: NOW - 1000 + i * 10,
      }),
    );
    const props = $state({
      roster: { supported: true, items: [...earlierItems, ...latestItems] },
      sessionKey: 'agent-alpha::sess-1',
    });
    mounted.push(mount(AgentWorkingPane, { target: document.body, props }));
    flushSync();

    expect(document.querySelectorAll('[data-agent-pane-row]')).toHaveLength(3);
    const toggle = document.querySelector<HTMLButtonElement>('[data-agent-pane-earlier-toggle]')!;
    expect(toggle.textContent).toContain('Earlier in this chat (150)');

    toggle.click();
    flushSync();
    // 3 current + 40 earlier = 43 rows.
    expect(document.querySelectorAll('[data-agent-pane-row]')).toHaveLength(43);
    expect(document.querySelector('[data-agent-pane-earlier-more]')?.textContent?.trim()).toBe(
      'Show more (110 remaining)',
    );

    // Show more adds +80 -> 3 + 120 = 123 rows.
    document.querySelector<HTMLButtonElement>('[data-agent-pane-earlier-more]')!.click();
    flushSync();
    expect(document.querySelectorAll('[data-agent-pane-row]')).toHaveLength(123);

    // Closing Earlier resets the earlier window back to 40.
    toggle.click();
    flushSync();
    toggle.click();
    flushSync();
    expect(document.querySelectorAll('[data-agent-pane-row]')).toHaveLength(43);

    // Selecting the oldest earlier worker (old-0, at the bottom of reversed earlier runs) auto-expands.
    subagentInspection.select('old-0');
    flushSync();
    const oldRow = document.querySelector<HTMLButtonElement>('[data-agent-pane-row="old-0"]');
    expect(oldRow).not.toBeNull();
    expect(oldRow!.getAttribute('aria-pressed')).toBe('true');
  });
});

describe('BackgroundTasksPanel finished list windowing', () => {
  it('renders <= 40 finished tasks with zero windowing chrome', async () => {
    const tasks = [
      makeTask(0, 'running'),
      ...Array.from({ length: 40 }, (_, i) => makeTask(i + 1, 'exited')),
    ];
    const api = emptyTaskApi(tasks);
    const props = $state({
      active: true,
      api,
      context: { session: makeSession() } as RightRailContext,
    });
    mounted.push(mount(BackgroundTasksPanel, { target: document.body, props }));
    flushSync();
    await settle();

    document.querySelector<HTMLButtonElement>('[data-tasks-finished-toggle]')!.click();
    flushSync();
    expect(document.querySelectorAll('[data-background-task]')).toHaveLength(41);
    expect(document.querySelector('[data-tasks-finished-window]')).toBeNull();
  });

  it('windows > 40 finished tasks, keeps active tasks visible, expands by +80/all, auto-expands on drawer reveal, and resets on session switch', async () => {
    const tasks = [
      ...Array.from({ length: 5 }, (_, i) => makeTask(i, 'running')),
      ...Array.from({ length: 150 }, (_, i) => makeTask(i + 5, 'exited')),
    ];
    const api = emptyTaskApi(tasks);
    const props = $state({
      active: true,
      api,
      context: { session: makeSession('sess-1') } as RightRailContext,
    });
    mounted.push(mount(BackgroundTasksPanel, { target: document.body, props }));
    flushSync();
    await settle();

    // Active tasks always visible.
    expect(document.querySelectorAll('[data-background-task]')).toHaveLength(5);

    // Click Show finished -> 5 active + 40 finished = 45 rows.
    const toggle = document.querySelector<HTMLButtonElement>('[data-tasks-finished-toggle]')!;
    expect(toggle.textContent?.trim()).toBe('Show finished (150)');
    toggle.click();
    flushSync();
    expect(document.querySelectorAll('[data-background-task]')).toHaveLength(45);
    expect(document.querySelector('[data-tasks-finished-more]')?.textContent?.trim()).toBe(
      'Show more (110 remaining)',
    );

    // Show more adds +80 -> 5 + 120 = 125 rows.
    document.querySelector<HTMLButtonElement>('[data-tasks-finished-more]')!.click();
    flushSync();
    expect(document.querySelectorAll('[data-background-task]')).toHaveLength(125);

    // Show all shows all 155 rows and removes window controls.
    document.querySelector<HTMLButtonElement>('[data-tasks-finished-all]')!.click();
    flushSync();
    expect(document.querySelectorAll('[data-background-task]')).toHaveLength(155);
    expect(document.querySelector('[data-tasks-finished-window]')).toBeNull();

    // Hide finished resets the window to 40.
    toggle.click();
    flushSync();
    toggle.click();
    flushSync();
    expect(document.querySelectorAll('[data-background-task]')).toHaveLength(45);

    // Drawer reveal of finished task #120 (proc_125) auto-expands to include and open it.
    const deepFinished = tasks[125];
    railRequests.showTask({
      agentId: 'agent-alpha',
      sessionId: 'sess-1',
      hostId: deepFinished.hostId,
      key: taskKey(deepFinished),
    });
    flushSync();
    await settle();
    expect(document.querySelector(`[data-background-task="${deepFinished.id}"]`)).not.toBeNull();
    expect(document.querySelector(`[data-task-output="${deepFinished.id}"]`)).not.toBeNull();

    // Switching session resets showFinished and finishedLimit.
    props.context = { session: makeSession('sess-2') } as RightRailContext;
    flushSync();
    await settle();
    expect(document.querySelectorAll('[data-background-task]')).toHaveLength(5);
    document.querySelector<HTMLButtonElement>('[data-tasks-finished-toggle]')!.click();
    flushSync();
    expect(document.querySelectorAll('[data-background-task]')).toHaveLength(45);
  });
});
