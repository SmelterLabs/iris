/**
 * The files the open session changed, read once for every tab that shows them: the Changes tab
 * and the "Changed in this chat" section of the Environment tab. Both use this feed, so they
 * list the same files with the same figures.
 *
 * Git status is read when the tab is shown, on `refresh`, when a file-mutating tool finishes and
 * when a turn of the session finishes; there is no polling timer. A read that falls due while
 * the tab is hidden waits until it is shown again. For long sessions, older message pages are
 * scanned on demand, and raw message text is dropped as soon as its file changes are extracted.
 *
 * Call `createSessionChangesFeed` while a component initialises: it registers effects.
 */
import { untrack } from 'svelte';
import { artifactSessionKey } from './artifacts';
import { changesFolder, failedChanges, turnJustFinished, type SessionChanges } from './changes';
import {
  SESSION_MESSAGES_PAGE_LIMIT,
  errorText,
  parseSessionMessagesPage,
  type ChangesApi,
} from './changesIpc';
import type { RightRailContext, SessionHistoryFiles } from './rightRailTabs';
import {
  completedMutatingToolCount,
  extractSessionFilesFromMessages,
  extractSessionFilesFromRun,
  mergeExtractedSessionFiles,
  mergeSessionTouchedFiles,
  reconcileSessionChanges,
  type ExtractedSessionFiles,
} from './sessionChanges';
import { hasCommitNews } from './sessionCommits';
import type { SessionStatus } from './types';

/** Maximum history pages walked on demand for a single session (20 × 200 = 4,000 messages). */
export const DEFAULT_MAX_HISTORY_PAGES = 20;

interface CachedHistoryChunk {
  nextCursor: string | null;
  hasMore: boolean;
  extracted: ExtractedSessionFiles;
  /** True when a single-call bridge scan hit the history scan budget. */
  truncated?: boolean;
}

export interface SessionChangesFeedOptions {
  context: () => RightRailContext;
  /** Whether what the feed is for is on screen. Nothing is read while it is not. */
  active: () => boolean;
  /** Whether the session's own files are shown, so that older messages are worth scanning. */
  wantsHistory: () => boolean;
  api: () => ChangesApi;
  maxHistoryPages?: () => number;
  /** Read git again each time the tab is shown, not only when something is known to be new. */
  rereadWhenShown?: boolean;
  /** Another session or folder is shown from now on. */
  onTargetChange?: () => void;
  onRefresh?: () => void;
}

function asExtracted(history: SessionHistoryFiles): ExtractedSessionFiles {
  return { files: [...history.files], callIds: history.callIds, commits: history.commits };
}

