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
  class="ml-1 inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] transition {hasWarnings || waitingReconnect
    ? 'border-amber-500/50 bg-amber-950/50 text-amber-200 hover:bg-amber-900/50'
    : status?.configured
      ? 'border-zinc-800 bg-zinc-900 text-zinc-200 hover:border-indigo-500/60'
      : 'border-zinc-800 bg-zinc-900/70 text-zinc-500 hover:text-zinc-300'}"
  onclick={() => void openDialog()}
  title={status?.configured
    ? `Active accounts (${status.scope}) — click to preflight or switch`
    : 'Configure accountSwitcher in config.json to enable local account switching'}
>
  {#if waitingReconnect || status?.inProgress}
    <span class="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400"></span>
    <span>Switching…</span>
  {:else if status?.configured}
    <span class="h-1.5 w-1.5 rounded-full {hasWarnings ? 'bg-amber-400' : 'bg-indigo-400'}"></span>
    <span>
      Claude: <strong class="font-medium text-zinc-100">{claudeLabel}</strong>
      · Codex: <strong class="font-medium text-zinc-100">{codexLabel}</strong>
    </span>
  {:else}
    <span>Accounts</span>
  {/if}
</button>

{#if open}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="fixed inset-0 z-50 flex items-start justify-center bg-black/60 pt-16 backdrop-blur-xs"
    onclick={() => (open = false)}
  >
    <div
      class="w-full max-w-md rounded-xl border border-zinc-800 bg-zinc-950 p-5 shadow-2xl"
      onclick={(e) => e.stopPropagation()}
    >
      <div class="mb-4 flex items-center justify-between">
        <div>
          <h2 class="text-sm font-semibold text-zinc-100">Account Switcher</h2>
          <p class="text-[11px] text-zinc-500">
            {status?.scope || 'Local Hermes gateway accounts'}
          </p>
        </div>
        <button
          type="button"
          class="rounded px-1.5 py-0.5 text-sm text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
          onclick={() => (open = false)}
        >
          ×
        </button>
      </div>

      {#if !status?.configured}
        <div class="space-y-2 rounded-lg border border-zinc-800 bg-zinc-900/50 p-3 text-xs text-zinc-400">
          <p class="font-medium text-zinc-200">Account Switcher not configured</p>
          <p class="leading-relaxed">
            Add an <code class="text-zinc-200">accountSwitcher</code> block (with
            <code class="text-zinc-200">pythonPath</code> and
            <code class="text-zinc-200">dashboardDir</code>) to your Iris
            <code class="text-zinc-200">config.json</code> to enable one-click switching.
          </p>
        </div>
      {:else}
        <div class="space-y-3.5 text-xs">
          <!-- Preflight Banner -->
          {#if loadingPreflight}
            <div class="rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-[11px] text-zinc-400">
              Running preflight check…
            </div>
          {:else if preflight}
            <div
              class="rounded-lg border px-3 py-2 text-[11px] {preflight.ok
                ? 'border-emerald-500/35 bg-emerald-950/30 text-emerald-200'
                : 'border-amber-500/40 bg-amber-950/35 text-amber-200'}"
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
                <ul class="mt-1 list-disc space-y-0.5 pl-4 text-amber-200/90">
                  {#each preflight.blockers as b}
                    <li>{b}</li>
                  {/each}
                </ul>
              {/if}
            </div>
          {/if}

          <!-- Claude Selector -->
          <label class="block space-y-1">
            <span class="text-[11px] font-medium text-zinc-400">Claude Subscription</span>
            <select
              bind:value={selectedClaude}
              disabled={switching || waitingReconnect}
              class="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-2 text-xs text-zinc-100 focus:border-indigo-500 focus:outline-none disabled:opacity-50"
            >
              {#each status.claude.accounts as acct (acct.key)}
                <option value={acct.key}>
                  {acct.label} ({acct.email}){acct.loggedIn ? '' : ' — not signed in'}
                </option>
              {/each}
            </select>
          </label>

          <!-- Codex Selector -->
          <label class="block space-y-1">
            <span class="text-[11px] font-medium text-zinc-400">Codex / OpenAI Account</span>
            <select
              bind:value={selectedCodex}
              disabled={switching || waitingReconnect}
              class="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-2 text-xs text-zinc-100 focus:border-indigo-500 focus:outline-none disabled:opacity-50"
            >
              {#each status.codex.accounts as acct (acct.key)}
                <option value={acct.key}>
                  {acct.label} ({acct.email}){acct.loggedIn ? '' : ' — not signed in'}
                </option>
              {/each}
            </select>
          </label>

          <!-- Warnings -->
          {#if status.codex.warnings.length > 0 || status.claude.warnings.length > 0}
            <div class="rounded-lg border border-amber-500/35 bg-amber-950/30 p-2.5 text-[11px] text-amber-200">
              {#each [...status.claude.warnings, ...status.codex.warnings] as w}
                <p>{w}</p>
              {/each}
            </div>
          {/if}

          <!-- Last Operation Receipt -->
          {#if status.lastOperation?.message}
            <div class="rounded-lg border border-zinc-800/80 bg-zinc-900/40 px-3 py-2 text-[11px] text-zinc-400">
              <span class="font-medium uppercase text-zinc-300">
                Last ({status.lastOperation.state ?? 'unknown'}):
              </span>
              {status.lastOperation.message}
            </div>
          {/if}

          {#if notice}
            <div class="rounded-lg border border-indigo-500/40 bg-indigo-950/40 px-3 py-2 text-[11px] text-indigo-200">
              {notice}
            </div>
          {/if}

          {#if error}
            <div class="rounded-lg border border-red-500/40 bg-red-950/40 px-3 py-2 text-[11px] text-red-200">
              {error}
            </div>
          {/if}

          <div class="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              class="rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
              onclick={() => (open = false)}
            >
              Close
            </button>
            <button
              type="button"
              disabled={!hasChanges || switching || waitingReconnect || preflight?.ok === false}
              class="rounded-md bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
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
