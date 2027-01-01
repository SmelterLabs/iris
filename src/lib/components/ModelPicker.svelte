<script lang="ts">
  import {
    describePickerSelection,
    isPeerDiscoveredModel,
    resolvePickerEffort,
    type ModelPickerSelection,
    type PickerDefaultOption,
    type PickerDisabledModel,
    type PopoverSide,
  } from '../modelPicker';
  import { describeModel, modelAccessibleName } from '../modelDisplay';
  import { effortText } from '../reasoningEffort';
  import type { FavoriteModel, ModelOptionsResponse } from '../types';
  import ModelLabel from './ModelLabel.svelte';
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
    /** Models that are listed but cannot be chosen here, each with a visible reason. */
    disabledModels?: PickerDisabledModel[];
    /** Nothing is chosen yet and no model stands in for it: the list marks no row. */
    unset?: boolean;
    title?: string;
    /** Word that marks the chosen model in the list. */
    activeLabel?: string;
    /** One line under the title saying whose models are listed. */
    sourceNote?: string | null;
    /**
     * Show the reasoning effort of the chosen model, on the trigger and as a control in the
     * popover (only where the choice can carry it).
     */
    showReasoning?: boolean;
    /**
     * When true alongside `showReasoning`, offers an explicit "Inherit" effort choice so users
     * can clear effort back to unset (`null`) and preserves unset effort when switching models.
     */
    allowInheritEffort?: boolean;
    /** The reasoning effort sent for the current choice; null when none was sent. */
    reasoningEffort?: string | null;
    /** The level a picked model gets while none was sent: the one the user last chose. */
    usualEffort?: string | null;
    /** Side of the trigger to open on when both sides have room. */
    prefer?: PopoverSide;
    triggerId?: string;
    /** Trigger text when neither a model nor a default label is displayed. */
    placeholder?: string;
    /** Spacing of the model label in the trigger: `dense` for a compact bar. */
    triggerSize?: 'dense' | 'normal';
    /** Show the provider beside the chosen model in the trigger. */
    showProvider?: boolean;
    triggerClass?: string;
    /** Classes used instead of `triggerClass` while the popover is open. */
    triggerOpenClass?: string | null;
    triggerAriaLabel?: string | null;
    triggerTitle?: string | null;
    disabled?: boolean;
    /**
     * The model actually answering when it is not the chosen one (a fallback). The trigger
     * shows it with a warning-tinted `fallback` marker; the popover still marks the chosen
     * model, and the choice itself is not changed.
     */
    serving?: { model: string; provider: string | null } | null;
    /** Element that takes focus when the picker closes; the trigger when not given. */
    focusOnClose?: (() => HTMLElement | null) | null;
    onClose?: (() => void) | null;
    onRefresh?: (() => void) | null;
    /** Opens Settings → Providers & accounts when no models are configured yet. */
    onOpenProviders?: (() => void) | null;
    localModelContext?: { agentId: string; sessionKey: string } | null;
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
    disabledModels = [],
    unset = false,
    title = 'Model & Provider',
    activeLabel = 'selected',
    sourceNote = null,
    showReasoning = false,
    allowInheritEffort = false,
    reasoningEffort = null,
    usualEffort = null,
    prefer = 'below',
    triggerId,
    placeholder = 'Choose a model',
    triggerSize = 'normal',
    showProvider = true,
    triggerClass = 'iris-input flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left text-xs',
    triggerOpenClass = null,
    triggerAriaLabel = null,
    triggerTitle = null,
    disabled = false,
    serving = null,
    focusOnClose = null,
    onClose = null,
    onRefresh = null,
    onOpenProviders = null,
    localModelContext = null,
    onToggleFavorite,
    onSelect,
  }: Props = $props();

  let triggerEl = $state<HTMLButtonElement | null>(null);

  const text = $derived(
    describePickerSelection(currentModel, currentProvider, options, defaultOption, placeholder),
  );
  // The provider is shown beside the model, unless it would only repeat the lab's name:
  // the logo already says that.
  const providerTag = $derived.by(() => {
    if (!showProvider || !currentModel || !text.secondary) return null;
    const lab = describeModel(currentModel, { provider: currentProvider }).labName;
    return lab && lab.toLowerCase() === text.secondary.toLowerCase() ? null : text.secondary;
  });
  const triggerName = $derived(
    currentModel
      ? modelAccessibleName(currentModel, { provider: currentProvider })
      : text.primary,
  );
  // The level in effect, fitted to the model shown: what the next message is sent with.
  const effortLabel = $derived.by(() => {
    if (!showReasoning) return null;
    const effort = resolvePickerEffort(
      options,
      {
        model: currentModel ?? defaultOption?.model ?? null,
        provider: currentModel ? currentProvider : (defaultOption?.provider ?? null),
      },
      reasoningEffort,
    );
    if (effort?.current) return effortText(effort.current, effort.levels);
    if (allowInheritEffort && currentModel && effort && effort.levels.length > 0) {
      return { label: 'Inherit', name: 'Inherit' };
    }
    return null;
  });
  const selectedPeerOnly = $derived(
    !serving && Boolean(currentModel) && isPeerDiscoveredModel(options, currentProvider, currentModel),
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
  aria-label="{triggerAriaLabel ?? `Model: ${triggerName}. Change model`}{effortLabel
    ? ` (reasoning effort: ${effortLabel.name})`
    : ''}"
  title={triggerTitle ?? undefined}
  data-model-picker-trigger
  data-model-picker-fallback={serving ? '' : undefined}
  onclick={() => (open ? close(false) : (open = true))}
