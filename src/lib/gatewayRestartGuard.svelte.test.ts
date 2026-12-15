// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundTaskApi } from './backgroundTasks';
import GatewayRestartGuardHost from './components/GatewayRestartGuardHost.svelte';
import {
  _resetGatewayRestartGuardForTest,
  confirmGatewayRestart,
  gatewayRestartGuardState,
  RESTART_GUARD_LIST_TIMEOUT_MS,
} from './gatewayRestartGuard.svelte';
import type { BackgroundTask, BackgroundTaskControlResult, BackgroundTaskList } from './types';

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
    elapsedSecs: 125,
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

const testRun = () =>
  task({ id: 'proc_checkout0002', command: 'pnpm run test --watch', label: 'pnpm run test --watch' });

const listOf = (tasks: BackgroundTask[]): BackgroundTaskList => ({
  supported: true,
  tasks,
  truncated: false,
  sources: [],
});

function result(overrides: Partial<BackgroundTaskControlResult> = {}): BackgroundTaskControlResult {
  return {
    supported: true,
    reason: null,
    found: true,
    ok: true,
    id: 'proc_devserver001',
    action: 'stop',
    status: 'killed',
    code: 'stopped',
    message: '',
    task: null,
    ...overrides,
  };
}

function fakeApi(tasks: BackgroundTask[]) {
  return {
    list: vi.fn<BackgroundTaskApi['list']>(async () => listOf(tasks)),
    listAll: vi.fn<BackgroundTaskApi['listAll']>(async () => listOf(tasks)),
    output: vi.fn<BackgroundTaskApi['output']>(),
    control: vi.fn<BackgroundTaskApi['control']>(async () => result()),
  } satisfies BackgroundTaskApi;
}

let mounted: Record<string, unknown> | null = null;

async function settle() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  flushSync();
}

function showHost() {
  mounted = mount(GatewayRestartGuardHost, { target: document.body });
  flushSync();
}

/** Ask, and record the answer once it is given. */
async function ask(api: BackgroundTaskApi, hostId: string | null = 'host-local') {
  const answer: { value: boolean | null } = { value: null };
  void confirmGatewayRestart({ hostId, hostName: 'Local', actionLabel: 'Restart gateway', api }).then(
    (value) => (answer.value = value),
  );
  await settle();
  return answer;
}

const q = <T extends HTMLElement = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector);

async function click(selector: string) {
  q<HTMLButtonElement>(selector)!.click();
  await settle();
}

