<script lang="ts">
  import { onMount } from 'svelte';
  import { getSubagentTranscript } from '../ipc';
  import { isSubagentActive, type SubagentState } from '../subagents';
  import {
    formatCompactTokens,
    formatSubagentDuration,
    subagentStatusLabel,
  } from '../subagentView';
  import type { PersistedMessage } from '../types';
  import ModelLabel from './ModelLabel.svelte';

  interface Props {
    agentId: string;
    sessionId: string;
    workers: SubagentState[];
    initialLeftId?: string | null;
    initialRightId?: string | null;
    nativeSupported: boolean;
    onClose: () => void;
  }

  let {
    agentId,
    sessionId,
    workers,
    initialLeftId = null,
    initialRightId = null,
    nativeSupported,
    onClose,
  }: Props = $props();

  function pickDefaultPair(list: SubagentState[]): [string, string] {
    const sorted = [...list].sort((a, b) => {
      const aDone = isSubagentActive(a.status) ? 1 : 0;
      const bDone = isSubagentActive(b.status) ? 1 : 0;
      return aDone - bDone;
    });
    const left = initialLeftId && list.some((w) => w.subagentId === initialLeftId)
      ? initialLeftId
      : (sorted[0]?.subagentId ?? '');
    const right =
      initialRightId &&
      initialRightId !== left &&
      list.some((w) => w.subagentId === initialRightId)
        ? initialRightId
        : (sorted.find((w) => w.subagentId !== left)?.subagentId ?? left);
    return [left, right];
  }

  let leftId = $state('');
  let rightId = $state('');
  let viewMode = $state<'answer' | 'transcript'>('answer');
  let mobileSide = $state<'left' | 'right'>('left');
  let transcripts = $state<Record<string, PersistedMessage[]>>({});
  let loadingIds = $state<Record<string, boolean>>({});
  let copiedSide = $state<'left' | 'right' | null>(null);

  $effect(() => {
    if (!leftId || !workers.some((w) => w.subagentId === leftId)) {
      const [l, r] = pickDefaultPair(workers);
      leftId = l;
      rightId = r;
    } else if (!rightId || !workers.some((w) => w.subagentId === rightId)) {
      rightId = workers.find((w) => w.subagentId !== leftId)?.subagentId ?? leftId;
    }
  });

  const leftWorker = $derived(workers.find((w) => w.subagentId === leftId) ?? null);
  const rightWorker = $derived(workers.find((w) => w.subagentId === rightId) ?? null);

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
    if (leftId) void loadTranscript(leftId);
    if (rightId && rightId !== leftId) void loadTranscript(rightId);
  });

  function messageText(msg: PersistedMessage): string {
    if (typeof msg.display_content === 'string' && msg.display_content.trim().length > 0) {
      return msg.display_content;
    }
    return typeof msg.content === 'string' ? msg.content : '';
  }

  function finalAnswerOf(worker: SubagentState | null): string {
    if (!worker) return '';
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

  async function copySide(side: 'left' | 'right', worker: SubagentState | null) {
    const text = finalAnswerOf(worker);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      copiedSide = side;
      setTimeout(() => {
        if (copiedSide === side) copiedSide = null;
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
  <div class="iris-card flex h-[82vh] w-full max-w-6xl flex-col overflow-hidden rounded-xl shadow-2xl">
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
      <button
        type="button"
        class="iris-control px-2.5 py-1 text-xs"
        aria-label="Close compare view"
        onclick={onClose}
      >
        Close
      </button>
    </div>

    <!-- Narrow viewport side switcher -->
    <div class="iris-hairline-b flex items-center gap-1 px-4 py-1.5 md:hidden">
      <button
        type="button"
        class="flex-1 rounded px-2 py-1 text-xs {mobileSide === 'left' ? 'iris-row-selected iris-ink' : 'iris-muted'}"
        onclick={() => (mobileSide = 'left')}
      >
        Left worker
      </button>
      <button
        type="button"
        class="flex-1 rounded px-2 py-1 text-xs {mobileSide === 'right' ? 'iris-row-selected iris-ink' : 'iris-muted'}"
        onclick={() => (mobileSide = 'right')}
      >
        Right worker
      </button>
    </div>

    <!-- Two-up grid -->
    <div class="grid min-h-0 flex-1 grid-cols-1 divide-y divide-[var(--iris-border)] md:grid-cols-2 md:divide-x md:divide-y-0">
      {#each [
        { side: 'left' as const, worker: leftWorker, selectedId: leftId, setId: (id: string) => (leftId = id) },
        { side: 'right' as const, worker: rightWorker, selectedId: rightId, setId: (id: string) => (rightId = id) },
      ] as pane (pane.side)}
        {@const hiddenOnMobile = mobileSide !== pane.side}
        {@const msgs = pane.worker ? transcripts[pane.worker.subagentId] ?? [] : []}
        {@const inTok = pane.worker ? formatCompactTokens(pane.worker.inputTokens) : null}
        {@const outTok = pane.worker ? formatCompactTokens(pane.worker.outputTokens) : null}
        <div
          class="min-h-0 flex-col {hiddenOnMobile ? 'hidden md:flex' : 'flex'}"
          data-compare-pane={pane.side}
        >
          <div class="iris-hairline-b flex flex-col gap-1.5 px-4 py-2.5">
            <div class="flex items-center gap-2">
              <select
                class="iris-control min-w-0 flex-1 rounded-lg px-2 py-1 text-xs"
                aria-label={pane.side === 'left' ? 'Left worker' : 'Right worker'}
                value={pane.selectedId}
                onchange={(e) => pane.setId((e.currentTarget as HTMLSelectElement).value)}
              >
                {#each workers as w (w.subagentId)}
                  <option value={w.subagentId}>
                    {w.goal}
                  </option>
                {/each}
              </select>
              <button
                type="button"
                class="iris-control shrink-0 px-2 py-1 text-scaled-[11px]"
                onclick={() => void copySide(pane.side, pane.worker)}
              >
                {copiedSide === pane.side ? 'Copied' : 'Copy'}
              </button>
            </div>
            {#if pane.worker}
              <div class="flex flex-wrap items-center gap-1.5 text-scaled-[11px] iris-muted">
                {#if pane.worker.model}
                  <span class="iris-pill px-1.5 py-0.5">
                    <ModelLabel
                      model={pane.worker.model}
                      provider={pane.worker.provider}
                      size="dense"
                    />
                  </span>
                {/if}
                <span>{subagentStatusLabel(pane.worker.status)}</span>
                <span class="font-mono">{formatSubagentDuration(pane.worker)}</span>
                {#if pane.worker.toolCount > 0}
                  <span>{pane.worker.toolCount} tool{pane.worker.toolCount === 1 ? '' : 's'}</span>
                {/if}
                {#if inTok || outTok}
                  <span class="font-mono">{inTok ?? '0'} in / {outTok ?? '0'} out</span>
                {/if}
              </div>
            {/if}
          </div>

          <div class="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-xs leading-relaxed iris-ink">
            {#if !pane.worker}
              <p class="iris-dim">Select a worker to inspect.</p>
            {:else if loadingIds[pane.worker.subagentId] && !pane.worker.summary}
              <p class="iris-dim">Loading response…</p>
            {:else if viewMode === 'answer'}
              <div class="whitespace-pre-wrap break-words" data-compare-answer={pane.side}>
                {finalAnswerOf(pane.worker)}
              </div>
            {:else if msgs.length === 0}
              <div class="whitespace-pre-wrap break-words iris-muted">
                {finalAnswerOf(pane.worker)}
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
