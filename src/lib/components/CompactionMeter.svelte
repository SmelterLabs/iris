<script lang="ts">
  import { compactionPercent, type Compaction } from '../compaction.svelte';
  import { holdSecondTick, secondTick } from '../secondTick.svelte';

  /** The strip on top of the message box while the session's context is being compacted. */
  let { compaction }: { compaction: Compaction } = $props();

  const percent = $derived(
    compaction.done ? 100 : compactionPercent(secondTick.now - compaction.startedAtMs, compaction.expectedMs),
  );

  $effect(() => {
    if (!compaction.done) return holdSecondTick();
  });
</script>

<div
  class="iris-compaction"
  data-compaction={compaction.done ? 'done' : 'running'}
  title={compaction.done
    ? undefined
    : 'Hermes is summarizing the earlier conversation to free up context. The percentage is an estimate from how long this usually takes.'}
>
  <span class="iris-compaction-fill" style:transform="scaleX({percent / 100})" aria-hidden="true"></span>
  {#if compaction.done}
    <svg class="iris-compaction-glyph" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="m3 8.5 3.2 3L13 4.5" />
    </svg>
  {:else}
    <span class="iris-compaction-glyph" aria-hidden="true">
      <span class="iris-activity-spinner" data-step-motion></span>
    </span>
  {/if}
  <span class="min-w-0 flex-1 truncate" role="status">
    {compaction.done ? 'Context compacted' : 'Compacting context'}
  </span>
  <span
    class="tabular-nums"
    role="progressbar"
    aria-label="Context compaction"
    aria-valuemin="0"
    aria-valuemax="100"
    aria-valuenow={percent}
  >
    {compaction.done ? '' : '~'}{percent}%
  </span>
</div>
