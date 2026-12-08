import { describe, expect, it } from 'vitest';
import { deployDismissKey, describeDeployBanner, formatActiveRunsWarning } from './deploy';
import type { DeployStatus } from './types';

function baseStatus(overrides: Partial<DeployStatus> = {}): DeployStatus {
  return {
    runningBuildSha: 'aaaa1111bbbb',
    runningBuildDate: '2026-12-08T00:00:00Z',
    repoHeadSha: 'aaaa1111bbbb',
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
    localGatewayStatus: 'ok',
    buildingApp: false,
    restartingGateway: false,
    buildStage: null,
    lastError: null,
    activeRuns: 0,
    ...overrides,
  };
}

describe('describeDeployBanner', () => {
  it('stays hidden when everything is fresh and healthy', () => {
    const model = describeDeployBanner(baseStatus());
    expect(model.visible).toBe(false);
  });

  it('offers instant Reload UI in dev mode when only UI changed', () => {
    const model = describeDeployBanner(
      baseStatus({
        isDevMode: true,
        repoHeadSha: 'cccc3333dddd',
        appStale: true,
        uiOnlyStale: true,
      }),
    );
    expect(model.visible).toBe(true);
    expect(model.tone).toBe('amber');
    expect(model.primaryAction?.kind).toBe('reload_app');
    expect(model.primaryAction?.label).toBe('Reload UI');
    expect(model.shaBadge).toBe('aaaa111 → cccc333');
  });

  it('offers Rebuild & Restart in release mode when Rust or UI changed', () => {
    const model = describeDeployBanner(
      baseStatus({
        isDevMode: false,
        repoHeadSha: 'dddd4444eeee',
        appStale: true,
        rustStale: true,
      }),
    );
    expect(model.visible).toBe(true);
    expect(model.primaryAction?.label).toBe('Rebuild & Restart');
  });

  it('offers direct Restart Iris when a newer binary is already built on disk', () => {
    const model = describeDeployBanner(
      baseStatus({
        appStale: true,
        binaryNewerOnDisk: true,
      }),
    );
    expect(model.visible).toBe(true);
    expect(model.primaryAction?.label).toBe('Restart Iris');
  });

  it('shows Sync & Restart Gateway when plugin is stale', () => {
    const model = describeDeployBanner(
      baseStatus({
        repoHeadSha: 'eeee5555ffff',
        pluginStale: true,
        gatewayNeedsRestart: true,
      }),
    );
    expect(model.visible).toBe(true);
    expect(model.primaryAction?.kind).toBe('restart_gateway');
    expect(model.primaryAction?.label).toBe('Sync & Restart Gateway');
  });

  it('shows both actions when both app and local gateway need attention', () => {
    const model = describeDeployBanner(
      baseStatus({
        repoHeadSha: 'ffff6666aaaa',
        appStale: true,
        rustStale: true,
        pluginStale: true,
        gatewayNeedsRestart: true,
      }),
    );
    expect(model.visible).toBe(true);
    expect(model.primaryAction?.kind).toBe('reload_app');
    expect(model.secondaryAction?.kind).toBe('restart_gateway');
  });

  it('surfaces active run warning from max of backend and frontend counts', () => {
    const model = describeDeployBanner(
      baseStatus({ appStale: true, rustStale: true, activeRuns: 1 }),
      2,
    );
    expect(model.activeRunsWarning).toBe('2 runs active');
    expect(formatActiveRunsWarning(1)).toBe('1 run active');
    expect(formatActiveRunsWarning(0)).toBeNull();
  });

  it('shows indigo busy banner while building or restarting', () => {
    const model = describeDeployBanner(
      baseStatus({
        buildingApp: true,
        buildStage: 'Building Iris…',
      }),
    );
    expect(model.visible).toBe(true);
    expect(model.tone).toBe('indigo');
    expect(model.busy).toBe(true);
    expect(model.dismissible).toBe(false);
  });

  it('respects dismiss key until state changes', () => {
    const st = baseStatus({ repoHeadSha: '123456789abc', appStale: true, rustStale: true });
    const key = deployDismissKey(st);
    expect(describeDeployBanner(st, 0, key).visible).toBe(false);

    const newer = baseStatus({ repoHeadSha: 'fedcba987654', appStale: true, rustStale: true });
    expect(describeDeployBanner(newer, 0, key).visible).toBe(true);
  });

  it('always shows red error banner when lastError is set', () => {
    const st = baseStatus({ lastError: 'cargo build failed' });
    const model = describeDeployBanner(st, 0, deployDismissKey(baseStatus()));
    expect(model.visible).toBe(true);
    expect(model.tone).toBe('red');
    expect(model.detail).toBe('cargo build failed');
  });
});
