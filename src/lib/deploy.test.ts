import { describe, expect, it } from 'vitest';
import {
  deployDismissKey,
  describeDeployBanner,
  formatActiveRunsWarning,
  formatElapsed,
  isGatewayRestartInFlight,
} from './deploy';
import type { DeployStatus } from './types';

function baseStatus(overrides: Partial<DeployStatus> = {}): DeployStatus {
  return {
    runningBuildSha: 'aaaa1111bbbb',
    runningBuildDate: '2026-12-08T00:00:00Z',
    repoHeadSha: 'aaaa1111bbbb',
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
    gatewayNeedsRestart: false,
    localGatewayHostId: 'local',
    localGatewayOnline: true,
    localGatewayStatus: 'ok',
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

  it('surfaces active run warning only when relevant to the offered action', () => {
    // App-only rebuild does not interrupt background gateway runs, so ignore gateway-only activeRuns.
    const appOnlyWithGatewayRun = describeDeployBanner(
      baseStatus({ appStale: true, rustStale: true, activeRuns: 1 }),
      0,
    );
    expect(appOnlyWithGatewayRun.activeRunsWarning).toBeNull();

    // App-only rebuild DOES warn when this Iris window has active streaming runs.
    const appOnlyWithFrontendRuns = describeDeployBanner(
      baseStatus({ appStale: true, rustStale: true, activeRuns: 1 }),
      2,
    );
    expect(appOnlyWithFrontendRuns.activeRunsWarning).toBe('2 runs active');

    // Gateway restart DOES warn for gateway-side active runs even when Iris itself is idle.
    const gatewayWithRun = describeDeployBanner(
      baseStatus({ pluginStale: true, gatewayNeedsRestart: true, activeRuns: 1 }),
      0,
    );
    expect(gatewayWithRun.activeRunsWarning).toBe('1 run active');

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

  it('shows staged, non-dismissible progress with elapsed time during a gateway restart', () => {
    const stopping = describeDeployBanner(
      baseStatus({
        restartingGateway: true,
        gatewayRestartStage: 'stopping',
        gatewayRestartElapsedSecs: 12,
      }),
    );
    expect(stopping.tone).toBe('indigo');
    expect(stopping.busy).toBe(true);
    expect(stopping.dismissible).toBe(false);
    expect(stopping.primaryAction).toBeNull();
    expect(stopping.headline).toBe('Stopping local gateway…');
    expect(stopping.detail).toContain('Elapsed 12s.');

    const starting = describeDeployBanner(
      baseStatus({
        restartingGateway: true,
        gatewayRestartStage: 'starting',
        gatewayRestartElapsedSecs: 185,
        localGatewayOnline: false,
        localGatewayStatus: 'offline',
      }),
    );
    expect(starting.tone).toBe('indigo');
    expect(starting.headline).toBe('Local gateway is starting…');
    expect(starting.detail).toContain('Elapsed 3m 05s.');
    expect(starting.primaryAction).toBeNull();

    const preparing = describeDeployBanner(
      baseStatus({ restartingGateway: true, gatewayRestartStage: 'preparing' }),
    );
    expect(preparing.headline).toBe('Restarting local gateway…');
    expect(preparing.busy).toBe(true);
  });

  it('never offers a gateway restart while one started from Iris is in flight', () => {
    // Even if a status ever reported both, the offline gateway is not a restart prompt.
    const model = describeDeployBanner(
      baseStatus({
        restartingGateway: true,
        gatewayRestartStage: 'starting',
        gatewayNeedsRestart: true,
        localGatewayOnline: false,
        lastError: 'older error',
      }),
    );
    expect(model.busy).toBe(true);
    expect(model.primaryAction).toBeNull();
    expect(model.secondaryAction).toBeNull();
  });

  it('says the gateway is still starting after the budget, without a restart action', () => {
    const st = baseStatus({
      gatewayRestartStage: 'still_starting',
      gatewayRestartElapsedSecs: 302,
      gatewayNeedsRestart: true,
      localGatewayOnline: false,
      localGatewayStatus: 'offline',
    });
    const model = describeDeployBanner(st);
    expect(model.visible).toBe(true);
    expect(model.tone).toBe('amber');
    expect(model.busy).toBe(false);
    expect(model.headline).toBe('Local gateway is still starting');
    expect(model.detail).toContain('5m 02s');
    expect(model.detail).toContain('reconnect by itself when /health returns 200');
    expect(model.primaryAction).toBeNull();
    expect(model.secondaryAction).toBeNull();
    expect(model.dismissible).toBe(true);
    expect(isGatewayRestartInFlight(st)).toBe(true);

    // An unrelated Iris update is still offered, the gateway restart is not.
    const withApp = describeDeployBanner({ ...st, appStale: true, rustStale: true });
    expect(withApp.primaryAction?.kind).toBe('reload_app');
    expect(withApp.secondaryAction).toBeNull();

    // An error from something else keeps the gateway action hidden too.
    const withError = describeDeployBanner({ ...st, lastError: 'cargo build failed' });
    expect(withError.tone).toBe('red');
    expect(withError.primaryAction).toBeNull();
  });

  it('clears the still-starting notice once the gateway reports healthy', () => {
    const recovered = baseStatus({ gatewayRestartStage: null, gatewayRestartElapsedSecs: null });
    expect(describeDeployBanner(recovered).visible).toBe(false);
    expect(isGatewayRestartInFlight(recovered)).toBe(false);
  });

  it('offers Restart Gateway for an offline gateway only when Iris is not restarting it', () => {
    const offline = baseStatus({
      gatewayNeedsRestart: true,
      localGatewayOnline: false,
      localGatewayStatus: 'offline',
    });
    const model = describeDeployBanner(offline);
    expect(model.headline).toBe('Local Hermes gateway is offline');
    expect(model.primaryAction?.label).toBe('Restart Gateway');
  });

  it('formats elapsed time', () => {
    expect(formatElapsed(0)).toBe('0s');
    expect(formatElapsed(45)).toBe('45s');
    expect(formatElapsed(65)).toBe('1m 05s');
    expect(formatElapsed(240)).toBe('4m 00s');
    expect(formatElapsed(null)).toBeNull();
  });

  it('always shows red error banner when lastError is set', () => {
    const st = baseStatus({ lastError: 'cargo build failed' });
    const model = describeDeployBanner(st, 0, deployDismissKey(baseStatus()));
    expect(model.visible).toBe(true);
    expect(model.tone).toBe('red');
    expect(model.detail).toBe('cargo build failed');
  });
});
