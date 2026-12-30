<script lang="ts">
  import { viewport } from '../../compactViewport.svelte';
  import { onDestroy, untrack } from 'svelte';
  import {
    getAccountPool,
    getModelOptions,
    renameAccountPoolCredential,
    reorderAccountPoolCredentials,
    resetAccountPoolCooldowns,
    setAccountPoolPriority,
  } from '../../ipc';
  import { accountStatusText, isAccountProvider, isSignedOut, signInsOutsidePool } from '../../accountPool';
  import { describeProvider } from '../../modelDisplay';
  import type { AccountPoolSnapshot, ModelOptionsResponse, ProviderAccountPool } from '../../types';
  import LabIcon from '../../components/LabIcon.svelte';
  import type { SettingsSectionProps } from '../types';

  let { config }: SettingsSectionProps = $props();

  let snapshots = $state<Record<string, AccountPoolSnapshot>>({});
  let hostModels = $state<Record<string, ModelOptionsResponse>>({});
  let errors = $state<Record<string, string>>({});
  let loadingByAgent = $state<Record<string, boolean>>({});
  let busyKey = $state<string | null>(null);
  let copiedHostId = $state<string | null>(null);
  let editingKey = $state<string | null>(null);
  let editingLabel = $state('');
  let dragState = $state<{
    agentId: string;
    provider: string;
    draggedId: string;
    previewIds: string[];
    initialIds: string[];
    listEl: HTMLElement;
  } | null>(null);

  let loadGeneration = 0;
  let destroyed = false;

  /** One representative agent per configured host so we query each host's pool once. */
  const hostRepresentatives = $derived.by(() => {
    const seen = new Set<string>();
    const reps: Array<{ hostId: string; hostName: string; agentId: string }> = [];
    for (const host of config.hosts) {
      if (seen.has(host.id)) continue;
      const agent =
        config.agents.find((a) => a.hostId === host.id && a.profile === null) ??
        config.agents.find((a) => a.hostId === host.id);
      if (agent) {
        seen.add(host.id);
        reps.push({ hostId: host.id, hostName: host.name, agentId: agent.id });
      }
    }
    return reps;
  });

  const repIdsKey = $derived(hostRepresentatives.map((rep) => rep.agentId).join('\0'));
  const anyLoading = $derived(hostRepresentatives.some((rep) => Boolean(loadingByAgent[rep.agentId])));

  function isCurrent(gen: number): boolean {
    return !destroyed && gen === loadGeneration;
  }

  function clearKey<T>(record: Record<string, T>, key: string): Record<string, T> {
    if (!(key in record)) return record;
    const { [key]: _removed, ...rest } = record;
    return rest;
  }

  async function loadHost(agentId: string, gen: number) {
    try {
      const snap = await getAccountPool(agentId);
      if (!isCurrent(gen)) return;
      snapshots = { ...snapshots, [agentId]: snap };
      errors = clearKey(errors, agentId);
      const opts = await getModelOptions(agentId).catch(() => null);
      if (!isCurrent(gen)) return;
      hostModels = opts ? { ...hostModels, [agentId]: opts } : clearKey(hostModels, agentId);
    } catch (err) {
      if (!isCurrent(gen)) return;
      snapshots = clearKey(snapshots, agentId);
      hostModels = clearKey(hostModels, agentId);
      errors = { ...errors, [agentId]: err instanceof Error ? err.message : String(err) };
    } finally {
      if (isCurrent(gen)) {
        loadingByAgent = clearKey(loadingByAgent, agentId);
      }
    }
  }

  function loadAll() {
    const gen = ++loadGeneration;
    const reps = hostRepresentatives;
    const activeIds = new Set(reps.map((rep) => rep.agentId));

    snapshots = Object.fromEntries(
      Object.entries(snapshots).filter(([id]) => activeIds.has(id)),
    );
    hostModels = Object.fromEntries(
      Object.entries(hostModels).filter(([id]) => activeIds.has(id)),
    );
    errors = {};
    loadingByAgent = Object.fromEntries(reps.map((rep) => [rep.agentId, true]));

    for (const rep of reps) {
      void loadHost(rep.agentId, gen);
    }
  }

  async function copyBridgeHint(hostId: string) {
    try {
      await navigator.clipboard.writeText(
        'Copy plugins/iris-gateway-bridge/ into ~/.hermes/plugins/iris-gateway-bridge/ on this host and run: hermes gateway restart',
      );
      if (destroyed) return;
      copiedHostId = hostId;
      setTimeout(() => {
        if (!destroyed && copiedHostId === hostId) copiedHostId = null;
      }, 2000);
    } catch {
      // Non-fatal clipboard refusal
    }
  }

  function updateHostProvider(agentId: string, updated: ProviderAccountPool) {
    const existing = snapshots[agentId];
    if (!existing) return;
    snapshots = {
      ...snapshots,
      [agentId]: {
        ...existing,
        providers: existing.providers.map((p) =>
          p.provider === updated.provider ? updated : p,
        ),
      },
    };
  }

  async function handlePromote(agentId: string, provider: string, credentialId: string) {
    const key = `${agentId}:${provider}:${credentialId}`;
    busyKey = key;
    try {
      const updated = await setAccountPoolPriority(provider, credentialId, agentId);
      if (destroyed) return;
      updateHostProvider(agentId, updated);
    } catch (err) {
      if (destroyed) return;
      errors = { ...errors, [agentId]: err instanceof Error ? err.message : String(err) };
    } finally {
      if (!destroyed) busyKey = null;
    }
  }

  async function handleReset(agentId: string, provider: string) {
    const key = `${agentId}:${provider}:reset`;
    busyKey = key;
    try {
      const updated = await resetAccountPoolCooldowns(provider, agentId);
      if (destroyed) return;
      updateHostProvider(agentId, updated);
    } catch (err) {
      if (destroyed) return;
      errors = { ...errors, [agentId]: err instanceof Error ? err.message : String(err) };
    } finally {
      if (!destroyed) busyKey = null;
    }
  }

  function startRename(agentId: string, provider: string, credentialId: string, currentLabel: string) {
    editingKey = `${agentId}:${provider}:${credentialId}`;
    editingLabel = currentLabel;
  }

  function cancelRename() {
    editingKey = null;
    editingLabel = '';
  }

  async function saveRename(agentId: string, provider: string, credentialId: string) {
    const trimmed = editingLabel.trim();
    if (!trimmed) return;
    const key = `${agentId}:${provider}:${credentialId}:rename`;
    busyKey = key;
    try {
      const updated = await renameAccountPoolCredential(provider, credentialId, trimmed, agentId);
      if (destroyed) return;
      updateHostProvider(agentId, updated);
      editingKey = null;
      editingLabel = '';
    } catch (err) {
      if (destroyed) return;
      errors = { ...errors, [agentId]: err instanceof Error ? err.message : String(err) };
    } finally {
      if (!destroyed) busyKey = null;
    }
  }

  async function applyOrder(agentId: string, provider: string, orderedIds: string[]) {
    busyKey = `${agentId}:${provider}:order`;
    try {
      const updated = await reorderAccountPoolCredentials(provider, orderedIds, agentId);
      if (destroyed) return;
      updateHostProvider(agentId, updated);
    } catch (err) {
      if (destroyed) return;
      errors = { ...errors, [agentId]: err instanceof Error ? err.message : String(err) };
    } finally {
      if (!destroyed) busyKey = null;
    }
  }

  function startPointerDrag(
    e: PointerEvent,
    agentId: string,
    provider: string,
    accounts: ProviderAccountPool['accounts'],
    accountId: string,
  ) {
    if (e.button !== 0 || busyKey || editingKey) return;
    const handle = e.currentTarget as HTMLElement | null;
    const listEl = handle?.closest('[data-account-pool-list]') as HTMLElement | null;
    if (!listEl) return;
    e.preventDefault();
    const ids = accounts.map((a) => a.id);
    dragState = {
      agentId,
      provider,
      draggedId: accountId,
      previewIds: [...ids],
      initialIds: ids,
      listEl,
    };
  }

  function handleWindowPointerMove(e: PointerEvent) {
    if (!dragState) return;
    const rows = Array.from(
      dragState.listEl.querySelectorAll<HTMLElement>('[data-account-row-id]'),
    );
    if (rows.length < 2) return;
    const current = [...dragState.previewIds];
    const fromIdx = current.indexOf(dragState.draggedId);
    if (fromIdx < 0) return;

    let targetIdx = rows.length - 1;
    for (let i = 0; i < rows.length; i++) {
      const rect = rows[i].getBoundingClientRect();
      if (e.clientY < rect.top + rect.height / 2) {
        targetIdx = i;
        break;
      }
    }
    if (targetIdx !== fromIdx) {
      current.splice(fromIdx, 1);
      current.splice(targetIdx, 0, dragState.draggedId);
      dragState = { ...dragState, previewIds: current };
    }
  }

  function handleWindowPointerUp() {
    if (!dragState) return;
    const { agentId, provider, previewIds, initialIds } = dragState;
    dragState = null;
    const changed = previewIds.some((id, idx) => id !== initialIds[idx]);
    if (changed) {
      void applyOrder(agentId, provider, previewIds);
    }
  }

  /** The way to change the order without dragging. */
  function moveAccount(agentId: string, provider: string, accounts: ProviderAccountPool['accounts'], id: string, step: 1 | -1) {
    const ids = accounts.map((account) => account.id);
    const from = ids.indexOf(id);
    const to = from + step;
    if (busyKey || from < 0 || to < 0 || to >= ids.length) return;
    [ids[from], ids[to]] = [ids[to], ids[from]];
    void applyOrder(agentId, provider, ids);
  }

  function orderedAccountsFor(
    agentId: string,
    provider: string,
    accounts: ProviderAccountPool['accounts'],
  ): ProviderAccountPool['accounts'] {
    if (!dragState || dragState.agentId !== agentId || dragState.provider !== provider) {
      return accounts;
    }
    const byId = new Map(accounts.map((a) => [a.id, a]));
    return dragState.previewIds
      .map((id) => byId.get(id))
      .filter((a): a is ProviderAccountPool['accounts'][number] => Boolean(a));
  }

  $effect(() => {
    void repIdsKey;
    untrack(loadAll);
    return () => {
      loadGeneration += 1;
    };
  });

  onDestroy(() => {
    destroyed = true;
    loadGeneration += 1;
  });
