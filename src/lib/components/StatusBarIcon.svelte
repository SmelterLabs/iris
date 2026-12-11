<script lang="ts">
  import type { SegmentIcon } from '../statusBar';

  /**
   * Inline 12px icons for status bar segments; they take the segment's text color.
   *
   * `ring` is a circle whose outline is drawn from 12 o'clock, clockwise, for `meter` percent of
   * the way round, over a faint full circle. A null `meter` leaves the faint circle alone.
   */
  let { name, meter = null }: { name: SegmentIcon; meter?: number | null } = $props();

  /** A share above zero is drawn at least this long, so 1% is told apart from an empty ring. */
  const MIN_ARC = 4;
  const arc = $derived(meter === null || meter <= 0 ? 0 : Math.min(100, Math.max(MIN_ARC, meter)));
</script>

<svg
  viewBox="0 0 16 16"
  class="h-3 w-3 shrink-0"
  fill="none"
  stroke="currentColor"
  stroke-width="1.4"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  {#if name === 'ring'}
    <circle class="iris-status-ring-track" cx="8" cy="8" r="6" stroke-width="2.4" />
    <circle
      class="iris-status-ring-arc"
      cx="8"
      cy="8"
      r="6"
      stroke-width="2.4"
      stroke-linecap="butt"
      pathLength="100"
      stroke-dasharray="{arc} 100"
      transform="rotate(-90 8 8)"
    />
  {:else if name === 'flame'}
    <path d="M8 14c2.6 0 4.5-1.8 4.5-4.3 0-2-1.2-3.2-2.3-4.4-.3 1.3-1 2-1.9 2.3C8.6 5.5 8 3.5 6.3 2c.2 2.2-2.8 3.9-2.8 7.3C3.5 12 5.4 14 8 14Z" />
  {:else if name === 'snowflake'}
    <path d="M8 2v12M2.8 5l10.4 6M13.2 5 2.8 11" />
    <path d="m6.5 3 1.5 1.5L9.5 3M6.5 13 8 11.5 9.5 13" />
  {:else if name === 'cache'}
    <ellipse cx="8" cy="4.5" rx="5" ry="2" />
    <path d="M3 4.5v7c0 1.1 2.2 2 5 2s5-.9 5-2v-7" />
    <path d="M3 8c0 1.1 2.2 2 5 2s5-.9 5-2" />
  {:else if name === 'bolt'}
    <path d="M9 2 3.5 9H8l-1 5 5.5-7H8l1-5Z" />
  {:else if name === 'update'}
    <path d="M8 13V3" />
    <path d="M4 7l4-4 4 4" />
    <path d="M3.5 14h9" />
  {:else if name === 'behind'}
    <circle cx="4.5" cy="4" r="1.6" />
    <circle cx="4.5" cy="12" r="1.6" />
    <circle cx="11.5" cy="8" r="1.6" />
    <path d="M4.5 5.6v4.8M6 4.5c3 0 5.5 1 5.5 1.9" />
  {/if}
</svg>
