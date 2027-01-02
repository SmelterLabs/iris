/** Dual-channel Hermes update status (`stable` and `main`) per connected gateway. */
import { invokeCommand } from './transport';
import type { HostHealthStatus } from './types';

export type HermesChannelState = 'current' | 'behind' | 'ahead' | 'unknown';

export interface HermesChannelStatus {
  state: HermesChannelState;
  /** Commits behind (`0` when current or ahead; `null` when unknown or uncountable). */
  behind: number | null;
  /** The release tag on offer, on a channel that follows releases. */
  version: string | null;
}

export interface HermesUpdate {
  /** Status against the `stable` release channel, when reported. */
  stable: HermesChannelStatus | null;
  /** Status against the `main` branch, when reported. */
  main: HermesChannelStatus | null;
  /** Channel the gateway is configured to track (`'stable'`, `'main'`, `'canary'`, etc.). */
  activeChannel: string | null;
  /** How that installation is updated. */
  command: string | null;
  /** Summary commits behind on the primary update channel; null when current or uncountable. */
  behind: number | null;
  /** Summary release on offer on the primary update channel, if any. */
  version: string | null;
}

/** Hermes keeps its own answer for a day, so asking again costs it little. */
export const HERMES_UPDATE_INTERVAL_MS = 60 * 60_000;

type Host = Pick<HostHealthStatus, 'hostId' | 'name' | 'online' | 'version'>;

export class HermesUpdates {
  byHost = $state<Record<string, HermesUpdate | null>>({});
  private asked = new Map<string, { version: string | null; at: number }>();

  /**
   * Ask each gateway that is online, at most once an hour. One that was away, or that now runs
   * another version, is asked at once: it may just have been updated.
   */
  check(hosts: readonly Host[], options?: { force?: boolean }): void {
    const force = options?.force === true;
    for (const { hostId, online, version } of hosts) {
      if (!online) {
        this.asked.delete(hostId);
        continue;
      }
      const last = this.asked.get(hostId);
      if (
        !force &&
        last &&
        last.version === (version ?? null) &&
        Date.now() - last.at < HERMES_UPDATE_INTERVAL_MS
      ) {
        continue;
      }
      const ask = { version: version ?? null, at: Date.now() };
      this.asked.set(hostId, ask);
      void invokeCommand<HermesUpdate | null>('get_hermes_update', { hostId })
        .then((update) => {
          if (this.asked.get(hostId) === ask) this.byHost[hostId] = update;
        })
        // Not known now: what was known stays until the next answer.
        .catch(() => {});
    }
  }

  /** Re-query every online gateway immediately. */
  refresh(hosts: readonly Host[]): void {
    this.check(hosts, { force: true });
  }
}

export const hermesUpdates = new HermesUpdates();

/** Format a raw version string as `v1.2.3`, or null when empty/unknown. */
export function formatHermesVersionTag(version: string | null | undefined): string | null {
  const cleaned = version?.trim();
  if (!cleaned || cleaned.toLowerCase() === 'unknown') return null;
  return cleaned.startsWith('v') || cleaned.startsWith('V') ? cleaned : `v${cleaned}`;
}

/**
 * Concise plain-text suffix for the status bar when a host is behind `stable` and/or `main`:
 * - both behind: `2 stable, 14 main`
 * - stable only: `2 behind stable` (or `v1.2.0 stable` when commit count is unknown)
 * - main only: `14 behind main` (or `update on main` when commit count is unknown)
 * Returns null when current, ahead, or unknown.
 */
