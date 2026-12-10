<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { portal } from '../menuKeys';
  import {
    buildProviderGroups,
    computePopoverPlacement,
    findDisabledModel,
    isActiveModel,
    isFavorite,
    providerModels,
    resolveFavorites,
    resolvePickerSelection,
    type ModelPickerSelection,
    type PickerDefaultOption,
    type PickerDisabledModel,
    type PopoverPlacement,
    type PopoverSide,
  } from '../modelPicker';
  import {
    describeProvider,
    labelModelIds,
    labelModels,
    modelAccessibleName,
  } from '../modelDisplay';
  import { REASONING_EFFORT_LEVELS, resolveReasoningEffort } from '../reasoningEffort';
  import { matchesShortcut } from '../shortcuts';
  import type { FavoriteModel, ModelOptionsResponse } from '../types';
  import LabIcon from './LabIcon.svelte';
  import ModelLabel from './ModelLabel.svelte';

  /**
   * The popover half of the shared model picker. Surfaces do not use it directly: they
   * render `ModelPicker.svelte`, which pairs it with its trigger button.
   */
  interface Props {
    open: boolean;
    /** The trigger the popover is anchored to. */
    anchor: HTMLElement | null;
    /** Side of the trigger to open on when both sides have room. */
    prefer: PopoverSide;
    title: string;
    /** Word that marks the chosen model: "active" for a session, "selected" elsewhere. */
    activeLabel: string;
    /** One line under the title saying whose models are listed. */
    sourceNote: string | null;
    showReasoning: boolean;
    /** The level already chosen for what is being picked for; none reads as the default level. */
    reasoningEffort: string | null;
    /** First row for "no specific model"; null when a model must be chosen. */
    defaultOption: PickerDefaultOption | null;
    /** Models that are listed but cannot be chosen, each with a visible reason. */
    disabledModels?: PickerDisabledModel[];
    /** Nothing is chosen yet and no model stands in for it, so no row is marked. */
    unset?: boolean;
    currentModel: string | null;
    currentProvider: string | null;
    options: ModelOptionsResponse | null;
    favorites: FavoriteModel[];
    loading: boolean;
    /** Why the model list could not be loaded, when it could not. */
    loadError: string | null;
    saving: boolean;
    error: string | null;
    /** `restoreFocus` is true when the picker was dismissed from the keyboard or by a pick. */
    onClose: (restoreFocus: boolean) => void;
    /** Reload the model list; the refresh and retry buttons are hidden without it. */
    onRefresh: (() => void) | null;
    onToggleFavorite: (fav: FavoriteModel) => void;
    /** `null` means the no-selection row was chosen. */
    onSelect: (selection: ModelPickerSelection | null) => Promise<void> | void;
  }

  let {
    open,
    anchor,
    prefer,
    title,
    activeLabel,
    sourceNote,
    showReasoning,
    reasoningEffort,
    defaultOption,
    disabledModels = [],
    unset = false,
    currentModel,
    currentProvider,
    options,
    favorites,
    loading,
    loadError,
    saving,
    error,
    onClose,
    onRefresh,
    onToggleFavorite,
    onSelect,
  }: Props = $props();

  let search = $state('');
  // Always one of the levels: the one already chosen, else the default level.
  let effort = $state(untrack(() => resolveReasoningEffort(reasoningEffort)));
  let expanded = $state<Set<string>>(new Set());
  let panelEl = $state<HTMLDivElement | null>(null);
  let searchEl = $state<HTMLInputElement | null>(null);
  let placement = $state<PopoverPlacement>(
    computePopoverPlacement(null, { width: 1024, height: 768 }, 'above'),
  );

  const active = $derived(
    unset
      ? { model: null, provider: null }
      : resolvePickerSelection(currentModel, currentProvider, options, defaultOption !== null),
  );
  const noSelection = $derived(defaultOption !== null && !active.model);
  const searching = $derived(search.trim().length > 0);
  const groups = $derived(buildProviderGroups(options, search, expanded, active));
  const resolvedFavorites = $derived(resolveFavorites(favorites, options));
  // Favorites mix providers, so the same model can be listed twice; the labels tell them apart.
  const favoriteLabels = $derived(labelModels(resolvedFavorites));
  const activeProviderName = $derived(
    active.provider
      ? (options?.providers.find((p) => p.slug === active.provider)?.name ?? active.provider)
      : null,
  );

  /** Keep the popover inside the window: beside the trigger, flipped and clamped as needed. */
  function reposition() {
    placement = computePopoverPlacement(
      anchor?.getBoundingClientRect() ?? null,
      { width: window.innerWidth, height: window.innerHeight },
      prefer,
    );
  }

  // Every open starts from a clean slate: no search, all providers collapsed, search focused,
  // and the reasoning effort back on the level that is in effect.
  $effect(() => {
    if (!open) return;
    untrack(() => {
      search = '';
      effort = resolveReasoningEffort(reasoningEffort);
      expanded = new Set();
      reposition();
    });
    void tick().then(() => searchEl?.focus());
  });

  $effect(() => {
    if (!open) return;

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (panelEl?.contains(target) || anchor?.contains(target)) return;
      onClose(false);
    };
    const handleKeydown = (e: KeyboardEvent) => {
      if (matchesShortcut(e, 'modelPicker.close')) {
        e.preventDefault();
        e.stopPropagation();
        onClose(true);
      }
    };

    // The trigger may sit in a scrolling pane (Settings); follow it while it moves.
    const handleScroll = (e: Event) => {
      if (panelEl?.contains(e.target as Node | null)) return;
      reposition();
    };

    // Captured on the window, so Esc closes only the picker and not a dialog underneath it.
    document.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeydown, true);
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', handleScroll, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeydown, true);
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', handleScroll, true);
    };
  });

  function toggleProvider(slug: string) {
    const next = new Set(expanded);
    if (next.has(slug)) next.delete(slug);
    else next.add(slug);
    expanded = next;
  }

  /** Choose a model, or the no-selection row when called without one. */
  async function pick(providerSlug?: string, modelId?: string) {
    if (saving) return;
    try {
      await onSelect(
        providerSlug && modelId
          ? {
              provider: providerSlug,
              model: modelId,
              reasoningEffort: showReasoning ? effort : undefined,
            }
          : null,
      );
    } catch {
      // The caller surfaces the failure through `error`; stay open so it can be read.
      return;
    }
    onClose(true);
  }

  /** Arrow keys walk the search box, provider rows, model rows and stars in visual order. */
  function handlePanelKeydown(e: KeyboardEvent) {
    const down = matchesShortcut(e, 'modelPicker.next');
    if (!down && !matchesShortcut(e, 'modelPicker.previous')) return;
    if (!panelEl) return;
    const stops = Array.from(panelEl.querySelectorAll<HTMLElement>('[data-nav]:not(:disabled)'));
    if (stops.length === 0) return;
    const idx = stops.indexOf(document.activeElement as HTMLElement);
    const nextIdx =
      down
        ? Math.min(stops.length - 1, idx + 1)
        : idx <= 0
          ? 0
          : idx - 1;
    e.preventDefault();
    stops[nextIdx].focus();
  }
