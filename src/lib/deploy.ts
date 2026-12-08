import type { DeployStatus } from './types';

export type DeployBannerTone = 'amber' | 'indigo' | 'red';

export interface DeployBannerAction {
  kind: 'reload_app' | 'restart_gateway';
  label: string;
  disabled: boolean;
}

export interface DeployBannerModel {
  visible: boolean;
  tone: DeployBannerTone;
  busy: boolean;
  headline: string;
  detail: string | null;
  shaBadge: string | null;
  activeRunsWarning: string | null;
  primaryAction: DeployBannerAction | null;
  secondaryAction: DeployBannerAction | null;
  dismissible: boolean;
}

export function shortSha(sha: string | null | undefined): string | null {
  if (!sha) return null;
  const trimmed = sha.trim();
  if (!trimmed || trimmed === 'unstamped' || trimmed === 'preview') return null;
  return trimmed.slice(0, 7);
}

/**
 * Stable key representing the current actionable deploy state.
 * Dismissing the banner hides it for this key until a newer commit, gateway state,
 * or error arrives.
 */
export function deployDismissKey(status: DeployStatus): string {
  return [
    status.repoHeadSha ?? '',
    status.appStale ? 'app' : '',
    status.uiOnlyStale ? 'ui' : '',
    status.binaryNewerOnDisk ? 'bin' : '',
    status.pluginStale ? 'plugin' : '',
    status.gatewayNeedsRestart ? 'gw' : '',
    status.localGatewayOnline ? 'on' : 'off',
    status.gatewayRestartStage === 'still_starting' ? 'still-starting' : '',
    status.lastError ?? '',
  ].join('|');
}

export function formatActiveRunsWarning(activeRuns: number): string | null {
  if (activeRuns <= 0) return null;
  return activeRuns === 1 ? '1 run active' : `${activeRuns} runs active`;
}

export function describeDeployBanner(
  status: DeployStatus | null,
  frontendActiveRuns = 0,
  dismissedKey: string | null = null,
): DeployBannerModel {
  const hidden: DeployBannerModel = {
    visible: false,
    tone: 'amber',
    busy: false,
    headline: '',
    detail: null,
    shaBadge: null,
    activeRunsWarning: null,
    primaryAction: null,
    secondaryAction: null,
    dismissible: false,
  };

  if (!status) return hidden;

  const totalActiveRuns = Math.max(status.activeRuns, frontendActiveRuns);
  const gatewayActiveRunsWarning = formatActiveRunsWarning(totalActiveRuns);
  const appActiveRunsWarning = formatActiveRunsWarning(frontendActiveRuns);
  const runShort = shortSha(status.runningBuildSha);
  const headShort = shortSha(status.repoHeadSha);
  const shaBadge =
    runShort && headShort && runShort !== headShort
      ? `${runShort} → ${headShort}`
      : headShort ?? runShort;

  // Busy states always show and cannot be dismissed.
  if (status.buildingApp) {
    return {
      visible: true,
      tone: 'indigo',
      busy: true,
      headline: status.buildStage ?? 'Building & restarting Iris…',
      detail: 'Iris will relaunch automatically once the build finishes.',
      shaBadge,
      activeRunsWarning: appActiveRunsWarning,
      primaryAction: null,
      secondaryAction: null,
      dismissible: false,
    };
  }

  if (status.restartingGateway) {
    const progress = describeGatewayRestartProgress(status);
    return {
      visible: true,
      tone: 'indigo',
      busy: true,
      headline: progress.headline,
      detail: progress.detail,
      shaBadge,
      activeRunsWarning: gatewayActiveRunsWarning,
      primaryAction: null,
      secondaryAction: null,
      dismissible: false,
    };
  }

  // A restart started from Iris is still in flight after its time budget. The gateway
  // action is never offered here: a second restart would stop the gateway mid-boot.
  const gatewayRestartInFlight = isGatewayRestartInFlight(status);

  // Error state always surfaces until dismissed or cleared.
  if (status.lastError) {
    const appAction: DeployBannerAction | null = status.appStale
      ? {
          kind: 'reload_app',
          label: appActionLabel(status),
          disabled: false,
        }
      : null;
    const gwAction: DeployBannerAction | null =
      status.gatewayNeedsRestart && status.localGatewayHostId && !gatewayRestartInFlight
        ? {
            kind: 'restart_gateway',
            label: gatewayActionLabel(status),
            disabled: false,
          }
        : null;

    return {
      visible: true,
      tone: 'red',
      busy: false,
      headline: 'Reload / restart failed',
      detail: status.lastError,
      shaBadge,
      activeRunsWarning: gwAction ? gatewayActiveRunsWarning : appActiveRunsWarning,
      primaryAction: appAction ?? gwAction,
      secondaryAction: appAction && gwAction ? gwAction : null,
      dismissible: true,
    };
  }

  const needsApp = status.appStale;

  // Budget ran out while the gateway was still down or booting. This is a notice, not a
  // failure: the backend clears it by itself once the gateway reports healthy.
  if (status.gatewayRestartStage === 'still_starting') {
    const elapsed = formatElapsed(status.gatewayRestartElapsedSecs);
    return {
      visible: true,
      tone: 'amber',
      busy: false,
      headline: 'Local gateway is still starting',
      detail:
        `${elapsed ? `Not healthy yet after ${elapsed}. ` : ''}` +
        'Iris will reconnect by itself when /health returns 200 — do not restart it again.',
      shaBadge: needsApp ? shaBadge : null,
      activeRunsWarning: gatewayActiveRunsWarning,
      primaryAction: needsApp
        ? { kind: 'reload_app', label: appActionLabel(status), disabled: false }
        : null,
      secondaryAction: null,
      dismissible: true,
    };
  }

  const needsGateway =
    status.gatewayNeedsRestart && Boolean(status.localGatewayHostId) && !gatewayRestartInFlight;
  if (!needsApp && !needsGateway) {
    return hidden;
  }

  const key = deployDismissKey(status);
  if (dismissedKey && dismissedKey === key) {
    return hidden;
  }

  const appAction: DeployBannerAction | null = needsApp
    ? {
        kind: 'reload_app',
        label: appActionLabel(status),
        disabled: false,
      }
    : null;

  const gwAction: DeployBannerAction | null = needsGateway
    ? {
        kind: 'restart_gateway',
        label: gatewayActionLabel(status),
        disabled: false,
      }
    : null;

  let headline: string;
  let detail: string | null = null;

  if (needsApp && needsGateway) {
    headline = 'Iris app & local Hermes gateway have updates';
    detail = status.pluginStale
      ? 'Both Iris and iris-gateway-bridge have newer commits.'
      : 'Iris has new changes and the local gateway needs a restart.';
  } else if (needsApp) {
    if (status.isDevMode && status.uiOnlyStale) {
      headline = 'New Iris UI ready';
      detail = 'Frontend source changed — reload the view to pick it up.';
    } else if (status.binaryNewerOnDisk && !status.rustStale && !status.uiOnlyStale) {
      headline = 'Updated Iris binary ready on disk';
      detail = 'Restart Iris to switch to the newly compiled binary.';
    } else {
      headline = 'Iris update available';
      detail = status.rustStale
        ? 'Rust backend changed — rebuild & restart Iris to apply.'
        : 'New commits detected in this checkout — rebuild & restart Iris.';
    }
  } else if (status.pluginStale) {
    headline = 'Gateway plugin updated';
    detail = 'Sync iris-gateway-bridge and restart the local Hermes gateway.';
  } else {
    headline = !status.localGatewayOnline
      ? 'Local Hermes gateway is offline'
      : `Local Hermes gateway is ${status.localGatewayStatus ?? 'unhealthy'}`;
    detail = 'Restart the local gateway to restore live session and run streaming.';
  }

  return {
    visible: true,
    tone: 'amber',
    busy: false,
    headline,
    detail,
    shaBadge: needsApp || status.pluginStale ? shaBadge : null,
    activeRunsWarning: needsGateway ? gatewayActiveRunsWarning : appActiveRunsWarning,
    primaryAction: appAction ?? gwAction,
    secondaryAction: appAction && gwAction ? gwAction : null,
    dismissible: true,
  };
}

