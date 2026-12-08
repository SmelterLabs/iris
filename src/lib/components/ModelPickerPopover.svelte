<script lang="ts">
  import { tick } from 'svelte';
  import {
    buildProviderGroups,
    isActiveModel,
    isFavorite,
    resolveActiveModel,
    resolveFavorites,
  } from '../modelPicker';
  import { matchesShortcut } from '../shortcuts';
  import type { FavoriteModel, ModelOptionsResponse } from '../types';

  interface Props {
    open: boolean;
    /** The composer trigger the popover is anchored to; it opens upward above it. */
    anchor: HTMLElement | null;
    currentModel: string | null;
    currentProvider: string | null;
    options: ModelOptionsResponse | null;
    favorites: FavoriteModel[];
    loading: boolean;
    saving: boolean;
    error: string | null;
    /** `restoreFocus` is true when the picker was dismissed from the keyboard or by a pick. */
    onClose: (restoreFocus: boolean) => void;
    onRefresh: () => void;
    onToggleFavorite: (fav: FavoriteModel) => void;
    onSelect: (selection: {
      provider: string;
      model: string;
      reasoningEffort?: string;
    }) => Promise<void>;
  }

  let {
    open,
    anchor,
    currentModel,
    currentProvider,
    options,
    favorites,
    loading,
    saving,
    error,
    onClose,
    onRefresh,
    onToggleFavorite,
    onSelect,
  }: Props = $props();

  const EFFORT_LEVELS = [
    { value: '', label: 'Default' },
    { value: 'none', label: 'Off' },
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Med' },
    { value: 'high', label: 'High' },
  ];

  const EDGE_GAP = 8;
  const ANCHOR_GAP = 6;
  const MAX_WIDTH = 448;
  const MAX_HEIGHT = 560;

  let search = $state('');
  let reasoningEffort = $state<string>('');
  let expanded = $state<Set<string>>(new Set());
  let panelEl = $state<HTMLDivElement | null>(null);
  let searchEl = $state<HTMLInputElement | null>(null);
  let placement = $state({ left: EDGE_GAP, bottom: EDGE_GAP, width: MAX_WIDTH, maxHeight: MAX_HEIGHT });

  const active = $derived(resolveActiveModel(currentModel, currentProvider, options));
  const searching = $derived(search.trim().length > 0);
  const groups = $derived(buildProviderGroups(options, search, expanded, active));
  const resolvedFavorites = $derived(resolveFavorites(favorites, options));

  /** Keep the popover inside the window: anchored above the trigger, clamped to the edges. */
  function reposition() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(MAX_WIDTH, vw - EDGE_GAP * 2);
    const rect = anchor?.getBoundingClientRect();
    const anchorLeft = rect?.left ?? EDGE_GAP;
    const anchorTop = rect?.top ?? vh - EDGE_GAP;
    const left = Math.max(EDGE_GAP, Math.min(anchorLeft, vw - width - EDGE_GAP));
    // Never let the bottom edge leave the window, even if the trigger is scrolled away.
    const bottom = Math.max(EDGE_GAP, Math.min(vh - anchorTop + ANCHOR_GAP, vh - 160));
    const maxHeight = Math.max(120, Math.min(MAX_HEIGHT, vh - bottom - EDGE_GAP));
    placement = { left, bottom, width, maxHeight };
  }

  // Every open starts from a clean slate: no search, all providers collapsed, search focused.
  $effect(() => {
    if (!open) return;
    search = '';
    expanded = new Set();
    reposition();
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

    document.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeydown, true);
    window.addEventListener('resize', reposition);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeydown, true);
      window.removeEventListener('resize', reposition);
    };
  });

  function toggleProvider(slug: string) {
    const next = new Set(expanded);
    if (next.has(slug)) next.delete(slug);
    else next.add(slug);
    expanded = next;
  }

  async function pick(providerSlug: string, modelId: string) {
    if (saving) return;
    try {
      await onSelect({
        provider: providerSlug,
        model: modelId,
        reasoningEffort: reasoningEffort || undefined,
      });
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
  <button
    type="button"
    class="iris-wash-hover shrink-0 rounded px-1.5 py-1 text-xs leading-none focus:outline-none {starred
      ? ''
      : 'iris-dim'}"
    style={starred ? 'color: var(--warn);' : ''}
    aria-pressed={starred}
    aria-label={starred
      ? `Remove ${model} (${provider}) from favorites`
      : `Add ${model} (${provider}) to favorites`}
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
    class="iris-float fixed z-50 flex flex-col overflow-hidden"
    style="left: {placement.left}px; bottom: {placement.bottom}px; width: {placement.width}px; max-height: {placement.maxHeight}px;"
    onkeydown={handlePanelKeydown}
  >
    <!-- Header -->
    <div class="iris-hairline-b flex shrink-0 items-center justify-between gap-2 px-3 py-2">
      <div class="min-w-0">
        <h3 class="text-xs font-semibold iris-ink">Session Model &amp; Provider</h3>
        <p class="truncate text-[11px] iris-dim">
          Active: <span class="font-mono iris-text">{active.model ?? 'default'}</span>
          {#if active.provider}
            <span class="iris-dim">({active.provider})</span>
          {/if}
        </p>
      </div>
      <div class="flex shrink-0 items-center gap-1.5">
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

      <div class="flex flex-wrap items-center gap-1" role="group" aria-label="Reasoning effort">
        <span class="text-[10px] uppercase tracking-wider iris-dim">Reasoning:</span>
        {#each EFFORT_LEVELS as lvl (lvl.value)}
          <button
            type="button"
            aria-pressed={reasoningEffort === lvl.value}
            class="px-2 py-0.5 text-[10px] {reasoningEffort === lvl.value
              ? 'iris-pill-active font-medium'
              : 'iris-pill'}"
            onclick={() => (reasoningEffort = lvl.value)}
          >
            {lvl.label}
          </button>
        {/each}
      </div>
    </div>

    {#if error}
      <div class="iris-tint-err shrink-0 px-3 py-2 text-[11px]" role="alert">
        {error}
      </div>
    {/if}

    <!-- Favorites + Provider list (scrolls internally) -->
    <div class="min-h-0 flex-1 overflow-y-auto px-2 py-2">
      <section aria-label="Favorites" class="iris-hairline-b mb-2 pb-2">
        <div class="mb-1 flex items-center gap-1.5 px-1.5 text-[10px] font-semibold uppercase tracking-wider iris-dim">
          <span style="color: var(--warn);">★</span>
          <span>Favorites</span>
        </div>
        {#if resolvedFavorites.length === 0}
          <p class="px-1.5 py-1 text-[11px] iris-dim">Star a model to pin it here.</p>
        {:else}
          <div class="space-y-0.5">
            {#each resolvedFavorites as fav (fav.provider + ':' + fav.model)}
              {@const favActive = fav.available && isActiveModel(active, fav.provider, fav.model)}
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
                  disabled={saving || !fav.available}
                  class="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left focus:outline-none disabled:cursor-not-allowed {fav.available
                    ? 'disabled:opacity-50'
                    : ''}"
                  title={fav.available ? `${fav.model} (${fav.providerName})` : 'No longer offered by the gateway'}
                  onclick={() => pick(fav.provider, fav.model)}
                >
                  <span class="flex min-w-0 items-baseline gap-1.5">
                    <span
                      class="truncate font-mono text-[11px] {favActive
                        ? 'iris-ink'
                        : fav.available
                          ? 'iris-text'
                          : 'iris-dim line-through'}"
                    >
                      {fav.model}
                    </span>
                    <span class="shrink-0 text-[10px] iris-dim">{fav.providerName}</span>
                  </span>
                  {#if !fav.available}
                    <span class="iris-pill shrink-0 px-1.5 py-0.5 text-[10px] iris-dim">
                      unavailable
                    </span>
                  {:else if favActive}
                    <span class="shrink-0 text-[10px] iris-accent-ink">active</span>
                  {/if}
                </button>
                {@render star(fav.provider, fav.model, true)}
              </div>
            {/each}
          </div>
        {/if}
      </section>

      {#if loading && !options}
        <p class="p-4 text-center text-xs iris-dim">Loading available providers…</p>
      {:else if !options}
        <p class="p-4 text-center text-xs iris-dim">
          Providers could not be loaded. Use ↻ to try again.
        </p>
      {:else if groups.length === 0}
        <p class="p-4 text-center text-xs iris-dim">
          {searching ? 'No matching models found.' : 'The gateway returned no providers.'}
        </p>
      {:else}
        <div class="space-y-0.5">
          {#each groups as group, groupIdx (group.provider.slug)}
            {@const listId = `iris-model-group-${groupIdx}`}
            <div>
              <button
                type="button"
                data-nav
                aria-expanded={group.expanded}
                aria-controls={listId}
                class="iris-wash-hover flex w-full items-center justify-between gap-2 rounded-md px-1.5 py-1.5 text-left focus:outline-none disabled:cursor-default"
                onclick={() => toggleProvider(group.provider.slug)}
                disabled={searching}
                title={searching ? 'Clear the search to collapse providers' : undefined}
              >
                <span class="flex min-w-0 items-center gap-1.5">
                  <span class="w-3 shrink-0 text-center text-[10px] iris-dim" aria-hidden="true">
                    {group.expanded ? '▾' : '▸'}
                  </span>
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
                      title="The active model is in this provider"
                    >
                      <span class="iris-dot-accent h-1.5 w-1.5 rounded-full"></span>
                      active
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
                    <div
                      class="flex items-center {isActive
                        ? 'iris-row-selected'
                        : 'iris-row'}"
                    >
                      <button
                        type="button"
                        data-nav
                        disabled={saving}
                        class="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left focus:outline-none disabled:opacity-50"
                        onclick={() => pick(group.provider.slug, modelId)}
                      >
                        <span class="truncate font-mono text-[11px]">{modelId}</span>
                        {#if isActive}
                          <span class="shrink-0 text-[10px] iris-accent-ink">active</span>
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
