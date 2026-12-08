<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import {
    getAccountSwitcherStatus,
    getHostsHealth,
    runAccountSwitcherPreflight,
    startAccountSwitch,
  } from '../ipc';
  import type { SwitcherPreflight, SwitcherStatus } from '../types';

  interface Props {
    onReconnected: () => Promise<void>;
  }

  let { onReconnected }: Props = $props();

  let status = $state<SwitcherStatus | null>(null);
  let preflight = $state<SwitcherPreflight | null>(null);
  let open = $state(false);
  let loadingPreflight = $state(false);
  let switching = $state(false);
  let waitingReconnect = $state(false);
  let error = $state<string | null>(null);
  let notice = $state<string | null>(null);

  let selectedCodex = $state('');
  let selectedClaude = $state('');

  let pollTimer: ReturnType<typeof setInterval> | null = null;

  function labelFor(
    accounts: SwitcherStatus['codex']['accounts'],
    key: string | null | undefined,
  ): string {
    if (!key) return '—';
    return accounts.find((a) => a.key === key)?.label ?? key;
  }

  const codexLabel = $derived(
    status?.configured ? labelFor(status.codex.accounts, status.codex.selected) : null,
  );
  const claudeLabel = $derived(
    status?.configured ? labelFor(status.claude.accounts, status.claude.selected) : null,
  );
  const hasWarnings = $derived(
    Boolean(
      status &&
        (status.inProgress ||
          status.codex.warnings.length > 0 ||
          status.claude.warnings.length > 0),
    ),
  );

  const hasChanges = $derived(
    Boolean(
      status &&
        ((selectedCodex && selectedCodex !== (status.codex.selected ?? '')) ||
          (selectedClaude && selectedClaude !== (status.claude.selected ?? ''))),
    ),
  );

  async function loadStatus() {
    try {
      const s = await getAccountSwitcherStatus();
      status = s;
      if (!open) {
        selectedCodex = s.codex.selected ?? '';
        selectedClaude = s.claude.selected ?? '';
      }
      return s;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      return null;
    }
  }

  async function openDialog() {
    open = true;
    error = null;
    notice = null;
    const s = await loadStatus();
    if (!s?.configured) return;
    selectedCodex = s.codex.selected ?? s.codex.accounts[0]?.key ?? '';
    selectedClaude = s.claude.selected ?? s.claude.accounts[0]?.key ?? '';

    loadingPreflight = true;
    preflight = null;
    try {
      preflight = await runAccountSwitcherPreflight();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      loadingPreflight = false;
    }
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function handleSwitch() {
    if (!status?.configured || !hasChanges) return;
    error = null;
    notice = null;
    switching = true;

    const req: { codex?: string; claude?: string } = {};
    if (selectedCodex && selectedCodex !== (status.codex.selected ?? '')) {
      req.codex = selectedCodex;
    }
    if (selectedClaude && selectedClaude !== (status.claude.selected ?? '')) {
      req.claude = selectedClaude;
    }

    try {
      const res = await startAccountSwitch(req);
      if (!res.accepted) {
        throw new Error('Account switch was not accepted by the worker.');
      }
      notice = 'Switch started — Iris will stay open and reconnect automatically.';
      waitingReconnect = true;
      startCompletionPoll();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      switching = false;
    }
  }

  function startCompletionPoll() {
    stopPolling();
    const targetHostId = status?.hostId ?? null;
    pollTimer = setInterval(async () => {
      try {
        const s = await getAccountSwitcherStatus();
        status = s;
        const opState = s.lastOperation?.state ?? '';
        if (!s.inProgress && ['complete', 'failed', 'error', 'cancelled'].includes(opState)) {
          // Verify target gateway is back online before declaring reconnect complete
          const health = await getHostsHealth();
          const targetOnline = targetHostId
            ? health.some((h) => h.hostId === targetHostId && h.online)
            : health.some((h) => h.online);
          if (targetOnline || opState !== 'complete') {
            stopPolling();
            switching = false;
            waitingReconnect = false;
            if (opState === 'complete') {
              notice = s.lastOperation?.message ?? 'Account switch complete and gateway reconnected.';
              await onReconnected();
            } else {
              error = s.lastOperation?.message ?? `Switch ended with state: ${opState}`;
            }
          }
        }
      } catch {
        // Transient error while gateway restarts — keep polling
      }
    }, 2000);
  }

  onMount(() => {
    void loadStatus();
  });

  onDestroy(() => {
    stopPolling();
  });
</script>

<button
  type="button"
  class="ml-1 inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] {hasWarnings || waitingReconnect
    ? 'iris-tint-warn transition hover:opacity-90'
    : status?.configured
      ? 'iris-pill'
      : 'iris-pill iris-dim'}"
  onclick={() => void openDialog()}
  title={status?.configured
    ? `Active accounts (${status.scope}) — click to preflight or switch`
    : 'Configure accountSwitcher in config.json to enable local account switching'}