afterEach(() => {
  if (mounted) {
    unmount(mounted);
    mounted = null;
  }
  _resetGatewayRestartGuardForTest();
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('confirmGatewayRestart', () => {
  it('lets the restart go ahead when no task is running', async () => {
    showHost();
    const api = fakeApi([task({ status: 'exited', exitCode: 0 })]);
    const answer = await ask(api);
    expect(api.listAll).toHaveBeenCalledWith({ includeExited: false });
    expect(answer.value).toBe(true);
    expect(q('[data-restart-guard]')).toBeNull();
  });

  it('counts only the tasks of the gateway that restarts', async () => {
    showHost();
    const answer = await ask(fakeApi([task({ hostId: 'host-remote' })]));
    expect(answer.value).toBe(true);
    expect(gatewayRestartGuardState.current).toBeNull();
  });

  it('counts every task when the gateway is not known', async () => {
    showHost();
    const answer = await ask(fakeApi([task({ hostId: 'host-remote' })]), null);
    expect(answer.value).toBeNull();
    expect(q('[data-restart-guard]')).not.toBeNull();
  });

  it('does not hold up a restart when the tasks cannot be read', async () => {
    const api = fakeApi([]);
    api.listAll.mockRejectedValueOnce(new Error('gateway offline'));
    expect((await ask(api)).value).toBe(true);
  });

  it('does not wait for a gateway that never answers', async () => {
    vi.useFakeTimers();
    const api = fakeApi([]);
    api.listAll.mockReturnValueOnce(new Promise<BackgroundTaskList>(() => {}));
    const answer = await ask(api);
    expect(answer.value).toBeNull();
    await vi.advanceTimersByTimeAsync(RESTART_GUARD_LIST_TIMEOUT_MS);
    expect(answer.value).toBe(true);
  });
});

describe('the restart warning', () => {
  it('lists the running tasks and waits for a decision', async () => {
    showHost();
    const api = fakeApi([task(), testRun(), task({ id: 'proc_done', status: 'exited', exitCode: 0 })]);
    const answer = await ask(api);

    expect(answer.value).toBeNull();
    const dialog = q('[data-restart-guard]')!;
    expect(dialog.getAttribute('role')).toBe('alertdialog');
    expect(dialog.textContent).toContain('2 background tasks are still running');
    expect(dialog.textContent).toContain('Restarting the gateway on Local');
    const listed = [...document.querySelectorAll<HTMLElement>('[data-restart-guard-task]')];
    expect(listed.map((el) => el.dataset.restartGuardTask)).toEqual([
      'proc_devserver001',
      'proc_checkout0002',
    ]);
    expect(listed[0].textContent).toContain('Dev server');
    expect(listed[0].querySelector('[title="pnpm run dev"]')).not.toBeNull();
    expect(listed[0].textContent).toContain('Agent Alpha');
    expect(listed[0].textContent).toContain('Running · 2m 05s');
    // Enter must not restart by accident.
    expect(document.activeElement).toBe(q('[data-restart-guard-cancel]'));
    expect(api.control).not.toHaveBeenCalled();
  });

  it('cancels the restart on Cancel and on Escape, and stops nothing', async () => {
    showHost();
    const api = fakeApi([task()]);
    let answer = await ask(api);
    await click('[data-restart-guard-cancel]');
    expect(answer.value).toBe(false);
    expect(q('[data-restart-guard]')).toBeNull();

    answer = await ask(api);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(answer.value).toBe(false);
    expect(api.control).not.toHaveBeenCalled();
  });

  it('restarts without stopping when the user chooses to', async () => {
    showHost();
    const api = fakeApi([task()]);
    const answer = await ask(api);
    await click('[data-restart-guard-proceed]');
    expect(answer.value).toBe(true);
    expect(api.control).not.toHaveBeenCalled();
  });

  it('stops every listed task, then restarts', async () => {
    showHost();
    const api = fakeApi([task(), testRun()]);
    const answer = await ask(api);
    expect(q('[data-restart-guard-stop]')!.textContent).toContain('Stop tasks and continue');
    await click('[data-restart-guard-stop]');

    expect(api.control).toHaveBeenCalledTimes(2);
    expect(api.control).toHaveBeenCalledWith('agent-alpha', 'proc_devserver001', 'stop');
    expect(api.control).toHaveBeenCalledWith('agent-alpha', 'proc_checkout0002', 'stop');
    expect(answer.value).toBe(true);
    expect(q('[data-restart-guard]')).toBeNull();
  });

  it('stays open with the reason when a task cannot be stopped', async () => {
    showHost();
    const api = fakeApi([task(), testRun()]);
    api.control.mockImplementation(async (_agent: string, id: string) =>
      id === 'proc_checkout0002'
        ? result({ ok: false, id, code: 'stop_failed', message: 'The process did not exit.' })
        : result(),
    );
    const answer = await ask(api);
    await click('[data-restart-guard-stop]');

    expect(answer.value).toBeNull();
    const listed = [...document.querySelectorAll<HTMLElement>('[data-restart-guard-task]')];
    expect(listed.map((el) => el.dataset.restartGuardTask)).toEqual(['proc_checkout0002']);
    expect(listed[0].querySelector('[role="alert"]')!.textContent).toContain('The process did not exit.');
    expect(q('[data-restart-guard-stop]')!.textContent).toContain('Try stopping again');

    // The user still decides: restart anyway.
    await click('[data-restart-guard-proceed]');
    expect(answer.value).toBe(true);
  });
});
