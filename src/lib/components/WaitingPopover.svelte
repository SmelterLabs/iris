<script lang="ts">
  /** The surface the waiting list stands on over the current chat, under the amber count or Needs attention entry. */
  import { onMount, untrack, type Snippet } from 'svelte';
  import { portal } from '../menuKeys';

  interface Props {
    anchor?: HTMLElement | null;
    onClose: () => void;
    children: Snippet;
  }

  let { anchor = null, onClose, children }: Props = $props();

  const GAP = 8;
  const WIDTH = 520;

  interface PopoverPlace {
    left: number;
    top: number | null;
    bottom: number | null;
    width: number;
    maxHeight: string;
  }

  let panelEl = $state<HTMLElement | null>(null);
  let place = $state<PopoverPlace>(untrack(() => placeAt(anchor)));

  function placeAt(el: HTMLElement | null): PopoverPlace {
    const width = Math.min(WIDTH, window.innerWidth - 2 * GAP);
    if (!el || !el.isConnected) {
      const top = Math.max(GAP, Math.round(window.innerHeight * 0.1));
      const left = Math.max(GAP, Math.round((window.innerWidth - width) / 2));
      return { left, top, bottom: null, width, maxHeight: `calc(100dvh - ${top + GAP}px)` };
    }
    const box = el.getBoundingClientRect();
    const left = Math.max(GAP, Math.min(box.left, window.innerWidth - width - GAP));
    const roomBelow = window.innerHeight - box.bottom - 2 * GAP;
    const roomAbove = box.top - 2 * GAP;
    if (roomBelow < 240 && roomAbove > roomBelow) {
      const bottom = Math.max(GAP, Math.round(window.innerHeight - box.top + GAP));
      return {
        left,
        top: null,
        bottom,
        width,
        maxHeight: `${Math.max(180, Math.round(roomAbove))}px`,
      };
    }
    const top = Math.max(GAP, Math.round(box.bottom + GAP));
    return {
      left,
      top,
      bottom: null,
      width,
      maxHeight: `calc(100dvh - ${top + GAP}px)`,
    };
  }

  function move() {
    // The count is gone once nothing waits; when anchored to it, keep its place.
    if (!anchor || anchor.isConnected) place = placeAt(anchor);
  }

  onMount(() => {
    // The panel, not a button of it: a key pressed out of habit then answers nothing.
    panelEl?.focus();
    const press = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!panelEl?.contains(target) && (!anchor || !anchor.contains(target))) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      // Settings underneath stays open.
      e.preventDefault();
      e.stopPropagation();
      onClose();
      if (anchor?.isConnected) anchor.focus();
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
  style="left: {place.left}px; {place.top !== null ? `top: ${place.top}px;` : `bottom: ${place.bottom}px;`} width: {place.width}px; max-height: {place.maxHeight};"
  role="dialog"
  aria-label="Needs attention"
  tabindex="-1"
  data-waiting-popover
>
  {@render children()}
</div>
