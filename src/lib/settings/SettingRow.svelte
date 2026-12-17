<script lang="ts">
  import type { Snippet } from 'svelte';

  /** One labelled setting: name and help text on the left, its control on the right. */
  interface Props {
    label: string;
    description?: string;
    /** Id of the control, when it is a single form element the label should point at. */
    controlId?: string;
    children: Snippet;
  }

  let { label, description = '', controlId, children }: Props = $props();
</script>

<div class="iris-card flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-3.5">
  <div class="min-w-[12rem] flex-1">
    {#if controlId}
      <label for={controlId} class="text-[13px] font-medium iris-ink">{label}</label>
    {:else}
      <div class="text-[13px] font-medium iris-ink">{label}</div>
    {/if}
    {#if description}
      <p class="mt-0.5 text-xs leading-relaxed iris-muted">{description}</p>
    {/if}
  </div>
  <div class="flex min-w-0 max-w-full shrink-0 flex-wrap items-center gap-1.5">
    {@render children()}
  </div>
</div>
