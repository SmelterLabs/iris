<script lang="ts">
  import { onDestroy, tick, untrack, type Component } from 'svelte';
  import {
    RIGHT_RAIL_DEFAULT_WIDTH,
    RIGHT_RAIL_KEYBOARD_STEP,
    RIGHT_RAIL_MIN_WIDTH,
    RIGHT_RAIL_TABS,
    adjacentRightRailTab,
    clampRightRailWidth,
    defaultSecondaryRightRailTab,
    nextRightRailPreset,
    rightRailMaxWidthFor,
    rightRailPresetWidth,
    rightRailShowsLabels,
    visibleRightRailTabs,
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
  import { matchesShortcut, shortcutLabel } from '../shortcuts';
  import { clampTextZoom } from '../textZoom';
  import RightRailIcon from './RightRailIcon.svelte';
  import { viewport } from '../compactViewport.svelte';

  /**
   * The right rail: a resizable pane on the right of the chat with a tab strip on top.
   *
   * Supports 1 or 2 independent panes side by side (hard cap of 2), each with its own tab
   * strip and active tab, plus a Maximize mode that expands the rail over the chat column
   * while keeping the left sidebar visible. While `open` is false nothing is rendered and
   * nothing is imported.
   */
  interface Props {
    open: boolean;
    /** Saved width in pixels. The width shown is this value clamped to the window. */
    width: number;
    tab: RightRailTabId;
    /** Whether the rail is split into two side-by-side panes (capped at 2). */
    split?: boolean;
    /** Active tab of the second pane while `split` is true. */
    secondaryTab?: RightRailTabId;
    /** Whether the rail is expanded over the center chat column. */
    maximized?: boolean;
    /** Whether the desktop-only Terminal tab is shown in the tab strip (false in browsers). */
    showTerminalTab?: boolean;
    /** Whether there is a sandbox to show. Without one its tab appears only while it is open. */
    showSandboxTab?: boolean;
    /** Width of the other fixed panes beside the chat (the sidebar), kept free of the rail. */
    reservedWidth?: number;
    /** App text size in percent; scales the tab label threshold so labels hide before clipping. */
    appTextSize?: number;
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
    /** The tab already shown in the first pane was clicked: the user means to keep it. */
    onTabReselect?: ((tab: RightRailTabId) => void) | null;
    onSplitChange?: ((split: boolean) => void) | null;
    onSecondaryTabChange?: ((tab: RightRailTabId) => void) | null;
    /** Close one of the two split panes while keeping the other pane open. */
    onClosePane?: ((pane: 'primary' | 'secondary') => void) | null;
    /** The user closed a tab that was open behind the one in view of the first pane. */
    onCloseTab?: ((tab: RightRailTabId) => void) | null;
    onMaximizedChange?: ((maximized: boolean) => void) | null;
    onClose: () => void;
  }

  let {
    open,
    width,
    tab,
    split = false,
    secondaryTab = defaultSecondaryRightRailTab(tab),
    maximized = false,
    showTerminalTab = true,
    showSandboxTab = true,
    reservedWidth = 0,
    appTextSize = 100,
    context = { session: null },
    bodies = RIGHT_RAIL_TAB_BODIES,
    unloadedTabs = [],
    onWidthChange,
    onTabChange,
    onTabReselect = null,
    onSplitChange = null,
    onSecondaryTabChange = null,
    onClosePane = null,
    onCloseTab = null,
    onMaximizedChange = null,
    onClose,
  }: Props = $props();

  let viewportWidth = $state(0);
  // Width while a drag is in progress; null when the saved width applies.
  let dragWidth = $state<number | null>(null);

  const maxWidth = $derived(rightRailMaxWidthFor(viewportWidth, reservedWidth));
  const shownWidth = $derived(
    clampRightRailWidth(dragWidth ?? width, viewportWidth, reservedWidth),
  );
  // In a compact window the rail covers the workspace and has no width of its own: a rail
  // at its minimum width would leave the chat almost nothing.
  const overlay = $derived(viewport.compact);
  const isSplit = $derived(split && !overlay);
  const isMaximized = $derived(maximized && !overlay);
  const effectiveRailWidth = $derived(
    overlay
      ? viewportWidth
      : isMaximized && viewportWidth > 0
        ? Math.max(RIGHT_RAIL_MIN_WIDTH, viewportWidth - reservedWidth)
        : shownWidth,
  );
  const paneWidth = $derived(isSplit ? Math.floor(effectiveRailWidth / 2) : effectiveRailWidth);
  // Over the whole phone the strip scrolls, so every tab can carry its name.
  // Scale the desktop threshold by the rail strip's text scale (capped at 1.5x) so enlarged
  // labels fold to icon-only + active name instead of crowding or clipping the strip.
  const railLabelScale = $derived(Math.min(1.5, clampTextZoom(appTextSize) / 100));
  const showLabels = $derived(overlay || rightRailShowsLabels(Math.round(paneWidth / railLabelScale)));
  const nextPreset = $derived(nextRightRailPreset(shownWidth, viewportWidth, reservedWidth));
  const stripTabs = $derived(
    visibleRightRailTabs({
      terminalAvailable: showTerminalTab,
      sandbox: showSandboxTab || tab === 'browser' || (isSplit && secondaryTab === 'browser'),
    }),
  );
  const splitShortcut = shortcutLabel('app.splitRightRail');

  // --- Tab bodies ---------------------------------------------------------------------
  // Tabs shown since the rail opened, per pane. Unmounted when the rail closes (or when
  // a split pane is closed). Each pane carries a stable instance key so closing the left
  // pane promotes the right pane's existing DOM and component instances without restarting
  // running shells, browser pages or sandboxes.
  let nextPaneKey = 2;
  let primaryPaneKey = $state(1);
  let secondaryPaneKey = $state(2);
  let visited = $state<RightRailTabId[]>([]);
  let visitedSecondary = $state<RightRailTabId[]>([]);
  let loaded = $state.raw<Partial<Record<RightRailTabId, Component<RightRailTabProps>>>>({});
  let loadFailed = $state<RightRailTabId[]>([]);
  const loading = new Set<RightRailTabId>();

  interface VisiblePane {
    key: number;
    pane: 'primary' | 'secondary';
    activeTab: RightRailTabId;
    paneVisited: readonly RightRailTabId[];
    showControls: boolean;
  }

  const visiblePanes = $derived<VisiblePane[]>(
    isSplit
      ? [
          {
            key: primaryPaneKey,
            pane: 'primary',
            activeTab: tab,
            paneVisited: visited,
            showControls: false,
          },
          {
            key: secondaryPaneKey,
            pane: 'secondary',
            activeTab: secondaryTab,
            paneVisited: visitedSecondary,
            showControls: true,
          },
        ]
      : [
          {
            key: primaryPaneKey,
            pane: 'primary',
            activeTab: tab,
            paneVisited: visited,
            showControls: true,
          },
        ],
  );

  function loadBody(id: RightRailTabId) {
    if (id === 'terminal' && !showTerminalTab) return;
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
    const currentSecondary = secondaryTab;
    const activeSplit = isSplit;
    const unloaded = unloadedTabs;
    if (!open || overlay || isMaximized) untrack(() => endDrag(false));
    if (!open) {
      untrack(() => {
        if (visited.length > 0) visited = [];
        if (visitedSecondary.length > 0) visitedSecondary = [];
      });
      return;
    }
    untrack(() => {
      const kept = visited.filter((id) => id === current || !unloaded.includes(id));
      if (kept.length !== visited.length || !kept.includes(current)) {
        visited = kept.includes(current) ? kept : [...kept, current];
      }
      loadBody(current);

      if (activeSplit) {
        const keptSecondary = visitedSecondary.filter(
          (id) => id === currentSecondary || !unloaded.includes(id),
        );
        if (keptSecondary.length !== visitedSecondary.length || !keptSecondary.includes(currentSecondary)) {
          visitedSecondary = keptSecondary.includes(currentSecondary)
            ? keptSecondary
            : [...keptSecondary, currentSecondary];
        }
        loadBody(currentSecondary);
      } else if (visitedSecondary.length > 0) {
        visitedSecondary = [];
      }
    });
  });

  /** Close one pane while split, unmounting its bodies and keeping the remaining pane live. */
  function closePane(pane: 'primary' | 'secondary') {
    if (!isSplit) return;
    const keptTab = pane === 'primary' ? secondaryTab : tab;
    const keptPaneKey = pane === 'primary' ? secondaryPaneKey : primaryPaneKey;
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const closingPaneEl =
      activeEl instanceof HTMLElement ? activeEl.closest(`[data-rail-pane="${pane}"]`) : null;
    if (pane === 'primary') {
      // Promote the secondary pane's instance key and mounted tabs so its bodies survive
      // intact while the closed primary pane's key unmounts immediately.
      primaryPaneKey = secondaryPaneKey;
      secondaryPaneKey = ++nextPaneKey;
      visited = [...visitedSecondary];
      visitedSecondary = [];
    }
    if (onClosePane) {
      onClosePane(pane);
    } else {
      if (pane === 'primary') {
        const previousPrimary = tab;
        if (secondaryTab !== previousPrimary) onTabChange(secondaryTab);
        onSecondaryTabChange?.(
          previousPrimary !== secondaryTab ? previousPrimary : defaultSecondaryRightRailTab(secondaryTab),
        );
      }
      onSplitChange?.(false);
    }
    if (closingPaneEl) {
      void tick().then(() => {
        tabButtons[`${keptPaneKey}:${keptTab}`]?.focus();
      });
    }
  }

  /** What a right-click on a tab of the strip offers (`contextMenus/rightRail.ts`). */
  function tabMenu(pane: 'primary' | 'secondary', id: RightRailTabId, label: string): MenuEntry[] {
    const activeTab = pane === 'primary' ? tab : secondaryTab;
    const paneVisited = pane === 'primary' ? visited : visitedSecondary;
    return railTabMenuItems(
      {
        label,
        selected: id === activeTab,
        mounted: Boolean(loaded[id]) && paneVisited.includes(id),
        actions: railTabActions(id),
      },
      {
        // Unmounting the body ends what it runs; it starts afresh the next time it is shown.
        closeTab: () => {
          if (pane === 'primary') {
            visited = visited.filter((item) => item !== id);
            onCloseTab?.(id);
          } else {
            visitedSecondary = visitedSecondary.filter((item) => item !== id);
          }
        },
        closePane: isSplit ? () => closePane(pane) : null,
        closeRail: onClose,
      },
    );
  }

  // --- Width ----------------------------------------------------------------------------
  let drag: { pointerId: number; startX: number; startWidth: number; pending: number } | null =
    null;
  let frame = 0;

  function commit(next: number) {
    const clamped = clampRightRailWidth(next, viewportWidth, reservedWidth);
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
    // The handle is on the left edge: moving the pointer left makes the rail wider.
    drag.pending = clampRightRailWidth(
      drag.startWidth - (e.clientX - drag.startX),
      viewportWidth,
      reservedWidth,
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

  // --- Tab strips -----------------------------------------------------------------------
  let tabButtons = $state<Record<string, HTMLButtonElement | undefined>>({});
  /** By pane: whether the open tab's name fits beside its icon with every tab still in view. */
  let nameFits = $state<Record<number, boolean>>({});

  /**
   * Measures the strip instead of comparing with a fixed width: the room depends on the tab,
   * the font and the buttons beside the strip. The name of the open tab is always in the page
   * for this, out of sight while it does not fit.
   */
  function watchTabName(strip: HTMLElement, watched: { paneKey: number; activeTab: RightRailTabId }) {
    let { paneKey } = watched;
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);

    function measure() {
      const open = strip.querySelector<HTMLElement>('[aria-selected="true"]');
      const name = open?.querySelector<HTMLElement>('[data-tab-name]');
      if (!open || !name) return;
      const px = (value: string) => Number.parseFloat(value) || 0;
      const style = getComputedStyle(open);
      let needed =
        px(style.paddingLeft) +
        px(style.paddingRight) +
        px(style.columnGap) +
        (open.firstElementChild?.getBoundingClientRect().width ?? 0) +
        name.offsetWidth +
        px(getComputedStyle(strip).columnGap) * (strip.children.length - 1);
      for (const tab of strip.children) {
        if (tab !== open) needed += (tab as HTMLElement).offsetWidth;
      }
      const fits = strip.clientWidth > 0 && Math.ceil(needed) <= strip.clientWidth;
      if (nameFits[paneKey] !== fits) nameFits[paneKey] = fits;
    }

    /** The strip of a phone scrolls sideways: the open tab is brought into it. */
    function reveal() {
      if (strip.scrollWidth <= strip.clientWidth) return;
      strip.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'center' });
    }

    function watch() {
      observer?.disconnect();
      observer?.observe(strip);
      const name = strip.querySelector('[data-tab-name]');
      if (name) observer?.observe(name);
      measure();
      reveal();
    }

    watch();
    return {
      update(next: typeof watched) {
        paneKey = next.paneKey;
        watch();
      },
      destroy() {
        observer?.disconnect();
        delete nameFits[paneKey];
      },
    };
  }

  function handleTabKeydown(paneKey: number, pane: 'primary' | 'secondary', e: KeyboardEvent) {
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const activeTab = pane === 'primary' ? tab : secondaryTab;
    let next: RightRailTabId;
    switch (e.key) {
      case 'ArrowRight':
        next = adjacentRightRailTab(activeTab, 1, stripTabs);
        break;
      case 'ArrowLeft':
        next = adjacentRightRailTab(activeTab, -1, stripTabs);
        break;
      case 'Home':
        next = stripTabs[0].id;
        break;
      case 'End':
        next = stripTabs[stripTabs.length - 1].id;
        break;
      default:
        return;
    }
    e.preventDefault();
    if (next !== activeTab) {
      if (pane === 'primary') onTabChange(next);
      else onSecondaryTabChange?.(next);
    }
    tabButtons[`${paneKey}:${next}`]?.focus();
  }

  function handleWindowKeydown(e: KeyboardEvent) {
    if (!open || overlay || e.defaultPrevented) return;
    if (matchesShortcut(e, 'app.splitRightRail')) {
      e.preventDefault();
      onSplitChange?.(!split);
    }
  }

  onDestroy(() => endDrag(false));
