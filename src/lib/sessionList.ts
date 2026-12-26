// Keeping what Iris already knows about a session when an answer from the gateway is older
// than what happened on screen: a session list requested before a session was created, a
// list that arrives while a turn runs, and the answer to a pin, archive or rename.
import { sessionKeyOf } from './pendingSessions';
import { mergeLiveSummary } from './sessionTitles';
import type { SessionSummary } from './types';

export interface SessionListContext {
  /** When the list was requested (Unix milliseconds). */
  requestedAtMs: number;
  /** Whether a turn is running in the session right now. */
  isLive: (key: string) => boolean;
  /** When Iris created a session, by session key. */
  createdAtMs: ReadonlyMap<string, number>;
  /** An open session that was read on its own because no list reaches that far back. */
  openedKey?: string | null;
  /** Reconcile the title with the row on screen, just as for a single-session read. */
  reviewTitle: (previous: SessionSummary | undefined, fresh: SessionSummary) => SessionSummary;
}

/**
 * The sessions to show after a session list arrived.
 *
 * - A session Iris created after the list was requested is not in it yet and is kept.
 * - An open session that is older than the list reaches is kept, so it does not close itself.
 * - A session with a running turn keeps the message Iris already counted.
 * - A session renamed after the list was requested keeps its new name.
 */
export function mergeSessionList(
  previous: readonly SessionSummary[],
  fresh: readonly SessionSummary[],
  ctx: SessionListContext,
): SessionSummary[] {
  const known = new Map(previous.map((s) => [sessionKeyOf(s), s]));
  const listed = fresh.map((item) => {
    const key = sessionKeyOf(item);
    const existing = known.get(key);
    const merged = existing && ctx.isLive(key) ? mergeLiveSummary(existing, item) : item;
    return ctx.reviewTitle(existing, merged);
  });
  const listedKeys = new Set(listed.map(sessionKeyOf));
  const kept = previous.filter((s) => {
    const key = sessionKeyOf(s);
    if (listedKeys.has(key)) return false;
    return key === ctx.openedKey || (ctx.createdAtMs.get(key) ?? -Infinity) >= ctx.requestedAtMs;
  });
  return [...kept, ...listed];
}

/**
 * Whether two lists hold the same sessions with the same values. Most answers of a host bring
 * nothing new, and drawing thousands of rows again for them takes longer than this.
 */
export function sameSessions(a: readonly SessionSummary[], b: readonly SessionSummary[]): boolean {
  return a.length === b.length && a.every((session, i) => {
    const other = b[i];
    const fields = Object.keys(session) as (keyof SessionSummary)[];
    return (
      fields.length === Object.keys(other).length &&
      fields.every((field) => Object.hasOwn(other, field) && Object.is(session[field], other[field]))
    );
  });
}

/** The fields a rename changes. */
export const TITLE_FIELDS = ['title', 'titleOrigin', 'titleSource'] as const;

/**
 * Apply the answer to a change of one session. The answer is a whole summary read a moment
 * ago, so only the fields that were asked to change are taken from it: it can never take
 * back a message counted or a name given since.
 */
export function withFields(
  current: SessionSummary,
  answer: SessionSummary,
  fields: readonly (keyof SessionSummary)[],
): SessionSummary {
  const next: Record<string, unknown> = { ...current };
  for (const field of fields) next[field] = answer[field];
  return next as unknown as SessionSummary;
}
