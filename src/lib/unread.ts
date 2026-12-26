/**
 * Unread sessions. Iris remembers, per session, the last activity that was seen on this
 * installation (a "seen marker"); a session with more messages than its marker is unread.
 *
 * A session can also be marked as unread by hand; that mark is stored on the same marker.
 *
 * The message count is the activity marker. The activity time is not used for the
 * decision, because renaming, pinning or archiving a session moves it without adding
 * anything to read. It is stored only to decide which markers to drop first.
 *
 * Plain TypeScript with no Svelte or DOM dependency (tests in `unread.test.ts`).
 */
import { filterSessions, isWorkingStatus } from './sessions';
import { smartFolderSeparator } from './smartFolders';
import type { SeenMarker, SeenMarkers, SeenMarkersPatch, SessionSummary, SmartFolderRule } from './types';

/** Most markers kept; beyond it the ones with the oldest activity are dropped. */
export const SEEN_MARKER_LIMIT = 5000;
/** Hard ceiling matching `MAX_MARKERS` in `session_seen.rs`. */
const SEEN_MARKER_MAX = 20000;

type KeyedSession = Pick<SessionSummary, 'agentId' | 'id' | 'updatedAt' | 'messageCount'>;

export function seenKey(session: Pick<SessionSummary, 'agentId' | 'id'>): string {
  return `${session.agentId}:${session.id}`;
}

function markerOf(session: KeyedSession): SeenMarker {
  return { updatedAt: session.updatedAt, messageCount: session.messageCount };
}

/** Whether the session has activity its marker has not seen. No marker means never seen. */
export function hasUnseenActivity(
  session: Pick<SessionSummary, 'messageCount'>,
  marker: SeenMarker | undefined,
): boolean {
  return marker !== undefined && session.messageCount > marker.messageCount;
}

/**
 * A session is unread when the user marked it as unread, or when it has unseen activity,
 * is not working, and is not the session on screen (`onScreen`: open in the chat view of a
 * focused window).
 */
export function isSessionUnread(
  session: Pick<SessionSummary, 'messageCount' | 'status'>,
  marker: SeenMarker | undefined,
  onScreen: boolean,
): boolean {
  if (marker?.manualUnread) return true;
  return !onScreen && !isWorkingStatus(session.status) && hasUnseenActivity(session, marker);
}

/**
 * Mark a session as unread by hand. `viewing` says the session is the one in view: it then
 * stays unread until the user leaves it and opens it again (see `reconcileSeenMarkers`).
 */
export function markSessionUnread(
  markers: SeenMarkers,
  session: KeyedSession,
  viewing: boolean,
): SeenMarkers {
  const key = seenKey(session);
  const base = markers[key] ?? markerOf(session);
  const next: SeenMarker = {
    updatedAt: base.updatedAt,
    messageCount: base.messageCount,
    manualUnread: true,
  };
  if (viewing) next.heldInView = true;
  return { ...markers, [key]: next };
}

/** Mark a session as read by hand: everything up to its current activity counts as seen. */
export function markSessionRead(markers: SeenMarkers, session: KeyedSession): SeenMarkers {
  const key = seenKey(session);
  const marker = markers[key];
  if (
    marker &&
    !marker.manualUnread &&
    !marker.heldInView &&
    marker.messageCount === session.messageCount
  ) {
    return markers;
  }
  return {
    ...markers,
    [key]: {
      messageCount: session.messageCount,
      updatedAt: Math.max(marker?.updatedAt ?? 0, session.updatedAt),
    },
  };
}

/**
 * Bring the markers up to date with the current session list.
 *
 * - A session with no marker gets one at its current activity: the first time Iris sees a
 *   session it counts as read.
 * - The session on screen (`onScreenKey`) is marked as seen up to its current activity, and
 *   a mark made by hand is cleared: opening a session reads it.
 * - Exception: a session marked as unread while it was in view keeps its mark for as long
 *   as it stays the selected session (`selectedKey`). Once another session is selected the
 *   mark becomes an ordinary one, cleared the next time the session is opened.
 * - A marker never stays above the session's message count (a gateway may shorten a
 *   history), so later activity is not missed.
 *
 * Returns the same object when nothing changed.
 */
