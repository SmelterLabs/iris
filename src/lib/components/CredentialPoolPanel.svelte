<script lang="ts">
  import { onMount } from 'svelte';
  import {
    credentialDisplayName,
    formatCooldownDuration,
    hasCredentialIssue,
    partitionPoolProviders,
  } from '../credentialPool';
  import { credentialPool as pool } from '../credentialPoolStore.svelte';
  import type { AgentConfig, CredentialPoolProvider } from '../types';
  import ModelLabel from './ModelLabel.svelte';

  interface Props {
    agents: AgentConfig[];
    selectedAgentId: string | null;
    onSelectAgent?: (agentId: string) => void;
    compact?: boolean;
  }

  let { agents, selectedAgentId, onSelectAgent, compact = false }: Props = $props();

  const ALL_AGENTS = '__all__';

  let showSingleAccount = $state(false);
  let scope = $state<string>(ALL_AGENTS);
  let editingKey = $state<string | null>(null);
  let editDraft = $state('');

  const isAllAgents = $derived(agents.length > 1 && scope === ALL_AGENTS);
  const effectiveAgentId = $derived(
    isAllAgents
      ? (selectedAgentId ?? agents[0]?.id ?? null)
      : (scope !== ALL_AGENTS ? scope : null) ?? selectedAgentId ?? agents[0]?.id ?? null,
  );

  function startRename(providerId: string, credId: string, current: string) {
    editingKey = `${providerId}:${credId}`;
    editDraft = current;
  }

  function cancelRename() {
    editingKey = null;
    editDraft = '';
  }

  async function saveRename(providerId: string, credId: string) {
    const next = editDraft.trim();
    if (!next) return;
    const ok = await pool.renameLabel(providerId, credId, next);
    if (ok) cancelRename();
  }

  const partitioned = $derived(
    pool.snapshot ? partitionPoolProviders(pool.snapshot.providers) : { multiAccount: [], singleAccount: [] },
  );

  onMount(() => {
    if (effectiveAgentId && !pool.loading) {
      void pool.load(effectiveAgentId);
    }
  });

  $effect(() => {
    if (effectiveAgentId && pool.agentId !== effectiveAgentId && !pool.loading) {
      void pool.load(effectiveAgentId);
    }
  });

  function handleAgentChange(event: Event) {
    const next = (event.currentTarget as HTMLSelectElement).value;
    if (!next) return;
    scope = next;
    if (next === ALL_AGENTS) {
      const refId = selectedAgentId ?? agents[0]?.id ?? null;
      if (refId) void pool.load(refId);
    } else {
      onSelectAgent?.(next);
      void pool.load(next);
    }
  }

  function hasAnyIssue(provider: CredentialPoolProvider): boolean {
    return provider.credentials.some(hasCredentialIssue);
  }
</script>

