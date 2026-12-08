<script lang="ts">
  import { onMount } from 'svelte';
  import { accountLabel, hasSwitcherWarnings } from '../accountSwitcher';
  import { accountSwitcher as sw } from '../accountSwitcherStore.svelte';
  import AccountSwitchPanel from './AccountSwitchPanel.svelte';

  /**
   * Header quick switcher. State lives in the shared account-switcher store, which the
   * Accounts settings section also uses, so both always agree.
   */
  interface Props {
    onReconnected: () => Promise<void>;
  }

  let { onReconnected }: Props = $props();

  let open = $state(false);

  const configured = $derived(sw.status?.configured === true);
  const codexLabel = $derived(
    sw.status?.configured ? accountLabel(sw.status.codex.accounts, sw.status.codex.selected) : null,
  );
  const claudeLabel = $derived(
    sw.status?.configured
      ? accountLabel(sw.status.claude.accounts, sw.status.claude.selected)
      : null,
  );
  const hasWarnings = $derived(hasSwitcherWarnings(sw.status));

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
    void sw.refresh();
  }

  onMount(() => {
    void sw.loadStatus();
    return sw.onReconnected(() => onReconnected());
  });
</script>

<button
  type="button"
  class="ml-1 inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] {hasWarnings || sw.busy
    ? 'iris-tint-warn transition hover:opacity-90'
    : configured
      ? 'iris-pill'
      : 'iris-pill iris-dim'}"
  onclick={openDialog}
  title={configured
    ? `Active accounts (${sw.status?.scope ?? ''}) — click to preflight or switch`
    : 'Account switcher is off. Set it up in Settings, under Accounts.'}
>
  {#if sw.busy || sw.status?.inProgress}
    <span class="iris-dot-warn-glow h-1.5 w-1.5 animate-pulse rounded-full"></span>
    <span>Switching…</span>
  {:else if configured}
    <span class="h-1.5 w-1.5 rounded-full {hasWarnings ? 'iris-dot-warn' : 'iris-dot-accent'}"></span>
    <span>
      Claude: <strong class="font-medium iris-ink">{claudeLabel}</strong>
      · Codex: <strong class="font-medium iris-ink">{codexLabel}</strong>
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
    <div class="iris-float w-full max-w-md p-5" onclick={(e) => e.stopPropagation()}>
      <div class="mb-4 flex items-center justify-between">
        <div>
          <h2 class="text-sm font-semibold iris-ink">Account Switcher</h2>
          <p class="text-[11px] iris-dim">
            {sw.status?.scope || 'Local Hermes gateway accounts'}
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

      {#if !configured}
        <div class="iris-card-subtle space-y-2 p-3 text-xs iris-muted">
          <p class="font-medium iris-ink">Account switcher is off</p>
          <p class="leading-relaxed">
            Open <span class="iris-ink">Settings</span> and choose
            <span class="iris-ink">Accounts</span> to point Iris at your account switcher and
            turn it on.
          </p>
          {#if sw.error}
            <p class="iris-tint-err rounded-lg px-3 py-2 text-[11px]" role="alert">{sw.error}</p>
          {/if}
        </div>
      {:else}
        <AccountSwitchPanel idPrefix="pill-switch" />
      {/if}
    </div>
  </div>
{/if}
