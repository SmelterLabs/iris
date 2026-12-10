<script lang="ts">
  import { formatBytes } from '../attachments';
  import type { ProjectEntry } from '../attachmentsIpc';
  import SidebarIcon from './SidebarIcon.svelte';

  interface Props {
    items: ProjectEntry[];
    selectedIndex: number;
    loading: boolean;
    /** Why there is nothing to pick from (no project folder, host offline). */
    message: string | null;
    onSelect: (item: ProjectEntry) => void;
    onHover: (index: number) => void;
  }

  let { items, selectedIndex, loading, message, onSelect, onHover }: Props = $props();

  let listEl = $state<HTMLDivElement | null>(null);

  $effect(() => {
    const index = selectedIndex;
    listEl?.querySelector<HTMLElement>(`[data-mention-index="${index}"]`)?.scrollIntoView({ block: 'nearest' });
  });
</script>

<div
  bind:this={listEl}
  class="iris-float absolute bottom-full left-0 right-0 z-30 mb-1.5 max-h-64 overflow-y-auto p-1.5"
  role="listbox"
  aria-label="Project files"
  data-mention-palette
>
  <div class="mb-1 flex items-center justify-between px-2 py-0.5 text-scaled-[10px] uppercase tracking-wider iris-dim">
    <span>Project files</span>
    <span>{loading ? 'Searching…' : items.length > 0 ? 'Tab/Enter to insert · Esc to close' : ''}</span>
  </div>

  {#if message}
    <div class="px-2.5 py-3 text-xs iris-dim">{message}</div>
  {:else if items.length === 0}
    <div class="px-2.5 py-3 text-xs iris-dim">{loading ? 'Searching the project…' : 'No matching files or folders.'}</div>
  {:else}
    {#each items as item, index (item.kind + ':' + item.path)}
      <button
        type="button"
        role="option"
        aria-selected={index === selectedIndex}
        data-mention-index={index}
        class="flex w-full items-center gap-2 px-2.5 py-1 text-left {index === selectedIndex ? 'iris-row-selected' : 'iris-row'}"
        onmouseenter={() => onHover(index)}
        onmousedown={(e) => {
          e.preventDefault();
          onSelect(item);
        }}
      >
        <SidebarIcon name={item.kind === 'folder' ? 'folder' : 'file'} size={13} class="iris-dim" />
        <span class="shrink-0 text-xs font-medium iris-ink">{item.name}</span>
        <span class="min-w-0 flex-1 truncate font-mono text-scaled-[10.5px] iris-dim">{item.path}</span>
        {#if item.kind === 'file' && item.size !== null}
          <span class="shrink-0 text-scaled-[10px] iris-dim">{formatBytes(item.size)}</span>
        {/if}
      </button>
    {/each}
  {/if}
</div>
