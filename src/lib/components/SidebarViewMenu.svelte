<script lang="ts">
  import { tick } from 'svelte';
  import { clampPopupPosition, moveMenuFocus, portal } from '../menuKeys';
  import {
    GROUP_BY_OPTIONS,
    ORDER_BY_OPTIONS,
    VIEW_LABELS,
    projectOrderModeOptions,
  } from '../settings/options';
  import type {
    GroupByDial,
    OrderByDial,
    OrderDirection,
    ProjectOrderMode,
    SessionDensity,
  } from '../types';
  import SidebarIcon from './SidebarIcon.svelte';

  interface Props {
    groupBy: GroupByDial;
    orderBy: OrderByDial;
    orderDirection: OrderDirection;
    density: SessionDensity;
    showArchived: boolean;
    showAutomated: boolean;
    /** Anything differs from the default view, so "Reset to defaults" is worth offering. */
    customized: boolean;
    /** The list has collapsible groups right now. */
    canFold: boolean;
    allCollapsed: boolean;
    projectOrderMode: ProjectOrderMode;
    onViewChange: (
      next: Partial<{
        groupBy: GroupByDial;
        orderBy: OrderByDial;
        orderDirection: OrderDirection;
        density: SessionDensity;
      }>,
    ) => void;
    onShowArchivedChange: (show: boolean) => void;
    onShowAutomatedChange: (show: boolean) => void;
    onResetView: () => void;
    onFoldAll: (collapse: boolean) => void;
    onProjectOrderModeChange: (mode: ProjectOrderMode) => void;
    onOpenNeedsAttention?: ((anchor: HTMLElement | null) => void) | null;
    needsAttentionCount?: number;
    onRefresh: () => void;
  }

  let {
    groupBy,
    orderBy,
    orderDirection,
    density,
    showArchived,
    showAutomated,
    customized,
    canFold,
    allCollapsed,
    projectOrderMode,
    onViewChange,
    onShowArchivedChange,
    onShowAutomatedChange,
    onResetView,
    onFoldAll,
    onProjectOrderModeChange,
    onOpenNeedsAttention = null,
    needsAttentionCount = 0,
    onRefresh,
  }: Props = $props();

  type Section = 'grouping' | 'ordering' | 'projectOrder';

  const MENU_WIDTH = 224;
  /** Height an opened Grouping or Ordering section adds, at most. */
  const EXPANDED_SECTION_HEIGHT = 200;

  let open = $state(false);
  let section = $state<Section | null>(null);
  let position = $state({ x: 0, y: 0 });
  let maxHeight = $state(480);
  /** Set when the menu opens upward: its bottom edge is pinned, so it grows upward. */
  let anchorBottom = $state<number | null>(null);
  let triggerEl = $state<HTMLButtonElement | null>(null);
  let menuEl = $state<HTMLDivElement | null>(null);

  const groupingLabel = $derived(GROUP_BY_OPTIONS.find((g) => g.value === groupBy)?.label ?? '');
  const orderingLabel = $derived(ORDER_BY_OPTIONS.find((o) => o.value === orderBy)?.label ?? '');
  const projectOrderChoices = $derived(projectOrderModeOptions(orderBy));
  const manualOrderLabel = $derived(
    projectOrderChoices.find((o) => o.value === 'manual')?.label ?? 'As I arranged them',
  );
  const automaticOrderLabel = $derived(
    projectOrderChoices.find((o) => o.value === 'recent')?.label ?? '',
  );
  // Short form for the section header, which has to fit on one line beside its name.
  const projectOrderLabel = $derived(
    projectOrderMode === 'manual' ? 'Manual' : automaticOrderLabel === 'By name' ? 'By name' : 'Recent',
  );
  // Showing extra rows reads as "this control is engaged", like the open menu does.
  const filtersActive = $derived(showArchived || showAutomated);

  /**
   * Below the trigger; above it when the menu (of the given height) does not fit below
   * and there is more room above, as for a trigger near the bottom of the window.
   */
  function place(menuHeight = 0) {
    if (!triggerEl) return;
    const rect = triggerEl.getBoundingClientRect();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const roomBelow = viewport.height - rect.bottom - 12;
    const roomAbove = rect.top - 12;
    position = clampPopupPosition(
      { x: rect.left, y: rect.bottom + 4 },
      { width: MENU_WIDTH, height: 0 },
      viewport,
    );
    if (menuHeight > roomBelow && roomAbove > roomBelow) {
      anchorBottom = Math.round(viewport.height - rect.top + 4);
      maxHeight = Math.max(160, roomAbove);
    } else {
      anchorBottom = null;
      maxHeight = Math.max(160, viewport.height - position.y - 8);
    }
  }

  function placeOpenMenu() {
    if (menuEl) place(menuEl.scrollHeight + (section ? 0 : EXPANDED_SECTION_HEIGHT));
  }

  async function openMenu() {
    place();
    section = null;
    open = true;
    await tick();
    // Now that the menu has a height, flip it above the trigger if it does not fit below.
    // An expanded section needs room as well, so the taller of the two is allowed for.
    placeOpenMenu();
    menuEl?.querySelector<HTMLElement>('[role^="menuitem"]')?.focus();
  }

  function closeMenu(returnFocus: boolean) {
    if (!open) return;
    open = false;
    if (returnFocus) triggerEl?.focus();
  }

  async function toggleSection(next: Section, focusFirstOption = false) {
    section = section === next ? null : next;
    if (section && focusFirstOption) {
      await tick();
      menuEl?.querySelector<HTMLElement>(`[data-section="${next}"] [role="menuitemradio"]`)?.focus();
    }
  }

  function handleMenuKeydown(e: KeyboardEvent) {
    if (!menuEl) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
      return;
    }
    if (e.key === 'Tab') {
      closeMenu(false);
      return;
    }
    if (moveMenuFocus(menuEl, e)) return;

    const target = e.target as HTMLElement;
    const header = target.dataset.sectionToggle as Section | undefined;
    if (e.key === 'ArrowRight' && header) {
      e.preventDefault();
      if (section !== header) void toggleSection(header, true);
    } else if (e.key === 'ArrowLeft') {
      const owner = target.closest<HTMLElement>('[data-section]')?.dataset.section;
      const collapse = header ?? owner;
      if (collapse && section === collapse) {
        e.preventDefault();
        section = null;
        menuEl.querySelector<HTMLElement>(`[data-section-toggle="${collapse}"]`)?.focus();
      }
    }
  }

  function handleWindowPointerDown(e: PointerEvent) {
    if (!open) return;
    const target = e.target as Node;
    if (menuEl?.contains(target) || triggerEl?.contains(target)) return;
    closeMenu(false);
  }

  function runAndClose(fn: () => void) {
    fn();
    closeMenu(true);
  }
