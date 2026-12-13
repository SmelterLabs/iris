<script lang="ts">
  import { onMount } from 'svelte';
  import { getSubagentTranscript } from '../ipc';
  import { isSubagentActive, type SubagentState } from '../subagents';
  import {
    formatCompactTokens,
    formatSubagentDuration,
    subagentStatusLabel,
    subagentTitle,
  } from '../subagentView';
  import {
    COMPARE_MIN_COLUMNS,
    compareWorkerLabel,
    nextCompareWorker,
    pickCompareColumns,
  } from '../subagentCompare';
  import type { PersistedMessage } from '../types';
  import type { PreviewSubject } from './AttachmentPreviewDialog.svelte';
  import ModelLabel from './ModelLabel.svelte';
  import ReplyMarkdown from './ReplyMarkdown.svelte';
  import SubagentComparePicker from './SubagentComparePicker.svelte';

  interface Props {
    agentId: string;
    sessionId: string;
    workers: SubagentState[];
    /** The worker the first column opens on. */
    initialLeftId?: string | null;
    /** The worker the second column opens on. */
    initialRightId?: string | null;
    nativeSupported: boolean;
    onClose: () => void;
    /** Opens an image of a final answer at full size, when the host has a viewer for it. */
    onPreview?: (subject: PreviewSubject) => void;
  }

  let {
    agentId,
    sessionId,
    workers,
    initialLeftId = null,
    initialRightId = null,
    nativeSupported,
    onClose,
    onPreview = () => {},
  }: Props = $props();

  let columnIds = $state<string[]>([]);
  let viewMode = $state<'answer' | 'transcript'>('answer');
  let transcripts = $state<Record<string, PersistedMessage[]>>({});
  let loadingIds = $state<Record<string, boolean>>({});
  let copiedId = $state<string | null>(null);

  // Columns open on the requested workers first, then the rest of the roster. A worker
  // that leaves the roster loses its column, and the view never drops below two columns
  // while two workers exist.
  $effect(() => {
    const kept = columnIds.filter((id) => workers.some((w) => w.subagentId === id));
    const next =
      columnIds.length === 0
        ? pickCompareColumns(workers, [initialLeftId, initialRightId])
        : kept.length < COMPARE_MIN_COLUMNS
          ? pickCompareColumns(workers, kept, COMPARE_MIN_COLUMNS)
          : kept;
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
    workers.map((w) => ({
      id: w.subagentId,
      label: compareWorkerLabel(w),
      title: subagentTitle(w),
    })),
  );
  const addableId = $derived(nextCompareWorker(workers, columnIds));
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

  async function loadTranscript(subagentId: string) {
    if (!nativeSupported || !subagentId || transcripts[subagentId] || loadingIds[subagentId]) return;
    loadingIds = { ...loadingIds, [subagentId]: true };
    try {
      const res = await getSubagentTranscript(agentId, sessionId, subagentId, 200);
      if (res.available) {
        transcripts = { ...transcripts, [subagentId]: res.messages };
      }
    } catch {
      // Fall back to worker.summary cleanly
    } finally {
      loadingIds = { ...loadingIds, [subagentId]: false };
    }
  }

  $effect(() => {
    for (const id of columnIds) void loadTranscript(id);
  });

  function messageText(msg: PersistedMessage): string {
    if (typeof msg.display_content === 'string' && msg.display_content.trim().length > 0) {
      return msg.display_content;
    }
    return typeof msg.content === 'string' ? msg.content : '';
  }

  function finalAnswerOf(worker: SubagentState): string {
    const msgs = transcripts[worker.subagentId];
    if (msgs && msgs.length > 0) {
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        if (msgs[i].role === 'assistant') {
          const text = messageText(msgs[i]).trim();
          if (text) return text;
        }
      }
    }
    return worker.summary?.trim() || (isSubagentActive(worker.status) ? 'Still working…' : 'No response text recorded.');
  }

  async function copyAnswer(worker: SubagentState) {
    const text = finalAnswerOf(worker);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      const id = worker.subagentId;
      copiedId = id;
      setTimeout(() => {
        if (copiedId === id) copiedId = null;
      }, 1500);
    } catch {
      // Ignore clipboard failures
    }
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  }

  onMount(() => {
    window.addEventListener('keydown', handleKeydown);
    return () => window.removeEventListener('keydown', handleKeydown);
  });
</script>

<div
  class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
  role="dialog"
  aria-modal="true"
  aria-label="Compare sub-agent responses"
  data-subagent-compare-modal
