import { isLocalBaseUrl } from './settings/workspace';
import type { DeployStatus, HostHealthStatus, UpdateChannel, UpdateCheckResult } from './types';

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

/** How strongly a notice in the update dialog is styled. Only `warn` uses the amber tint. */
export type UpdateNoticeTone = 'neutral' | 'info' | 'warn';

export interface UpdateNotice {
  tone: UpdateNoticeTone;
  text: string;
  /** Offer a link to the "Resume active sessions after restarts" setting next to the text. */
  linksResumeSetting?: boolean;
}

/** What the dialog knows about the runs an update could affect, read from state Iris already keeps. */
export interface UpdateRunContext {
  /** Runs this window shows as in progress, including runs waiting on the user. */
  activeRuns: number;
  /** Of those, runs waiting on a tool approval or an answer to a question. */
  waitingRuns?: number;
  /** `ui.autoResumeAfterRestart`; defaults to on, like the setting. */
  autoResume?: boolean;
  /** True when this page is served by `iris-web`, which updates through its own server path. */
  web?: boolean;
}

export interface UpdateDialogPlan {
  headline: string;
  versionLine: string;
  steps: string[];
  /** Applying this update restarts the local Hermes gateway. */
  restartsGateway: boolean;
  /** What happens to the gateway and to active runs; at most one of them is about runs. */
  notices: UpdateNotice[];
  primaryLabel: string;
  canUpdate: boolean;
}

