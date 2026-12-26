<!--
  The sidebar's non-blocking banner for agents whose session list could not be loaded,
  with a Retry button that shows the attempt while it runs.
-->
<script lang="ts" module>
  /**
   * Shortest time the retrying state stays visible. A refused connection can answer within
   * a few milliseconds, which would otherwise look as if the click did nothing.
   */
  export const MIN_RETRYING_MS = 400;
</script>

<script lang="ts">
  import { onDestroy } from 'svelte';
  import type { AgentFetchError } from '../types';

  interface Props {
    errors: AgentFetchError[];
    /** Start a reconnect attempt. The retrying state lasts until the returned promise settles. */
    onRetry: () => void | Promise<void>;
  }

  let { errors, onRetry }: Props = $props();

  let retrying = $state(false);
  let destroyed = false;

  onDestroy(() => {
    destroyed = true;
  });

  async function retry() {
    if (retrying) return;
    retrying = true;
    const minimum = new Promise<void>((resolve) => setTimeout(resolve, MIN_RETRYING_MS));
    try {
      await onRetry();
    } catch {
      // The caller reports its own failure; the button only has to become usable again.
    }
    await minimum;
    if (!destroyed) retrying = false;
  }
</script>

{#if errors.length > 0}
  <div class="iris-tint-warn shrink-0 px-2.5 py-1 text-scaled-[11px]" data-phone-ui>
    <div class="flex items-center justify-between gap-2">
      <span class="truncate">
        {errors.length} offline ({errors.map((e) => e.agentName).join(', ')})
      </span>
      <button
        type="button"
        class="inline-flex shrink-0 items-center gap-1 {retrying
          ? 'cursor-default'
          : 'underline hover:opacity-80'}"
        disabled={retrying}
        aria-busy={retrying}
        data-retrying={retrying}
        onclick={retry}
      >
        {#if retrying}
          <span class="retry-spinner" aria-hidden="true"></span>
          Retrying…
        {:else}
          Retry
        {/if}
      </button>
    </div>
  </div>
{/if}

<style>
  .retry-spinner {
    width: 0.8em;
    height: 0.8em;
    border: 1.5px solid color-mix(in srgb, currentColor 30%, transparent);
    border-top-color: currentColor;
    border-radius: 9999px;
    animation: retry-spin 0.9s linear infinite;
  }

  @keyframes retry-spin {
    to {
      transform: rotate(360deg);
    }
  }

  /* A still dot instead of a spinner; the label already says what is happening. */
  @media (prefers-reduced-motion: reduce) {
    .retry-spinner {
      width: 0.5em;
      height: 0.5em;
      border: 0;
      background: currentColor;
      animation: none;
    }
  }
</style>
