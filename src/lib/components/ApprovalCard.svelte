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
      return 'border border-red-500/40 bg-red-950/60 text-red-200 hover:bg-red-900/70';
    }
    if (choice === 'once') {
      return 'bg-amber-500 text-zinc-950 font-semibold hover:bg-amber-400';
    }
    return 'border border-amber-500/40 bg-amber-950/50 text-amber-200 hover:bg-amber-900/60';
  }
</script>

<div class="mx-4 mb-2 rounded-xl border border-amber-500/50 bg-amber-950/35 p-3 shadow-lg">
  <div class="flex items-start justify-between gap-2">
    <div class="flex items-center gap-2">
      <span class="h-2 w-2 rounded-full bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.9)]"></span>
      <span class="text-xs font-semibold text-amber-200">
        Approval Required{approval.tool ? ` · ${approval.tool}` : ''}
      </span>
    </div>
    {#if approval.reason}
      <span class="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] text-amber-300">
        {approval.reason}
      </span>
    {/if}
  </div>

  {#if approval.description}
    <p class="mt-1.5 text-xs leading-relaxed text-amber-100/90">
      {approval.description}
    </p>
  {/if}

  {#if approval.command}
    <pre class="mt-2 max-h-32 overflow-auto rounded-lg border border-amber-500/30 bg-zinc-950/90 px-3 py-2 font-mono text-[11px] text-amber-100 whitespace-pre-wrap break-all">{approval.command}</pre>
  {/if}

  <div class="mt-2.5 flex flex-wrap items-center gap-1.5">
    {#each approval.choices as choice (choice)}
      <button
        type="button"
        disabled={submitting}
        class="rounded-md px-3 py-1 text-xs transition disabled:opacity-50 {buttonStyle(choice)}"
        onclick={() => onRespond(choice)}
      >
        {labelForChoice(choice)}
      </button>
    {/each}
  </div>
</div>
