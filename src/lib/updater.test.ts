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
    expect(plan.restartsGateway).toBe(false);
    expect(plan.notices).toEqual([]);
  });

  describe('restart notices', () => {
    const mainRebuild = (overrides: Partial<UpdateCheckResult> = {}) =>
      baseCheck({
        channel: 'main',
        latestVersion: 'a1b2c3d',
        commitsBehind: 3,
        mode: 'git_rebuild',
        ...overrides,
      });
    const pluginUpdate = () => mainRebuild({ pluginChanged: true, gatewayRestartNeeded: true });

    it('shows nothing when no run is active and the gateway does not restart', () => {
      const plan = describeUpdatePlan(mainRebuild(), baseDeploy({ appStale: true }), {
        activeRuns: 0,
      });
      expect(plan.restartsGateway).toBe(false);
      expect(plan.notices).toEqual([]);
    });

    it('says active runs reconnect after an Iris-only relaunch, without warning styling', () => {
      const plan = describeUpdatePlan(mainRebuild(), baseDeploy({ appStale: true }), {
        activeRuns: 2,
        autoResume: false,
      });
      expect(plan.restartsGateway).toBe(false);
      expect(plan.notices).toEqual([
        {
          tone: 'neutral',
          text: '2 active runs will keep going and reconnect automatically after Iris relaunches.',
        },
      ]);
    });

    it('words the installer relaunch for one run', () => {
      const plan = describeUpdatePlan(baseCheck(), null, { activeRuns: 1 });
      expect(plan.notices).toEqual([
        {
          tone: 'neutral',
          text: '1 active run will keep going and reconnect automatically when Iris opens again.',
        },
      ]);
    });

    it('says nothing about runs when the update only opens GitHub', () => {
      const plan = describeUpdatePlan(
        baseCheck({ mode: 'external_link', canApplyInApp: false }),
        null,
        { activeRuns: 2 },
      );
      expect(plan.primaryLabel).toBe('Open on GitHub');
      expect(plan.notices).toEqual([]);
    });

    it('gives a neutral line for a gateway restart with no active runs', () => {
      const plan = describeUpdatePlan(pluginUpdate(), baseDeploy({ appStale: true, pluginStale: true }), {
        activeRuns: 0,
      });
      expect(plan.restartsGateway).toBe(true);
      expect(plan.notices).toEqual([
        {
          tone: 'neutral',
          text: 'Your local Hermes gateway will restart to load the updated bridge plugin.',
        },
      ]);
    });

    it('combines the gateway restart and active runs into one calm notice when auto-resume is on', () => {
      const plan = describeUpdatePlan(pluginUpdate(), baseDeploy({ appStale: true, pluginStale: true }), {
        activeRuns: 2,
        autoResume: true,
      });
      expect(plan.primaryLabel).toBe('Update & Restart');
      expect(plan.versionLine).toContain('3 commits');
      expect(plan.restartsGateway).toBe(true);
      // One notice only: no separate Iris-relaunch line repeating the same runs.
      expect(plan.notices).toEqual([
        {
          tone: 'info',
          text: 'Your local Hermes gateway will restart. 2 active runs will pause and continue automatically afterwards.',
        },
      ]);
    });

    it('keeps an amber warning naming the setting when auto-resume is off', () => {
      const plan = describeUpdatePlan(pluginUpdate(), baseDeploy({ appStale: true, pluginStale: true }), {
        activeRuns: 2,
        autoResume: false,
      });
      expect(plan.notices).toEqual([
        {
          tone: 'warn',
          text:
            'Your local Hermes gateway will restart. 2 active runs will be interrupted and will not continue on their own. ' +
            'Turn on “Resume active sessions after restarts” in Settings → About to continue them automatically.',
          linksResumeSetting: true,
        },
      ]);
    });

    it('words the auto-resume-off warning for one run', () => {
      const plan = describeUpdatePlan(pluginUpdate(), baseDeploy({ appStale: true, pluginStale: true }), {
        activeRuns: 1,
        autoResume: false,
      });
      expect(plan.notices[0].text).toContain('1 active run will be interrupted and will not continue on its own.');
      expect(plan.notices[0].text).toContain('to continue it automatically.');
    });

    it('adds the runs waiting on an approval or answer, which are not continued', () => {
      const plan = describeUpdatePlan(pluginUpdate(), baseDeploy({ appStale: true, pluginStale: true }), {
        activeRuns: 3,
        waitingRuns: 1,
        autoResume: true,
      });
      expect(plan.notices).toEqual([
        {
          tone: 'info',
          text:
            'Your local Hermes gateway will restart. 2 active runs will pause and continue automatically afterwards. ' +
            '1 run waiting on your approval or answer will need your answer again after the restart.',
        },
      ]);
    });

    it('mentions only the waiting run when it is the only active one', () => {
      const plan = describeUpdatePlan(pluginUpdate(), baseDeploy({ appStale: true, pluginStale: true }), {
        activeRuns: 1,
        waitingRuns: 1,
        autoResume: false,
      });
      expect(plan.notices).toEqual([
        {
          tone: 'info',
          text:
            'Your local Hermes gateway will restart. ' +
            '1 run waiting on your approval or answer will need your answer again after the restart.',
        },
      ]);
    });

    it('counts runs the gateway reports that this window does not show', () => {
      const plan = describeUpdatePlan(
        pluginUpdate(),
        baseDeploy({ appStale: true, pluginStale: true, activeRuns: 2 }),
        { activeRuns: 0 },
      );
      expect(plan.notices[0].text).toContain('2 active runs will pause and continue automatically');
    });

    it('uses the same notice for the plugin-only Sync & Restart Gateway path', () => {
      const plan = describeUpdatePlan(
        mainRebuild({ commitsBehind: 0, pluginChanged: true, gatewayRestartNeeded: true }),
        baseDeploy({ pluginStale: true }),
        { activeRuns: 1, autoResume: true },
      );
      expect(plan.primaryLabel).toBe('Sync & Restart Gateway');
      expect(plan.restartsGateway).toBe(true);
      expect(plan.notices).toEqual([
        {
          tone: 'info',
          text: 'Your local Hermes gateway will restart. 1 active run will pause and continue automatically afterwards.',
        },
      ]);
    });

    it('does not claim a restart the update does not perform', () => {
      // A desktop installer never restarts the gateway, even when its plugin is out of date.
      const plan = describeUpdatePlan(
        baseCheck({ pluginChanged: true, gatewayRestartNeeded: true }),
        baseDeploy({ pluginStale: true }),
        { activeRuns: 1 },
      );
      expect(plan.restartsGateway).toBe(false);
      expect(plan.notices).toEqual([
        {
          tone: 'neutral',
          text: 'Your local Hermes gateway needs a restart to load the updated bridge plugin. This update does not restart it.',
        },
        {
          tone: 'neutral',
          text: '1 active run will keep going and reconnect automatically when Iris opens again.',
        },
      ]);
    });

    it('does not restart a gateway when no local gateway is configured', () => {
      const plan = describeUpdatePlan(
        pluginUpdate(),
        baseDeploy({ appStale: true, pluginStale: true, localGatewayHostId: null }),
        { activeRuns: 0 },
      );
      expect(plan.restartsGateway).toBe(false);
      // Nor does it ask for a restart of a gateway that is not there.
      expect(plan.notices).toEqual([]);
    });

    it('follows the web server path, which also restarts a gateway that needs it', () => {
      const plan = describeUpdatePlan(
        mainRebuild({ gatewayRestartNeeded: true }),
        baseDeploy({ appStale: true, gatewayNeedsRestart: true }),
        { activeRuns: 0, web: true },
      );
      expect(plan.restartsGateway).toBe(true);
      expect(plan.notices).toEqual([{ tone: 'neutral', text: 'Your local Hermes gateway will restart.' }]);

      const relaunchOnly = describeUpdatePlan(mainRebuild(), baseDeploy({ appStale: true }), {
        activeRuns: 2,
        web: true,
      });
      expect(relaunchOnly.notices[0].text).toBe(
        '2 active runs will keep going and reconnect automatically after the Iris server restarts.',
      );
    });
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
