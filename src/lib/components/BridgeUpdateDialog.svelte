<script lang="ts">
  /**
   * Confirmation dialog for updating one gateway host's `iris-gateway-bridge` plugin.
   *
   * Names the host, the version transition, that its gateway will restart (and roll back
   * automatically if it does not come up healthy), and any running chats or background tasks
   * that an immediate restart would interrupt. Waiting for running work to finish is the
   * default; interrupting work is a separate, explicit opt-in.
   */
  import type { BridgeUpdatePlan } from '../types';
  import { countLabel } from '../settings/workspace';

  interface Props {
    hostName: string;
    plan: BridgeUpdatePlan | null;
    loading: boolean;
    submitting: boolean;
    error: string | null;
    onCancel: () => void;
    onConfirm: (interrupt: boolean) => void;
  }

  let { hostName, plan, loading, submitting, error, onCancel, onConfirm }: Props = $props();

  let dialogEl = $state<HTMLDivElement | null>(null);
  let interruptNow = $state(false);

  function fmtVer(raw: string | null | undefined): string {
    const cleaned = raw?.trim();
    if (!cleaned) return 'older version';
    return cleaned.startsWith('v') || cleaned.startsWith('V') ? cleaned : `v${cleaned}`;
  }

  const fromLabel = $derived(
    plan
      ? plan.fingerprintMismatch && plan.fromVersion
        ? `${fmtVer(plan.fromVersion)} (older build)`
        : fmtVer(plan.fromVersion)
      : '…',
  );
  const channelLabel = $derived(plan?.channel === 'main' ? 'Main' : 'Stable');
  const toLabel = $derived(
    plan?.toVersion ? fmtVer(plan.toVersion) : `latest on ${channelLabel}`,
  );

  const runningChats = $derived(plan?.runningChats ?? []);
  const runningTasks = $derived(plan?.runningTasks ?? []);
  const extraActiveRuns = $derived(
    plan ? Math.max(0, (plan.activeRuns ?? 0) - runningChats.length) : 0,
  );
  const hasRunningWork = $derived(
    runningChats.length > 0 || runningTasks.length > 0 || extraActiveRuns > 0,
  );

  const canConfirm = $derived(
    Boolean(!loading && !submitting && plan && plan.online && plan.selfUpdateSupported),
  );

  function focusInitial() {
    dialogEl?.querySelector<HTMLButtonElement>('[data-bridge-update-cancel]')?.focus();
  }

  function handleKeydown(e: KeyboardEvent) {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      if (!submitting) onCancel();
    }
  }

  $effect(() => {
    if (!dialogEl) return;
    focusInitial();
    window.addEventListener('keydown', handleKeydown, true);
    return () => {
      window.removeEventListener('keydown', handleKeydown, true);
    };
  });
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="iris-modal-backdrop fixed inset-0 z-[65] flex items-center justify-center p-4"
  data-bridge-update-backdrop
  onclick={(e) => {
    if (e.target === e.currentTarget && !submitting) onCancel();
  }}