export function createSessionChangesFeed(options: SessionChangesFeedOptions) {
  const context = $derived(options.context());
  const active = $derived(options.active());
  const api = $derived(options.api());
  const maxHistoryPages = $derived(options.maxHistoryPages?.() ?? DEFAULT_MAX_HISTORY_PAGES);

  const session = $derived(context.session);
  const sessionKey = $derived(artifactSessionKey(session));
  const folder = $derived(changesFolder(session));
  const activeRun = $derived(context.activeRun ?? null);
  const hostSuppliesHistory = $derived('sessionHistoryFiles' in context);

  let changes = $state.raw<SessionChanges | null>(null);
  let loading = $state(false);
  /** Extra file mutations discovered on manual Refresh beyond what the host transcript already holds. */
  let refreshExtras = $state.raw<SessionHistoryFiles | null>(null);
  /** Complete extracted history used only when no host transcript is provided (standalone/tests). */
  let standaloneHistory = $state.raw<SessionHistoryFiles | null>(null);
  let standaloneTruncated = $state(false);
  let fallbackHistoryLoaded = $state(false);
  /** Lightweight per-cursor cache of backfilled older pages for the active session (zero raw messages). */
  const backfillChunks = new Map<string, CachedHistoryChunk>();
  let backfillVersion = $state(0);
  let backfillLoading = $state(false);
  let backfillTruncated = $state(false);
  let bridgeUnavailable = false;

  /** A read is wanted: asked for while hidden, or not done yet for this session. */
  let stale = true;
  let lastTarget: string | null = null;
  let lastStatus: SessionStatus | null = null;
  let lastMutatingCount = 0;
  let wasOnScreen = false;
  let loadToken = 0;
  let backfillToken = 0;

  const hostHistory = $derived(
    context.sessionHistoryFiles && context.sessionHistoryFiles.sessionKey === sessionKey
      ? context.sessionHistoryFiles
      : null,
  );

  // Drop manual refresh deltas once the host chat delivers fresher transcript data.
  $effect(() => {
    if (hostHistory) {
      untrack(() => {
        refreshExtras = null;
      });
    }
  });

  const sessionBaseDir = $derived(session?.cwd?.trim() || folder);

  const persistedHistory = $derived.by((): ExtractedSessionFiles | null => {
    if (!hostSuppliesHistory) {
      return standaloneHistory && standaloneHistory.sessionKey === sessionKey
        ? asExtracted(standaloneHistory)
        : null;
    }

    void backfillVersion;
    const extras =
      refreshExtras && refreshExtras.sessionKey === sessionKey
        ? asExtracted(refreshExtras)
        : null;
    if (!hostHistory && !extras) return null;

    // Fold any cached older pages strictly before the host's loaded window (oldest -> newest).
    const olderNewestFirst: ExtractedSessionFiles[] = [];
    const olderPageBudget = Math.max(1, maxHistoryPages - 1);
    if (hostHistory?.hasMore && hostHistory.nextCursor) {
      const seen = new Set<string>();
      let cursor: string | null = hostHistory.nextCursor;
      while (cursor && !seen.has(cursor) && olderNewestFirst.length < olderPageBudget) {
        seen.add(cursor);
        const chunk = backfillChunks.get(cursor);
        if (!chunk) break;
        olderNewestFirst.push(chunk.extracted);
        cursor = chunk.hasMore ? chunk.nextCursor : null;
      }
    }

    const chronological: ExtractedSessionFiles[] = [...olderNewestFirst.reverse()];
    if (hostHistory) {
      chronological.push(asExtracted(hostHistory));
    }
    if (extras) {
      chronological.push(extras);
    }
    return mergeExtractedSessionFiles(chronological, sessionBaseDir);
  });

  const liveTouched = $derived(
    extractSessionFilesFromRun(activeRun, sessionBaseDir, persistedHistory?.callIds),
  );
  const sessionTouched = $derived(
    mergeSessionTouchedFiles(persistedHistory?.files ?? [], liveTouched, sessionBaseDir),
  );
  const sessionRows = $derived(
    reconcileSessionChanges(sessionTouched, changes, session?.cwd?.trim() || null),
  );
  const historyTruncated = $derived(hostSuppliesHistory ? backfillTruncated : standaloneTruncated);
  const sessionHistoryKnown = $derived(
    !session ||
      Boolean(session.localOnly) ||
      (persistedHistory !== null && !backfillLoading) ||
      fallbackHistoryLoaded ||
      (hostSuppliesHistory && !loading && !backfillLoading),
  );

  /** Walks older pages from `startCursor` into `backfillChunks` without retaining raw messages. */
  async function backfillOlderPages(
    agentId: string,
    sessionId: string,
    startCursor: string,
    targetBase: string | null,
  ) {
    if (!api.loadSessionMessages && !api.loadSessionChangeMessages) return;
    const existing = backfillChunks.get(startCursor);
    if (existing && !existing.hasMore) {
      backfillTruncated = Boolean(existing.truncated);
      backfillLoading = false;
      return;
    }
    const token = ++backfillToken;
    const olderPageBudget = Math.max(1, maxHistoryPages - 1);
    const seen = new Set<string>();
    let cursor: string | null = startCursor;
    let scanned = 0;
    let hitLimit = false;
    backfillLoading = true;

    try {
      if (!existing && !bridgeUnavailable && api.loadSessionChangeMessages) {
        const compact = await api
          .loadSessionChangeMessages(agentId, sessionId, {
            beforeCursor: startCursor,
            limit: olderPageBudget * SESSION_MESSAGES_PAGE_LIMIT,
          })
          .catch(() => null);
        if (token !== backfillToken) return;
        if (compact !== null) {
          const extracted = extractSessionFilesFromMessages(compact.messages, targetBase);
          backfillChunks.set(startCursor, {
            nextCursor: null,
            hasMore: false,
            extracted,
            truncated: compact.hasMore,
          });
          backfillVersion += 1;
          backfillTruncated = compact.hasMore;
          return;
        }
        bridgeUnavailable = true;
      }

      if (!api.loadSessionMessages) return;
      while (cursor && !seen.has(cursor)) {
        if (scanned >= olderPageBudget) {
          hitLimit = true;
          break;
        }
        seen.add(cursor);
        const cached = backfillChunks.get(cursor);
        if (cached) {
          if (cached.truncated) hitLimit = true;
          scanned += 1;
          cursor = cached.hasMore ? cached.nextCursor : null;
          continue;
        }
        const raw = await api.loadSessionMessages(agentId, sessionId, { beforeCursor: cursor });
        if (token !== backfillToken) return;
        const page = parseSessionMessagesPage(raw);
        const extracted = extractSessionFilesFromMessages(page.messages, targetBase);
        const nextCursor: string | null =
          page.nextCursor && page.nextCursor !== cursor ? page.nextCursor : null;
        const hasMore = Boolean(page.hasMore && nextCursor && page.messages.length > 0);
        backfillChunks.set(cursor, { nextCursor, hasMore, extracted });
        backfillVersion += 1;
        scanned += 1;
        cursor = hasMore ? nextCursor : null;
      }
      if (token === backfillToken) {
        backfillTruncated = hitLimit;
      }
    } catch {
      // Non-fatal: keep whatever pages were already scanned.
    } finally {
      if (token === backfillToken) {
        backfillLoading = false;
      }
    }
  }

  /** Fetches all available pages (up to `maxHistoryPages`) for standalone/test usage. */
  async function loadAllStandaloneHistory(
    agentId: string,
    sessionId: string,
    targetKey: string,
    targetBase: string | null,
  ): Promise<{ history: SessionHistoryFiles; truncated: boolean } | null> {
    if (api.loadSessionChangeMessages) {
      const compact = await api
        .loadSessionChangeMessages(agentId, sessionId, {
          limit: maxHistoryPages * SESSION_MESSAGES_PAGE_LIMIT,
        })
        .catch(() => null);
      if (compact !== null) {
        const extracted = extractSessionFilesFromMessages(compact.messages, targetBase);
        return {
          history: { sessionKey: targetKey, ...extracted },
          truncated: compact.hasMore,
        };
      }
    }
    if (!api.loadSessionMessages) return null;
    const pagesNewestFirst: ExtractedSessionFiles[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    let truncated = false;

    for (let i = 0; i < maxHistoryPages; i += 1) {
      const raw = await api.loadSessionMessages(
        agentId,
        sessionId,
        cursor ? { beforeCursor: cursor } : undefined,
      );
      const page = parseSessionMessagesPage(raw);
      pagesNewestFirst.push(extractSessionFilesFromMessages(page.messages, targetBase));
      const nextCursor: string | null =
        page.nextCursor && page.nextCursor !== cursor ? page.nextCursor : null;
      const hasMore = Boolean(page.hasMore && nextCursor && page.messages.length > 0);
      if (!hasMore || !nextCursor || seen.has(nextCursor)) {
        break;
      }
      seen.add(nextCursor);
      if (i + 1 >= maxHistoryPages) {
        truncated = true;
        break;
      }
      cursor = nextCursor;
    }

    const merged = mergeExtractedSessionFiles(pagesNewestFirst.reverse(), targetBase);
    return {
      history: { sessionKey: targetKey, ...merged },
      truncated,
    };
  }

  async function refresh(request: { forceMessages?: boolean } = {}) {
    stale = false;
    options.onRefresh?.();
    const target = session;
    const targetKey = sessionKey;
    const targetFolder = folder;
    const targetBase = sessionBaseDir;
    const token = ++loadToken;
    if (!target) {
      changes = null;
      refreshExtras = null;
      standaloneHistory = null;
      standaloneTruncated = false;
      fallbackHistoryLoaded = false;
      loading = false;
      return;
    }
    loading = true;

    if (request.forceMessages === true) {
      bridgeUnavailable = false;
    }
    const shouldFetchMessages =
      !target.localOnly &&
      (request.forceMessages === true
        ? Boolean(api.loadSessionMessages)
        : !hostSuppliesHistory && Boolean(api.loadSessionMessages || api.loadSessionChangeMessages));

    const changesPromise: Promise<SessionChanges> = api
      .loadChanges(target.agentId, targetFolder)
      .catch((err) =>
        failedChanges('error', errorText(err, 'Something went wrong while asking git for the changes.')),
      );

    let messagesPromise: Promise<void> = Promise.resolve();
    if (shouldFetchMessages) {
      if (!hostSuppliesHistory) {
        messagesPromise = loadAllStandaloneHistory(target.agentId, target.id, targetKey, targetBase)
          .then((result) => {
            if (token !== loadToken || !result) return;
            standaloneHistory = result.history;
            standaloneTruncated = result.truncated;
          })
          .catch(() => {});
      } else {
        // Manual Refresh with host-supplied history: only extract brand-new calls from the
        // newest page and merge them on top so earlier loaded/backfilled pages are never dropped.
        const knownIds = new Set<string>(persistedHistory?.callIds ?? []);
        messagesPromise = api
          .loadSessionMessages!(target.agentId, target.id)
          .then((raw) => {
            if (token !== loadToken) return;
            const page = parseSessionMessagesPage(raw);
            const delta = extractSessionFilesFromMessages(page.messages, targetBase, knownIds);
            if (delta.files.length > 0 || hasCommitNews(delta.commits)) {
              const prevExtras =
                refreshExtras && refreshExtras.sessionKey === targetKey
                  ? [asExtracted(refreshExtras)]
                  : [];
              const combined = mergeExtractedSessionFiles([...prevExtras, delta], targetBase);
              refreshExtras = {
                sessionKey: targetKey,
                ...combined,
              };
            }
          })
          .catch(() => {});
      }
    }

    const [answer] = await Promise.all([changesPromise, messagesPromise]);
    if (token !== loadToken) return;
    changes = answer;
    if (shouldFetchMessages) {
      fallbackHistoryLoaded = true;
    }
    loading = false;
  }

  // Another session or folder starts over; the end of a turn or a completed mutating tool asks
  // for a fresh git list. Either is read now when the tab is on screen, and when shown otherwise.
  // Kept before the older-page backfill effect so a session change resets tokens/cache first.
  $effect(() => {
    const target = `${sessionKey}\n${folder ?? ''}`;
    const status = session?.status ?? null;
    const mutatingDone = completedMutatingToolCount(activeRun);
    const onScreen = active;
    untrack(() => {
      if (target !== lastTarget) {
        lastTarget = target;
        loadToken += 1;
        backfillToken += 1;
        changes = null;
        refreshExtras = null;
        standaloneHistory = null;
        standaloneTruncated = false;
        fallbackHistoryLoaded = false;
        backfillChunks.clear();
        backfillVersion += 1;
        backfillLoading = false;
        backfillTruncated = false;
        bridgeUnavailable = false;
        loading = false;
        lastMutatingCount = mutatingDone;
        stale = true;
        options.onTargetChange?.();
      } else {
        if (turnJustFinished(lastStatus, status)) {
          stale = true;
        }
        if (mutatingDone > lastMutatingCount) {
          stale = true;
        }
        lastMutatingCount = mutatingDone;
      }
      if (onScreen && !wasOnScreen && options.rereadWhenShown) stale = true;
      wasOnScreen = onScreen;
      lastStatus = status;
      if (onScreen && stale) void refresh();
    });
  });

  // On-demand older-page backfill for long sessions (>200 messages) while the session's files are on screen.
  $effect(() => {
    const onScreen = active && options.wantsHistory();
    const target = session;
    const history = hostHistory;
    const targetBase = sessionBaseDir;
    if (
      !onScreen ||
      !target ||
      target.localOnly ||
      !hostSuppliesHistory ||
      (!api.loadSessionMessages && !api.loadSessionChangeMessages)
    ) {
      return;
    }
    if (!history?.hasMore || !history.nextCursor) {
      untrack(() => {
        backfillTruncated = false;
      });
      return;
    }
    const startCursor = history.nextCursor;
    untrack(() => {
      void backfillOlderPages(target.agentId, target.id, startCursor, targetBase);
    });
  });

  return {
    /** Git's answer for the whole repository; null until it was read. */
    get changes() {
      return changes;
    },
    get loading() {
      return loading;
    },
    get backfillLoading() {
      return backfillLoading;
    },
    /** The files this session changed, matched with git. */
    get sessionRows() {
      return sessionRows;
    },
    /** Whether an empty `sessionRows` means that nothing was changed. */
    get sessionHistoryKnown() {
      return sessionHistoryKnown;
    },
    /** Older messages were left out because the session is too long. */
    get historyTruncated() {
      return historyTruncated;
    },
    /** How many messages are scanned at most, as text. */
    get maxScannedMessagesLabel() {
      return (maxHistoryPages * SESSION_MESSAGES_PAGE_LIMIT).toLocaleString('en-US');
    },
    refresh,
  };
}