export function reconcileSeenMarkers(
  markers: SeenMarkers,
  sessions: readonly KeyedSession[],
  onScreenKey: string | null,
  selectedKey: string | null = onScreenKey,
): SeenMarkers {
  let next: SeenMarkers | null = null;
  const set = (key: string, marker: SeenMarker) => {
    next ??= { ...markers };
    next[key] = marker;
  };

  for (const session of sessions) {
    const key = seenKey(session);
    let marker = markers[key];
    if (!marker) {
      set(key, markerOf(session));
      continue;
    }
    if (marker.heldInView && (key !== selectedKey || !marker.manualUnread)) {
      // The user left the session (or the flag is stray): the hold is over.
      const { heldInView: _held, ...released } = marker;
      marker = released;
      set(key, marker);
    }
    if (key === onScreenKey) {
      if (marker.heldInView) continue;
      if (
        marker.manualUnread ||
        marker.messageCount !== session.messageCount ||
        marker.updatedAt < session.updatedAt
      ) {
        set(key, {
          messageCount: session.messageCount,
          updatedAt: Math.max(marker.updatedAt, session.updatedAt),
        });
      }
    } else if (marker.messageCount > session.messageCount) {
      set(key, { ...marker, messageCount: session.messageCount });
    }
  }

  return next ?? markers;
}

function agentOfKey(key: string): string {
  const colon = key.indexOf(':');
  return colon === -1 ? key : key.slice(0, colon);
}

/**
 * Drop markers of sessions that no longer exist.
 *
 * - Markers of agents that are no longer configured are dropped.
 * - For an agent in `completeAgentIds` (its whole session list was just loaded), markers of
 *   sessions missing from `liveKeys` are dropped. Other agents (offline, or with more
 *   sessions than one page) keep theirs: a session that is merely not listed still exists.
 * - Beyond `limit` markers, the ones with the oldest activity go first.
 *
 * Returns the same object when nothing changed.
 */
export function pruneSeenMarkers(
  markers: SeenMarkers,
  opts: {
    agentIds: ReadonlySet<string>;
    completeAgentIds: ReadonlySet<string>;
    liveKeys: ReadonlySet<string>;
    limit?: number;
  },
): SeenMarkers {
  let kept = Object.entries(markers).filter(([key]) => {
    const agentId = agentOfKey(key);
    if (!opts.agentIds.has(agentId)) return false;
    if (opts.completeAgentIds.has(agentId) && !opts.liveKeys.has(key)) return false;
    return true;
  });

  let liveKept = 0;
  for (const [key] of kept) {
    if (opts.liveKeys.has(key)) liveKept += 1;
  }
  const limit =
    opts.limit !== undefined
      ? opts.limit
      : Math.min(SEEN_MARKER_MAX, Math.max(SEEN_MARKER_LIMIT, liveKept));

  if (kept.length > limit) {
    kept = kept
      .sort(([keyA, a], [keyB, b]) => {
        const liveDiff = Number(opts.liveKeys.has(keyB)) - Number(opts.liveKeys.has(keyA));
        if (liveDiff !== 0) return liveDiff;
        return b.updatedAt - a.updatedAt;
      })
      .slice(0, limit);
  }
  if (kept.length === Object.keys(markers).length) return markers;
  return Object.fromEntries(kept);
}

/** Remove one session's marker (the session was deleted). */
export function forgetSeenMarker(markers: SeenMarkers, key: string): SeenMarkers {
  if (!(key in markers)) return markers;
  const next = { ...markers };
  delete next[key];
  return next;
}

/** Pending incremental changes waiting to be sent through `patch_session_seen`. */
export interface SeenDelta {
  upsert: SeenMarkers;
  remove: Set<string>;
}

export function createSeenDelta(): SeenDelta {
  return { upsert: {}, remove: new Set() };
}

export function hasPendingSeenDelta(delta: SeenDelta): boolean {
  return delta.remove.size > 0 || Object.keys(delta.upsert).length > 0;
}

function sameSeenMarker(a: SeenMarker | undefined, b: SeenMarker | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.updatedAt === b.updatedAt &&
    a.messageCount === b.messageCount &&
    Boolean(a.manualUnread) === Boolean(b.manualUnread) &&
    Boolean(a.heldInView) === Boolean(b.heldInView)
  );
}

function snapshotSeenMarker(marker: SeenMarker): SeenMarker {
  const out: SeenMarker = { updatedAt: marker.updatedAt, messageCount: marker.messageCount };
  if (marker.manualUnread) {
    out.manualUnread = true;
    if (marker.heldInView) out.heldInView = true;
  }
  return out;
}

/** Record keys added, updated, or removed between `prev` and `next` into `delta`. */
export function recordSeenDelta(delta: SeenDelta, prev: SeenMarkers, next: SeenMarkers): boolean {
  if (prev === next) return false;
  let changed = false;
  for (const key in next) {
    if (!Object.hasOwn(next, key)) continue;
    const marker = next[key];
    const prevMarker = Object.hasOwn(prev, key) ? prev[key] : undefined;
    if (!sameSeenMarker(prevMarker, marker)) {
      delta.upsert[key] = snapshotSeenMarker(marker);
      delta.remove.delete(key);
      changed = true;
    }
  }
  for (const key in prev) {
    if (!Object.hasOwn(prev, key)) continue;
    if (!Object.hasOwn(next, key)) {
      delete delta.upsert[key];
      delta.remove.add(key);
      changed = true;
    }
  }
  return changed;
}

