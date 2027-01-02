<script lang="ts" module>
  let compareCount = 0;

  /** How many stored rows of a worker's transcript one read asks for. */
  export const COMPARE_TRANSCRIPT_PAGE = 200;
  /** Transcript rows longer than this render a bounded preview until expanded. */
  export const COMPARE_ROW_PREVIEW_LIMIT = 2_000;
  /** The least time between two reads of a running worker's transcript. */
  export const COMPARE_REFRESH_GAP_MS = 5_000;
</script>

<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import { getSubagentTranscript } from '../ipc';
  import { modelTooltip } from '../modelDisplay';
  import { modelTint, modelTintStyle } from '../modelTint';
  import { holdSecondTick, secondTick } from '../secondTick.svelte';
  import { isSubagentActive, type SubagentApi, type SubagentState } from '../subagents';
  import { isNearStreamEnd, mergeTranscriptPages, transcriptRowsLeftBehind } from '../subagentStream';
  import {
    formatCompactTokens,
    formatSubagentDuration,
    subagentModelName,
    subagentTitle,
  } from '../subagentView';
  import {
    COMPARE_MIN_COLUMNS,
    compareCountLabel,
    compareStatus,
    compareWorkerLabel,
    fillCompareColumns,
    groupCompareWorkers,
    nextCompareWorker,
    pickCompareColumns,
  } from '../subagentCompare';
  import type { PersistedMessage } from '../types';
  import type { PreviewSubject } from './AttachmentPreviewDialog.svelte';
  import ModelLogo from './ModelLogo.svelte';
  import ReplyMarkdown from './ReplyMarkdown.svelte';
  import SubagentCompareLive from './SubagentCompareLive.svelte';
  import SubagentComparePicker from './SubagentComparePicker.svelte';
  import SubagentStatusDot from './SubagentStatusDot.svelte';

  /**
   * The compare view: the final answers, or the transcripts, of two or more workers side
   * by side in a modal dialog. It opens with a column for every worker of one run, up to
   * four of them in view, and shows what a worker is doing until it has an answer. Only the
   * columns in view, and the ones just beside them, read and refresh their transcripts.
   *
   * The dialog is a floating glass surface (`iris-float`) on a dimmed and blurred backdrop.
   * Every column's header is tinted in the colour of its worker's model, with the model's
   * logo, a status pill whose dot and words both say how the worker ended, and the run's
   * figures as chips.
   *
   * Keyboard: focus starts on the dialog and stays inside it (Tab and Shift+Tab wrap),
   * Escape closes, and focus returns to whatever opened the dialog. The two views are a
   * tablist: Left, Right, Home and End move between them.
   */
  interface Props {
    agentId: string;
    sessionId: string;
    cwd?: string | null;
    workers: SubagentState[];
    /** The workers of the run being compared; one that joins while the view is open gets a column. */
    runIds: string[];
    /** The worker of the run the first column opens on. */
    firstId?: string | null;
    nativeSupported: boolean;
    onClose: () => void;
    /** Opens an image of a final answer at full size, when the host has a viewer for it. */
    onPreview?: (subject: PreviewSubject) => void;
    /** Reads a worker's transcript. Absent: the app's gateway. */
    api?: Pick<SubagentApi, 'getTranscript'> | null;
  }

  let {
    agentId,
    sessionId,
    cwd = null,
    workers,
    runIds,
    firstId = null,
    nativeSupported,
    onClose,
    onPreview = () => {},
    api = null,
  }: Props = $props();

  type ViewMode = 'answer' | 'transcript';
  const VIEW_TABS: ReadonlyArray<{ id: ViewMode; label: string }> = [
    { id: 'answer', label: 'Final answer' },
    { id: 'transcript', label: 'Full transcript' },
  ];

  const uid = `compare-${(compareCount += 1)}`;

  let columnIds = $state<string[]>([]);
  let viewMode = $state<ViewMode>('answer');
  let transcripts = $state<Record<string, PersistedMessage[]>>({});
  /** Per worker, the cursor of the page before the oldest row held; null when there is none. */
  let cursors = $state<Record<string, string | null>>({});
  let loadingIds = $state<Record<string, boolean>>({});
  let earlierLoading = $state<Record<string, boolean>>({});
  let earlierError = $state<Record<string, string>>({});
  let expandedRows = $state<Record<string, boolean>>({});
  /** The column whose Copy last ran, and how it went. */
  let copyResult = $state<{ id: string; ok: boolean } | null>(null);
  /** What the polite live region last announced. */
  let announcement = $state('');
  let panelEl = $state<HTMLDivElement | null>(null);

  /** The workers whose column is in view or just beside it. */
  let near = $state<Record<string, boolean>>({});

  /** How far each worker's transcript has been read. Not reactive on purpose. */
  interface ReadState {
    /** The worker's `progressOf` at the last read. */
    progress: string;
    at: number;
    busy: boolean;
    timer?: ReturnType<typeof setTimeout>;
  }
  const reads = new Map<string, ReadState>();
  /** Workers of the run that have been given a column, so one that was removed stays away. */
  const offered = new Set<string>();
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let lastRunScope = '';

  $effect(() => {
    const scope = `${agentId}\0${sessionId}`;
    if (lastRunScope && lastRunScope !== scope) {
      expandedRows = {};
    }
    lastRunScope = scope;
  });

  const groups = $derived(groupCompareWorkers(workers, runIds));

  // Columns open on the whole run and keep their places; a worker that joins the run later
  // is added at the end. A worker that leaves the roster loses its column, and the view
  // never drops below two columns while two workers exist.
  $effect(() => {
    const kept = columnIds.filter((id) => workers.some((w) => w.subagentId === id));
    const joined = groups.run.map((w) => w.subagentId).filter((id) => !offered.has(id));
    for (const id of joined) offered.add(id);
    const next =
      columnIds.length === 0
        ? pickCompareColumns(groups, firstId)
        : fillCompareColumns(groups, [...kept, ...joined.filter((id) => !kept.includes(id))]);
    if (next.length !== columnIds.length || next.some((id, i) => id !== columnIds[i])) {
      columnIds = next;
    }
  });

  const columns = $derived(
    columnIds
      .map((id) => workers.find((w) => w.subagentId === id))
      .filter((w): w is SubagentState => w !== undefined),
  );
  const pickerOptions = $derived(
    [...groups.run, ...groups.others].map((w, index) => ({
      id: w.subagentId,
      group:
        groups.others.length === 0
          ? undefined
          : index < groups.run.length
            ? 'This run'
            : groups.hasLater
              ? 'Other runs in this chat'
              : 'Earlier in this chat',
      label: compareWorkerLabel(w, secondTick.now),
      title: subagentTitle(w),
      model: w.model,
      provider: w.provider,
      status: compareStatus(w),
    })),
  );
  const addableId = $derived(nextCompareWorker(groups, columnIds));
  const canRemove = $derived(columnIds.length > COMPARE_MIN_COLUMNS);

  /** Show `id` in column `index`; a worker another column shows trades places with it. */
  function setColumn(index: number, id: string) {
    const next = [...columnIds];
    const other = next.indexOf(id);
    if (other >= 0 && other !== index) next[other] = next[index];
    next[index] = id;
    columnIds = next;
  }

  function addColumn() {
    if (addableId) columnIds = [...columnIds, addableId];
  }

  function removeColumn(index: number) {
    if (canRemove) columnIds = columnIds.filter((_, i) => i !== index);
  }

  function readTranscript(subagentId: string, cursor: string | null = null) {
    const read = api?.getTranscript ?? getSubagentTranscript;
    return read(agentId, sessionId, subagentId, COMPARE_TRANSCRIPT_PAGE, cursor);
  }

  const scrollerOf = (subagentId: string) =>
    panelEl?.querySelector<HTMLElement>(
      `[data-compare-worker="${CSS.escape(subagentId)}"] [data-compare-scroll]`,
    ) ?? null;

  function scrollToEnd(subagentId: string) {
    const scroller = scrollerOf(subagentId);
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }

  /** Read the newest page of a worker's transcript, keeping any earlier rows already held. */
  async function loadTranscript(subagentId: string) {
    loadingIds = { ...loadingIds, [subagentId]: true };
    try {
      const res = await readTranscript(subagentId);
      if (res.available) {
        const held = transcripts[subagentId] ?? [];
        const scroller = scrollerOf(subagentId);
        const running = columns.some((w) => w.subagentId === subagentId && isSubagentActive(w.status));
        // A transcript that is being written is followed until the reader scrolls up.
        const follow =
          viewMode === 'transcript' &&
          (held.length > 0 ? !!scroller && isNearStreamEnd(scroller) : running);
        // The rows this page has slid past are kept. A page that does not join up with them
        // replaces them, cursor included, so there is never a gap in between.
        const leftBehind = transcriptRowsLeftBehind(held, res.messages);
        transcripts = { ...transcripts, [subagentId]: [...(leftBehind ?? []), ...res.messages] };
        if (!leftBehind) cursors = { ...cursors, [subagentId]: res.nextCursor ?? null };
        if (follow) {
          await tick();
          scrollToEnd(subagentId);
        }
      }
    } catch {
      // The column falls back to the worker's summary.
    } finally {
      loadingIds = { ...loadingIds, [subagentId]: false };
    }
  }

  /** Changes when a worker has something new to read. A finished one is read once more. */
  function progressOf(worker: SubagentState): string {
    return isSubagentActive(worker.status)
      ? `working ${worker.toolCount} ${worker.updatedAt}`
      : 'finished';
  }

  /** Read a worker that has moved on since its last read, a running one not too often. */
  async function catchUp(subagentId: string) {
    const worker = columns.find((w) => w.subagentId === subagentId);
    if (!worker || !near[subagentId]) return;
    let read = reads.get(subagentId);
    if (!read) {
      read = { progress: '', at: 0, busy: false };
      reads.set(subagentId, read);
    }
    clearTimeout(read.timer);
    const progress = progressOf(worker);
    if (read.busy || read.progress === progress) return;
    const wait = isSubagentActive(worker.status) ? read.at + COMPARE_REFRESH_GAP_MS - Date.now() : 0;
    if (wait > 0) {
      read.timer = setTimeout(() => void catchUp(subagentId), wait);
      return;
    }
    read.progress = progress;
    read.at = Date.now();
    read.busy = true;
    await loadTranscript(subagentId);
    read.busy = false;
    // The worker may have moved on, or finished, during the read.
    void catchUp(subagentId);
  }

  $effect(() => {
    if (!nativeSupported) return;
    for (const worker of columns) {
      if (!near[worker.subagentId]) continue;
      progressOf(worker);
      untrack(() => void catchUp(worker.subagentId));
    }
  });

  /** Tells whether a column is in view, or within a quarter of the view beside it. */
  function trackNear(node: HTMLElement, subagentId: string) {
    if (typeof IntersectionObserver === 'undefined') {
      near[subagentId] = true;
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => (near[subagentId] = entries[entries.length - 1].isIntersecting),
      { root: node.parentElement, rootMargin: '0px 25%' },
    );
    observer.observe(node);
    return {
      destroy() {
        observer.disconnect();
        near[subagentId] = false;
      },
    };
  }

  // The clock runs only while a running worker's timer is shown.
  const anyActive = $derived(columns.some((w) => isSubagentActive(w.status)));
  $effect(() => {
    if (anyActive) return holdSecondTick();
  });

  /**
   * Read the page before the oldest row a column holds and put it above the others. The
   * reader stays on the row they were reading: the scroll position moves by the height added.
   */
  async function loadEarlier(subagentId: string, scroller: HTMLElement | null) {
    const cursor = cursors[subagentId];
    if (!cursor || earlierLoading[subagentId]) return;
    earlierLoading = { ...earlierLoading, [subagentId]: true };
    earlierError = { ...earlierError, [subagentId]: '' };
    try {
      const res = await readTranscript(subagentId, cursor);
      if (!res.available) throw new Error('The transcript is not available');
      // A newer read has replaced the rows this page belongs before.
      if (cursors[subagentId] !== cursor) return;
      const fromEnd = scroller ? scroller.scrollHeight - scroller.scrollTop : 0;
      transcripts = {
        ...transcripts,
        [subagentId]: mergeTranscriptPages(res.messages, transcripts[subagentId] ?? []),
      };
      // A page that does not move the cursor has nothing before it.
      const next = res.nextCursor && res.nextCursor !== cursor ? res.nextCursor : null;
      cursors = { ...cursors, [subagentId]: next };
      await tick();
      if (scroller) {
        scroller.scrollTop = scroller.scrollHeight - fromEnd;
        // The button is gone once the start is reached; focus stays in the column.
        if (!next) scroller.focus();
      }
    } catch {
      earlierError = {
        ...earlierError,
        [subagentId]: 'Could not load earlier messages. Try again.',
      };
    } finally {
      earlierLoading = { ...earlierLoading, [subagentId]: false };
    }
  }

  function messageText(msg: PersistedMessage): string {
    if (typeof msg.display_content === 'string' && msg.display_content.trim().length > 0) {
      return msg.display_content;
    }
    return typeof msg.content === 'string' ? msg.content : '';
  }

  /** Cut `text` at the preview limit without splitting a UTF-16 surrogate pair. */
  function rowPreview(text: string): string {
    let end = COMPARE_ROW_PREVIEW_LIMIT;
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
    return `${text.slice(0, end)}…`;
  }

  function formatMessageSize(length: number): string {
    if (length >= 1024 * 1024) return `${(length / (1024 * 1024)).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(length / 1024))} KB`;
  }

  function rowKey(subagentId: string, msg: PersistedMessage, index: number): string {
    return `${subagentId}:${msg.id ?? `row-${index}`}`;
  }

  function toggleRow(key: string) {
    if (expandedRows[key]) {
      const next = { ...expandedRows };
      delete next[key];
      expandedRows = next;
    } else {
      expandedRows = { ...expandedRows, [key]: true };
    }
  }

  /** What the worker actually wrote: its last reply, or its summary. Null when neither exists. */
  function answerOf(worker: SubagentState): string | null {
    const msgs = transcripts[worker.subagentId];
    if (msgs && msgs.length > 0) {
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        if (msgs[i].role === 'assistant') {
          const text = messageText(msgs[i]).trim();
          if (text) return text;
        }
      }
    }
    return worker.summary?.trim() || null;
  }

  /** What a column says while its worker has written nothing. Never copied. */
  function placeholderOf(worker: SubagentState): string {
    return isSubagentActive(worker.status) ? 'Still working…' : 'No response text recorded.';
  }

  /** A column for assistive technology: its place and its worker's model. */
  function columnName(worker: SubagentState, index: number): string {
    return `column ${index + 1}, ${subagentModelName(worker)}`;
  }

  function reportCopy(id: string, ok: boolean, message: string) {
    copyResult = { id, ok };
    announcement = message;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copyResult = null;
      announcement = '';
    }, ok ? 1500 : 4000);
  }

  async function copyAnswer(worker: SubagentState, index: number) {
    const text = answerOf(worker);
    if (!text) return;
    const name = columnName(worker, index);
    try {
      await navigator.clipboard.writeText(text);
      reportCopy(worker.subagentId, true, `Copied the answer of ${name}.`);
    } catch {
      reportCopy(
        worker.subagentId,
        false,
        `Could not copy the answer of ${name}. The clipboard is not available.`,
      );
    }
  }

  function selectView(mode: ViewMode, focus = false) {
    if (mode !== viewMode && viewMode === 'transcript' && Object.keys(expandedRows).length > 0) {
      expandedRows = {};
    }
    viewMode = mode;
    // A running worker's transcript opens on its newest row.
    if (mode === 'transcript') {
      void tick().then(() => {
        for (const worker of columns) if (isSubagentActive(worker.status)) scrollToEnd(worker.subagentId);
      });
    }
    if (focus) panelEl?.querySelector<HTMLElement>(`[data-compare-tab="${mode}"]`)?.focus();
  }

  /** Left, Right, Home and End move between the two views; the view follows the focus. */
  function handleTabKeydown(e: KeyboardEvent) {
    const at = VIEW_TABS.findIndex((tab) => tab.id === viewMode);
    let next: number;
    switch (e.key) {
      case 'ArrowRight':
        next = (at + 1) % VIEW_TABS.length;
        break;
      case 'ArrowLeft':
        next = (at - 1 + VIEW_TABS.length) % VIEW_TABS.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = VIEW_TABS.length - 1;
        break;
      default:
        return;
    }
    e.preventDefault();
    selectView(VIEW_TABS[next].id, true);
  }

  /** Everything in the dialog that Tab stops on, in order. */
  function focusable(): HTMLElement[] {
    if (!panelEl) return [];
    return Array.from(
      panelEl.querySelectorAll<HTMLElement>(
        'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]',
      ),
    ).filter((el) => el !== panelEl && el.tabIndex >= 0);
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key !== 'Escape' && e.key !== 'Tab') return;
    const active = document.activeElement;
    const inside = !!panelEl && active instanceof Node && panelEl.contains(active);
    // Focus is in something opened above the dialog (a menu, an image viewer): its keys.
    if (!inside && active && active !== document.body) return;

    if (e.key === 'Escape') {
      if (e.defaultPrevented) return;
      e.preventDefault();
      onClose();
      return;
    }

    const items = focusable();
    if (items.length === 0) {
      e.preventDefault();
      panelEl?.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && (!inside || active === first || active === panelEl)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (!inside || active === last)) {
      e.preventDefault();
      first.focus();
    }
  }

  onMount(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelEl?.focus();
    window.addEventListener('keydown', handleKeydown);
    return () => {
      window.removeEventListener('keydown', handleKeydown);
      clearTimeout(copyTimer);
      near = {};
      for (const read of reads.values()) clearTimeout(read.timer);
      if (opener && opener !== document.body && opener.isConnected) opener.focus();
    };
  });
