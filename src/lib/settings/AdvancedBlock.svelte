<script lang="ts">
  import type { Snippet } from 'svelte';
  import SidebarIcon from '../components/SidebarIcon.svelte';

  /**
   * Collapsible Advanced block, closed by default. Uses a native `<details>` element so
   * keyboard toggling (Enter / Space) and screen-reader state work natively, and Settings
   * search can automatically open it when a matching setting lives inside.
   */
  interface Props {
    /** Heading shown on the disclosure bar. Defaults to "Advanced". */
    label?: string;
    /** Optional quiet summary text at the right of the disclosure bar. */
    summary?: string;
    /** Whether the block starts open. Defaults to false (closed). */
    open?: boolean;
    class?: string;
    children: Snippet;
    [key: string]: unknown;
  }

  let {
    label = 'Advanced',
    summary = '',
    open = $bindable(false),
    class: className = '',
    children,
    ...rest
  }: Props = $props();
</script>

<details class="iris-card iris-setting-advanced {className}" bind:open data-setting-advanced {...rest}>
  <summary class="iris-setting-advanced-summary">
    <SidebarIcon name="chevron" size={13} class="iris-setting-advanced-chevron" />
    <span>{label}</span>
    {#if summary}
      <span class="ml-auto text-xs font-normal iris-dim">{summary}</span>
    {/if}
  </summary>
  <div class="iris-setting-advanced-body">
    {@render children()}
  </div>
</details>
