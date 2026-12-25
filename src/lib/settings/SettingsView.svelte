<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import {
    SETTINGS_GROUPS,
    SETTINGS_SECTIONS,
    findSettingsSection,
    neighbourSettingsSectionId,
  } from './sections';
  import { findSettingElement, searchSettings, type SettingsSearchResult } from './settingsSearch';
  import type { UpdateCheckResult } from '../types';
  import type { SettingsAppInfo, SettingsConfigInfo, SettingsUiState } from './types';

  /**
   * Full-window settings view: search and section list on the left, the selected section on the right.
   * It is mounted only while open and sits over the workspace, which stays mounted
   * underneath so the open session and its scroll position are untouched.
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
  }

  let { sectionId, ui, app, config, shortcutLabel, onSectionChange, onUiChange, onOpenUpdate, onClose, reveal = null, onRevealed }: Props = $props();

  const active = $derived(findSettingsSection(sectionId));
  const ActiveSection = $derived(active.component);

  let rootEl = $state<HTMLElement | null>(null);
  let pageEl = $state<HTMLElement | null>(null);
  let searchEl = $state<HTMLInputElement | null>(null);

  let query = $state('');
  /** The result Enter opens; the arrow keys move it. */
  let highlighted = $state(0);
  const searching = $derived(query.trim() !== '');
  const results = $derived(searchSettings(query, SETTINGS_SECTIONS));

  /** Focus the open page in the list, scrolled fully into view where the list is one row. */
  function focusActivePage() {
    const el = rootEl?.querySelector<HTMLElement>('[data-settings-nav][aria-current="page"]');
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
    // Where the list sits above the page, the results would cover most of it.
    if (window.matchMedia?.('(max-width: 767.98px)').matches) {
      query = '';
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
    const nextId = neighbourSettingsSectionId(active.id, step);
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
  <div
    class="iris-sidebar flex shrink-0 flex-col gap-2 border-b border-white/10 p-2 md:min-h-0 md:w-[220px] md:border-b-0 md:p-2.5"
  >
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
        class="flex max-h-[45vh] min-h-0 flex-col gap-0.5 overflow-y-auto md:max-h-none md:flex-1"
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
        class="flex flex-row gap-1 overflow-x-auto md:min-h-0 md:flex-1 md:flex-col md:gap-0 md:overflow-x-visible md:overflow-y-auto"
        aria-label="Settings sections"
        onkeydown={handleNavKeydown}
      >
        {#each SETTINGS_GROUPS as group (group)}
          <div
            role="group"
            aria-labelledby="settings-group-{group}"
            class="flex shrink-0 flex-row items-center gap-1 md:flex-col md:items-stretch md:gap-0.5"
          >
            <div
              id="settings-group-{group}"
              class="shrink-0 px-2.5 text-[11px] font-medium iris-dim md:pb-1 md:pt-3"
            >
              {group}
            </div>
            {#each SETTINGS_SECTIONS.filter((section) => section.group === group) as section (section.id)}
              <button
                type="button"
                data-settings-nav={section.id}
                aria-current={section.id === active.id ? 'page' : undefined}
                tabindex={section.id === active.id ? 0 : -1}
                class="iris-row shrink-0 whitespace-nowrap px-2.5 py-1.5 text-left text-[13px] outline-none {section.id ===
                active.id
                  ? 'iris-row-selected'
                  : 'iris-wash-hover'}"
                onclick={() => onSectionChange(section.id)}
              >
                {section.label}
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
    <div class="mt-auto hidden shrink-0 px-2 pb-1 text-[11px] leading-relaxed iris-dim md:block">
      {active.id === 'sidebar' ? 'Choose Save after editing a Smart Folder.' : 'Changes are saved as you make them.'}
    </div>
  </div>

  <div class="flex min-h-0 min-w-0 flex-1 flex-col">
    <header class="iris-chat-header flex shrink-0 items-center justify-between gap-3 px-4 py-2.5 sm:px-6">
      <div class="min-w-0">
        <h1 class="truncate text-sm font-semibold iris-ink">{active.label}</h1>
        <p class="truncate text-[11px] iris-muted">{active.summary}</p>
      </div>
      <button
        type="button"
        class="iris-control inline-flex shrink-0 items-center gap-2 px-2.5 py-1 text-[11px]"
        onclick={onClose}
        title="Close settings (Esc or {shortcutLabel})"
      >
        Close
        <kbd class="hidden font-mono text-[10px] iris-dim sm:inline">Esc</kbd>
      </button>
    </header>

    <div bind:this={pageEl} class="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
      <div class="mx-auto w-full max-w-2xl space-y-3">
        <ActiveSection {ui} {app} {config} {onUiChange} {onOpenUpdate} onOpenSection={onSectionChange} />
      </div>
    </div>
  </div>
</div>

<style>
  /* The setting a search result opened, marked for a moment. */
  :global([data-setting-found]) {
    border-radius: 0.5rem;
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
</style>
