<script lang="ts">
  import { tick } from 'svelte';
  import {
    buildProviderGroups,
    isActiveModel,
    isFavorite,
    resolveActiveModel,
    resolveFavorites,
  } from '../modelPicker';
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
      if (e.key === 'Escape') {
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
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    if (!panelEl) return;
    const stops = Array.from(panelEl.querySelectorAll<HTMLElement>('[data-nav]:not(:disabled)'));
    if (stops.length === 0) return;
    const idx = stops.indexOf(document.activeElement as HTMLElement);
    const nextIdx =
      e.key === 'ArrowDown'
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
    class="shrink-0 rounded px-1.5 py-1 text-xs leading-none transition focus:outline-none focus-visible:ring-1 focus-visible:ring-indigo-500 {starred
      ? 'text-amber-400 hover:text-amber-300'
      : 'text-zinc-600 hover:text-zinc-300'}"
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
    class="fixed z-50 flex flex-col overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950 shadow-2xl"
    style="left: {placement.left}px; bottom: {placement.bottom}px; width: {placement.width}px; max-height: {placement.maxHeight}px;"
    onkeydown={handlePanelKeydown}
  >
    <!-- Header -->
    <div class="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-800/80 px-3 py-2">
      <div class="min-w-0">
        <h3 class="text-xs font-semibold text-zinc-100">Session Model &amp; Provider</h3>
        <p class="truncate text-[11px] text-zinc-500">
          Active: <span class="font-mono text-zinc-300">{active.model ?? 'default'}</span>
          {#if active.provider}
            <span class="text-zinc-500">({active.provider})</span>
          {/if}
        </p>
      </div>
      <div class="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          class="rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-50"
          onclick={onRefresh}
          disabled={loading}
          aria-label="Refresh providers and models"
          title="Refresh providers and models"
        >
          {loading ? '…' : '↻'}
        </button>
        <button
          type="button"
          class="rounded px-1.5 py-0.5 text-sm text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
          onclick={() => onClose(true)}
          aria-label="Close model picker"
          title="Close (Esc)"
        >
          ×
        </button>
      </div>
    </div>

    <!-- Search + Reasoning Effort -->
    <div class="shrink-0 space-y-2 border-b border-zinc-800/80 px-3 py-2">
      <input
        bind:this={searchEl}
        bind:value={search}
        data-nav
        type="text"
        placeholder="Search models or providers…"
        aria-label="Search models or providers"
        class="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
      />

      <div class="flex flex-wrap items-center gap-1" role="group" aria-label="Reasoning effort">
        <span class="text-[10px] uppercase tracking-wider text-zinc-500">Reasoning:</span>
        {#each EFFORT_LEVELS as lvl (lvl.value)}
          <button
            type="button"
            aria-pressed={reasoningEffort === lvl.value}
            class="rounded px-1.5 py-0.5 text-[10px] transition {reasoningEffort === lvl.value
              ? 'bg-indigo-600 text-white'
              : 'bg-zinc-900 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200'}"
            onclick={() => (reasoningEffort = lvl.value)}
          >
            {lvl.label}
          </button>
        {/each}
      </div>
    </div>

    {#if error}
      <div class="shrink-0 border-b border-red-500/30 bg-red-950/40 px-3 py-2 text-[11px] text-red-200" role="alert">
        {error}
      </div>
    {/if}

    <!-- Favorites + Provider list (scrolls internally) -->
    <div class="min-h-0 flex-1 overflow-y-auto px-2 py-2">
      <section aria-label="Favorites" class="mb-2 border-b border-zinc-800/80 pb-2">
        <div class="mb-1 flex items-center gap-1.5 px-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
          <span class="text-amber-400">★</span>
          <span>Favorites</span>
        </div>
        {#if resolvedFavorites.length === 0}
          <p class="px-1.5 py-1 text-[11px] text-zinc-500">Star a model to pin it here.</p>
        {:else}
          <div class="space-y-0.5">
            {#each resolvedFavorites as fav (fav.provider + ':' + fav.model)}
              {@const favActive = fav.available && isActiveModel(active, fav.provider, fav.model)}
              <div
                class="flex items-center rounded-md {favActive
                  ? 'bg-indigo-600/25 ring-1 ring-indigo-500/50'
                  : fav.available
                    ? 'hover:bg-zinc-900'
                    : ''}"
              >
                <button
                  type="button"
                  data-nav
                  disabled={saving || !fav.available}
                  class="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left focus:outline-none focus-visible:ring-1 focus-visible:ring-indigo-500 disabled:cursor-not-allowed {fav.available
                    ? 'disabled:opacity-50'
                    : ''}"
                  title={fav.available ? `${fav.model} (${fav.providerName})` : 'No longer offered by the gateway'}
                  onclick={() => pick(fav.provider, fav.model)}
                >
                  <span class="flex min-w-0 items-baseline gap-1.5">
                    <span
                      class="truncate font-mono text-[11px] {favActive
                        ? 'text-indigo-200'
                        : fav.available
                          ? 'text-zinc-200'
                          : 'text-zinc-500 line-through'}"
                    >
                      {fav.model}
                    </span>
                    <span class="shrink-0 text-[10px] text-zinc-500">{fav.providerName}</span>
                  </span>
                  {#if !fav.available}
                    <span class="shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">
                      unavailable
                    </span>
                  {:else if favActive}
                    <span class="shrink-0 text-[10px] text-indigo-300">active</span>
                  {/if}
                </button>
                {@render star(fav.provider, fav.model, true)}
              </div>
            {/each}
          </div>
        {/if}
      </section>

      {#if loading && !options}
        <p class="p-4 text-center text-xs text-zinc-500">Loading available providers…</p>
      {:else if !options}
        <p class="p-4 text-center text-xs text-zinc-500">
          Providers could not be loaded. Use ↻ to try again.
        </p>
      {:else if groups.length === 0}
        <p class="p-4 text-center text-xs text-zinc-500">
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
                class="flex w-full items-center justify-between gap-2 rounded-md px-1.5 py-1.5 text-left transition hover:bg-zinc-900 focus:outline-none focus-visible:ring-1 focus-visible:ring-indigo-500 disabled:cursor-default"
                onclick={() => toggleProvider(group.provider.slug)}
                disabled={searching}
                title={searching ? 'Clear the search to collapse providers' : undefined}
              >
                <span class="flex min-w-0 items-center gap-1.5">
                  <span class="w-3 shrink-0 text-center text-[10px] text-zinc-500" aria-hidden="true">
                    {group.expanded ? '▾' : '▸'}
                  </span>
                  <span class="truncate text-[11px] font-semibold {group.connected ? 'text-zinc-200' : 'text-zinc-400'}">
                    {group.provider.name}
                  </span>
                  {#if group.provider.slug !== group.provider.name}
                    <span class="truncate font-mono text-[10px] text-zinc-500">{group.provider.slug}</span>
                  {/if}
                </span>
                <span class="flex shrink-0 items-center gap-1 text-[10px]">
                  {#if group.containsActive}
                    <span
                      class="inline-flex items-center gap-1 rounded bg-indigo-600/25 px-1.5 py-0.5 text-indigo-200 ring-1 ring-indigo-500/50"
                      title="The active model is in this provider"
                    >
                      <span class="h-1.5 w-1.5 rounded-full bg-indigo-400"></span>
                      active
                    </span>
                  {/if}
                  {#if group.provider.isCurrent}
                    <span class="rounded bg-indigo-500/20 px-1.5 py-0.5 text-indigo-300">default</span>
                  {/if}
                  {#if group.provider.authenticated === true}
                    <span class="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-300">connected</span>
                  {:else if group.provider.isUserDefined}
                    <span class="rounded bg-sky-500/15 px-1.5 py-0.5 text-sky-300">custom</span>
                  {:else}
                    <span class="rounded bg-zinc-800 px-1.5 py-0.5 text-zinc-400">not connected</span>
                  {/if}
                  <span
                    class="min-w-6 text-right font-mono text-zinc-500"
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
                <div id={listId} class="mb-1 ml-3 space-y-0.5 border-l border-zinc-800/80 pl-1.5">
                  {#if group.models.length === 0}
                    <p class="px-2 py-1 text-[11px] text-zinc-500">This provider lists no models.</p>
                  {/if}
                  {#each group.models as modelId (modelId)}
                    {@const isActive = isActiveModel(active, group.provider.slug, modelId)}
                    <div
                      class="flex items-center rounded-md transition {isActive
                        ? 'bg-indigo-600/25 ring-1 ring-indigo-500/50'
                        : 'hover:bg-zinc-900'}"
                    >
                      <button
                        type="button"
                        data-nav
                        disabled={saving}
                        class="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left focus:outline-none focus-visible:ring-1 focus-visible:ring-indigo-500 disabled:opacity-50 {isActive
                          ? 'text-indigo-200'
                          : 'text-zinc-300 hover:text-zinc-100'}"
                        onclick={() => pick(group.provider.slug, modelId)}
                      >
                        <span class="truncate font-mono text-[11px]">{modelId}</span>
                        {#if isActive}
                          <span class="shrink-0 text-[10px] text-indigo-300">active</span>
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
