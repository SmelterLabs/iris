<script lang="ts">
  import { viewport } from '../compactViewport.svelte';
  import type { SlashItem } from '../slashCommands';

  interface Props {
    items: SlashItem[];
    selectedIndex: number;
    loadingSkills: boolean;
    onSelect: (item: SlashItem) => void;
    onHover: (idx: number) => void;
  }

  let { items, selectedIndex, loadingSkills, onSelect, onHover }: Props = $props();
</script>

<div
  class="iris-float absolute bottom-full left-0 right-0 z-30 mb-1.5 in-data-[palette-side=below]:bottom-auto in-data-[palette-side=below]:top-full in-data-[palette-side=below]:mb-0 in-data-[palette-side=below]:mt-1.5 max-h-[min(16rem,var(--iris-palette-max-h,16rem))] overflow-y-auto p-1.5"
  data-slash-palette
>
  <div class="mb-1 flex items-center justify-between px-2 py-0.5 text-scaled-[10px] uppercase tracking-wider iris-dim">
    <span>Commands &amp; Agent Skills</span>
    <span>{loadingSkills ? 'Loading skills…' : `${items.length} shown · ${viewport.compact ? 'Tap' : 'Tab/Enter'} to run or insert`}</span>
  </div>

  {#if items.length === 0}
    <div class="px-2.5 py-3 text-xs iris-dim">No matching commands or skills.</div>
  {:else}
    {#each items as item, idx (item.kind + ':' + item.name)}
      <button
        type="button"
        class="flex w-full items-start justify-between gap-3 px-2.5 py-1.5 text-left {idx === selectedIndex
          ? 'iris-row-selected'
          : 'iris-row'}"
        onmouseenter={() => onHover(idx)}
        onmousedown={(e) => {
          e.preventDefault();
          onSelect(item);
        }}
      >
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-1.5">
            <span class="font-mono text-xs font-medium iris-accent-ink">/{item.name}</span>
            <span
              class="rounded-full px-1.5 py-0.2 text-scaled-[9.5px] uppercase tracking-wide {item.kind === 'command'
                ? 'iris-pill'
                : 'iris-tint-ok'}"
            >
              {item.kind === 'command' ? 'command' : item.category || 'skill'}
            </span>
          </div>
          <p class="mt-0.5 truncate text-scaled-[11px] iris-muted">{item.description}</p>
        </div>
      </button>
    {/each}
  {/if}
</div>
