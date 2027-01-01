<script lang="ts">
  import type { ActiveSessionHint } from '../types';
  import type { RestartResumeNotice } from '../restartResume';

  interface Props {
    notice: RestartResumeNotice | null;
    onDismiss: () => void;
    onOpenSession?: (target: ActiveSessionHint) => void;
  }

  let { notice, onDismiss, onOpenSession }: Props = $props();

  const firstWaiting = $derived(notice?.waitingSessions[0] ?? null);
</script>

{#if notice}
  <div
    role="status"
    aria-live="polite"
    data-testid="restart-resume-toast"
    data-phone-ui
    class="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b px-3 py-1.5 text-xs {notice.tone === 'warn'
      ? 'iris-tint-warn'
      : 'iris-tint-info'}"
  >
    <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
      <span
        class="inline-block h-2 w-2 shrink-0 rounded-full {notice.tone === 'warn'
          ? 'bg-amber-400'
          : 'bg-sky-400'}"
        aria-hidden="true"
      ></span>
      <span class="font-medium tracking-tight">{notice.headline}</span>
      {#if notice.detail}
        <span class="text-scaled-[11px] opacity-85">{notice.detail}</span>
      {/if}
    </div>

    <div class="flex shrink-0 items-center gap-1.5">
      {#if firstWaiting && onOpenSession}
        <button
          type="button"
          class="iris-control px-2 py-0.5 text-scaled-[11px] font-medium"
          onclick={() => onOpenSession(firstWaiting)}
        >
          {notice.waitingSessions.length === 1 ? 'Open waiting chat' : 'Open first waiting chat'}
        </button>
      {/if}
      <button
        type="button"
        class="rounded px-1.5 py-0.5 text-scaled-[11px] opacity-75 transition-opacity hover:opacity-100"
        aria-label="Dismiss restart resume notice"
        title="Dismiss"
        onclick={onDismiss}
      >
        ×
      </button>
    </div>
  </div>
{/if}