/**
 * True from the click on a gateway restart until Iris stops tracking it: inside the time
 * budget (`restartingGateway`) and afterwards while the gateway is still starting.
 */
export function isGatewayRestartInFlight(status: DeployStatus): boolean {
  return status.restartingGateway || status.gatewayRestartStage != null;
}

/** `45s`, `1m 05s`; null when the elapsed time is unknown. */
export function formatElapsed(seconds: number | null | undefined): string | null {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return null;
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return mins === 0 ? `${secs}s` : `${mins}m ${String(secs).padStart(2, '0')}s`;
}

/** Headline and detail for a restart in progress, following the stage the backend observed. */
function describeGatewayRestartProgress(status: DeployStatus): {
  headline: string;
  detail: string;
} {
  const elapsed = formatElapsed(status.gatewayRestartElapsedSecs);
  const suffix = elapsed ? ` Elapsed ${elapsed}.` : '';
  switch (status.gatewayRestartStage) {
    case 'stopping':
      return {
        headline: 'Stopping local gateway…',
        detail: `The running gateway still answers /health while it shuts down.${suffix}`,
      };
    case 'starting':
      return {
        headline: 'Local gateway is starting…',
        detail: `Waiting for /health to return 200; a slow boot can take several minutes.${suffix}`,
      };
    default:
      return {
        headline: 'Restarting local gateway…',
        detail: `Launching the gateway restart command.${suffix}`,
      };
  }
}

function appActionLabel(status: DeployStatus): string {
  if (status.isDevMode && status.uiOnlyStale && !status.rustStale && !status.binaryNewerOnDisk) {
    return 'Reload UI';
  }
  if (status.binaryNewerOnDisk && !status.rustStale && !status.uiOnlyStale) {
    return 'Restart Iris';
  }
  return 'Rebuild & Restart';
}

function gatewayActionLabel(status: DeployStatus): string {
  return status.pluginStale ? 'Sync & Restart Gateway' : 'Restart Gateway';
}
