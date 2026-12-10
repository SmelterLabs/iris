import { describe, expect, it } from 'vitest';
import type { DeployStatus, UpdateCheckResult } from './types';
import { channelLabel, describeUpdatePlan, parseUpdateChannel } from './updater';

function baseCheck(overrides: Partial<UpdateCheckResult> = {}): UpdateCheckResult {
  return {
    channel: 'stable',
    currentVersion: '0.1.0',
    currentSha: '5b84f40abcdef',
    latestVersion: 'v0.2.0',
    latestSha: null,
    latestDate: '2026-12-10T00:00:00Z',
    commitsBehind: null,
    updateAvailable: true,
    canApplyInApp: true,
    mode: 'installer',
    releaseUrl: 'https://github.com/SmelterLabs/iris/releases/tag/v0.2.0',
    assetName: 'Iris_0.2.0_x64-setup.exe',
    assetUrl: 'https://github.com/SmelterLabs/iris/releases/download/v0.2.0/Iris_0.2.0_x64-setup.exe',
    repoAvailable: false,
    gatewayRestartNeeded: false,
    pluginChanged: false,
    summary: 'v0.2.0 is available (currently v0.1.0).',
    checkedAtSecs: 1_796_000_000,
    ...overrides,
  };
}

function baseDeploy(overrides: Partial<DeployStatus> = {}): DeployStatus {
  return {
    runningBuildSha: '5b84f40',
    runningBuildDate: '2026-12-09',
    repoHeadSha: '5b84f40',
    repoHeadVersion: '0.1.0',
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
    localGatewayHostId: 'local',
    localGatewayOnline: true,
    localGatewayStatus: 'healthy',
    buildingApp: false,
    restartingGateway: false,
    gatewayRestartStage: null,
    gatewayRestartElapsedSecs: null,
    buildStage: null,
    lastError: null,
    activeRuns: 0,
    ...overrides,
  };
}

describe('updater', () => {
  it('defaults update channel to stable for missing or unknown values', () => {
    expect(parseUpdateChannel(undefined)).toBe('stable');
    expect(parseUpdateChannel('')).toBe('stable');
    expect(parseUpdateChannel('beta')).toBe('stable');
    expect(parseUpdateChannel('main')).toBe('main');
    expect(parseUpdateChannel('MAIN')).toBe('main');
    expect(channelLabel('stable')).toBe('Stable');
    expect(channelLabel('main')).toBe('Main');
  });

  it('describes a stable installer update clearly', () => {
    const plan = describeUpdatePlan(baseCheck(), null, 0);
    expect(plan.canUpdate).toBe(true);
    expect(plan.primaryLabel).toBe('Download & Install');
    expect(plan.versionLine).toBe('v0.1.0 → v0.2.0');
    expect(plan.gatewayWarning).toBeNull();
    expect(plan.activeRunsWarning).toBeNull();
  });

  it('warns when a main update touches iris-gateway-bridge or runs are active', () => {
    const plan = describeUpdatePlan(
      baseCheck({
        channel: 'main',
        latestVersion: 'a1b2c3d',
        commitsBehind: 3,
        mode: 'git_rebuild',
        pluginChanged: true,
        gatewayRestartNeeded: true,
      }),
      baseDeploy({ appStale: true, pluginStale: true }),
      2,
    );
    expect(plan.canUpdate).toBe(true);
    expect(plan.primaryLabel).toBe('Update & Restart');
    expect(plan.versionLine).toContain('3 commits');
    expect(plan.gatewayWarning).toContain('iris-gateway-bridge');
    expect(plan.activeRunsWarning).toContain('2 agent runs');
  });

  it('reports up to date cleanly when no update is available', () => {
    const plan = describeUpdatePlan(
      baseCheck({ updateAvailable: false, mode: 'up_to_date', summary: 'Up to date on v0.1.0.' }),
      null,
      0,
    );
    expect(plan.canUpdate).toBe(false);
    expect(plan.headline).toBe('Iris is up to date');
  });
});