>
  <div
    bind:this={dialogEl}
    class="iris-float flex max-h-full w-full max-w-md flex-col p-5"
    role="dialog"
    aria-modal="true"
    aria-labelledby="iris-bridge-update-title"
    aria-describedby="iris-bridge-update-body"
    data-bridge-update-dialog
  >
    <div class="flex items-center justify-between gap-2" data-dialog-head>
      <h2 id="iris-bridge-update-title" class="text-sm font-semibold iris-ink">
        Update bridge plugin on {hostName}
      </h2>
      {#if plan}
        <span class="iris-pill px-2 py-0.5 text-scaled-[10.5px] iris-muted">{channelLabel}</span>
      {/if}
    </div>

    <div id="iris-bridge-update-body" class="mt-2.5 min-h-0 space-y-3 overflow-y-auto text-xs leading-relaxed">
      {#if loading}
        <p class="iris-muted">Checking running chats and background tasks on {hostName}…</p>
      {:else if plan}
        <div class="iris-card-subtle rounded-lg px-3 py-2" data-bridge-update-versions>
          <div class="flex flex-wrap items-center gap-1.5 font-mono text-scaled-[11.5px] iris-ink">
            <span>{fromLabel}</span>
            <span class="iris-dim" aria-hidden="true">→</span>
            <span class="font-medium">{toLabel}</span>
          </div>
          {#if plan.behindAgents.length > 0}
            <div class="mt-1 text-scaled-[11px] iris-muted">
              Behind on {plan.behindAgents.join(', ')}.
            </div>
          {/if}
        </div>

        <p class="iris-text">
          The gateway on <span class="font-medium iris-ink">{hostName}</span> will download and
          verify the official update itself, then <strong class="font-medium">restart its gateway</strong>
          to load it. If the gateway does not come back healthy, the previous copy is restored
          automatically.
        </p>

        {#if !plan.online}
          <p class="iris-tint-err rounded-lg px-3 py-2" role="alert">
            {hostName} is offline right now. Reconnect it and try again.
          </p>
        {:else if !plan.selfUpdateSupported}
          <p class="iris-tint-warn rounded-lg px-3 py-2" role="status">
            {plan.selfUpdateReason ||
              "This gateway's bridge plugin cannot update itself yet. Update it once manually on that host first."}
          </p>
        {:else}
          <div class="space-y-1.5" data-bridge-update-work>
            <div class="text-scaled-[11px] font-medium iris-muted">
              Work a restart on {hostName} would interrupt
            </div>
            {#if !hasRunningWork}
              <p class="iris-dim text-scaled-[11.5px]">
                No running chats or background tasks detected on this host.
              </p>
            {:else}
              {#if runningChats.length > 0}
                <ul class="space-y-1" data-bridge-running-chats>
                  {#each runningChats as chat (`${chat.agentId}:${chat.sessionId}`)}
                    <li class="iris-card-subtle rounded-lg px-2.5 py-1.5 text-scaled-[11.5px]">
                      <div class="flex items-baseline justify-between gap-2">
                        <span class="min-w-0 truncate font-medium iris-ink">
                          {chat.title?.trim() || chat.sessionId}
                        </span>
                        <span class="shrink-0 text-scaled-[10.5px] iris-dim">Running chat</span>
                      </div>
                      <div class="truncate text-scaled-[10.5px] iris-muted">{chat.agentName}</div>
                    </li>
                  {/each}
                </ul>
              {/if}
              {#if extraActiveRuns > 0}
                <p class="iris-tint-warn rounded-lg px-2.5 py-1.5 text-scaled-[11px]">
                  {countLabel(extraActiveRuns, 'other active run')} reported by this gateway.
                </p>
              {/if}
              {#if runningTasks.length > 0}
                <ul class="space-y-1" data-bridge-running-tasks>
                  {#each runningTasks as task (`${task.agentId}:${task.taskId}`)}
                    <li class="iris-card-subtle rounded-lg px-2.5 py-1.5 text-scaled-[11.5px]">
                      <div class="flex items-baseline justify-between gap-2">
                        <span class="min-w-0 truncate font-medium iris-ink">{task.label}</span>
                        <span class="shrink-0 text-scaled-[10.5px] iris-dim">
                          Background task · {task.state}
                        </span>
                      </div>
                      <div class="truncate text-scaled-[10.5px] iris-muted">{task.agentName}</div>
                    </li>
                  {/each}
                </ul>
              {/if}
            {/if}
          </div>

          <div class="iris-hairline-t pt-2.5 space-y-2">
            <p class="text-scaled-[11px] iris-muted">
              By default, the restart waits until running chats and background tasks finish. You
              can leave this page or close Iris once it starts.
            </p>
            <label class="flex items-start gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                class="mt-0.5 shrink-0"
                data-bridge-update-interrupt
                disabled={submitting}
                bind:checked={interruptNow}
              />
              <span class="text-scaled-[11.5px] leading-snug iris-text">
                Interrupt running work and restart right away
                <span class="block text-scaled-[10.5px] iris-dim">
                  Stops live chats and background tasks on {hostName} instead of waiting for idle.
                </span>
              </span>
            </label>
          </div>
        {/if}
      {/if}

      {#if error}
        <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert" data-bridge-update-error>
          {error}
        </p>
      {/if}
    </div>

    <div class="mt-5 flex shrink-0 flex-wrap items-center justify-end gap-2" data-dialog-actions>
      <button
        type="button"
        data-bridge-update-cancel
        class="iris-control px-3 py-1.5 text-xs disabled:opacity-50"
        disabled={submitting}
        onclick={onCancel}
      >
        Cancel
      </button>
      <button
        type="button"
        data-bridge-update-confirm
        class="{interruptNow ? 'iris-btn-danger' : 'iris-btn-primary'} px-3.5 py-1.5 text-xs font-medium disabled:opacity-50"
        disabled={!canConfirm}
        onclick={() => onConfirm(interruptNow)}
      >
        {#if submitting}
          Starting update…
        {:else if interruptNow}
          Interrupt &amp; update now
        {:else if hasRunningWork}
          Update when idle
        {:else}
          Update &amp; restart
        {/if}
      </button>
    </div>
  </div>
</div>