>
  {#if serving}
    <span class="picker-fallback-icon shrink-0" aria-hidden="true">⚠</span>
    <!-- Hovers pass through to the button, so its tooltip (why a fallback is answering) shows
         instead of the label's raw model id. -->
    <span class="picker-fallback-model inline-flex min-w-0">
      <ModelLabel model={serving.model} provider={serving.provider} size={triggerSize} />
    </span>
    <span class="picker-fallback-tag shrink-0" data-model-picker-fallback-tag>
      <span aria-hidden="true">·</span> fallback
    </span>
  {:else if currentModel}
    <ModelLabel
      model={currentModel}
      provider={currentProvider}
      providerName={text.secondary}
      size={triggerSize}
      tag={providerTag}
    />
  {:else if defaultOption?.triggerOrder === 'model-only'}
    {#if defaultOption.model}
      <ModelLabel model={defaultOption.model} provider={defaultOption.provider} size={triggerSize} />
    {:else}
      <span class="min-w-0 truncate">{placeholder}</span>
    {/if}
  {:else}
    {#if defaultOption?.model && defaultOption.triggerOrder === 'model-first'}
      <!-- An inherited value: the model it resolves to, muted, then the word saying so. -->
      <span class="flex min-w-0 items-center gap-1.5 iris-muted" data-picker-inherited>
        <ModelLabel model={defaultOption.model} provider={defaultOption.provider ?? null} />
        <span class="shrink-0 iris-dim">· {text.primary}</span>
      </span>
    {:else}
      <span class="flex min-w-0 items-center gap-1.5">
        <span class="min-w-0 truncate">{text.primary}</span>
        {#if defaultOption?.model}
          <ModelLabel
            model={defaultOption.model}
            provider={defaultOption.provider ?? null}
            size="dense"
            class="iris-dim text-[0.92em]"
          />
        {/if}
      </span>
    {/if}
  {/if}
  {#if selectedPeerOnly}
    <span
      class="shrink-0 text-scaled-[10px] italic iris-muted"
      data-model-picker-peer-tag
      title="Seen on another profile on this host; not yet verified on this profile"
    >
      · seen on another profile
    </span>
  {/if}
  {#if effortLabel && !serving}
    <span class="shrink-0 iris-dim" data-picker-trigger-effort title="Reasoning effort: {effortLabel.name}">
      <span aria-hidden="true">·</span>
      {effortLabel.label}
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
  {allowInheritEffort}
  {reasoningEffort}
  {usualEffort}
  {defaultOption}
  {disabledModels}
  {unset}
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
  {onOpenProviders}
  {localModelContext}
  {onToggleFavorite}
  {onSelect}
/>

<style>
  [data-model-picker-fallback] {
    box-shadow: inset 0 0 0 1px var(--warn-edge);
    background: var(--warn-soft);
  }
  .picker-fallback-model {
    pointer-events: none;
  }
  .picker-fallback-icon {
    color: var(--warn);
  }
  .picker-fallback-tag {
    color: var(--warn-ink);
  }
</style>
