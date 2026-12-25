<script lang="ts">
  import { viewport } from '../compactViewport.svelte';
  import { formatBytes } from '../attachments';
  import type { ProjectEntry } from '../attachmentsIpc';
  import type { ModelMentionCandidate } from '../modelMentions';
  import ModelLabel from './ModelLabel.svelte';
  import SidebarIcon from './SidebarIcon.svelte';

  interface Props {
    models?: ModelMentionCandidate[];
    items: ProjectEntry[];
    selectedIndex: number;
    loading: boolean;
    /** Why there is nothing to pick from (no project folder, host offline). */
    message: string | null;
    onSelectModel?: (model: ModelMentionCandidate) => void;
    onSelect: (item: ProjectEntry) => void;
    onHover: (index: number) => void;
  }

  let {
    models = [],
    items,
    selectedIndex,
    loading,
    message,
    onSelectModel,
    onSelect,
    onHover,
  }: Props = $props();

  let listEl = $state<HTMLDivElement | null>(null);
  const totalCount = $derived(models.length + items.length);

  $effect(() => {
    const index = selectedIndex;
    listEl?.querySelector<HTMLElement>(`[data-mention-index="${index}"]`)?.scrollIntoView({ block: 'nearest' });
  });
</script>

<div
  bind:this={listEl}
  class="iris-float absolute bottom-full left-0 right-0 z-30 mb-1.5 in-data-[palette-side=below]:bottom-auto in-data-[palette-side=below]:top-full in-data-[palette-side=below]:mb-0 in-data-[palette-side=below]:mt-1.5 max-h-[min(18rem,var(--iris-palette-max-h,18rem))] overflow-y-auto p-1.5"
  role="listbox"
  aria-label="Models and project files"
  data-mention-palette
>
  <div class="mb-1 flex items-center justify-between px-2 py-0.5 text-scaled-[10px] uppercase tracking-wider iris-dim">
    <span>{models.length > 0 && items.length === 0 ? 'Sub-agent models' : 'Mentions'}</span>
    <span>{loading ? 'Searching…' : totalCount > 0 ? (viewport.compact ? 'Tap to insert' : 'Tab/Enter to insert · Esc to close') : ''}</span>
  </div>

  {#if models.length > 0}
    <div class="px-2 pb-0.5 pt-1 text-scaled-[9.5px] font-semibold uppercase tracking-wider iris-dim">
      Sub-agent models
    </div>
    {#each models as m, idx (m.id)}
      <button
        type="button"
        role="option"
        aria-selected={idx === selectedIndex}
        data-mention-index={idx}
        data-model-mention={m.token}
        class="flex w-full items-center gap-2 px-2.5 py-1 text-left {idx === selectedIndex ? 'iris-row-selected' : 'iris-row'}"
        onmouseenter={() => onHover(idx)}
        onmousedown={(e) => {
          e.preventDefault();
          onSelectModel?.(m);
        }}
      >
        <span class="min-w-0 flex-1 truncate text-xs">
          <ModelLabel model={m.model} provider={m.provider} size="dense" />
        </span>
        {#if m.routeName}
          <span class="iris-pill shrink-0 px-1.5 py-0.5 font-mono text-scaled-[10px] iris-muted">@{m.routeName}</span>
        {/if}
        <span class="max-w-[140px] shrink-0 truncate text-scaled-[10.5px] iris-dim">{m.detail}</span>
      </button>
    {/each}
  {/if}

  {#if items.length > 0}
    {#if models.length > 0}
      <div class="iris-hairline-t mt-1 px-2 pb-0.5 pt-1.5 text-scaled-[9.5px] font-semibold uppercase tracking-wider iris-dim">
        Project files
      </div>
    {/if}
    {#each items as item, i (item.kind + ':' + item.path)}
      {@const index = models.length + i}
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
  {:else if models.length === 0}
    {#if message}
      <div class="px-2.5 py-3 text-xs iris-dim">{message}</div>
    {:else}
      <div class="px-2.5 py-3 text-xs iris-dim">{loading ? 'Searching…' : 'No matching models or project files.'}</div>
    {/if}
  {/if}
</div>
