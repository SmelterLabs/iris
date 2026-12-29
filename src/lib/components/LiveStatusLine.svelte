<script lang="ts">
  import { formatElapsed, type LiveStatus } from '../transcript';

  /**
   * The one status line of a running turn: state word, what is happening right now, and
   * the elapsed time. It owns the only timer of the activity stream (lines have none).
   * The timer is hidden from assistive technology; state changes are announced once by
   * the transcript's live region instead.
   */
  interface Props {
    status: LiveStatus;
    startedAtMs: number;
    /** Whether the lines above are listed; `null` when there is nothing to open. */
    open: boolean | null;
    onToggle?: () => void;
  }

  let { status, startedAtMs, open, onToggle }: Props = $props();

  let now = $state(Date.now());

  $effect(() => {
    now = Date.now();
    const timer = setInterval(() => {
      now = Date.now();
    }, 1000);
    return () => clearInterval(timer);
  });

  const elapsed = $derived(formatElapsed(Math.max(0, (now - startedAtMs) / 1000)));
</script>

{#snippet content()}
  <span class="iris-activity-glyph" aria-hidden="true">
    {#if status.needsInput}
      <span class="iris-activity-wait"></span>
    {:else}
      <span class="iris-activity-spinner" data-step-motion></span>
    {/if}
  </span>
  <span class="iris-activity-status-label {status.needsInput ? 'iris-activity-attention' : ''}">
    {status.label}
  </span>
  <span class="iris-activity-summary">{status.detail}</span>
  <span class="iris-activity-duration" aria-hidden="true">{elapsed}</span>
{/snippet}

{#if open === null || !onToggle}
  <div class="iris-activity-line iris-activity-status" data-live-status>
    {@render content()}
  </div>
{:else}
  <button
    type="button"
    class="iris-activity-line iris-activity-status iris-activity-button"
    data-live-status
    aria-expanded={open}
    title={open ? 'Hide activity' : 'Show activity'}
    onclick={onToggle}
  >
    {@render content()}
  </button>
{/if}
