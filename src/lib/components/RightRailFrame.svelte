<script lang="ts">
  import { onDestroy, untrack, type Component } from 'svelte';
  import {
    RIGHT_RAIL_DEFAULT_WIDTH,
    RIGHT_RAIL_KEYBOARD_STEP,
    RIGHT_RAIL_MIN_WIDTH,
    RIGHT_RAIL_TABS,
    adjacentRightRailTab,
    clampRightRailWidth,
    nextRightRailPreset,
    rightRailIsOverlay,
    rightRailMaxWidthFor,
    rightRailOverlap,
    rightRailPresetWidth,
    rightRailShowsLabels,
    type RightRailTabId,
  } from '../rightRail';
  import {
    RIGHT_RAIL_TAB_BODIES,
    type RightRailContext,
    type RightRailTabBodies,
    type RightRailTabProps,
  } from '../rightRailTabs';
  import { menuTarget, type MenuEntry } from '../contextMenu.svelte';
  import { railTabActions, railTabMenuItems } from '../contextMenus/rightRail';
  import RightRailIcon from './RightRailIcon.svelte';

  /**
   * The right rail: a resizable pane on the right of the chat with a tab strip on top.
   *
   * It owns the pane width, the drag handle on its left edge, the tab strip, the width
   * preset and the close button. It knows nothing about what a tab shows: a body comes from
   * `bodies` (see `rightRailTabs.ts`) and is imported the first time its tab is on screen.
   * While `open` is false nothing is rendered and nothing is imported. In a narrow window
   * (`rightRailIsOverlay`) it covers the workspace row instead of sitting beside the chat,
   * and has no handle and no width preset.
   */
  interface Props {
    open: boolean;
    /** Saved width in pixels. The width shown is this value clamped to the window. */
    width: number;
    tab: RightRailTabId;
    /** Sidebar space to reserve while the rail fits beside the chat. */
    reservedWidth?: number;
    context?: RightRailContext;
    bodies?: RightRailTabBodies;
    /**
     * Tabs whose bodies may not stay mounted behind another tab: such a body is unmounted as
     * soon as its tab is not the one shown. Used for the Sandbox tab while the session on
     * screen does not use the Sandbox.
     */
    unloadedTabs?: readonly RightRailTabId[];
    /** Called once when a drag, key press, preset or reset settles on a new width. */
    onWidthChange: (width: number) => void;
    onTabChange: (tab: RightRailTabId) => void;
    onClose: () => void;
  }

  let {
    open,
    width,
    tab,
    reservedWidth = 0,
    context = { session: null },
    bodies = RIGHT_RAIL_TAB_BODIES,
    unloadedTabs = [],
    onWidthChange,
    onTabChange,
    onClose,
  }: Props = $props();

  let viewportWidth = $state(0);
  // Width while a drag is in progress; null when the saved width applies.
  let dragWidth = $state<number | null>(null);
  // Whether the handle is held, from the press on: a body may need to know before the
  // first move (see `RightRailTabProps.resizing`).
  let resizing = $state(false);

  const maxWidth = $derived(rightRailMaxWidthFor(viewportWidth));
  const shownWidth = $derived(
    clampRightRailWidth(dragWidth ?? width, viewportWidth),
  );
  // In a narrow window the rail covers the workspace and has no width of its own.
  const overlay = $derived(rightRailIsOverlay(viewportWidth));
  // A negative margin keeps the same handle and tab bodies mounted across the
  // docking boundary. Only the space taken from the chat stops growing.
  const overlap = $derived(overlay ? 0 : rightRailOverlap(shownWidth, viewportWidth, reservedWidth));
  const showLabels = $derived(rightRailShowsLabels(overlay ? viewportWidth : shownWidth));
  const nextPreset = $derived(nextRightRailPreset(shownWidth, viewportWidth));

  // --- Tab bodies ---------------------------------------------------------------------
  // Tabs shown since the rail opened. Their bodies stay mounted until the rail closes.
  let visited = $state<RightRailTabId[]>([]);
  let loaded = $state.raw<Partial<Record<RightRailTabId, Component<RightRailTabProps>>>>({});
  let loadFailed = $state<RightRailTabId[]>([]);
  const loading = new Set<RightRailTabId>();

  function loadBody(id: RightRailTabId) {
    const loader = bodies[id];
    if (!loader || loaded[id] || loading.has(id)) return;
    loading.add(id);
    loadFailed = loadFailed.filter((item) => item !== id);
    loader()
      .then((module) => {
        loaded = { ...loaded, [id]: module.default };
      })
      .catch(() => {
        loadFailed = [...loadFailed, id];
      })
      .finally(() => loading.delete(id));
  }

  $effect(() => {
    const current = tab;
    const unloaded = unloadedTabs;
    if (!open || overlay) untrack(() => endDrag(false));
    if (!open) {
      untrack(() => {
        if (visited.length > 0) visited = [];
      });
      return;
    }
    untrack(() => {
      const kept = visited.filter((id) => id === current || !unloaded.includes(id));
      if (kept.length !== visited.length || !kept.includes(current)) {
        visited = kept.includes(current) ? kept : [...kept, current];
      }
      loadBody(current);
    });
  });

  /** What a right-click on a tab of the strip offers (`contextMenus/rightRail.ts`). */
  function tabMenu(id: RightRailTabId, label: string): MenuEntry[] {
    return railTabMenuItems(
      {
        label,
        selected: id === tab,
        mounted: Boolean(loaded[id]) && visited.includes(id),
        actions: railTabActions(id),
      },
      {
        // Unmounting the body ends what it runs; it starts afresh the next time it is shown.
        closeTab: () => (visited = visited.filter((item) => item !== id)),
        closeRail: onClose,
      },
    );
  }

  // --- Width ----------------------------------------------------------------------------
  let drag: { pointerId: number; startX: number; startWidth: number; pending: number } | null =
    null;
  let frame = 0;

  function commit(next: number) {
    const clamped = clampRightRailWidth(next, viewportWidth);
    if (clamped !== width) onWidthChange(clamped);
  }

  function endDrag(save: boolean) {
    if (!drag) return;
    const finished = drag;
    drag = null;
    resizing = false;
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
    resizing = true;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }

  function handlePointerMove(e: PointerEvent) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    // The handle is on the left edge: moving the pointer left makes the rail wider.
    drag.pending = clampRightRailWidth(
      drag.startWidth - (e.clientX - drag.startX),
      viewportWidth,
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

  function handleHandleKeydown(e: KeyboardEvent) {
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
        next = shownWidth + RIGHT_RAIL_KEYBOARD_STEP;
        break;
      case 'ArrowRight':
        next = shownWidth - RIGHT_RAIL_KEYBOARD_STEP;
        break;
      case 'Home':
        next = RIGHT_RAIL_MIN_WIDTH;
        break;
      case 'End':
        next = maxWidth;
        break;
      case 'Enter':
        next = RIGHT_RAIL_DEFAULT_WIDTH;
        break;
      default:
        return;
    }
    e.preventDefault();
    commit(next);
  }

  // --- Tab strip ------------------------------------------------------------------------
  let tabButtons = $state<Partial<Record<RightRailTabId, HTMLButtonElement>>>({});

  function handleTabKeydown(e: KeyboardEvent) {
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    let next: RightRailTabId;
    switch (e.key) {
      case 'ArrowRight':
        next = adjacentRightRailTab(tab, 1);
        break;
      case 'ArrowLeft':
        next = adjacentRightRailTab(tab, -1);
        break;
      case 'Home':
        next = RIGHT_RAIL_TABS[0].id;
        break;
      case 'End':
        next = RIGHT_RAIL_TABS[RIGHT_RAIL_TABS.length - 1].id;
        break;
      default:
        return;
    }
    e.preventDefault();
    if (next !== tab) onTabChange(next);
    tabButtons[next]?.focus();
  }

  onDestroy(() => endDrag(false));