</script>

{#snippet star(provider: string, model: string, starred: boolean)}
  {@const starName = modelAccessibleName(model, { provider })}
  <button
    type="button"
    class="iris-wash-hover shrink-0 rounded px-1.5 py-1 text-xs leading-none iris-focus-ring focus:outline-none {starred
      ? ''
      : 'iris-dim'}"
    style={starred ? 'color: var(--warn);' : ''}
    aria-pressed={starred}
    aria-label={starred
      ? `Remove ${starName} (${provider}) from favorites`
      : `Add ${starName} (${provider}) to favorites`}
    title={starred ? 'Remove from favorites' : 'Add to favorites'}
    onclick={() => onToggleFavorite({ provider, model })}
  >
    {starred ? '★' : '☆'}
  </button>
{/snippet}

{#if open}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div
    bind:this={panelEl}
    role="dialog"
    aria-label="Model picker"
    tabindex="-1"
    use:portal
    data-side={placement.side}
    class="iris-float fixed z-[60] flex flex-col overflow-hidden"
    style="left: {placement.left}px; {placement.top === null
      ? `bottom: ${placement.bottom}px`
      : `top: ${placement.top}px`}; width: {placement.width}px; max-height: {placement.maxHeight}px;"
    onkeydown={handlePanelKeydown}
  >
    <!-- Header -->
    <div class="iris-hairline-b flex shrink-0 items-center justify-between gap-2 px-3 py-2">
      <div class="min-w-0">
        <h3 class="text-xs font-semibold iris-ink">{title}</h3>
        <p class="flex min-w-0 items-center gap-1 text-[11px] iris-dim" data-picker-current>
          {#if !unset}
            <span class="shrink-0 capitalize">{activeLabel}:</span>
          {/if}
          {#if unset}
            <span class="truncate" data-picker-none>None {activeLabel}</span>
          {:else if noSelection}
            <span class="truncate iris-text">{defaultOption?.label}</span>
          {:else if active.model}
            <ModelLabel
              model={active.model}
              provider={active.provider}
              providerName={activeProviderName}
              size="dense"
              class="iris-text"
            />
          {:else}
            <span class="truncate iris-text">default</span>
          {/if}
        </p>
        {#if sourceNote}
          <p class="truncate text-[10px] iris-dim" title={sourceNote}>{sourceNote}</p>
        {/if}
      </div>
      <div class="flex shrink-0 items-center gap-1.5">
        {#if onRefresh}
          <button
            type="button"
            class="iris-control px-2 py-1 text-[11px] disabled:opacity-50"
            onclick={onRefresh}
            disabled={loading}
            aria-label="Refresh providers and models"
            title="Refresh providers and models"
          >
            {loading ? '…' : '↻'}
          </button>
        {/if}
        <button
          type="button"
          class="iris-wash-hover rounded px-1.5 py-0.5 text-sm iris-dim"
          onclick={() => onClose(true)}
          aria-label="Close model picker"
          title="Close (Esc)"
        >
          ×
        </button>
      </div>
    </div>

    <!-- Search + Reasoning Effort -->
    <div class="iris-hairline-b shrink-0 space-y-2 px-3 py-2">
      <input
        bind:this={searchEl}
        bind:value={search}
        data-nav
        type="text"
        placeholder="Search models or providers…"
        aria-label="Search models or providers"
        class="iris-input w-full px-2.5 py-1.5 text-xs"
      />

      {#if showReasoning}
        <div class="flex flex-wrap items-center gap-1" role="group" aria-label="Reasoning effort">
          <span class="text-[10px] uppercase tracking-wider iris-dim">Reasoning:</span>
          {#each REASONING_EFFORT_LEVELS as lvl (lvl.value)}
            <button
              type="button"
              data-effort={lvl.value}
              aria-pressed={effort === lvl.value}
              class="px-2 py-0.5 text-[10px] {effort === lvl.value
                ? 'iris-pill-active font-medium'
                : 'iris-pill'}"
              onclick={() => (effort = lvl.value)}
            >
              {lvl.label}
            </button>
          {/each}
        </div>
      {/if}
    </div>

    {#if error}
      <div class="iris-tint-err shrink-0 px-3 py-2 text-[11px]" role="alert">
        {error}
      </div>
    {/if}

    <!-- Favorites + Provider list (scrolls internally) -->
    <div class="min-h-0 flex-1 overflow-y-auto px-2 py-2">
      {#if defaultOption}
        <div class="iris-hairline-b mb-2 pb-2">
          <div class={noSelection ? 'iris-row-selected' : 'iris-row'}>
            <button
              type="button"
              data-nav
              data-picker-default
              disabled={saving}
              aria-pressed={noSelection}
              class="flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left iris-focus-ring focus:outline-none disabled:opacity-50"
              onclick={() => pick()}
            >
              <span class="min-w-0">
                <span class="flex min-w-0 items-center gap-1.5 text-[11px] font-medium {noSelection ? 'iris-ink' : 'iris-text'}">
                  <span class="truncate">{defaultOption.label}</span>
                  {#if defaultOption.model}
                    <ModelLabel
                      model={defaultOption.model}
                      provider={defaultOption.provider ?? null}
                      size="dense"
                      class="font-normal iris-dim"
                    />
                  {/if}
                </span>
                {#if defaultOption.hint}
                  <span class="block truncate text-[10px] iris-dim">{defaultOption.hint}</span>
                {/if}
              </span>
              {#if noSelection}
                <span class="shrink-0 text-[10px] iris-accent-ink">{activeLabel}</span>
              {/if}
            </button>
          </div>
        </div>
      {/if}

      <section aria-label="Favorites" class="iris-hairline-b mb-2 pb-2">
        <div class="mb-1 flex items-center gap-1.5 px-1.5 text-[10px] font-semibold uppercase tracking-wider iris-dim">
          <span style="color: var(--warn);">★</span>
          <span>Favorites</span>
        </div>
        {#if resolvedFavorites.length === 0}
          <p class="px-1.5 py-1 text-[11px] iris-dim">Star a model to pin it here.</p>
        {:else}
          <div class="space-y-0.5">
            {#each resolvedFavorites as fav, favIdx (fav.provider + ':' + fav.model)}
              {@const favActive = fav.available && isActiveModel(active, fav.provider, fav.model)}
              {@const favBlocked = favActive ? null : findDisabledModel(disabledModels, fav.provider, fav.model)}
              <div
                class="flex items-center {favActive
                  ? 'iris-row-selected'
                  : fav.available
                    ? 'iris-row'
                    : ''}"
              >
                <button
                  type="button"
                  data-nav
                  disabled={saving || !fav.available || favBlocked !== null}
                  class="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left iris-focus-ring focus:outline-none disabled:cursor-not-allowed {fav.available
                    ? 'disabled:opacity-50'
                    : ''}"
                  title={!fav.available
                    ? 'No longer offered by the gateway'
                    : (favBlocked?.reason ?? undefined)}
                  onclick={() => pick(fav.provider, fav.model)}
                >
                  <ModelLabel
                    model={fav.model}
                    provider={fav.provider}
                    providerName={fav.providerName}
                    tag={favoriteLabels[favIdx]?.tag ?? null}
                    class="text-[11.5px] {favActive
                      ? 'iris-ink'
                      : fav.available
                        ? 'iris-text'
                        : 'iris-dim line-through'}"
                  />
                  {#if !fav.available}
                    <span class="iris-pill shrink-0 px-1.5 py-0.5 text-[10px] iris-dim">
                      unavailable
                    </span>
                  {:else if favBlocked}
                    <span class="shrink-0 text-[10px]" data-picker-disabled-reason>{favBlocked.reason}</span>
                  {:else if favActive}
                    <span class="shrink-0 text-[10px] iris-accent-ink">{activeLabel}</span>
                  {/if}
                </button>
                {@render star(fav.provider, fav.model, true)}
              </div>
            {/each}
          </div>
        {/if}
      </section>

      {#if loading && !options}
        <p class="p-4 text-center text-xs iris-dim" role="status">Loading available providers…</p>
      {:else if !options}
        <div class="space-y-2 p-4 text-center text-xs iris-dim" role="status">
          <p class="select-text">
            {loadError ?? `Providers could not be loaded.${onRefresh ? ' Use ↻ to try again.' : ''}`}
          </p>
          {#if loadError && onRefresh}
            <button type="button" data-nav class="iris-control iris-focus-ring px-2.5 py-1 text-[11px]" onclick={onRefresh}>
              Try again
            </button>
          {/if}
        </div>
      {:else if groups.length === 0}
        <p class="p-4 text-center text-xs iris-dim">
          {searching ? 'No matching models found.' : 'The gateway returned no providers.'}
        </p>
      {:else}
        <div class="space-y-0.5">
          {#each groups as group, groupIdx (group.provider.slug)}
            {@const listId = `iris-model-group-${groupIdx}`}
            {@const brand = describeProvider(group.provider.slug, providerModels(group.provider))}
            <div>
              <button
                type="button"
                data-nav
                aria-expanded={group.expanded}
                aria-controls={listId}
                class="iris-wash-hover flex w-full items-center justify-between gap-2 rounded-md px-1.5 py-1.5 text-left iris-focus-ring focus:outline-none disabled:cursor-default"
                onclick={() => toggleProvider(group.provider.slug)}
                disabled={searching}
                title={searching ? 'Clear the search to collapse providers' : undefined}
              >
                <span class="flex min-w-0 items-center gap-1.5">
                  <span class="w-3 shrink-0 text-center text-[10px] iris-dim" aria-hidden="true">
                    {group.expanded ? '▾' : '▸'}
                  </span>
                  <LabIcon
                    icon={brand.icon}
                    label={brand.iconLabel}
                    muted={!group.connected}
                    class="text-[11px] iris-ink"
                  />
                  <span class="truncate text-[11px] font-semibold {group.connected ? 'iris-ink' : 'iris-muted'}">
                    {group.provider.name}
                  </span>
                  {#if group.provider.slug !== group.provider.name}
                    <span class="truncate font-mono text-[10px] iris-dim">{group.provider.slug}</span>
                  {/if}
                </span>
                <span class="flex shrink-0 items-center gap-1 text-[10px]">
                  {#if group.containsActive}
                    <span
                      class="iris-tint-accent inline-flex items-center gap-1 rounded-full px-1.5 py-0.5"
                      title="The {activeLabel} model is in this provider"
                    >
                      <span class="iris-dot-accent h-1.5 w-1.5 rounded-full"></span>
                      {activeLabel}
                    </span>
                  {/if}
                  {#if group.provider.isCurrent}
                    <span class="iris-tint-accent rounded-full px-1.5 py-0.5">default</span>
                  {/if}
                  {#if group.provider.authenticated === true}
                    <span class="iris-tint-ok rounded-full px-1.5 py-0.5">connected</span>
                  {:else if group.provider.isUserDefined}
                    <span class="iris-tint-info rounded-full px-1.5 py-0.5">custom</span>
                  {:else}
                    <span class="iris-pill px-1.5 py-0.5 iris-dim">not connected</span>
                  {/if}
                  <span
                    class="min-w-6 text-right font-mono iris-dim"
                    title={searching
                      ? `${group.models.length} of ${group.totalCount} models match`
                      : `${group.totalCount} models`}
                  >
                    {searching && group.models.length !== group.totalCount
                      ? `${group.models.length}/${group.totalCount}`
                      : group.totalCount}
                  </span>
                </span>
              </button>

              {#if group.expanded}
                <!-- Labelled over the provider's whole list, so a search never changes a name. -->
                {@const rowLabels = labelModelIds(providerModels(group.provider), group.provider.slug)}
                <div
                  id={listId}
                  class="mb-1 ml-3 space-y-0.5 pl-1.5"
                  style="border-left: 1px solid var(--glass-hairline);"
                >
                  {#if group.models.length === 0}
                    <p class="px-2 py-1 text-[11px] iris-dim">This provider lists no models.</p>
                  {/if}
                  {#each group.models as modelId (modelId)}
                    {@const isActive = isActiveModel(active, group.provider.slug, modelId)}
                    {@const blocked = isActive ? null : findDisabledModel(disabledModels, group.provider.slug, modelId)}
                    <div
                      class="flex items-center {isActive
                        ? 'iris-row-selected'
                        : 'iris-row'}"
                    >
                      <button
                        type="button"
                        data-nav
                        disabled={saving || blocked !== null}
                        title={blocked?.reason ?? undefined}
                        class="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left iris-focus-ring focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                        onclick={() => pick(group.provider.slug, modelId)}
                      >
                        <ModelLabel
                          model={modelId}
                          provider={group.provider.slug}
                          providerName={group.provider.name}
                          tag={rowLabels.get(modelId)?.tag ?? null}
                          class="text-[11.5px]"
                        />
                        {#if blocked}
                          <span class="shrink-0 text-[10px]" data-picker-disabled-reason>{blocked.reason}</span>
                        {:else if isActive}
                          <span class="shrink-0 text-[10px] iris-accent-ink">{activeLabel}</span>
                        {/if}
                      </button>
                      {@render star(
                        group.provider.slug,
                        modelId,
                        isFavorite(favorites, group.provider.slug, modelId),
                      )}
                    </div>
                  {/each}
                </div>
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </div>
{/if}
