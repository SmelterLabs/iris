// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TASK_LIST_POLL_MS, type BackgroundTaskApi } from './backgroundTasks';
import {
  _resetSessionTaskActivityForTest,
  sessionTaskActivity,
  sessionTaskCount,
  setSessionTurnsRunning,
  watchSessionTasks,
} from './sessionTaskActivity.svelte';
import type { BackgroundTask, BackgroundTaskList, BackgroundTaskSource } from './types';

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
    command: 'pnpm run dev',
    label: 'pnpm run dev',
    cwd: '/workspace/demo-app',
    status: 'running',
    startedAt: 1_797_000_000,
    exitedAt: null,
    elapsedSecs: 12,
    pid: 4242,
    exitCode: null,
    completionReason: null,
    detached: false,
    lastOutputLine: '',
    canStop: true,
    canPause: true,
    canResume: false,
    ...overrides,
  };
}

function source(overrides: Partial<BackgroundTaskSource> = {}): BackgroundTaskSource {
  return {
    agentId: 'agent-alpha',
    agentName: 'Agent Alpha',
    agentColor: '#38bdf8',
    hostId: 'host-local',
    hostName: 'Local',
    supported: true,
    reason: null,
    message: '',
    truncated: false,
    ...overrides,
  } as BackgroundTaskSource;
}

const listOf = (tasks: BackgroundTask[], sources: BackgroundTaskSource[] = []): BackgroundTaskList => ({
  supported: true,
  tasks,
  truncated: false,
  sources,
});

let answer: BackgroundTaskList;
const listAll = vi.fn<BackgroundTaskApi['listAll']>(async () => answer);
const api: BackgroundTaskApi = {
  list: vi.fn(),
  listAll,
  output: vi.fn(),
  control: vi.fn(),
};

async function settle() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

const alpha = { agentId: 'agent-alpha', id: 'sess-1' };
const other = { agentId: 'agent-alpha', id: 'sess-2' };

describe('session background task marks', () => {
  let stop: (() => void) | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    listAll.mockClear();
    answer = listOf([]);
    _resetSessionTaskActivityForTest(api);
  });

  afterEach(() => {
    stop?.();
    stop = null;
    _resetSessionTaskActivityForTest();
    vi.useRealTimers();
  });

  it('counts only active tasks, per session', async () => {
    answer = listOf([
      task(),
      task({ id: 'proc_paused', status: 'paused' }),
      task({ id: 'proc_done', status: 'exited', exitCode: 0 }),
      task({ id: 'proc_orphan', sessionId: null }),
    ]);
    stop = watchSessionTasks();
    await settle();
    expect(listAll).toHaveBeenCalledWith({ includeExited: false });
    expect(sessionTaskCount(alpha)).toBe(2);
    expect(sessionTaskCount(other)).toBe(0);
  });

  it('does not poll when nothing is running', async () => {
    stop = watchSessionTasks();
    await settle();
    await vi.advanceTimersByTimeAsync(TASK_LIST_POLL_MS * 3);
    expect(listAll).toHaveBeenCalledTimes(1);
  });

  it('polls while a task is going and clears the mark when it ends', async () => {
    answer = listOf([task()]);
    stop = watchSessionTasks();
    await settle();
    expect(sessionTaskCount(alpha)).toBe(1);
    answer = listOf([]);
    await vi.advanceTimersByTimeAsync(TASK_LIST_POLL_MS);
    expect(sessionTaskCount(alpha)).toBe(0);
    expect(sessionTaskActivity.counts).toEqual({});
    const calls = listAll.mock.calls.length;
    await vi.advanceTimersByTimeAsync(TASK_LIST_POLL_MS * 2);
    expect(listAll).toHaveBeenCalledTimes(calls);
  });

  it('polls during a turn and reads once more when it ends', async () => {
    stop = watchSessionTasks();
    await settle();
    setSessionTurnsRunning(true);
    answer = listOf([task()]);
    await vi.advanceTimersByTimeAsync(TASK_LIST_POLL_MS);
    expect(sessionTaskCount(alpha)).toBe(1);
    answer = listOf([]);
    setSessionTurnsRunning(false);
    await settle();
    expect(sessionTaskCount(alpha)).toBe(0);
  });

  it('keeps the mark while the gateway reconnects', async () => {
    answer = listOf([task()]);
    stop = watchSessionTasks();
    await settle();
    answer = { ...listOf([], [source({ supported: false, reason: 'connecting' })]), supported: false };
    await vi.advanceTimersByTimeAsync(TASK_LIST_POLL_MS);
    expect(sessionTaskCount(alpha)).toBe(1);
    answer = listOf([], [source()]);
    await vi.advanceTimersByTimeAsync(TASK_LIST_POLL_MS);
    expect(sessionTaskCount(alpha)).toBe(0);
  });

  it('stops polling once no session list is watching', async () => {
    answer = listOf([task()]);
    stop = watchSessionTasks();
    await settle();
    stop();
    stop = null;
    const calls = listAll.mock.calls.length;
    await vi.advanceTimersByTimeAsync(TASK_LIST_POLL_MS * 3);
    expect(listAll).toHaveBeenCalledTimes(calls);
  });
});
