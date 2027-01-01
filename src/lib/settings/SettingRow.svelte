<script lang="ts">
  import type { Snippet } from 'svelte';

  /**
   * One labelled setting row inside a SettingGroup card: name and optional one-line
   * explanation on the left, its control at the right, and optional full-width detail below.
   */
  interface Props {
    label: string;
    description?: string;
    /** Id of the control, when it is a single form element the label should point at. */
    controlId?: string;
    /** Indented child row belonging to the setting immediately above it. */
    sub?: boolean;
    /** Visually dimmed when a parent toggle is off. */
    dimmed?: boolean;
    /** Optional full-width detail rendered below the row (warnings, status lines, lists). */
    below?: Snippet;
    class?: string;
    children?: Snippet;
    [key: string]: unknown;
  }

  let {
    label,
    description = '',
    controlId,
    sub = false,
    dimmed = false,
    below,
    class: className = '',
    children,
    ...rest
  }: Props = $props();
</script>

<div
  class="iris-setting-row {sub ? 'iris-setting-row-sub' : ''} {dimmed ? 'opacity-60' : ''} {className}"
  data-setting-row
  {...rest}
>
  <div class="iris-setting-row-text">
    {#if controlId}
      <label for={controlId} class="block text-scaled-[13px] font-medium iris-ink">{label}</label>
    {:else}
      <div class="text-scaled-[13px] font-medium iris-ink">{label}</div>
    {/if}
    {#if description}
      <p class="mt-0.5 text-xs leading-relaxed iris-muted">{description}</p>
    {/if}
  </div>
  {#if children}
    <div class="iris-setting-row-control">
      {@render children()}
    </div>
  {/if}
  {#if below}
    <div class="iris-setting-row-below">
      {@render below()}
    </div>
  {/if}
</div>
