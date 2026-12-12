<script lang="ts">
  import { onDestroy } from 'svelte';
  import { isSubagentActive, type SessionSubagentRoster, type SubagentState } from '../subagents';
  import {
    formatSubagentActivityLine,
    formatSubagentDuration,
    groupSubagentBatches,
    isApprovalBlockedSummary,
    subagentStatusLabel,
    subagentStatusTone,
    summarizeSubagentBatch,
    type SubagentTone,
  } from '../subagentView';
  import ModelLabel from './ModelLabel.svelte';
  import RightRailIcon from './RightRailIcon.svelte';

  interface Props {
    roster: SessionSubagentRoster;
    /** Open the right-rail Agents tab, optionally focused on one worker. */
    onInspect: (subagentId?: string) => void;
    /** Open the 2-up compare view for two workers in a batch. */
    onCompare?: (leftId?: string, rightId?: string) => void;
  }

  let { roster, onInspect, onCompare }: Props = $props();

  const batches = $derived(groupSubagentBatches(roster.items));
  const hasAnyActive = $derived(roster.items.some((item) => isSubagentActive(item.status)));

  // Manual collapse/expand overrides keyed by batch id. Without an override, a batch stays
  // expanded while any worker is active or needs attention, and collapses once all return cleanly.
  let openChoice = $state<Record<string, boolean>>({});

  let nowMs = $state(Date.now());
  let ticker: ReturnType<typeof setInterval> | null = null;

  $effect(() => {
    if (hasAnyActive) {
      nowMs = Date.now();
      if (!ticker) {
        ticker = setInterval(() => {
          nowMs = Date.now();
        }, 1000);
      }
    } else if (ticker) {
      clearInterval(ticker);
      ticker = null;
    }
  });

  onDestroy(() => {
    if (ticker) clearInterval(ticker);
  });

  function isBatchOpen(batchId: string, active: number, needsAttention: boolean): boolean {
    const explicit = openChoice[batchId];
    if (explicit !== undefined) return explicit;
    return active > 0 || needsAttention;
  }

  function toggleBatch(batchId: string, currentlyOpen: boolean) {
    openChoice = { ...openChoice, [batchId]: !currentlyOpen };
  }

  function dotClass(tone: SubagentTone, pulsing: boolean): string {
    const base =
      tone === 'info'
        ? 'bg-sky-400'
        : tone === 'ok'
          ? 'bg-emerald-400'
          : tone === 'err'
            ? 'bg-rose-400'
            : tone === 'warn'
              ? 'bg-amber-400'
              : 'bg-zinc-400';
    return pulsing ? `${base} animate-pulse` : base;
  }

  function toneTextClass(tone: SubagentTone): string {
    if (tone === 'err') return 'text-rose-400';
    if (tone === 'warn') return 'text-amber-400';
    if (tone === 'ok') return 'text-emerald-400';
    if (tone === 'info') return 'text-sky-400';
    return 'iris-dim';
  }
</script>

