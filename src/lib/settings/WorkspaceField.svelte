<script lang="ts">
  import type { Snippet } from 'svelte';

  /**
   * One labelled form field of the hosts, agents and projects forms. Below the control it shows
   * the field's validation error, else a warning, else a hint.
   */
  interface Props {
    label: string;
    /** Id of the control the label points at. The error text gets the id `<forId>-error`. */
    forId: string;
    error?: string | null;
    warning?: string | null;
    hint?: string;
    children: Snippet;
  }

  let { label, forId, error = null, warning = null, hint = '', children }: Props = $props();
</script>

<div class="min-w-0 space-y-1">
  <label for={forId} class="block text-scaled-[11px] font-medium iris-muted">{label}</label>
  {@render children()}
  {#if error}
    <p id="{forId}-error" class="text-scaled-[11px] leading-relaxed" style="color: var(--err-ink);" role="alert">
      {error}
    </p>
  {:else if warning}
    <p class="text-scaled-[11px] leading-relaxed" style="color: var(--warn-ink);">{warning}</p>
  {:else if hint}
    <p class="text-scaled-[11px] leading-relaxed iris-dim">{hint}</p>
  {/if}
</div>