</script>

<div
  class="iris-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4"
  data-subagent-compare-modal
>
  <div
    bind:this={panelEl}
    class="iris-float iris-compare-dialog relative flex h-[82vh] w-full flex-col overflow-hidden outline-none {columns.length >
    2
      ? 'max-w-[min(96vw,120rem)]'
      : 'max-w-6xl'}"
    role="dialog"
    aria-modal="true"
    aria-labelledby="{uid}-title"
    tabindex="-1"
    data-compare-dialog
  >
    <!-- Header -->
    <div class="iris-compare-top flex flex-wrap items-center justify-between gap-2 px-4 py-3">
      <div class="flex items-center gap-2.5">
        <h2 id="{uid}-title" class="text-sm font-semibold iris-ink">Compare workers</h2>
        <div class="iris-pill inline-flex p-0.5 text-scaled-[11px]" role="tablist" aria-label="Compare view mode">
          {#each VIEW_TABS as tab (tab.id)}
            <button
              type="button"
              role="tab"
              id="{uid}-tab-{tab.id}"
              aria-selected={viewMode === tab.id}
              aria-controls="{uid}-panel"
              tabindex={viewMode === tab.id ? 0 : -1}
              class="iris-focus-ring rounded px-2 py-0.5 {viewMode === tab.id
                ? 'iris-row-selected iris-ink'
                : 'iris-muted'}"
              data-compare-tab={tab.id}
              onclick={() => selectView(tab.id)}
              onkeydown={handleTabKeydown}
            >
              {tab.label}
            </button>
          {/each}
        </div>
      </div>
      <div class="flex items-center gap-2">
        {#if workers.length > COMPARE_MIN_COLUMNS}
          <span class="text-scaled-[11px] iris-dim" data-compare-count>
            {compareCountLabel(groups)}
          </span>
          <button
            type="button"
            class="iris-control iris-focus-ring px-2.5 py-1 text-xs disabled:opacity-50"
            disabled={!addableId}
            title={addableId ? 'Add a column for another worker' : 'Every worker is already shown'}
            data-compare-add
            onclick={addColumn}
          >
            Add worker
          </button>
        {/if}
        <button
          type="button"
          class="iris-control iris-focus-ring px-2.5 py-1 text-xs"
          aria-label="Close compare view"
          data-compare-close
          onclick={onClose}
        >
          Close
        </button>
      </div>
    </div>

    <!-- One column per compared worker; the row scrolls sideways when they do not fit. -->
    <div
      id="{uid}-panel"
      class="flex min-h-0 flex-1 snap-x overflow-x-auto"
      role="tabpanel"
      aria-labelledby="{uid}-tab-{viewMode}"
      data-compare-grid
    >
      {#each columns as worker, index (worker.subagentId)}
        {@const id = worker.subagentId}
        {@const msgs = transcripts[id] ?? []}
        {@const inTok = formatCompactTokens(worker.inputTokens)}
        {@const outTok = formatCompactTokens(worker.outputTokens)}
        {@const status = compareStatus(worker)}
        {@const tint = modelTint(worker.model, { provider: worker.provider })}
        {@const answer = answerOf(worker)}
        {@const active = isSubagentActive(worker.status)}
        {@const partial = !active && nativeSupported && msgs.length === 0 && loadingIds[id] !== false}
        {@const name = columnName(worker, index)}
        {@const copied = copyResult?.id === id ? copyResult.ok : null}
        <div
          class="iris-compare-column flex min-h-0 min-w-0 snap-start flex-col"
          use:trackNear={id}
          data-compare-pane={index}
          data-compare-worker={id}
        >
          <!-- The column's identity, in the tint of its worker's model. -->
          <div
            class="iris-compare-head"
            style={modelTintStyle(tint)}
            data-compare-head
            data-model-tint={tint.id}
          >
            <div class="flex min-w-0 items-center gap-2">
              <ModelLogo
                model={worker.model}
                provider={worker.provider}
                size={16}
                working={status.pulsing}
                decorative
              />
              <span
                class="iris-compare-model min-w-0 flex-1 truncate text-scaled-[12.5px]"
                title={worker.model ? modelTooltip(worker.model) : undefined}
                data-model-id={worker.model ?? undefined}
              >
                {subagentModelName(worker)}
              </span>
              <span
                class="iris-compare-status text-scaled-[11px] {status.tone === 'muted'
                  ? 'iris-compare-status-muted'
                  : `iris-tint-${status.tone}`}"
                data-compare-status={status.state}
                data-status-tone={status.tone}
              >
                <SubagentStatusDot tone={status.tone} pulsing={status.pulsing} />
                {status.label}
              </span>
              <button
                type="button"
                class="iris-control iris-focus-ring shrink-0 px-2 py-1 text-scaled-[11px] disabled:cursor-default disabled:opacity-45 {copied ===
                false
                  ? 'iris-compare-copy-failed'
                  : ''}"
                disabled={!answer || partial}
                aria-label="Copy the answer of {name}"
                title={!answer || partial
                  ? 'Nothing to copy yet'
                  : copied === false
                    ? 'The clipboard is not available'
                    : 'Copy this answer'}
                data-compare-copy
                data-copy-state={copied === null ? 'idle' : copied ? 'copied' : 'failed'}
                onclick={() => void copyAnswer(worker, index)}
              >
                {copied === null ? 'Copy' : copied ? 'Copied' : 'Copy failed'}
              </button>
              {#if canRemove}
                <button
                  type="button"
                  class="iris-control iris-focus-ring shrink-0 px-2 py-1 text-scaled-[11px]"
                  aria-label="Remove column {index + 1}"
                  title="Remove this column"
                  data-compare-remove
                  onclick={() => removeColumn(index)}
                >
                  ✕
                </button>
              {/if}
            </div>
            <SubagentComparePicker
              options={pickerOptions}
              selectedId={id}
              label="Worker in column {index + 1}"
              onSelect={(next) => setColumn(index, next)}
            />
            <div class="flex flex-wrap items-center gap-1.5 text-scaled-[10.5px]" data-compare-metrics>
              <span class="iris-compare-chip" title="Time taken">
                <span class="sr-only">Time taken:</span>
                {formatSubagentDuration(worker, secondTick.now)}
              </span>
              {#if worker.toolCount > 0}
                <span class="iris-compare-chip" title="Tool calls">
                  {worker.toolCount}
                  <span class="iris-compare-chip-unit">tool{worker.toolCount === 1 ? '' : 's'}</span>
                </span>
              {/if}
              {#if inTok || outTok}
                <span class="iris-compare-chip" title="Tokens read and written">
                  {inTok ?? '0'}
                  <span class="iris-compare-chip-unit">in</span>
                  <span class="iris-compare-chip-sep" aria-hidden="true">·</span>
                  {outTok ?? '0'}
                  <span class="iris-compare-chip-unit">out</span>
                </span>
              {/if}
            </div>
          </div>

          <!-- A scrolling region takes focus so the keyboard can scroll it. -->
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div
            class="iris-focus-ring min-h-0 flex-1 overflow-y-auto px-4 py-3 text-xs leading-relaxed iris-ink"
            role="group"
            tabindex="0"
            aria-label="{viewMode === 'answer' ? 'Answer' : 'Transcript'} of {name}"
            data-compare-scroll
          >
            {#if loadingIds[id] && !answer && !active}
              <p class="iris-dim">Loading response…</p>
            {:else if viewMode === 'answer'}
              <div class="min-w-0 break-words" data-compare-answer={index}>
                {#if active}
                  {#if near[id]}
                    <SubagentCompareLive {worker} messages={msgs} complete={!cursors[id]} />
                  {/if}
                  {#if answer}
                    <p class="mt-4 mb-1 text-scaled-[11px] iris-dim">Latest message</p>
                  {/if}
                {/if}
                {#if answer}
                  <ReplyMarkdown text={answer} {agentId} {cwd} {onPreview} />
                  {#if partial}
                    <p class="mt-2 iris-dim" role="status" data-compare-partial>Loading the full answer…</p>
                  {/if}
                {:else if !active}
                  <p class="iris-dim" data-compare-empty>{placeholderOf(worker)}</p>
                {/if}
              </div>
            {:else if msgs.length === 0}
              <div class="whitespace-pre-wrap break-words iris-muted">
                {answer ?? placeholderOf(worker)}
              </div>
            {:else}
              <div class="space-y-2.5">
                {#if cursors[id]}
                  <div class="flex flex-col items-center gap-1">
                    <button
                      type="button"
                      class="iris-control iris-focus-ring px-2.5 py-1 text-scaled-[11px] disabled:opacity-50"
                      disabled={earlierLoading[id]}
                      aria-label="Load earlier messages of {name}"
                      data-compare-earlier
                      onclick={(e) =>
                        void loadEarlier(
                          id,
                          e.currentTarget.closest<HTMLElement>('[data-compare-scroll]'),
                        )}
                    >
                      {earlierLoading[id] ? 'Loading…' : 'Load earlier'}
                    </button>
                    {#if earlierError[id]}
                      <p class="iris-compare-error text-scaled-[11px]" role="alert" data-compare-earlier-error>
                        {earlierError[id]}
                      </p>
                    {/if}
                  </div>
                {/if}
                {#each msgs as msg, i (msg.id ?? `row-${i}`)}
                  {@const text = messageText(msg)}
                  {#if text}
                    {@const oversized = text.length > COMPARE_ROW_PREVIEW_LIMIT}
                    {@const key = oversized ? rowKey(id, msg, i) : ''}
                    {@const expanded = oversized && !!expandedRows[key]}
                    <div class="iris-card-subtle rounded-lg p-2.5" data-compare-row>
                      <div class="mb-1 text-scaled-[10px] font-semibold uppercase tracking-wider iris-dim">
                        {msg.role}
                      </div>
                      <div class="whitespace-pre-wrap break-words" data-compare-row-body>{oversized && !expanded
                          ? rowPreview(text)
                          : text}</div>
                      {#if oversized}
                        <button
                          type="button"
                          class="iris-control iris-focus-ring mt-2 px-2 py-0.5 text-scaled-[11px]"
                          aria-expanded={expanded}
                          data-compare-row-toggle
                          onclick={() => toggleRow(key)}
                        >
                          {expanded ? 'Collapse' : `Show full message (${formatMessageSize(text.length)})`}
                        </button>
                      {/if}
                    </div>
                  {/if}
                {/each}
              </div>
            {/if}
          </div>
        </div>
      {/each}
    </div>

    <!-- What Copy did, for assistive technology; the button shows the same to the eye. -->
    <div class="sr-only" role="status" aria-live="polite" data-compare-live>{announcement}</div>
  </div>
</div>

<style>
  /* The dialog's own header: a soft sheen over the glass, then a hairline. */
  .iris-compare-top {
    background: linear-gradient(180deg, var(--glass-wash-hover), transparent);
    border-bottom: 1px solid var(--glass-hairline);
    box-shadow: inset 0 1px 0 var(--glass-sheen);
  }

  /* Up to four columns share the row. With more, each keeps a quarter of it and the row
     scrolls; where a quarter is too narrow to read, fewer are in view. */
  .iris-compare-column {
    flex: 1 0 max(min(18rem, 85vw), 25%);
  }
  .iris-compare-column + .iris-compare-column {
    border-left: 1px solid var(--glass-hairline);
  }

  /* A column header: an accent bar, a wash and a hairline glow, all in the model's tint. */
  .iris-compare-head {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 7px;
    padding: 11px 14px 10px;
    background: linear-gradient(180deg, var(--model-tint-bg) 0%, transparent 130%);
    box-shadow:
      inset 0 -1px 0 var(--model-tint-edge),
      0 6px 14px -12px var(--model-tint-glow);
  }
  .iris-compare-head::before {
    content: '';
    position: absolute;
    inset: 0 0 auto;
    height: 2px;
    background: var(--model-tint-halo);
    box-shadow: 0 0 10px var(--model-tint-glow);
    opacity: 0.9;
    pointer-events: none;
  }
  .iris-compare-model {
    color: var(--model-tint-ink);
    font-weight: 600;
  }

  /* The status pill: a tinted wash, a dot and the words. */
  .iris-compare-status {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 5px;
    padding: 1px 8px 1px 7px;
    border-radius: 999px;
    font-weight: 500;
    line-height: 1.5;
    white-space: nowrap;
  }
  .iris-compare-status-muted {
    background: var(--glass-wash);
    box-shadow: inset 0 0 0 1px var(--glass-hairline-strong);
    color: var(--text-muted);
  }

  /* The run's figures: light chips, a step above the column's surface. */
  .iris-compare-chip {
    display: inline-flex;
    align-items: baseline;
    gap: 3px;
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--glass-wash);
    box-shadow:
      inset 0 0 0 1px var(--glass-hairline-strong),
      inset 0 1px 0 var(--glass-edge);
    color: var(--ink);
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
    line-height: 1.5;
    white-space: nowrap;
  }
  .iris-compare-chip-unit,
  .iris-compare-chip-sep {
    color: var(--text-dim);
  }

  [data-compare-scroll] {
    contain: layout style;
  }

  [data-compare-row] {
    content-visibility: auto;
    contain-intrinsic-block-size: auto 120px;
  }

  .iris-compare-copy-failed,
  .iris-compare-error {
    color: var(--err-ink);
  }

  @media (forced-colors: active) {
    .iris-compare-head::before {
      background: CanvasText;
    }
  }
</style>
