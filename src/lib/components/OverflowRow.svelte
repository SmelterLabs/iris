<script lang="ts">
  /**
   * One row of items that scrolls sideways when they do not fit: a slim scrollbar while the
   * pointer or the focus is on the row, a fade and an arrow button on each edge that hides
   * items, and a vertical mouse wheel that scrolls the row. The height of the row is the
   * same whether or not anything is hidden. Decisions live in `overflowRow.ts`.
   */
  import { tick, untrack, type Snippet } from 'svelte';
  import {
    arrowScrollTarget,
    overflowEdges,
    revealScrollTarget,
    wheelScrollTarget,
    type OverflowEdges,
  } from '../overflowRow';

  interface Props {
    /** Accessible name of the row. */
    label: string;
    /**
     * When this value changes, the item marked `data-overflow-current` is scrolled into
     * view. Pass whatever identifies the current item.
     */
    revealKey?: unknown;
    /** Keep the items vertically centred in the row, for a row that sits in a centred bar. */
    centered?: boolean;
    class?: string;
    children: Snippet;
  }

  let { label, revealKey = null, centered = false, class: klass = '', children }: Props = $props();

  /** Room kept between a revealed item and the edge, so it clears the fade and the arrow. */
  const REVEAL_MARGIN_PX = 28;

  let scroller = $state<HTMLDivElement | null>(null);
  let content = $state<HTMLDivElement | null>(null);
  let edges = $state<OverflowEdges>({ left: false, right: false });

  function measure() {
    if (!scroller) return;
    const next = overflowEdges(scroller);
    if (next.left !== edges.left || next.right !== edges.right) edges = next;
  }

  function prefersReducedMotion(): boolean {
    return (
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  }

  function scrollRowTo(left: number, smooth: boolean) {
    if (!scroller) return;
    if (smooth && !prefersReducedMotion() && typeof scroller.scrollTo === 'function') {
      scroller.scrollTo({ left, behavior: 'smooth' });
    } else {
      scroller.scrollLeft = left;
    }
    measure();
  }

  function stepRow(direction: -1 | 1) {
    if (scroller) scrollRowTo(arrowScrollTarget(direction, scroller), true);
  }

  // The wheel listener must be able to cancel the event, so it is added by hand as a
  // non-passive listener. An event the row does not use is left untouched and scrolls
  // whatever is around the row.
  $effect(() => {
    const el = scroller;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const target = wheelScrollTarget(e, el);
      if (target === null) return;
      e.preventDefault();
      el.scrollLeft = target;
      measure();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  });

  // The edges change when the row is resized and when items are added or removed.
  $effect(() => {
    if (!scroller || !content) return;
    // Measuring reads the current edges; that must not make this effect run again.
    untrack(measure);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    observer.observe(content);
    return () => observer.disconnect();
  });

  let revealedOnce = false;
  $effect(() => {
    void revealKey;
    const smooth = revealedOnce;
    revealedOnce = true;
    void tick().then(() => {
      const el = scroller;
      const item = el?.querySelector<HTMLElement>('[data-overflow-current]');
      if (!el || !item) return;
      const rowBox = el.getBoundingClientRect();
      const itemBox = item.getBoundingClientRect();
      const target = revealScrollTarget(
        el,
        { start: itemBox.left - rowBox.left + el.scrollLeft, size: itemBox.width },
        REVEAL_MARGIN_PX,
      );
      if (target !== el.scrollLeft) scrollRowTo(target, smooth);
    });
  });
</script>

{#snippet arrow(direction: -1 | 1)}
  <!-- Reached with the pointer only: with the keyboard, focus moving to an item brings it
       into view. -->
  <button
    type="button"
    tabindex="-1"
    class="iris-overflow-arrow"
    data-side={direction < 0 ? 'left' : 'right'}
    aria-label={direction < 0 ? 'Scroll left' : 'Scroll right'}
    title={direction < 0 ? 'Scroll left' : 'Scroll right'}
    onclick={() => stepRow(direction)}
  >
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
      <path
        d={direction < 0 ? 'M9.75 4 5.75 8l4 4' : 'M6.25 4l4 4-4 4'}
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  </button>
{/snippet}

<div
  class="iris-overflow-row {klass}"
  data-centered={centered ? 'true' : undefined}
  data-overflow-left={edges.left ? 'true' : undefined}
  data-overflow-right={edges.right ? 'true' : undefined}
>
  <div
    bind:this={scroller}
    class="iris-overflow-scroller"
    role="group"
    aria-label={label}
    onscroll={measure}
  >
    <div bind:this={content} class="iris-overflow-content">
      {@render children()}
    </div>
  </div>
  {#if edges.left}{@render arrow(-1)}{/if}
  {#if edges.right}{@render arrow(1)}{/if}
</div>
