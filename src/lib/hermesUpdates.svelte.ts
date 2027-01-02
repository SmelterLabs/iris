/** Which connected gateways have a Hermes update on `stable` and `main`, as each Hermes reports it. */
import type { StatusSegment } from './statusBar';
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
  check(hosts: readonly Host[]): void {
    for (const { hostId, online, version } of hosts) {
      if (!online) {
        this.asked.delete(hostId);
        continue;
      }
      const last = this.asked.get(hostId);
      if (last && last.version === (version ?? null) && Date.now() - last.at < HERMES_UPDATE_INTERVAL_MS) continue;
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
}

export const hermesUpdates = new HermesUpdates();

function primaryBehindChannel(update: HermesUpdate): HermesChannelStatus | null {
  if (update.activeChannel === 'stable' && update.stable) {
    return update.stable.state === 'behind' ? update.stable : null;
  }
  if (update.activeChannel === 'main' && update.main) {
    return update.main.state === 'behind' ? update.main : null;
  }
  if (update.stable?.state === 'behind') return update.stable;
  if (update.main?.state === 'behind') return update.main;
  return null;
}

/** Whether the reported status means an update is due on this gateway's tracked channel. */
export function hasHermesUpdate(update: HermesUpdate | null | undefined): boolean {
  if (!update) return false;
  if (update.stable || update.main) return primaryBehindChannel(update) !== null;
  return Boolean(update.behind || update.version);
}

/** `Hermes 2.4.0`, `12 commits behind`, or '' when Hermes only knows that there is one. */
export function hermesUpdateDetail(update: HermesUpdate): string {
  const primary = primaryBehindChannel(update);
  const version = primary?.version ?? update.version;
  const behind = primary?.behind ?? update.behind;
  if (version) return `Hermes ${version}`;
  return behind ? `${behind} commit${behind === 1 ? '' : 's'} behind` : '';
}

/** The quiet note in the status bar; null when no connected Hermes has an update. */
export function describeHermesUpdates(
  hosts: readonly Host[],
  updates: Readonly<Record<string, HermesUpdate | null>>,
): StatusSegment | null {
  const due = hosts.flatMap((host) => {
    const update = host.online ? updates[host.hostId] : null;
    return update && hasHermesUpdate(update) ? [{ name: host.name, update }] : [];
  });
  if (due.length === 0) return null;
  const where = hosts.length === 1 ? '' : ` · ${due[0].name}${due.length > 1 ? ` +${due.length - 1}` : ''}`;
  return {
    id: 'hermes-update',
    side: 'right',
    icon: 'update',
    text: `Hermes update available${where}`,
    compactText: 'Hermes',
    tone: 'dim',
    action: 'open-hosts',
    label: 'Hermes update available',
    tooltip: [
      'A newer Hermes is available.',
      ...due.map(({ name, update }) => [name, hermesUpdateDetail(update)].filter(Boolean).join(': ')),
      'Click to open Settings → Gateways.',
    ].join('\n'),
  };
}
