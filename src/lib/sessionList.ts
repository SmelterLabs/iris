// Keeping what Iris already knows about a session when an answer from the gateway is older
// than what happened on screen: a session list requested before a session was created, a
// list that arrives while a turn runs, and the answer to a pin, archive or rename.
import type { GatewayPushEvent } from './ipc';
import { UNTITLED_SESSION_TITLE, sessionKeyOf } from './pendingSessions';
import { mergeLiveSummary } from './sessionTitles';
import type { AgentConfig, SessionSummary } from './types';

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
  const listed: SessionSummary[] = [];
  const listedKeys = new Set<string>();
  for (const item of fresh) {
    const key = sessionKeyOf(item);
    if (listedKeys.has(key)) continue;
    listedKeys.add(key);
    const existing = known.get(key);
    const merged = existing && ctx.isLive(key) ? mergeLiveSummary(existing, item) : item;
    listed.push(ctx.reviewTitle(existing, merged));
  }
  const kept: SessionSummary[] = [];
  for (const s of previous) {
    const key = sessionKeyOf(s);
    if (listedKeys.has(key)) continue;
    if (key === ctx.openedKey || (ctx.createdAtMs.get(key) ?? -Infinity) >= ctx.requestedAtMs) {
      listedKeys.add(key);
      kept.push(s);
    }
  }
  return reconcileSessions(previous, kept.length > 0 ? [...kept, ...listed] : listed);
}

/**
 * Place `session` at the front of `sessions` while removing any existing entry with the same
 * session key (plus any keys listed in `removeKeys`, such as a parent row replaced by a fork).
 * Guarantees no duplicate session keys are left in the list.
 */
export function upsertSessionFront(
  sessions: readonly SessionSummary[],
  session: SessionSummary,
  removeKeys?: readonly string[],
): SessionSummary[] {
  const key = sessionKeyOf(session);
  const drop = removeKeys && removeKeys.length > 0 ? new Set([key, ...removeKeys]) : null;
  return [
    session,
    ...sessions.filter((item) => {
      const itemKey = sessionKeyOf(item);
      return drop ? !drop.has(itemKey) : itemKey !== key;
    }),
  ];
}

export interface InFlightCreateSpec {
  agentId: string;
  requestedTitle?: string | null;
}

/**
 * Whether a previously unknown gateway session row looks like the empty session currently being
 * created by an in-flight `createSession` call for the same agent, and should be held back from
 * the sidebar until `createSession` settles so no duplicate row appears.
 */
export function matchesInFlightCreate(
  session: Pick<
    SessionSummary,
    'agentId' | 'archived' | 'messageCount' | 'preview' | 'title' | 'titleOrigin'
  >,
  inFlight: readonly InFlightCreateSpec[],
  options: { known: boolean; hasLiveRun: boolean },
): boolean {
  if (inFlight.length === 0 || options.known || options.hasLiveRun) return false;
  if (session.archived || session.messageCount > 0) return false;
  if (session.preview.trim() !== '') return false;
  const title = session.title.trim();
  const isUntitled = (session.titleOrigin ?? 'none') === 'none' || title === UNTITLED_SESSION_TITLE;
  for (const create of inFlight) {
    if (create.agentId !== session.agentId) continue;
    if (isUntitled) return true;
    const requested = create.requestedTitle?.trim();
    if (requested && title === requested) return true;
  }
  return false;
}

/**
 * Whether an orphaned session (one Iris created for a failed first turn and could not delete yet)
 * still looks empty on the gateway and should remain hidden. Once the gateway reports messages,
 * a preview, or a live run on it, it holds a real conversation and must be shown.
 */
