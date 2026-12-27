// Keeping what Iris already knows about a session when an answer from the gateway is older
// than what happened on screen: a session list requested before a session was created, a
// list that arrives while a turn runs, and the answer to a pin, archive or rename.
import type { GatewayPushEvent } from './ipc';
import { sessionKeyOf } from './pendingSessions';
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
