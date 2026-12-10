/**
 * Turns Iris did not start: a session another client, a scheduled job or another agent is
 * working in. The gateway's session list has no "running" flag, so Iris asks the optional
 * gateway bridge which sessions have a turn in progress (`listRunningSessions`) and lays that
 * over the sidebar list. Plain TypeScript; tests in `remoteRunning.test.ts`.
 */
import type { SessionSummary } from './types';

/** Milliseconds between checks while a turn started elsewhere is in progress. */
export const REMOTE_RUNNING_ACTIVE_POLL_MS = 4_000;
/** Milliseconds between checks while nothing is known to be running elsewhere. */
export const REMOTE_RUNNING_IDLE_POLL_MS = 12_000;

export function remoteRunningPollDelay(running: ReadonlySet<string>): number {
  return running.size > 0 ? REMOTE_RUNNING_ACTIVE_POLL_MS : REMOTE_RUNNING_IDLE_POLL_MS;
}

/**
 * Show a session as working when a turn runs in it that Iris is not streaming. Returns the
 * same object when nothing changes, so an unchanged session keeps its identity. A session
 * Iris streams itself is left alone: its own run already decides the status.
 */
export function overlayRemoteRunning(
  session: SessionSummary,
  runningElsewhere: boolean,
  hasLocalRun: boolean,
): SessionSummary {
  if (!runningElsewhere || hasLocalRun) return session;
  if (session.status !== 'idle' && session.status !== 'archived') return session;
  return { ...session, status: 'running' };
}

export interface RemoteRunningChange {
  /** The set to keep: the previous object when its content is unchanged. */
  running: ReadonlySet<string>;
  /**
   * True when the session list should be read again: a turn started elsewhere has ended (new
   * messages to count), or one runs in a session the list does not hold yet.
   */
  refresh: boolean;
}

/** Compare two answers of the bridge and say whether the session list is out of date. */
export function applyRemoteRunning(
  previous: ReadonlySet<string>,
  latest: readonly string[],
  knownKeys: ReadonlySet<string>,
  refreshedFor: ReadonlySet<string>,
): RemoteRunningChange {
  const next = new Set(latest);
  let ended = false;
  for (const key of previous) {
    if (!next.has(key)) ended = true;
  }
  let unknown = false;
  for (const key of next) {
    // One refresh per unknown session: it may belong to a hidden or filtered list.
    if (!knownKeys.has(key) && !refreshedFor.has(key)) unknown = true;
  }
  const same = next.size === previous.size && !ended;
  return { running: same ? previous : next, refresh: ended || unknown };
}
