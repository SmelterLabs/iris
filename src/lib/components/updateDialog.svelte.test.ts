// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import type { DeployStatus, HostHealthStatus, UpdateCheckResult } from '../types';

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
  hostStates?: HostHealthStatus[];
  activeRuns: number;
  waitingRuns?: number;
  autoResumeAfterRestart?: boolean;
}) {
  const onClose = vi.fn();
  const onOpenSettingsAbout = vi.fn();
  const onOpenSettingsHosts = vi.fn();
  const onBatchStarted = vi.fn();
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(
    mount(UpdateDialog, {
      target,
      props: {
        open: true,
        channel: props.check?.channel ?? 'main',
        check: props.check ?? CHECK,
        checking: false,
        checkError: null,
        deployStatus: props.deployStatus ?? DEPLOY,
        hostStates: props.hostStates ?? [],
        hermesVersion: null,
        hermesHostName: null,
        activeRuns: props.activeRuns,
        waitingRuns: props.waitingRuns,
        autoResumeAfterRestart: props.autoResumeAfterRestart,
        onClose,
        onRecheck: vi.fn(),
        onUpdateStarted: vi.fn(),
        onBatchStarted,
        onOpenSettingsAbout,
        onOpenSettingsHosts,
      },
    }),
  );
  flushSync();
  await tick();
  return { onClose, onOpenSettingsAbout, onOpenSettingsHosts, onBatchStarted };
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
    expect(shown[0].textContent).toContain(
      'wait for 1 active run to finish before restarting (up to 30 minutes) unless you choose Restart now',
    );
    expect(shown[0].textContent).toContain('If interrupted, it will continue automatically afterwards.');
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
    expect(shown[0].textContent).toContain(
      'wait for 2 active runs to finish before restarting (up to 30 minutes) unless you choose Restart now',
    );
    expect(shown[0].textContent).toContain('If interrupted, they will not continue on their own.');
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

describe('UpdateDialog companion gateway updates', () => {
  function remoteHost(overrides: Partial<HostHealthStatus> = {}): HostHealthStatus {
    return {
      hostId: 'host-studio',
      name: 'Studio Server',
      baseUrl: 'https://studio.example.test:8642',
      online: true,
      status: 'ok',
      version: '2026.12.2',
      gatewayState: 'running',
      activeRuns: 0,
      latencyMs: 18,
      hasSecret: true,
      error: null,
      issues: [],
      ...overrides,
    };
  }

  const press = async (label: string) => {
    [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  };

  it('defaults other remote gateways to unchecked (opt-in), offers Select all / Clear all, and hands only opted-in ids to applyAppUpdate', async () => {
    vi.mocked(applyAppUpdate).mockReset();
    vi.mocked(applyAppUpdate).mockResolvedValue({
      action: 'installer_launched',
      message: 'Launching installer…',
      url: null,
    });

    const hosts: HostHealthStatus[] = [
      remoteHost({
        hostId: 'host-local',
        name: 'Local Gateway',
        baseUrl: 'http://127.0.0.1:8642',
        bridgePlugin: { state: 'current', version: '0.14.0', expectedVersion: '0.14.0', selfUpdateSupported: true },
      }),
      remoteHost({
        hostId: 'host-studio',
        name: 'Studio Server',
        bridgePlugin: { state: 'current', version: '0.14.0', expectedVersion: '0.14.0', selfUpdateSupported: true },
      }),
      remoteHost({
        hostId: 'host-canary',
        name: 'Canary Box',
        bridgePlugin: { state: 'current', version: '0.14.0', expectedVersion: '0.14.0', selfUpdateSupported: true },
      }),
    ];

    const stableInstallerCheck: UpdateCheckResult = {
      ...CHECK,
      channel: 'stable',
      mode: 'installer',
      latestVersion: 'v0.7.0',
      assetName: 'Iris_0.7.0_x64-setup.exe',
      assetUrl: 'https://github.com/SmelterLabs/iris/releases/download/v0.7.0/Iris_0.7.0_x64-setup.exe',
      targetPluginVersion: '0.15.0',
    };

    const { onBatchStarted } = await mountDialog({
      check: stableInstallerCheck,
      hostStates: hosts,
      activeRuns: 0,
    });

    const studioBox = document.querySelector<HTMLInputElement>(
      '[data-update-gateway-option="host-studio"] input[type="checkbox"]',
    )!;
    const canaryBox = document.querySelector<HTMLInputElement>(
      '[data-update-gateway-option="host-canary"] input[type="checkbox"]',
    )!;
    const selectAllBtn = document.querySelector<HTMLButtonElement>('[data-update-select-all]')!;
    // Opt-in: every remote gateway starts unchecked so local updates never implicitly restart remote machines.
    expect(studioBox.checked).toBe(false);
    expect(canaryBox.checked).toBe(false);
    expect(selectAllBtn.textContent?.trim()).toBe('Select all');
    // Local gateway is never offered as a companion tick box.
    expect(document.querySelector('[data-update-gateway-option="host-local"]')).toBeNull();

    // Select all ticks every eligible remote gateway, then Clear all unticks them.
    selectAllBtn.click();
    flushSync();
    expect(studioBox.checked).toBe(true);
    expect(canaryBox.checked).toBe(true);
    expect(selectAllBtn.textContent?.trim()).toBe('Clear all');

    selectAllBtn.click();
    flushSync();
    expect(studioBox.checked).toBe(false);
    expect(canaryBox.checked).toBe(false);
    expect(selectAllBtn.textContent?.trim()).toBe('Select all');

    // Explicitly opt into Studio Server only and confirm.
    studioBox.click();
    flushSync();
    expect(studioBox.checked).toBe(true);
    expect(canaryBox.checked).toBe(false);

    await press('Download & Install');
    expect(applyAppUpdate).toHaveBeenCalledWith('stable', ['host-studio']);
    expect(onBatchStarted).toHaveBeenCalledTimes(1);
  });

  it('updates only local Iris without passing remote gateway ids when none are opted in', async () => {
    vi.mocked(applyAppUpdate).mockReset();
    vi.mocked(applyAppUpdate).mockResolvedValue({
      action: 'rebuilding_app',
      message: 'Rebuilding…',
      url: null,
    });

    const hosts: HostHealthStatus[] = [
      remoteHost({
        hostId: 'host-studio',
        name: 'Studio Server',
        bridgePlugin: { state: 'current', version: '0.14.0', expectedVersion: '0.14.0', selfUpdateSupported: true },
      }),
    ];

    const { onBatchStarted } = await mountDialog({
      check: { ...CHECK, targetPluginVersion: '0.15.0' },
      hostStates: hosts,
      activeRuns: 0,
    });

    await press('Update & Restart');
    expect(applyAppUpdate).toHaveBeenCalledWith('main');
    expect(onBatchStarted).not.toHaveBeenCalled();
  });

  it('shows no tick boxes when every other gateway is current or offline, and shows one manual-steps line for a too-old gateway', async () => {
    const hosts: HostHealthStatus[] = [
      remoteHost({
        hostId: 'host-fresh',
        name: 'Fresh Box',
        bridgePlugin: { state: 'current', version: '0.15.0', expectedVersion: '0.14.0', selfUpdateSupported: true },
      }),
      remoteHost({
        hostId: 'host-offline',
        name: 'Offline Box',
        online: false,
        status: 'offline',
        bridgePlugin: { state: 'behind', version: '0.14.0', expectedVersion: '0.14.0', selfUpdateSupported: true },
      }),
      remoteHost({
        hostId: 'host-old',
        name: 'Legacy Box',
        bridgePlugin: { state: 'behind', version: '0.13.0', expectedVersion: '0.14.0', selfUpdateSupported: false },
      }),
    ];

    const { onClose, onOpenSettingsHosts } = await mountDialog({
      check: { ...CHECK, targetPluginVersion: '0.15.0' },
      hostStates: hosts,
      activeRuns: 0,
    });

    expect(document.querySelectorAll('[data-update-gateway-option]')).toHaveLength(0);
    const manual = document.querySelector('[data-update-manual-gateway="host-old"]')!;
    expect(manual.textContent).toContain('Legacy Box');
    expect(manual.textContent).toContain('too old to update itself');

    manual.querySelector('button')!.click();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenSettingsHosts).toHaveBeenCalledTimes(1);
  });
});

describe('UpdateDialog gateways that are behind', () => {
  const host = (hostId: string, name: string, state: string) =>
    ({ hostId, name, baseUrl: `https://${hostId}.example.test`, online: true, status: 'ok', issues: [],
      bridgePlugin: { state, version: '0.13.0', expectedVersion: '0.14.0' } }) as unknown as HostHealthStatus;
  const behindRow = () => document.querySelector<HTMLElement>('[data-update-behind-gateways]');

  it('names them and links to Hosts & gateways while Iris itself is up to date', async () => {
    const { onOpenSettingsHosts } = await mountDialog({
      check: { ...CHECK, updateAvailable: false, canApplyInApp: false, mode: 'up_to_date', commitsBehind: 0 },
      hostStates: [host('host-remote', 'Studio Server', 'behind'), host('host-other', 'Build Box', 'current')],
      activeRuns: 0,
    });
    expect(behindRow()!.textContent).toContain('Studio Server');
    expect(behindRow()!.textContent).not.toContain('Build Box');
    behindRow()!.querySelector('button')!.click();
    expect(onOpenSettingsHosts).toHaveBeenCalledTimes(1);
  });

  it('names the local gateway beside an Iris update, and no gateway twice', async () => {
    await mountDialog({
      check: { ...CHECK, targetPluginVersion: '0.14.0' },
      hostStates: [host('host-local', 'This Computer', 'behind'), host('host-remote', 'Studio Server', 'behind')],
      activeRuns: 0,
    });
    expect(document.querySelector('[data-update-manual-gateway="host-remote"]')).not.toBeNull();
    expect(behindRow()!.textContent).toContain('This Computer');
    expect(behindRow()!.textContent).not.toContain('Studio Server');
  });
});
