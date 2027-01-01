<script lang="ts">
  import { onDestroy, untrack, type Snippet } from 'svelte';
  import {
    MAIN_PANE_MIN_WIDTH,
    SIDEBAR_DEFAULT_WIDTH,
    SIDEBAR_KEYBOARD_STEP,
    SIDEBAR_MIN_WIDTH,
    clampSidebarWidth,
    sidebarMaxWidthFor,
  } from '../sidebarLayout';
  import { viewport } from '../compactViewport.svelte';

  interface Props {
    /** Saved width in pixels. The width shown is this value clamped to the window. */
    width: number;
    collapsed: boolean;
    /**
     * Slide over the workspace instead of taking a place in it: in a compact window (see
     * `compactViewport.svelte.ts`), and where the open workspace rail leaves no room for it.
     */
    drawer?: boolean;
    /** Whether the drawer is out. */
    mobileDrawerOpen?: boolean;
    /** Width the panes beside the sidebar need; the sidebar cannot be made wider than that. */
    mainWidth?: number;
    onCloseMobileDrawer?: () => void;
    /** Shown under the sidebar in a compact window only: what the top bar has no room for there. */
    drawerFooter?: Snippet;
    /** Called once when a drag, key press or reset settles on a new width. */
    onWidthChange: (width: number) => void;
    children: Snippet;
  }

  let {
    width,
    collapsed,
    drawer = viewport.compact,
    mobileDrawerOpen = false,
    mainWidth = MAIN_PANE_MIN_WIDTH,
    onCloseMobileDrawer,
    drawerFooter,
    onWidthChange,
    children,
  }: Props = $props();

  let viewportWidth = $state(0);
  // Width while a drag is in progress; null when the saved width applies.
  let dragWidth = $state<number | null>(null);

  const maxWidth = $derived(sidebarMaxWidthFor(viewportWidth, mainWidth));
  const shownWidth = $derived(dragWidth ?? clampSidebarWidth(width, viewportWidth, mainWidth));

  let drag: { pointerId: number; startX: number; startWidth: number; pending: number } | null =
    null;
  let frame = 0;

  function commit(next: number) {
    const clamped = clampSidebarWidth(next, viewportWidth, mainWidth);
    if (clamped !== width) onWidthChange(clamped);
  }

  function endDrag(save: boolean) {
    if (!drag) return;
    const finished = drag;
    drag = null;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    dragWidth = null;
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    if (save) commit(finished.pending);
  }

  function handlePointerDown(e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget as HTMLElement;
    handle.focus();
    // Capture keeps moves and the release coming even when the pointer leaves the handle.
    handle.setPointerCapture(e.pointerId);
    drag = { pointerId: e.pointerId, startX: e.clientX, startWidth: shownWidth, pending: shownWidth };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }

  function handlePointerMove(e: PointerEvent) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    drag.pending = clampSidebarWidth(
      drag.startWidth + e.clientX - drag.startX,
      viewportWidth,
      mainWidth,
    );
    // At most one width change, and so one layout of the main pane, per animation frame.
    if (!frame) {
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (drag) dragWidth = drag.pending;
      });
    }
  }

  function handlePointerUp(e: PointerEvent) {
    if (drag && e.pointerId === drag.pointerId) endDrag(true);
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape' && drag) {
      e.preventDefault();
      e.stopPropagation();
      endDrag(false);
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    let next: number;
    switch (e.key) {
      case 'ArrowLeft':
        next = shownWidth - SIDEBAR_KEYBOARD_STEP;
        break;
      case 'ArrowRight':
        next = shownWidth + SIDEBAR_KEYBOARD_STEP;
        break;
      case 'Home':
        next = SIDEBAR_MIN_WIDTH;
        break;
      case 'End':
        next = maxWidth;
        break;
      case 'Enter':
        next = SIDEBAR_DEFAULT_WIDTH;
        break;
      default:
        return;
    }
    e.preventDefault();
    commit(next);
  }

  /** Escape closes the drawer, unless a menu, a dialog or a field took the key. */
  function closeOnEscape(e: KeyboardEvent) {
    if (e.key !== 'Escape' || e.defaultPrevented || !drawer || !mobileDrawerOpen) return;
    if (document.querySelector('[role="menu"], [aria-modal="true"]')) return;
    onCloseMobileDrawer?.();
  }

  // The handle goes away with the docked sidebar, and with it the release that ends a drag.
  $effect(() => {
    if (drawer || collapsed) untrack(() => endDrag(false));
  });

  onDestroy(() => endDrag(false));
</script>

<svelte:window bind:innerWidth={viewportWidth} onkeydown={closeOnEscape} />

{#if drawer && mobileDrawerOpen}
  <button
    type="button"
    class="iris-modal-backdrop fixed inset-0 z-40"
    aria-label="Close sidebar"
    onclick={() => onCloseMobileDrawer?.()}
  ></button>
{/if}
<!-- One element for both forms, so the search text, the filters and the scroll position
     survive when the sidebar becomes a drawer and back. -->
<div
  class={drawer
    ? mobileDrawerOpen
      ? 'iris-float fixed inset-y-0 left-0 z-50 flex min-h-0 w-[min(86vw,340px)] max-w-full flex-col rounded-none pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]'
      : 'hidden'
    : collapsed
      ? 'hidden'
      : 'relative flex min-h-0 shrink-0'}
  style:width={drawer ? undefined : `${shownWidth}px`}
  data-sidebar-drawer={drawer ? '' : undefined}
>
  <div class="flex min-h-0 min-w-0 flex-1">
    {@render children()}
  </div>
  {#if viewport.compact}
    {@render drawerFooter?.()}
  {/if}
  {#if !drawer}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="iris-resize-handle {dragWidth !== null ? 'iris-resize-handle-active' : ''}"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      aria-valuemin={SIDEBAR_MIN_WIDTH}
      aria-valuemax={maxWidth}
      aria-valuenow={shownWidth}
      tabindex="0"
      title="Drag to resize · double-click to reset"
      onpointerdown={handlePointerDown}
      onpointermove={handlePointerMove}
      onpointerup={handlePointerUp}
      onpointercancel={() => endDrag(false)}
      onlostpointercapture={() => endDrag(true)}
      ondblclick={() => commit(SIDEBAR_DEFAULT_WIDTH)}
      onkeydown={handleKeydown}
    ></div>
  {/if}
</div>
