<script lang="ts">
  import { modelDisplayName } from '../modelDisplay';
  import { fullFallbackReason, shortFallbackReason } from '../modelNotices';
  import { effortText, parseReasoningEffort } from '../reasoningEffort';
  import type { ModelNotice, NoticeModel } from '../types';
  import ModelLabel from './ModelLabel.svelte';

  /**
   * The line under a turn that used another model:
   * - `routed`: a temporary tool route (e.g., computer use) ran during the turn. Quiet.
   * - `switched`: one or more models could not answer and a fallback did. A warning-tinted
   *   pill, so the switch is seen while the turn runs and afterwards.
   * - `exhausted`: every model tried could not answer. The same warning pill.
   * It sits outside the activity list, so folding activity never hides it.
   */
  interface Props {
    notice: ModelNotice;
  }

  let { notice }: Props = $props();

  const routed = $derived(notice.kind === 'routed');
  const exhausted = $derived(notice.kind === 'exhausted');
  /** The models that could not answer: all of them when the turn failed. */
  const failed = $derived(routed ? [] : exhausted ? notice.tried : notice.tried.slice(0, -1));
  const used = $derived<NoticeModel | null>(
    exhausted ? null : (notice.tried[notice.tried.length - 1] ?? null),
  );
  /** Shown in the line; the whole reason is in the tooltip. */
  const shortReason = $derived(routed ? null : shortFallbackReason(notice.reason));
  const fullReason = $derived(routed ? null : fullFallbackReason(notice.reason));

  const routedEffort = $derived.by(() => {
    const raw = notice.effort?.trim();
    if (!raw) return null;
    const parsed = parseReasoningEffort(raw);
    return parsed ? effortText(parsed).name : raw;
  });

  const routePurpose = $derived.by(() => {
    const raw = (notice.route ?? '').trim();
    if (!raw || raw === 'computer_use') return 'computer use';
    return raw.replace(/[_-]+/g, ' ');
  });

  function name(m: NoticeModel): string {
    return modelDisplayName(m.model, { provider: m.provider });
  }

  /** The whole line as one sentence, for screen readers. */
  const spoken = $derived.by(() => {
    if (routed) {
      const modelName = used ? name(used) : 'another model';
      const effortPart = routedEffort ? ` (${routedEffort})` : '';
      return `Used ${modelName}${effortPart} for ${routePurpose}.`;
    }
    const names = failed.map(name).join(', ');
    const why = shortReason ? ` (${shortReason})` : '';
    if (exhausted) return `No model could answer this turn. Tried, in order: ${names}${why}.`;
    const usedName = used ? name(used) : 'another model';
    if (!names) return `Fell back to ${usedName}${why}.`;
    return `Fell back to ${usedName}. ${names} couldn't respond${why}.`;
  });

  const tooltip = $derived.by(() => {
    if (routed) return undefined;
    return fullReason ? `${spoken}\nReason: ${fullReason}` : spoken;
  });
</script>

{#if routed}
  <div
    class="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 px-1 text-scaled-[11px] iris-muted"
    role="note"
    aria-label={spoken}
    data-model-notice={notice.kind}
  >
    <span aria-hidden="true" class="iris-dim">↪</span>
    <span>Used</span>
    {#if used}
      <span class="inline-flex items-center iris-text" data-model-notice-used>
        <ModelLabel model={used.model} provider={used.provider} size="dense" />
      </span>
    {/if}
    {#if routedEffort}
      <span class="iris-dim" data-model-notice-effort>({routedEffort})</span>
    {/if}
    <span>for {routePurpose}</span>
  </div>
{:else}
  <div
    class="model-fallback-notice flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-scaled-[12px]"
    role="note"
    aria-label={spoken}
    title={tooltip}
    data-model-notice={notice.kind}
  >
    <svg
      class="model-fallback-icon shrink-0"
      viewBox="0 0 16 16"
      width="13"
      height="13"
      aria-hidden="true"
      data-model-notice-icon
    >
      <path
        d="M8 1.5 15 14H1L8 1.5Z"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linejoin="round"
      />
      <path d="M8 6v4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
      <circle cx="8" cy="12" r="0.9" fill="currentColor" />
    </svg>
    {#if exhausted}
      <span class="model-fallback-lead">No model could answer this turn.</span>
      <span>Tried, in order:</span>
      {#each failed as m, i (i)}
        <span class="inline-flex items-center model-fallback-model" data-model-notice-tried>
          <ModelLabel model={m.model} provider={m.provider} size="dense" />{#if i < failed.length - 1}<span aria-hidden="true">,</span>{/if}
        </span>
      {/each}
      {#if shortReason}<span class="model-fallback-reason" data-model-notice-reason>({shortReason})</span>{/if}
    {:else}
      <span class="model-fallback-lead">Fell back to</span>
      {#if used}
        <span class="inline-flex items-center model-fallback-model" data-model-notice-used>
          <ModelLabel model={used.model} provider={used.provider} size="dense" />
        </span>
      {:else}
        <span class="model-fallback-model">another model</span>
      {/if}
      {#if failed.length > 0}
        <span aria-hidden="true" class="model-fallback-reason">—</span>
        {#each failed as m, i (i)}
          <span class="inline-flex items-center model-fallback-model" data-model-notice-failed>
            <ModelLabel model={m.model} provider={m.provider} size="dense" />{#if i < failed.length - 1}<span aria-hidden="true">,</span>{/if}
          </span>
        {/each}
        <span>couldn't respond</span>
      {/if}
      {#if shortReason}<span class="model-fallback-reason" data-model-notice-reason>({shortReason})</span>{/if}
    {/if}
  </div>
{/if}

<style>
  .model-fallback-notice {
    width: fit-content;
    max-width: 100%;
    padding: 0.25rem 0.6rem 0.25rem 0.5rem;
    border-radius: 0.5rem;
    border-left: 3px solid var(--warn-edge);
    background: var(--warn-soft);
    color: var(--warn-ink);
    line-height: 1.35;
  }
  .model-fallback-icon {
    color: var(--warn);
  }
  .model-fallback-lead {
    font-weight: 600;
  }
  .model-fallback-model {
    color: var(--text);
  }
  .model-fallback-reason {
    opacity: 0.85;
  }
</style>
