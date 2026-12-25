<script lang="ts">
  import { formatMessageUsageLabel } from '../messageTime';

  /** The optional compact Usage pill at the end of a reply (`Usage 77.4k tok`). */
  interface Props {
    /** Per-turn token total; null or non-positive hides the pill. */
    tokens: number | null;
    /** Invoked when the user clicks the pill to inspect context and usage details. */
    onOpen?: (() => void) | null;
  }

  let { tokens, onOpen = null }: Props = $props();
  const usageLabel = $derived(formatMessageUsageLabel(tokens));
</script>

{#if usageLabel}
  <div class="iris-msg-footer" data-message-footer>
    <button
      type="button"
      class="iris-msg-usage iris-focus-ring iris-wash-hover"
      data-message-usage
      title="View context and usage details"
      aria-label="{usageLabel}. View context and usage details"
      onclick={() => onOpen?.()}
    >
      <svg
        width="12"
        height="12"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M3 13V9M8 13V3M13 13V6" />
      </svg>
      <span>{usageLabel}</span>
    </button>
  </div>
{/if}
