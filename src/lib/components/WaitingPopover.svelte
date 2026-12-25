<script lang="ts">
  /** The surface the waiting list stands on over the current chat, under the amber count. */
  import { onMount, untrack, type Snippet } from 'svelte';
  import { portal } from '../menuKeys';

  interface Props {
    anchor: HTMLElement;
    onClose: () => void;
    children: Snippet;
  }

  let { anchor, onClose, children }: Props = $props();

  const GAP = 8;
  const WIDTH = 520;

  let panelEl = $state<HTMLElement | null>(null);
  let place = $state(untrack(() => placeAt(anchor)));

  function placeAt(el: HTMLElement) {
    const box = el.getBoundingClientRect();
    const width = Math.min(WIDTH, window.innerWidth - 2 * GAP);
    return { left: Math.max(GAP, Math.min(box.left, window.innerWidth - width - GAP)), top: box.bottom + GAP, width };
  }

  function move() {
    // The count is gone once nothing waits; the list then stays where it was.
    if (anchor.isConnected) place = placeAt(anchor);
  }

  onMount(() => {
    // The panel, not a button of it: a key pressed out of habit then answers nothing.
    panelEl?.focus();
    const press = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!panelEl?.contains(target) && !anchor.contains(target)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      // Settings underneath stays open.
      e.preventDefault();
      e.stopPropagation();
      onClose();
      if (anchor.isConnected) anchor.focus();
    };
    window.addEventListener('pointerdown', press, true);
    window.addEventListener('keydown', key, true);
    return () => {
      window.removeEventListener('pointerdown', press, true);
      window.removeEventListener('keydown', key, true);
    };
  });
</script>

<svelte:window onresize={move} />

<div
  use:portal
  bind:this={panelEl}
  class="iris-float fixed z-50 overflow-y-auto overscroll-contain focus:outline-none"
  style="left: {place.left}px; top: {place.top}px; width: {place.width}px; max-height: calc(100dvh - {place.top + GAP}px);"
  role="dialog"
  aria-label="Waiting for you"
  tabindex="-1"
  data-waiting-popover
>
  {@render children()}
</div>
