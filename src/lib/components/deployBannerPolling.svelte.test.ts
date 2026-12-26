// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeployStatus } from '../types';

const ipc = vi.hoisted(() => ({
  getDeployStatus: vi.fn(),
  restartLocalGateway: vi.fn(),
  reloadOrRestartApp: vi.fn(),
  dismissDeployError: vi.fn(),
  interruptGatewayRestart: vi.fn(),
}));

vi.mock('../ipc', () => ipc);

import DeployBanner from './DeployBanner.svelte';

const freshStatus: DeployStatus = {
  runningBuildSha: 'aaaa1111bbbb',
  runningBuildDate: '2026-01-01',
  repoHeadSha: 'aaaa1111bbbb',
  repoHeadVersion: '0.21.0',
  commitsBehind: 0,
  runningExeModifiedSecs: null,
  isDevMode: false,
  repoAvailable: true,
  appStale: false,
  uiOnlyStale: false,
  rustStale: false,
  binaryNewerOnDisk: false,
  pluginStale: false,
  gatewayNeedsRestart: false,
  localGatewayHostId: 'host-local',
  localGatewayHostName: 'Local',
  localGatewayOnline: true,
  localGatewayStatus: 'ok',
  buildingApp: false,
  restartingGateway: false,
  gatewayRestartStage: null,
  gatewayRestartElapsedSecs: null,
  buildStage: null,
  lastError: null,
  activeRuns: 0,
};

const mounted: Record<string, unknown>[] = [];

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    value: hidden,
  });
}

async function flushMicrotasks() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  flushSync();
}

beforeEach(() => {
  vi.useFakeTimers();
  setDocumentHidden(false);
  for (const fn of Object.values(ipc)) fn.mockReset();
  ipc.getDeployStatus.mockResolvedValue(freshStatus);
});

afterEach(() => {
  for (const part of mounted.splice(0)) unmount(part);
  setDocumentHidden(false);
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('DeployBanner polling lifecycle', () => {
  it('polls on the 15 s idle interval while visible and stops while hidden', async () => {
    mounted.push(mount(DeployBanner, { target: document.body, props: {} }));
    await flushMicrotasks();
    expect(ipc.getDeployStatus).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(ipc.getDeployStatus).toHaveBeenCalledTimes(2);

    // Hide tab: no further polls fire while hidden.
    setDocumentHidden(true);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ipc.getDeployStatus).toHaveBeenCalledTimes(2);

    // Become visible again: polls immediately and resumes 15 s cadence.
    setDocumentHidden(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();
    expect(ipc.getDeployStatus).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(ipc.getDeployStatus).toHaveBeenCalledTimes(4);
  });

  it('coalesces back-to-back visibilitychange and focus events while a poll is in flight', async () => {
    const deferred: { resolve: ((value: DeployStatus) => void) | null } = { resolve: null };
    ipc.getDeployStatus.mockImplementation(
      () =>
        new Promise<DeployStatus>((resolve) => {
          deferred.resolve = resolve;
        }),
    );

    mounted.push(mount(DeployBanner, { target: document.body, props: {} }));
    await flushMicrotasks();
    expect(ipc.getDeployStatus).toHaveBeenCalledTimes(1);

    // Switching back to a tab often fires visibilitychange and focus back to back.
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
    await flushMicrotasks();
    expect(ipc.getDeployStatus).toHaveBeenCalledTimes(1);

    deferred.resolve?.(freshStatus);
    await flushMicrotasks();
    expect(ipc.getDeployStatus).toHaveBeenCalledTimes(1);

    // A subsequent focus after the request settled triggers a fresh check immediately.
    ipc.getDeployStatus.mockResolvedValue(freshStatus);
    window.dispatchEvent(new Event('focus'));
    await flushMicrotasks();
    expect(ipc.getDeployStatus).toHaveBeenCalledTimes(2);
  });

  it('uses the 2 s busy cadence and 5 s still_starting cadence', async () => {
    ipc.getDeployStatus.mockResolvedValue({ ...freshStatus, buildingApp: true });
    mounted.push(mount(DeployBanner, { target: document.body, props: {} }));
    await flushMicrotasks();
    expect(ipc.getDeployStatus).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(ipc.getDeployStatus).toHaveBeenCalledTimes(2);

    ipc.getDeployStatus.mockResolvedValue({
      ...freshStatus,
      buildingApp: false,
      gatewayRestartStage: 'still_starting',
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ipc.getDeployStatus).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(ipc.getDeployStatus).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(ipc.getDeployStatus).toHaveBeenCalledTimes(4);
  });
});