<div class="space-y-3 text-xs">
  <div class="flex items-center justify-between gap-2">
    {#if agents.length > 1}
      <label class="flex min-w-0 flex-1 items-center gap-2 text-[11px] iris-muted">
        <span class="shrink-0">Agent</span>
        <select
          value={isAllAgents ? ALL_AGENTS : (effectiveAgentId ?? '')}
          onchange={handleAgentChange}
          disabled={pool.loading || pool.busyKey !== null}
          class="iris-input min-w-0 flex-1 px-2 py-1 text-xs"
        >
          <option value={ALL_AGENTS}>All agents ({agents.length})</option>
          {#each agents as agent (agent.id)}
            <option value={agent.id}>{agent.name}{agent.profile ? ` (${agent.profile})` : ''}</option>
          {/each}
        </select>
      </label>
    {:else if agents.length === 1}
      <span class="text-[11px] iris-dim">
        {agents[0].name} · live switch (no gateway restart)
      </span>
    {/if}
    <button
      type="button"
      class="iris-btn shrink-0 rounded-lg px-2 py-1 text-[11px]"
      disabled={pool.loading || !effectiveAgentId}
      onclick={() => effectiveAgentId && void pool.load(effectiveAgentId)}
    >
      {pool.loading ? 'Refreshing…' : 'Refresh'}
    </button>
  </div>

  {#if pool.error}
    <div class="iris-tint-err rounded-lg px-3 py-2 text-[11px]" role="alert">{pool.error}</div>
  {/if}

  {#if pool.notice}
    <div class="iris-tint-accent rounded-lg px-3 py-2 text-[11px]" role="status">{pool.notice}</div>
  {/if}

  {#if pool.loading && !pool.snapshot}
    <div class="iris-card-subtle px-3 py-2.5 text-[11px] iris-muted">Loading native credential pools…</div>
  {:else if pool.snapshot && !pool.snapshot.bridgeAvailable}
    <div class="iris-card-subtle space-y-1 p-3 text-[11px] iris-muted">
      <p class="font-medium iris-ink">Bridge update needed on this gateway</p>
      <p>
        Update and enable <code class="iris-ink">iris-gateway-bridge</code> (v0.5.0+) on this host
        to switch native Hermes credential pools from Iris.
      </p>
    </div>
  {:else if pool.snapshot && !pool.snapshot.available}
    <div class="iris-card-subtle px-3 py-2.5 text-[11px] iris-muted">
      This gateway does not expose Hermes's native credential pool API.
    </div>
  {:else if pool.snapshot && pool.snapshot.providers.length === 0}
    <div class="iris-card-subtle space-y-1 p-3 text-[11px] iris-muted">
      <p class="font-medium iris-ink">No pooled credentials on this profile</p>
      <p>
        Add multiple logins on the host with <code class="iris-ink">hermes auth add &lt;provider&gt;</code>
        to switch accounts live without restarting the gateway.
      </p>
    </div>
  {:else if pool.snapshot}
    {#if partitioned.multiAccount.length === 0}
      <div class="iris-card-subtle px-3 py-2 text-[11px] iris-muted">
        No multi-account pools yet on this profile. Add a second login with
        <code class="iris-ink">hermes auth add &lt;provider&gt;</code> to switch live.
      </div>
    {/if}

    <div class="space-y-2.5 {compact ? 'max-h-80 overflow-y-auto pr-0.5' : ''}">
      {#each partitioned.multiAccount as provider (provider.id)}
        <div class="iris-card-subtle space-y-2 p-3">
          <div class="flex items-center justify-between gap-2">
            <div class="min-w-0">
              <div class="truncate text-xs font-medium iris-ink">{provider.name}</div>
              <div class="text-[10px] iris-dim">
                {provider.credentials.length} accounts · {provider.strategy}
              </div>
            </div>
            {#if hasAnyIssue(provider)}
              <button
                type="button"
                class="iris-btn shrink-0 rounded-md px-2 py-0.5 text-[10px]"
                disabled={pool.busyKey !== null}
                onclick={() =>
                  void (isAllAgents
                    ? pool.resetCooldownAll(agents, provider.id)
                    : pool.resetCooldown(provider.id))}
              >
                {isAllAgents ? 'Reset all agents' : 'Reset cooldowns'}
              </button>
            {/if}
          </div>

          {#if provider.strategy !== 'fill_first'}
            <p class="text-[10px] iris-dim">
              Strategy is <code class="iris-ink">{provider.strategy}</code>; priority order applies
              under <code class="iris-ink">fill_first</code>.
            </p>
          {/if}

          <ul class="space-y-1.5">
            {#each provider.credentials as cred (cred.id)}
              {@const isBusy =
                pool.busyKey === `${provider.id}:${cred.id}:priority` ||
                pool.busyKey === `${provider.id}:${cred.id}:priority-all`}
              {@const isEditing = editingKey === `${provider.id}:${cred.id}`}
              {@const displayName = credentialDisplayName(cred)}
              <li
                class="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 {cred.active
                  ? 'iris-tint-accent'
                  : 'iris-wash'}"
              >
                <div class="min-w-0 flex-1">
                  {#if isEditing}
                    <form
                      class="flex items-center gap-1.5"
                      onsubmit={(e) => {
                        e.preventDefault();
                        void saveRename(provider.id, cred.id);
                      }}
                    >
                      <input
                        type="text"
                        bind:value={editDraft}
                        class="iris-input min-w-0 flex-1 px-2 py-0.5 text-xs"
                        maxlength={120}
                        aria-label="Account name"
                      />
                      <button
                        type="submit"
                        class="iris-btn-primary rounded px-2 py-0.5 text-[10px]"
                        disabled={!editDraft.trim() || pool.busyKey !== null}
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        class="iris-btn rounded px-1.5 py-0.5 text-[10px]"
                        onclick={cancelRename}
                      >
                        Cancel
                      </button>
                    </form>
                  {:else}
                    <div class="flex items-center gap-1.5">
                      <span class="truncate font-medium iris-ink" title={cred.label}>
                        {displayName}
                      </span>
                      {#if cred.active}
                        <span class="rounded-full px-1.5 py-0.2 text-[10px] font-medium iris-tint-ok">
                          Active
                        </span>
                      {:else}
                        <span class="text-[10px] iris-dim">#{cred.priority + 1}</span>
                      {/if}
                    </div>
                  {/if}
                  <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] iris-dim">
                    <span>{cred.authType}{cred.source ? ` · ${cred.source}` : ''}</span>
                    {#if cred.status !== 'ok'}
                      <span class="font-medium text-amber-400">
                        {cred.statusText || cred.status}
                      </span>
                    {/if}
                    {#each cred.modelCooldowns as cd}
                      <span class="inline-flex items-center gap-1 text-amber-400">
                        <ModelLabel model={cd.model} provider={provider.id} size="dense" />
                        <span>({formatCooldownDuration(cd.remainingSeconds)})</span>
                      </span>
                    {/each}
                  </div>
                </div>

                {#if !isEditing}
                  <div class="flex shrink-0 items-center gap-1">
                    {#if !cred.email}
                      <button
                        type="button"
                        class="iris-btn rounded-md px-1.5 py-1 text-[10px]"
                        disabled={pool.busyKey !== null}
                        onclick={() => startRename(provider.id, cred.id, cred.label)}
                      >
                        Rename
                      </button>
                    {/if}
                    {#if hasCredentialIssue(cred)}
                      <button
                        type="button"
                        class="iris-btn rounded-md px-2 py-1 text-[10px]"
                        disabled={pool.busyKey !== null}
                        onclick={() =>
                          void (isAllAgents
                            ? pool.resetCooldownAll(agents, provider.id, cred)
                            : pool.resetCooldown(provider.id, cred.id))}
                      >
                        Reset
                      </button>
                    {/if}
                    {#if (!cred.active || isAllAgents) && cred.status !== 'dead'}
                      <button
                        type="button"
                        class="iris-btn-primary rounded-md px-2 py-1 text-[10px] font-medium"
                        disabled={pool.busyKey !== null}
                        onclick={() =>
                          void (isAllAgents
                            ? pool.makeActiveAll(agents, provider.id, cred, displayName)
                            : pool.makeActive(provider.id, cred.id, displayName))}
                      >
                        {isBusy ? 'Switching…' : isAllAgents ? 'Use on all' : 'Make active'}
                      </button>
                    {/if}
                  </div>
                {/if}
              </li>
            {/each}
          </ul>
        </div>
      {/each}

      {#if partitioned.singleAccount.length > 0}
        <div class="pt-0.5">
          <button
            type="button"
            class="text-[11px] iris-dim transition hover:underline"
            onclick={() => (showSingleAccount = !showSingleAccount)}
          >
            {showSingleAccount ? 'Hide' : 'Show'} {partitioned.singleAccount.length} single-credential
            {partitioned.singleAccount.length === 1 ? 'provider' : 'providers'}
          </button>

          {#if showSingleAccount}
            <ul class="mt-2 space-y-1.5">
              {#each partitioned.singleAccount as provider (provider.id)}
                {@const cred = provider.credentials[0]}
                <li class="iris-card-subtle flex items-center justify-between gap-2 px-2.5 py-1.5">
                  <div class="min-w-0">
                    <span class="font-medium iris-ink">{provider.name}</span>
                    <span class="ml-1.5 text-[10px] iris-dim">{cred.label}</span>
                    {#if cred.status !== 'ok'}
                      <span class="ml-1.5 text-[10px] text-amber-400">
                        {cred.statusText || cred.status}
                      </span>
                    {/if}
                  </div>
                  {#if hasCredentialIssue(cred)}
                    <button
                      type="button"
                      class="iris-btn shrink-0 rounded-md px-2 py-0.5 text-[10px]"
                      disabled={pool.busyKey !== null}
                      onclick={() => void pool.resetCooldown(provider.id, cred.id)}
                    >
                      Reset
                    </button>
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
        </div>
      {/if}
    </div>
  {/if}
</div>
