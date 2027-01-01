<script lang="ts">
  import { HERMES_INSTALL_DOCS_URL, needsReadinessAttention } from '../connectionReadiness';
  import type { ConnectionReadiness } from '../types';
  import SidebarIcon from './SidebarIcon.svelte';

  interface Props {
    readiness: ConnectionReadiness | null;
    checking?: boolean;
    busyAction?: 'start' | 'http' | 'bridge' | null;
    actionError?: string | null;
    dismissed?: boolean;
    onRetry: () => void;
    onStartGateway?: (() => void) | null;
    onSwitchToHttp?: (() => void) | null;
    onOpenGateways: () => void;
    onOpenProviders: (hostId: string | null, agentId: string | null) => void;
    onInstallBridge?: ((hostId: string) => void) | null;
    onOpenHermesDocs?: ((url: string) => void) | null;
    onDismiss: () => void;
  }

  let {
    readiness,
    checking = false,
    busyAction = null,
    actionError = null,
    dismissed = false,
    onRetry,
    onStartGateway = null,
    onSwitchToHttp = null,
    onOpenGateways,
    onOpenProviders,
    onInstallBridge = null,
    onOpenHermesDocs = null,
    onDismiss,
  }: Props = $props();

  let collapsed = $state(false);

  const visible = $derived(!dismissed && needsReadinessAttention(readiness));
  const hermesMissing = $derived(Boolean(readiness?.isLocal && readiness.hermesInstalled === false));
  const hermesRowVisible = $derived(Boolean(readiness?.isLocal && readiness.hermesInstalled !== null));
  const hostLabel = $derived(readiness?.hostName?.trim() || 'your gateway');
  const showOptionalBridge = $derived(
    Boolean(readiness && readiness.connected && readiness.bridgeStatus === 'not_installed'),
  );
  const canInstallLocalBridge = $derived(
    Boolean(
      readiness?.isLocal &&
        readiness.hostId &&
        readiness.bundledBridgeAvailable &&
        onInstallBridge,
    ),
  );

  const gatewayFailureSummary = $derived.by(() => {
    if (!readiness) return '';
    if (!readiness.hostId) {
      return 'No gateway is configured yet — add a local or remote gateway to start chatting.';
    }
    if (readiness.nativeUnsupported) {
      return 'This Hermes installation does not support native gateway connections yet.';
    }
    if (readiness.authFailed) {
      return `${hostLabel} answered, but needs a valid gateway key before Iris can connect.`;
    }
    if (readiness.isLocal) {
      return `Your local Hermes gateway (${hostLabel}) is not running yet.`;
    }
    return `Could not reach ${hostLabel}. Make sure the gateway is running and reachable from here.`;
  });

  function handleOpenDocs() {
    if (onOpenHermesDocs) {
      onOpenHermesDocs(HERMES_INSTALL_DOCS_URL);
    } else if (typeof window !== 'undefined') {
      window.open(HERMES_INSTALL_DOCS_URL, '_blank', 'noopener,noreferrer');
    }
  }
</script>

