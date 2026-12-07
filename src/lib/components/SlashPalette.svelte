<script lang="ts">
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
  class="absolute bottom-full left-0 right-0 z-30 mb-1.5 max-h-64 overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-950/98 p-1.5 shadow-2xl backdrop-blur-sm"
>
  <div class="mb-1 flex items-center justify-between px-2 py-0.5 text-[10px] uppercase tracking-wider text-zinc-500">
    <span>Commands &amp; Agent Skills</span>
    <span>{loadingSkills ? 'Loading skills…' : `${items.length} shown · Tab/Enter to insert`}</span>
  </div>

  {#if items.length === 0}
    <div class="px-2.5 py-3 text-xs text-zinc-500">No matching commands or skills.</div>
  {:else}
    {#each items as item, idx (item.kind + ':' + item.name)}
      <button
        type="button"
        class="flex w-full items-start justify-between gap-3 rounded-lg px-2.5 py-1.5 text-left transition {idx === selectedIndex
          ? 'bg-indigo-600/25 text-zinc-100'
          : 'text-zinc-300 hover:bg-zinc-900'}"
        onmouseenter={() => onHover(idx)}
        onmousedown={(e) => {
          e.preventDefault();
          onSelect(item);
        }}
      >
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-1.5">
            <span class="font-mono text-xs font-medium text-indigo-300">/{item.name}</span>
            <span
              class="rounded px-1.5 py-0.2 text-[9.5px] uppercase tracking-wide {item.kind === 'command'
                ? 'bg-zinc-800 text-zinc-300'
                : 'bg-emerald-500/15 text-emerald-300'}"
            >
              {item.kind === 'command' ? 'command' : item.category || 'skill'}
            </span>
          </div>
          <p class="mt-0.5 truncate text-[11px] text-zinc-400">{item.description}</p>
        </div>
      </button>
    {/each}
  {/if}
</div>
