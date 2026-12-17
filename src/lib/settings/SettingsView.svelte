<script lang="ts">
  import { onMount } from 'svelte';
  import {
    SETTINGS_SECTIONS,
    findSettingsSection,
    neighbourSettingsSectionId,
  } from './sections';
  import type { UpdateCheckResult } from '../types';
  import type { SettingsAppInfo, SettingsConfigInfo, SettingsUiState } from './types';

  /**
   * Full-window settings view: section list on the left, the selected section on the right.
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
  }

  let { sectionId, ui, app, config, shortcutLabel, onSectionChange, onUiChange, onOpenUpdate, onClose }: Props = $props();

  const active = $derived(findSettingsSection(sectionId));
  const ActiveSection = $derived(active.component);

  let rootEl = $state<HTMLElement | null>(null);

  // Take focus on open. The caller hands focus back when the view closes.
  onMount(() => {
    rootEl?.querySelector<HTMLElement>('[data-settings-nav][aria-current="page"]')?.focus();
  });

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
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <nav
    class="iris-sidebar flex shrink-0 flex-row gap-1 overflow-x-auto border-b border-white/10 p-2 md:w-[220px] md:flex-col md:gap-0.5 md:overflow-x-visible md:border-b-0 md:p-2.5"
    aria-label="Settings sections"
    onkeydown={handleNavKeydown}
  >
    <div class="hidden px-2 pb-2 pt-1 text-[11px] font-semibold uppercase tracking-wider iris-dim md:block">
      Settings
    </div>
    {#each SETTINGS_SECTIONS as section (section.id)}
      <button
        type="button"
        data-settings-nav={section.id}
        aria-current={section.id === active.id ? 'page' : undefined}
        tabindex={section.id === active.id ? 0 : -1}
        class="iris-row shrink-0 whitespace-nowrap px-2.5 py-1.5 text-left text-[13px] outline-none {section.id === active.id
          ? 'iris-row-selected'
          : 'iris-wash-hover'}"
        onclick={() => onSectionChange(section.id)}
      >
        {section.label}
      </button>
    {/each}
    <div class="mt-auto hidden px-2 pb-1 text-[11px] leading-relaxed iris-dim md:block">
      {active.id === 'sidebar' ? 'Choose Save after editing a Smart Folder.' : 'Changes are saved as you make them.'}
    </div>
  </nav>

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

    <div class="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
      <div class="mx-auto w-full max-w-2xl space-y-3">
        <ActiveSection {ui} {app} {config} {onUiChange} {onOpenUpdate} onOpenSection={onSectionChange} />
      </div>
    </div>
  </div>
</div>
