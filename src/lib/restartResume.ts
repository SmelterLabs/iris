import type {
  ActiveSessionHint,
  RestartResumeCounts,
  RestartResumeState,
  RestartResumeUpdatedEvent,
  RestartSessionEntry,
  SessionSummary,
} from './types';

export const DEFAULT_AUTO_RESUME_AFTER_RESTART = true;

/**
 * Lenient parser for `ui.autoResumeAfterRestart` matching the Rust config default (`true`).
 */
export function parseAutoResumeAfterRestart(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off') {
      return false;
    }
    if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on') {
      return true;
    }
  }
  if (typeof raw === 'number') {
    return raw !== 0;
  }
  return DEFAULT_AUTO_RESUME_AFTER_RESTART;
}

export interface ResolveRestartReopenOptions {
  /** True when the app is opening an explicit `iris://` deep link. */
  hasDeepLink: boolean;
  /** Currently selected session key (`${agentId}:${sessionId}`), if any. */
  currentSelectedKey: string | null;
  /** `restartId` that was already applied once during this app lifecycle. */
  appliedRestartId?: string | null;
}

/**
 * Decide whether startup should automatically reopen the chat that was open before a recent
 * Iris restart. Never overrides an explicit `iris://` deep link or a session the user already
 * selected, and applies at most once per `restartId`.
 */
export function resolveRestartReopenSession(
  state: RestartResumeState | null,
  sessions: readonly SessionSummary[],
  options: ResolveRestartReopenOptions,
): SessionSummary | null {
  if (!state?.activeSession) return null;
  if (options.hasDeepLink) return null;
  if (options.currentSelectedKey) return null;
  if (options.appliedRestartId && options.appliedRestartId === state.restartId) return null;

  const target = state.activeSession;
  return (
    sessions.find((s) => s.agentId === target.agentId && s.id === target.sessionId) ?? null
  );
}

/**
 * Return unique `{ agentId, sessionId }` targets that should immediately be watched / re-attached
 * so live streaming, status pills, and pending approval or clarify prompts appear without user
 * interaction.
 */
export function sessionsToReattachFromResume(
  source: RestartResumeState | RestartResumeUpdatedEvent | null,
): ActiveSessionHint[] {
  if (!source) return [];
  const seen = new Set<string>();
  const targets: ActiveSessionHint[] = [];

  const push = (agentId: string | undefined | null, sessionId: string | undefined | null) => {
    const a = agentId?.trim() ?? '';
    const s = sessionId?.trim() ?? '';
    if (!a || !s) return;
    const key = `${a}:${s}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({ agentId: a, sessionId: s });
  };

  for (const entry of source.sessions) {
    const isWaitingForUser =
      entry.status === 'needs_approval' || entry.status === 'needs_input';
    const isActiveOrRecovered =
      entry.state === 'reattached' ||
      entry.state === 'resumed' ||
      entry.state === 'resuming' ||
      entry.state === 'pending';
    if (isActiveOrRecovered || isWaitingForUser) {
      push(entry.agentId, entry.sessionId);
    }
  }

  return targets;
}

export interface RestartResumeNotice {
  restartId: string;
  tone: 'info' | 'warn';
  headline: string;
  detail: string | null;
  waitingSessions: ActiveSessionHint[];
}

function isWaitingForUserEntry(entry: RestartSessionEntry): boolean {
  return (
    entry.status === 'needs_approval' ||
    entry.status === 'needs_input' ||
    (entry.state === 'skipped' &&
      typeof entry.skipReason === 'string' &&
      entry.skipReason.toLowerCase().includes('waiting for user'))
  );
}

function readCounts(source: RestartResumeState | RestartResumeUpdatedEvent): RestartResumeCounts {
  if ('counts' in source) {
    return source.counts;
  }
  return {
    pending: source.pending,
    resuming: source.resuming,
    resumed: source.resumed,
    reattached: source.reattached,
    skipped: source.skipped,
    failed: source.failed,
  };
}

function plural(count: number, singular: string, pluralWord = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralWord}`;
}

/**
 * Build concise, user-facing banner/toast copy from a `RestartResumeState` or
 * `iris://restart-resume-updated` event. Returns `null` when nothing was resumed, re-attached,
 * paused for user input/approval, or failed.
 */
export function describeRestartResumeNotice(
  source: RestartResumeState | RestartResumeUpdatedEvent | null,
): RestartResumeNotice | null {
  if (!source) return null;

  const counts = readCounts(source);
  const waitingEntries = source.sessions.filter(isWaitingForUserEntry);
  const waitingSessions: ActiveSessionHint[] = waitingEntries.map((entry) => ({
    agentId: entry.agentId,
    sessionId: entry.sessionId,
  }));

  const resumed = counts.resumed;
  const reattached = counts.reattached;
  const waiting = waitingEntries.length;
  const failed = counts.failed;

  if (resumed === 0 && reattached === 0 && waiting === 0 && failed === 0) {
    return null;
  }

  let headline: string;
  const detailParts: string[] = [];

  if (resumed > 0 && reattached > 0) {
    headline = `Resumed ${plural(resumed, 'session')} and re-attached ${plural(reattached, 'session')} after restart`;
  } else if (resumed > 0) {
    headline = `Resumed ${plural(resumed, 'session')} after restart`;
  } else if (reattached > 0) {
    headline = `Re-attached ${plural(reattached, 'active session')} after restart`;
  } else if (waiting > 0) {
    headline = `${plural(waiting, 'session')} paused after restart — waiting for approval or your answer`;
  } else {
    headline = `Could not resume ${plural(failed, 'session')} after restart`;
  }

  if ((resumed > 0 || reattached > 0) && waiting > 0) {
    detailParts.push(
      `${plural(waiting, 'session')} ${waiting === 1 ? 'was' : 'were'} paused because ${waiting === 1 ? 'it is' : 'they are'} waiting for approval or your answer.`,
    );
  }

  if ((resumed > 0 || reattached > 0 || waiting > 0) && failed > 0) {
    detailParts.push(`${plural(failed, 'session')} could not be resumed.`);
  }

  return {
    restartId: source.restartId,
    tone: waiting > 0 || failed > 0 ? 'warn' : 'info',
    headline,
    detail: detailParts.length > 0 ? detailParts.join(' ') : null,
    waitingSessions,
  };
}
