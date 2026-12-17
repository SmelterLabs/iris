<script lang="ts">
  import UpdateDialog from '../lib/components/UpdateDialog.svelte';
  import type { DeployStatus, UpdateCheckResult } from '../lib/types';

  /** One state of the dialog, built from invented figures. */
  interface Scenario {
    id: string;
    label: string;
    check: UpdateCheckResult;
    deploy: DeployStatus;
    activeRuns: number;
    waitingRuns: number;
    autoResume: boolean;
  }

  const CHECK: UpdateCheckResult = {
    channel: 'main',
    currentVersion: '0.3.0',
    currentSha: 'abc1234def',
    latestVersion: 'def5678',
    latestSha: 'def5678',
    latestDate: '2026-12-12T00:00:00Z',
    commitsBehind: 3,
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
    checkedAtSecs: 1_796_000_000,
  };

  const DEPLOY: DeployStatus = {
    runningBuildSha: 'abc1234',
    runningBuildDate: '2026-12-09',
    repoHeadSha: 'def5678',
    repoHeadVersion: '0.3.0',
    commitsBehind: 3,
    runningExeModifiedSecs: null,
    isDevMode: false,
    repoAvailable: true,
    appStale: true,
    uiOnlyStale: false,
    rustStale: true,
    binaryNewerOnDisk: false,
    pluginStale: false,
    gatewayNeedsRestart: false,
    localGatewayHostId: 'host-local',
    localGatewayOnline: true,
    localGatewayStatus: 'healthy',
    buildingApp: false,
    restartingGateway: false,
    gatewayRestartStage: null,
    gatewayRestartElapsedSecs: null,
    buildStage: null,
    lastError: null,
    activeRuns: 0,
  } as DeployStatus;

  const PLUGIN_CHECK = { ...CHECK, pluginChanged: true, gatewayRestartNeeded: true };
  const PLUGIN_DEPLOY = { ...DEPLOY, pluginStale: true };

  const scenarios: Scenario[] = [
    { id: 'no-runs', label: 'No active runs', check: CHECK, deploy: DEPLOY, activeRuns: 0, waitingRuns: 0, autoResume: true },
    { id: 'iris-relaunch', label: 'Iris relaunch, 2 runs', check: CHECK, deploy: DEPLOY, activeRuns: 2, waitingRuns: 0, autoResume: true },
    { id: 'gateway-idle', label: 'Gateway restart, no runs', check: PLUGIN_CHECK, deploy: PLUGIN_DEPLOY, activeRuns: 0, waitingRuns: 0, autoResume: true },
    { id: 'gateway-resume-on', label: 'Gateway restart, auto-resume on', check: PLUGIN_CHECK, deploy: PLUGIN_DEPLOY, activeRuns: 2, waitingRuns: 0, autoResume: true },
    { id: 'gateway-resume-off', label: 'Gateway restart, auto-resume off', check: PLUGIN_CHECK, deploy: PLUGIN_DEPLOY, activeRuns: 2, waitingRuns: 0, autoResume: false },
    { id: 'gateway-waiting', label: 'Gateway restart, 1 waiting on approval', check: PLUGIN_CHECK, deploy: PLUGIN_DEPLOY, activeRuns: 3, waitingRuns: 1, autoResume: true },
    {
      id: 'plugin-only',
      label: 'Sync & Restart Gateway, 1 run',
      check: { ...PLUGIN_CHECK, commitsBehind: 0 },
      deploy: { ...PLUGIN_DEPLOY, appStale: false, rustStale: false },
      activeRuns: 1,
      waitingRuns: 0,
      autoResume: true,
    },
  ];

  const initial =
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('scenario') : null;
  let current = $state<Scenario>(scenarios.find((s) => s.id === initial) ?? scenarios[1]);
  let open = $state(true);
</script>

<main class="min-h-screen p-4 text-xs iris-text">
  <div class="flex flex-wrap gap-1.5">
    {#each scenarios as scenario (scenario.id)}
      <button
        type="button"
        class="iris-control px-2.5 py-1 {current.id === scenario.id ? 'iris-pill-active' : ''}"
        data-scenario={scenario.id}
        onclick={() => {
          current = scenario;
          open = true;
        }}
      >
        {scenario.label}
      </button>
    {/each}
  </div>
</main>

<UpdateDialog
  {open}
  channel="main"
  check={current.check}
  checking={false}
  checkError={null}
  deployStatus={current.deploy}
  hermesVersion="0.9.0"
  hermesHostName="host-local"
  activeRuns={current.activeRuns}
  waitingRuns={current.waitingRuns}
  autoResumeAfterRestart={current.autoResume}
  web={false}
  onClose={() => (open = false)}
  onRecheck={() => {}}
  onUpdateStarted={() => {}}
  onOpenSettingsAbout={() => {}}
/>
