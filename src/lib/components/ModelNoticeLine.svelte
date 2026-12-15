<script lang="ts">
  import { modelDisplayName } from '../modelDisplay';
  import { effortText, parseReasoningEffort } from '../reasoningEffort';
  import type { ModelNotice, NoticeModel } from '../types';
  import ModelLabel from './ModelLabel.svelte';

  /**
   * One quiet line under a turn that used another model:
   * - `routed`: a temporary tool route (e.g., computer use) ran during the turn.
   * - `switched`: one or more models could not answer and a fallback did.
   * - `exhausted`: every model tried could not answer.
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
    const why = notice.reason ? ` (${notice.reason})` : '';
    if (exhausted) return `No model could answer this turn. Tried, in order: ${names}${why}.`;
    return `${names} could not answer${why}. This turn used ${used ? name(used) : 'another model'}.`;
  });
</script>

<div
  class="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 px-1 text-scaled-[11px] iris-muted"
  role="note"
  aria-label={spoken}
  data-model-notice={notice.kind}
>
  <span aria-hidden="true" class="iris-dim">↪</span>
  {#if routed}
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
  {:else if exhausted}
    <span>No model could answer this turn. Tried, in order:</span>
    {#each failed as m, i (i)}
      <span class="inline-flex items-center" data-model-notice-tried>
        <ModelLabel model={m.model} provider={m.provider} size="dense" />{#if i < failed.length - 1}<span aria-hidden="true">,</span>{/if}
      </span>
    {/each}
    {#if notice.reason}<span class="iris-dim">({notice.reason})</span>{/if}
  {:else}
    {#each failed as m, i (i)}
      <span class="inline-flex items-center" data-model-notice-failed>
        <ModelLabel model={m.model} provider={m.provider} size="dense" />{#if i < failed.length - 1}<span aria-hidden="true">,</span>{/if}
      </span>
    {/each}
    <span>could not answer{notice.reason ? ` (${notice.reason})` : ''}. This turn used</span>
    {#if used}
      <span class="inline-flex items-center iris-text" data-model-notice-used>
        <ModelLabel model={used.model} provider={used.provider} size="dense" />
      </span>
    {/if}
  {/if}
</div>