</script>

<svelte:window
  onpointermove={handleWindowPointerMove}
  onpointerup={handleWindowPointerUp}
  onpointercancel={handleWindowPointerUp}
/>

<div class="flex items-start justify-between gap-3 px-1">
  <p class="text-xs leading-relaxed iris-muted">
    Hermes manages your provider accounts in a built-in credential pool (<code class="font-mono">hermes auth</code>)
    and rotates automatically if an account hits a rate limit. Choose which account is tried first
    (priority 0) without restarting your gateway.
  </p>
  <button
    type="button"
    class="iris-control shrink-0 px-3 py-1.5 text-xs disabled:opacity-50"
    disabled={hostRepresentatives.length === 0}
    aria-busy={anyLoading}
    onclick={loadAll}
  >
    Refresh
  </button>
</div>

{#if hostRepresentatives.length === 0}
  <div class="iris-card px-4 py-3.5 text-xs iris-muted">No hosts are configured yet.</div>
{:else}
  {#each hostRepresentatives as rep (rep.agentId)}
    {@const snap = snapshots[rep.agentId] ?? null}
    {@const hostErr = errors[rep.agentId] ?? null}
    {@const hostLoading = Boolean(loadingByAgent[rep.agentId])}
    <div class="iris-card space-y-3 px-4 py-3.5" data-account-host-id={rep.hostId}>
      <div class="flex items-center justify-between gap-2">
        <div class="text-[13px] font-medium iris-ink">{rep.hostName}</div>
        {#if hostLoading && snap}
          <span class="text-[11px] iris-muted">Refreshing…</span>
        {/if}
      </div>

      {#if hostErr}
        <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{hostErr}</p>
      {:else if !snap && hostLoading}
        <p class="text-xs iris-muted">Loading pooled accounts…</p>
      {:else if snap && !snap.bridgeAvailable}
        {@const connected = (hostModels[rep.agentId]?.providers ?? []).filter(
          (p) => p.authenticated === true || p.isUserDefined,
        )}
        <div class="space-y-2.5 text-xs">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <p class="iris-muted">
              Update <code class="font-mono">iris-gateway-bridge</code> on this host to switch, rename, or reorder pooled accounts here.
            </p>
            <button
              type="button"
              class="iris-control shrink-0 px-2.5 py-1 text-[11px]"
              onclick={() => copyBridgeHint(rep.hostId)}
            >
              {copiedHostId === rep.hostId ? 'Copied' : 'Copy setup note'}
            </button>
          </div>
          {#if connected.length > 0}
            <details class="iris-card-subtle rounded-lg px-3 py-2">
              <summary class="cursor-pointer select-none text-[11px] font-medium iris-muted">
                Connected providers on {rep.hostName} ({connected.length})
              </summary>
              <div class="mt-2 flex flex-wrap gap-1.5">
                {#each connected as p (p.slug)}
                  <span class="iris-badge text-[11px]">{p.name}</span>
                {/each}
              </div>
            </details>
          {/if}
        </div>
      {:else if snap}
        {@const listed = snap.providers.filter(isAccountProvider)}
        {@const keys = snap.providers.filter((p) => !isAccountProvider(p))}
        {@const outside = signInsOutsidePool(hostModels[rep.agentId], snap.providers)}
        {#if listed.length === 0 && outside.length === 0}
          {#if !hostLoading}
            <p class="text-xs iris-muted">
              No accounts are signed in on this host. Add one with
              <code class="font-mono">hermes auth add</code>.
            </p>
          {/if}
        {:else}
          <div class="space-y-4">
            {#each outside as provider (provider.slug)}
              {@const lab = describeProvider(provider.slug).icon}
              <div class="space-y-1.5" data-account-outside-pool={provider.slug}>
                <div class="flex items-center gap-2 text-xs font-medium iris-ink">
                  {#if lab}
                    <LabIcon icon={lab} />
                  {/if}
                  <span>{provider.name}</span>
                </div>
                <div class="iris-card-subtle rounded-lg px-2.5 py-2 text-xs">
                  <div class="font-medium iris-text">Signed in</div>
                  <div class="mt-0.5 text-[11px] iris-muted">
                    This login is set up on the host itself, so it can't be renamed or switched here.
                  </div>
                </div>
              </div>
            {/each}
            {#each listed as group (group.provider)}
              {@const lab = describeProvider(group.provider).icon}
              {@const hasIssues = group.accounts.some((a) => a.status !== 'ready')}
              <div class="space-y-1.5">
                <div class="flex items-center justify-between gap-2">
                  <div class="flex items-center gap-2 text-xs font-medium iris-ink">
                    {#if lab}
                      <LabIcon icon={lab} />
                    {/if}
                    <span>{group.name}</span>
                    <span class="font-mono text-[11px] iris-muted">({group.accounts.length})</span>
                  </div>
                  {#if hasIssues}
                    <button
                      type="button"
                      class="iris-control px-2.5 py-1 text-[11px] disabled:opacity-50"
                      disabled={busyKey === `${rep.agentId}:${group.provider}:reset`}
                      onclick={() => handleReset(rep.agentId, group.provider)}
                    >
                      Reset cooldowns
                    </button>
                  {/if}
                </div>

                <div class="space-y-1" data-account-pool-list>
                  {#each orderedAccountsFor(rep.agentId, group.provider, group.accounts) as account, index (account.id)}
                    {@const rowKey = `${rep.agentId}:${group.provider}:${account.id}`}
                    {@const isBusy =
                      busyKey === rowKey ||
                      busyKey === `${rowKey}:rename` ||
                      busyKey === `${rep.agentId}:${group.provider}:order`}
                    {@const isEditing = editingKey === rowKey}
                    {@const isDraggingThis =
                      dragState?.agentId === rep.agentId &&
                      dragState?.provider === group.provider &&
                      dragState?.draggedId === account.id}
                    <div
                      data-account-row-id={account.id}
                      role="listitem"
                      class="iris-card-subtle flex items-center justify-between gap-2.5 rounded-lg px-2.5 py-2 text-xs transition-all max-md:flex-wrap {isDraggingThis
                        ? 'opacity-80 ring-1 ring-indigo-400/80 shadow-md'
                        : ''}"
                    >
                      {#if viewport.compact && group.accounts.length > 1}
                        {#each [{ step: -1, label: 'Move up', sign: '↑' }, { step: 1, label: 'Move down', sign: '↓' }] as const as move (move.step)}
                          <button
                            type="button"
                            class="iris-control disabled:opacity-40 {move.step === 1 ? '-ml-1' : ''}"
                            aria-label="{move.label}: {account.label}"
                            disabled={isEditing || Boolean(busyKey) || (move.step === -1 ? index === 0 : index === group.accounts.length - 1)}
                            onclick={() => moveAccount(rep.agentId, group.provider, group.accounts, account.id, move.step)}
                          >
                            {move.sign}
                          </button>
                        {/each}
                      {:else if group.accounts.length > 1}
                      <button
                        type="button"
                        class="cursor-grab touch-none select-none rounded px-1 py-1 text-sm leading-none iris-muted hover:iris-text active:cursor-grabbing disabled:opacity-40"
                        title="Drag to reorder priority"
                        aria-label="Drag to reorder priority"
                        disabled={isEditing || Boolean(busyKey)}
                        onpointerdown={(e) =>
                          startPointerDrag(e, rep.agentId, group.provider, group.accounts, account.id)}
                      >
                        ⋮⋮
                      </button>
                      {/if}
                      <div class="min-w-0 flex-1">
                        {#if isEditing}
                          <input
                            type="text"
                            class="iris-input w-full max-w-xs px-2 py-1 text-xs"
                            bind:value={editingLabel}
                            disabled={isBusy}
                            aria-label="Account name"
                            onkeydown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void saveRename(rep.agentId, group.provider, account.id);
                              } else if (e.key === 'Escape') {
                                e.preventDefault();
                                cancelRename();
                              }
                            }}
                          />
                        {:else}
                          <div class="truncate font-medium iris-text max-md:whitespace-normal max-md:[overflow-wrap:anywhere]">{account.label}</div>
                        {/if}
                        <div class="mt-0.5 text-[11px] iris-muted">
                          Priority {account.priority}
                          {#if account.status !== 'ready'}
                            · <span class="text-amber-300">{accountStatusText(account)}</span>
                          {/if}
                        </div>
                      </div>
                      <div class="flex shrink-0 items-center gap-1.5 max-md:w-full max-md:justify-end">
                        {#if isEditing}
                          <button
                            type="button"
                            class="iris-btn-primary px-2.5 py-1 text-[11px] disabled:opacity-50"
                            disabled={isBusy || !editingLabel.trim()}
                            onclick={() => saveRename(rep.agentId, group.provider, account.id)}
                          >
                            {isBusy ? 'Saving…' : 'Save'}
                          </button>
                          <button
                            type="button"
                            class="iris-control px-2 py-1 text-[11px] disabled:opacity-50"
                            disabled={isBusy}
                            onclick={cancelRename}
                          >
                            Cancel
                          </button>
                        {:else}
                          <button
                            type="button"
                            class="iris-control px-2 py-1 text-[11px] disabled:opacity-50"
                            disabled={Boolean(busyKey)}
                            onclick={() =>
                              startRename(rep.agentId, group.provider, account.id, account.label)}
                          >
                            Rename
                          </button>
                          {#if account.active && !isSignedOut(account)}
                            <span class="rounded-md bg-emerald-500/20 px-2.5 py-1 text-[11px] font-medium text-emerald-300">
                              Active
                            </span>
                          {:else}
                            <button
                              type="button"
                              class="iris-control px-2.5 py-1 text-[11px] disabled:opacity-50"
                              disabled={Boolean(busyKey) || isSignedOut(account)}
                              onclick={() => handlePromote(rep.agentId, group.provider, account.id)}
                            >
                              {isBusy ? 'Switching…' : 'Use now'}
                            </button>
                          {/if}
                        {/if}
                      </div>
                    </div>
                  {/each}
                </div>
              </div>
            {/each}
          </div>
        {/if}

        {#if keys.length > 0}
          <details class="iris-card-subtle rounded-lg px-3 py-2 text-xs">
            <summary class="cursor-pointer select-none text-[11px] font-medium iris-muted">
              API keys ({keys.length})
            </summary>
            <div class="mt-2 space-y-1">
              {#each keys as group (group.provider)}
                {@const lab = describeProvider(group.provider).icon}
                {@const account = group.accounts[0]}
                <div class="flex items-center justify-between gap-3 py-1">
                  <div class="flex min-w-0 items-center gap-2">
                    {#if lab}
                      <LabIcon icon={lab} />
                    {/if}
                    <span class="font-medium iris-text">{group.name}</span>
                  </div>
                  <div class="flex min-w-0 items-center gap-2 text-[11px] iris-muted">
                    <span class="truncate font-mono">{account.label}</span>
                    {#if account.status !== 'ready'}
                      <span class="text-amber-300">· {accountStatusText(account)}</span>
                    {/if}
                  </div>
                </div>
              {/each}
            </div>
          </details>
        {/if}
      {/if}
    </div>
  {/each}
{/if}
