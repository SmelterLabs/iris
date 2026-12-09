<script lang="ts">
  import { fileIcon, formatBytes } from '../attachments';
  import type { ChatAttachment } from '../types';
  import SidebarIcon from './SidebarIcon.svelte';

  interface Props {
    chips: ChatAttachment[];
    onRemove: (chip: ChatAttachment) => void;
    onPreview: (chip: ChatAttachment) => void;
    /** Try a failed upload again. */
    onRetry: (chip: ChatAttachment) => void;
  }

  let { chips, onRemove, onPreview, onRetry }: Props = $props();

  function detail(chip: ChatAttachment): string {
    if (chip.status === 'error') return chip.error ?? 'Could not be attached';
    if (chip.status === 'uploading') {
      return chip.progress === null ? 'Uploading…' : `Uploading ${Math.round(chip.progress * 100)}%`;
    }
    if (chip.kind === 'url') return 'Web page';
    if (chip.kind === 'path') return chip.isDir ? 'Folder' : formatBytes(chip.size) || 'File';
    return formatBytes(chip.size);
  }

  function tooltip(chip: ChatAttachment): string {
    const where = chip.hostPath ?? chip.localPath;
    return [chip.name, where, chip.status === 'error' ? chip.error : null].filter(Boolean).join('\n');
  }
</script>

<ul class="mb-2 flex flex-wrap gap-2" aria-label="Attachments" data-attachment-chips>
  {#each chips as chip (chip.id)}
    <li
      class="iris-pill relative flex max-w-64 items-center gap-1.5 overflow-hidden py-1 pl-1.5 pr-1 text-xs {chip.status ===
      'error'
        ? 'iris-tint-err'
        : ''}"
      data-chip={chip.id}
      data-chip-status={chip.status}
    >
      <button
        type="button"
        class="iris-focus-ring flex min-w-0 items-center gap-1.5 rounded text-left"
        title={tooltip(chip)}
        aria-label="Preview {chip.name}"
        onclick={() => onPreview(chip)}
      >
        {#if chip.thumbnail}
          <img src={chip.thumbnail} alt="" class="size-7 shrink-0 rounded object-cover" />
        {:else}
          <span class="grid size-7 shrink-0 place-items-center rounded iris-dim" style="background: var(--glass-wash-hover);">
            <SidebarIcon name={chip.status === 'error' ? 'warning' : fileIcon(chip)} size={14} />
          </span>
        {/if}
        <span class="min-w-0">
          <span class="block truncate text-scaled-[11px] iris-text">{chip.name}</span>
          <span
            class="block truncate text-scaled-[10px] {chip.status === 'error' ? '' : 'iris-dim'}"
            role={chip.status === 'error' ? 'alert' : undefined}
          >
            {detail(chip)}
          </span>
        </span>
      </button>

      {#if chip.status === 'error' && chip.kind === 'file'}
        <button
          type="button"
          class="iris-wash-hover shrink-0 rounded px-1 text-scaled-[10.5px]"
          onclick={() => onRetry(chip)}
        >
          Retry
        </button>
      {/if}
      <button
        type="button"
        class="iris-wash-hover iris-focus-ring grid size-5 shrink-0 place-items-center rounded iris-dim"
        aria-label="Remove {chip.name}"
        title="Remove"
        onclick={() => onRemove(chip)}
      >
        <SidebarIcon name="close" size={11} />
      </button>

      {#if chip.status === 'uploading'}
        <span
          class="absolute inset-x-0 bottom-0 h-0.5"
          role="progressbar"
          aria-label="Uploading {chip.name}"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={chip.progress === null ? undefined : Math.round(chip.progress * 100)}
        >
          <span
            class="block h-full transition-[width] {chip.progress === null ? 'animate-pulse' : ''}"
            style="width: {chip.progress === null ? 100 : Math.round(chip.progress * 100)}%; background: var(--accent);"
          ></span>
        </span>
      {/if}
    </li>
  {/each}
</ul>
