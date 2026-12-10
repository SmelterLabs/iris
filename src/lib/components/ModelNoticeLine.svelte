<script lang="ts">
  import { modelDisplayName } from '../modelDisplay';
  import type { ModelNotice, NoticeModel } from '../types';
  import ModelLabel from './ModelLabel.svelte';

  /**
   * One quiet line under a turn that did not run on the model it started on: which models
   * could not answer and which one did, or every model that was tried when none did. It sits
   * outside the activity list, so folding activity never hides it.
   */
  interface Props {
    notice: ModelNotice;
  }

  let { notice }: Props = $props();

  const exhausted = $derived(notice.kind === 'exhausted');
  /** The models that could not answer: all of them when the turn failed. */
  const failed = $derived(exhausted ? notice.tried : notice.tried.slice(0, -1));
  const used = $derived<NoticeModel | null>(
    exhausted ? null : (notice.tried[notice.tried.length - 1] ?? null),
  );

  function name(m: NoticeModel): string {
    return modelDisplayName(m.model, { provider: m.provider });
  }

  /** The whole line as one sentence, for screen readers. */
  const spoken = $derived.by(() => {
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
  {#if exhausted}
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
