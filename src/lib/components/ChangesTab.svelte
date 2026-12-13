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
  import { changesApi, errorText, type ChangesApi } from '../changesIpc';
  import { provideRailTabActions } from '../contextMenus/rightRail';
  import type { RightRailTabProps } from '../rightRailTabs';
  import type { SessionStatus } from '../types';

  /**
   * The Changes tab of the right rail: the files the session's repository has changed since
   * its last commit, and the scratchpad note of the session's project.
   *
   * The list is read when the tab is shown, when Refresh is pressed and when a turn of the
   * session finishes; there is no timer. A read that falls due while another tab is on screen
   * waits until this one is shown again. The note is saved a moment after the last keystroke,
   * and at once when the tab goes away.
   */
  interface Props extends RightRailTabProps {
    /** Talks to the backend. Replaced in tests. */
    api?: ChangesApi;
    /** How long after the last keystroke the note is saved. */
    saveDelayMs?: number;
  }

  let { active, context, api = changesApi, saveDelayMs = NOTE_SAVE_DELAY_MS }: Props = $props();

  // --- Changed files ---

  const session = $derived(context.session);
  const sessionKey = $derived(artifactSessionKey(session));
  const folder = $derived(changesFolder(session));

  let changes = $state.raw<SessionChanges | null>(null);
  let loading = $state(false);
  /** The path whose diff is being read. */
  let opening = $state<string | null>(null);
  let diffProblem = $state<{ path: string; message: string } | null>(null);

  /** A read is wanted: asked for while hidden, or not done yet for this session. */
  let stale = true;
  let lastTarget: string | null = null;
  let lastStatus: SessionStatus | null = null;
  let loadToken = 0;
  let diffToken = 0;

  const notice = $derived(
    session ? (changes ? describeChanges(changes) : null) : NO_SESSION_NOTICE,
  );
  const files = $derived(changes?.status === 'ok' ? changes.files : []);
  const totals = $derived(changeTotals(files));

  // The tab's header in the rail offers Reload while this body is mounted.
  $effect(() =>
    provideRailTabActions('changes', () => ({
      reload: session ? { run: refresh, disabled: loading } : null,
    })),
  );

  async function refresh() {
    stale = false;
    diffProblem = null;
    const target = session;
    const token = ++loadToken;
    if (!target) {
      changes = null;
      loading = false;
      return;
    }
    loading = true;
    let answer: SessionChanges;
    try {
      answer = await api.loadChanges(target.agentId, folder);
    } catch (err) {
      answer = failedChanges('error', errorText(err, 'Something went wrong while asking git for the changes.'));
    }
    if (token !== loadToken) return;
    changes = answer;
    loading = false;
  }

  // Another session or folder starts over; the end of a turn asks for a fresh list. Either
  // is read now when this tab is on screen, and when it is shown again otherwise.
  $effect(() => {
    const target = `${sessionKey}\n${folder ?? ''}`;
    const status = session?.status ?? null;
    const onScreen = active;
    untrack(() => {
      if (target !== lastTarget) {
        lastTarget = target;
        loadToken += 1;
        diffToken += 1;
        changes = null;
        loading = false;
        opening = null;
        diffProblem = null;
        stale = true;
      } else if (turnJustFinished(lastStatus, status)) {
        stale = true;
      }
      lastStatus = status;
      if (onScreen && stale) void refresh();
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

<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-changes-tab>
  <!-- Changed files -->
  <section class="flex min-h-0 flex-1 flex-col" aria-label="Changed files">
    <div class="iris-hairline-b flex min-h-9 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1">
      <h2 class="text-[11px] font-medium iris-ink">Changed files</h2>
      {#if changes?.status === 'ok'}
        {#if changes.branch}
          <span class="iris-artifact-badge max-w-[10rem] truncate" title="Branch: {changes.branch}" data-changes-branch>
            {changes.branch}
          </span>
        {/if}
        {#if files.length > 0}
          <span class="text-[11px] iris-muted" data-changes-count>{changeCountLabel(changes)}</span>
          <span class="font-mono text-[10.5px]" data-changes-totals>
            <span class="iris-change-added" aria-hidden="true">+{totals.added}</span>
            <span class="iris-change-deleted" aria-hidden="true">−{totals.deleted}</span>
            <span class="sr-only">{totals.added} lines added and {totals.deleted} deleted in all</span>
          </span>
        {/if}
      {/if}
      <button
        type="button"
        class="iris-artifact-action ml-auto shrink-0"
        title="Read the changes again"
        data-changes-refresh
        disabled={!session || loading}
        onclick={() => void refresh()}
      >
        {loading ? 'Refreshing…' : 'Refresh'}
      </button>
    </div>

    {#if notice}
      <div
        class="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 overflow-y-auto p-6 text-center"
        role="status"
        data-changes-state={notice.kind}
      >
        <h3 class="text-sm font-medium iris-ink">{notice.title}</h3>
        <p class="max-w-[21rem] text-xs leading-relaxed iris-muted">{notice.detail}</p>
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
        {#each files as file (file.path)}
          {@const badge = changeBadge(file.kind)}
          {@const shown = splitChangePath(file.path)}
          <li>
            <button
              type="button"
              class="iris-change-row"
              title="{badge.label}: {file.oldPath ? `${file.oldPath} → ` : ''}{file.path}. Click to see the diff."
              data-change-file={file.path}
              data-change-kind={file.kind}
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
            Only the first {files.length} changed files are listed.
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
