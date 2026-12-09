<script lang="ts">
  import type { RunApprovalRequest } from '../types';

  interface Props {
    approval: RunApprovalRequest;
    submitting: boolean;
    onRespond: (choice: string) => Promise<void>;
  }

  let { approval, submitting, onRespond }: Props = $props();

  function labelForChoice(choice: string): string {
    switch (choice) {
      case 'once':
        return 'Approve Once';
      case 'session':
        return 'Allow Session';
      case 'always':
        return 'Always Allow';
      case 'deny':
        return 'Deny';
      default:
        return choice;
    }
  }

  function buttonStyle(choice: string): string {
    if (choice === 'deny') {
      return 'iris-btn-danger';
    }
    if (choice === 'once') {
      return 'iris-btn-warn-solid';
    }
    return 'iris-btn-warn';
  }
</script>

<div class="iris-approval-card mx-4 mb-2 p-3">
  <div class="flex items-start justify-between gap-2">
    <div class="flex items-center gap-2">
      <span class="iris-dot-warn-glow h-2 w-2 rounded-full"></span>
      <span class="text-xs font-semibold" style="color: var(--warn-ink);">
        Approval Required{approval.tool ? ` · ${approval.tool}` : ''}
      </span>
    </div>
    {#if approval.reason}
      <span class="iris-tint-warn rounded-full px-2 py-0.5 text-scaled-[10px]">
        {approval.reason}
      </span>
    {/if}
  </div>

  {#if approval.description}
    <p class="mt-1.5 text-xs leading-relaxed iris-text">
      {approval.description}
    </p>
  {/if}

  {#if approval.command}
    <pre
      class="mt-2 max-h-32 overflow-auto rounded-lg px-3 py-2 font-mono text-scaled-[11px] whitespace-pre-wrap break-all"
      style="background: var(--glass-code-bg); border: 1px solid var(--warn-edge); color: var(--warn-ink);"
    >{approval.command}</pre>
  {/if}

  <div class="mt-2.5 flex flex-wrap items-center gap-1.5">
    {#each approval.choices as choice (choice)}
      <button
        type="button"
        disabled={submitting}
        class="px-3 py-1 text-xs disabled:opacity-50 {buttonStyle(choice)}"
        onclick={() => onRespond(choice)}
      >
        {labelForChoice(choice)}
      </button>
    {/each}
  </div>
</div>