function countRuns(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * The notice for a gateway restart Iris performs, and what happens to the runs on that gateway.
 * By default `hermes gateway restart` waits for live sessions to finish (up to 30 minutes)
 * unless the user confirms **Restart now** (`--yes`). Iris snapshots active sessions before
 * starting the restart; if any were interrupted, it sends one continuation to each when
 * auto-resume is on, and never to a session waiting on an approval or answer (its prompt is
 * restored instead).
 */
export function describeGatewayRestartNotice(options: {
  runs: number;
  waitingRuns: number;
  autoResume: boolean;
  /** Why the gateway restarts, as a phrase ("to load the updated bridge plugin"). */
  reason: string | null;
}): UpdateNotice {
  const waiting = Math.max(0, Math.min(options.waitingRuns, options.runs));
  const running = Math.max(0, options.runs - waiting);
  if (running === 0 && waiting === 0) {
    return {
      tone: 'neutral',
      text: `Your local Hermes gateway will restart${options.reason ? ` ${options.reason}` : ''}.`,
    };
  }

  const parts: string[] = [];
  let tone: UpdateNoticeTone = 'info';
  let linksResumeSetting = false;
  if (running > 0) {
    const one = running === 1;
    parts.push(
      `Your local Hermes gateway will wait for ${countRuns(running, 'active run')} to finish before restarting (up to 30 minutes) unless you choose Restart now.`,
    );
    if (options.autoResume) {
      parts.push(
        `If interrupted, ${one ? 'it' : 'they'} will continue automatically afterwards.`,
      );
    } else {
      parts.push(
        `If interrupted, ${one ? 'it' : 'they'} will not continue on ${one ? 'its' : 'their'} own.`,
        `Turn on “Continue interrupted sessions” in Settings → Chat to continue ${one ? 'it' : 'them'} automatically.`,
      );
      tone = 'warn';
      linksResumeSetting = true;
    }
  } else {
    parts.push(
      'Your local Hermes gateway will wait for live runs to finish before restarting (up to 30 minutes) unless you choose Restart now.',
    );
  }
  if (waiting > 0) {
    parts.push(
      `${countRuns(waiting, 'run')} waiting on your approval or answer will need your answer again after the restart.`,
    );
  }
  return linksResumeSetting
    ? { tone, text: parts.join(' '), linksResumeSetting }
    : { tone, text: parts.join(' ') };
}

export function describeUpdatePlan(
  check: UpdateCheckResult | null,
  deployStatus: DeployStatus | null,
  runContext: UpdateRunContext | number,
): UpdateDialogPlan {
  const context: UpdateRunContext =
    typeof runContext === 'number' ? { activeRuns: runContext } : runContext;
  if (!check) {
    return {
      headline: 'Check for updates',
      versionLine: 'No update check has completed yet.',
      steps: ['Click Check again to look for updates on your selected channel.'],
      restartsGateway: false,
      notices: [],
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
      restartsGateway: false,
      notices: [],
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

  const pluginOutdated = check.pluginChanged || Boolean(deployStatus?.pluginStale);
  const hasLocalGateway = deployStatus ? Boolean(deployStatus.localGatewayHostId) : true;
  // Mirrors the backend apply path (`updater.rs`): a desktop update from a checkout restarts the
  // local gateway only to load a changed bridge plugin; an `iris-web` update also restarts a
  // gateway that reported it needs one. An installer or a GitHub link never restarts it.
  const restartsGateway =
    check.mode === 'git_rebuild' &&
    hasLocalGateway &&
    (context.web
      ? check.gatewayRestartNeeded || Boolean(deployStatus?.pluginStale)
      : pluginOutdated);
  const relaunchesIris =
    check.mode === 'installer' ||
    (check.mode === 'git_rebuild' && primaryLabel !== 'Sync & Restart Gateway');

  const activeRuns = Math.max(0, context.activeRuns);
  const waitingRuns = Math.max(0, context.waitingRuns ?? 0);
  const notices: UpdateNotice[] = [];

  if (restartsGateway) {
    // The gateway may also be running turns this window does not show.
    notices.push(
      describeGatewayRestartNotice({
        runs: Math.max(activeRuns, deployStatus?.activeRuns ?? 0),
        waitingRuns,
        autoResume: context.autoResume ?? true,
        reason: pluginOutdated ? 'to load the updated bridge plugin' : null,
      }),
    );
  } else {
    if (hasLocalGateway && (check.gatewayRestartNeeded || pluginOutdated)) {
      notices.push({
        tone: 'neutral',
        text: `Your local Hermes gateway needs a restart${pluginOutdated ? ' to load the updated bridge plugin' : ''}. This update does not restart it.`,
      });
    }
    // An Iris-only relaunch leaves runs going on the gateway, and Iris re-attaches to them.
    if (relaunchesIris && activeRuns > 0) {
      const when = context.web
        ? 'after the Iris server restarts'
        : check.mode === 'installer'
          ? 'when Iris opens again'
          : 'after Iris relaunches';
      notices.push({
        tone: 'neutral',
        text: `${countRuns(activeRuns, 'active run')} will keep going and reconnect automatically ${when}.`,
      });
    }
  }

  const behindNote =
    check.commitsBehind && check.commitsBehind > 0
      ? ` (${check.commitsBehind} commit${check.commitsBehind === 1 ? '' : 's'})`
      : '';

  return {
    headline: `Update available (${channelLabel(check.channel)})`,
    versionLine: `${currentLabel} → ${targetLabel}${behindNote}`,
    steps,
    restartsGateway,
    notices,
    primaryLabel,
    canUpdate: true,
  };
}

// --- Other gateways updated together with Iris --------------------------------------------

export interface OtherGatewayUpdateCandidate {
  hostId: string;
  hostName: string;
  fromVersion: string | null;
  toVersion: string | null;
  /** True when the target plugin version could not be known beforehand; the gateway decides. */
  uncertainTarget: boolean;
}

export interface OtherGatewayManualNotice {
  hostId: string;
  hostName: string;
  fromVersion: string | null;
  reason: string | null;
}

export interface OtherGatewaysUpdatePlan {
  /** Connected non-local gateways that will be behind and support verified self-update (pre-ticked). */
  updatable: OtherGatewayUpdateCandidate[];
  /** Connected non-local gateways that will be behind but are too old or cannot restart themselves. */
  manualOnly: OtherGatewayManualNotice[];
}

function parseSemverTuple(raw: string | null | undefined): [number, number, number] | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^[vV]/, '');
  const core = trimmed.split(/[-+]/)[0]?.trim();
  if (!core) return null;
  const parts = core.split('.');
  if (parts.length !== 3) return null;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : Number.NaN));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  return [nums[0], nums[1], nums[2]];
}