</script>

<svelte:window bind:innerWidth={viewportWidth} onkeydown={handleWindowKeydown} />

{#snippet railControls()}
  <div class="flex shrink-0 items-center gap-0.5">
    {#if !overlay}
      <button
        type="button"
        class="iris-wash-hover flex h-6 w-6 items-center justify-center rounded-md compact:h-10 compact:w-10 {isSplit ? 'iris-accent-ink' : 'iris-dim'}"
        aria-label={isSplit ? 'Close split pane' : 'Split right pane'}
        aria-pressed={isSplit}
        title="{isSplit ? 'Close split pane' : 'Split right pane'} ({splitShortcut})"
        data-split-toggle
        onclick={() => onSplitChange?.(!split)}
      >
        <RightRailIcon name={isSplit ? 'unsplit' : 'split'} />
      </button>
      <button
        type="button"
        class="iris-wash-hover flex h-6 w-6 items-center justify-center rounded-md compact:h-10 compact:w-10 {isMaximized ? 'iris-accent-ink' : 'iris-dim'}"
        aria-label={isMaximized ? 'Restore right rail' : 'Maximize right rail'}
        aria-pressed={isMaximized}
        title={isMaximized ? 'Restore right rail' : 'Maximize right rail'}
        data-maximize-toggle
        onclick={() => onMaximizedChange?.(!maximized)}
      >
        <RightRailIcon name={isMaximized ? 'restore' : 'maximize'} />
      </button>
      {#if !isMaximized}
        <button
          type="button"
          class="iris-wash-hover flex h-6 w-6 items-center justify-center rounded-md compact:h-10 compact:w-10 iris-dim"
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
    {/if}
    {#if isSplit}
      <button
        type="button"
        class="iris-wash-hover flex h-6 w-6 items-center justify-center rounded-md compact:h-10 compact:w-10 iris-dim"
        aria-label="Close right pane"
        title="Close right pane"
        data-close-pane="secondary"
        onclick={() => closePane('secondary')}
      >
        <RightRailIcon name="close" />
      </button>
    {:else}
      <button
        type="button"
        class="iris-wash-hover flex h-6 w-6 items-center justify-center rounded-md compact:h-10 compact:w-10 iris-dim"
        aria-label="Close workspace rail"
        title="Close workspace rail"
        data-close
        onclick={onClose}
      >
        <RightRailIcon name="close" />
      </button>
    {/if}
  </div>
{/snippet}

{#snippet paneView(
  paneKey: number,
  pane: 'primary' | 'secondary',
  activeTab: RightRailTabId,
  paneVisited: readonly RightRailTabId[],
  showControls: boolean,
)}
  {@const idPrefix = pane === 'primary' ? 'right-rail' : 'right-rail-pane2'}
  <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" data-rail-pane={pane}>
    <div class="iris-rail-strip iris-hairline-b flex min-h-9 shrink-0 items-center gap-1 px-1.5 py-1 compact:min-h-12">
      <div
        class="flex min-w-0 flex-1 items-center gap-px overflow-hidden compact:overflow-x-auto compact:[scrollbar-width:none]"
        role="tablist"
        aria-label={pane === 'primary' ? 'Workspace rail tabs' : 'Secondary workspace rail tabs'}
        aria-orientation="horizontal"
        use:watchTabName={{ paneKey, activeTab }}
      >
        {#each stripTabs as item (item.id)}
          {@const selected = item.id === activeTab}
          {@const hasSelectedInStrip = stripTabs.some((t) => t.id === activeTab)}
          {@const named = showLabels || (selected && nameFits[paneKey])}
          <button
            type="button"
            role="tab"
            id="{idPrefix}-tab-{item.id}"
            class="iris-rail-tab {selected ? 'iris-rail-tab-active' : ''}"
            aria-selected={selected}
            aria-controls="{idPrefix}-panel-{item.id}"
            aria-label={item.label}
            title={named ? undefined : item.label}
            tabindex={selected || (!hasSelectedInStrip && item.id === stripTabs[0]?.id) ? 0 : -1}
            bind:this={tabButtons[`${paneKey}:${item.id}`]}
            use:menuTarget={{
              label: `${item.label} tab`,
              exclusive: true,
              items: () => tabMenu(pane, item.id, item.label),
            }}
            onclick={() => {
              if (!selected) {
                if (pane === 'primary') onTabChange(item.id);
                else onSecondaryTabChange?.(item.id);
              } else if (pane === 'primary') {
                onTabReselect?.(item.id);
              }
            }}
            onkeydown={(e) => handleTabKeydown(paneKey, pane, e)}
          >
            <RightRailIcon name={item.id} />
            {#if showLabels || selected}
              <span class={named ? '' : 'invisible absolute'} data-tab-name={selected ? '' : undefined}>
                {item.label}
              </span>
            {/if}
          </button>
        {/each}
      </div>

      {#if showControls}
        {@render railControls()}
      {:else if isSplit}
        <div class="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            class="iris-wash-hover flex h-6 w-6 items-center justify-center rounded-md compact:h-10 compact:w-10 iris-dim"
            aria-label="Close left pane"
            title="Close left pane"
            data-close-pane="primary"
            onclick={() => closePane('primary')}
          >
            <RightRailIcon name="close" />
          </button>
        </div>
      {/if}
    </div>

    {#each RIGHT_RAIL_TABS as item (item.id)}
      {@const selected = item.id === activeTab}
      {@const Body = loaded[item.id]}
      {#if selected || (Body && paneVisited.includes(item.id))}
        <div
          role="tabpanel"
          id="{idPrefix}-panel-{item.id}"
          aria-labelledby="{idPrefix}-tab-{item.id}"
          class="min-h-0 min-w-0 flex-1 flex-col overflow-hidden {selected ? 'flex' : 'hidden'}"
        >
          {#if item.id === 'terminal' && !showTerminalTab}
            <div
              class="flex min-h-0 flex-1 flex-col overflow-y-auto p-6 text-center"
              data-terminal-desktop-only
            >
              <div class="my-auto flex flex-col items-center gap-2">
                <span class="iris-dim"><RightRailIcon name="terminal" class="h-6 w-6" /></span>
                <h2 class="text-sm font-medium iris-ink">Terminal</h2>
                <p class="max-w-[18rem] text-xs leading-relaxed iris-muted">
                  The built-in terminal runs local shells and is only available in the native Iris desktop app.
                </p>
                <button
                  type="button"
                  class="iris-pill px-2.5 py-0.5 text-scaled-[11px]"
                  onclick={() => {
                    if (pane === 'primary') onTabChange('files');
                    else onSecondaryTabChange?.('files');
                  }}
                >
                  Open Files
                </button>
              </div>
            </div>
          {:else if Body}
            <Body
              active={selected}
              {context}
              rail={overlay || isMaximized
                ? null
                : {
                    wide: nextPreset === 'normal',
                    toggleWide: () => commit(rightRailPresetWidth(nextPreset, viewportWidth)),
                  }}
            />
          {:else}
            <div
              class="flex min-h-0 flex-1 flex-col overflow-y-auto p-6 text-center"
              data-empty-state={item.id}
            >
              <div class="my-auto flex flex-col items-center gap-2">
                <span class="iris-dim"><RightRailIcon name={item.id} class="h-6 w-6" /></span>
                <h2 class="text-sm font-medium iris-ink">{item.label}</h2>
                {#if loadFailed.includes(item.id)}
                  <p class="max-w-[16rem] text-xs leading-relaxed iris-muted">
                    This tab could not be loaded.
                  </p>
                  <button
                    type="button"
                    class="iris-pill px-2.5 py-0.5 text-scaled-[11px]"
                    onclick={() => loadBody(item.id)}
                  >
                    Try again
                  </button>
                {:else if bodies[item.id]}
                  <p class="text-xs iris-dim" role="status">Loading…</p>
                {:else}
                  <p class="max-w-[16rem] text-xs leading-relaxed iris-muted">{item.emptyText}</p>
                  <p class="text-scaled-[11px] iris-dim">Not available in this version yet.</p>
                {/if}
              </div>
            </div>
          {/if}
        </div>
      {/if}
    {/each}
  </div>
{/snippet}

{#if open}
  <div
    class={overlay
      ? 'iris-float absolute inset-0 z-20 flex min-h-0 rounded-none'
      : isMaximized
        ? 'relative flex min-h-0 min-w-0 flex-1'
        : 'relative flex min-h-0 shrink-0'}
    style:width={overlay || isMaximized ? undefined : `${shownWidth}px`}
    data-right-rail={overlay ? 'overlay' : 'docked'}
    data-labels={showLabels ? 'shown' : 'icons'}
    data-panes={isSplit ? '2' : '1'}
    data-split={isSplit ? 'true' : undefined}
    data-maximized={isMaximized ? 'true' : undefined}
  >
    <aside class="iris-right-rail flex min-h-0 w-full min-w-0 flex-row overflow-hidden" aria-label="Workspace rail">
      {#each visiblePanes as entry, index (entry.key)}
        {#if index > 0}
          <div
            class="w-px shrink-0"
            style="background: var(--glass-hairline-strong);"
            aria-hidden="true"
            data-split-divider
          ></div>
        {/if}
        {@render paneView(
          entry.key,
          entry.pane,
          entry.activeTab,
          entry.paneVisited,
          entry.showControls,
        )}
      {/each}
    </aside>

    {#if !overlay && !isMaximized}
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
