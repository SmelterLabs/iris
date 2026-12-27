<script lang="ts">
  import { flushSync, tick, untrack } from 'svelte';
  import { portal } from '../menuKeys';
  import {
    buildProviderGroups,
    computePopoverPlacement,
    favoriteKey,
    findDisabledModel,
    initiallyExpanded,
    isActiveModel,
    isProviderConnected,
    providerModelEfforts,
    resolveFavorites,
    resolvePickerEffort,
    resolvePickerSelection,
    sortProviders,
    type ModelPickerSelection,
    type PickerDefaultOption,
    type PickerDisabledModel,
    type PopoverPlacement,
    type PopoverSide,
    type ProviderGroup,
  } from '../modelPicker';
  import {
    describeProvider,
    labelModels,
    modelAccessibleName,
    modelMatchesSearch,
  } from '../modelDisplay';
  import {
    computeBrowseSectionLayout,
    computeVirtualWindow,
    createProviderCatalogCache,
    DEFAULT_ROW_HEIGHT,
    DEFAULT_VIEWPORT_HEIGHT,
    scrollOffsetForItem,
    VIRTUAL_ROW_THRESHOLD,
    type VirtualWindow,
  } from '../modelPickerWindow';
  import {
    DEFAULT_REASONING_EFFORT,
    effortInEffect,
    effortText,
    type ReasoningEffort,
  } from '../reasoningEffort';
  import { matchesShortcut } from '../shortcuts';
  import { customEndpoints } from '../ipc';
  import { applyLocalModel, canUnload, LOCAL_MODEL_CHECKING, localModelRuntime, managedModel, planLocalModel, type LocalModelEntry, type LocalModelPlan, type LocalModelProgress } from '../localModels';
  import { listenEvent } from '../transport';
  import type { FavoriteModel, ModelOptionsResponse, ModelProviderOption } from '../types';
  import LabIcon from './LabIcon.svelte';
  import LocalModelConfirm from './LocalModelConfirm.svelte';
  import ModelLabel from './ModelLabel.svelte';
  import SidebarIcon from './SidebarIcon.svelte';

  /**
   * The popover half of the shared model picker. Surfaces do not use it directly: they
   * render `ModelPicker.svelte`, which pairs it with its trigger button.
   *
   * Top to bottom: the search box, favorites, the providers with their models, and (where a
   * choice can carry one) the reasoning effort of the model in use. Every click applies at
   * once and closes the picker; nothing is staged.
   */
  interface Props {
    open: boolean;
    /** The trigger the popover is anchored to. */
    anchor: HTMLElement | null;
    /** Side of the trigger to open on when both sides have room. */
    prefer: PopoverSide;
    /** What is being chosen, read out as the heading of the dialog. */
    title: string;
    /** Word that marks the chosen model: "active" for a session, "selected" elsewhere. */
    activeLabel: string;
    /** One line under the search box saying whose models are listed. */
    sourceNote: string | null;
    showReasoning: boolean;
    /** When true alongside `showReasoning`, offers an explicit "Inherit" effort option. */
    allowInheritEffort?: boolean;
    /** The level sent for what is being picked for; null when none was sent. */
    reasoningEffort: string | null;
    /** The level a picked model gets while none was sent: the one the user last chose. */
    usualEffort: string | null;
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
    localModelContext?: { agentId: string; sessionKey: string } | null;
  }

  let {
    open,
    anchor,
    prefer,
    title,
    activeLabel,
    sourceNote,
    showReasoning,
    allowInheritEffort = false,
    reasoningEffort,
    usualEffort,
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
    localModelContext = null,
  }: Props = $props();

  /** One model row: where it is offered and how it is labelled in its list. */
  interface Row {
    provider: ModelProviderOption | undefined;
    providerSlug: string;
    providerName: string;
    model: string;
    tag: string | null;
    /** False for a favorite the gateway no longer offers. */
    available: boolean;
    starred: boolean;
    /** A starred row outside Favorites keeps its star in view, as the sign that it is one. */
    showStar: boolean;
    navId?: string;
  }

  interface SearchMatch {
    provider: ModelProviderOption | undefined;
    providerSlug: string;
    providerName: string;
    model: string;
    favoriteTag: string | null;
    available: boolean;
    starred: boolean;
    connected: boolean;
  }

  interface NavStop {
    id: string;
    virtual?: { listKey: string; index: number };
  }

  const catalogCache = createProviderCatalogCache();

  let search = $state('');
  let expanded = $state<Set<string>>(new Set());
  let showUnconnected = $state(false);
  let panelEl = $state<HTMLDivElement | null>(null);
  let listEl = $state<HTMLDivElement | null>(null);
  let searchEl = $state<HTMLInputElement | null>(null);
  let placement = $state<PopoverPlacement>(
    computePopoverPlacement(null, { width: 1024, height: 768 }, 'above'),
  );
  let listScrollTop = $state(0);
  let viewportHeight = $state(DEFAULT_VIEWPORT_HEIGHT);
  let rowHeight = $state(DEFAULT_ROW_HEIGHT);
  let headerHeight = $state(DEFAULT_ROW_HEIGHT);
  let headingHeight = $state(24);
  let defaultHeight = $state(DEFAULT_ROW_HEIGHT);
  let pinnedRow = $state<{ listKey: string; index: number } | null>(null);

  const active = $derived(
    unset
      ? { model: null, provider: null }
      : resolvePickerSelection(currentModel, currentProvider, options, defaultOption !== null),
  );
  const noSelection = $derived(defaultOption !== null && !active.model);
  const query = $derived(search.trim().toLowerCase());
  const searching = $derived(query.length > 0);
  const sortedProviders = $derived(options ? sortProviders(options.providers) : []);
  const groups = $derived(buildProviderGroups(options, '', expanded, active));
  const connectedGroups = $derived(groups.filter((g) => g.connected));
  const otherGroups = $derived(groups.filter((g) => !g.connected));
  const providerBySlug = $derived(new Map((options?.providers ?? []).map((p) => [p.slug, p])));
  const providerIndexBySlug = $derived(new Map(groups.map((g, i) => [g.provider.slug, i])));
  const favoriteKeys = $derived(new Set(favorites.map(favoriteKey)));
  let endpointModels = $state<Record<string, string[]>>({});
  let localEntries = $state<LocalModelEntry[]>([]);
  let localLoading = $state(false);
  let localListFailed = $state(false);
  let localError = $state('');
  let localProgress = $state('');
  let localBusy = $state(false);
  let refreshStatus = $state(0);
  let pending = $state<{ entry: LocalModelEntry; plan: LocalModelPlan; selection: ModelPickerSelection | null; scope: string; generation: number } | null>(null);
  let cancelButton = $state<HTMLButtonElement | null>(null);
  let generation = 0;
  // Separate from the list refresh above: a background status refresh must not discard the
  // result of a load the user started. Only changing chats does.
  let operation = 0;
  // The caller may pass a new context object for the same chat on every refresh of its own
  // state. Effects follow these values, so only a real change of chat or agent re-runs them.
  const localScope = $derived(localModelContext?.sessionKey ?? null);
  const localAgentId = $derived(localModelContext?.agentId ?? null);
  const hasLocalProviders = $derived(!!options?.providers.some((provider) => provider.isUserDefined));

  $effect(() => {
    if (!open || !localScope || !localAgentId || !hasLocalProviders) return;
    void refreshStatus;
    const agentId = localAgentId;
    const epoch = ++generation;
    localLoading = true;
    localListFailed = false;
    void localModelRuntime(agentId, { action: 'list', probe: true }).then((reply) => {
      if (generation === epoch) { localEntries = reply.entries; localLoading = false; }
    }).catch((err) => { if (generation === epoch) { localLoading = false; localListFailed = true; localError = String(err); } });
    return () => { generation++; };
  });

  $effect(() => {
    void localScope;
    operation++;
    pending = null;
  });

  $effect(() => {
    if (!open) { pending = null; localError = ''; localEntries = []; }
  });

  $effect(() => { if (pending && !localBusy) cancelButton?.focus(); });

  $effect(() => {
    if (!open || !localAgentId || !hasLocalProviders) return;
    const agentId = localAgentId;
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void listenEvent<LocalModelProgress>('iris://local-model-progress', ({ payload }) => {
      if (!disposed && localBusy && payload.agentId === agentId) localProgress = `${payload.phase}…`;
    }).then((stop) => { if (disposed) stop(); else unsubscribe = stop; })
      .catch((err) => { if (!disposed) localError = String(err); });
    return () => { disposed = true; unsubscribe?.(); };
  });

  // One request per represented profile, only while the picker is open. A late response
  // from a closed picker or a previous profile cannot mark a different endpoint ready.
  $effect(() => {
    if (!open) return;
    void refreshStatus;
    const providers = (options?.providers ?? []).filter((p) => p.isUserDefined);
    endpointModels = {};
    const byAgent = new Map<string, ModelProviderOption[]>();
    for (const p of providers) {
      for (const id of p.endpointAgentIds ?? []) {
        byAgent.set(id, [...(byAgent.get(id) ?? []), p]);
      }
    }
    let active = true;
    for (const [agentId, rows] of byAgent) {
      const ids = [...new Set(rows.flatMap((p) => [p.slug, ...(p.aliases ?? [])]))];
      void customEndpoints(agentId, { action: 'status', ids }).then((reply) => {
        if (!active || !reply.bridgeAvailable) return;
        const next: Record<string, string[]> = {};
        for (const p of rows) {
          const endpoint = reply.endpoints.find((entry) =>
            entry.id === p.slug || (p.aliases ?? []).includes(entry.id));
          if (endpoint) next[p.slug] = [...new Set([...(endpointModels[p.slug] ?? []), ...(endpoint.models ?? [])])];
        }
        endpointModels = { ...endpointModels, ...next };
      }).catch(() => { /* Status is unavailable; the catalog remains usable. */ });
    }
    return () => { active = false; };
  });
  // Favorites mix providers, so the same model can be listed twice; the labels tell them apart.
  const favoriteRows = $derived.by(() => {
    const resolved = resolveFavorites(favorites, options);
    const labels = labelModels(resolved);
    return resolved.map(
      (fav, i): Row => ({
        provider: providerBySlug.get(fav.provider),
        providerSlug: fav.provider,
        providerName: fav.providerName,
        model: fav.model,
        tag: labels[i]?.tag ?? null,
        available: fav.available,
        starred: true,
        showStar: false,
      }),
    );
  });
  /**
   * While searching: every match in one list, favorites first, each row saying which
   * provider offers it. A favorite is listed once, in its place among the favorites.
   * Provider disambiguation tags are resolved lazily from `catalogCache` for rendered rows.
   */
  const searchMatches = $derived.by((): SearchMatch[] => {
    if (!searching) return [];
    const rows: SearchMatch[] = [];
    for (const row of favoriteRows) {
      if (
        row.providerName.toLowerCase().includes(query) ||
        modelMatchesSearch(row.model, query, { provider: row.providerSlug })
      ) {
        rows.push({
          provider: row.provider,
          providerSlug: row.providerSlug,
          providerName: row.providerName,
          model: row.model,
          favoriteTag: row.tag,
          available: row.available,
          starred: true,
          connected: !row.provider || isProviderConnected(row.provider),
        });
      }
    }
    for (const provider of sortedProviders) {
      const matched = catalogCache.filterModels(provider, query);
      if (matched.length === 0) continue;
      const connected = isProviderConnected(provider);
      for (const model of matched) {
        if (favoriteKeys.has(favoriteKey({ provider: provider.slug, model }))) continue;
        rows.push({
          provider,
          providerSlug: provider.slug,
          providerName: provider.name,
          model,
          favoriteTag: null,
          available: true,
          starred: false,
          connected,
        });
      }
    }
    return rows;
  });

  const needsVirtual = $derived(
    searching
      ? searchMatches.length > VIRTUAL_ROW_THRESHOLD
      : favoriteRows.length > VIRTUAL_ROW_THRESHOLD ||
        groups.some((g) => g.expanded && g.models.length > VIRTUAL_ROW_THRESHOLD),
  );

  const browseLayout = $derived.by(() =>
    searching || !needsVirtual
      ? { favoritesTop: 4, groupTops: new Map<string, number>() }
      : computeBrowseSectionLayout(
          defaultOption !== null,
          favoriteRows.length,
          connectedGroups,
          showUnconnected,
          otherGroups,
          { rowHeight, headerHeight, headingHeight, defaultHeight },
        ),
  );

  const searchWindow = $derived(
    computeVirtualWindow(searchMatches.length, listScrollTop - 4, viewportHeight, rowHeight, {
      pinnedIndex: pinnedRow?.listKey === 'search' ? pinnedRow.index : null,
    }),
  );

  const favoritesWindow = $derived(
    computeVirtualWindow(
      favoriteRows.length,
      listScrollTop - browseLayout.favoritesTop,
      viewportHeight,
      rowHeight,
      { pinnedIndex: pinnedRow?.listKey === 'favorites' ? pinnedRow.index : null },
    ),
  );

  function providerWindow(slug: string, count: number): VirtualWindow {
    const top = browseLayout.groupTops.get(slug) ?? 0;
    return computeVirtualWindow(count, listScrollTop - top, viewportHeight, rowHeight, {
      pinnedIndex: pinnedRow?.listKey === `group:${slug}` ? pinnedRow.index : null,
    });
  }

  function searchMatchTag(match: SearchMatch): string {
    // Labelled over the provider's whole list (cached per provider), so a search never changes a name.
    const baseTag = match.starred
      ? match.favoriteTag
      : (match.provider ? (catalogCache.getLabels(match.provider).get(match.model)?.tag ?? null) : null);
    const offeredBy = match.connected ? match.providerName : `${match.providerName} · not connected`;
    return baseTag && baseTag !== match.providerName ? `${baseTag} · ${offeredBy}` : offeredBy;
  }
  /**
   * The level a click on a model row asks for, fitted to that model: the one in use, else
   * the one the user last chose, else the default level.
   */
  const carried = $derived(reasoningEffort ?? (usualEffort || DEFAULT_REASONING_EFFORT));
  /** What the effort control applies to: the model in use, or the one the default stands for. */
  const effort = $derived(
    showReasoning
      ? resolvePickerEffort(
          options,
          active.model
            ? active
            : { model: defaultOption?.model ?? null, provider: defaultOption?.provider ?? null },
          reasoningEffort,
        )
      : null,
  );
  /** The one level of the effort control the arrow keys land on. */
  const effortStop = $derived<ReasoningEffort | 'inherit' | null>(
    effort
      ? effort.current !== null
        ? effort.current
        : allowInheritEffort
          ? 'inherit'
          : effortInEffect(effort.levels, carried)
      : null,
  );
  const listKnown = $derived(options !== null);

  function activeScrollContainer(): HTMLElement | null {
    if (!panelEl || !listEl) return listEl ?? panelEl;
    // Matches `@media (max-height: 499.98px)` where `.iris-picker` scrolls as a whole.
    return window.innerHeight < 500 ? panelEl : listEl;
  }

  function measureMetrics() {
    if (!needsVirtual) return;
    const container = activeScrollContainer();
    if (container && container.clientHeight > 0 && Math.abs(container.clientHeight - viewportHeight) >= 1) {
      viewportHeight = container.clientHeight;
    }
    const rowEl = panelEl?.querySelector<HTMLElement>('[data-picker-row]');
    if (rowEl) {
      const h = rowEl.getBoundingClientRect().height;
      if (h > 0 && Math.abs(h - rowHeight) >= 1) rowHeight = h;
    }
    if (!searching) {
      const provEl = panelEl?.querySelector<HTMLElement>('.iris-picker-provider');
      if (provEl) {
        const h = provEl.getBoundingClientRect().height;
        if (h > 0 && Math.abs(h - headerHeight) >= 1) headerHeight = h;
      }
      const headingEl = panelEl?.querySelector<HTMLElement>('.iris-picker-heading');
      if (headingEl) {
        const h = headingEl.getBoundingClientRect().height;
        if (h > 0 && Math.abs(h - headingHeight) >= 1) headingHeight = h;
      }
      const defEl = panelEl?.querySelector<HTMLElement>('[data-picker-default]');
      if (defEl) {
        const h = defEl.getBoundingClientRect().height;
        if (h > 0 && Math.abs(h - defaultHeight) >= 1) defaultHeight = h;
      }
    }
  }

  function virtualRowBounds(listKey: string, index: number): { top: number; height: number } {
    let base = 0;
    if (listKey === 'favorites') {
      base = browseLayout.favoritesTop;
    } else if (listKey.startsWith('group:')) {
      base = browseLayout.groupTops.get(listKey.slice(6)) ?? 0;
    }
    return { top: base + index * rowHeight, height: rowHeight };
  }

  function handleContainerScroll(e: Event) {
    if (!needsVirtual) return;
    const target = e.currentTarget as HTMLElement | null;
    if (!target || target !== activeScrollContainer()) return;
    const nextTop = target.scrollTop;
    if (pinnedRow) pinnedRow = null;
    const atBottom = target.scrollHeight > 0 && nextTop + target.clientHeight >= target.scrollHeight - 2;
    if (nextTop === 0 || atBottom || Math.abs(nextTop - listScrollTop) >= rowHeight) {
      listScrollTop = nextTop;
    }
    if (panelEl && document.activeElement === document.body) {
      panelEl.focus({ preventScroll: true });
    }
  }

  /** Keep the popover inside the window: beside the trigger, flipped and clamped as needed. */
  function reposition() {
    placement = computePopoverPlacement(
      anchor?.getBoundingClientRect() ?? null,
      { width: window.innerWidth, height: window.innerHeight },
      prefer,
    );
  }

  $effect(() => {
    if (options) catalogCache.prune(options.providers);
  });

  // Reset scroll position whenever the search query changes so matches start from the top.
  $effect(() => {
    void query;
    untrack(() => {
      pinnedRow = null;
      listScrollTop = 0;
      if (listEl) listEl.scrollTop = 0;
      if (panelEl) panelEl.scrollTop = 0;
    });
  });

  // Every open starts with an empty search and the search box focused.
  $effect(() => {
    if (!open) return;
    untrack(() => {
      search = '';
      pinnedRow = null;
      listScrollTop = 0;
      if (window.matchMedia?.('(pointer: coarse)').matches) {
        rowHeight = 44;
        headerHeight = 44;
      } else {
        rowHeight = DEFAULT_ROW_HEIGHT;
        headerHeight = DEFAULT_ROW_HEIGHT;
      }
      reposition();
    });
    void tick().then(() => searchEl?.focus());
  });

  $effect(() => {
    if (!open || !needsVirtual || !listEl || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measureMetrics());
    ro.observe(listEl);
    return () => ro.disconnect();
  });

  // Every open (and a model list that arrives while open) shows where the chosen model is:
  // its provider opened unless the model is among the favorites, everything else collapsed.
  $effect(() => {
    if (!open || !listKnown) return;
    let activeTarget: { listKey: string; index: number } | null = null;
    untrack(() => {
      expanded = initiallyExpanded(options, active, favorites);
      const holder = [...expanded].map((slug) => providerBySlug.get(slug))[0];
      showUnconnected = holder !== undefined && !isProviderConnected(holder);
      if (active.model) {
        const favIdx = favoriteRows.findIndex(
          (r) => r.available && isActiveModel(active, r.providerSlug, r.model),
        );
        if (favIdx >= 0 && favoriteRows.length > VIRTUAL_ROW_THRESHOLD) {
          activeTarget = { listKey: 'favorites', index: favIdx };
        } else if (holder) {
          const models = catalogCache.getModels(holder);
          const idx = models.indexOf(active.model);
          if (idx >= 0 && models.length > VIRTUAL_ROW_THRESHOLD) {
            activeTarget = { listKey: `group:${holder.slug}`, index: idx };
          }
        }
      }
      if (activeTarget) {
        pinnedRow = activeTarget;
      }
    });
    void tick().then(() => {
      if (!open || !panelEl) return;
      measureMetrics();
      if (activeTarget) {
        const { top, height } = virtualRowBounds(activeTarget.listKey, activeTarget.index);
        const container = activeScrollContainer();
        if (container) {
          const viewH = container.clientHeight || DEFAULT_VIEWPORT_HEIGHT;
          const nextTop = scrollOffsetForItem(container.scrollTop, viewH, top, height);
          container.scrollTop = nextTop;
          listScrollTop = nextTop;
        }
        flushSync();
      }
      panelEl.querySelector('[data-current="true"]')?.scrollIntoView?.({ block: 'nearest' });
    });
  });

  $effect(() => {
    if (!open) return;

    const handlePointerDown = (e: PointerEvent) => {
      if (localBusy) return;
      const target = e.target as Node | null;
      if (!target) return;
      if (panelEl?.contains(target) || anchor?.contains(target)) return;
      onClose(false);
    };
    const handleKeydown = (e: KeyboardEvent) => {
      if (matchesShortcut(e, 'modelPicker.close')) {
        e.preventDefault();
        e.stopPropagation();
        if (pending && !localBusy) { pending = null; searchEl?.focus(); }
        else if (!localBusy) onClose(true);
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

  /**
   * Choose a model (with a level, where the choice carries one), or the no-selection row
   * when called without a model. `levelChosen` says the level itself was clicked.
   */
  async function pick(
    providerSlug?: string,
    modelId?: string,
    level?: ReasoningEffort | null,
    levelChosen = false,
  ) {
    if (saving || localBusy || pending) return;
    if (localModelContext && providerBySlug.get(providerSlug ?? '')?.isUserDefined && (localLoading || localListFailed)) return;
    const selection = providerSlug && modelId
      ? {
          provider: providerSlug,
          model: modelId,
          reasoningEffort: showReasoning ? (level ?? undefined) : undefined,
          ...(showReasoning && (level || (allowInheritEffort && level === null)) && levelChosen
            ? { effortChosen: true as const } : {}),
        } : null;
    const entry = selection && localModelContext && managedModel(localEntries, localModelContext.agentId, providerBySlug.get(selection.provider), selection.model);
    if (entry) { await prepareLocal(entry, false, selection); return; }
    await select(selection);
  }

  async function select(selection: ModelPickerSelection | null) {
    try {
      await onSelect(selection);
    } catch {
      // The caller surfaces the failure through `error`; stay open so it can be read.
      return;
    }
    onClose(true);
  }

  /** The same chat is still shown. A load keeps its result when the picker was closed meanwhile. */
  function sameChat(scope: string, epoch: number) {
    return localScope === scope && operation === epoch;
  }

  function stillHere(scope: string, epoch: number) {
    return open && sameChat(scope, epoch);
  }

  async function prepareLocal(entry: LocalModelEntry, unload: boolean, selection: ModelPickerSelection | null) {
    if (!localModelContext || localBusy || pending || localLoading || localListFailed) return;
    const scope = localModelContext.sessionKey;
    const epoch = operation;
    localBusy = true;
    localError = '';
    localProgress = LOCAL_MODEL_CHECKING;
    try {
      const plan = await planLocalModel(entry, unload);
      if (!stillHere(scope, epoch)) return;
      if (plan.ready && !unload) { await select(selection); return; }
      pending = { entry, plan, selection, scope, generation: epoch };
    } catch (err) { if (stillHere(scope, epoch)) localError = String(err); }
    finally { localBusy = false; localProgress = ''; if (!pending) refreshStatus++; }
  }

  async function applyLocal() {
    if (!pending || localBusy) return;
    const { entry, plan, selection, scope, generation: epoch } = pending;
    if (!stillHere(scope, epoch)) { pending = null; return; }
    localBusy = true;
    localError = '';
    localProgress = LOCAL_MODEL_CHECKING;
    try {
      const result = await applyLocalModel(entry, plan);
      // A load can take minutes. The chat it was started for still gets the model when the
      // picker was closed meanwhile; a closed picker is left closed.
      if (result.ready && !plan.unload && sameChat(scope, epoch)) {
        if (open) await select(selection);
        else await Promise.resolve(onSelect(selection)).catch(() => {});
      }
    } catch (err) { if (sameChat(scope, epoch)) localError = String(err); }
    finally { pending = null; localBusy = false; localProgress = ''; refreshStatus++; }
  }

  function levelTitle(level: ReasoningEffort, levels: readonly ReasoningEffort[]): string {
    if (level === 'none') return 'Reasoning off';
    const { name } = effortText(level, levels);
    return name === 'On' ? 'Reasoning on' : `${name} effort`;
  }

  function isModelRowDisabled(
    provider: ModelProviderOption | undefined,
    providerSlug: string,
    model: string,
    available: boolean,
  ): boolean {
    const isActive = available && isActiveModel(active, providerSlug, model);
    const blocked = isActive ? null : findDisabledModel(disabledModels, providerSlug, model);
    const selectable = available && blocked === null;
    return (
      saving ||
      localBusy ||
      !!pending ||
      !selectable ||
      (!!localModelContext && !!provider?.isUserDefined && (localLoading || localListFailed))
    );
  }

  function buildNavStops(): NavStop[] {
    const stops: NavStop[] = [{ id: 'search' }];
    const controlsLocked = saving || localBusy || !!pending;
    if (defaultOption && !searching && !controlsLocked) {
      stops.push({ id: 'default' });
    }
    if (searching) {
      for (let i = 0; i < searchMatches.length; i += 1) {
        const row = searchMatches[i];
        if (!isModelRowDisabled(row.provider, row.providerSlug, row.model, row.available)) {
          stops.push({ id: `s:${i}`, virtual: { listKey: 'search', index: i } });
        }
      }
    } else {
      if (favoriteRows.length > 0) {
        for (let i = 0; i < favoriteRows.length; i += 1) {
          const row = favoriteRows[i];
          if (!isModelRowDisabled(row.provider, row.providerSlug, row.model, row.available)) {
            stops.push({ id: `f:${i}`, virtual: { listKey: 'favorites', index: i } });
          }
        }
      }
      if (!options && !loading && loadError && onRefresh) {
        stops.push({ id: 'retry' });
      } else if (options && groups.length > 0) {
        const pushGroup = (group: ProviderGroup) => {
          const gIdx = providerIndexBySlug.get(group.provider.slug) ?? 0;
          stops.push({ id: `p:${gIdx}` });
          if (group.expanded) {
            const listKey = `group:${group.provider.slug}`;
            for (let i = 0; i < group.models.length; i += 1) {
              const modelId = group.models[i];
              if (!isModelRowDisabled(group.provider, group.provider.slug, modelId, true)) {
                stops.push({ id: `g:${gIdx}:${i}`, virtual: { listKey, index: i } });
              }
            }
          }
        };
        for (const group of connectedGroups) pushGroup(group);
        if (otherGroups.length > 0) {
          stops.push({ id: 'unconnected' });
          if (showUnconnected) {
            for (const group of otherGroups) pushGroup(group);
          }
        }
      }
    }
    if (showReasoning && effort && effort.levels.length > 0 && !controlsLocked) {
      stops.push({ id: 'effort' });
    }
    return stops;
  }

  function focusNavStop(stop: NavStop) {
    if (stop.virtual) {
      const { top, height } = virtualRowBounds(stop.virtual.listKey, stop.virtual.index);
      const container = activeScrollContainer();
      if (container) {
        const viewH = container.clientHeight || DEFAULT_VIEWPORT_HEIGHT;
        const nextTop = scrollOffsetForItem(container.scrollTop, viewH, top, height);
        if (nextTop !== container.scrollTop || nextTop !== listScrollTop) {
          container.scrollTop = nextTop;
          listScrollTop = nextTop;
        }
      }
      pinnedRow = { listKey: stop.virtual.listKey, index: stop.virtual.index };
      flushSync();
    }
    const el = panelEl?.querySelector<HTMLElement>(`[data-nav-id="${stop.id}"]`);
    if (!el) return;
    el.focus({ preventScroll: true });
    el.scrollIntoView?.({ block: 'nearest' });
    const container = activeScrollContainer();
    if (container && container.scrollTop !== listScrollTop) {
      listScrollTop = container.scrollTop;
    }
  }

  /**
   * Up and Down walk the search box, the rows and the effort control in visual order (including
   * off-screen virtualized rows); Home and End jump to the first and last list item. Right and
   * Left move along the effort levels of the focused row or of the effort control. Enter in the
   * search box picks the first match.
   */
  function handlePanelKeydown(e: KeyboardEvent) {
    // A key that belongs to an input method composing text in the search box is not ours.
    if (!panelEl || e.isComposing || pending || localBusy) return;
    const target = e.target as HTMLElement;

    if (target === searchEl) {
      if (searching && matchesShortcut(e, 'modelPicker.pickFirst')) {
        e.preventDefault();
        const first = searchMatches.find(
          (m) => !isModelRowDisabled(m.provider, m.providerSlug, m.model, m.available),
        );
        if (first) {
          const levels = showReasoning ? providerModelEfforts(first.provider, first.model).levels : [];
          const wanted =
            allowInheritEffort && reasoningEffort === null ? null : effortInEffect(levels, carried);
          void pick(first.providerSlug, first.model, wanted);
        }
        return;
      }
    } else {
      const forward = matchesShortcut(e, 'modelPicker.levelNext');
      if (forward || matchesShortcut(e, 'modelPicker.levelPrevious')) {
        const set = target.closest<HTMLElement>('[data-picker-row], [data-picker-effort]');
        if (!set) return;
        const main = set.querySelector<HTMLElement>('[data-model-row]');
        const levels = Array.from(set.querySelectorAll<HTMLElement>('[data-level]:not(:disabled)'));
        const at = levels.indexOf(target);
        const next =
          at === -1
            ? forward
              ? (levels.find((el) => el.dataset.marked === 'true') ?? levels[0])
              : undefined
            : forward
              ? levels[at + 1]
              : (levels[at - 1] ?? main);
        if (next) {
          e.preventDefault();
          next.focus();
        }
        return;
      }
    }

    const isHome =
      target !== searchEl && e.key === 'Home' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
    const isEnd =
      target !== searchEl && e.key === 'End' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
    const down = matchesShortcut(e, 'modelPicker.next');
    const up = matchesShortcut(e, 'modelPicker.previous');
    if (!down && !up && !isHome && !isEnd) return;
    const stops = buildNavStops();
    if (stops.length === 0) return;
    let nextIdx: number;
    if (isHome) {
      const firstListIdx = stops.findIndex((s) => s.id !== 'search');
      nextIdx = firstListIdx !== -1 ? firstListIdx : 0;
    } else if (isEnd) {
      let lastListIdx = -1;
      for (let i = stops.length - 1; i >= 0; i -= 1) {
        if (stops[i].id !== 'effort') {
          lastListIdx = i;
          break;
        }
      }
      nextIdx = lastListIdx !== -1 ? lastListIdx : stops.length - 1;
    } else {
      // From a level, the walk continues from the row or the control the level belongs to.
      const from =
        target.closest('[data-picker-row], [data-picker-effort]')?.querySelector<HTMLElement>('[data-nav]') ??
        target;
      const fromId = from.dataset.navId;
      const idx = fromId ? stops.findIndex((s) => s.id === fromId) : -1;
      nextIdx = down ? Math.min(stops.length - 1, idx + 1) : idx <= 0 ? 0 : idx - 1;
    }
    e.preventDefault();
    focusNavStop(stops[nextIdx]);
  }
</script>

{#snippet modelRow(row: Row)}
  {@const isActive = row.available && isActiveModel(active, row.providerSlug, row.model)}
  {@const blocked = isActive ? null : findDisabledModel(disabledModels, row.providerSlug, row.model)}
  {@const selectable = row.available && blocked === null}
  {@const name = modelAccessibleName(row.model, { provider: row.providerSlug })}
  {@const levels =
    showReasoning && selectable ? providerModelEfforts(row.provider, row.model).levels : []}
  {@const wanted =
    allowInheritEffort && reasoningEffort === null ? null : effortInEffect(levels, carried)}
  {@const marked = isActive ? (effort?.current ?? null) : wanted}
  {@const managed = localModelContext && managedModel(localEntries, localModelContext.agentId, row.provider, row.model)}
  <div
    class="iris-picker-row {isActive ? 'iris-row-selected' : row.available ? 'iris-row' : ''}"
    data-picker-row
  >
    <button
      type="button"
      data-nav
      data-nav-id={row.navId}
      data-model-row
      data-current={isActive}
      disabled={saving || localBusy || !!pending || !selectable || (!!localModelContext && !!row.provider?.isUserDefined && (localLoading || localListFailed))}
      title={!row.available ? 'No longer offered by the gateway' : (blocked?.reason ?? undefined)}
      class="iris-picker-row-main iris-focus-ring"
      onclick={() => pick(row.providerSlug, row.model, wanted)}
    >
      <ModelLabel
        model={row.model}
        provider={row.providerSlug}
        providerName={row.providerName}
        tag={row.tag}
        class={isActive ? 'iris-ink' : row.available ? '' : 'iris-dim line-through'}
      />
      {#if row.provider?.isUserDefined}
        {@const models = endpointModels[row.providerSlug]}
        {@const status = localModelContext && localLoading ? 'Checking' : localModelContext && localListFailed ? 'Unverified' : managed ? (localBusy ? 'Checking' : managed.status ?? 'Unverified') : models === undefined ? 'Status unavailable' : models.includes(row.model) ? 'Ready' : 'Stopped'}
        <span class="h-2 w-2 shrink-0 rounded-full" style:background={status === 'Ready' ? 'var(--ok)' : 'var(--text-dim)'}
          role="img" aria-label={status} title={status}></span>
        {#if managed?.settings.start && status !== 'Ready'}
          <span class="shrink-0 text-[10px] iris-muted">Load &amp; Switch</span>
        {/if}
      {/if}
      {#if !row.available}
        <span class="iris-pill shrink-0 px-1.5 py-0.5 text-[10px] iris-dim">unavailable</span>
      {:else if blocked}
        <span class="shrink-0 text-[10px]" data-picker-disabled-reason>{blocked.reason}</span>
      {:else if isActive}
        <span class="iris-picker-check" data-picker-check title={activeLabel}>
          <SidebarIcon name="check" size={13} /><span class="sr-only">{activeLabel}</span>
        </span>
      {/if}
    </button>
    {#if levels.length > 0}
      <div class="iris-picker-row-levels" role="group" aria-label="Reasoning effort for {name}">
        {#each levels as level (level)}
          <button
            type="button"
            tabindex="-1"
            data-level={level}
            data-marked={level === marked}
            disabled={saving || localBusy || !!pending || (!!localModelContext && !!row.provider?.isUserDefined && (localLoading || localListFailed))}
            aria-label="{name}: {levelTitle(level, levels)}"
            title={level !== marked
              ? levelTitle(level, levels)
              : isActive
                ? `${levelTitle(level, levels)}, in use`
                : `${levelTitle(level, levels)}: what a click on the model's name uses`}
            onclick={() => pick(row.providerSlug, row.model, level, true)}
          >
            {effortText(level, levels).label}
          </button>
        {/each}
      </div>
    {/if}
    {#if managed && canUnload(managed)}
      <button type="button" class="iris-control shrink-0 px-2 py-1 text-[10px]" disabled={localBusy || localLoading || localListFailed || !!pending || saving}
        aria-label="Unload {modelAccessibleName(row.model, { provider: row.providerSlug })}" onclick={() => prepareLocal(managed, true, null)}>Unload</button>
    {/if}
    <button
      type="button"
      class="iris-picker-star iris-focus-ring"
      data-starred={row.starred}
      data-shown={row.showStar}
      aria-pressed={row.starred}
      aria-label={row.starred
        ? `Remove ${name} (${row.providerSlug}) from favorites`
        : `Add ${name} (${row.providerSlug}) to favorites`}
      title={row.starred ? 'Remove from favorites' : 'Add to favorites'}
      onclick={() => onToggleFavorite({ provider: row.providerSlug, model: row.model })}
    >
      <SidebarIcon name="star" size={13} />
    </button>
  </div>
{/snippet}

{#snippet providerGroup(group: ProviderGroup)}
  {@const listId = `iris-model-group-${group.provider.slug}`}
  {@const groupIndex = providerIndexBySlug.get(group.provider.slug) ?? 0}
  {@const brand = describeProvider(group.provider.slug, catalogCache.getModels(group.provider))}
  <div data-picker-provider={group.provider.slug}>
    <button
      type="button"
      data-nav
      data-nav-id={`p:${groupIndex}`}
      aria-expanded={group.expanded}
      aria-controls={listId}
      class="iris-picker-provider iris-wash-hover iris-focus-ring"
      onclick={() => toggleProvider(group.provider.slug)}
      title={group.provider.slug !== group.provider.name ? group.provider.slug : undefined}
    >
      <span class="iris-picker-chevron" data-open={group.expanded}>
        <SidebarIcon name="chevron" size={10} />
      </span>
      <LabIcon
        icon={brand.icon}
        label={brand.iconLabel}
        muted={!group.connected}
        class="text-[11px] iris-ink"
      />
      <span class="min-w-0 truncate {group.connected ? '' : 'iris-muted'}">{group.provider.name}</span>
      <span class="ml-auto flex shrink-0 items-center gap-2 pl-2 text-[10px] font-normal iris-dim">
        {#if group.containsActive && !group.expanded}
          <span
            class="iris-dot-accent h-1.5 w-1.5 rounded-full"
            title="The {activeLabel} model is in this provider"
          ></span>
        {/if}
        {#if group.provider.isCurrent}
          <span title="The gateway's default provider">default</span>
        {/if}
        {#if group.provider.isUserDefined}
          {@const models = endpointModels[group.provider.slug]}
          {@const managed = localModelContext ? group.models.map((model) => managedModel(localEntries, localModelContext!.agentId, group.provider, model)).filter((entry) => entry !== undefined) : []}
          {@const status = localModelContext && localLoading ? 'Checking' : localModelContext && localListFailed ? 'Unverified' : managed.length ? (localBusy ? 'Checking' : managed.some((entry) => entry.status === 'Ready') ? 'Ready' : managed[0].status ?? 'Unverified') : models === undefined ? 'Status unavailable' : group.models.some((model) => models.includes(model)) ? 'Ready' : 'Stopped'}
          <span class="h-2 w-2 rounded-full" style:background={status === 'Ready' ? 'var(--ok)' : 'var(--text-dim)'}
            role="img" aria-label={status} title={status}></span>
        {/if}
        <span class="iris-picker-count" title="{group.totalCount} models">
          {group.totalCount}
        </span>
      </span>
    </button>

    {#if group.expanded}
      {@const rowLabels = catalogCache.getLabels(group.provider)}
      {@const win = providerWindow(group.provider.slug, group.models.length)}
      <div id={listId} class="iris-picker-models">
        {#if group.models.length === 0}
          <p class="px-2 py-1 text-[11px] iris-dim">This provider lists no models.</p>
        {:else}
          {#if win.topPad > 0}
            <div aria-hidden="true" data-picker-spacer="top" style="height: {win.topPad}px"></div>
          {/if}
          {#each group.models.slice(win.start, win.end) as modelId, offset (modelId)}
            {@const index = win.start + offset}
            {@const starred = favoriteKeys.has(favoriteKey({ provider: group.provider.slug, model: modelId }))}
            {@render modelRow({
              provider: group.provider,
              providerSlug: group.provider.slug,
              providerName: group.provider.name,
              model: modelId,
              tag: rowLabels.get(modelId)?.tag ?? null,
              available: true,
              starred,
              showStar: starred,
              navId: `g:${groupIndex}:${index}`,
            })}
          {/each}
          {#if win.bottomPad > 0}
            <div aria-hidden="true" data-picker-spacer="bottom" style="height: {win.bottomPad}px"></div>
          {/if}
        {/if}
      </div>
    {/if}
  </div>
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
    class="iris-float iris-picker fixed z-[60] flex flex-col overflow-hidden"
    style="left: {placement.left}px; {placement.top === null
      ? `bottom: ${placement.bottom}px`
      : `top: ${placement.top}px`}; width: {placement.width}px; max-height: {placement.maxHeight}px;"
    onkeydown={handlePanelKeydown}
    onscroll={handleContainerScroll}
  >
    <!-- Read out, not shown: the trigger beside the popover already shows the choice. -->
    <h3 class="sr-only">{title}</h3>
    <p class="sr-only" data-picker-current>
      {#if unset}
        <span data-picker-none>None {activeLabel}</span>
      {:else}
        <span>{activeLabel}:</span>
        {#if noSelection}
          <span>{defaultOption?.label}</span>
        {:else if active.model}
          <ModelLabel
            model={active.model}
            provider={active.provider}
            providerName={active.provider
              ? (providerBySlug.get(active.provider)?.name ?? active.provider)
              : null}
            size="dense"
          />
        {:else}
          <span>default</span>
        {/if}
      {/if}
    </p>
    <!-- Search -->
    <div class="iris-hairline-b shrink-0 px-2 py-2">
      <div class="iris-picker-search">
        <SidebarIcon name="search" size={13} class="iris-dim" />
        <input
          bind:this={searchEl}
          bind:value={search}
          data-nav
          data-nav-id="search"
          type="text"
          autocomplete="off"
          spellcheck="false"
          placeholder="Search models"
          aria-label="Search models or providers"
        />
        {#if onRefresh}
          <button
            type="button"
            class="iris-picker-refresh iris-wash-hover iris-focus-ring"
            onclick={() => { localError = ''; refreshStatus++; onRefresh?.(); }}
            disabled={loading || localBusy || !!pending}
            aria-label="Refresh providers and models"
            title="Reload the model list"
            data-loading={loading}
          >
            <SidebarIcon name="refresh" size={13} />
          </button>
        {/if}
      </div>
      {#if sourceNote}
        <p class="truncate px-1 pt-1.5 text-[10px] iris-dim" title={sourceNote} data-picker-source>
          {sourceNote}
        </p>
      {/if}
    </div>

    {#if error}
      <div class="iris-tint-err shrink-0 px-3 py-2 text-[11px]" role="alert">
        {error}
      </div>
    {/if}
    <!-- One fixed slot for local-model progress and errors: messages replace each other in
         place instead of inserting rows that push the model list up and down mid-click. -->
    {#if localModelContext && options?.providers.some((provider) => provider.isUserDefined)}
      {#if localError}
        <div data-testid="local-model-status" class="iris-tint-err shrink-0 min-h-[2rem] px-3 py-2 text-[11px]" role="alert">{localError}</div>
      {:else}
        <p data-testid="local-model-status" role="status" aria-live="polite"
          class="iris-hairline-b shrink-0 min-h-[2rem] truncate px-3 py-2 text-xs {localProgress ? 'iris-ink' : 'iris-muted'}">{localProgress || (localLoading ? 'Checking local model availability…' : 'Local models load when you pick them.')}</p>
      {/if}
    {:else if localError}
      <div class="iris-tint-err shrink-0 px-3 py-2 text-[11px]" role="alert">{localError}</div>
    {/if}
    {#if pending && !localBusy}
      <LocalModelConfirm
        entry={pending.entry}
        plan={pending.plan}
        chat={{ model: currentModel ?? defaultOption?.model ?? options?.model ?? null, provider: currentProvider ?? defaultOption?.provider ?? options?.provider ?? null }}
        bind:cancelButton
        class="iris-hairline-b shrink-0 px-3 py-3"
        onCancel={() => { pending = null; searchEl?.focus(); }}
        onConfirm={applyLocal}
      />
    {/if}

    <!-- Default choice, favorites and providers (scrolls internally) -->
    <div class="iris-picker-list" bind:this={listEl} onscroll={handleContainerScroll}>
      {#if defaultOption && !searching}
        <div class={noSelection ? 'iris-row-selected' : 'iris-row'}>
          <button
            type="button"
            data-nav
            data-nav-id="default"
            data-picker-default
            data-current={noSelection}
            disabled={saving || localBusy || !!pending}
            aria-pressed={noSelection}
            class="iris-picker-row-main iris-focus-ring w-full"
            onclick={() => pick()}
          >
            <span class="min-w-0">
              <span class="flex min-w-0 items-center gap-1.5 {noSelection ? 'iris-ink' : ''}">
                <span class="truncate">{defaultOption.label}</span>
                {#if defaultOption.model}
                  <ModelLabel
                    model={defaultOption.model}
                    provider={defaultOption.provider ?? null}
                    size="dense"
                    class="text-[11px] iris-dim"
                  />
                {/if}
              </span>
              {#if defaultOption.hint}
                <span class="block truncate pt-0.5 text-[10px] iris-dim">{defaultOption.hint}</span>
              {/if}
            </span>
            {#if noSelection}
              <span class="iris-picker-check" data-picker-check title={activeLabel}>
                <SidebarIcon name="check" size={13} /><span class="sr-only">{activeLabel}</span>
              </span>
            {/if}
          </button>
        </div>
      {/if}

      {#if searching}
        {@const win = searchWindow}
        <section aria-label="Matches" data-picker-matches>
          {#if win.topPad > 0}
            <div aria-hidden="true" data-picker-spacer="top" style="height: {win.topPad}px"></div>
          {/if}
          {#each searchMatches.slice(win.start, win.end) as match, offset (match.providerSlug + ':' + match.model)}
            {@const index = win.start + offset}
            {@render modelRow({
              provider: match.provider,
              providerSlug: match.providerSlug,
              providerName: match.providerName,
              model: match.model,
              tag: searchMatchTag(match),
              available: match.available,
              starred: match.starred,
              showStar: match.starred,
              navId: `s:${index}`,
            })}
          {/each}
          {#if win.bottomPad > 0}
            <div aria-hidden="true" data-picker-spacer="bottom" style="height: {win.bottomPad}px"></div>
          {/if}
        </section>
      {:else if favoriteRows.length > 0}
        {@const win = favoritesWindow}
        <section aria-label="Favorites">
          <h4 class="iris-picker-heading">Favorites</h4>
          {#if win.topPad > 0}
            <div aria-hidden="true" data-picker-spacer="top" style="height: {win.topPad}px"></div>
          {/if}
          {#each favoriteRows.slice(win.start, win.end) as row, offset (row.providerSlug + ':' + row.model)}
            {@const index = win.start + offset}
            {@render modelRow({ ...row, navId: `f:${index}` })}
          {/each}
          {#if win.bottomPad > 0}
            <div aria-hidden="true" data-picker-spacer="bottom" style="height: {win.bottomPad}px"></div>
          {/if}
        </section>
      {/if}

      {#if loading && !options}
        <p class="p-4 text-center text-xs iris-dim" role="status">Loading available providers…</p>
      {:else if !options}
        <div class="space-y-2 p-4 text-center text-xs iris-dim" role="status">
          <p class="select-text">
            {loadError ?? `Providers could not be loaded.${onRefresh ? ' Reload the list to try again.' : ''}`}
          </p>
          {#if loadError && onRefresh}
            <button
              type="button"
              data-nav
              data-nav-id="retry"
              class="iris-control iris-focus-ring px-2.5 py-1 text-[11px]"
              onclick={onRefresh}
            >
              Try again
            </button>
          {/if}
        </div>
      {:else if searching}
        {#if searchMatches.length === 0}
          <p class="p-4 text-center text-xs iris-dim">No matching models found.</p>
        {/if}
      {:else if groups.length === 0}
        <p class="p-4 text-center text-xs iris-dim">The gateway returned no providers.</p>
      {:else}
        <section aria-label="All models">
          <h4 class="iris-picker-heading">All models</h4>
          {#each connectedGroups as group (group.provider.slug)}
            {@render providerGroup(group)}
          {/each}
          {#if otherGroups.length > 0}
            <button
              type="button"
              data-nav
              data-nav-id="unconnected"
              data-picker-unconnected
              aria-expanded={showUnconnected}
              class="iris-picker-provider iris-wash-hover iris-focus-ring iris-muted"
              title="Providers this gateway is not signed in to"
              onclick={() => (showUnconnected = !showUnconnected)}
            >
              <span class="iris-picker-chevron" data-open={showUnconnected}>
                <SidebarIcon name="chevron" size={10} />
              </span>
              <span class="min-w-0 truncate">Not connected</span>
              <span class="iris-picker-count ml-auto pl-2 text-[10px] font-normal iris-dim">
                {otherGroups.length}
              </span>
            </button>
          {/if}
          {#if showUnconnected}
            <div class="iris-picker-models">
              {#each otherGroups as group (group.provider.slug)}
                {@render providerGroup(group)}
              {/each}
            </div>
          {/if}
        </section>
        {#if favorites.length === 0}
          <p class="px-2 pb-1 pt-2 text-[10px] iris-dim">Star a model to keep it at the top.</p>
        {/if}
      {/if}
    </div>

    <!-- Reasoning effort of the model in use; a click applies it. -->
    {#if showReasoning}
      <div class="iris-picker-effort iris-hairline-t" data-picker-effort>
        <span class="iris-picker-effort-label">Effort</span>
        {#if effort && effort.levels.length > 0}
          {@const name = modelAccessibleName(effort.model, { provider: effort.provider })}
          <div
            class="iris-picker-segmented"
            role="group"
            aria-label="Reasoning effort for {name}"
            title={effort.source === 'generic'
              ? 'The gateway does not say which levels this model has. A level it lacks runs at the nearest lower one.'
              : undefined}
          >
            {#if allowInheritEffort}
              <button
                type="button"
                data-level="inherit"
                data-effort="inherit"
                data-nav={effortStop === 'inherit' ? '' : undefined}
                data-nav-id={effortStop === 'inherit' ? 'effort' : undefined}
                tabindex={effortStop === 'inherit' ? 0 : -1}
                aria-pressed={effort.current === null}
                disabled={saving || localBusy || !!pending}
                title="Inherit reasoning effort from the parent agent"
                onclick={() => pick(effort.provider, effort.model, null, true)}
              >
                Inherit
              </button>
            {/if}
            {#each effort.levels as level (level)}
              <button
                type="button"
                data-level={level}
                data-effort={level}
                data-nav={level === effortStop ? '' : undefined}
                data-nav-id={level === effortStop ? 'effort' : undefined}
                tabindex={level === effortStop ? 0 : -1}
                aria-pressed={level === effort.current}
                disabled={saving || localBusy || !!pending}
                title={levelTitle(level, effort.levels)}
                onclick={() => pick(effort.provider, effort.model, level, true)}
              >
                {effortText(level, effort.levels).label}
              </button>
            {/each}
          </div>
        {:else if effort}
          <span class="text-[11px] iris-dim" data-picker-effort-note>This model has no effort setting.</span>
        {:else}
          <span class="text-[11px] iris-dim" data-picker-effort-note>Pick a model to set its effort.</span>
        {/if}
      </div>
    {/if}
  </div>
{/if}

<style>
  .iris-picker {
    font-size: 12px;
    color: var(--text);
    animation: iris-picker-in 140ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }
  /* It arrives from the side of its trigger. */
  .iris-picker[data-side='above'] {
    --iris-picker-from: 6px;
  }
  .iris-picker[data-side='below'] {
    --iris-picker-from: -6px;
  }
  @keyframes iris-picker-in {
    from {
      opacity: 0;
      transform: translateY(var(--iris-picker-from, 0));
    }
  }

  .iris-picker-search {
    display: flex;
    align-items: center;
    gap: 7px;
    height: 30px;
    padding: 0 3px 0 9px;
    border-radius: var(--g-radius-row);
    background: var(--glass-input);
    box-shadow: inset 0 0 0 1px var(--glass-hairline-strong);
    transition: box-shadow var(--g-ease);
  }
  .iris-picker-search:focus-within {
    box-shadow: inset 0 0 0 1px var(--glass-input-focus);
  }
  .iris-picker-search input {
    min-width: 0;
    flex: 1;
    background: transparent;
    color: var(--ink);
    outline: none;
  }
  .iris-picker-search input::placeholder {
    color: var(--text-dim);
  }
  .iris-picker-refresh {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border-radius: 6px;
    color: var(--text-dim);
  }
  /* While the list is loading the arrow turns; without motion it only dims. */
  .iris-picker-refresh[data-loading='true'] {
    opacity: 0.6;
  }
  .iris-picker-refresh[data-loading='true'] :global(svg) {
    animation: iris-picker-turn 900ms linear infinite;
  }
  @keyframes iris-picker-turn {
    to {
      transform: rotate(360deg);
    }
  }

  .iris-picker-list {
    min-height: 0;
    flex: 1;
    overflow-y: auto;
    padding: 4px 6px 6px;
  }

  .iris-picker-heading {
    padding: 8px 8px 4px;
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    color: var(--text-dim);
  }

  .iris-picker-effort-label {
    flex-shrink: 0;
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    color: var(--text-dim);
  }

  .iris-picker-row {
    display: flex;
    align-items: center;
    border-radius: var(--g-radius-row);
  }
  .iris-picker-row-main {
    display: flex;
    min-width: 0;
    flex: 1;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 8px;
    border-radius: var(--g-radius-row);
    text-align: left;
  }
  .iris-picker-row-main:disabled {
    cursor: not-allowed;
  }
  .iris-picker-row-main:disabled:not([data-current='true']) {
    opacity: 0.55;
  }
  .iris-picker-check {
    display: inline-flex;
    flex-shrink: 0;
    color: var(--accent-ink);
  }
  .iris-picker-count {
    min-width: 1rem;
    text-align: right;
    font-variant-numeric: tabular-nums;
  }

  /* The levels of a row appear while the pointer or the keyboard is on it. */
  .iris-picker-row-levels {
    display: none;
    flex-shrink: 0;
    align-items: center;
    gap: 2px;
    padding: 0 4px;
  }
  .iris-picker-row:hover .iris-picker-row-levels,
  .iris-picker-row:focus-within .iris-picker-row-levels {
    display: flex;
  }
  /* The levels take the place of the provider or date beside the name, so the name stays whole. */
  .iris-picker-row:hover:has(.iris-picker-row-levels) :global(.iris-model-label-tag),
  .iris-picker-row:focus-within:has(.iris-picker-row-levels) :global(.iris-model-label-tag) {
    display: none;
  }
  .iris-picker-row-levels button {
    padding: 6px 7px;
    border-radius: 6px;
    font-size: 11px;
    line-height: 1;
    color: var(--text-dim);
    transition:
      background var(--g-ease),
      color var(--g-ease);
  }
  .iris-picker-row-levels button:hover:not(:disabled),
  .iris-picker-row-levels button:focus-visible {
    outline: none;
    background: var(--glass-wash-active);
    color: var(--ink);
  }
  .iris-picker-row-levels button[data-marked='true'] {
    color: var(--accent-ink);
    box-shadow: inset 0 0 0 1px var(--glass-selected-edge);
  }

  .iris-picker-star {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border-radius: 6px;
    color: var(--text-dim);
    opacity: 0;
    transition:
      opacity var(--g-ease),
      color var(--g-ease);
  }
  .iris-picker-row:hover .iris-picker-star,
  .iris-picker-row:focus-within .iris-picker-star,
  .iris-picker-star[data-shown='true'] {
    opacity: 1;
  }
  .iris-picker-star:hover {
    color: var(--ink);
  }
  .iris-picker-star[data-starred='true'] {
    color: var(--warn);
  }
  .iris-picker-star[data-starred='true'] :global(svg) {
    fill: currentColor;
  }
  /* Without a pointer that hovers, the stars are always there to tap. */
  @media (hover: none) {
    .iris-picker-star {
      opacity: 1;
    }
  }
  .iris-picker-provider {
    display: flex;
    width: 100%;
    align-items: center;
    gap: 7px;
    padding: 6px 8px;
    border-radius: var(--g-radius-row);
    text-align: left;
    font-size: 11.5px;
    font-weight: 500;
  }
  .iris-picker-provider:disabled {
    cursor: default;
  }
  .iris-picker-chevron {
    display: inline-flex;
    flex-shrink: 0;
    color: var(--text-dim);
    transition: transform var(--g-ease);
  }
  .iris-picker-chevron[data-open='true'] {
    transform: rotate(90deg);
  }
  .iris-picker-models {
    margin: 1px 0 4px 12px;
    padding-left: 5px;
    border-left: 1px solid var(--glass-hairline);
  }

  .iris-picker-effort {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    gap: 10px;
    min-height: 44px;
    padding: 8px 10px;
  }
  .iris-picker-segmented {
    display: flex;
    min-width: 0;
    flex: 1;
    gap: 2px;
    padding: 2px;
    border-radius: 9px;
    background: var(--glass-input);
    box-shadow: inset 0 0 0 1px var(--glass-hairline);
  }
  .iris-picker-segmented button {
    min-width: 0;
    flex: 1;
    padding: 6px 2px;
    border-radius: 7px;
    font-size: 11px;
    line-height: 1;
    white-space: nowrap;
    color: var(--text-muted);
    transition:
      background var(--g-ease),
      box-shadow var(--g-ease),
      color var(--g-ease);
  }
  .iris-picker-segmented button:hover:not(:disabled) {
    background: var(--glass-wash-hover);
    color: var(--ink);
  }
  .iris-picker-segmented button[aria-pressed='true'] {
    background: var(--glass-selected);
    box-shadow: var(--g-selected-shadow);
    color: var(--ink);
    font-weight: 600;
  }
  .iris-picker-segmented button:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 2px var(--glass-input-focus);
  }
  .iris-picker-segmented button:disabled {
    opacity: 0.6;
  }

  /* Finger-sized rows on a touch screen. */
  @media (pointer: coarse) {
    .iris-picker-row-main,
    .iris-picker-provider,
    .iris-picker-search,
    .iris-picker-search input,
    .iris-picker-segmented button {
      min-height: 44px;
    }
    .iris-picker-search {
      height: auto;
      padding-right: 0;
    }
    .iris-picker-search input {
      font-size: 16px;
    }
    .iris-picker-star,
    .iris-picker-refresh {
      width: 44px;
      height: 44px;
    }
    /* A tap leaves its row hovered: there the levels would lie over the name. The bar at the
       foot of the panel sets the level instead. */
    .iris-picker-row .iris-picker-row-levels {
      display: none !important;
    }
    .iris-picker-row:has(.iris-picker-row-levels) :global(.iris-model-label-tag) {
      display: revert !important;
    }
  }
  /* A phone on its side: too short for the search, a confirmation and the levels around a
     list, so the panel scrolls as a whole. */
  @media (max-height: 499.98px) {
    .iris-picker {
      overflow-y: auto;
    }
    .iris-picker-list {
      flex: none;
      overflow: visible;
    }
  }

  @media (forced-colors: active) {
    .iris-picker-segmented button[aria-pressed='true'],
    .iris-picker-row-levels button[data-marked='true'] {
      outline: 2px solid Highlight;
      outline-offset: -2px;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .iris-picker {
      animation: none;
    }
    .iris-picker-chevron {
      transition: none;
    }
    .iris-picker-refresh[data-loading='true'] :global(svg) {
      animation: none;
    }
  }
</style>
