<script module lang="ts">
  import type { ChangesScope } from '../sessionChanges';

  /** Remember the selected scope while Iris stays open (defaults to session-specific). */
  let rememberedScope: ChangesScope = 'session';

  /** Test helper to restore the default scope between component test runs. */
  export function _resetChangesScopeForTest(): void {
    rememberedScope = 'session';
  }
</script>

<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import { artifactSessionKey, openInArtifacts } from '../artifacts';
  import {
    NOTE_SAVE_DELAY_MS,
    NO_SESSION_NOTICE,
    changeBadge,
    changeCountLabel,
    changeTotals,
    changesFolder,
    describeChanges,
    describeDiffProblem,
    diffArtifactId,
    diffTitle,
    failedChanges,
    splitChangePath,
    turnJustFinished,
    type ChangedFile,
    type SessionChanges,
  } from '../changes';
  import {
    SESSION_MESSAGES_PAGE_LIMIT,
    changesApi,
    errorText,
    parseSessionMessagesPage,
    type ChangesApi,
  } from '../changesIpc';
  import { provideRailTabActions } from '../contextMenus/rightRail';
  import type { RightRailTabProps, SessionHistoryFiles } from '../rightRailTabs';
  import {
    completedMutatingToolCount,
    extractSessionFilesFromMessages,
    extractSessionFilesFromRun,
    mergeExtractedSessionFiles,
    mergeSessionTouchedFiles,
    reconcileSessionChanges,
    repoUncommittedHint,
    sessionChangeTotals,
    sessionCountLabel,
    sessionFileBadge,
    type ExtractedSessionFiles,
    type SessionChangeRow,
  } from '../sessionChanges';
  import type { SessionStatus } from '../types';

  /** Maximum older history pages walked on demand for a single session (20 × 200 = 4,000 messages). */
  const DEFAULT_MAX_HISTORY_PAGES = 20;

  interface CachedHistoryChunk {
    nextCursor: string | null;
    hasMore: boolean;
    extracted: ExtractedSessionFiles;
  }

  /**
   * The Changes tab of the right rail: files changed by the currently open session (default)
   * or full repository git status (`Repo`), plus the scratchpad note of the session's project.
   *
   * Git status is read when the tab is shown, when Refresh is pressed, when a file-mutating
   * tool finishes, and when a turn of the session finishes; there is no polling timer. A read
   * that falls due while another tab is on screen waits until this one is shown again. For long
   * sessions with unloaded older messages, older pages are scanned on demand when `This session`
   * is visible, discarding raw message text immediately after extracting file mutations.
   */
  interface Props extends RightRailTabProps {
    /** Talks to the backend. Replaced in tests. */
    api?: ChangesApi;
    /** How long after the last keystroke the note is saved. */
    saveDelayMs?: number;
    /** Maximum message pages scanned when backfilling older session history. Replaced in tests. */
    maxHistoryPages?: number;
  }

  let {
    active,
    context,
    api = changesApi,
    saveDelayMs = NOTE_SAVE_DELAY_MS,
    maxHistoryPages = DEFAULT_MAX_HISTORY_PAGES,
  }: Props = $props();

  // --- Scope toggle & changed files ---

  const session = $derived(context.session);
  const sessionKey = $derived(artifactSessionKey(session));
  const folder = $derived(changesFolder(session));
  const activeRun = $derived(context.activeRun ?? null);
  const hostSuppliesHistory = $derived('sessionHistoryFiles' in context);

  let scope = $state<ChangesScope>(rememberedScope);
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
  /** The path whose diff is being read. */
  let opening = $state<string | null>(null);
  let diffProblem = $state<{ path: string; message: string } | null>(null);

  /** A read is wanted: asked for while hidden, or not done yet for this session. */
  let stale = true;
  let lastTarget: string | null = null;
  let lastStatus: SessionStatus | null = null;
  let lastMutatingCount = 0;
  let loadToken = 0;
  let backfillToken = 0;
  let diffToken = 0;

  function setScope(next: ChangesScope) {
    if (next === scope) return;
    scope = next;
    rememberedScope = next;
    diffProblem = null;
  }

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
        ? { files: [...standaloneHistory.files], callIds: standaloneHistory.callIds }
        : null;
    }

    void backfillVersion;
    const extras =
      refreshExtras && refreshExtras.sessionKey === sessionKey
        ? { files: refreshExtras.files, callIds: refreshExtras.callIds }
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
      chronological.push({ files: [...hostHistory.files], callIds: hostHistory.callIds });
    }
    if (extras) {
      chronological.push({ files: [...extras.files], callIds: extras.callIds });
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
  const sessionTotals = $derived(sessionChangeTotals(sessionRows));
  const repoHint = $derived(repoUncommittedHint(changes));
  const historyTruncated = $derived(hostSuppliesHistory ? backfillTruncated : standaloneTruncated);
  const maxScannedMessagesLabel = $derived(
    (maxHistoryPages * SESSION_MESSAGES_PAGE_LIMIT).toLocaleString('en-US'),
  );

  const repoNotice = $derived(
    session ? (changes ? describeChanges(changes) : null) : NO_SESSION_NOTICE,
  );
  const repoFiles = $derived(changes?.status === 'ok' ? changes.files : []);
  const repoTotals = $derived(changeTotals(repoFiles));

  const sessionHistoryKnown = $derived(
    !session ||
      Boolean(session.localOnly) ||
      (persistedHistory !== null && !backfillLoading) ||
      fallbackHistoryLoaded ||
      (hostSuppliesHistory && !loading && !backfillLoading),
  );

  const showSessionSummary = $derived(Boolean(session && scope === 'session' && sessionRows.length > 0));
  const showRepoSummary = $derived(Boolean(session && scope === 'repo' && changes?.status === 'ok'));

  // The tab's header in the rail offers Reload while this body is mounted.
  $effect(() =>
    provideRailTabActions('changes', () => ({
      reload: session ? { run: () => void refresh({ forceMessages: true }), disabled: loading } : null,
    })),
  );

  /** Walks older pages from `startCursor` into `backfillChunks` without retaining raw messages. */
  async function backfillOlderPages(
    agentId: string,
    sessionId: string,
    startCursor: string,
    targetBase: string | null,
  ) {
    if (!api.loadSessionMessages) return;
    const token = ++backfillToken;
    const olderPageBudget = Math.max(1, maxHistoryPages - 1);
    const seen = new Set<string>();
    let cursor: string | null = startCursor;
    let scanned = 0;
    let hitLimit = false;
    backfillLoading = true;

    try {
      while (cursor && !seen.has(cursor)) {
        if (scanned >= olderPageBudget) {
          hitLimit = true;
          break;
        }
        seen.add(cursor);
        const cached = backfillChunks.get(cursor);
        if (cached) {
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
      history: { sessionKey: targetKey, files: merged.files, callIds: merged.callIds },
      truncated,
    };
  }

  async function refresh(options: { forceMessages?: boolean } = {}) {
    stale = false;
    diffProblem = null;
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

    const shouldFetchMessages =
      Boolean(api.loadSessionMessages) &&
      !target.localOnly &&
      (options.forceMessages === true || !hostSuppliesHistory);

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
            if (delta.files.length > 0) {
              const prevExtras =
                refreshExtras && refreshExtras.sessionKey === targetKey
                  ? [{ files: [...refreshExtras.files], callIds: refreshExtras.callIds }]
                  : [];
              const combined = mergeExtractedSessionFiles([...prevExtras, delta], targetBase);
              refreshExtras = {
                sessionKey: targetKey,
                files: combined.files,
                callIds: combined.callIds,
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
  // for a fresh git list. Either is read now when this tab is on screen, and when shown otherwise.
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
        diffToken += 1;
        changes = null;
        refreshExtras = null;
        standaloneHistory = null;
        standaloneTruncated = false;
        fallbackHistoryLoaded = false;
        backfillChunks.clear();
        backfillVersion += 1;
        backfillLoading = false;
        backfillTruncated = false;
        loading = false;
        opening = null;
        diffProblem = null;
        lastMutatingCount = mutatingDone;
        stale = true;
      } else {
        if (turnJustFinished(lastStatus, status)) {
          stale = true;
        }
        if (mutatingDone > lastMutatingCount) {
          stale = true;
        }
        lastMutatingCount = mutatingDone;
      }
      lastStatus = status;
      if (onScreen && stale) void refresh();
    });
  });

  // On-demand older-page backfill for long sessions (>200 messages) when `This session` is visible.
  $effect(() => {
    const onScreen = active && scope === 'session';
    const target = session;
    const history = hostHistory;
    const targetBase = sessionBaseDir;
    if (
      !onScreen ||
      !target ||
      target.localOnly ||
      !hostSuppliesHistory ||
      !api.loadSessionMessages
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

  async function openDiff(file: ChangedFile) {
    const target = session;
    const root = changes?.root;
    if (!target || !root || opening) return;
    const token = ++diffToken;
    opening = file.path;
    diffProblem = null;
    const answer = await api.loadDiff(target.agentId, root, file);
    if (token !== diffToken) return;
    opening = null;
    if (answer.status === 'ok' && answer.diff) {
      openInArtifacts({
        title: diffTitle(file),
        text: answer.diff,
        formatHint: 'diff',
        id: diffArtifactId(root, file),
        sessionKey,
      });
    } else {
      diffProblem = { path: file.path, message: describeDiffProblem(answer) };
    }
  }

  async function openSessionRow(row: SessionChangeRow) {
    const target = session;
    if (!target || opening) return;
    diffProblem = null;
    if (row.source === 'git' && changes?.root) {
      await openDiff(row.gitFile);
      return;
    }
    if (row.action === 'deleted') {
      diffProblem = {
        path: row.path,
        message: 'This file was deleted during this session and cannot be opened.',
      };
      return;
    }
    const opened = openInArtifacts({
      path: row.openPath,
      agentId: target.agentId,
      base: row.openBase,
      sessionKey,
    });
    if (!opened) {
      diffProblem = {
        path: row.path,
        message: 'This file could not be opened in Artifacts.',
      };
    }
  }

  // --- Scratchpad ---

  const project = $derived(context.project ?? null);
  const projectId = $derived(project?.id ?? null);

  type NoteState = 'loading' | 'ready' | 'unsaved' | 'saving' | 'saved' | 'save_failed' | 'load_failed';

  let note = $state('');
  let noteState = $state<NoteState>('loading');
  let noteError = $state<string | null>(null);

  /** The project whose text is in the box; null while none is loaded. */
  let noteOwner: string | null = null;
  /** The text last stored for that project. */
  let storedText = '';
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let noteToken = 0;
  /** Saves run one after another, so an older text can never land after a newer one. */
  let saveQueue: Promise<void> = Promise.resolve();
  let destroyed = false;

  function cancelTimer() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
  }

  function writeNote(owner: string, text: string) {
    saveQueue = saveQueue.then(async () => {
      const current = () => !destroyed && noteOwner === owner;
      if (current()) noteState = 'saving';
      try {
        await api.saveNote(owner, text);
        if (!current()) return;
        storedText = text;
        // Typing went on while this was being written: its own save is already scheduled.
        if (note === text) noteState = 'saved';
      } catch (err) {
        if (!current()) return;
        noteError = errorText(err, 'The note could not be saved.');
        noteState = 'save_failed';
      }
    });
  }

  /** Save now what has not been saved yet. */
  function flushNote() {
    cancelTimer();
    if (noteOwner === null || note === storedText) return;
    writeNote(noteOwner, note);
  }

  function handleNoteInput(event: Event) {
    note = (event.currentTarget as HTMLTextAreaElement).value;
    if (noteOwner === null) return;
    noteError = null;
    noteState = 'unsaved';
    cancelTimer();
    saveTimer = setTimeout(flushNote, Math.max(0, saveDelayMs));
  }

  async function loadNote(owner: string) {
    const token = ++noteToken;
    noteOwner = null;
    note = '';
    storedText = '';
    noteError = null;
    noteState = 'loading';
    try {
      const text = await api.loadNote(owner);
      if (token !== noteToken) return;
      note = text;
      storedText = text;
      noteOwner = owner;
      noteState = 'ready';
    } catch (err) {
      if (token !== noteToken) return;
      // The box stays locked: typing into it would replace a note that could not be read.
      noteError = errorText(err, 'The note could not be read.');
      noteState = 'load_failed';
    }
  }

  // Another project: store what was typed for the one before it, then read the new note.
  $effect(() => {
    const owner = projectId;
    untrack(() => {
      flushNote();
      if (owner) {
        void loadNote(owner);
      } else {
        noteToken += 1;
        noteOwner = null;
        note = '';
        storedText = '';
      }
    });
  });

  onMount(() => {
    // Closing the window while a save is still waiting for its delay.
    window.addEventListener('pagehide', flushNote);
    return () => window.removeEventListener('pagehide', flushNote);
  });

  onDestroy(() => {
    flushNote();
    destroyed = true;
  });

  const noteStatus = $derived.by(() => {
    switch (noteState) {
      case 'loading':
        return 'Loading…';
      case 'unsaved':
      case 'saving':
        return 'Saving…';
      case 'saved':
        return 'Saved';
      case 'save_failed':
        return 'Not saved';
      default:
        return '';
    }
  });
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-changes-tab data-changes-active-scope={scope}>
  <!-- Changed files -->
  <section class="flex min-h-0 flex-1 flex-col" aria-label="Changed files">
    <div class="iris-hairline-b flex min-h-9 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1">
      <h2 class="sr-only">Changed files</h2>
      <div
        class="iris-artifact-segmented shrink-0"
        role="group"
        aria-label="Changes scope"
        data-changes-scope-toggle
      >
        <button
          type="button"
          class:iris-artifact-segment-on={scope === 'session'}
          aria-pressed={scope === 'session'}
          title="Files created, edited, moved or deleted during this session"
          data-changes-scope="session"
          onclick={() => setScope('session')}
        >
          This session
        </button>
        <button
          type="button"
          class:iris-artifact-segment-on={scope === 'repo'}
          aria-pressed={scope === 'repo'}
          title="All uncommitted and untracked files in the repository since the last commit"
          data-changes-scope="repo"
          onclick={() => setScope('repo')}
        >
          Repo
        </button>
      </div>

      <button
        type="button"
        class="iris-artifact-action ml-auto shrink-0"
        title="Read the changes again"
        data-changes-refresh
        disabled={!session || loading}
        onclick={() => void refresh({ forceMessages: true })}
      >
        {loading ? 'Refreshing…' : 'Refresh'}
      </button>
    </div>

    {#if showSessionSummary}
      <div class="iris-hairline-b flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1">
        {#if changes?.status === 'ok' && changes.branch}
          <span
            class="iris-artifact-badge max-w-[10rem] truncate"
            title="Branch: {changes.branch}"
            data-changes-branch
          >
            {changes.branch}
          </span>
        {/if}
        <span class="text-[11px] iris-muted" data-changes-count>
          {sessionCountLabel(sessionRows.length)}
        </span>
        {#if sessionTotals.hasCounts}
          <span class="font-mono text-[10.5px]" data-changes-totals>
            <span class="iris-change-added" aria-hidden="true">+{sessionTotals.added}</span>
            <span class="iris-change-deleted" aria-hidden="true">−{sessionTotals.deleted}</span>
            <span class="sr-only">
              {sessionTotals.added} lines added and {sessionTotals.deleted} deleted in this session
            </span>
          </span>
        {/if}
      </div>
    {:else if showRepoSummary && changes}
      <div class="iris-hairline-b flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1">
        <span class="text-[11px] font-medium iris-muted" data-changes-repo-label>Repository</span>
        {#if changes.branch}
          <span
            class="iris-artifact-badge max-w-[10rem] truncate"
            title="Branch: {changes.branch}"
            data-changes-branch
          >
            {changes.branch}
          </span>
        {/if}
        {#if repoFiles.length > 0}
          <span class="text-[11px] iris-muted" data-changes-count>{changeCountLabel(changes)}</span>
          <span class="font-mono text-[10.5px]" data-changes-totals>
            <span class="iris-change-added" aria-hidden="true">+{repoTotals.added}</span>
            <span class="iris-change-deleted" aria-hidden="true">−{repoTotals.deleted}</span>
            <span class="sr-only">{repoTotals.added} lines added and {repoTotals.deleted} deleted in all</span>
          </span>
        {/if}
      </div>
    {/if}

    {#if !session}
      <div
        class="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 overflow-y-auto p-6 text-center"
        role="status"
        data-changes-state={NO_SESSION_NOTICE.kind}
      >
        <h3 class="text-sm font-medium iris-ink">{NO_SESSION_NOTICE.title}</h3>
        <p class="max-w-[21rem] text-xs leading-relaxed iris-muted">{NO_SESSION_NOTICE.detail}</p>
      </div>
    {:else if scope === 'session'}
      {#if sessionRows.length > 0}
        {#if diffProblem}
          <p class="iris-tint-err mx-2 mt-2 shrink-0 rounded-lg px-3 py-2 text-xs" role="alert" data-changes-diff-error>
            <span class="font-mono">{splitChangePath(diffProblem.path).name}</span>: {diffProblem.message}
          </p>
        {/if}
        <ul class="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5" data-changes-list>
          {#each sessionRows as row (row.path)}
            {@const shown = splitChangePath(row.path)}
            {@const badge = row.source === 'git' ? changeBadge(row.gitFile.kind) : sessionFileBadge(row.action)}
            {@const editNote = row.editCount > 1 ? ` (${row.editCount} edits)` : ''}
            {@const rowTitle =
              row.source === 'git'
                ? `${badge.label}${editNote}: ${row.gitFile.oldPath ? `${row.gitFile.oldPath} → ` : ''}${row.path}. Click to see the diff.`
                : row.action === 'deleted'
                  ? `${badge.label}${editNote}: ${row.path}. Deleted during this session.`
                  : `${badge.label}${editNote}: ${row.path}. Click to open file.`}
            <li>
              <button
                type="button"
                class="iris-change-row"
                title={rowTitle}
                data-change-file={row.path}
                data-change-kind={row.source === 'git' ? row.gitFile.kind : row.action}
                data-change-source={row.source}
                disabled={opening !== null}
                onclick={() => void openSessionRow(row)}
              >
                <span class="iris-change-mark iris-change-mark-{badge.tone}" aria-hidden="true">
                  {badge.letter}
                </span>
                <span class="sr-only">{badge.label}:</span>
                <span class="min-w-0 flex-1 truncate text-xs">
                  <span class="iris-dim">{shown.dir}</span><span class="iris-text">{shown.name}</span>
                </span>
                {#if opening === row.path}
                  <span class="shrink-0 text-[10.5px] iris-dim">Opening…</span>
                {:else if row.inProgress}
                  <span class="shrink-0 text-[10.5px] iris-dim" data-change-tag>updating…</span>
                {:else if row.source === 'git'}
                  {#if row.gitFile.binary}
                    <span class="shrink-0 text-[10.5px] iris-dim">binary</span>
                  {:else if row.gitFile.added !== null || row.gitFile.deleted !== null}
                    <span class="shrink-0 font-mono text-[10.5px]" data-change-counts>
                      <span class="iris-change-added" aria-hidden="true">+{row.gitFile.added ?? 0}</span>
                      <span class="iris-change-deleted" aria-hidden="true">−{row.gitFile.deleted ?? 0}</span>
                      <span class="sr-only">{row.gitFile.added ?? 0} added, {row.gitFile.deleted ?? 0} deleted</span>
                    </span>
                  {/if}
                {:else}
                  <span class="shrink-0 text-[10.5px] iris-dim" data-change-tag>
                    {row.action === 'deleted' ? 'deleted' : row.source === 'committed' ? 'committed' : 'file'}
                  </span>
                {/if}
              </button>
            </li>
          {/each}
          {#if historyTruncated}
            <li class="px-2.5 py-2 text-[11px] iris-dim" data-changes-history-truncated>
              Only files from the most recent {maxScannedMessagesLabel} messages are included.
            </li>
          {/if}
        </ul>
      {:else if !sessionHistoryKnown && (loading || backfillLoading)}
        <p class="p-6 text-center text-xs iris-dim" role="status" data-changes-state="loading">
          Reading the changes…
        </p>
      {:else}
        <div
          class="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 overflow-y-auto p-6 text-center"
          role="status"
          data-changes-state="session_empty"
        >
          <h3 class="text-sm font-medium iris-ink">No files changed in this session</h3>
          <p class="max-w-[21rem] text-xs leading-relaxed iris-muted">
            Files this session creates, edits, moves or deletes will appear here.
          </p>
          {#if historyTruncated}
            <p class="max-w-[21rem] text-[11px] leading-relaxed iris-dim" data-changes-history-truncated>
              Checked the most recent {maxScannedMessagesLabel} messages.
            </p>
          {/if}
          {#if repoHint}
            <p class="mt-0.5 max-w-[21rem] text-[11px] leading-relaxed iris-dim" data-changes-repo-hint>
              {repoHint} —
              <button
                type="button"
                class="iris-artifact-link"
                data-changes-switch-repo
                onclick={() => setScope('repo')}
              >
                switch to Repo
              </button>
              to view
            </p>
          {/if}
        </div>
      {/if}
    {:else if repoNotice}
      <div
        class="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 overflow-y-auto p-6 text-center"
        role="status"
        data-changes-state={repoNotice.kind}
      >
        <h3 class="text-sm font-medium iris-ink">{repoNotice.title}</h3>
        <p class="max-w-[21rem] text-xs leading-relaxed iris-muted">{repoNotice.detail}</p>
        {#if changes?.root}
          <p class="max-w-full break-all font-mono text-[10.5px] iris-dim">{changes.root}</p>
        {/if}
      </div>
    {:else if !changes}
      <p class="p-6 text-center text-xs iris-dim" role="status" data-changes-state="loading">
        Reading the changes…
      </p>
    {:else}
      {#if diffProblem}
        <p class="iris-tint-err mx-2 mt-2 shrink-0 rounded-lg px-3 py-2 text-xs" role="alert" data-changes-diff-error>
          <span class="font-mono">{splitChangePath(diffProblem.path).name}</span>: {diffProblem.message}
        </p>
      {/if}
      <ul class="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5" data-changes-list>
        {#each repoFiles as file (file.path)}
          {@const badge = changeBadge(file.kind)}
          {@const shown = splitChangePath(file.path)}
          <li>
            <button
              type="button"
              class="iris-change-row"
              title="{badge.label}: {file.oldPath ? `${file.oldPath} → ` : ''}{file.path}. Click to see the diff."
              data-change-file={file.path}
              data-change-kind={file.kind}
              data-change-source="repo"
              disabled={opening !== null}
              onclick={() => void openDiff(file)}
            >
              <span class="iris-change-mark iris-change-mark-{badge.tone}" aria-hidden="true">
                {badge.letter}
              </span>
              <span class="sr-only">{badge.label}:</span>
              <span class="min-w-0 flex-1 truncate text-xs">
                <span class="iris-dim">{shown.dir}</span><span class="iris-text">{shown.name}</span>
              </span>
              {#if opening === file.path}
                <span class="shrink-0 text-[10.5px] iris-dim">Opening…</span>
              {:else if file.binary}
                <span class="shrink-0 text-[10.5px] iris-dim">binary</span>
              {:else if file.added !== null || file.deleted !== null}
                <span class="shrink-0 font-mono text-[10.5px]" data-change-counts>
                  <span class="iris-change-added" aria-hidden="true">+{file.added ?? 0}</span>
                  <span class="iris-change-deleted" aria-hidden="true">−{file.deleted ?? 0}</span>
                  <span class="sr-only">{file.added ?? 0} added, {file.deleted ?? 0} deleted</span>
                </span>
              {/if}
            </button>
          </li>
        {/each}
        {#if changes.truncated}
          <li class="px-2.5 py-2 text-[11px] iris-dim" data-changes-truncated>
            Only the first {repoFiles.length} changed files are listed.
          </li>
        {/if}
      </ul>
    {/if}
  </section>

  <!-- Project scratchpad -->
  <section class="iris-hairline-t flex min-h-0 shrink-0 flex-col {project ? 'basis-2/5' : ''}" aria-label="Project scratchpad">
    <div class="flex min-h-8 shrink-0 items-center gap-2 px-3 py-1">
      <h2 class="min-w-0 truncate text-[11px] font-medium iris-ink">
        Scratchpad{#if project}<span class="ml-1 font-normal iris-muted">· {project.name}</span>{/if}
      </h2>
      {#if project && noteStatus}
        <span
          class="ml-auto shrink-0 text-[10.5px] {noteState === 'save_failed' ? 'iris-change-deleted' : 'iris-dim'}"
          role="status"
          data-note-status={noteState}
        >
          {noteStatus}
        </span>
      {/if}
    </div>

    {#if !project}
      <p class="px-6 py-5 text-center text-xs leading-relaxed iris-muted" role="status" data-note-state="no_project">
        Open a session that belongs to a project to keep notes for that project here.
      </p>
    {:else if noteState === 'load_failed'}
      <div class="flex flex-col items-center gap-2 px-6 py-5 text-center" role="alert" data-note-state="load_failed">
        <p class="text-xs leading-relaxed iris-muted">{noteError}</p>
        <button type="button" class="iris-control px-3 py-1.5 text-xs" onclick={() => void loadNote(project.id)}>
          Try again
        </button>
      </div>
    {:else}
      {#if noteState === 'save_failed'}
        <p class="iris-tint-err mx-2 mb-1.5 flex shrink-0 items-center gap-2 rounded-lg px-3 py-1.5 text-xs" role="alert">
          <span class="min-w-0 flex-1">{noteError}</span>
          <button type="button" class="iris-artifact-action shrink-0" data-note-retry onclick={flushNote}>
            Try again
          </button>
        </p>
      {/if}
      <textarea
        class="iris-input iris-scratchpad mx-2 mb-2 min-h-0 flex-1"
        aria-label="Scratchpad for {project.name}"
        placeholder="Notes, to-dos, prompts and commands for this project. Markdown is fine. Saved automatically, outside the project folder."
        spellcheck="false"
        data-note-input
        disabled={noteState === 'loading'}
        value={note}
        oninput={handleNoteInput}
        onblur={flushNote}
      ></textarea>
    {/if}
  </section>
</div>
