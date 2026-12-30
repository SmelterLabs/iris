/**
 * Context compactions under way, for the meter over the message box.
 *
 * Hermes says when a compaction starts and when it succeeded, not how far it is. The percentage
 * is therefore an estimate from the time passed and how long this agent's compactions took
 * before. It approaches 100 and never reaches it; only the gateway's report completes the meter.
 */

/** One step, as the backend announces it on `iris://session-compaction`. */
export interface SessionCompactionEvent {
  agentId: string;
  sessionId: string;
  /** `ended`: over without a report of success. */
  state: 'running' | 'completed' | 'ended';
  elapsedMs: number;
}

export interface Compaction {
  done: boolean;
  startedAtMs: number;
  /** How long it is expected to take. */
  expectedMs: number;
}

/** How long the finished meter stays; the fade in app.css (`iris-compaction-out`) ends with it. */
export const COMPACTION_DONE_MS = 2200;

const DEFAULT_MS = 75_000;
/** A summary Hermes had already prepared is put in place within seconds and predicts nothing. */
const PREPARED_BELOW_MS = 10_000;
const KEPT_DURATIONS = 5;
const STORAGE_PREFIX = 'iris.compactionTimes:';

/** The estimate shown: even steps to 90% at the expected time, then ever slower towards 99%. */
export function compactionPercent(elapsedMs: number, expectedMs: number): number {
  const share = Math.max(0, elapsedMs) / expectedMs;
  return Math.floor(share <= 1 ? share * 90 : 99 - 9 * Math.exp(1 - share));
}

function pastDurations(agentId: string): number[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORAGE_PREFIX + agentId) ?? '[]');
    return Array.isArray(value) ? value.filter((ms) => typeof ms === 'number' && ms >= PREPARED_BELOW_MS) : [];
  } catch {
    return [];
  }
}

function rememberDuration(agentId: string, ms: number): void {
  if (ms < PREPARED_BELOW_MS) return;
  try {
    const kept = [...pastDurations(agentId), ms].slice(-KEPT_DURATIONS);
    localStorage.setItem(STORAGE_PREFIX + agentId, JSON.stringify(kept));
  } catch {
    // Without storage the default estimate is used.
  }
}

/** The middle one of the agent's latest durations, so one odd compaction does not set the pace. */
function expectedDuration(agentId: string): number {
  const sorted = pastDurations(agentId).sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? DEFAULT_MS;
}

export class Compactions {
  #bySession = $state<Record<string, Compaction>>({});

  /** The compaction to show in a session. */
  of(key: string): Compaction | null {
    return this.#bySession[key] ?? null;
  }

  apply(key: string, event: SessionCompactionEvent): void {
    const current = this.#bySession[key];
    const running = current && !current.done;
    if (event.state === 'running') {
      // The gateway repeats the start while it works.
      if (running) return;
      this.#bySession[key] = {
        done: false,
        startedAtMs: Date.now() - event.elapsedMs,
        expectedMs: expectedDuration(event.agentId),
      };
    } else if (event.state === 'ended') {
      this.end(key);
    } else if (running) {
      rememberDuration(event.agentId, event.elapsedMs);
      const done = (this.#bySession[key] = { ...current, done: true });
      setTimeout(() => {
        if (this.#bySession[key]?.startedAtMs === done.startedAtMs) delete this.#bySession[key];
      }, COMPACTION_DONE_MS);
    }
  }

  /** Take down a running meter without calling it a success. */
  end(key: string): void {
    if (this.#bySession[key]?.done === false) delete this.#bySession[key];
  }

  /** Events were lost, so an end may have been. A compaction still running is announced again. */
  endAll(): void {
    for (const key of Object.keys(this.#bySession)) this.end(key);
  }
}
