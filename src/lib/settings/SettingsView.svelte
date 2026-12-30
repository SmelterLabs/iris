<script lang="ts">
  import { onMount, tick, untrack, type Snippet } from 'svelte';
  import { viewport } from '../compactViewport.svelte';
  import SidebarIcon from '../components/SidebarIcon.svelte';
  import {
    SETTINGS_GROUPS,
    STATUS_SECTION,
    settingsSections,
    findSettingsSection,
    neighbourSettingsSectionId,
  } from './sections';
  import { findSettingElement, searchSettings, type SettingsSearchResult } from './settingsSearch';
  import type { CompanionGatewayUpdateBatch, HostHealthStatus, UpdateCheckResult } from '../types';
  import type { SettingsAppInfo, SettingsConfigInfo, SettingsUiState } from './types';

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
    bridgeUpdateAvailable?: boolean;
    /** Recent companion gateway update batch journal, if any. */
    bridgeUpdateBatch?: CompanionGatewayUpdateBatch | null;
    /** Clear the recent companion gateway update batch summary. */
    onDismissBridgeUpdateBatch?: () => void;
    /** Forward fresh host health snapshots back to the app. */
    onHostHealthUpdate?: (status: HostHealthStatus) => void;
  }

  let { sectionId, ui, app, config, shortcutLabel, onSectionChange, onUiChange, onOpenUpdate, onClose, reveal = null, onRevealed, pageRequest, status, updateAvailable = false, bridgeUpdateAvailable = false, bridgeUpdateBatch = null, onDismissBridgeUpdateBatch, onHostHealthUpdate }: Props = $props();

  const sections = $derived(settingsSections(!!status && viewport.compact));
  const active = $derived(findSettingsSection(sectionId, sections));
  const ActiveSection = $derived(active.component);

  let rootEl = $state<HTMLElement | null>(null);
  let pageEl = $state<HTMLElement | null>(null);
  let searchEl = $state<HTMLInputElement | null>(null);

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

  /** The headings with their pages. A phone has little use for the keyboard shortcuts: they come last. */
  const groups = $derived.by(() => {
    const list = SETTINGS_GROUPS.map((name) => ({
      name: name as string,
      sections: sections.filter((section) => section.group === name && !(viewport.narrow && section.id === 'shortcuts')),
    }));
    if (viewport.narrow) {
      list.push({ name: 'With a keyboard', sections: sections.filter((section) => section.id === 'shortcuts') });
    }
    return list;
  });

  function openPage(id: string) {
    onSectionChange(id);
    if (!viewport.narrow) return;
    listOpen = false;
    void tick().then(() => {
      if (pageEl) pageEl.scrollTop = 0;
      focusActivePage();
    });
  }

  function backToList() {
    listOpen = true;
    void tick().then(focusActivePage);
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
    return () => stopLooking();
  });

  $effect(() => {
    const target = reveal;
    if (!target || target.sectionId !== active.id) return;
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

  /** Bring the setting into view and mark it briefly, once its page shows it. */
  function showSetting(page: HTMLElement, result: SettingsSearchResult) {
    const mark = () => {
      const el = findSettingElement(page, result);
      if (!el) return false;
      stopLooking();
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
    const nextId = neighbourSettingsSectionId(active.id, step, sections);
    onSectionChange(nextId);
    queueMicrotask(() => {
      rootEl?.querySelector<HTMLElement>(`[data-settings-nav="${nextId}"]`)?.focus();
    });
  }
</script>

<div
  bind:this={rootEl}
  class="iris-settings-surface absolute inset-0 z-30 flex min-h-0 flex-col md:flex-row"
  role="dialog"
  aria-modal="true"
  aria-label="Settings"
>
  {#if showList}
  <div
    class="iris-sidebar flex min-h-0 flex-1 flex-col gap-2 p-2 md:w-[220px] md:flex-none md:p-2.5"
    data-settings-list
  >
    {#if viewport.narrow}
      <div class="flex shrink-0 items-center justify-between gap-3 pl-2">
        <h1 class="text-base font-semibold iris-ink">Settings</h1>
        <button type="button" class="iris-control px-3.5" onclick={onClose}>Close</button>
      </div>
    {/if}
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
      class="iris-input w-full shrink-0 px-2.5 py-1.5 text-xs compact:text-[16px]"
      oninput={() => (highlighted = 0)}
      onkeydown={handleSearchKeydown}
    />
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
            <span class="block text-[13px] iris-ink">{result.label}</span>
            <span class="mt-0.5 block text-[11px] iris-dim">{result.detail}</span>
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
        {#each groups as group (group.name)}
          <div
            role="group"
            aria-labelledby="settings-group-{group.name}"
            class="flex shrink-0 flex-col items-stretch gap-0.5"
          >
            <div
              id="settings-group-{group.name}"
              class="shrink-0 px-2.5 pb-1 pt-3 text-[11px] font-medium iris-dim max-md:text-xs"
            >
              {group.name}
            </div>
            {#each group.sections as section (section.id)}
              <button
                type="button"
                data-settings-nav={section.id}
                aria-current={section.id === active.id ? 'page' : undefined}
                tabindex={section.id === active.id ? 0 : -1}
                class="iris-row shrink-0 whitespace-nowrap px-2.5 py-1.5 text-left text-[13px] outline-none max-md:flex max-md:items-center max-md:gap-2 max-md:text-[15px] {section.id ===
                active.id
                  ? 'iris-row-selected'
                  : 'iris-wash-hover'}"
                onclick={() => openPage(section.id)}
              >
                {section.label}
                {#if updateAvailable && section.id === STATUS_SECTION.id}
                  <span class="iris-tint-accent rounded-full px-2 py-0.5 text-[11px]" data-settings-update>Update available</span>
                {/if}
                {#if bridgeUpdateAvailable && section.id === 'hosts'}
                  <span class="iris-tint-warn rounded-full px-2 py-0.5 text-[11px]" data-settings-bridge-update>Plugin behind</span>
                {/if}
                {#if viewport.narrow}
                  <SidebarIcon name="chevron" size={12} class="ml-auto iris-dim" />
                {/if}
              </button>
            {/each}
          </div>
        {/each}
      </nav>
    {/if}
    <p class="px-2 text-[11px] iris-dim {searching && results.length === 0 ? '' : 'sr-only'}" role="status">
      {#if searching}
        {results.length === 0
          ? `No setting matches “${query.trim()}”.`
          : `${results.length} result${results.length === 1 ? '' : 's'}`}
      {/if}
    </p>
    <div class="mt-auto shrink-0 px-2 pb-1 text-[11px] leading-relaxed iris-dim">
      {active.id === 'sidebar' ? 'Choose Save after editing a Smart Folder.' : 'Changes are saved as you make them.'}
    </div>
  </div>
  {/if}

  {#if showPage}
  <div class="flex min-h-0 min-w-0 flex-1 flex-col" data-settings-page>
    <header class="iris-chat-header flex shrink-0 items-center justify-between gap-3 px-4 py-2.5 max-md:gap-1 max-md:px-2 max-md:py-1 sm:px-6">
      {#if viewport.narrow}
        <button
          type="button"
          class="iris-wash-hover iris-focus-ring grid shrink-0 place-items-center rounded-lg iris-dim"
          aria-label="All settings"
          data-settings-back
          onclick={backToList}
        >
          <SidebarIcon name="chevron" size={16} class="rotate-180" />
        </button>
      {/if}
      <div class="min-w-0 flex-1">
        <h1 class="truncate text-sm font-semibold iris-ink max-md:text-base">{active.label}</h1>
        <!-- A small window has no room for the whole line; the pages explain themselves. -->
        <p class="truncate text-[11px] iris-muted compact:hidden">{active.summary}</p>
      </div>
      <button
        type="button"
        class="iris-control inline-flex shrink-0 items-center gap-2 px-2.5 py-1 text-[11px]"
        onclick={onClose}
        title="Close settings (Esc or {shortcutLabel})"
      >
        Close
        <kbd class="hidden font-mono text-[10px] iris-dim sm:inline compact:hidden">Esc</kbd>
      </button>
    </header>

    <div bind:this={pageEl} class="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
      <div class="mx-auto w-full max-w-2xl space-y-3">
        {#if ActiveSection}
          <ActiveSection {ui} {app} {config} {onUiChange} {onOpenUpdate} onOpenSection={openPage} {onHostHealthUpdate} {bridgeUpdateBatch} {onDismissBridgeUpdateBatch} />
        {:else}
          {@render status?.()}
        {/if}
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
