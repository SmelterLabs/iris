import type { DeployStatus } from './types';

export type DeployBannerTone = 'amber' | 'indigo' | 'red';

export interface DeployBannerAction {
  kind: 'reload_app' | 'restart_gateway' | 'interrupt_gateway_restart';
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

/** Shown when a server without pairing would refuse an update or a gateway restart. */
export const NEEDS_PAIRING =
  'Only a paired browser can update Iris or restart the gateway. Start iris-web without --no-pairing and pair this browser, or do it on the server.';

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
    const hasError = Boolean(status.lastError);
    return {
      visible: true,
      tone: hasError ? 'amber' : 'indigo',
      busy: true,
      headline: status.buildStage ?? 'Building & restarting Iris…',
      detail: hasError
        ? `${status.lastError} Iris is still rebuilding and will relaunch once ready.`
        : 'Iris will relaunch automatically once the build finishes.',
      shaBadge,
      activeRunsWarning: appActiveRunsWarning,
      primaryAction: null,
      secondaryAction: null,
      dismissible: false,
    };
  }

  if (status.restartingGateway) {
    const progress = describeGatewayRestartProgress(status);
    const waiting = status.gatewayRestartStage === 'waiting_for_idle';
    const liveChats = liveChatsLabel(status.gatewayRestartLiveSessions);
    return {
      visible: true,
      tone: 'indigo',
      busy: true,
      headline: progress.headline,
      detail: progress.detail,
      shaBadge,
      activeRunsWarning: waiting ? `${liveChats} in progress` : gatewayActiveRunsWarning,
      primaryAction:
        waiting && status.gatewayRestartCanInterrupt
          ? { kind: 'interrupt_gateway_restart', label: 'Restart now', disabled: false }
          : null,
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
      headline: `${capitalize(gatewayName(status))} is still starting`,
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

  // Routine app or plugin updates surface quietly through the bottom-right "Update available"
  // pill (respecting the user's Stable / Main channel) rather than dropping a full-width top
  // banner. Keep the top banner strictly for active progress, errors, and offline/unhealthy
  // local gateways.
  const gatewayUnhealthy =
    status.gatewayNeedsRestart &&
    !status.pluginStale &&
    Boolean(status.localGatewayHostId) &&
    !gatewayRestartInFlight;
  if (!gatewayUnhealthy) {
    return hidden;
  }

  const key = deployDismissKey(status);
  if (dismissedKey && dismissedKey === key) {
    return hidden;
  }

  const gwAction: DeployBannerAction = {
    kind: 'restart_gateway',
    label: gatewayActionLabel(status),
    disabled: false,
  };

  const hostName = status.localGatewayHostName?.trim() || null;
  const headline = hostName
    ? `Hermes gateway on ${hostName} is ${status.localGatewayOnline ? (status.localGatewayStatus ?? 'unhealthy') : 'offline'}`
    : !status.localGatewayOnline
      ? 'Local Hermes gateway is offline'
      : `Local Hermes gateway is ${status.localGatewayStatus ?? 'unhealthy'}`;
  // Say whose agents are affected: the gateway this copy of Iris can restart is one host of
  // several, and a chat with an agent on another host keeps working.
  const detail = hostName
    ? `Agents on ${hostName} need it for sessions and live streaming. Agents on other hosts are not affected.`
    : 'Restart the local gateway to restore live session and run streaming.';

  return {
    visible: true,
    tone: 'amber',
    busy: false,
    headline,
    detail,
    shaBadge: null,
    activeRunsWarning: gatewayActiveRunsWarning,
    primaryAction: gwAction,
    secondaryAction: null,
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
    case 'waiting_for_idle': {
      const liveChats = liveChatsLabel(status.gatewayRestartLiveSessions);
      return {
        headline: `Waiting for ${liveChats} to finish before restarting the ${gatewayName(status)}…`,
        detail:
          `Hermes restarts only between replies, so nothing has been stopped. The restart ` +
          `runs as soon as ${status.gatewayRestartLiveSessions === 1 ? 'it finishes' : 'they finish'}.` +
          (status.gatewayRestartCanInterrupt ? ' Restart now interrupts them.' : '') +
          suffix,
      };
    }
    case 'stopping':
      return {
        headline: `Stopping ${gatewayName(status)}…`,
        detail: `The running gateway still answers /health while it shuts down.${suffix}`,
      };
    case 'starting':
      return {
        headline: `${capitalize(gatewayName(status))} is starting…`,
        detail: `Waiting for /health to return 200; a slow boot can take several minutes.${suffix}`,
      };
    default:
      return {
        headline: `Restarting ${gatewayName(status)}…`,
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

/** `1 live chat`, `2 live chats`; a missing count reads as plural. */
export function liveChatsLabel(count: number | null | undefined): string {
  if (count === 1) return '1 live chat';
  if (count != null && Number.isFinite(count) && count > 1) return `${count} live chats`;
  return 'live chats';
}

/** How the banner names the gateway this copy of Iris can restart. */
function gatewayName(status: DeployStatus): string {
  const hostName = status.localGatewayHostName?.trim();
  return hostName ? `gateway on ${hostName}` : 'local gateway';
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function gatewayActionLabel(status: DeployStatus): string {
  return status.pluginStale ? 'Sync & Restart Gateway' : 'Restart Gateway';
}
