/**
 * When Iris re-reads a session's summary from the gateway, and what it does with the answer.
 *
 * A gateway names a session as its first turn starts and may replace that name with a
 * generated one a moment later, but its event stream announces neither, and it reports the
 * message count only when asked. So the summary is re-read at a few moments of a turn: its
 * first sign of life and once shortly after, a finished tool (rate-limited), its end and
 * once shortly after. There is no polling: a session without a running turn is never read.
 *
 * The state (summaries, local titles, runs) stays with the caller and is reached through
 * `TitleSyncDeps`, so this module is plain TypeScript and runs under fake timers in tests.
 */
import {
  isUntitledOnGateway,
  mergeSessionSummary,
  reconcileLocalTitle,
  shouldPersistProvisionalTitle,
  type LocalTitle,
} from './sessionTitle';
import type { SessionSummary } from './types';

/** A gateway writes the generated title a second or two after the turn's first output. */
export const TITLE_EARLY_CHECK_MS = 3000;
/** How long after a turn ended the gateway gets to name the session before Iris does. */
export const TITLE_FOLLOW_UP_MS = 4000;
/** Least time between two reads triggered by tool activity, for the session in view. */
export const SUMMARY_TOOL_INTERVAL_MS = 5000;
/** The same for a session that is not in view. */
export const SUMMARY_TOOL_INTERVAL_BACKGROUND_MS = 15000;

export interface TitleSyncDeps {
  getSession: (agentId: string, sessionId: string) => Promise<SessionSummary>;
  /** The rename path: `PATCH /api/sessions/{id}` with a title. */
  renameSession: (agentId: string, sessionId: string, title: string) => Promise<SessionSummary>;
  /** The summary held for a session key, as the gateway sent it; `undefined` when not listed. */
  getSummary: (key: string) => SessionSummary | undefined;
  putSummary: (summary: SessionSummary) => void;
  getLocalTitle: (key: string) => LocalTitle | undefined;
  setLocalTitle: (key: string, value: LocalTitle | null) => void;
  /** A turn Iris follows is running in the session. */
  isRunning: (key: string) => boolean;
  now?: () => number;
}

export interface SessionRefLike {
  agentId: string;
  sessionId: string;
}

export interface SessionTitleSync {
  /**
   * Take over a summary the gateway answered with. Returns the summary now held, or `null`
   * when the session is no longer listed.
   */
  applyFresh: (fresh: SessionSummary, requestedAtMs: number) => SessionSummary | null;
  /** Read the summary now; with `minIntervalMs`, unless one was read that recently. */
  refresh: (ref: SessionRefLike, minIntervalMs?: number) => Promise<SessionSummary | null>;
  /** The gateway has not named the session yet, or Iris still shows a title of its own. */
  awaitsGatewayTitle: (key: string) => boolean;
  /** Nothing is left that could still change the session's title on the gateway. */
  isSettled: (key: string) => boolean;
  /** The turn produced its first event. */
  onTurnAlive: (ref: SessionRefLike) => void;
  /** A tool of the running turn finished. */
  onToolFinished: (ref: SessionRefLike, inView: boolean) => void;
  /** The turn ended, however it ended. */
  onTurnEnded: (ref: SessionRefLike) => Promise<void>;
  /** The user renamed the session at this moment; answers requested earlier are out of date. */
  noteRename: (key: string, atMs?: number) => void;
  /** Whether the session was renamed after `sinceMs`. */
  renamedSince: (key: string, sinceMs: number) => boolean;
  /** The session is gone: stop its timers and forget it. */
  forget: (key: string) => void;
  dispose: () => void;
}

function keyOf(ref: SessionRefLike): string {
  return `${ref.agentId}:${ref.sessionId}`;
}