/** Extract the accumulated patch and clear `delta`. Returns `null` when nothing is pending. */
export function takeSeenPatch(delta: SeenDelta): SeenMarkersPatch | null {
  const hasUpsert = Object.keys(delta.upsert).length > 0;
  const hasRemove = delta.remove.size > 0;
  if (!hasUpsert && !hasRemove) return null;
  const patch: SeenMarkersPatch = {};
  if (hasUpsert) {
    patch.upsert = delta.upsert;
    delta.upsert = {};
  }
  if (hasRemove) {
    patch.remove = [...delta.remove];
    delta.remove.clear();
  }
  return patch;
}

/**
 * Re-queue keys from a failed patch using `current` as truth, without overwriting keys
 * that already received a newer local edit while the request was in flight.
 */
export function restoreSeenPatch(
  delta: SeenDelta,
  failed: SeenMarkersPatch,
  current: SeenMarkers,
): void {
  const requeue = (key: string) => {
    if (Object.hasOwn(delta.upsert, key) || delta.remove.has(key)) return;
    const marker = Object.hasOwn(current, key) ? current[key] : undefined;
    if (marker) delta.upsert[key] = snapshotSeenMarker(marker);
    else delta.remove.add(key);
  };
  if (failed.upsert) {
    for (const key in failed.upsert) requeue(key);
  }
  if (failed.remove) {
    for (const key of failed.remove) requeue(key);
  }
}

function asCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null;
}

/** Read stored markers, dropping anything that is not a well-formed entry. */
export function parseSeenMarkers(raw: unknown): SeenMarkers {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: SeenMarkers = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !value || typeof value !== 'object') continue;
    const entry = value as Record<string, unknown>;
    const messageCount = asCount(entry.messageCount);
    if (messageCount === null) continue;
    const marker: SeenMarker = { messageCount, updatedAt: asCount(entry.updatedAt) ?? 0 };
    if (entry.manualUnread === true) {
      marker.manualUnread = true;
      if (entry.heldInView === true) marker.heldInView = true;
    }
    out[key] = marker;
  }
  return out;
}

export interface AgentUnreadOptions {
  /** Optional host scope matching the header host filter. */
  hostId?: string | null;
  /** Include archived sessions when the sidebar is currently showing them. */
  showArchived?: boolean;
  /** Exclude automated/cron sessions when the sidebar is hiding them. */
  hideAutomated?: boolean;
  /**
   * Smart Folder rules. A session a folder takes out of the regular list (see
   * `isSeparatedIntoSmartFolder`) is left out: its folder header shows its own count.
   */
  smartFolders?: readonly SmartFolderRule[];
}

/**
 * Count unread sessions per `agentId` across the sidebar's visibility scope (`hostId`,
 * `showArchived`, `hideAutomated`, and excluding internal worker sessions), intentionally
 * ignoring `agentFilter` and `search` so unread indicators remain visible on other agents.
 * Sessions held in a separate Smart Folder (`smartFolders`) are not counted.
 */
export function countUnreadByAgent(
  sessions: readonly SessionSummary[],
  opts: AgentUnreadOptions = {},
): Map<string, number> {
  const counts = new Map<string, number>();
  const visible = filterSessions(sessions, {
    hostId: opts.hostId,
    showArchived: opts.showArchived,
    hideAutomated: opts.hideAutomated,
  });
  const separated = smartFolderSeparator(opts.smartFolders ?? []);
  for (const session of visible) {
    if (session.unread !== true || separated(session)) continue;
    counts.set(session.agentId, (counts.get(session.agentId) ?? 0) + 1);
  }
  return counts;
}

/** Compact count label for an unread badge (agent pill, Smart Folder): `1`..`99`, then `99+`. */
export function formatUnreadCount(count: number): string {
  return count > 99 ? '99+' : String(count);
}

/**
 * Tooltip (`title`) and accessible name (`aria-label`) for an agent filter pill.
 * Keeps existing behavior when there are no unread sessions and appends the exact
 * unread count when `unreadCount > 0`.
 */
export function agentChipLabel(
  agentName: string,
  hostName: string | null,
  showHosts: boolean,
  unreadCount: number,
): { title: string | undefined; ariaLabel: string | undefined } {
  const base = showHosts && hostName ? `${agentName} on ${hostName}` : agentName;
  if (unreadCount > 0) {
    const label = `${base} · ${unreadCount} unread`;
    return { title: label, ariaLabel: label };
  }
  return {
    title: showHosts && hostName ? base : undefined,
    ariaLabel: undefined,
  };
}
