/**
 * First opening after pairing a phone or browser (`web_pair_page.html`).
 *
 * When a browser finishes `POST /api/pair`, the pairing page writes a one-shot flag in this
 * browser's own storage before loading Iris. On that first opening only — and never in the
 * desktop app — Iris opens the ordinary chat with the most recent activity instead of an
 * empty new chat. Later openings behave as before, and nothing here is saved to shared config.
 */

import { isAutomatedSession, isInternalSessionSource } from './sessions';
import type { SessionSummary } from './types';

/** Storage key written by `src-tauri/src/web_pair_page.html` right after `POST /api/pair` succeeds. */
export const PAIRED_FIRST_OPEN_KEY = 'iris.openLatestAfterPair';

/**
 * How long a newly paired device waits for a connecting gateway to deliver the chat list
 * before showing the new-chat screen.
 */
export const PAIRED_OPEN_WAIT_MS = 3_500;

/**
 * Read and immediately clear the one-shot post-pairing flag for this browser origin.
 * Always returns `false` in the native desktop app (`isDesktop: true`).
 */
export function consumePairedFirstOpen(options: {
  isDesktop: boolean;
  local?: Pick<Storage, 'getItem' | 'removeItem'> | null;
  session?: Pick<Storage, 'getItem' | 'removeItem'> | null;
}): boolean {
  if (options.isDesktop) return false;
  let found = false;
  for (const store of [options.local, options.session]) {
    if (!store) continue;
    try {
      if (store.getItem(PAIRED_FIRST_OPEN_KEY) === '1') {
        found = true;
      }
      store.removeItem(PAIRED_FIRST_OPEN_KEY);
    } catch {
      // Storage unavailable (private mode or blocked); ignore.
    }
  }
  return found;
}

/**
 * True when `session` is an ordinary conversation eligible to open right after pairing:
 * excludes local-only pending sessions, archived chats, internal worker/sub-agent chats,
 * and scheduled-job/automated chats.
 */
export function isOrdinaryPairedSession(session: SessionSummary): boolean {
  if (session.localOnly) return false;
  if (session.archived || session.status === 'archived') return false;
  if (isInternalSessionSource(session.source)) return false;
  if (isAutomatedSession(session)) return false;
  return true;
}

/**
 * Pick the ordinary chat with the most recent activity, or `null` when none exists.
 * Archived chats, sub-agent chats and chats of scheduled jobs are skipped.
 */
export function pickLatestPairedSession(
  sessions: readonly SessionSummary[],
): SessionSummary | null {
  let best: SessionSummary | null = null;
  for (const session of sessions) {
    if (!isOrdinaryPairedSession(session)) continue;
    if (!best) {
      best = session;
      continue;
    }
    const aTime = session.updatedAt || session.createdAt || 0;
    const bTime = best.updatedAt || best.createdAt || 0;
    if (aTime > bTime || (aTime === bTime && (session.createdAt || 0) > (best.createdAt || 0))) {
      best = session;
    }
  }
  return best;
}
