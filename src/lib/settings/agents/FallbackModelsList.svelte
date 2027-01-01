<script lang="ts">
  import ModelPicker from '../../components/ModelPicker.svelte';
  import {
    MAX_FALLBACK_MODELS,
    addFallback,
    moveFallback,
    removeFallbackAt,
    replaceFallbackAt,
    sameModel,
    type ChainEntry,
  } from '../../agentModels';
  import { modelAccessibleName } from '../../modelDisplay';
  import type { ModelPickerSelection, PickerDisabledModel } from '../../modelPicker';
  import type { FavoriteModel, ModelOptionsResponse } from '../../types';

  /**
   * An ordered list of fallback models: one shared model picker per entry, with add,
   * remove and reorder (drag handle, or the move buttons and arrow keys). An empty list
   * shows a single empty picker, so the common case of one fallback is one click.
   */
  interface Props {
    chain: FavoriteModel[];
    /** The state of each saved entry, in the same order (see `describeChain`). */
    entries: ChainEntry[];
    /** The model the chain stands in for; it cannot be chosen as a fallback. */
    startModel: FavoriteModel | null;
    options: ModelOptionsResponse | null;
    loading: boolean;
    loadError: string | null;
    favorites: FavoriteModel[];
    /** Prefix of the element ids, unique per list on the page. */
    idPrefix: string;
    /** Whose list this is, for labels read by assistive technology ("all agents", an agent's name). */
    subject: string;
    /** One line in the picker saying whose models are listed. */
    sourceNote: string | null;
    /** Where an entry is not offered, for its warning ("Local Host"). Null for the global list. */
    hostName?: string | null;
    onRefresh: (() => void) | null;
    onToggleFavorite: (fav: FavoriteModel) => void;
    onChange: (chain: FavoriteModel[]) => void;
  }

  let {
    chain,
    entries,
    startModel,
    options,
    loading,
    loadError,
    favorites,
    idPrefix,
    subject,
    sourceNote,
    hostName = null,
    onRefresh,
    onToggleFavorite,
    onChange,
  }: Props = $props();

  /** An empty picker the user asked for with "Add fallback"; nothing is saved until it is filled. */
  let draftRequested = $state(false);
  let listEl = $state<HTMLOListElement | null>(null);
  let drag = $state<{ from: number; over: number } | null>(null);

  const full = $derived(chain.length >= MAX_FALLBACK_MODELS);
  const showDraft = $derived(!full && (draftRequested || chain.length === 0));
  const rowCount = $derived(chain.length + (showDraft ? 1 : 0));

  function rowLabel(index: number): string {
    return rowCount === 1 ? 'Fallback' : `Fallback ${index + 1}`;
  }

  /** Everything already used: the default and every other entry of this chain. */
  function disabledFor(index: number): PickerDisabledModel[] {
    const out: PickerDisabledModel[] = [];
    if (startModel) out.push({ ...startModel, reason: 'already the default' });
    chain.forEach((model, i) => {
      if (i === index || (startModel && sameModel(model, startModel))) return;
      out.push({ ...model, reason: `already ${rowLabel(i)}` });
    });
    return out;
  }

  function pickAt(index: number, selection: ModelPickerSelection | null) {
    if (!selection) return;
    const model = { provider: selection.provider, model: selection.model };
    if (index >= chain.length) {
      const next = addFallback(chain, model);
      if (next !== chain) {
        draftRequested = false;
        onChange(next);
      }
      return;
    }
    const next = replaceFallbackAt(chain, index, model);
    if (next !== chain) onChange(next);
  }

  function move(from: number, to: number) {
    const next = moveFallback(chain, from, to);
    if (next !== chain) onChange(next);
  }

  function handleHandleKeydown(e: KeyboardEvent, index: number) {
    const step = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
    if (step === 0) return;
    e.preventDefault();
    move(index, index + step);
  }

  // Dragging uses pointer events: the webview's own drag-and-drop is taken by folder drops.
  function rowAt(clientY: number): number {
    const rows = listEl ? [...listEl.querySelectorAll<HTMLElement>('[data-fallback-entry]')] : [];
    let target = drag?.over ?? 0;
    rows.forEach((row, i) => {
      const rect = row.getBoundingClientRect();
      if (clientY >= rect.top && clientY <= rect.bottom) target = i;
    });
    if (rows.length > 0) {
      if (clientY < rows[0].getBoundingClientRect().top) target = 0;
      if (clientY > rows[rows.length - 1].getBoundingClientRect().bottom) target = rows.length - 1;
    }
    return target;
  }

  function handleDragStart(e: PointerEvent, index: number) {
    if (e.button !== 0 || chain.length < 2) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    drag = { from: index, over: index };
  }

  function handleDragMove(e: PointerEvent) {
    if (!drag) return;
    const over = rowAt(e.clientY);
    if (over !== drag.over) drag = { ...drag, over };
  }

  function handleDragEnd(commit: boolean) {
    const current = drag;
    drag = null;
    if (commit && current && current.from !== current.over) move(current.from, current.over);
  }
</script>

