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

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!sameValue(a[i], b[i])) return false;
    }
    return true;
  }
  const protoA = Object.getPrototypeOf(a);
  if (protoA !== Object.getPrototypeOf(b)) return false;
  if (a instanceof Date) return Object.is(a.getTime(), (b as Date).getTime());
  if (a instanceof RegExp) return a.source === (b as RegExp).source && a.flags === (b as RegExp).flags;
  if (protoA !== Object.prototype && protoA !== null) return false;
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  let countA = 0;
  for (const key in recA) {
    if (!Object.hasOwn(recA, key)) continue;
    countA += 1;
    if (!Object.hasOwn(recB, key) || !sameValue(recA[key], recB[key])) return false;
  }
  let countB = 0;
  for (const key in recB) {
    if (Object.hasOwn(recB, key)) countB += 1;
  }
  return countA === countB;
}

/**
 * Deep structural equality across every own field of two session summaries (including nested
 * objects/arrays and any future fields added to `SessionSummary`).
 */
export function sameSessionSummary(a: SessionSummary, b: SessionSummary): boolean {
  return sameValue(a, b);
}

/**
 * Reconcile an incoming session list against `previous` with structural sharing.
 *
 * - Unchanged sessions (same session key and deep-equal fields) reuse the exact previous
 *   `SessionSummary` object reference so keyed row components skip unnecessary updates.
 * - When every session matches `previous` in the same order, returns the exact `previous`
 *   array reference so reactive subscribers skip filtering, grouping, sorting and DOM work.
 */
export function reconcileSessions(
  previous: readonly SessionSummary[],
  incoming: readonly SessionSummary[],
): SessionSummary[] {
  if (previous === incoming) return previous as SessionSummary[];
  let prevByKey: Map<string, SessionSummary> | null = null;
  const findPrevious = (item: SessionSummary, index: number): SessionSummary | undefined => {
    const sameSlot = index < previous.length ? previous[index] : undefined;
    if (sameSlot && sameSlot.id === item.id && sameSlot.agentId === item.agentId) {
      return sameSlot;
    }
    if (!prevByKey) {
      prevByKey = new Map();
      for (let j = 0; j < previous.length; j += 1) {
        prevByKey.set(sessionKeyOf(previous[j]), previous[j]);
      }
    }
    return prevByKey.get(sessionKeyOf(item));
  };

  let out: SessionSummary[] | null = null;
  for (let i = 0; i < incoming.length; i += 1) {
    const item = incoming[i];
    const prior = findPrevious(item, i);
    const chosen = prior && sameSessionSummary(prior, item) ? prior : item;
    if (out) {
      out[i] = chosen;
    } else if (i >= previous.length || chosen !== previous[i]) {
      out = new Array<SessionSummary>(incoming.length);
      for (let j = 0; j < i; j += 1) out[j] = previous[j];
      out[i] = chosen;
    }
  }

  if (!out) {
    return incoming.length === previous.length
      ? (previous as SessionSummary[])
      : previous.slice(0, incoming.length);
  }
  return out;
}

/**
 * The sessions to show after a session list arrived.
 *
 * - A session Iris created after the list was requested is not in it yet and is kept.
 * - An open session that is older than the list reaches is kept, so it does not close itself.
 * - A session with a running turn keeps the message Iris already counted.
 * - A session renamed after the list was requested keeps its new name.
 * - Unchanged sessions keep their prior object references, and an unchanged list keeps its
 *   prior array reference (see `reconcileSessions`).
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
  return reconcileSessions(previous, kept.length > 0 ? [...kept, ...listed] : listed);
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
