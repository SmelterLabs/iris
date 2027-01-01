<script lang="ts">
  import { NEEDS_PAIRING } from '../deploy';
  import { confirmGatewayRestart } from '../gatewayRestartGuard.svelte';
  import { applyAppUpdate, openExternalUrl } from '../ipc';
  import { portal } from '../menuKeys';
  import { behindBridgeHosts } from '../statusBar';
  import { isWebBackendRuntime } from '../transport';
  import type { DeployStatus, HostHealthStatus, UpdateChannel, UpdateCheckResult } from '../types';
  import {
    channelLabel,
    classifyOtherGatewaysForUpdate,
    describeUpdatePlan,
    type UpdateNoticeTone,
  } from '../updater';

  interface Props {
    open: boolean;
    channel: UpdateChannel;
    check: UpdateCheckResult | null;
    checking: boolean;
    checkError: string | null;
    deployStatus: DeployStatus | null;
    hermesVersion: string | null;
    hermesHostName: string | null;
    activeRuns: number;
    /** Of `activeRuns`, the runs waiting on an approval or an answer. */
    waitingRuns?: number;
    /** `ui.autoResumeAfterRestart`. */
    autoResumeAfterRestart?: boolean;
    /** Served by `iris-web`; detected when not given. */
    web?: boolean;
    /** Live host health snapshots used to offer companion updates for other gateways. */
    hostStates?: readonly HostHealthStatus[];
    onClose: () => void;
    onRecheck: () => void | Promise<void>;
    onUpdateStarted: () => void;
    onBatchStarted?: (() => void) | null;
    onOpenSettingsAbout: () => void;
    onOpenSettingsChat?: (() => void) | null;
    onOpenSettingsHosts?: (() => void) | null;
  }

  let {
    open,
    channel,
    check,
    checking,
    checkError,
    deployStatus,
    hermesVersion,
    hermesHostName,
    activeRuns,
    waitingRuns = 0,
    autoResumeAfterRestart = true,
    web,
    hostStates = [],
    onClose,
    onRecheck,
    onUpdateStarted,
    onBatchStarted = null,
    onOpenSettingsAbout,
    onOpenSettingsChat = null,
    onOpenSettingsHosts = null,
  }: Props = $props();

  let applying = $state(false);
  let applyError = $state<string | null>(null);
  let applyNotice = $state<string | null>(null);
  /** Host IDs the user explicitly opted into updating; every remote gateway starts unticked. */
  let tickedHostIds = $state<string[]>([]);

  const plan = $derived(
    describeUpdatePlan(check, deployStatus, {
      activeRuns,
      waitingRuns,
      autoResume: autoResumeAfterRestart,
      web: web ?? isWebBackendRuntime(),
    }),
  );

  const otherGateways = $derived(
    classifyOtherGatewaysForUpdate(hostStates, deployStatus?.localGatewayHostId ?? null, check),
  );

  /** Behind gateways this update does not already list, named so the dialog accounts for each. */
  const otherBehind = $derived.by(() => {
    const listed = new Set([...otherGateways.updatable, ...otherGateways.manualOnly].map((gw) => gw.hostId));
    return behindBridgeHosts(hostStates).filter((host) => !listed.has(host.hostId));
  });

  const selectedGatewayIds = $derived(
    otherGateways.updatable
      .filter((gw) => tickedHostIds.includes(gw.hostId))
      .map((gw) => gw.hostId),
  );
  const allOtherGatewaysSelected = $derived(
    otherGateways.updatable.length > 0 &&
      selectedGatewayIds.length === otherGateways.updatable.length,
  );

  function fmtVer(raw: string | null | undefined): string | null {
    const trimmed = raw?.trim();
    if (!trimmed) return null;
    return trimmed.startsWith('v') || trimmed.startsWith('V') ? trimmed : `v${trimmed}`;
  }

  function toggleGateway(hostId: string, checked: boolean) {
    if (checked) {
      if (!tickedHostIds.includes(hostId)) tickedHostIds = [...tickedHostIds, hostId];
    } else {
      tickedHostIds = tickedHostIds.filter((id) => id !== hostId);
    }
  }

  function toggleAllGateways(selectAll: boolean) {
    tickedHostIds = selectAll ? otherGateways.updatable.map((gw) => gw.hostId) : [];
  }

  function openSettingsHosts() {
    onClose();
    if (onOpenSettingsHosts) onOpenSettingsHosts();
    else onOpenSettingsAbout();
  }

  const NOTICE_CLASS: Record<UpdateNoticeTone, string> = {
    neutral: 'iris-card-subtle iris-text',
    info: 'iris-tint-info',
    warn: 'iris-tint-warn',
  };

  function openSettingsAbout() {
    onClose();
    onOpenSettingsAbout();
  }

  function openSettingsChat() {
    onClose();
    if (onOpenSettingsChat) onOpenSettingsChat();
    else onOpenSettingsAbout();
  }

  $effect(() => {
    if (open) {
      applyError = null;
      applyNotice = null;
      tickedHostIds = [];
    }
  });

  function handleKeydown(event: KeyboardEvent) {
    if (!open) return;
    if (event.key === 'Escape' && !applying) {
      event.preventDefault();
      onClose();
    }
  }

  async function handleApply() {
    if (applying || !plan.canUpdate) return;
    applying = true;
    applyError = null;
    applyNotice = null;
    try {
      if (deployStatus?.needsPairing) {
        if (check?.mode === 'git_rebuild' || !check?.releaseUrl) throw NEEDS_PAIRING;
        await openExternalUrl(check.releaseUrl);
        return;
      }
      // An update that restarts the local gateway interrupts its background tasks, which
      // auto-resume does not bring back.
      if (plan.restartsGateway) {
        const proceed = await confirmGatewayRestart({
          hostId: deployStatus?.localGatewayHostId ?? null,
          hostName: deployStatus?.localGatewayHostName ?? null,
          actionLabel: plan.primaryLabel,
        });
        if (!proceed) return;
      }
      const picked = selectedGatewayIds;
      const result =
        picked.length > 0 ? await applyAppUpdate(channel, picked) : await applyAppUpdate(channel);
      if (picked.length > 0) {
        onBatchStarted?.();
      }
      if (result.action === 'open_url' && result.url) {
        await openExternalUrl(result.url);
        applyNotice = result.message;
        return;
      }
      if (result.action === 'up_to_date') {
        applyNotice = result.message;
        return;
      }
      onUpdateStarted();
      onClose();
    } catch (err) {
      applyError = err instanceof Error ? err.message : String(err);
    } finally {
      applying = false;
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open}
  <div
    use:portal
    class="iris-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4"
    role="presentation"
    onclick={(e) => {
      if (e.target === e.currentTarget && !applying) onClose();
    }}
  >
    <div
      class="iris-float flex max-h-full w-full max-w-md flex-col rounded-xl p-5"
      role="dialog"
      aria-modal="true"
      aria-labelledby="iris-update-dialog-title"
    >
      <div class="flex shrink-0 items-start justify-between gap-3" data-dialog-head>
        <div>
          <h2 id="iris-update-dialog-title" class="text-scaled-[15px] font-semibold iris-ink">
            {plan.headline}
          </h2>
          <p class="mt-0.5 font-mono text-xs iris-muted">{plan.versionLine}</p>
        </div>
        <span class="iris-badge text-scaled-[11px]">
          {channelLabel(channel)}
        </span>
      </div>

      <div class="mt-4 min-h-0 flex-1 space-y-2.5 overflow-y-auto text-xs">
        <div class="iris-card-subtle rounded-lg px-3 py-2.5">
          <div class="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1">
            <span class="iris-muted">Iris app</span>
            <span class="font-mono iris-text">
              v{check?.currentVersion ?? '0.1.0'}
              {#if check?.updateAvailable && check.latestVersion}
                <span class="iris-muted"> → </span>{check.latestVersion}
              {/if}
            </span>
            <span class="iris-muted">Hermes gateway</span>
            <span class="font-mono iris-text">
              {#if hermesVersion}
                {hermesVersion.startsWith('v') || hermesVersion.startsWith('V')
                  ? hermesVersion
                  : `v${hermesVersion}`}
                {#if hermesHostName}
                  <span class="font-sans iris-muted"> ({hermesHostName})</span>
                {/if}
              {:else}
                <span class="font-sans iris-muted">Not reported</span>
              {/if}
            </span>
          </div>
        </div>

        {#if checking}
          <p class="iris-muted">Checking for updates…</p>
        {:else if checkError}
          <p class="iris-tint-err rounded-lg px-3 py-2" role="alert">{checkError}</p>
        {:else}
          <div class="space-y-1.5">
            <div class="text-scaled-[11px] font-medium uppercase tracking-wide iris-muted">
              What happens next
            </div>
            <ul class="list-disc space-y-1 pl-4 iris-text">
              {#each plan.steps as step}
                <li>{step}</li>
              {/each}
            </ul>
          </div>
        {/if}

        {#if !checking && !checkError && (otherGateways.updatable.length > 0 || otherGateways.manualOnly.length > 0)}
          <div class="iris-card-subtle space-y-2 rounded-lg px-3 py-2.5" data-update-other-gateways>
            <div class="flex items-center justify-between gap-2">
              <div class="text-scaled-[11px] font-medium uppercase tracking-wide iris-muted">
                Other gateways
              </div>
              {#if otherGateways.updatable.length > 0}
                <button
                  type="button"
                  class="text-scaled-[11px] font-medium underline underline-offset-2 iris-text disabled:opacity-50"
                  disabled={applying}
                  data-update-select-all
                  onclick={() => toggleAllGateways(!allOtherGatewaysSelected)}
                >
                  {allOtherGatewaysSelected ? 'Clear all' : 'Select all'}
                </button>
              {/if}
            </div>
            {#if otherGateways.updatable.length > 0}
              <div class="space-y-1.5">
                {#each otherGateways.updatable as gw (gw.hostId)}
                  {@const checked = tickedHostIds.includes(gw.hostId)}
                  {@const fromV = fmtVer(gw.fromVersion)}
                  {@const toV = fmtVer(gw.toVersion)}
                  <label
                    class="flex cursor-pointer items-start gap-2.5 rounded-md py-0.5 select-none"
                    data-update-gateway-option={gw.hostId}
                  >
                    <input
                      type="checkbox"
                      class="mt-0.5 shrink-0"
                      disabled={applying}
                      {checked}
                      onchange={(e) => toggleGateway(gw.hostId, e.currentTarget.checked)}
                    />
                    <span class="min-w-0 flex-1 leading-snug">
                      <span class="font-medium iris-ink">Also update {gw.hostName}</span>
                      <span class="block text-scaled-[11px] iris-muted">
                        {#if fromV && toV && fromV !== toV}
                          {fromV} → {toV} · waits until idle
                        {:else if gw.uncertainTarget}
                          Checks {channelLabel(channel)} · waits until idle
                        {:else if fromV}
                          {fromV} · {channelLabel(channel)} · waits until idle
                        {:else}
                          Waits until idle
                        {/if}
                      </span>
                    </span>
                  </label>
                {/each}
              </div>
              <p class="text-scaled-[11px] leading-relaxed iris-dim">
                Optional: remote gateways are only updated if you tick them. Each ticked gateway
                waits until none of its agents is working before updating itself.
              </p>
            {/if}
            {#if otherGateways.manualOnly.length > 0}
              <div class="space-y-1 {otherGateways.updatable.length > 0 ? 'iris-hairline-t pt-2' : ''}">
                {#each otherGateways.manualOnly as gw (gw.hostId)}
                  {@const fromV = fmtVer(gw.fromVersion)}
                  <p class="text-scaled-[11px] leading-relaxed iris-muted" data-update-manual-gateway={gw.hostId}>
                    <span class="font-medium iris-text">{gw.hostName}</span>
                    {fromV ? ` (${fromV})` : ''} is too old to update itself.
                    <button
                      type="button"
                      class="ml-1 font-medium underline underline-offset-2 iris-text disabled:opacity-50"
                      disabled={applying}
                      onclick={openSettingsHosts}
                    >
                      Manual steps
                    </button>
                  </p>
                {/each}
              </div>
            {/if}
          </div>
        {/if}

        {#if !checking && otherBehind.length > 0}
          <div class="iris-card-subtle rounded-lg px-3 py-2.5 leading-relaxed iris-text" data-update-behind-gateways>
            Gateway plugin behind on {otherBehind.map((host) => host.name).join(', ')}.
            <button
              type="button"
              class="ml-1 font-medium underline underline-offset-2 disabled:opacity-50"
              disabled={applying}
              onclick={openSettingsHosts}
            >
              Open Gateways
            </button>
          </div>
        {/if}

        {#each plan.notices as notice}
          <div
            class="{NOTICE_CLASS[notice.tone]} rounded-lg px-3 py-2 text-xs"
            data-update-notice={notice.tone}
          >
            {notice.text}
            {#if notice.linksResumeSetting}
              <button
                type="button"
                class="ml-1 font-medium underline underline-offset-2 disabled:opacity-50"
                disabled={applying}
                onclick={openSettingsChat}
              >
                Open Settings
              </button>
            {/if}
          </div>
        {/each}

        {#if applyNotice}
          <p class="iris-card-subtle rounded-lg px-3 py-2 text-xs iris-text">{applyNotice}</p>
        {/if}

        {#if applyError}
          <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{applyError}</p>
        {/if}
      </div>

      <!-- On a phone the way to Settings has a line of its own, under the main buttons. -->
      <div
        class="mt-5 flex items-center justify-between gap-2 compact:flex-col-reverse compact:items-stretch compact:gap-1"
        data-dialog-actions
      >
        <button
          type="button"
          class="text-xs iris-muted underline-offset-2 hover:underline"
          disabled={applying}
          onclick={openSettingsAbout}
        >
          Change channel in Settings
        </button>

        <div class="flex items-center gap-2 compact:justify-end">
          <button
            type="button"
            class="iris-control px-3 py-1.5 text-xs disabled:opacity-50"
            disabled={applying || checking}
            onclick={onRecheck}
          >
            Check
          </button>
          <button
            type="button"
            class="iris-control px-3 py-1.5 text-xs disabled:opacity-50"
            disabled={applying}
            onclick={onClose}
          >
            Close
          </button>
          {#if plan.canUpdate}
            <button
              type="button"
              class="iris-btn-primary px-3.5 py-1.5 text-xs font-medium disabled:opacity-50"
              disabled={applying || checking}
              onclick={handleApply}
            >
              {applying ? 'Updating…' : plan.primaryLabel}
            </button>
          {/if}
        </div>
      </div>
    </div>
  </div>
{/if}
