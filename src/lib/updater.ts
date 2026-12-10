import type { DeployStatus, UpdateChannel, UpdateCheckResult } from './types';

export const DEFAULT_UPDATE_CHANNEL: UpdateChannel = 'stable';

export function parseUpdateChannel(raw: unknown): UpdateChannel {
  if (typeof raw === 'string' && raw.trim().toLowerCase() === 'main') {
    return 'main';
  }
  return 'stable';
}

export function channelLabel(channel: UpdateChannel): string {
  return channel === 'main' ? 'Main' : 'Stable';
}

export interface UpdateDialogPlan {
  headline: string;
  versionLine: string;
  steps: string[];
  gatewayWarning: string | null;
  activeRunsWarning: string | null;
  primaryLabel: string;
  canUpdate: boolean;
}

export function describeUpdatePlan(
  check: UpdateCheckResult | null,
  deployStatus: DeployStatus | null,
  activeRuns: number,
): UpdateDialogPlan {
  if (!check) {
    return {
      headline: 'Check for updates',
      versionLine: 'No update check has completed yet.',
      steps: ['Click Check again to look for updates on your selected channel.'],
      gatewayWarning: null,
      activeRunsWarning: null,
      primaryLabel: 'Check for updates',
      canUpdate: false,
    };
  }

  const currentShort =
    check.currentSha && check.currentSha !== 'unstamped' ? check.currentSha.slice(0, 7) : null;
  const currentLabel =
    check.channel === 'main' && currentShort
      ? `v${check.currentVersion} (${currentShort})`
      : `v${check.currentVersion}`;
  const targetLabel = check.latestVersion ?? 'latest';

  if (!check.updateAvailable) {
    return {
      headline: 'Iris is up to date',
      versionLine: `${currentLabel} · ${channelLabel(check.channel)} channel`,
      steps: [check.summary],
      gatewayWarning: null,
      activeRunsWarning: null,
      primaryLabel: 'Up to date',
      canUpdate: false,
    };
  }

  const steps: string[] = [];
  let primaryLabel = 'Update & Restart';

  if (check.mode === 'installer') {
    steps.push(
      `Downloads ${check.assetName ?? `Iris ${targetLabel}`} from GitHub Releases.`,
      'Launches the installer and closes Iris so the upgrade can complete.',
    );
    primaryLabel = 'Download & Install';
  } else if (check.mode === 'git_rebuild') {
    if (
      check.channel === 'main' &&
      deployStatus &&
      !deployStatus.appStale &&
      (check.commitsBehind ?? 0) === 0 &&
      check.pluginChanged
    ) {
      steps.push(
        'Syncs the updated iris-gateway-bridge plugin into your local Hermes home.',
        'Restarts your local Hermes gateway so the new plugin takes effect.',
      );
      primaryLabel = 'Sync & Restart Gateway';
    } else if (check.channel === 'main') {
      steps.push(
        'Pulls the latest commits on the main branch in your local checkout.',
        'Rebuilds Iris in the background and relaunches automatically when ready.',
      );
      primaryLabel = 'Update & Restart';
    } else {
      steps.push(
        `Checks out release tag ${targetLabel} in your local checkout.`,
        'Rebuilds Iris in the background and relaunches automatically when ready.',
      );
      primaryLabel = 'Update & Restart';
    }
  } else {
    steps.push(
      check.channel === 'main'
        ? 'Tracking main in-app requires a local git checkout. You can inspect the latest commits on GitHub or switch back to Stable.'
        : 'Opens the GitHub Releases page in your browser so you can download this release.',
    );
    primaryLabel = 'Open on GitHub';
  }

  const gatewayWarning =
    check.gatewayRestartNeeded || check.pluginChanged || deployStatus?.pluginStale
      ? 'This update includes changes to iris-gateway-bridge (or your local gateway needs a restart). Your local Hermes gateway will need to restart.'
      : null;

  const activeRunsWarning =
    activeRuns > 0
      ? `${activeRuns === 1 ? '1 agent run is' : `${activeRuns} agent runs are`} currently active. Restarting Iris will interrupt live streaming until it reconnects.`
      : null;

  const behindNote =
    check.commitsBehind && check.commitsBehind > 0
      ? ` (${check.commitsBehind} commit${check.commitsBehind === 1 ? '' : 's'})`
      : '';

  return {
    headline: `Update available (${channelLabel(check.channel)})`,
    versionLine: `${currentLabel} → ${targetLabel}${behindNote}`,
    steps,
    gatewayWarning,
    activeRunsWarning,
    primaryLabel,
    canUpdate: true,
  };
}
