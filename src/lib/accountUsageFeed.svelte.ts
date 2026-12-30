/** Reads account usage for the agent in view; the strip and Settings → Status show `items`. */
import {
  awaitsReading,
  readAccountUsage,
  summarizeAccountUsage,
  type AccountReading,
  type ProviderReading,
  type ProviderUsageSummary,
} from './accountUsage';
import { getAccountUsage } from './ipc';

/** Limits move slowly, and a turn asks after each tool call: at most one read a minute. */
export const USAGE_READ_INTERVAL_MS = 60_000;
/** Hermes answers from its cache and fetches meanwhile: look again when it had nothing yet. */
export const USAGE_SECOND_LOOK_MS = 8_000;

/** Earlier figures outlast a restart: some providers say nothing until their next reply. */
export const USAGE_STORAGE_KEY = 'iris.accountUsage';

function loadReadings(): Map<string, ProviderReading[]> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(USAGE_STORAGE_KEY) ?? '[]');
    if (!Array.isArray(saved)) return new Map();
    return new Map(
      saved.filter(
        (entry): entry is [string, ProviderReading[]] =>
          Array.isArray(entry) &&
          typeof entry[0] === 'string' &&
          Array.isArray(entry[1]) &&
          entry[1].every(
            (p) => Array.isArray(p?.accounts) && p.accounts.every((a: AccountReading) => Array.isArray(a?.windows)),
          ),
      ),
    );
  } catch {
    return new Map();
  }
}

function saveReadings(readings: Map<string, ProviderReading[]>): void {
  // Account names stay out: every answer brings them again.
  const plain = [...readings].map(([agentId, providers]) => [
    agentId,
    providers.map((p) => ({ ...p, accounts: p.accounts.map((a) => ({ ...a, label: '' })) })),
  ]);
  try {
    localStorage.setItem(USAGE_STORAGE_KEY, JSON.stringify(plain));
  } catch {
    // Without storage the figures last until Iris is closed.
  }
}

export class AccountUsageFeed {
  items = $state<ProviderUsageSummary[]>([]);
  refreshing = $state(false);

  private agentId: string | null = null;
  private readings = loadReadings();
  private readAt = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private request = 0;

  /** Show an agent's usage, and read it again when the last reading is old enough. */
  show(agentId: string): void {
    if (agentId !== this.agentId) {
      this.stop();
      this.agentId = agentId;
      // What an earlier run saved has no names yet: it waits for the first answer.
      this.items = this.readAt.has(agentId) ? summarizeAccountUsage(this.readings.get(agentId) ?? []) : [];
    }
    if (this.refreshing || this.timer) return;
    const wait = (this.readAt.get(agentId) ?? -Infinity) + USAGE_READ_INTERVAL_MS - Date.now();
    if (wait > 0) this.readIn(wait, true);
    else void this.read(true);
  }

  /** Read now, whatever the age of the last reading. */
  refresh(agentId: string): void {
    this.stop();
    if (agentId !== this.agentId) this.items = [];
    this.agentId = agentId;
    void this.read(true);
  }

  /** Drop the read under way and the one planned. */
  private stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.request += 1;
    this.refreshing = false;
  }

  private readIn(ms: number, secondLook: boolean): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.read(secondLook);
    }, ms);
  }

  private async read(secondLook: boolean): Promise<void> {
    const agentId = this.agentId;
    if (!agentId) return;
    const request = ++this.request;
    this.refreshing = true;
    this.readAt.set(agentId, Date.now());
    const before = this.readings.get(agentId) ?? [];
    let readings = before;
    try {
      readings = readAccountUsage(await getAccountUsage(agentId), before, Date.now());
    } catch {
      // The gateway may be restarting: what was read before stays, with its time.
      readings = readAccountUsage(
        before.map((p) => ({ ...p, accounts: p.accounts.map((a) => ({ ...a, windows: [], asOf: null })) })),
        before,
        Date.now(),
      );
    }
    if (request !== this.request) return;
    this.readings.set(agentId, readings);
    saveReadings(this.readings);
    this.items = summarizeAccountUsage(readings);
    this.refreshing = false;
    if (secondLook && awaitsReading(readings)) this.readIn(USAGE_SECOND_LOOK_MS, false);
  }
}
