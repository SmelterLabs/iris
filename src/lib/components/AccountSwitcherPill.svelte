<script lang="ts">
  import { onMount } from 'svelte';
  import { accountLabel, hasSwitcherWarnings } from '../accountSwitcher';
  import { accountSwitcher as sw } from '../accountSwitcherStore.svelte';
  import { hasPoolWarnings, poolPillSummary } from '../credentialPool';
  import { credentialPool as pool } from '../credentialPoolStore.svelte';
  import type { AgentConfig } from '../types';
  import AccountSwitchPanel from './AccountSwitchPanel.svelte';
  import CredentialPoolPanel from './CredentialPoolPanel.svelte';

  /**
   * Header quick switcher. Supports Hermes's native multi-login credential pools (live switch,
   * no gateway restart, any host/profile via `iris-gateway-bridge`) alongside the optional
   * legacy local account-switcher plugin.
   */
  interface Props {
    onReconnected: () => Promise<void>;
    agents?: AgentConfig[];
    activeAgentId?: string | null;
  }

  let { onReconnected, agents = [], activeAgentId = null }: Props = $props();

  let open = $state(false);
  let chosenAgentId = $state<string | null>(null);

  const effectiveAgentId = $derived(chosenAgentId ?? activeAgentId ?? agents[0]?.id ?? null);
  const configured = $derived(sw.status?.configured === true);
  const codexLabel = $derived(
    sw.status?.configured ? accountLabel(sw.status.codex.accounts, sw.status.codex.selected) : null,
  );
  const claudeLabel = $derived(
    sw.status?.configured
      ? accountLabel(sw.status.claude.accounts, sw.status.claude.selected)
      : null,
  );
  const nativeSummary = $derived(poolPillSummary(pool.snapshot));
  const hasWarnings = $derived(hasSwitcherWarnings(sw.status) || hasPoolWarnings(pool.snapshot));

  /**
   * Move the dialog to the document body. The header it is declared in has a backdrop filter,
   * which would otherwise confine a fixed-position dialog to the header's own layer and let
   * the workspace paint over it.
   */
  function portal(node: HTMLElement) {
    document.body.appendChild(node);
    return {
      destroy() {
        node.remove();
      },
    };
  }

  function openDialog() {
    open = true;
    if (effectiveAgentId) {
      void pool.load(effectiveAgentId);
    }
    void sw.refresh();
  }

  onMount(() => {
    void sw.loadStatus();
    if (effectiveAgentId) {
      void pool.load(effectiveAgentId);
    }
    return sw.onReconnected(() => onReconnected());
  });
</script>

<button
  type="button"
  class="ml-1 inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] {hasWarnings ||
  sw.busy ||
  pool.busyKey !== null
    ? 'iris-tint-warn transition hover:opacity-90'
    : configured || nativeSummary.length > 0
      ? 'iris-pill'
      : 'iris-pill iris-dim'}"
  onclick={openDialog}
  title={nativeSummary.length > 0
    ? 'Active accounts — click to switch native Hermes credential pools live'
    : configured
      ? `Active accounts (${sw.status?.scope ?? ''}) — click to preflight or switch`
      : 'Accounts & Hermes credential pools — click to inspect or switch'}
>
  {#if sw.busy || sw.status?.inProgress || pool.busyKey !== null}
    <span class="iris-dot-warn-glow h-1.5 w-1.5 animate-pulse rounded-full"></span>
    <span>Switching…</span>
  {:else if configured}
    <span class="h-1.5 w-1.5 rounded-full {hasWarnings ? 'iris-dot-warn' : 'iris-dot-accent'}"></span>
    <span>
      Claude: <strong class="font-medium iris-ink">{claudeLabel}</strong>
      · Codex: <strong class="font-medium iris-ink">{codexLabel}</strong>
    </span>
  {:else if nativeSummary.length > 0}
    <span class="h-1.5 w-1.5 rounded-full {hasWarnings ? 'iris-dot-warn' : 'iris-dot-accent'}"></span>
    <span>
      {#each nativeSummary as item, i}
        {#if i > 0} · {/if}{item.provider}: <strong class="font-medium iris-ink">{item.label}</strong>
      {/each}
    </span>
  {:else}
    <span>Accounts</span>
  {/if}
</button>

{#if open}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    use:portal
    class="iris-modal-backdrop fixed inset-0 z-50 flex items-start justify-center pt-16"
    onclick={() => (open = false)}
  >
    <div class="iris-float w-full max-w-md space-y-4 p-5" onclick={(e) => e.stopPropagation()}>
      <div class="flex items-center justify-between">
        <div>
          <h2 class="text-sm font-semibold iris-ink">Accounts & Credential Pools</h2>
          <p class="text-[11px] iris-dim">
            Native Hermes multi-login pools switch live with no gateway restart
          </p>
        </div>
        <button
          type="button"
          class="iris-wash-hover rounded px-1.5 py-0.5 text-sm iris-dim"
          aria-label="Close"
          onclick={() => (open = false)}
        >
          ×
        </button>
      </div>

      <CredentialPoolPanel
        {agents}
        selectedAgentId={effectiveAgentId}
        onSelectAgent={(id) => (chosenAgentId = id)}
        compact={true}
      />

      {#if configured}
        <div class="border-t pt-3.5" style="border-color: var(--line);">
          <div class="mb-2.5 flex items-center justify-between">
            <h3 class="text-[11px] font-semibold uppercase tracking-wide iris-dim">
              Legacy Local Switcher
            </h3>
            <span class="text-[10px] iris-dim">{sw.status?.scope || 'Local host'}</span>
          </div>
          <AccountSwitchPanel idPrefix="pill-switch" />
        </div>
      {/if}
    </div>
  </div>
{/if}