{#if batches.length > 0}
  <div class="space-y-2" data-subagent-groups>
    {#each batches as batch (batch.id)}
      {@const summary = summarizeSubagentBatch(batch.items)}
      {@const open = isBatchOpen(batch.id, summary.active, summary.needsAttention)}
      <section
        class="iris-card-subtle overflow-hidden rounded-xl border"
        style="border-color: {summary.needsAttention ? 'var(--iris-err-border, rgba(244,63,94,0.35))' : 'var(--glass-hairline-strong)'};"
        aria-label="Delegated sub-agents"
        data-subagent-batch={batch.id}
      >
        <div class="flex items-center justify-between gap-2 px-3 py-2">
          <button
            type="button"
            class="iris-focus-ring flex min-w-0 flex-1 items-center gap-2 rounded text-left"
            aria-expanded={open}
            onclick={() => toggleBatch(batch.id, open)}
          >
            <span
              class="inline-block h-2 w-2 shrink-0 rounded-full {dotClass(
                summary.needsAttention ? 'err' : summary.active > 0 ? 'info' : 'ok',
                summary.active > 0,
              )}"
              aria-hidden="true"
            ></span>
            <RightRailIcon name="agents" class="h-3.5 w-3.5 iris-dim" />
            <span class="truncate text-scaled-[11.5px] font-medium iris-ink">
              {summary.headline}
            </span>
            {#if summary.needsAttention}
              <span
                class="iris-tint-err shrink-0 rounded px-1.5 py-0.5 text-scaled-[10px] font-medium"
              >
                Needs attention
              </span>
            {/if}
            <span class="ml-auto shrink-0 text-scaled-[10px] iris-dim">
              {open ? 'Hide' : 'Show'}
            </span>
          </button>
          {#if batch.items.length >= 2 && onCompare}
            <button
              type="button"
              class="iris-control iris-focus-ring shrink-0 px-2 py-0.5 text-scaled-[10.5px]"
              title="Compare two workers side by side"
              data-compare-batch={batch.id}
              onclick={() => onCompare(batch.items[0]?.subagentId, batch.items[1]?.subagentId)}
            >
              Compare
            </button>
          {/if}
          <button
            type="button"
            class="iris-control iris-focus-ring shrink-0 px-2 py-0.5 text-scaled-[10.5px]"
            title="Open sub-agents in the right rail"
            onclick={() => onInspect(batch.items.length === 1 ? batch.items[0].subagentId : undefined)}
          >
            Inspect
          </button>
        </div>

        {#if open}
          <div class="iris-hairline-t divide-y" style="--tw-divide-opacity: 1;">
            {#each batch.items as worker (worker.subagentId)}
              {@const tone = subagentStatusTone(worker.status)}
              {@const active = isSubagentActive(worker.status)}
              {@const blocked = isApprovalBlockedSummary(worker.summary)}
              <button
                type="button"
                class="iris-wash-hover iris-focus-ring flex w-full flex-col gap-1 px-3 py-2 text-left transition-colors"
                data-subagent-row={worker.subagentId}
                onclick={() => onInspect(worker.subagentId)}
              >
                <div class="flex items-center gap-2">
                  <span
                    class="inline-block h-1.5 w-1.5 shrink-0 rounded-full {dotClass(tone, active)}"
                    aria-hidden="true"
                  ></span>
                  <span class="min-w-0 flex-1 truncate text-scaled-[12px] font-medium iris-ink">
                    {worker.goal}
                  </span>
                  {#if worker.model}
                    <span
                      class="iris-pill shrink-0 px-1.5 py-0.5 text-scaled-[10px] iris-muted"
                      data-subagent-model
                    >
                      <ModelLabel model={worker.model} provider={worker.provider} size="dense" />
                    </span>
                  {/if}
                  <span class="shrink-0 text-scaled-[10.5px] font-medium {toneTextClass(tone)}">
                    {subagentStatusLabel(worker.status)}
                  </span>
                  <span class="shrink-0 font-mono text-scaled-[10px] iris-dim">
                    {formatSubagentDuration(worker, nowMs)}
                  </span>
                </div>
                <div class="flex items-center justify-between gap-2 pl-3.5 text-scaled-[11px]">
                  <span
                    class="min-w-0 flex-1 truncate {blocked || worker.status === 'failed' ? 'text-rose-400' : 'iris-muted'}"
                  >
                    {formatSubagentActivityLine(worker)}
                  </span>
                  {#if worker.toolCount > 0}
                    <span class="shrink-0 font-mono text-scaled-[10px] iris-dim">
                      {worker.toolCount} {worker.toolCount === 1 ? 'tool' : 'tools'}
                    </span>
                  {/if}
                </div>
              </button>
            {/each}
          </div>
        {/if}

        {#if !roster.supported}
          <div class="iris-hairline-t px-3 py-1.5 text-scaled-[10.5px] iris-dim">
            Read-only over legacy HTTP API. Switch this host to the native session connection for live tails, transcripts, steer, and stop.
          </div>
        {/if}
      </section>
    {/each}
  </div>
{/if}