function compareSemverTuples(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): number {
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  if (a[2] !== b[2]) return a[2] < b[2] ? -1 : 1;
  return 0;
}

function hostOnlineAndReachable(host: HostHealthStatus): boolean {
  return (
    host.online &&
    host.status !== 'connecting' &&
    host.status !== 'auth_error' &&
    host.status !== 'offline' &&
    host.status !== 'error'
  );
}

/**
 * Determine which non-local gateways will be behind after applying `check`.
 *
 * Rules:
 * - Never includes the local gateway (it keeps its own sync-and-restart path).
 * - Never includes offline, connecting, auth_error, unknown, or not_installed hosts.
 * - Compares against the update target (`targetPluginVersion` / `targetPluginFingerprint`), not
 *   the running Iris build. When the target cannot be known beforehand, offers the gateway so it
 *   can answer that it is already current.
 * - Splits gateways that cannot self-update (older than 0.14.0 or unrestartable) into `manualOnly`.
 */
export function classifyOtherGatewaysForUpdate(
  hostStates: readonly HostHealthStatus[] | null | undefined,
  localGatewayHostId: string | null | undefined,
  check: UpdateCheckResult | null | undefined,
): OtherGatewaysUpdatePlan {
  if (
    !hostStates ||
    hostStates.length === 0 ||
    !check ||
    !check.updateAvailable ||
    !check.canApplyInApp ||
    (check.mode !== 'installer' && check.mode !== 'git_rebuild')
  ) {
    return { updatable: [], manualOnly: [] };
  }

  const localId =
    localGatewayHostId ?? hostStates.find((h) => isLocalBaseUrl(h.baseUrl))?.hostId ?? null;
  const targetVer = parseSemverTuple(check.targetPluginVersion);
  const targetFp = check.targetPluginFingerprint?.trim().toLowerCase() || null;

  const updatable: OtherGatewayUpdateCandidate[] = [];
  const manualOnly: OtherGatewayManualNotice[] = [];

  for (const host of hostStates) {
    if (localId && host.hostId === localId) continue;
    if (!hostOnlineAndReachable(host)) continue;

    const bp = host.bridgePlugin;
    if (!bp || bp.state === 'unknown' || bp.state === 'not_installed') continue;

    const installedVer = parseSemverTuple(bp.version);
    const installedFp = bp.fingerprint?.trim().toLowerCase() || null;

    let willBeBehind = false;
    let uncertainTarget = false;

    if (targetVer !== null) {
      if (installedVer === null) {
        // Plugin answered but is too old to report its version.
        willBeBehind = true;
      } else {
        const cmp = compareSemverTuples(installedVer, targetVer);
        if (cmp < 0) {
          willBeBehind = true;
        } else if (cmp > 0) {
          willBeBehind = false;
        } else if (check.channel === 'main') {
          if (targetFp) {
            willBeBehind = installedFp !== targetFp;
          } else {
            willBeBehind = bp.state === 'behind' || check.pluginChanged || !check.repoAvailable;
            uncertainTarget = !bp.fingerprintMismatch && !check.pluginChanged && !check.repoAvailable;
          }
        } else {
          // Same semver on Stable -> will be current after update.
          willBeBehind = false;
        }
      }
    } else {
      // Target plugin version could not be determined beforehand -> offer the gateway so it can
      // either update or answer that it is already current.
      willBeBehind = true;
      uncertainTarget = bp.state !== 'behind';
    }

    if (!willBeBehind) continue;

    if (bp.selfUpdateSupported) {
      updatable.push({
        hostId: host.hostId,
        hostName: host.name,
        fromVersion: bp.version,
        toVersion: check.targetPluginVersion ?? null,
        uncertainTarget,
      });
    } else {
      manualOnly.push({
        hostId: host.hostId,
        hostName: host.name,
        fromVersion: bp.version,
        reason: bp.selfUpdateReason ?? null,
      });
    }
  }

  return { updatable, manualOnly };
}