>
  {#if waitingReconnect || status?.inProgress}
    <span class="iris-dot-warn-glow h-1.5 w-1.5 animate-pulse rounded-full"></span>
    <span>Switching…</span>
  {:else if status?.configured}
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
    class="iris-modal-backdrop fixed inset-0 z-50 flex items-start justify-center pt-16"
    onclick={() => (open = false)}
  >
    <div
      class="iris-float w-full max-w-md p-5"
      onclick={(e) => e.stopPropagation()}
    >
      <div class="mb-4 flex items-center justify-between">
        <div>
          <h2 class="text-sm font-semibold iris-ink">Account Switcher</h2>
          <p class="text-[11px] iris-dim">
            {status?.scope || 'Local Hermes gateway accounts'}
          </p>
        </div>
        <button
          type="button"
          class="iris-wash-hover rounded px-1.5 py-0.5 text-sm iris-dim"
          onclick={() => (open = false)}
        >
          ×
        </button>
      </div>

      {#if !status?.configured}
        <div class="iris-card-subtle space-y-2 p-3 text-xs iris-muted">
          <p class="font-medium iris-ink">Account Switcher not configured</p>
          <p class="leading-relaxed">
            Add an <code class="iris-ink">accountSwitcher</code> block (with
            <code class="iris-ink">pythonPath</code> and
            <code class="iris-ink">dashboardDir</code>) to your Iris
            <code class="iris-ink">config.json</code> to enable one-click switching.
          </p>
        </div>
      {:else}
        <div class="space-y-3.5 text-xs">
          <!-- Preflight Banner -->
          {#if loadingPreflight}
            <div class="iris-card-subtle px-3 py-2 text-[11px] iris-muted">
              Running preflight check…
            </div>
          {:else if preflight}
            <div
              class="rounded-lg px-3 py-2 text-[11px] {preflight.ok
                ? 'iris-tint-ok'
                : 'iris-tint-warn'}"
            >
              <div class="font-medium">
                {#if preflight.ok}
                  Preflight passed — {preflight.restarts === false
                    ? 'live switch (no gateway restart)'
                    : 'gateway will restart; Iris stays open & reconnects'}
                {:else}
                  Preflight reported blockers
                {/if}
              </div>
              {#if preflight.blockers.length > 0}
                <ul class="mt-1 list-disc space-y-0.5 pl-4 opacity-90">
                  {#each preflight.blockers as b}
                    <li>{b}</li>
                  {/each}
                </ul>
              {/if}
            </div>
          {/if}

          <!-- Claude Selector -->
          <label class="block space-y-1">
            <span class="text-[11px] font-medium iris-muted">Claude Subscription</span>
            <select
              bind:value={selectedClaude}
              disabled={switching || waitingReconnect}
              class="iris-input w-full px-2.5 py-2 text-xs disabled:opacity-50"
            >
              {#each status.claude.accounts as acct (acct.key)}
                <option value={acct.key}>
                  {acct.label} ({acct.email}){acct.loggedIn === false ? ' — not signed in' : ''}
                </option>
              {/each}
            </select>
          </label>

          <!-- Codex Selector -->
          <label class="block space-y-1">
            <span class="text-[11px] font-medium iris-muted">Codex / OpenAI Account</span>
            <select
              bind:value={selectedCodex}
              disabled={switching || waitingReconnect}
              class="iris-input w-full px-2.5 py-2 text-xs disabled:opacity-50"
            >
              {#each status.codex.accounts as acct (acct.key)}
                <option value={acct.key}>
                  {acct.label} ({acct.email}){acct.loggedIn === false ? ' — not signed in' : ''}
                </option>
              {/each}
            </select>
          </label>

          <!-- Warnings -->
          {#if status.codex.warnings.length > 0 || status.claude.warnings.length > 0}
            <div class="iris-tint-warn rounded-lg p-2.5 text-[11px]">
              {#each [...status.claude.warnings, ...status.codex.warnings] as w}
                <p>{w}</p>
              {/each}
            </div>
          {/if}

          <!-- Last Operation Receipt -->
          {#if status.lastOperation?.message}
            <div class="iris-card-subtle px-3 py-2 text-[11px] iris-muted">
              <span class="font-medium uppercase iris-ink">
                Last ({status.lastOperation.state ?? 'unknown'}):
              </span>
              {status.lastOperation.message}
            </div>
          {/if}

          {#if notice}
            <div class="iris-tint-accent rounded-lg px-3 py-2 text-[11px]">
              {notice}
            </div>
          {/if}

          {#if error}
            <div class="iris-tint-err rounded-lg px-3 py-2 text-[11px]">
              {error}
            </div>
          {/if}

          <div class="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              class="iris-control px-3 py-1.5 text-xs"
              onclick={() => (open = false)}
            >
              Close
            </button>
            <button
              type="button"
              disabled={!hasChanges || switching || waitingReconnect || preflight?.ok === false}
              class="iris-btn-primary px-3.5 py-1.5 text-xs disabled:opacity-40"
              onclick={() => void handleSwitch()}
            >
              {waitingReconnect || switching ? 'Switching…' : 'Switch Accounts'}
            </button>
          </div>
        </div>
      {/if}
    </div>
  </div>
{/if}
