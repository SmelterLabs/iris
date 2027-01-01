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

  it('stays hidden for routine app or plugin updates (handled by the status bar update dialog)', () => {
    expect(
      describeDeployBanner(
        baseStatus({
          isDevMode: true,
          repoHeadSha: 'cccc3333dddd',
          appStale: true,
          uiOnlyStale: true,
        }),
      ).visible,
    ).toBe(false);

    expect(
      describeDeployBanner(
        baseStatus({
          repoHeadSha: 'dddd4444eeee',
          appStale: true,
          rustStale: true,
        }),
      ).visible,
    ).toBe(false);

    expect(
      describeDeployBanner(
        baseStatus({
          repoHeadSha: 'eeee5555ffff',
          pluginStale: true,
          gatewayNeedsRestart: true,
        }),
      ).visible,
    ).toBe(false);
  });

  it('surfaces active run warning when an offline gateway restart is offered', () => {
    const gatewayWithRun = describeDeployBanner(
      baseStatus({
        localGatewayOnline: false,
        localGatewayStatus: 'offline',
        gatewayNeedsRestart: true,
        activeRuns: 1,
      }),
      0,
    );
    expect(gatewayWithRun.visible).toBe(true);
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

  it('surfaces a local gateway restart error while an app rebuild is running', () => {
    const model = describeDeployBanner(
      baseStatus({
        buildingApp: true,
        buildStage: 'Building Iris main (abc1234)…',
        lastError: 'Local gateway restart failed: The previous gateway restart command is still running.',
      }),
    );
    expect(model.visible).toBe(true);
    expect(model.tone).toBe('amber');
    expect(model.busy).toBe(true);
    expect(model.dismissible).toBe(false);
    expect(model.detail).toContain('Local gateway restart failed:');
    expect(model.detail).toContain('still rebuilding');
  });

  it('respects dismiss key until gateway state changes', () => {
    const st = baseStatus({
      localGatewayOnline: false,
      localGatewayStatus: 'offline',
      gatewayNeedsRestart: true,
    });
    const key = deployDismissKey(st);
    expect(describeDeployBanner(st, 0, key).visible).toBe(false);

    const changed = baseStatus({
      repoHeadSha: 'fedcba987654',
      localGatewayOnline: false,
      localGatewayStatus: 'offline',
      gatewayNeedsRestart: true,
    });
    expect(describeDeployBanner(changed, 0, key).visible).toBe(true);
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

  it('waits for live chats instead of failing when Hermes declines to restart', () => {
    const waiting = describeDeployBanner(
      baseStatus({
        restartingGateway: true,
        gatewayRestartStage: 'waiting_for_idle',
        gatewayRestartLiveSessions: 2,
        gatewayRestartCanInterrupt: true,
        gatewayRestartElapsedSecs: 40,
        localGatewayHostName: 'Workstation',
      }),
    );
    expect(waiting.tone).toBe('indigo');
    expect(waiting.busy).toBe(true);
    expect(waiting.headline).toBe(
      'Waiting for 2 live chats to finish before restarting the gateway on Workstation…',
    );
    expect(waiting.detail).toContain('nothing has been stopped');
    expect(waiting.detail).toContain('Restart now interrupts them.');
    expect(waiting.activeRunsWarning).toBe('2 live chats in progress');
    expect(waiting.primaryAction).toEqual({
      kind: 'interrupt_gateway_restart',
      label: 'Restart now',
      disabled: false,
    });

    // A custom restart command cannot be told to interrupt, so only waiting is offered.
    const customCommand = describeDeployBanner(
      baseStatus({
        restartingGateway: true,
        gatewayRestartStage: 'waiting_for_idle',
        gatewayRestartLiveSessions: 1,
        gatewayRestartCanInterrupt: false,
      }),
    );
    expect(customCommand.headline).toBe(
      'Waiting for 1 live chat to finish before restarting the local gateway…',
    );
    expect(customCommand.detail).toContain('as soon as it finishes');
    expect(customCommand.detail).not.toContain('Restart now');
    expect(customCommand.primaryAction).toBeNull();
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

  it('names the host and says whose agents are affected', () => {
    const offline = baseStatus({
      gatewayNeedsRestart: true,
      localGatewayOnline: false,
      localGatewayStatus: 'offline',
      localGatewayHostName: 'Server One',
    });
    const model = describeDeployBanner(offline);
    expect(model.headline).toBe('Hermes gateway on Server One is offline');
    expect(model.detail).toContain('Agents on Server One');
    expect(model.detail).toContain('other hosts are not affected');

    const waiting = describeDeployBanner(
      baseStatus({ gatewayRestartStage: 'still_starting', localGatewayHostName: 'Server One' }),
    );
    expect(waiting.headline).toBe('Gateway on Server One is still starting');
  });

  it('shows nothing for a gateway the backend does not want restarted', () => {
    // A degraded but serving gateway arrives with gatewayNeedsRestart false.
    const degraded = baseStatus({ localGatewayStatus: 'degraded', localGatewayHostName: 'Server One' });
    expect(describeDeployBanner(degraded).visible).toBe(false);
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