export function isEmptyOrphanedSession(
  session: Pick<SessionSummary, 'messageCount' | 'preview'>,
  hasLiveRun: boolean,
): boolean {
  return !hasLiveRun && session.messageCount === 0 && session.preview.trim() === '';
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

/** Maximum distinct changed sessions fetched individually before falling back to a full list read. */
export const MAX_TARGETED_SESSION_UPDATES = 8;

function normalizePathKey(path: string | null | undefined): string {
  return (path ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function normalizeProfile(profile: string | null | undefined): string {
  const trimmed = (profile ?? '').trim();
  return !trimmed || trimmed.toLowerCase() === 'default' ? 'default' : trimmed;
}

/**
 * Keep an existing session's project placement when a single-session read reports the same `cwd`
 * with a different `gitRepoRoot`. Hermes's `GET /api/sessions/{id}` probes git on `cwd` and fills
 * `git_repo_root` even when the stored list row has `NULL`, which would move chats between projects
 * on refresh.
 */
export function preserveSessionPlacement(
  previous: SessionSummary | undefined,
  fresh: SessionSummary,
): SessionSummary {
  if (!previous) return fresh;
  const prevCwd = normalizePathKey(previous.cwd);
  const freshCwd = normalizePathKey(fresh.cwd);
  if (!prevCwd || prevCwd !== freshCwd) return fresh;
  if (normalizePathKey(previous.gitRepoRoot) === normalizePathKey(fresh.gitRepoRoot)) {
    return fresh;
  }
  return {
    ...fresh,
    gitRepoRoot: previous.gitRepoRoot ?? null,
    projectName: previous.projectName,
    projectInferred: previous.projectInferred ? fresh.projectInferred : false,
  };
}

export interface TargetedSessionRef {
  agentId: string;
  sessionId: string;
}

export type SessionPushPlan =
  | { kind: 'full' }
  | { kind: 'targeted'; updated: TargetedSessionRef[]; deletedKeys: string[] };

/**
 * Decide whether a gateway push event can be answered by reading only the named sessions and
 * dropping deleted keys, or must fall back to a full session list reload.
 */
export function planSessionPush(
  event: GatewayPushEvent | null | undefined,
  ctx: {
    agents: readonly Pick<AgentConfig, 'id' | 'hostId' | 'profile'>[];
    sessions: readonly Pick<SessionSummary, 'agentId' | 'hostId' | 'id'>[];
    lastSeqByScope: Map<string, number>;
    maxUpdates?: number;
  },
): SessionPushPlan {
  const maxUpdates = ctx.maxUpdates ?? MAX_TARGETED_SESSION_UPDATES;
  if (!event || !event.hostId) {
    return { kind: 'full' };
  }

  const hostAgents = ctx.agents.filter((a) => a.hostId === event.hostId);
  if (hostAgents.length === 0) {
    return { kind: 'targeted', updated: [], deletedKeys: [] };
  }

  if (event.type === 'host.reconnected' || event.fullRefresh) {
    return { kind: 'full' };
  }

  if (event.type === 'session.title') {
    const sid = event.sessionId?.trim();
    if (!sid) return { kind: 'full' };
    const matched = ctx.sessions.filter((s) => s.hostId === event.hostId && s.id === sid);
    if (matched.length === 0 || matched.length > maxUpdates) return { kind: 'full' };
    return {
      kind: 'targeted',
      updated: matched.map((s) => ({ agentId: s.agentId, sessionId: s.id })),
      deletedKeys: [],
    };
  }

  const changes = event.changes;
  if (!Array.isArray(changes) || changes.length === 0) {
    return { kind: 'full' };
  }

  const updated = new Map<string, TargetedSessionRef>();
  const deletedKeys = new Set<string>();
  const nextSeqByScope = new Map<string, number>();

  for (const delta of changes) {
    if (!delta) return { kind: 'full' };
    const rawProfile = typeof delta.profile === 'string' ? delta.profile.trim() : '';
    if (!rawProfile) return { kind: 'full' };
    const profile = normalizeProfile(rawProfile);

    const matchedAgents = hostAgents.filter((a) => normalizeProfile(a.profile) === profile);
    if (matchedAgents.length === 0) continue;

    if (delta.full_refresh) return { kind: 'full' };
    const scopeKey = `${event.hostId}:${profile}`;

    if (typeof delta.seq === 'number' && Number.isFinite(delta.seq)) {
      const prev = nextSeqByScope.has(scopeKey)
        ? nextSeqByScope.get(scopeKey)
        : ctx.lastSeqByScope.get(scopeKey);
      if (prev !== undefined) {
        if (delta.seq === prev) continue;
        if (delta.seq < prev || delta.seq > prev + 1) return { kind: 'full' };
      }
      nextSeqByScope.set(scopeKey, delta.seq);
    }

    for (const agent of matchedAgents) {
      for (const rawId of delta.session_ids ?? []) {
        const sid = typeof rawId === 'string' ? rawId.trim() : '';
        if (!sid) continue;
        const key = `${agent.id}:${sid}`;
        deletedKeys.delete(key);
        updated.set(key, { agentId: agent.id, sessionId: sid });
        if (updated.size > maxUpdates) return { kind: 'full' };
      }
      for (const rawId of delta.deleted_ids ?? []) {
        const sid = typeof rawId === 'string' ? rawId.trim() : '';
        if (!sid) continue;
        const key = `${agent.id}:${sid}`;
        updated.delete(key);
        deletedKeys.add(key);
      }
    }
  }

  for (const [scopeKey, seq] of nextSeqByScope) {
    ctx.lastSeqByScope.set(scopeKey, seq);
  }

  return {
    kind: 'targeted',
    updated: [...updated.values()],
    deletedKeys: [...deletedKeys],
  };
}

/** True when `get_session` failed because the session was deleted on the gateway. */
export function isSessionNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /\b404\b|session not found|no longer exists/i.test(msg);
}

/**
 * Determine which answering agents returned their complete session list and can safely have
 * stale local metadata (seen markers, title records, existing-session drafts) pruned.
 *
 * Uses the backend's per-agent `hasMoreByAgent` flag when present (`false` => complete even
 * when a native host paginated `>= pageLimit` rows; `true` => incomplete even when fewer rows
 * were returned, such as from a startup cache). Falls back to `count < pageLimit` only when
 * `hasMoreByAgent` has no boolean entry for the agent.
 */
export function completeAgentsForPruning(
  list: readonly Pick<SessionSummary, 'agentId'>[],
  answered: ReadonlySet<string>,
  hasMoreByAgent: Readonly<Record<string, boolean>> | undefined,
  pageLimit: number,
): Set<string> {
  const counts = new Map<string, number>();
  for (const s of list) counts.set(s.agentId, (counts.get(s.agentId) ?? 0) + 1);
  const complete = new Set<string>();
  for (const id of answered) {
    const hasMore = hasMoreByAgent?.[id];
    if (typeof hasMore === 'boolean') {
      if (!hasMore) complete.add(id);
    } else if ((counts.get(id) ?? 0) < pageLimit) {
      complete.add(id);
    }
  }
  return complete;
}
