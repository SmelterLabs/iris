<script lang="ts">
  import { onMount, type Snippet } from 'svelte';
  import { viewport } from '../compactViewport.svelte';
  import { portal } from '../menuKeys';

  /** The box above an item of the status bar. On a phone it takes the foot of the screen. */
  interface Props {
    id: string;
    anchor: HTMLElement;
    title: string;
    label?: string;
    /** Stay open whatever is pressed, because something is going on in it. */
    locked?: boolean;
    /** Take an Escape for something inside; true when it was used. */
    onEscape?: () => boolean;
    onClose: (restoreFocus: boolean) => void;
    panel?: HTMLDivElement;
    children: Snippet;
  }
  let {
    id, anchor, title, label = title, locked = false, onEscape, onClose, panel = $bindable(), children,
  }: Props = $props();

  let placement = $state({ right: 8, bottom: 32, width: 320, maxHeight: 240 });

  function reposition() {
    if (viewport.compact) {
      placement = { width: window.innerWidth - 16, right: 8, bottom: 8, maxHeight: window.innerHeight - 16 };
      return;
    }
    const rect = anchor.getBoundingClientRect();
    const width = Math.max(1, Math.min(340, window.innerWidth - 16));
    placement = {
      width,
      right: Math.max(8, Math.min(window.innerWidth - rect.right, window.innerWidth - width - 8)),
      bottom: window.innerHeight - rect.top + 6,
      maxHeight: Math.max(1, rect.top - 14),
    };
  }

  $effect(() => {
    void anchor;
    reposition();
  });

  onMount(() => {
    panel?.focus();
    const outside = (event: PointerEvent) => {
      if (locked) return;
      if (event.target instanceof Node && !anchor.contains(event.target) && !panel?.contains(event.target)) {
        onClose(false);
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (!onEscape?.() && !locked) onClose(true);
    };
    window.addEventListener('resize', reposition);
    window.addEventListener('keydown', escape, true);
    document.addEventListener('pointerdown', outside, true);
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(reposition) : null;
    if (anchor.parentElement) observer?.observe(anchor.parentElement);
    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('keydown', escape, true);
      document.removeEventListener('pointerdown', outside, true);
      observer?.disconnect();
    };
  });
</script>

<div
  {id}
  bind:this={panel}
  use:portal
  role="dialog"
  aria-label={label}
  tabindex="-1"
  data-phone-ui
  class="iris-float status-bar-panel fixed z-[60] text-xs iris-text"
  style="right: {placement.right}px; bottom: {placement.bottom}px; width: {placement.width}px; max-height: {placement.maxHeight}px;"
>
  <div class="flex items-center justify-between gap-2">
    <h2 class="min-w-0 font-medium iris-ink [overflow-wrap:anywhere]">{title}</h2>
    <button type="button" class="iris-wash-hover iris-focus-ring rounded px-2 py-1 iris-muted" onclick={() => onClose(true)}>Close</button>
  </div>
  {@render children()}
</div>

<style>
  .status-bar-panel { padding: 0.65rem 0.8rem; overflow-y: auto; }
</style>