<div class="min-w-0 space-y-1.5" data-fallback-list={idPrefix}>
  <ol bind:this={listEl} class="space-y-1.5" aria-label="Fallback models for {subject}">
    {#each chain as model, i (model.provider + '\u0000' + model.model)}
      {@const state = entries[i]?.state ?? 'ok'}
      {@const name = modelAccessibleName(model.model, { provider: model.provider })}
      <li
        data-fallback-entry={JSON.stringify([model.provider, model.model])}
        data-fallback-state={state}
        class="flex flex-wrap items-center gap-1.5 rounded-md {drag?.from === i
          ? 'opacity-50'
          : ''} {drag && drag.over === i && drag.from !== i ? 'iris-fallback-drop-target' : ''}"
      >
        <button
          type="button"
          class="iris-fallback-handle iris-wash-hover shrink-0 rounded px-1 py-1 text-xs leading-none iris-dim iris-focus-ring focus:outline-none disabled:opacity-30"
          disabled={chain.length < 2}
          data-fallback-action="reorder"
          aria-label="Reorder {rowLabel(i)} ({name}): drag, or press the up and down arrow keys"
          title="Drag to reorder"
          onpointerdown={(e) => handleDragStart(e, i)}
          onpointermove={handleDragMove}
          onpointerup={() => handleDragEnd(true)}
          onpointercancel={() => handleDragEnd(false)}
          onkeydown={(e) => handleHandleKeydown(e, i)}
        >
          <span aria-hidden="true">⠿</span>
        </button>
        <label class="w-[4.75rem] shrink-0 text-scaled-[11px] iris-muted" for="{idPrefix}-fallback-{i}">
          {rowLabel(i)}
        </label>
        <div class="min-w-0 flex-1">
          <ModelPicker
            triggerId="{idPrefix}-fallback-{i}"
            title={rowLabel(i)}
            {sourceNote}
            currentModel={model.model}
            currentProvider={model.provider}
            {options}
            {loading}
            {loadError}
            {favorites}
            disabledModels={disabledFor(i)}
            triggerClass="iris-control flex w-full min-w-0 items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs"
            triggerAriaLabel="{rowLabel(i)} for {subject}: {name}. Change model"
            {onRefresh}
            {onToggleFavorite}
            onSelect={(selection) => pickAt(i, selection)}
          />
        </div>
        <button
          type="button"
          class="iris-control shrink-0 px-1.5 py-0.5 text-xs disabled:opacity-40"
          disabled={i === 0}
          data-fallback-action="up"
          aria-label="Move {rowLabel(i)} ({name}) up"
          title="Move up"
          onclick={() => move(i, i - 1)}
        >
          ↑
        </button>
        <button
          type="button"
          class="iris-control shrink-0 px-1.5 py-0.5 text-xs disabled:opacity-40"
          disabled={i === chain.length - 1}
          data-fallback-action="down"
          aria-label="Move {rowLabel(i)} ({name}) down"
          title="Move down"
          onclick={() => move(i, i + 1)}
        >
          ↓
        </button>
        <button
          type="button"
          class="iris-control shrink-0 px-2 py-0.5 text-scaled-[11px]"
          aria-label="Remove {rowLabel(i)} ({name})"
          data-fallback-action="remove"
          onclick={() => onChange(removeFallbackAt(chain, i))}
        >
          Remove
        </button>
        {#if state === 'missing'}
          <p class="w-full pl-[6.5rem] text-scaled-[11px]" data-fallback-warning>
            <span class="iris-tint-warn rounded px-1.5 py-0.5 font-medium">Not offered</span>
            <span class="iris-muted">
              {hostName ? `${hostName} keeps this model but does not list it in the picker.` : 'No connected host offers this model. It is kept and skipped.'}
            </span>
          </p>
        {:else if state === 'duplicate'}
          <p class="w-full pl-[6.5rem] text-scaled-[11px]" data-fallback-warning>
            <span class="iris-tint-warn rounded px-1.5 py-0.5 font-medium">Skipped</span>
            <span class="iris-muted">The same model as the default, so it is never tried.</span>
          </p>
        {/if}
      </li>
    {/each}

    {#if showDraft}
      <li class="flex flex-wrap items-center gap-1.5" data-fallback-draft>
        <span class="shrink-0 px-1 py-1 text-xs leading-none opacity-0" aria-hidden="true">⠿</span>
        <label class="w-[4.75rem] shrink-0 text-scaled-[11px] iris-muted" for="{idPrefix}-fallback-{chain.length}">
          {rowLabel(chain.length)}
        </label>
        <div class="min-w-0 flex-1">
          <ModelPicker
            triggerId="{idPrefix}-fallback-{chain.length}"
            title={rowLabel(chain.length)}
            {sourceNote}
            unset
            currentModel={null}
            currentProvider={null}
            {options}
            {loading}
            {loadError}
            {favorites}
            disabledModels={disabledFor(chain.length)}
            placeholder={chain.length === 0 ? 'No fallback' : 'Choose a model'}
            triggerClass="iris-control flex w-full min-w-0 items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs iris-muted"
            triggerAriaLabel="{rowLabel(chain.length)} for {subject}: none chosen. Choose a model"
            {onRefresh}
            {onToggleFavorite}
            onSelect={(selection) => pickAt(chain.length, selection)}
          />
        </div>
        {#if chain.length > 0}
          <button
            type="button"
            class="iris-control shrink-0 px-2 py-0.5 text-scaled-[11px]"
            aria-label="Remove the empty {rowLabel(chain.length)}"
            onclick={() => (draftRequested = false)}
          >
            Remove
          </button>
        {/if}
      </li>
    {/if}
  </ol>

  <div class="flex flex-wrap items-center gap-2 pl-[1.6rem]">
    <button
      type="button"
      class="iris-control px-2 py-0.5 text-scaled-[11px] disabled:opacity-40"
      disabled={showDraft || full}
      data-fallback-add
      onclick={() => (draftRequested = true)}
    >
      + Add fallback
    </button>
    {#if full}
      <span class="text-scaled-[11px] iris-dim">A chain holds at most {MAX_FALLBACK_MODELS} models.</span>
    {/if}
  </div>
</div>

<style>
  .iris-fallback-handle {
    cursor: grab;
    touch-action: none;
  }
  .iris-fallback-handle:active {
    cursor: grabbing;
  }
  .iris-fallback-drop-target {
    outline: 1px dashed var(--accent, currentColor);
    outline-offset: 2px;
  }
</style>