</script>

<svelte:window bind:innerWidth={viewportWidth} />

{#if open}
  <div
    class={overlay
      ? 'iris-float absolute inset-0 flex min-h-0 rounded-none'
      : 'relative flex min-h-0 shrink-0'}
    class:z-20={overlay || overlap > 0}
    style:background={overlap ? 'var(--bg)' : undefined}
    style:margin-left={overlap ? `-${overlap}px` : undefined}
    style:width={overlay ? undefined : `${shownWidth}px`}
    data-right-rail={overlay ? 'overlay' : 'docked'}
    data-labels={showLabels ? 'shown' : 'icons'}
  >
    <aside class="iris-right-rail flex w-full min-w-0 flex-col" aria-label="Workspace rail">
      <div class="iris-hairline-b flex h-9 shrink-0 items-center gap-1 px-1.5">
        <div
          class="flex min-w-0 flex-1 items-center gap-px overflow-hidden"
          role="tablist"
          aria-label="Workspace rail tabs"
          aria-orientation="horizontal"
        >
          {#each RIGHT_RAIL_TABS as item (item.id)}
            {@const selected = item.id === tab}
            <button
              type="button"
              role="tab"
              id="right-rail-tab-{item.id}"
              class="iris-rail-tab {selected ? 'iris-rail-tab-active' : ''}"
              aria-selected={selected}
              aria-controls="right-rail-panel-{item.id}"
              aria-label={item.label}
              title={showLabels ? undefined : item.label}
              tabindex={selected ? 0 : -1}
              bind:this={tabButtons[item.id]}
              use:menuTarget={{
                label: `${item.label} tab`,
                exclusive: true,
                items: () => tabMenu(item.id, item.label),
              }}
              onclick={() => {
                if (!selected) onTabChange(item.id);
              }}
              onkeydown={handleTabKeydown}
            >
              <RightRailIcon name={item.id} />
              {#if showLabels}
                <span>{item.label}</span>
              {/if}
            </button>
          {/each}
        </div>

        <div class="flex shrink-0 items-center gap-0.5">
          {#if !overlay}
          <button
            type="button"
            class="iris-wash-hover flex h-6 w-6 items-center justify-center rounded-md iris-dim"
            aria-label={nextPreset === 'wide' ? 'Wide rail' : 'Normal rail width'}
            title={nextPreset === 'wide'
              ? 'Wide: half the window'
              : `Normal: ${RIGHT_RAIL_DEFAULT_WIDTH} pixels`}
            data-preset={nextPreset}
            onclick={() => commit(rightRailPresetWidth(nextPreset, viewportWidth))}
          >
            <RightRailIcon name={nextPreset} />
          </button>
          {/if}
          <button
            type="button"
            class="iris-wash-hover flex h-6 w-6 items-center justify-center rounded-md iris-dim"
            aria-label="Close workspace rail"
            title="Close"
            data-close
            onclick={onClose}
          >
            <RightRailIcon name="close" />
          </button>
        </div>
      </div>

      {#each RIGHT_RAIL_TABS as item (item.id)}
        {@const selected = item.id === tab}
        {@const Body = loaded[item.id]}
        {#if selected || (Body && visited.includes(item.id))}
          <div
            role="tabpanel"
            id="right-rail-panel-{item.id}"
            aria-labelledby="right-rail-tab-{item.id}"
            class="min-h-0 min-w-0 flex-1 flex-col {selected ? 'flex' : 'hidden'}"
          >
            {#if Body}
              <Body
                active={selected}
                {context}
                {resizing}
                rail={overlay
                  ? null
                  : {
                      wide: nextPreset === 'normal',
                      toggleWide: () => commit(rightRailPresetWidth(nextPreset, viewportWidth)),
                    }}
              />
            {:else}
              <div
                class="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center"
                data-empty-state={item.id}
              >
                <span class="iris-dim"><RightRailIcon name={item.id} class="h-6 w-6" /></span>
                <h2 class="text-sm font-medium iris-ink">{item.label}</h2>
                {#if loadFailed.includes(item.id)}
                  <p class="max-w-[16rem] text-xs leading-relaxed iris-muted">
                    This tab could not be loaded.
                  </p>
                  <button
                    type="button"
                    class="iris-pill px-2.5 py-0.5 text-[11px]"
                    onclick={() => loadBody(item.id)}
                  >
                    Try again
                  </button>
                {:else if bodies[item.id]}
                  <p class="text-xs iris-dim" role="status">Loading…</p>
                {:else}
                  <p class="max-w-[16rem] text-xs leading-relaxed iris-muted">{item.emptyText}</p>
                  <p class="text-[11px] iris-dim">Not available in this version yet.</p>
                {/if}
              </div>
            {/if}
          </div>
        {/if}
      {/each}
    </aside>

    {#if !overlay}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="iris-resize-handle-left {dragWidth !== null ? 'iris-resize-handle-active' : ''}"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize workspace rail"
      aria-valuemin={RIGHT_RAIL_MIN_WIDTH}
      aria-valuemax={maxWidth}
      aria-valuenow={shownWidth}
      tabindex="0"
      title="Drag to resize · double-click to reset"
      onpointerdown={handlePointerDown}
      onpointermove={handlePointerMove}
      onpointerup={handlePointerUp}
      onpointercancel={() => endDrag(false)}
      onlostpointercapture={() => endDrag(true)}
      ondblclick={() => commit(RIGHT_RAIL_DEFAULT_WIDTH)}
      onkeydown={handleHandleKeydown}
    ></div>
    {/if}
  </div>
{/if}