{#if visible && readiness}
  <section
    class="iris-card mx-auto mb-5 max-w-[560px] text-left"
    aria-label="Connection readiness checklist"
    data-connection-checklist
  >
    <div class="flex items-center justify-between gap-2 px-4 py-3">
      <div class="flex min-w-0 items-center gap-2">
        <span
          class="inline-block h-2 w-2 shrink-0 rounded-full"
          style:background="var(--warn)"
          aria-hidden="true"
        ></span>
        <h2 class="truncate text-scaled-[13px] font-semibold iris-ink">
          Before you chat
        </h2>
        {#if readiness.hostName}
          <span class="iris-pill shrink-0 px-2 py-0.5 text-scaled-[10.5px] iris-muted">
            {readiness.hostName}
          </span>
        {/if}
      </div>

      <div class="flex shrink-0 items-center gap-1">
        <button
          type="button"
          class="iris-control iris-focus-ring px-2 py-1 text-scaled-[11px]"
          disabled={checking || busyAction !== null}
          onclick={onRetry}
          data-checklist-retry
        >
          {checking ? 'Checking…' : 'Re-check'}
        </button>
        <button
          type="button"
          class="iris-control iris-focus-ring px-2 py-1 text-scaled-[11px]"
          aria-expanded={!collapsed}
          onclick={() => (collapsed = !collapsed)}
          data-checklist-collapse
        >
          {collapsed ? 'Show' : 'Hide'}
        </button>
        <button
          type="button"
          class="iris-focus-ring inline-flex h-7 w-7 items-center justify-center rounded-md iris-muted hover:iris-ink"
          aria-label="Dismiss checklist for this session"
          title="Dismiss for this session"
          onclick={onDismiss}
          data-checklist-dismiss
        >
          <SidebarIcon name="close" size={12} />
        </button>
      </div>
    </div>

    {#if !collapsed}
      <div class="iris-hairline-t space-y-2.5 px-4 py-3">
        {#if actionError}
          <div class="iris-tint-err rounded-md px-3 py-2 text-scaled-[11.5px]" role="alert">
            {actionError}
          </div>
        {/if}

        <ul class="space-y-2.5">
          {#if hermesRowVisible}
            <li
              class="flex items-start gap-2.5 rounded-lg px-2.5 py-2 {hermesMissing ? 'iris-card-subtle' : ''}"
              data-checklist-item="hermes"
              data-status={hermesMissing ? 'failed' : 'ok'}
            >
              <span
                class="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-scaled-[10px] font-semibold {hermesMissing
                  ? 'iris-tint-warn'
                  : 'iris-tint-ok'}"
                aria-hidden="true"
              >
                {hermesMissing ? '!' : '✓'}
              </span>
              <div class="min-w-0 flex-1 space-y-2">
                <div>
                  <p class="text-scaled-[12.5px] font-medium iris-ink">
                    {hermesMissing ? 'Hermes is not installed on this computer' : 'Hermes installed'}
                  </p>
                  <p class="text-scaled-[11.5px] iris-muted">
                    {#if hermesMissing}
                      Install Hermes locally to run agents on this computer, or connect to a remote gateway instead.
                    {:else}
                      Local Hermes CLI is available.
                    {/if}
                  </p>
                </div>
                {#if hermesMissing}
                  <div class="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      class="iris-btn-primary iris-focus-ring px-2.5 py-1 text-scaled-[11.5px]"
                      onclick={handleOpenDocs}
                      data-checklist-action="hermes-docs"
                    >
                      Hermes install docs
                    </button>
                    <button
                      type="button"
                      class="iris-control iris-focus-ring px-2.5 py-1 text-scaled-[11.5px]"
                      onclick={onOpenGateways}
                      data-checklist-action="add-remote"
                    >
                      Add a remote gateway instead
                    </button>
                  </div>
                {/if}
              </div>
            </li>
          {/if}

          <li
            class="flex items-start gap-2.5 rounded-lg px-2.5 py-2 {!readiness.connected && !hermesMissing ? 'iris-card-subtle' : ''}"
            data-checklist-item="gateway"
            data-status={readiness.connected ? 'ok' : hermesMissing ? 'pending' : 'failed'}
          >
            <span
              class="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-scaled-[10px] font-semibold {readiness.connected
                ? 'iris-tint-ok'
                : hermesMissing
                  ? 'iris-pill iris-dim'
                  : 'iris-tint-warn'}"
              aria-hidden="true"
            >
              {readiness.connected ? '✓' : hermesMissing ? '·' : '!'}
            </span>
            <div class="min-w-0 flex-1 space-y-2">
              <div>
                <p class="text-scaled-[12.5px] font-medium iris-ink">
                  {#if readiness.connected}
                    Gateway connected
                  {:else if hermesMissing}
                    Start or connect a gateway
                  {:else if readiness.nativeUnsupported}
                    Switch to HTTP API mode
                  {:else if readiness.isLocal}
                    Local gateway is not running
                  {:else}
                    Gateway is unreachable
                  {/if}
                </p>
                <p class="text-scaled-[11.5px] iris-muted">
                  {#if readiness.connected}
                    Connected to {hostLabel} via {readiness.transportMode === 'native' ? 'native gateway' : 'HTTP API'}.
                  {:else if hermesMissing}
                    Available once Hermes is installed locally or a remote gateway is added.
                  {:else}
                    {gatewayFailureSummary}
                  {/if}
                </p>
              </div>

              {#if !readiness.connected && !hermesMissing}
                <div class="flex flex-wrap items-center gap-2">
                  {#if readiness.nativeUnsupported && onSwitchToHttp}
                    <button
                      type="button"
                      class="iris-btn-primary iris-focus-ring px-2.5 py-1 text-scaled-[11.5px]"
                      disabled={busyAction !== null}
                      onclick={onSwitchToHttp}
                      data-checklist-action="switch-http"
                    >
                      {busyAction === 'http'
                        ? 'Switching…'
                        : 'Older Hermes? Switch to HTTP API (:8642)'}
                    </button>
                  {:else if readiness.canStartLocalGateway && onStartGateway}
                    <button
                      type="button"
                      class="iris-btn-primary iris-focus-ring px-2.5 py-1 text-scaled-[11.5px]"
                      disabled={busyAction !== null}
                      onclick={onStartGateway}
                      data-checklist-action="start-gateway"
                    >
                      {busyAction === 'start' ? 'Starting…' : 'Start gateway'}
                    </button>
                  {/if}

                  {#if !readiness.isLocal || readiness.authFailed || !readiness.hostId}
                    <button
                      type="button"
                      class="iris-btn-primary iris-focus-ring px-2.5 py-1 text-scaled-[11.5px]"
                      onclick={onOpenGateways}
                      data-checklist-action="open-gateways"
                    >
                      Open Gateways
                    </button>
                  {/if}

                  <button
                    type="button"
                    class="iris-control iris-focus-ring px-2.5 py-1 text-scaled-[11.5px]"
                    disabled={checking || busyAction !== null}
                    onclick={onRetry}
                    data-checklist-action="retry"
                  >
                    {checking ? 'Checking…' : 'Retry'}
                  </button>

                  {#if !readiness.nativeUnsupported && readiness.canSwitchToHttp && onSwitchToHttp}
                    <button
                      type="button"
                      class="iris-control iris-focus-ring px-2.5 py-1 text-scaled-[11.5px]"
                      disabled={busyAction !== null}
                      onclick={onSwitchToHttp}
                      data-checklist-action="switch-http"
                    >
                      {busyAction === 'http'
                        ? 'Switching…'
                        : 'Older Hermes? Switch to HTTP API (:8642)'}
                    </button>
                  {/if}
                </div>
              {/if}
            </div>
          </li>

          <li
            class="flex items-start gap-2.5 rounded-lg px-2.5 py-2 {readiness.connected && !readiness.modelReady ? 'iris-card-subtle' : ''}"
            data-checklist-item="model"
            data-status={readiness.modelReady ? 'ok' : readiness.connected ? 'failed' : 'pending'}
          >
            <span
              class="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-scaled-[10px] font-semibold {readiness.modelReady
                ? 'iris-tint-ok'
                : readiness.connected
                  ? 'iris-tint-warn'
                  : 'iris-pill iris-dim'}"
              aria-hidden="true"
            >
              {readiness.modelReady ? '✓' : readiness.connected ? '!' : '·'}
            </span>
            <div class="min-w-0 flex-1 space-y-2">
              <div>
                <p class="text-scaled-[12.5px] font-medium iris-ink">
                  {#if readiness.modelReady}
                    Model provider ready
                  {:else if readiness.connected}
                    Set up a model provider
                  {:else}
                    Model provider
                  {/if}
                </p>
                <p class="text-scaled-[11.5px] iris-muted">
                  {#if readiness.modelReady}
                    At least one model is available on this gateway.
                  {:else if readiness.connected}
                    {readiness.modelDetail ?? 'No model provider is signed in on this gateway yet.'}
                  {:else}
                    Checks automatically once your gateway is connected.
                  {/if}
                </p>
              </div>

              {#if readiness.connected && !readiness.modelReady}
                <div class="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    class="iris-btn-primary iris-focus-ring px-2.5 py-1 text-scaled-[11.5px]"
                    onclick={() => onOpenProviders(readiness.hostId, readiness.agentId)}
                    data-checklist-action="open-providers"
                  >
                    Open Providers &amp; accounts
                  </button>
                </div>
              {/if}
            </div>
          </li>

          {#if showOptionalBridge}
            <li
              class="iris-hairline-t flex items-start gap-2.5 pt-2.5 px-2.5"
              data-checklist-item="bridge"
              data-status="optional"
            >
              <span
                class="iris-pill mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-scaled-[10px] iris-dim"
                aria-hidden="true"
              >
                +
              </span>
              <div class="min-w-0 flex-1 space-y-2">
                <div>
                  <p class="text-scaled-[12px] font-medium iris-muted">
                    Bridge plugin <span class="font-normal iris-dim">(optional)</span>
                  </p>
                  <p class="text-scaled-[11.5px] iris-dim">
                    Optional for chat — unlocks folder metadata, account pools, gateway-wide approvals, and sub-agent continuation.
                  </p>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  {#if canInstallLocalBridge && readiness.hostId}
                    <button
                      type="button"
                      class="iris-control iris-focus-ring px-2.5 py-1 text-scaled-[11px]"
                      disabled={busyAction !== null}
                      onclick={() => onInstallBridge?.(readiness.hostId!)}
                      data-checklist-action="install-bridge"
                    >
                      {busyAction === 'bridge' ? 'Installing…' : 'Install bridge'}
                    </button>
                  {:else}
                    <button
                      type="button"
                      class="iris-control iris-focus-ring px-2.5 py-1 text-scaled-[11px]"
                      onclick={onOpenGateways}
                      data-checklist-action="open-gateways-bridge"
                    >
                      Open Gateways
                    </button>
                  {/if}
                </div>
              </div>
            </li>
          {/if}
        </ul>
      </div>
    {/if}
  </section>
{/if}
