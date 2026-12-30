<script lang="ts" module>
  import type { CompareStatus } from '../subagentCompare';

  let pickerCount = 0;

  export interface ComparePickerOption {
    id: string;
    /** The short one-line label. */
    label: string;
    /** The heading it is listed under; options of one group stand together. */
    group?: string;
    /** Longer text for the tooltip, e.g. the whole task. */
    title?: string;
    /** The worker's model, for its logo; a worker without one shows the neutral icon. */
    model?: string | null;
    provider?: string | null;
    /** The worker's status, for its dot. The status is also written in `label`. */
    status?: CompareStatus | null;
  }
</script>

<script lang="ts">
  /**
   * The worker picker of a compare column: a button that opens a listbox exactly as wide
   * as the button, so the list never leaves its column however long a worker's task is.
   * Arrow keys, Home and End move, Enter or Space chooses, Escape, Tab or a click
   * elsewhere closes. The button and every option show the worker's model logo and a dot
   * in the colour of its status, in front of the label that names both.
   */
  import ModelLogo from './ModelLogo.svelte';
  import SubagentStatusDot from './SubagentStatusDot.svelte';

  interface Props {
    options: ComparePickerOption[];
    selectedId: string;
    /** What the picker chooses, for assistive technology. */
    label: string;
    onSelect: (id: string) => void;
  }

  let { options, selectedId, label, onSelect }: Props = $props();

  const uid = `compare-picker-${(pickerCount += 1)}`;

  let open = $state(false);
  let activeIndex = $state(0);
  let rootEl = $state<HTMLDivElement | null>(null);
  let buttonEl = $state<HTMLButtonElement | null>(null);
  let listEl = $state<HTMLDivElement | null>(null);

  const selected = $derived(options.find((o) => o.id === selectedId) ?? null);

  function openList() {
    if (options.length === 0) return;
    activeIndex = Math.max(0, options.findIndex((o) => o.id === selectedId));
    open = true;
  }

  function closeList(refocus = true) {
    if (!open) return;
    open = false;
    if (refocus) buttonEl?.focus();
  }

  function choose(index: number) {
    const option = options[index];
    closeList();
    if (option && option.id !== selectedId) onSelect(option.id);
  }

  function handleButtonKeydown(e: KeyboardEvent) {
    if (open) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openList();
    }
  }

  function handleListKeydown(e: KeyboardEvent) {
    const last = options.length - 1;
    switch (e.key) {
      case 'ArrowDown':
        activeIndex = Math.min(last, activeIndex + 1);
        break;
      case 'ArrowUp':
        activeIndex = Math.max(0, activeIndex - 1);
        break;
      case 'Home':
        activeIndex = 0;
        break;
      case 'End':
        activeIndex = last;
        break;
      case 'Enter':
      case ' ':
        choose(activeIndex);
        break;
      case 'Escape':
        closeList();
        break;
      case 'Tab':
        // Focus moves on by itself; the list only has to get out of the way.
        closeList(false);
        return;
      default:
        return;
    }
    // Escape here closes the list, not the dialog the picker sits in.
    e.preventDefault();
    e.stopPropagation();
  }

  // The roster can shrink while the list is open: the highlight stays on an option that
  // exists, and a list left with nothing to offer closes.
  $effect(() => {
    if (!open) return;
    if (options.length === 0) {
      closeList();
    } else if (activeIndex > options.length - 1) {
      activeIndex = options.length - 1;
    }
  });

  $effect(() => {
    if (!open) return;
    listEl?.focus();
    const handlePointerDown = (e: PointerEvent) => {
      if (rootEl && !rootEl.contains(e.target as Node)) closeList(false);
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => document.removeEventListener('pointerdown', handlePointerDown, true);
  });

  $effect(() => {
    if (!open) return;
    listEl?.querySelector<HTMLElement>(`#${uid}-option-${activeIndex}`)?.scrollIntoView?.({
      block: 'nearest',
    });
  });
</script>

<div class="relative min-w-0 flex-1" bind:this={rootEl} data-compare-picker>
  <button
    type="button"
    bind:this={buttonEl}
    class="iris-control iris-focus-ring flex w-full min-w-0 items-center gap-1.5 rounded-lg px-2 py-1 text-left text-xs"
    aria-haspopup="listbox"
    aria-expanded={open}
    aria-controls={open ? `${uid}-list` : undefined}
    aria-label={selected ? `${label}: ${selected.label}` : label}
    title={selected?.title ?? selected?.label}
    data-compare-picker-button
    onclick={() => (open ? closeList() : openList())}
    onkeydown={handleButtonKeydown}
  >
    {#if selected}
      <ModelLogo model={selected.model} provider={selected.provider} size={13} ring={false} decorative />
      {#if selected.status}
        <SubagentStatusDot tone={selected.status.tone} pulsing={selected.status.pulsing} />
      {/if}
    {/if}
    <span class="min-w-0 flex-1 truncate" data-compare-picker-label>{selected?.label ?? 'Select a worker'}</span>
    <span class="shrink-0 iris-dim" aria-hidden="true">▾</span>
  </button>

  {#if open}
    <!-- Anchored to both edges of the button, and opaque: the answers under the list do
         not show through its glass. -->
    <div class="iris-compare-picker-pop absolute inset-x-0 top-full z-20 mt-1" data-compare-picker-pop>
    <div
      bind:this={listEl}
      id="{uid}-list"
      class="iris-float max-h-64 overflow-x-hidden overflow-y-auto p-1 outline-none"
      role="listbox"
      tabindex="-1"
      aria-label={label}
      aria-activedescendant={options.length > 0
        ? `${uid}-option-${Math.min(activeIndex, options.length - 1)}`
        : undefined}
      data-compare-picker-list
      onkeydown={handleListKeydown}
    >
      {#each options as option, i (option.id)}
        {#if option.group && option.group !== options[i - 1]?.group}
          <div
            class="px-2 pt-1.5 pb-0.5 text-scaled-[10.5px] font-semibold iris-dim"
            role="presentation"
            data-compare-picker-group
          >
            {option.group}
          </div>
        {/if}
        <div
          id="{uid}-option-{i}"
          class="cursor-default truncate rounded px-2 py-1 text-xs {i === activeIndex
            ? 'iris-row-selected iris-ink'
            : 'iris-muted'} {option.id === selectedId ? 'font-semibold' : ''}"
          role="option"
          tabindex="-1"
          aria-selected={option.id === selectedId}
          title={option.title ?? option.label}
          data-compare-picker-option={option.id}
          onpointerenter={() => (activeIndex = i)}
          onclick={() => choose(i)}
          onkeydown={handleListKeydown}
        >
          <ModelLogo model={option.model} provider={option.provider} size={13} ring={false} decorative />
          {#if option.status}
            <SubagentStatusDot tone={option.status.tone} pulsing={option.status.pulsing} class="mx-1" />
          {/if}
          {option.label}
        </div>
      {/each}
    </div>
    </div>
  {/if}
</div>

<style>
  .iris-compare-picker-pop {
    border-radius: var(--g-radius-pane);
    background: var(--glass-option-bg);
  }
</style>
