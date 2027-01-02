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
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { artifactSessionKey, openInArtifacts } from '../artifacts';
  import {
    CHANGES_DEFAULT_ROW_HEIGHT,
    CHANGES_DEFAULT_VIEWPORT_HEIGHT,
    computeChangesListWindow,
    nextChangeRowIndex,
    scrollTopForChangeRow,
  } from '../changesListWindow';
  import {
    NOTE_SAVE_DELAY_MS,
    NO_SESSION_NOTICE,
    changeBadge,
    changeCountLabel,
    changeTotals,
    describeChanges,
    describeDiffProblem,
    diffArtifactId,
    diffTitle,
    splitChangePath,
    type ChangedFile,
    type SessionChanges,
  } from '../changes';
  import { changesApi, errorText, type ChangesApi } from '../changesIpc';
  import { menuTarget } from '../contextMenu.svelte';
  import { webPageMenu } from '../contextMenus/files';
  import { provideRailTabActions } from '../contextMenus/rightRail';
  import { railRequests } from '../railRequests.svelte';
  import type { RightRailTabProps } from '../rightRailTabs';
  import {
    pathMatchKey,
    repoUncommittedHint,
    resolvePathAgainst,
    sessionChangeTotals,
    sessionCountLabel,
    sessionFileBadge,
    sessionRowTag,
    type SessionChangeRow,
  } from '../sessionChanges';
  import { DEFAULT_MAX_HISTORY_PAGES, createSessionChangesFeed } from '../sessionChangesFeed.svelte';

  /**
   * The Changes tab of the right rail: files changed by the currently open session (default)
   * or full repository git status (`Repo`), plus the scratchpad note of the session's project.
   *
   * When and what is read is the business of `sessionChangesFeed.svelte.ts`, which the
   * Environment tab uses too.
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

  let scope = $state<ChangesScope>(rememberedScope);
  /** Optional file path to scroll to and focus once the session list holds it. */
  let pendingRevealPath = $state<string | null>(null);
  /** The path whose diff is being read. */
  let opening = $state<string | null>(null);
  let diffProblem = $state<{ path: string; message: string } | null>(null);
  let diffToken = 0;

  const feed = createSessionChangesFeed({
    context: () => context,
    active: () => active,
    wantsHistory: () => scope === 'session',
    api: () => api,
    maxHistoryPages: () => maxHistoryPages,
    onTargetChange: () => {
      diffToken += 1;
      opening = null;
      diffProblem = null;
      pendingRevealPath = null;
      scrollTop = 0;
      if (listEl) listEl.scrollTop = 0;
    },
    onRefresh: () => {
      diffProblem = null;
    },
  });
  const { refresh } = feed;
  const changes = $derived(feed.changes);
  const loading = $derived(feed.loading);
  const backfillLoading = $derived(feed.backfillLoading);
  const sessionRows = $derived(feed.sessionRows);
  const sessionHistoryKnown = $derived(feed.sessionHistoryKnown);
  const historyTruncated = $derived(feed.historyTruncated);
  const maxScannedMessagesLabel = $derived(feed.maxScannedMessagesLabel);

  function setScope(next: ChangesScope) {
    if (next === scope) return;
    scope = next;
    rememberedScope = next;
    diffProblem = null;
    scrollTop = 0;
    if (listEl) listEl.scrollTop = 0;
  }

  // "View all" in the Environment tab and "See in Changes" on a tool step both open the
  // session's own files, optionally focusing the requested file row.
  $effect(() => {
    if (!active || !railRequests.sessionChanges) return;
    untrack(() => {
      if (railRequests.takeSessionChanges()) {
        const targetFile = railRequests.takeSessionChangesFile();
        setScope('session');
        pendingRevealPath = targetFile;
      }
    });
  });

  $effect(() => {
    const target = pendingRevealPath;
    if (!active || scope !== 'session' || !target || !listEl || sessionRows.length === 0) return;
    const baseDir = session?.cwd?.trim() || changes?.root || null;
    const targetKey = pathMatchKey(resolvePathAgainst(target, baseDir), false);
    const matchIndex = sessionRows.findIndex((row) => {
      const rowKey = pathMatchKey(resolvePathAgainst(row.path, changes?.root || baseDir), false);
      const openKey = pathMatchKey(resolvePathAgainst(row.openPath, row.openBase ?? baseDir), false);
      return rowKey === targetKey || openKey === targetKey;
    });
    if (matchIndex < 0) return;
    untrack(() => {
      pendingRevealPath = null;
      const el = listEl;
      if (!el) return;
      const reveal = async () => {
        if (sessionWindow.virtualized) {
          const vh = viewportHeight > 0 ? viewportHeight : el.clientHeight || CHANGES_DEFAULT_VIEWPORT_HEIGHT;
          const targetTop =
            scrollTopForChangeRow(matchIndex, sessionRows.length, el.scrollTop, vh, rowHeight, listPaddingTop) ??
            Math.max(0, Math.round(listPaddingTop + matchIndex * rowHeight));
          el.scrollTop = targetTop;
          scrollTop = targetTop;
          await tick();
        }
        const btn = el.querySelector<HTMLButtonElement>(`[data-change-index="${matchIndex}"]`);
        if (btn) {
          btn.focus({ preventScroll: sessionWindow.virtualized });
          if (!sessionWindow.virtualized) btn.scrollIntoView?.({ block: 'nearest' });
        }
      };
      void reveal();
    });
  });

  const sessionTotals = $derived(sessionChangeTotals(sessionRows));
  const repoHint = $derived(repoUncommittedHint(changes, sessionRows));

  const repoNotice = $derived(
    session ? (changes ? describeChanges(changes) : null) : NO_SESSION_NOTICE,
  );
  const repoFiles = $derived(changes?.status === 'ok' ? changes.files : []);
  const repoTotals = $derived(changeTotals(repoFiles));

  const showSessionSummary = $derived(Boolean(session && scope === 'session' && sessionRows.length > 0));
  const showRepoSummary = $derived(Boolean(session && scope === 'repo' && changes?.status === 'ok'));

  // --- Virtual list windowing (lists <= 80 files bypass completely) ---

  let listEl = $state<HTMLUListElement | null>(null);
  let scrollTop = $state(0);
  let viewportHeight = $state(0);
  let rowHeight = $state(CHANGES_DEFAULT_ROW_HEIGHT);
  let listPaddingTop = $state(0);

  const sessionWindow = $derived(
    computeChangesListWindow(sessionRows.length, scrollTop, viewportHeight, rowHeight, {
      listPaddingTop,
    }),
  );
  const visibleSessionRows = $derived(
    sessionWindow.virtualized
      ? sessionRows.slice(sessionWindow.start, sessionWindow.end)
      : sessionRows,
  );

  const repoWindow = $derived(
    computeChangesListWindow(repoFiles.length, scrollTop, viewportHeight, rowHeight, {
      listPaddingTop,
    }),
  );
  const visibleRepoFiles = $derived(
    repoWindow.virtualized ? repoFiles.slice(repoWindow.start, repoWindow.end) : repoFiles,
  );

  const activeVirtualized = $derived(
    scope === 'session' ? sessionWindow.virtualized : repoWindow.virtualized,
  );

  function measureListGeometry(el: HTMLUListElement) {
    const nextViewport = el.clientHeight;
    if (nextViewport > 0 && Math.abs(nextViewport - viewportHeight) >= 1) {
      viewportHeight = nextViewport;
    }
    const padTop = Number.parseFloat(getComputedStyle(el).paddingTop);
    if (Number.isFinite(padTop) && Math.abs(padTop - listPaddingTop) >= 0.5) {
      listPaddingTop = padTop;
    }
    const sample = el.querySelector<HTMLElement>('.iris-change-row');
    if (sample) {
      const h = sample.getBoundingClientRect().height;
      if (h > 0 && Math.abs(h - rowHeight) >= 0.5) {
        rowHeight = h;
      }
    }
  }

  $effect(() => {
    if (!active || !activeVirtualized || !listEl) return;
    const el = listEl;
    untrack(() => measureListGeometry(el));
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measureListGeometry(el));
    observer.observe(el);
    return () => observer.disconnect();
  });

  function handleListScroll() {
    const el = listEl;
    if (!el) return;
    const next = el.scrollTop;
    if (next === scrollTop) return;
    const activeWin = scope === 'session' ? sessionWindow : repoWindow;
    const count = scope === 'session' ? sessionRows.length : repoFiles.length;
    const nextWin = computeChangesListWindow(count, next, viewportHeight, rowHeight, {
      listPaddingTop,
    });
    if (nextWin.start !== activeWin.start || nextWin.end !== activeWin.end) {
      scrollTop = next;
    }
  }

  async function handleListKeydown(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const el = listEl;
    if (!el) return;
    const button = event.currentTarget as HTMLButtonElement | null;
    if (!button || !el.contains(button)) return;
    const count = scope === 'session' ? sessionRows.length : repoFiles.length;
    const currentIndex = Number(button.dataset.changeIndex);
    if (!Number.isInteger(currentIndex)) return;
    const vh = viewportHeight > 0 ? viewportHeight : el.clientHeight || CHANGES_DEFAULT_VIEWPORT_HEIGHT;
    const pageSize = Math.max(1, Math.floor(vh / Math.max(1, rowHeight)));
    const nextIndex = nextChangeRowIndex(currentIndex, count, event.key, pageSize);
    if (nextIndex === null) return;
    event.preventDefault();
    if (nextIndex === currentIndex) return;
    const activeWin = scope === 'session' ? sessionWindow : repoWindow;
    if (activeWin.virtualized) {
      const targetTop = scrollTopForChangeRow(
        nextIndex,
        count,
        el.scrollTop,
        vh,
        rowHeight,
        listPaddingTop,
      );
      if (targetTop !== null) {
        el.scrollTop = targetTop;
        scrollTop = targetTop;
      } else if (nextIndex < activeWin.start || nextIndex >= activeWin.end) {
        const fallbackTop = Math.max(0, Math.round(listPaddingTop + nextIndex * rowHeight));
        el.scrollTop = fallbackTop;
        scrollTop = fallbackTop;
      }
      await tick();
    }
    const nextButton = el.querySelector<HTMLButtonElement>(`[data-change-index="${nextIndex}"]`);
    if (nextButton) {
      nextButton.focus({ preventScroll: activeWin.virtualized });
      if (!activeWin.virtualized) {
        nextButton.scrollIntoView?.({ block: 'nearest' });
      }
    }
  }

  // The tab's header in the rail offers Reload while this body is mounted.
  $effect(() =>
    provideRailTabActions('changes', () => ({
      reload: session ? { run: () => void refresh({ forceMessages: true }), disabled: loading } : null,
    })),
  );

  async function openDiff(file: ChangedFile) {
    const target = session;
    const root = changes?.root;
    if (!target || !root || opening) return;
    const token = ++diffToken;
    opening = file.path;
    diffProblem = null;
    const backend = api;
    const { agentId } = target;
    const answer = await backend.loadDiff(agentId, root, file);
    if (token !== diffToken) return;
    opening = null;
    if (answer.status === 'ok' && answer.diff) {
      openInArtifacts({
        title: diffTitle(file),
        text: answer.diff,
        formatHint: 'diff',
        id: diffArtifactId(root, file),
        sessionKey,
        change: {
          path: file.path,
          reread: async () => {
            const now = await backend.loadDiff(agentId, root, file);
            return now.status === 'ok' ? now.diff : now.status === 'empty' ? '' : null;
          },
        },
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

  // Plain values: the session and the context are replaced with every piece of a streaming reply.
  const pageAgentId = $derived(session?.agentId ?? '');
  const pageIsLocal = $derived(context.sessionIsLocal !== false);
  /** A click on a changed web page shows its diff; its right-click opens the page itself. */
  const pageMenu = (path: string, base: string | null) =>
    webPageMenu({ agentId: pageAgentId, path, base, local: pageIsLocal });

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

{#snippet repoNote()}
  {#if repoHint}
    <p class="mt-0.5 max-w-[21rem] text-scaled-[11px] leading-relaxed iris-dim" data-changes-repo-hint>
      {repoHint}{sessionRows.length > 0 ? ', such as files a command changed or deleted' : ''} —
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
{/snippet}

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
        <span class="text-scaled-[11px] iris-muted" data-changes-count>
          {sessionCountLabel(sessionRows.length)}
        </span>
        {#if sessionTotals.hasCounts}
          <span class="font-mono text-scaled-[10.5px]" data-changes-totals>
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
        <span class="text-scaled-[11px] font-medium iris-muted" data-changes-repo-label>Repository</span>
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
          <span class="text-scaled-[11px] iris-muted" data-changes-count>{changeCountLabel(changes)}</span>
          <span class="font-mono text-scaled-[10.5px]" data-changes-totals>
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
        <ul
          bind:this={listEl}
          class="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5"
          data-changes-list
          onscroll={sessionWindow.virtualized ? handleListScroll : undefined}
        >
          {#if sessionWindow.virtualized && sessionWindow.topPad > 0}
            <li
              class="pointer-events-none"
              aria-hidden="true"
              data-changes-spacer="top"
              style:height="{sessionWindow.topPad}px"
            ></li>
          {/if}
          {#each visibleSessionRows as row, i (row.path)}
            {@const shown = splitChangePath(row.path)}
            {@const badge = row.source === 'git' ? changeBadge(row.gitFile.kind) : sessionFileBadge(row.action)}
            {@const editNote = row.editCount > 1 ? ` (${row.editCount} edits)` : ''}
            {@const rowTitle =
              row.source === 'git'
                ? `${badge.label}${editNote}: ${row.gitFile.oldPath ? `${row.gitFile.oldPath} → ` : ''}${row.path}. Click to see the diff.`
                : row.action === 'deleted'
                  ? `${badge.label}${editNote}: ${row.path}. Deleted during this session.`
                  : `${badge.label}${editNote}: ${row.path}. ${row.source === 'unchanged' ? 'Git lists no change for it now. ' : ''}Click to open file.`}
            <li>
              <button
                type="button"
                class="iris-change-row"
                title={rowTitle}
                data-change-file={row.path}
                data-change-index={sessionWindow.start + i}
                data-change-kind={row.source === 'git' ? row.gitFile.kind : row.action}
                data-change-source={row.source}
                disabled={opening !== null}
                onclick={() => void openSessionRow(row)}
                onkeydown={handleListKeydown}
                use:menuTarget={row.action === 'deleted' || row.gitFile?.kind === 'deleted'
                  ? null
                  : pageMenu(row.openPath, row.openBase)}
              >
                <span class="iris-change-mark iris-change-mark-{badge.tone}" aria-hidden="true">
                  {badge.letter}
                </span>
                <span class="sr-only">{badge.label}:</span>
                <span class="min-w-0 flex-1 truncate text-xs">
                  <span class="iris-dim">{shown.dir}</span><span class="iris-text">{shown.name}</span>
                </span>
                {#if opening === row.path}
                  <span class="shrink-0 text-scaled-[10.5px] iris-dim">Opening…</span>
                {:else if row.inProgress}
                  <span class="shrink-0 text-scaled-[10.5px] iris-dim" data-change-tag>updating…</span>
                {:else if row.source === 'git'}
                  {#if row.gitFile.binary}
                    <span class="shrink-0 text-scaled-[10.5px] iris-dim">binary</span>
                  {:else if row.gitFile.added !== null || row.gitFile.deleted !== null}
                    <span class="shrink-0 font-mono text-scaled-[10.5px]" data-change-counts>
                      <span class="iris-change-added" aria-hidden="true">+{row.gitFile.added ?? 0}</span>
                      <span class="iris-change-deleted" aria-hidden="true">−{row.gitFile.deleted ?? 0}</span>
                      <span class="sr-only">{row.gitFile.added ?? 0} added, {row.gitFile.deleted ?? 0} deleted</span>
                    </span>
                  {/if}
                {:else}
                  <span class="shrink-0 text-scaled-[10.5px] iris-dim" data-change-tag>
                    {sessionRowTag(row)}
                  </span>
                {/if}
              </button>
            </li>
          {/each}
          {#if sessionWindow.virtualized && sessionWindow.bottomPad > 0}
            <li
              class="pointer-events-none"
              aria-hidden="true"
              data-changes-spacer="bottom"
              style:height="{sessionWindow.bottomPad}px"
            ></li>
          {/if}
          {#if historyTruncated}
            <li class="px-2.5 py-2 text-scaled-[11px] iris-dim" data-changes-history-truncated>
              Only files from the most recent {maxScannedMessagesLabel} messages are included.
            </li>
          {/if}
          {#if repoHint}
            <li class="px-2.5 py-2">{@render repoNote()}</li>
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
            <p class="max-w-[21rem] text-scaled-[11px] leading-relaxed iris-dim" data-changes-history-truncated>
              Checked the most recent {maxScannedMessagesLabel} messages.
            </p>
          {/if}
          {@render repoNote()}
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
          <p class="max-w-full break-all font-mono text-scaled-[10.5px] iris-dim">{changes.root}</p>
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
      <ul
        bind:this={listEl}
        class="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5"
        data-changes-list
        onscroll={repoWindow.virtualized ? handleListScroll : undefined}
      >
        {#if repoWindow.virtualized && repoWindow.topPad > 0}
          <li
            class="pointer-events-none"
            aria-hidden="true"
            data-changes-spacer="top"
            style:height="{repoWindow.topPad}px"
          ></li>
        {/if}
        {#each visibleRepoFiles as file, i (file.path)}
          {@const badge = changeBadge(file.kind)}
          {@const shown = splitChangePath(file.path)}
          <li>
            <button
              type="button"
              class="iris-change-row"
              title="{badge.label}: {file.oldPath ? `${file.oldPath} → ` : ''}{file.path}. Click to see the diff."
              data-change-file={file.path}
              data-change-index={repoWindow.start + i}
              data-change-kind={file.kind}
              data-change-source="repo"
              disabled={opening !== null}
              onclick={() => void openDiff(file)}
              onkeydown={handleListKeydown}
              use:menuTarget={file.kind === 'deleted' ? null : pageMenu(file.path, changes?.root ?? null)}
            >
              <span class="iris-change-mark iris-change-mark-{badge.tone}" aria-hidden="true">
                {badge.letter}
              </span>
              <span class="sr-only">{badge.label}:</span>
              <span class="min-w-0 flex-1 truncate text-xs">
                <span class="iris-dim">{shown.dir}</span><span class="iris-text">{shown.name}</span>
              </span>
              {#if opening === file.path}
                <span class="shrink-0 text-scaled-[10.5px] iris-dim">Opening…</span>
              {:else if file.binary}
                <span class="shrink-0 text-scaled-[10.5px] iris-dim">binary</span>
              {:else if file.added !== null || file.deleted !== null}
                <span class="shrink-0 font-mono text-scaled-[10.5px]" data-change-counts>
                  <span class="iris-change-added" aria-hidden="true">+{file.added ?? 0}</span>
                  <span class="iris-change-deleted" aria-hidden="true">−{file.deleted ?? 0}</span>
                  <span class="sr-only">{file.added ?? 0} added, {file.deleted ?? 0} deleted</span>
                </span>
              {/if}
            </button>
          </li>
        {/each}
        {#if repoWindow.virtualized && repoWindow.bottomPad > 0}
          <li
            class="pointer-events-none"
            aria-hidden="true"
            data-changes-spacer="bottom"
            style:height="{repoWindow.bottomPad}px"
          ></li>
        {/if}
        {#if changes.truncated}
          <li class="px-2.5 py-2 text-scaled-[11px] iris-dim" data-changes-truncated>
            Only the first {repoFiles.length} changed files are listed.
          </li>
        {/if}
      </ul>
    {/if}
  </section>

  <!-- Project scratchpad -->
  <section class="iris-hairline-t flex min-h-0 shrink-0 flex-col {project ? 'basis-2/5' : ''}" aria-label="Project scratchpad">
    <div class="flex min-h-8 shrink-0 items-center gap-2 px-3 py-1">
      <h2 class="min-w-0 truncate text-scaled-[11px] font-medium iris-ink">
        Scratchpad{#if project}<span class="ml-1 font-normal iris-muted">· {project.name}</span>{/if}
      </h2>
      {#if project && noteStatus}
        <span
          class="ml-auto shrink-0 text-scaled-[10.5px] {noteState === 'save_failed' ? 'iris-change-deleted' : 'iris-dim'}"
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
