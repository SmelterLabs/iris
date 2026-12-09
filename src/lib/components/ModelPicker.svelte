<script lang="ts">
  import {
    describePickerSelection,
    type ModelPickerSelection,
    type PickerDefaultOption,
    type PopoverSide,
  } from '../modelPicker';
  import type { FavoriteModel, ModelOptionsResponse } from '../types';
  import ModelPickerPopover from './ModelPickerPopover.svelte';

  /**
   * The one model picker of the app: a trigger button showing the current choice, and the
   * popover it opens. Every surface that lets the user choose a model renders this
   * component, so grouping, search, favorites and keyboard handling cannot differ between
   * them. The surface owns the data: it passes the model list of the agent it is about
   * (with its loading and error state), the shared favorites list, and the current choice.
   */
  interface Props {
    /** Bindable, so a surface can open the picker itself (the `/model` command). */
    open?: boolean;
    currentModel: string | null;
    currentProvider: string | null;
    /** The gateway's answer for the agent this surface is about; null until it is known. */
    options: ModelOptionsResponse | null;
    loading: boolean;
    /** Why the model list could not be loaded, when it could not. */
    loadError?: string | null;
    favorites: FavoriteModel[];
    /** True while a pick is being applied; rows are disabled meanwhile. */
    saving?: boolean;
    /** A failure to apply a pick or save a favorite, shown inside the popover. */
    error?: string | null;
    /** Offers "no specific model" as the first row. Without it a model must be chosen. */
    defaultOption?: PickerDefaultOption | null;
    title?: string;
    /** Word that marks the chosen model in the list. */
    activeLabel?: string;
    /** One line under the title saying whose models are listed. */
    sourceNote?: string | null;
    /** Show the reasoning effort control (only where the choice can carry it). */
    showReasoning?: boolean;
    /** Side of the trigger to open on when both sides have room. */
    prefer?: PopoverSide;
    triggerId?: string;
    /** Replaces the default trigger text (the chosen model and its provider). */
    triggerLabel?: string | null;
    triggerClass?: string;
    /** Classes used instead of `triggerClass` while the popover is open. */
    triggerOpenClass?: string | null;
    triggerAriaLabel?: string | null;
    triggerTitle?: string | null;
    disabled?: boolean;
    /** Element that takes focus when the picker closes; the trigger when not given. */
    focusOnClose?: (() => HTMLElement | null) | null;
    onClose?: (() => void) | null;
    onRefresh?: (() => void) | null;
    onToggleFavorite: (fav: FavoriteModel) => void;
    /** `null` means the no-selection row was chosen. May reject to keep the picker open. */
    onSelect: (selection: ModelPickerSelection | null) => Promise<void> | void;
  }

  let {
    open = $bindable(false),
    currentModel,
    currentProvider,
    options,
    loading,
    loadError = null,
    favorites,
    saving = false,
    error = null,
    defaultOption = null,
    title = 'Model & Provider',
    activeLabel = 'selected',
    sourceNote = null,
    showReasoning = false,
    prefer = 'below',
    triggerId,
    triggerLabel = null,
    triggerClass = 'iris-input flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left text-xs',
    triggerOpenClass = null,
    triggerAriaLabel = null,
    triggerTitle = null,
    disabled = false,
    focusOnClose = null,
    onClose = null,
    onRefresh = null,
    onToggleFavorite,
    onSelect,
  }: Props = $props();

  let triggerEl = $state<HTMLButtonElement | null>(null);

  const text = $derived(
    describePickerSelection(currentModel, currentProvider, options, defaultOption),
  );
  // The chevron points the way the popover goes, and turns over while it is open.
  const chevron = $derived((prefer === 'above') !== open ? '▴' : '▾');

  function close(restoreFocus: boolean) {
    open = false;
    onClose?.();
    if (restoreFocus) (focusOnClose ? focusOnClose() : triggerEl)?.focus();
  }
</script>

<button
  bind:this={triggerEl}
  id={triggerId}
  type="button"
  class={open && triggerOpenClass ? triggerOpenClass : triggerClass}
  {disabled}
  aria-haspopup="dialog"
  aria-expanded={open}
  aria-label={triggerAriaLabel ?? `Model: ${text.primary}. Change model`}
  title={triggerTitle ?? undefined}
  data-model-picker-trigger
  onclick={() => (open ? close(false) : (open = true))}
>
  {#if triggerLabel !== null}
    <span class="truncate">{triggerLabel}</span>
  {:else}
    <span class="flex min-w-0 items-baseline gap-1.5">
      <span class="min-w-0 truncate {text.isPlaceholder ? '' : 'font-mono'}">{text.primary}</span>
      {#if text.secondary}
        <span class="min-w-0 shrink-1000 truncate text-scaled-[10px] iris-dim">{text.secondary}</span>
      {/if}
    </span>
  {/if}
  <span class="shrink-0 text-scaled-[9px] iris-dim" aria-hidden="true">{chevron}</span>
</button>

<ModelPickerPopover
  {open}
  anchor={triggerEl}
  {prefer}
  {title}
  {activeLabel}
  {sourceNote}
  {showReasoning}
  {defaultOption}
  {currentModel}
  {currentProvider}
  {options}
  {favorites}
  {loading}
  {loadError}
  {saving}
  {error}
  onClose={close}
  {onRefresh}
  {onToggleFavorite}
  {onSelect}
/>
