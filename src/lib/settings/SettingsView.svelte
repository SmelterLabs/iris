<script lang="ts">
  import { onMount, tick, untrack, type Snippet } from 'svelte';
  import { agentColorStyle } from '../agentColor';
  import { viewport } from '../compactViewport.svelte';
  import SidebarIcon from '../components/SidebarIcon.svelte';
  import SettingsIcon from './SettingsIcon.svelte';
  import {
    SETTINGS_GROUPS,
    STATUS_SECTION,
    settingsSections,
    findSettingsSection,
    neighbourSettingsSectionId,
    resolveSettingsSectionId,
    type SettingsSection,
  } from './sections';
  import { findSettingElement, searchSettings, type SettingsSearchResult } from './settingsSearch';
  import type { CompanionGatewayUpdateBatch, HostHealthStatus, UpdateCheckResult } from '../types';
  import type {
    SettingsAppInfo,
    SettingsConfigInfo,
    SettingsHeaderAction,
    SettingsSubpage,
    SettingsUiState,
  } from './types';

  /**
   * Full-window settings view: search and section list on the left, the selected section on the right.
   * It is mounted only while open and sits over the workspace, which stays mounted
   * underneath so the open session and its scroll position are untouched.
   *
   * On a phone held upright there is room for one of the two: the list, then the page chosen
   * from it, with a way back.
   */
  interface Props {
    sectionId: string;
    ui: SettingsUiState;
    app: SettingsAppInfo;
    config: SettingsConfigInfo;
    shortcutLabel: string;
    onSectionChange: (id: string) => void;
    onUiChange: (patch: Partial<SettingsUiState>) => void | Promise<void>;
    onOpenUpdate?: (check?: UpdateCheckResult | null) => void;
    onClose: () => void;
    /** A setting the search over the window found: shown and marked on its page, once. */
    reveal?: SettingsSearchResult | null;
    onRevealed?: () => void;
    /**
     * Counts the times one page was asked for by name; 0 when Settings was opened as a whole.
     * On a phone held upright, 0 starts with the list and every new request shows its page.
     */
    pageRequest?: number;
    /** What the status bar shows, for a window without one. */
    status?: Snippet;
    updateAvailable?: boolean;
    /** True when any connected host has an outdated gateway bridge plugin. */
    /** What the Gateways entry says needs a look, such as a plugin that is behind. */
    bridgeAttention?: string | null;
    /** Recent companion gateway update batch journal, if any. */
    bridgeUpdateBatch?: CompanionGatewayUpdateBatch | null;
    /** Clear the recent companion gateway update batch summary. */
    onDismissBridgeUpdateBatch?: () => void;
    /** Forward fresh host health snapshots back to the app. */
    onHostHealthUpdate?: (status: HostHealthStatus) => void;
  }

  let { sectionId, ui, app, config, shortcutLabel, onSectionChange, onUiChange, onOpenUpdate, onClose, reveal = null, onRevealed, pageRequest, status, updateAvailable = false, bridgeAttention = null, bridgeUpdateBatch = null, onDismissBridgeUpdateBatch, onHostHealthUpdate }: Props = $props();

  const sections = $derived(settingsSections(!!status && viewport.compact));
  const active = $derived(findSettingsSection(sectionId, sections));
  const ActiveSection = $derived(active.component);

  let rootEl = $state<HTMLElement | null>(null);
  let pageEl = $state<HTMLElement | null>(null);
  let searchEl = $state<HTMLInputElement | null>(null);
  let subpage = $state<SettingsSubpage | null>(null);
  let headerAction = $state<SettingsHeaderAction | null>(null);

  let query = $state('');
  /** The result Enter opens; the arrow keys move it. */
  let highlighted = $state(0);
  const searching = $derived(query.trim() !== '');
  const results = $derived(searchSettings(query, sections));

  let listOpen = $state(untrack(() => pageRequest === 0));
  const showList = $derived(!viewport.narrow || listOpen);
  const showPage = $derived(!viewport.narrow || !listOpen);

  $effect(() => {
    if (pageRequest) listOpen = false;
  });

  /** Grouped sections shown under the four headings. */
  const groups = $derived(
    SETTINGS_GROUPS.map((name) => ({
      name: name as string,
      sections: sections.filter((section) => section.group === name),
    })).filter((group) => group.sections.length > 0),
  );

  /** Foot-of-list sections (Shortcuts and About). On a phone, Shortcuts comes last. */
  const footerSections = $derived.by(() => {
    const items = sections.filter((section) => section.group === null);
    if (!viewport.narrow) return items;
    const withoutShortcuts = items.filter((s) => s.id !== 'shortcuts');
    const shortcuts = items.filter((s) => s.id === 'shortcuts');
    return [...withoutShortcuts, ...shortcuts];
  });

  /** Visual navigation order matching the rendered sidebar (for arrow keys). */
  const navOrder = $derived<readonly SettingsSection[]>([
    ...groups.flatMap((group) => group.sections),
    ...footerSections,
  ]);

  function openPage(id: string) {
    if (resolveSettingsSectionId(id) === active.id && subpage) {
      subpage.onBack();
      return;
    }
    onSectionChange(id);
    if (!viewport.narrow) return;
    listOpen = false;
    void tick().then(() => {
      if (pageEl) pageEl.scrollTop = 0;
      focusActivePage();
    });
  }

  function backToList() {
    if (subpage) {
      subpage.onBack();
      return;
    }
    listOpen = true;
    void tick().then(focusActivePage);
  }

  function handleRootKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape' && !e.defaultPrevented && subpage) {
      e.preventDefault();
      e.stopPropagation();
      subpage.onBack();
    }
  }

  /** Focus the open page in the list, or the way back to the list where the page covers it. */
  function focusActivePage() {
    const el = rootEl?.querySelector<HTMLElement>('[data-settings-nav][aria-current="page"], [data-settings-back]');
    el?.focus();
    el?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  // Take focus on open. The caller hands focus back when the view closes.
  onMount(focusActivePage);

  // A setting is only looked for, and marked, on the page its result opened.
  $effect(() => {
    void active.id;
    subpage = null;
    headerAction = null;
    return () => stopLooking();
  });

  // When a nested sub-page opens, scroll to the top and keep focus inside the view so Esc works.
  $effect(() => {
    if (!subpage) return;
    void tick().then(() => {
      if (pageEl) pageEl.scrollTop = 0;
      if (rootEl && !rootEl.contains(document.activeElement)) {
        rootEl.querySelector<HTMLElement>('[data-settings-crumb-back], [data-settings-back]')?.focus();
      }
    });
  });

  $effect(() => {
    const target = reveal;
    if (!target || resolveSettingsSectionId(target.sectionId) !== active.id) return;
    untrack(() => {
      onRevealed?.();
      void tick().then(() => {
        if (!pageEl || target.kind === 'page') return;
        stopLooking();
        showSetting(pageEl, target);
      });
    });
  });

  function handleSearchKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape' && query) {
      // The first Esc clears the search, the next one closes Settings.
      e.preventDefault();
      e.stopPropagation();
      query = '';
      return;
    }
    if (results.length === 0) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      void openResult(highlighted);
      return;
    }
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (step === 0) return;
    e.preventDefault();
    highlighted = (highlighted + step + results.length) % results.length;
    void tick().then(() => {
      rootEl
        ?.querySelector(`#settings-result-${highlighted}`)
        ?.scrollIntoView?.({ block: 'nearest' });
    });
  }

  async function openResult(index: number) {
    const result = results[index];
    highlighted = index;
    stopLooking();
    onSectionChange(result.sectionId);
    if (viewport.narrow) {
      query = '';
      listOpen = false;
      await tick();
      focusActivePage();
    } else {
      // A click moves focus to the result; Esc and the arrow keys work from the search box.
      searchEl?.focus();
    }
    await tick();
    if (!pageEl) return;
    if (result.kind === 'page') pageEl.scrollTop = 0;
    else showSetting(pageEl, result);
  }

  /** How long a page that loads its own data is watched for the setting to appear. */
  const LOOK_FOR_MS = 3000;
  const MARK_MS = 2000;
  /** Ends the wait for a setting, or takes its mark away. */
  let stopLooking = () => {};

  /** Open any closed `<details>` (such as an Advanced block) that hides `el`. */
  function openAncestors(el: HTMLElement) {
    let details = el.closest('details');
    while (details) {
      details.open = true;
      details = details.parentElement?.closest('details') ?? null;
    }
  }

  /** Bring the setting into view and mark it briefly, once its page shows it. */
  function showSetting(page: HTMLElement, result: SettingsSearchResult) {
    const mark = () => {
      const el = findSettingElement(page, result);
      if (!el) return false;
      stopLooking();
      openAncestors(el);
      const offset = el.getBoundingClientRect().top - page.getBoundingClientRect().top;
      page.scrollTop += offset - page.clientHeight / 4;
      el.dataset.settingFound = '';
      const timer = setTimeout(() => stopLooking(), MARK_MS);
      stopLooking = () => {
        clearTimeout(timer);
        delete el.dataset.settingFound;
      };
      return true;
    };
    if (mark()) return;
    const observer = new MutationObserver(() => mark());
    observer.observe(page, { childList: true, subtree: true });
    const timer = setTimeout(() => stopLooking(), LOOK_FOR_MS);
    stopLooking = () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }

  function handleNavKeydown(e: KeyboardEvent) {
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (step === 0) return;
    e.preventDefault();
    const nextId = neighbourSettingsSectionId(active.id, step, navOrder);
    onSectionChange(nextId);
    queueMicrotask(() => {
      rootEl?.querySelector<HTMLElement>(`[data-settings-nav="${nextId}"]`)?.focus();
    });
  }
