<script lang="ts">
  import { accountSwitcher as sw } from '../accountSwitcherStore.svelte';
  import type { SwitcherAccount } from '../types';
  import LabIcon from './LabIcon.svelte';

  /**
   * Account selection, preflight result, progress and the Switch action. Used by the header
   * pill's dialog and by the Accounts settings section; both show the same shared state.
   */
  interface Props {
    /** Prefix for element ids, so two panels can exist without clashing. */
    idPrefix: string;
  }

  let { idPrefix }: Props = $props();

  function optionLabel(account: SwitcherAccount): string {
    return `${account.label} (${account.email})${account.loggedIn === false ? ' — not signed in' : ''}`;
  }

  const warnings = $derived(
    sw.status ? [...sw.status.claude.warnings, ...sw.status.codex.warnings] : [],
  );
</script>

{#if sw.status?.configured}
  <div class="space-y-3.5 text-xs">
    {#if sw.loadingPreflight}
      <div class="iris-card-subtle px-3 py-2 text-[11px] iris-muted">Running preflight check…</div>
    {:else if sw.preflight}
      <div class="rounded-lg px-3 py-2 text-[11px] {sw.preflight.ok ? 'iris-tint-ok' : 'iris-tint-warn'}">
        <div class="font-medium">
          {#if sw.preflight.ok}
            Preflight passed — {sw.preflight.restarts === false
              ? 'live switch (no gateway restart)'
              : 'the gateway will restart; Iris stays open and reconnects'}
          {:else}
            Preflight reported blockers
          {/if}
        </div>
        {#if sw.preflight.blockers.length > 0}
          <ul class="mt-1 list-disc space-y-0.5 pl-4 opacity-90">
            {#each sw.preflight.blockers as blocker}
              <li>{blocker}</li>
            {/each}
          </ul>
        {/if}
      </div>
    {/if}

    <div class="block space-y-1">
      <label for="{idPrefix}-claude" class="flex items-center gap-1.5 text-[11px] font-medium iris-muted">
        <LabIcon icon="anthropic" />
        Claude subscription
      </label>
      <select
        id="{idPrefix}-claude"
        bind:value={sw.selectedClaude}
        disabled={sw.busy || sw.status.claude.accounts.length === 0}
        class="iris-input w-full px-2.5 py-2 text-xs disabled:opacity-50"
      >
        {#each sw.status.claude.accounts as account (account.key)}
          <option value={account.key}>{optionLabel(account)}</option>
        {/each}
      </select>
    </div>

    <div class="block space-y-1">
      <label for="{idPrefix}-codex" class="flex items-center gap-1.5 text-[11px] font-medium iris-muted">
        <LabIcon icon="openai" />
        Codex / OpenAI account
      </label>
      <select
        id="{idPrefix}-codex"
        bind:value={sw.selectedCodex}
        disabled={sw.busy || sw.status.codex.accounts.length === 0}
        class="iris-input w-full px-2.5 py-2 text-xs disabled:opacity-50"
      >
        {#each sw.status.codex.accounts as account (account.key)}
          <option value={account.key}>{optionLabel(account)}</option>
        {/each}
      </select>
    </div>

    {#if warnings.length > 0}
      <div class="iris-tint-warn rounded-lg p-2.5 text-[11px]">
        {#each warnings as warning}
          <p>{warning}</p>
        {/each}
      </div>
    {/if}

    {#if sw.status.lastOperation?.message && !sw.busy}
      <div class="iris-card-subtle px-3 py-2 text-[11px] iris-muted">
        <span class="font-medium uppercase iris-ink">
          Last ({sw.status.lastOperation.state ?? 'unknown'}):
        </span>
        {sw.status.lastOperation.message}
      </div>
    {/if}

    {#if sw.busy}
      <div class="iris-tint-warn flex items-center gap-2 rounded-lg px-3 py-2 text-[11px]" role="status">
        <span class="iris-dot-warn-glow h-1.5 w-1.5 shrink-0 animate-pulse rounded-full"></span>
        <span>
          {sw.reconnecting
            ? 'Accounts switched. Waiting for the gateway to come back online…'
            : (sw.status.lastOperation?.message ?? 'Switching accounts…')}
        </span>
      </div>
    {:else if sw.notice}
      <div class="iris-tint-accent rounded-lg px-3 py-2 text-[11px]" role="status">{sw.notice}</div>
    {/if}

    {#if sw.error}
      <div class="iris-tint-err rounded-lg px-3 py-2 text-[11px]" role="alert">{sw.error}</div>
    {/if}

    <div class="flex items-center justify-end gap-2 pt-1">
      <button
        type="button"
        class="iris-control px-3 py-1.5 text-xs disabled:opacity-50"
        disabled={sw.busy || sw.loadingPreflight}
        onclick={() => void sw.refresh()}
      >
        Re-check
      </button>
      <button
        type="button"
        disabled={!sw.hasChanges || sw.busy || sw.preflight?.ok === false}
        class="iris-btn-primary px-3.5 py-1.5 text-xs disabled:opacity-40"
        onclick={() => void sw.switchAccounts()}
      >
        {sw.busy ? 'Switching…' : 'Switch accounts'}
      </button>
    </div>
  </div>
{/if}
