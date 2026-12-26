<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import {
    NEEDS_PAIRING,
    deployDismissKey,
    describeDeployBanner,
    isGatewayRestartInFlight,
    type DeployBannerAction,
  } from '../deploy';
  import {
    dismissDeployError,
    getDeployStatus,
    interruptGatewayRestart,
    reloadOrRestartApp,
    restartLocalGateway,
  } from '../ipc';
  import { confirmGatewayRestart } from '../gatewayRestartGuard.svelte';
  import type { DeployStatus } from '../types';

  interface Props {
    activeRunsCount?: number;
    onGatewayRestarted?: () => Promise<void> | void;
    /** Receives every answer of the update check, so other surfaces reuse it instead of polling. */
    onStatus?: (status: DeployStatus, checkedAtMs: number) => void;
    /** Increase to bring a dismissed banner back and check again at once. */
    revealRequest?: number;
  }

  let { activeRunsCount = 0, onGatewayRestarted, onStatus, revealRequest = 0 }: Props = $props();

  let status = $state<DeployStatus | null>(null);
  let dismissedKey = $state<string | null>(null);
  let pendingAction = $state<DeployBannerAction['kind'] | null>(null);
  let confirmingAction = $state<DeployBannerAction | null>(null);
  let localError = $state<string | null>(null);

  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let pollInFlight = false;
  let repollRequested = false;
  let destroyed = false;
  let wasRestartingGateway = false;

  const effectiveStatus = $derived.by(() => {
    if (!status) return null;
    if (localError && !status.lastError) {
      return { ...status, lastError: localError };
    }
    return status;
  });

  const model = $derived(describeDeployBanner(effectiveStatus, activeRunsCount, dismissedKey));
  const totalActiveRuns = $derived(
    Math.max(effectiveStatus?.activeRuns ?? 0, activeRunsCount),
  );

  function clearPoll() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function scheduleNextPoll() {
    clearPoll();
    if (destroyed) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const busy = Boolean(status?.buildingApp || status?.restartingGateway || pendingAction);
    // After its time budget a restart is only watched at a relaxed pace until /health recovers.
    const awaitingGateway = status?.gatewayRestartStage === 'still_starting';
    pollTimer = setTimeout(() => {
      void pollStatus();
    }, busy ? 2000 : awaitingGateway ? 5000 : 15000);
  }

  async function pollStatus() {
    if (destroyed) return;
    if (pollInFlight) {
      repollRequested = true;
      return;
    }
    clearPoll();
    pollInFlight = true;
    try {
      const next = await getDeployStatus();
      // A restart ends when the gateway is healthy again, which may be after the busy phase.
      const restartInFlight = isGatewayRestartInFlight(next);
      const finishedGatewayRestart = wasRestartingGateway && !restartInFlight && !next.lastError;
      wasRestartingGateway = restartInFlight;
      status = next;
      onStatus?.(next, Date.now());
      if (finishedGatewayRestart) {
        void onGatewayRestarted?.();
      }
    } catch {
      // Non-fatal: deploy status degrades silently if unavailable
    } finally {
      pollInFlight = false;
      if (repollRequested && !destroyed && (typeof document === 'undefined' || !document.hidden)) {
        repollRequested = false;
        void pollStatus();
      } else {
        repollRequested = false;
        scheduleNextPoll();
      }
    }
  }

  function handleVisibilityOrFocus() {
    if (typeof document !== 'undefined' && !document.hidden) {
      if (!pollInFlight) {
        void pollStatus();
      }
    } else {
      clearPoll();
    }
  }

  // A request from elsewhere (the status bar's update marker) undoes a dismissal.
  let seenRevealRequest = 0;
  $effect(() => {
    if (revealRequest === seenRevealRequest) return;
    seenRevealRequest = revealRequest;
    dismissedKey = null;
    void pollStatus();
  });

  onMount(() => {
    void pollStatus();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleVisibilityOrFocus);
    }
  });

  onDestroy(() => {
    destroyed = true;
    clearPoll();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', handleVisibilityOrFocus);
    }
  });

  function needsRunConfirmation(action: DeployBannerAction): boolean {
    if (action.kind === 'interrupt_gateway_restart') {
      // It cuts off replies in progress by design, so it is always confirmed.
      return true;
    }
    if (action.kind === 'restart_gateway') {
      return totalActiveRuns > 0;
    }
    if (action.kind === 'reload_app') {
      // Rebuilding or reloading Iris does not stop the local Hermes gateway, so only warn
      // when this Iris window itself has an active streaming run.
      return activeRunsCount > 0;
    }
    return false;
  }

  async function executeAction(action: DeployBannerAction) {
    confirmingAction = null;
    localError = null;
    pendingAction = action.kind;
    try {
      // Refused before anything is prepared: no background task is stopped for it.
      if (status?.needsPairing && action.kind !== 'reload_app') throw NEEDS_PAIRING;
      if (action.kind === 'reload_app') {
        const res = await reloadOrRestartApp();
        if (res.action === 'reload_webview') {
          window.location.reload();
          return;
        }
      } else if (action.kind === 'interrupt_gateway_restart') {
        await interruptGatewayRestart();
      } else {
        // Background tasks the gateway still runs are listed first; the user may cancel.
        const proceed = await confirmGatewayRestart({
          hostId: status?.localGatewayHostId ?? null,
          hostName: status?.localGatewayHostName ?? null,
          actionLabel: action.label,
        });
        if (!proceed) return;
        await restartLocalGateway();
        wasRestartingGateway = true;
      }
      await pollStatus();
    } catch (err) {
      localError = err instanceof Error ? err.message : String(err);
    } finally {
      pendingAction = null;
      scheduleNextPoll();
    }
  }

  function handleActionClick(action: DeployBannerAction) {
    // A busy banner offers an action only while a restart waits for live chats.
    if (pendingAction || (model.busy && action.kind !== 'interrupt_gateway_restart')) return;
    if (needsRunConfirmation(action)) {
      confirmingAction = action;
      return;
    }
    void executeAction(action);
  }

  async function handleDismiss() {
    confirmingAction = null;
    localError = null;
    if (status?.lastError || status?.gatewayRestartStage === 'still_starting') {
      try {
        await dismissDeployError();
      } catch {
        // Ignore
      }
      await pollStatus();
      return;
    }
    if (status) {
      dismissedKey = deployDismissKey(status);
    }
  }

  const containerClass = $derived(
    model.tone === 'indigo'
      ? 'border-indigo-500/40 bg-indigo-950/60 text-indigo-100'
      : model.tone === 'red'
        ? 'border-red-500/45 bg-red-950/65 text-red-100'
        : 'border-amber-500/40 bg-amber-950/60 text-amber-100',
  );

  const primaryBtnClass = $derived(
    model.tone === 'red'
      ? 'bg-red-500/90 text-zinc-950 hover:bg-red-400'
      : 'bg-amber-400 text-zinc-950 hover:bg-amber-300',
  );