</script>

{#snippet navButton(section: SettingsSection)}
  {@const selected = section.id === active.id}
  <button
    type="button"
    data-settings-nav={section.id}
    aria-current={selected ? 'page' : undefined}
    tabindex={selected ? 0 : -1}
    class="iris-row flex shrink-0 items-center gap-2.5 whitespace-nowrap px-2.5 py-1.5 text-left text-scaled-[13px] outline-none max-md:text-scaled-[15px] {selected
      ? 'iris-row-selected font-medium'
      : 'iris-wash-hover'}"
    onclick={() => openPage(section.id)}
  >
    <SettingsIcon name={section.icon} size={15} class={selected ? 'opacity-100' : 'opacity-80'} />
    <span class="truncate">{section.label}</span>
    {#if updateAvailable && section.id === STATUS_SECTION.id}
      <span class="iris-tint-accent ml-auto rounded-full px-2 py-0.5 text-scaled-[11px]" data-settings-update>Update available</span>
    {/if}
    {#if bridgeAttention && section.id === 'gateways'}
      <span class="iris-tint-warn ml-auto rounded-full px-2 py-0.5 text-scaled-[11px]" data-settings-bridge-update>{bridgeAttention}</span>
    {/if}
    {#if viewport.narrow}
      <SidebarIcon name="chevron" size={12} class="ml-auto iris-dim" />
    {/if}
  </button>
{/snippet}

<div
  bind:this={rootEl}
  class="iris-settings-surface absolute inset-0 z-30 flex min-h-0 flex-col md:flex-row"
  role="dialog"
  aria-modal="true"
  aria-label="Settings"
  tabindex="-1"
  onkeydown={handleRootKeydown}
>
  {#if showList}
  <div
    class="iris-sidebar flex min-h-0 flex-1 flex-col gap-1.5 p-2.5 md:w-[clamp(224px,calc(224px*min(var(--iris-text-scale,1),1.3)),276px)] md:flex-none md:px-3 md:py-3.5"
    data-settings-list
  >
    {#if viewport.narrow}
      <div class="flex shrink-0 items-center justify-between gap-3 pl-2 pb-1">
        <h1 class="text-base font-semibold iris-ink">Settings</h1>
        <button type="button" class="iris-control px-3.5" onclick={onClose}>Close</button>
      </div>
    {/if}
    <div class="relative shrink-0 pb-1">
      <SidebarIcon
        name="search"
        size={13}
        class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-[calc(50%+2px)] iris-dim"
      />
      <input
        bind:this={searchEl}
        bind:value={query}
        type="search"
        role="combobox"
        placeholder="Search settings"
        aria-label="Search settings"
        aria-autocomplete="list"
        aria-expanded={searching}
        aria-controls="settings-results"
        aria-activedescendant={results.length > 0 ? `settings-result-${highlighted}` : undefined}
        autocomplete="off"
        spellcheck="false"
        class="iris-input w-full py-1.5 pl-8 pr-2.5 text-xs"
        oninput={() => (highlighted = 0)}
        onkeydown={handleSearchKeydown}
      />
    </div>
    {#if searching}
      <div
        id="settings-results"
        role="listbox"
        aria-label="Search results"
        class="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto"
      >
        {#each results as result, i (result.key)}
          <button
            type="button"
            role="option"
            id="settings-result-{i}"
            aria-selected={i === highlighted}
            tabindex="-1"
            data-settings-result={result.key}
            class="iris-row shrink-0 px-2.5 py-1.5 text-left {i === highlighted
              ? 'iris-row-selected'
              : 'iris-wash-hover'}"
            onclick={() => openResult(i)}
          >
            <span class="block text-scaled-[13px] iris-ink">{result.label}</span>
            <span class="mt-0.5 block text-scaled-[11px] iris-dim">{result.detail}</span>
          </button>
        {/each}
      </div>
    {:else}
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <nav
        class="flex min-h-0 flex-1 flex-col gap-0 overflow-x-visible overflow-y-auto"
        aria-label="Settings sections"
        onkeydown={handleNavKeydown}
      >
        {#each groups as group, groupIndex (group.name)}
          <div
            role="group"
            aria-labelledby="settings-group-{group.name}"
            class="flex shrink-0 flex-col items-stretch gap-0.5"
          >
            <div
              id="settings-group-{group.name}"
              class="shrink-0 px-2.5 pb-1 text-scaled-[11px] font-medium iris-dim max-md:text-xs {groupIndex === 0
                ? 'pt-2'
                : 'pt-3.5'}"
            >
              {group.name}
            </div>
            {#each group.sections as section (section.id)}
              {@render navButton(section)}
            {/each}
          </div>
        {/each}

        {#if footerSections.length > 0}
          <div class="min-h-4 flex-1" aria-hidden="true"></div>
          <div
            role="group"
            aria-label="Reference and about"
            data-settings-nav-footer
            class="iris-hairline-t flex shrink-0 flex-col items-stretch gap-0.5 pt-2"
          >
            {#each footerSections as section (section.id)}
              {@render navButton(section)}
            {/each}
          </div>
        {/if}
      </nav>
    {/if}
    <p class="px-2 text-scaled-[11px] iris-dim {searching && results.length === 0 ? '' : 'sr-only'}" role="status">
      {#if searching}
        {results.length === 0
          ? `No setting matches “${query.trim()}”.`
          : `${results.length} result${results.length === 1 ? '' : 's'}`}
      {/if}
    </p>
  </div>
  {/if}

  {#if showPage}
  <div class="flex min-h-0 min-w-0 flex-1 flex-col" data-settings-page>
    {#if viewport.narrow}
      <div class="iris-chat-header flex shrink-0 items-center justify-between gap-2 px-2 py-1">
        <button
          type="button"
          class="iris-wash-hover iris-focus-ring grid shrink-0 place-items-center rounded-lg iris-dim"
          aria-label={subpage ? `Back to ${subpage.crumb}` : 'All settings'}
          data-settings-back
          onclick={backToList}
        >
          <SidebarIcon name="chevron" size={16} class="rotate-180" />
        </button>
        <button
          type="button"
          class="iris-control inline-flex shrink-0 items-center gap-2 px-3 py-1 text-xs"
          onclick={onClose}
          title="Close settings (Esc or {shortcutLabel})"
        >
          Close
        </button>
      </div>
    {/if}

    <div bind:this={pageEl} data-zoom-scroll="keep" class="min-h-0 flex-1 overflow-y-auto px-4 py-5 pb-16 sm:px-8 sm:py-[30px]">
      <div class="mx-auto w-full max-w-[740px]" data-settings-column>
        {#if subpage}
          <nav aria-label="Breadcrumb" class="mb-2 flex items-center text-xs">
            <button
              type="button"
              class="iris-accent-ink hover:underline"
              data-settings-crumb-back
              onclick={subpage.onBack}
            >
              {subpage.crumb}
            </button>
            <span class="mx-1.5 iris-dim" aria-hidden="true">/</span>
            <span class="truncate iris-muted">{subpage.title}</span>
          </nav>
        {/if}

        <header class="mb-[22px] flex items-start justify-between gap-4">
          <div class="min-w-0 flex-1">
            <h1 class="flex items-center gap-2.5 text-scaled-[21px] font-semibold leading-[1.25] tracking-[-0.01em] iris-ink">{#if subpage?.color}<span
                class="iris-agent-dot h-2.5 w-2.5 shrink-0 rounded-full"
                style={agentColorStyle(subpage.color)}
                aria-hidden="true"
              ></span>{/if}<span class="truncate">{subpage ? subpage.title : active.label}</span></h1>
            <p class="mt-1 text-scaled-[13px] leading-relaxed iris-muted">
              {subpage ? subpage.subtitle : active.summary}
            </p>
          </div>
          <div class="flex shrink-0 items-center gap-2">
            {#if headerAction}
              <button
                type="button"
                class="iris-btn-primary inline-flex shrink-0 items-center px-3 py-1.5 text-xs disabled:opacity-50"
                disabled={headerAction.disabled}
                title={headerAction.title}
                data-settings-header-action
                onclick={headerAction.onClick}
              >
                {headerAction.label}
              </button>
            {/if}
            {#if !viewport.narrow}
              <button
                type="button"
                class="iris-control inline-flex shrink-0 items-center gap-2 px-3 py-1.5 text-xs"
                onclick={onClose}
                title="Close settings (Esc or {shortcutLabel})"
              >
                Close
                <kbd class="hidden font-mono text-scaled-[11px] iris-dim sm:inline compact:hidden">Esc</kbd>
              </button>
            {/if}
          </div>
        </header>

        <div class="space-y-6">
          {#if ActiveSection}
            <ActiveSection
              {ui}
              {app}
              {config}
              {onUiChange}
              {onOpenUpdate}
              onOpenSection={openPage}
              {onHostHealthUpdate}
              {bridgeUpdateBatch}
              {onDismissBridgeUpdateBatch}
              onSubpageChange={(next) => (subpage = next)}
              onHeaderActionChange={(next) => (headerAction = next)}
            />
          {:else}
            {@render status?.()}
          {/if}
        </div>
      </div>
    </div>
  </div>
  {/if}
</div>

<style>
  /* The setting a search result opened, marked for a moment. */
  :global([data-setting-found]) {
    border-radius: 0.5rem;
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
</style>