export function hermesBehindSummary(update: HermesUpdate | null | undefined): string | null {
  if (!update) return null;
  const stableBehind = update.stable?.state === 'behind' ? update.stable : null;
  const mainBehind = update.main?.state === 'behind' ? update.main : null;

  if (stableBehind && mainBehind) {
    const stableVer = formatHermesVersionTag(stableBehind.version);
    const stablePart = stableBehind.behind
      ? `${stableBehind.behind} stable`
      : stableVer
        ? `${stableVer} stable`
        : 'stable';
    const mainPart = mainBehind.behind ? `${mainBehind.behind} main` : 'main';
    return `${stablePart}, ${mainPart}`;
  }

  if (stableBehind) {
    if (stableBehind.behind) return `${stableBehind.behind} behind stable`;
    const ver = formatHermesVersionTag(stableBehind.version);
    return ver ? `${ver} stable` : 'update on stable';
  }

  if (mainBehind) {
    return mainBehind.behind ? `${mainBehind.behind} behind main` : 'update on main';
  }

  // Fallback when neither `stable` nor `main` channel is present (e.g., custom channel).
  if (!update.stable && !update.main) {
    if (update.behind) return `${update.behind} behind`;
    const ver = formatHermesVersionTag(update.version);
    if (ver) return `${ver} available`;
  }

  return null;
}

export interface FormattedChannelStatus {
  text: string;
  tone: 'ok' | 'normal' | 'dim';
}

/** Human-readable status for one channel row in the multi-gateway popover or Status page. */
export function formatChannelStatus(
  channel: HermesChannelStatus | null | undefined,
  kind: 'stable' | 'main',
): FormattedChannelStatus {
  if (!channel || channel.state === 'unknown') {
    return { text: '—', tone: 'dim' };
  }
  if (channel.state === 'current') {
    return { text: 'Up to date', tone: 'ok' };
  }
  if (channel.state === 'ahead') {
    const ver = formatHermesVersionTag(channel.version);
    return { text: ver ? `Ahead of ${ver}` : 'Ahead', tone: 'dim' };
  }
  const ver = formatHermesVersionTag(channel.version);
  if (channel.behind) {
    return {
      text: kind === 'stable' && ver ? `${channel.behind} behind (${ver})` : `${channel.behind} behind`,
      tone: 'normal',
    };
  }
  return {
    text: ver ? `Update available (${ver})` : 'Update available',
    tone: 'normal',
  };
}

/** True when either `stable` or `main` (or legacy fallback) reports the gateway is behind. */
export function hasHermesUpdate(update: HermesUpdate | null | undefined): boolean {
  return hermesBehindSummary(update) !== null;
}

/**
 * Readable detail for **Settings → Gateways** when a host is behind `stable` and/or `main`.
 * Returns `''` when up to date or unknown.
 */
export function hermesUpdateDetail(update: HermesUpdate): string {
  const parts: string[] = [];
  if (update.stable?.state === 'behind') {
    const ver = formatHermesVersionTag(update.stable.version);
    if (update.stable.behind) {
      parts.push(ver ? `${update.stable.behind} behind stable (${ver})` : `${update.stable.behind} behind stable`);
    } else {
      parts.push(ver ? `stable ${ver}` : 'behind stable');
    }
  }
  if (update.main?.state === 'behind') {
    parts.push(update.main.behind ? `${update.main.behind} behind main` : 'behind main');
  }
  if (parts.length > 0) return parts.join(', ');

  if (!update.stable && !update.main) {
    if (update.version) return `Hermes ${update.version}`;
    if (update.behind) return `${update.behind} commit${update.behind === 1 ? '' : 's'} behind`;
  }
  return '';
}

function isLoopbackUrl(baseUrl: string | null | undefined): boolean {
  if (!baseUrl) return false;
  return /\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/i.test(`${baseUrl}/`);
}

/** Put the primary (or local loopback) gateway first, keeping every other gateway in order. */
export function orderHermesHosts(
  hostStates: readonly HostHealthStatus[],
  primaryHostId?: string | null,
): HostHealthStatus[] {
  if (hostStates.length <= 1) return [...hostStates];
  const primaryIndex = primaryHostId
    ? hostStates.findIndex((h) => h.hostId === primaryHostId)
    : hostStates.findIndex((h) => isLoopbackUrl(h.baseUrl));
  if (primaryIndex <= 0) return [...hostStates];
  return [
    hostStates[primaryIndex],
    ...hostStates.slice(0, primaryIndex),
    ...hostStates.slice(primaryIndex + 1),
  ];
}
