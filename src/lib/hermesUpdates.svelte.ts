/** Which connected gateways have a Hermes update, as each Hermes itself reports it. */
import type { StatusSegment } from './statusBar';
import { invokeCommand } from './transport';
import type { HostHealthStatus } from './types';

export interface HermesUpdate {
  /** Commits behind; null when Hermes could not count them. */
  behind: number | null;
  /** The release on offer, on a channel that follows releases. */
  version: string | null;
  /** How that installation is updated. */
  command: string | null;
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

/** `Hermes 2.4.0`, `12 commits behind`, or '' when Hermes only knows that there is one. */
export function hermesUpdateDetail(update: HermesUpdate): string {
  if (update.version) return `Hermes ${update.version}`;
  return update.behind ? `${update.behind} commit${update.behind === 1 ? '' : 's'} behind` : '';
}

/** The quiet note in the status bar; null when no connected Hermes has an update. */
export function describeHermesUpdates(
  hosts: readonly Host[],
  updates: Readonly<Record<string, HermesUpdate | null>>,
): StatusSegment | null {
  const due = hosts.flatMap((host) => {
    const update = host.online ? updates[host.hostId] : null;
    return update ? [{ name: host.name, update }] : [];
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
