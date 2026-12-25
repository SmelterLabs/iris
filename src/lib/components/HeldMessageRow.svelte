<script lang="ts">
  /** The message a chat holds until its agent is done ("Send when done"), above the message box. */
  import type { HeldMessage } from '../heldMessages';

  interface Props {
    held: HeldMessage;
    agentName: string;
    /** A turn is running: the message can wait for it, but not go out now. */
    running: boolean;
    /** Another message is on its way out. */
    busy: boolean;
    /** Send it now, or let it wait for the running turn. */
    onSend: () => void;
    onEdit: () => void;
    onRemove: () => void;
  }

  let { held, agentName, running, busy, onSend, onEdit, onRemove }: Props = $props();

  const names = $derived(held.attachments.map((chip) => chip.name).join(', '));
  const count = $derived(held.attachments.length);
  const ACTION = 'iris-wash-hover iris-focus-ring rounded px-1.5 py-0.5 iris-muted disabled:opacity-40 compact:px-3 compact:py-2';
</script>

<div
  class="{held.state === 'asking' ? 'iris-tint-warn rounded-lg' : 'iris-card-subtle'} mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5 text-scaled-[11.5px] compact:text-scaled-[13px]"
  data-held-message={held.state}
>
  <div class="flex min-w-48 flex-1 compact:min-w-0 compact:basis-48 items-baseline gap-2">
    <span class="shrink-0 font-semibold iris-accent-ink">Next</span>
    <span class="min-w-0 truncate font-medium iris-ink" title={held.text || names} data-held-text>{held.text || names}</span>
    {#if held.text && count > 0}
      <span class="shrink-0 iris-muted" title={names} data-held-attachments>
        + {count} {count === 1 ? 'attachment' : 'attachments'}
      </span>
    {/if}
  </div>
  <div class="ml-auto flex max-w-full flex-wrap items-center justify-end gap-x-1.5 gap-y-1">
    <span class="min-w-0 break-words {held.state === 'asking' ? '' : 'iris-muted'}" role="status" data-held-status>
      {#if held.state === 'asking'}
        {held.reason} Send it anyway?
      {:else if held.state === 'sending'}
        Sending…
      {:else}
        Sends when {agentName} finishes
      {/if}
    </span>
    <span class="flex shrink-0 items-center gap-1.5 compact:shrink compact:flex-wrap compact:justify-end">
    {#if held.state === 'asking'}
      <button type="button" class="iris-btn-warn-solid iris-focus-ring shrink-0 px-2 py-0.5 disabled:opacity-40 compact:px-3 compact:py-2" disabled={busy} onclick={onSend} data-held-send>
        {running ? 'Send when done' : 'Send now'}
      </button>
    {/if}
    <button type="button" class={ACTION} disabled={held.state === 'sending'} title="Put it back in the message box" onclick={onEdit} data-held-edit>Edit</button>
    <button type="button" class={ACTION} disabled={held.state === 'sending'} onclick={onRemove} data-held-remove>Remove</button>
    </span>
  </div>
</div>
