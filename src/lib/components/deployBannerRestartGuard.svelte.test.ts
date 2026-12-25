// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundTask, BackgroundTaskList, DeployStatus } from '../types';

const ipc = vi.hoisted(() => ({
  getDeployStatus: vi.fn(),
  restartLocalGateway: vi.fn(),
  reloadOrRestartApp: vi.fn(),
  dismissDeployError: vi.fn(),
  listBackgroundTasks: vi.fn(),
  listAllBackgroundTasks: vi.fn(),
  getBackgroundTaskOutput: vi.fn(),
  controlBackgroundTask: vi.fn(),
}));

vi.mock('../ipc', () => ipc);

import { _resetGatewayRestartGuardForTest } from '../gatewayRestartGuard.svelte';
import DeployBanner from './DeployBanner.svelte';
import GatewayRestartGuardHost from './GatewayRestartGuardHost.svelte';

/** A local gateway that answers but reports itself unhealthy: the banner offers a restart. */
const unhealthy: DeployStatus = {
  runningBuildSha: 'abc1234',
  runningBuildDate: '2026-01-01',
  repoHeadSha: 'abc1234',
  repoHeadVersion: null,
  commitsBehind: 0,
  runningExeModifiedSecs: null,
  isDevMode: false,
  repoAvailable: true,
  appStale: false,
  uiOnlyStale: false,
  rustStale: false,
  binaryNewerOnDisk: false,
  pluginStale: false,
  gatewayNeedsRestart: true,
  localGatewayHostId: 'host-local',
  localGatewayHostName: 'Local',
  localGatewayOnline: true,
  localGatewayStatus: 'degraded',
  buildingApp: false,
  restartingGateway: false,
  gatewayRestartStage: null,
  gatewayRestartElapsedSecs: null,
  buildStage: null,
  lastError: null,
  activeRuns: 0,
};

const devServer: BackgroundTask = {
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
  elapsedSecs: 90,
  pid: 4242,
  exitCode: null,
  completionReason: null,
  detached: false,
  lastOutputLine: '',
  canStop: true,
  canPause: true,
  canResume: false,
};

const listOf = (tasks: BackgroundTask[]): BackgroundTaskList => ({
  supported: true,
  tasks,
  truncated: false,
  sources: [],
});

const mountedParts: Record<string, unknown>[] = [];

async function settle() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  flushSync();
}

async function render() {
  mountedParts.push(mount(DeployBanner, { target: document.body, props: {} }));
  mountedParts.push(mount(GatewayRestartGuardHost, { target: document.body }));
  flushSync();
  await settle();
}

function restartButton(): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>('[role="status"] button')].find(
    (button) => /restart/i.test(button.textContent ?? ''),
  );
  if (!found) throw new Error('The banner offers no gateway restart');
  return found;
}

async function click(selector: string) {
  document.querySelector<HTMLButtonElement>(selector)!.click();
  await settle();
}

beforeEach(() => {
  for (const fn of Object.values(ipc)) fn.mockReset();
  ipc.getDeployStatus.mockResolvedValue(unhealthy);
  ipc.restartLocalGateway.mockResolvedValue({ action: 'restarting_gateway', message: '' });
  ipc.controlBackgroundTask.mockResolvedValue({
    supported: true,
    reason: null,
    found: true,
    ok: true,
    id: devServer.id,
    action: 'stop',
    status: 'killed',
    code: 'stopped',
    message: '',
    task: null,
  });
});

afterEach(() => {
  for (const part of mountedParts.splice(0)) unmount(part);
  _resetGatewayRestartGuardForTest();
  document.body.innerHTML = '';
});

describe('restarting the gateway from the banner', () => {
  it('restarts at once when no background task is running', async () => {
    ipc.listAllBackgroundTasks.mockResolvedValue(listOf([]));
    await render();
    restartButton().click();
    await settle();
    expect(document.querySelector('[data-restart-guard]')).toBeNull();
    expect(ipc.restartLocalGateway).toHaveBeenCalledTimes(1);
  });

  it('lists the running tasks first and does not restart on Cancel', async () => {
    ipc.listAllBackgroundTasks.mockResolvedValue(listOf([devServer]));
    await render();
    restartButton().click();
    await settle();

    const dialog = document.querySelector('[data-restart-guard]')!;
    expect(dialog.textContent).toContain('A background task is still running');
    expect(dialog.textContent).toContain('Dev server');
    expect(dialog.querySelector('[title="pnpm run dev"]')).not.toBeNull();
    expect(dialog.querySelector('[data-restart-guard-resume-note]')?.textContent).toMatch(
      /asks the agent that started it to\s+start it again after the restart/,
    );
    expect(ipc.restartLocalGateway).not.toHaveBeenCalled();

    await click('[data-restart-guard-cancel]');
    expect(ipc.restartLocalGateway).not.toHaveBeenCalled();
    expect(ipc.controlBackgroundTask).not.toHaveBeenCalled();
    // The banner is back to offering the restart.
    expect(restartButton().disabled).toBe(false);
  });

  it('stops the tasks and then restarts when the user asks for that', async () => {
    ipc.listAllBackgroundTasks.mockResolvedValue(listOf([devServer]));
    await render();
    restartButton().click();
    await settle();
    await click('[data-restart-guard-stop]');

    expect(ipc.controlBackgroundTask).toHaveBeenCalledExactlyOnceWith(
      'agent-alpha',
      'proc_devserver001',
      'stop',
    );
    expect(ipc.restartLocalGateway).toHaveBeenCalledTimes(1);
  });

  it('restarts and leaves the tasks alone when the user continues without stopping', async () => {
    ipc.listAllBackgroundTasks.mockResolvedValue(listOf([devServer]));
    await render();
    restartButton().click();
    await settle();
    await click('[data-restart-guard-proceed]');
    expect(ipc.controlBackgroundTask).not.toHaveBeenCalled();
    expect(ipc.restartLocalGateway).toHaveBeenCalledTimes(1);
  });

  it('stops no task when the server would refuse the restart to this browser', async () => {
    ipc.getDeployStatus.mockResolvedValue({ ...unhealthy, needsPairing: true });
    ipc.listAllBackgroundTasks.mockResolvedValue(listOf([devServer]));
    await render();
    restartButton().click();
    await settle();
    expect(document.body.textContent).toContain('Only a paired browser can update Iris or restart the gateway.');
    expect(document.querySelector('[data-restart-guard]')).toBeNull();
    expect(ipc.controlBackgroundTask).not.toHaveBeenCalled();
    expect(ipc.restartLocalGateway).not.toHaveBeenCalled();
  });

  it('restarts a gateway whose tasks cannot be read', async () => {
    ipc.listAllBackgroundTasks.mockRejectedValue(new Error('gateway offline'));
    await render();
    restartButton().click();
    await settle();
    expect(ipc.restartLocalGateway).toHaveBeenCalledTimes(1);
  });
});