</script>

<svelte:window
  onpointerdown={handleWindowPointerDown}
  onresize={() => open && placeOpenMenu()}
  onblur={() => closeMenu(false)}
/>

{#snippet check(on: boolean)}
  <span class="grid size-3.5 shrink-0 place-items-center">
    {#if on}<SidebarIcon name="check" size={12} />{/if}
  </span>
{/snippet}

<button
  bind:this={triggerEl}
  type="button"
  class="iris-focus-ring grid size-6 shrink-0 place-items-center rounded-md pointer-coarse:size-[44px] {open || filtersActive
    ? 'iris-control-active'
    : 'iris-wash-hover iris-dim'}"
  aria-label="Grouping, ordering and filters"
  aria-haspopup="menu"
  aria-expanded={open}
  title="Grouping, ordering and filters"
  onclick={() => (open ? closeMenu(false) : void openMenu())}
>
  <SidebarIcon name="filter" size={13} />
</button>

{#if open}
  <!-- Rendered under <body>: the sidebar pane's backdrop filter would otherwise re-base
       fixed positioning and clip the menu at narrow widths. -->
  <div
    use:portal
    bind:this={menuEl}
    class="iris-float fixed z-50 overflow-y-auto p-1 text-xs iris-text"
    style="left: {position.x}px; {anchorBottom === null
      ? `top: ${position.y}px`
      : `bottom: ${anchorBottom}px`}; width: {MENU_WIDTH}px; max-height: {maxHeight}px;"
    role="menu"
    aria-label="Grouping, ordering and filters"
    tabindex="-1"
    onkeydown={handleMenuKeydown}
  >
    <!-- Option rows leave the menu open, so a whole view can be set up in one pass. -->
    <button
      type="button"
      role="menuitem"
      class="iris-menu-item"
      data-section-toggle="grouping"
      aria-expanded={section === 'grouping'}
      onclick={() => toggleSection('grouping')}
    >
      <span>{VIEW_LABELS.grouping}</span>
      <span class="ml-auto flex items-center gap-1 pl-4 iris-dim">
        {groupingLabel}
        <SidebarIcon
          name="chevron"
          size={11}
          class="transition-transform {section === 'grouping' ? 'rotate-90' : ''}"
        />
      </span>
    </button>
    {#if section === 'grouping'}
      <div role="group" aria-label={VIEW_LABELS.grouping} data-section="grouping" class="pb-1 pl-2">
        {#each GROUP_BY_OPTIONS as option (option.value)}
          <button
            type="button"
            role="menuitemradio"
            aria-checked={groupBy === option.value}
            class="iris-menu-item"
            onclick={() => onViewChange({ groupBy: option.value })}
          >
            {@render check(groupBy === option.value)}
            {option.label}
          </button>
        {/each}
      </div>
    {/if}

    <button
      type="button"
      role="menuitem"
      class="iris-menu-item"
      data-section-toggle="ordering"
      aria-expanded={section === 'ordering'}
      onclick={() => toggleSection('ordering')}
    >
      <span>{VIEW_LABELS.ordering}</span>
      <span class="ml-auto flex items-center gap-1 pl-4 iris-dim">
        {orderingLabel}{orderDirection === 'asc' ? ' ↑' : ''}
        <SidebarIcon
          name="chevron"
          size={11}
          class="transition-transform {section === 'ordering' ? 'rotate-90' : ''}"
        />
      </span>
    </button>
    {#if section === 'ordering'}
      <div role="group" aria-label={VIEW_LABELS.ordering} data-section="ordering" class="pb-1 pl-2">
        {#each ORDER_BY_OPTIONS as option (option.value)}
          <button
            type="button"
            role="menuitemradio"
            aria-checked={orderBy === option.value}
            class="iris-menu-item"
            onclick={() => onViewChange({ orderBy: option.value })}
          >
            {@render check(orderBy === option.value)}
            {option.label}
          </button>
        {/each}
        <button
          type="button"
          role="menuitemcheckbox"
          aria-checked={orderDirection === 'asc'}
          class="iris-menu-item"
          title="Oldest first, or A before Z"
          onclick={() => onViewChange({ orderDirection: orderDirection === 'asc' ? 'desc' : 'asc' })}
        >
          {@render check(orderDirection === 'asc')}
          {VIEW_LABELS.reverseOrder}
        </button>
      </div>
    {/if}

    {#if groupBy === 'project'}
      <button
        type="button"
        role="menuitem"
        class="iris-menu-item"
        data-section-toggle="projectOrder"
        aria-expanded={section === 'projectOrder'}
        onclick={() => toggleSection('projectOrder')}
      >
        <span class="whitespace-nowrap">{VIEW_LABELS.projectOrder}</span>
        <span class="ml-auto flex items-center gap-1 whitespace-nowrap pl-4 iris-dim">
          {projectOrderLabel}
          <SidebarIcon
            name="chevron"
            size={11}
            class="transition-transform {section === 'projectOrder' ? 'rotate-90' : ''}"
          />
        </span>
      </button>
      {#if section === 'projectOrder'}
        <div role="group" aria-label={VIEW_LABELS.projectOrder} data-section="projectOrder" class="pb-1 pl-2">
          <button
            type="button"
            role="menuitemradio"
            aria-checked={projectOrderMode === 'manual'}
            class="iris-menu-item"
            title="The order you arranged by dragging. It stays put."
            onclick={() => onProjectOrderModeChange('manual')}
          >
            {@render check(projectOrderMode === 'manual')}
            {manualOrderLabel}
          </button>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={projectOrderMode === 'recent'}
            class="iris-menu-item"
            title={automaticOrderLabel === 'By name'
              ? 'Projects are listed by name because Ordering is Name or Project. With any other ordering, the project with the most recent session comes first.'
              : 'The project with the most recently updated session comes first. Your manual order is kept.'}
            onclick={() => onProjectOrderModeChange('recent')}
          >
            {@render check(projectOrderMode === 'recent')}
            {automaticOrderLabel}
          </button>
        </div>
      {/if}
    {/if}

    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={density === 'compact'}
      class="iris-menu-item"
      onclick={() => onViewChange({ density: density === 'compact' ? 'comfortable' : 'compact' })}
    >
      {@render check(density === 'compact')}
      Compact rows
    </button>

    <div class="iris-hairline-t my-1" role="separator"></div>
    <div class="px-2 pb-0.5 pt-1 text-scaled-[10px] font-medium iris-dim">Filters</div>

    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={showArchived}
      class="iris-menu-item"
      onclick={() => onShowArchivedChange(!showArchived)}
    >
      {@render check(showArchived)}
      Archived
    </button>
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={showAutomated}
      class="iris-menu-item"
      onclick={() => onShowAutomatedChange(!showAutomated)}
    >
      {@render check(showAutomated)}
      Bot and cron sessions
    </button>
    {#if customized}
      <button type="button" role="menuitem" class="iris-menu-item" onclick={() => runAndClose(onResetView)}>
        <span class="size-3.5 shrink-0"></span>
        Reset to defaults
      </button>
    {/if}

    <div class="iris-hairline-t my-1" role="separator"></div>

    {#if onOpenNeedsAttention}
      <button
        type="button"
        role="menuitem"
        class="iris-menu-item"
        data-menu-needs-attention
        onclick={() => {
          const anchor = triggerEl;
          closeMenu(false);
          onOpenNeedsAttention(anchor);
        }}
      >
        <span class="size-3.5 shrink-0"></span>
        <span>Needs attention</span>
        {#if needsAttentionCount > 0}
          <span class="ml-auto font-mono text-scaled-[10.5px] tabular-nums iris-warn-ink">{needsAttentionCount}</span>
        {/if}
      </button>
    {/if}
    {#if canFold}
      <button
        type="button"
        role="menuitem"
        class="iris-menu-item"
        onclick={() => runAndClose(() => onFoldAll(!allCollapsed))}
      >
        <span class="size-3.5 shrink-0"></span>
        {allCollapsed ? 'Expand all' : 'Collapse all'}
      </button>
    {/if}
    <button type="button" role="menuitem" class="iris-menu-item" onclick={() => runAndClose(onRefresh)}>
      <span class="size-3.5 shrink-0"></span>
      Refresh all hosts
    </button>
  </div>
{/if}