export function createSessionTitleSync(deps: TitleSyncDeps): SessionTitleSync {
  const now = deps.now ?? (() => Date.now());
  const renamedAtMs = new Map<string, number>();
  const earlyChecks = new Map<string, ReturnType<typeof setTimeout>>();
  const followUps = new Map<string, ReturnType<typeof setTimeout>>();
  const fetchedAtMs = new Map<string, number>();
  const chains = new Map<string, Promise<SessionSummary | null>>();
  let disposed = false;

  function clearTimer(timers: Map<string, ReturnType<typeof setTimeout>>, key: string) {
    const timer = timers.get(key);
    if (timer !== undefined) clearTimeout(timer);
    timers.delete(key);
  }

  function isSettled(key: string): boolean {
    return !deps.isRunning(key) && !followUps.has(key);
  }

  function renamedSince(key: string, sinceMs: number): boolean {
    return (renamedAtMs.get(key) ?? Number.NEGATIVE_INFINITY) > sinceMs;
  }

  function applyFresh(fresh: SessionSummary, requestedAtMs: number): SessionSummary | null {
    const key = `${fresh.agentId}:${fresh.id}`;
    const existing = deps.getSummary(key);
    if (!existing) return null;
    let merged = mergeSessionSummary(existing, fresh, deps.isRunning(key));
    // An answer requested before a rename still names the old title.
    if (renamedSince(key, requestedAtMs)) {
      merged = { ...merged, title: existing.title, titleSource: existing.titleSource };
    }
    deps.putSummary(merged);
    deps.setLocalTitle(key, reconcileLocalTitle(deps.getLocalTitle(key), merged, isSettled(key)));
    return merged;
  }

  async function fetchSummary(ref: SessionRefLike): Promise<SessionSummary | null> {
    if (disposed) return null;
    const requestedAtMs = now();
    try {
      return applyFresh(await deps.getSession(ref.agentId, ref.sessionId), requestedAtMs);
    } catch {
      // Non-fatal: the gateway may be restarting, and the next event reads again.
      return null;
    }
  }

  function refresh(ref: SessionRefLike, minIntervalMs = 0): Promise<SessionSummary | null> {
    const key = keyOf(ref);
    if (minIntervalMs > 0 && now() - (fetchedAtMs.get(key) ?? Number.NEGATIVE_INFINITY) < minIntervalMs) {
      return Promise.resolve(null);
    }
    fetchedAtMs.set(key, now());
    // Reads of one session run one after another, so an older answer never lands last.
    const next = (chains.get(key) ?? Promise.resolve(null)).then(() => fetchSummary(ref));
    chains.set(key, next);
    void next.finally(() => {
      if (chains.get(key) === next) chains.delete(key);
    });
    return next;
  }

  function awaitsGatewayTitle(key: string): boolean {
    if (deps.getLocalTitle(key)) return true;
    const current = deps.getSummary(key);
    return Boolean(current && isUntitledOnGateway(current));
  }

  function onTurnAlive(ref: SessionRefLike) {
    const key = keyOf(ref);
    if (!awaitsGatewayTitle(key)) return;
    void refresh(ref);
    clearTimer(earlyChecks, key);
    earlyChecks.set(
      key,
      setTimeout(() => {
        earlyChecks.delete(key);
        void refresh(ref);
      }, TITLE_EARLY_CHECK_MS),
    );
  }

  function onToolFinished(ref: SessionRefLike, inView: boolean) {
    void refresh(ref, inView ? SUMMARY_TOOL_INTERVAL_MS : SUMMARY_TOOL_INTERVAL_BACKGROUND_MS);
  }

  /**
   * The follow-up after a turn: read once more, and if the gateway still stores no title,
   * save the provisional one through the rename path so it survives a restart and other
   * clients show it. Only on the gateway's own word: a read that failed decides nothing.
   */
  async function settle(ref: SessionRefLike) {
    const key = keyOf(ref);
    const fresh = await refresh(ref);
    const local = deps.getLocalTitle(key);
    if (disposed || !fresh || !local || !isSettled(key)) return;
    if (!shouldPersistProvisionalTitle(local, fresh)) return;
    const requestedAtMs = now();
    try {
      applyFresh(await deps.renameSession(ref.agentId, ref.sessionId, local.title), requestedAtMs);
      // The gateway holds the title now; unless the user renamed meanwhile, Iris's copy is done.
      if (deps.getLocalTitle(key) === local) deps.setLocalTitle(key, null);
    } catch {
      // The gateway refused the title (another session may hold it). It stays a title that
      // only Iris shows.
    }
  }

  async function onTurnEnded(ref: SessionRefLike) {
    const key = keyOf(ref);
    clearTimer(earlyChecks, key);
    // While the session's name is still open, one more look follows shortly after this one.
    if (awaitsGatewayTitle(key)) {
      clearTimer(followUps, key);
      followUps.set(
        key,
        setTimeout(() => {
          followUps.delete(key);
          void settle(ref);
        }, TITLE_FOLLOW_UP_MS),
      );
    }
    await refresh(ref);
  }

  function forget(key: string) {
    clearTimer(earlyChecks, key);
    clearTimer(followUps, key);
    renamedAtMs.delete(key);
    fetchedAtMs.delete(key);
  }

  return {
    applyFresh,
    refresh,
    awaitsGatewayTitle,
    isSettled,
    onTurnAlive,
    onToolFinished,
    onTurnEnded,
    noteRename: (key, atMs) => {
      renamedAtMs.set(key, atMs ?? now());
    },
    renamedSince,
    forget,
    dispose: () => {
      disposed = true;
      for (const timer of [...earlyChecks.values(), ...followUps.values()]) clearTimeout(timer);
      earlyChecks.clear();
      followUps.clear();
    },
  };
}
