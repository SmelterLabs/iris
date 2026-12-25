// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import type { DeployStatus, UpdateCheckResult } from '../types';

vi.mock('../ipc', () => ({
  applyAppUpdate: vi.fn(),
  openExternalUrl: vi.fn(),
}));
vi.mock('../gatewayRestartGuard.svelte', () => ({
  confirmGatewayRestart: vi.fn().mockResolvedValue(true),
}));

import { confirmGatewayRestart } from '../gatewayRestartGuard.svelte';
import { applyAppUpdate, openExternalUrl } from '../ipc';
import UpdateDialog from './UpdateDialog.svelte';

const CHECK: UpdateCheckResult = {
  channel: 'main',
  currentVersion: '0.3.0',
  currentSha: 'abc1234',
  latestVersion: 'def5678',
  latestSha: 'def5678',
  latestDate: '2026-12-12T00:00:00Z',
  commitsBehind: 2,
  updateAvailable: true,
  canApplyInApp: true,
  mode: 'git_rebuild',
  releaseUrl: null,
  assetName: null,
  assetUrl: null,
  repoAvailable: true,
  gatewayRestartNeeded: false,
  pluginChanged: false,
  summary: 'Update available',
  checkedAtSecs: 1700000000,
};

const DEPLOY = {
  appStale: true,
  pluginStale: false,
  localGatewayHostId: 'host-local',
  localGatewayHostName: null,
  activeRuns: 0,
} as unknown as DeployStatus;

const mounted: Array<ReturnType<typeof mount>> = [];

afterEach(() => {
  while (mounted.length > 0) unmount(mounted.pop()!);
  document.body.innerHTML = '';
});

async function mountDialog(props: {
  check?: UpdateCheckResult;
  deployStatus?: DeployStatus;
  activeRuns: number;
  waitingRuns?: number;
  autoResumeAfterRestart?: boolean;
}) {
  const onClose = vi.fn();
  const onOpenSettingsAbout = vi.fn();
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(
    mount(UpdateDialog, {
      target,
      props: {
        open: true,
        channel: 'main',
        check: props.check ?? CHECK,
        checking: false,
        checkError: null,
        deployStatus: props.deployStatus ?? DEPLOY,
        hermesVersion: null,
        hermesHostName: null,
        activeRuns: props.activeRuns,
        waitingRuns: props.waitingRuns,
        autoResumeAfterRestart: props.autoResumeAfterRestart,
        onClose,
        onRecheck: vi.fn(),
        onUpdateStarted: vi.fn(),
        onOpenSettingsAbout,
      },
    }),
  );
  flushSync();
  await tick();
  return { onClose, onOpenSettingsAbout };
}

function notices(): HTMLElement[] {
  return Array.from(document.body.querySelectorAll<HTMLElement>('[data-update-notice]'));
}

describe('UpdateDialog restart notices', () => {
  it('shows an Iris-only relaunch with active runs as a quiet line, not a warning', async () => {
    await mountDialog({ activeRuns: 2 });
    const shown = notices();
    expect(shown).toHaveLength(1);
    expect(shown[0].dataset.updateNotice).toBe('neutral');
    expect(shown[0].className).not.toContain('iris-tint-warn');
    expect(shown[0].textContent).toContain('2 active runs will keep going and reconnect automatically');
  });

  it('shows one combined, non-amber notice for a gateway restart with auto-resume on', async () => {
    await mountDialog({
      check: { ...CHECK, pluginChanged: true, gatewayRestartNeeded: true },
      deployStatus: { ...DEPLOY, pluginStale: true },
      activeRuns: 2,
      waitingRuns: 1,
      autoResumeAfterRestart: true,
    });
    const shown = notices();
    expect(shown).toHaveLength(1);
    expect(shown[0].className).toContain('iris-tint-info');
    expect(shown[0].textContent).toContain('1 active run will pause and continue automatically');
    expect(shown[0].textContent).toContain('1 run waiting on your approval or answer');
    expect(shown[0].querySelector('button')).toBeNull();
  });

  it('keeps the amber warning with a Settings link when auto-resume is off', async () => {
    const { onClose, onOpenSettingsAbout } = await mountDialog({
      check: { ...CHECK, pluginChanged: true, gatewayRestartNeeded: true },
      deployStatus: { ...DEPLOY, pluginStale: true },
      activeRuns: 2,
      autoResumeAfterRestart: false,
    });
    const shown = notices();
    expect(shown).toHaveLength(1);
    expect(shown[0].className).toContain('iris-tint-warn');
    expect(shown[0].textContent).toContain('will not continue on their own');
    const link = shown[0].querySelector('button');
    expect(link?.textContent?.trim()).toBe('Open Settings');
    link!.click();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenSettingsAbout).toHaveBeenCalledTimes(1);
  });

  it('shows no notice when nothing restarts and no run is active', async () => {
    await mountDialog({ activeRuns: 0 });
    expect(notices()).toHaveLength(0);
  });
});

describe('UpdateDialog in a browser that is not paired', () => {
  const UNPAIRED = { ...DEPLOY, pluginStale: true, needsPairing: true } as DeployStatus;
  const press = async (label: string) => {
    [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  };

  it('says so before anything is prepared for the update', async () => {
    await mountDialog({
      check: { ...CHECK, pluginChanged: true, gatewayRestartNeeded: true },
      deployStatus: UNPAIRED,
      activeRuns: 0,
    });
    await press('Update & Restart');
    expect(document.body.textContent).toContain('Only a paired browser can update Iris or restart the gateway.');
    expect(confirmGatewayRestart).not.toHaveBeenCalled();
    expect(applyAppUpdate).not.toHaveBeenCalled();
  });

  it('still opens the release page when there is nothing to update in place', async () => {
    const releaseUrl = 'https://docs.example/releases';
    await mountDialog({ check: { ...CHECK, mode: 'external_link', releaseUrl }, deployStatus: UNPAIRED, activeRuns: 0 });
    await press('Open on GitHub');
    expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith(releaseUrl);
    expect(applyAppUpdate).not.toHaveBeenCalled();
  });
});
