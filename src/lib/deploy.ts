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
  const activeRunsWarning = formatActiveRunsWarning(totalActiveRuns);
  const runShort = shortSha(status.runningBuildSha);
  const headShort = shortSha(status.repoHeadSha);
  const shaBadge =
    runShort && headShort && runShort !== headShort
      ? `${runShort} → ${headShort}`
      : headShort ?? runShort;

  // Busy states always show and cannot be dismissed.
  if (status.buildingApp || status.restartingGateway) {
    return {
      visible: true,
      tone: 'indigo',
      busy: true,
      headline:
        status.buildStage ??
        (status.buildingApp ? 'Building & restarting Iris…' : 'Restarting local gateway…'),
      detail: status.buildingApp
        ? 'Iris will relaunch automatically once the build finishes.'
        : 'Waiting for local Hermes gateway health check.',
      shaBadge,
      activeRunsWarning,
      primaryAction: null,
      secondaryAction: null,
      dismissible: false,
    };
  }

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
      status.gatewayNeedsRestart && status.localGatewayHostId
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
      activeRunsWarning,
      primaryAction: appAction ?? gwAction,
      secondaryAction: appAction && gwAction ? gwAction : null,
      dismissible: true,
    };
  }

  const needsApp = status.appStale;
  const needsGateway = status.gatewayNeedsRestart && Boolean(status.localGatewayHostId);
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
    activeRunsWarning,
    primaryAction: appAction ?? gwAction,
    secondaryAction: appAction && gwAction ? gwAction : null,
    dismissible: true,
  };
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