>
  <div
    class="iris-card flex h-[82vh] w-full flex-col overflow-hidden rounded-xl shadow-2xl {columns.length > 2
      ? 'max-w-[min(96vw,120rem)]'
      : 'max-w-6xl'}"
  >
    <!-- Header -->
    <div class="iris-hairline-b flex flex-wrap items-center justify-between gap-2 px-4 py-3">
      <div class="flex items-center gap-2.5">
        <h2 class="text-sm font-semibold iris-ink">Compare workers</h2>
        <div class="iris-pill inline-flex p-0.5 text-scaled-[11px]" role="tablist" aria-label="Compare view mode">
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'answer'}
            class="rounded px-2 py-0.5 {viewMode === 'answer' ? 'iris-row-selected iris-ink' : 'iris-muted'}"
            onclick={() => (viewMode = 'answer')}
          >
            Final answer
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'transcript'}
            class="rounded px-2 py-0.5 {viewMode === 'transcript' ? 'iris-row-selected iris-ink' : 'iris-muted'}"
            onclick={() => (viewMode = 'transcript')}
          >
            Full transcript
          </button>
        </div>
      </div>
      <div class="flex items-center gap-2">
        {#if workers.length > COMPARE_MIN_COLUMNS}
          <span class="text-scaled-[11px] iris-dim" data-compare-count>
            {columns.length} of {workers.length} workers
          </span>
          <button
            type="button"
            class="iris-control px-2.5 py-1 text-xs disabled:opacity-50"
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
          class="iris-control px-2.5 py-1 text-xs"
          aria-label="Close compare view"
          onclick={onClose}
        >
          Close
        </button>
      </div>
    </div>

    <!-- One column per compared worker; the row scrolls sideways when they do not fit. -->
    <div
      class="flex min-h-0 flex-1 snap-x divide-x divide-[var(--iris-border)] overflow-x-auto"
      data-compare-grid
    >
      {#each columns as worker, index (worker.subagentId)}
        {@const msgs = transcripts[worker.subagentId] ?? []}
        {@const inTok = formatCompactTokens(worker.inputTokens)}
        {@const outTok = formatCompactTokens(worker.outputTokens)}
        <div
          class="flex min-h-0 min-w-[min(18rem,85vw)] flex-1 basis-0 snap-start flex-col"
          data-compare-pane={index}
          data-compare-worker={worker.subagentId}
        >
          <div class="iris-hairline-b flex flex-col gap-1.5 px-4 py-2.5">
            <div class="flex min-w-0 items-center gap-2">
              <SubagentComparePicker
                options={pickerOptions}
                selectedId={worker.subagentId}
                label="Worker in column {index + 1}"
                onSelect={(id) => setColumn(index, id)}
              />
              <button
                type="button"
                class="iris-control shrink-0 px-2 py-1 text-scaled-[11px]"
                onclick={() => void copyAnswer(worker)}
              >
                {copiedId === worker.subagentId ? 'Copied' : 'Copy'}
              </button>
              {#if canRemove}
                <button
                  type="button"
                  class="iris-control shrink-0 px-2 py-1 text-scaled-[11px]"
                  aria-label="Remove column {index + 1}"
                  title="Remove this column"
                  data-compare-remove
                  onclick={() => removeColumn(index)}
                >
                  ✕
                </button>
              {/if}
            </div>
            <div class="flex flex-wrap items-center gap-1.5 text-scaled-[11px] iris-muted">
              {#if worker.model}
                <span class="iris-pill px-1.5 py-0.5">
                  <ModelLabel model={worker.model} provider={worker.provider} size="dense" />
                </span>
              {/if}
              <span>{subagentStatusLabel(worker.status)}</span>
              <span class="font-mono">{formatSubagentDuration(worker)}</span>
              {#if worker.toolCount > 0}
                <span>{worker.toolCount} tool{worker.toolCount === 1 ? '' : 's'}</span>
              {/if}
              {#if inTok || outTok}
                <span class="font-mono">{inTok ?? '0'} in / {outTok ?? '0'} out</span>
              {/if}
            </div>
          </div>

          <div class="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-xs leading-relaxed iris-ink">
            {#if loadingIds[worker.subagentId] && !worker.summary}
              <p class="iris-dim">Loading response…</p>
            {:else if viewMode === 'answer'}
              <div class="min-w-0 break-words" data-compare-answer={index}>
                <ReplyMarkdown text={finalAnswerOf(worker)} {agentId} {onPreview} />
              </div>
            {:else if msgs.length === 0}
              <div class="whitespace-pre-wrap break-words iris-muted">
                {finalAnswerOf(worker)}
              </div>
            {:else}
              <div class="space-y-2.5">
                {#each msgs as msg, i (i)}
                  {@const text = messageText(msg)}
                  {#if text}
                    <div class="iris-card-subtle rounded-lg p-2.5">
                      <div class="mb-1 text-scaled-[10px] font-semibold uppercase tracking-wider iris-dim">
                        {msg.role}
                      </div>
                      <div class="whitespace-pre-wrap break-words">{text}</div>
                    </div>
                  {/if}
                {/each}
              </div>
            {/if}
          </div>
        </div>
      {/each}
    </div>
  </div>
</div>