</script>

{#if model.visible}
  <div
    role="status"
    aria-live="polite"
    data-phone-ui
    class="flex min-h-9 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b px-3 py-1.5 text-xs {containerClass}"
  >
    <div class="flex min-w-0 flex-wrap items-center gap-2">
      {#if model.busy || pendingAction}
        <span
          class="inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent opacity-90"
          aria-hidden="true"
        ></span>
      {:else}
        <span
          class="inline-block h-2 w-2 shrink-0 animate-pulse rounded-full {model.tone === 'red'
            ? 'bg-red-400'
            : 'bg-amber-400'}"
          aria-hidden="true"
        ></span>
      {/if}

      <span class="font-semibold tracking-tight">{model.headline}</span>

      {#if model.shaBadge}
        <span class="rounded border border-white/15 bg-black/25 px-1.5 py-0.5 font-mono text-[10.5px] opacity-90">
          {model.shaBadge}
        </span>
      {/if}

      {#if model.detail}
        <span class="truncate text-[11px] opacity-80 compact:whitespace-normal compact:text-xs" title={model.detail}>
          {model.detail}
        </span>
      {/if}

      {#if model.activeRunsWarning}
        <span class="inline-flex items-center gap-1 rounded-full border border-amber-400/50 bg-amber-900/60 px-2 py-0.5 text-[10.5px] font-medium text-amber-200">
          <span aria-hidden="true">⚠</span>
          {model.activeRunsWarning}
        </span>
      {/if}
    </div>

    <div class="flex shrink-0 items-center gap-1.5 compact:min-w-0 compact:shrink compact:flex-wrap">
      {#if confirmingAction}
        <span class="text-[11px] text-amber-200">
          {model.activeRunsWarning} — proceed?
        </span>
        <button
          type="button"
          class="rounded px-2.5 py-1 text-[11px] font-semibold transition {primaryBtnClass}"
          onclick={() => confirmingAction && executeAction(confirmingAction)}
        >
          Confirm {confirmingAction.label}
        </button>
        <button
          type="button"
          class="rounded border border-white/20 bg-black/25 px-2 py-1 text-[11px] text-zinc-200 hover:bg-black/40"
          onclick={() => (confirmingAction = null)}
        >
          Cancel
        </button>
      {:else}
        {#if model.secondaryAction}
          <button
            type="button"
            disabled={model.secondaryAction.disabled || Boolean(pendingAction)}
            class="rounded border border-white/20 bg-black/25 px-2.5 py-1 text-[11px] font-medium text-zinc-100 transition hover:bg-black/40 disabled:opacity-50"
            onclick={() => model.secondaryAction && handleActionClick(model.secondaryAction)}
          >
            {model.secondaryAction.label}
          </button>
        {/if}

        {#if model.primaryAction}
          <button
            type="button"
            disabled={model.primaryAction.disabled || Boolean(pendingAction)}
            class="rounded px-2.5 py-1 text-[11px] font-semibold transition disabled:opacity-50 {primaryBtnClass}"
            onclick={() => model.primaryAction && handleActionClick(model.primaryAction)}
          >
            {model.primaryAction.label}
          </button>
        {/if}
      {/if}

      {#if model.dismissible}
        <button
          type="button"
          aria-label="Dismiss reload banner"
          class="ml-0.5 rounded px-1.5 py-0.5 text-sm leading-none opacity-70 transition hover:bg-black/25 hover:opacity-100"
          onclick={handleDismiss}
        >
          ×
        </button>
      {/if}
    </div>
  </div>
{/if}
