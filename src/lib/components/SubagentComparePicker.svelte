<script lang="ts" module>
  let pickerCount = 0;

  export interface ComparePickerOption {
    id: string;
    /** The short one-line label. */
    label: string;
    /** Longer text for the tooltip, e.g. the whole task. */
    title?: string;
  }
</script>

<script lang="ts">
  /**
   * The worker picker of a compare column: a button that opens a listbox exactly as wide
   * as the button, so the list never leaves its column however long a worker's task is.
   * Arrow keys, Home and End move, Enter or Space chooses, Escape, Tab or a click
   * elsewhere closes.
   */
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
    <span class="min-w-0 flex-1 truncate">{selected?.label ?? 'Select a worker'}</span>
    <span class="shrink-0 iris-dim" aria-hidden="true">▾</span>
  </button>

  {#if open}
    <div
      bind:this={listEl}
      id="{uid}-list"
      class="iris-card absolute inset-x-0 top-full z-20 mt-1 max-h-64 overflow-x-hidden overflow-y-auto rounded-lg p-1 shadow-xl outline-none"
      role="listbox"
      tabindex="-1"
      aria-label={label}
      aria-activedescendant="{uid}-option-{activeIndex}"
      data-compare-picker-list
      onkeydown={handleListKeydown}
    >
      {#each options as option, i (option.id)}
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
          {option.label}
        </div>
      {/each}
    </div>
  {/if}
</div>
