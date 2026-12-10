<script lang="ts">
  import { onMount } from 'svelte';
  import {
    getAccountPool,
    getModelOptions,
    renameAccountPoolCredential,
    reorderAccountPoolCredentials,
    resetAccountPoolCooldowns,
    setAccountPoolPriority,
  } from '../../ipc';
  import { describeProvider } from '../../modelDisplay';
  import type { AccountPoolSnapshot, ModelOptionsResponse, ProviderAccountPool } from '../../types';
  import LabIcon from '../../components/LabIcon.svelte';
  import type { SettingsSectionProps } from '../types';

  let { config }: SettingsSectionProps = $props();

  let loading = $state(false);
  let snapshots = $state<AccountPoolSnapshot[]>([]);
  let fallbackModels = $state<Record<string, ModelOptionsResponse>>({});
  let errors = $state<Record<string, string>>({});
  let busyKey = $state<string | null>(null);
  let copiedHostId = $state<string | null>(null);
  let editingKey = $state<string | null>(null);
  let editingLabel = $state('');
  let dragging = $state<{ agentId: string; provider: string; id: string } | null>(null);
  let dragOverId = $state<string | null>(null);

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

  async function loadAll() {
    loading = true;
    const nextSnapshots: AccountPoolSnapshot[] = [];
    const nextFallback: Record<string, ModelOptionsResponse> = {};
    const nextErrors: Record<string, string> = {};
    await Promise.all(
      hostRepresentatives.map(async (rep) => {
        try {
          const snap = await getAccountPool(rep.agentId);
          nextSnapshots.push(snap);
          if (!snap.bridgeAvailable) {
            const opts = await getModelOptions(rep.agentId).catch(() => null);
            if (opts) nextFallback[rep.agentId] = opts;
          }
        } catch (err) {
          nextErrors[rep.agentId] = err instanceof Error ? err.message : String(err);
        }
      }),
    );
    snapshots = nextSnapshots;
    fallbackModels = nextFallback;
    errors = nextErrors;
    loading = false;
  }

  async function copyBridgeHint(hostId: string) {
    try {
      await navigator.clipboard.writeText(
        'Copy plugins/iris-gateway-bridge/ into ~/.hermes/plugins/iris-gateway-bridge/ on this host and run: hermes gateway restart',
      );
      copiedHostId = hostId;
      setTimeout(() => {
        if (copiedHostId === hostId) copiedHostId = null;
      }, 2000);
    } catch {
      // Non-fatal clipboard refusal
    }
  }

  function updateHostProvider(agentId: string, updated: ProviderAccountPool) {
    snapshots = snapshots.map((s) =>
      s.agentId === agentId
        ? {
            ...s,
            providers: s.providers.map((p) =>
              p.provider === updated.provider ? updated : p,
            ),
          }
        : s,
    );
  }

  async function handlePromote(agentId: string, provider: string, credentialId: string) {
    const key = `${agentId}:${provider}:${credentialId}`;
    busyKey = key;
    try {
      const updated = await setAccountPoolPriority(provider, credentialId, agentId);
      updateHostProvider(agentId, updated);
    } catch (err) {
      errors = { ...errors, [agentId]: err instanceof Error ? err.message : String(err) };
    } finally {
      busyKey = null;
    }
  }

  async function handleReset(agentId: string, provider: string) {
    const key = `${agentId}:${provider}:reset`;
    busyKey = key;
    try {
      const updated = await resetAccountPoolCooldowns(provider, agentId);
      updateHostProvider(agentId, updated);
    } catch (err) {
      errors = { ...errors, [agentId]: err instanceof Error ? err.message : String(err) };
    } finally {
      busyKey = null;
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
      updateHostProvider(agentId, updated);
      editingKey = null;
      editingLabel = '';
    } catch (err) {
      errors = { ...errors, [agentId]: err instanceof Error ? err.message : String(err) };
    } finally {
      busyKey = null;
    }
  }

  async function applyOrder(agentId: string, provider: string, orderedIds: string[]) {
    busyKey = `${agentId}:${provider}:order`;
    try {
      const updated = await reorderAccountPoolCredentials(provider, orderedIds, agentId);
      updateHostProvider(agentId, updated);
    } catch (err) {
      errors = { ...errors, [agentId]: err instanceof Error ? err.message : String(err) };
    } finally {
      busyKey = null;
    }
  }

  async function handleDrop(
    agentId: string,
    provider: string,
    accounts: ProviderAccountPool['accounts'],
    targetId: string,
  ) {
    const src = dragging;
    dragging = null;
    dragOverId = null;
    if (!src || src.agentId !== agentId || src.provider !== provider || src.id === targetId) return;
    const ids = accounts.map((a) => a.id);
    const fromIdx = ids.indexOf(src.id);
    const toIdx = ids.indexOf(targetId);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
    ids.splice(fromIdx, 1);
    ids.splice(toIdx, 0, src.id);
    await applyOrder(agentId, provider, ids);
  }

  async function moveAccount(
    agentId: string,
    provider: string,
    accounts: ProviderAccountPool['accounts'],
    index: number,
    delta: -1 | 1,
  ) {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= accounts.length) return;
    const ids = accounts.map((a) => a.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(nextIdx, 0, moved);
    await applyOrder(agentId, provider, ids);
  }

  onMount(() => {
    void loadAll();
  });
</script>

<div class="flex items-start justify-between gap-3 px-1">
  <p class="text-xs leading-relaxed iris-muted">
    Hermes manages your provider accounts in a built-in credential pool (<code class="font-mono">hermes auth</code>)
    and rotates automatically if an account hits a rate limit. Choose which account is tried first
    (priority 0) without restarting your gateway.
  </p>
  <button
    type="button"
    class="iris-control shrink-0 px-3 py-1.5 text-xs disabled:opacity-50"
    disabled={loading}
    onclick={loadAll}
  >
    {loading ? 'Refreshing…' : 'Refresh'}
  </button>
</div>

{#if hostRepresentatives.length === 0}
  <div class="iris-card px-4 py-3.5 text-xs iris-muted">No hosts are configured yet.</div>
{:else}
  {#each hostRepresentatives as rep (rep.agentId)}
    {@const snap = snapshots.find((s) => s.agentId === rep.agentId) ?? null}
    {@const hostErr = errors[rep.agentId] ?? null}
    <div class="iris-card space-y-3 px-4 py-3.5">
      <div class="text-[13px] font-medium iris-ink">{rep.hostName}</div>

      {#if hostErr}
        <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{hostErr}</p>
      {:else if !snap && loading}
        <p class="text-xs iris-muted">Loading pooled accounts…</p>
      {:else if snap && !snap.bridgeAvailable}
        {@const connected = (fallbackModels[rep.agentId]?.providers ?? []).filter(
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
        {@const multi = snap.providers.filter((p) => p.accounts.length > 1)}
        {@const single = snap.providers.filter((p) => p.accounts.length === 1)}
        {#if multi.length === 0}
          <p class="text-xs iris-muted">
            No providers with multiple pooled accounts on this host yet. Add another login with
            <code class="font-mono">hermes auth add</code>.
          </p>
        {:else}
          <div class="space-y-4">
            {#each multi as group (group.provider)}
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

                <div class="space-y-1">
                  {#each group.accounts as account, idx (account.id)}
                    {@const rowKey = `${rep.agentId}:${group.provider}:${account.id}`}
                    {@const isBusy =
                      busyKey === rowKey ||
                      busyKey === `${rowKey}:rename` ||
                      busyKey === `${rep.agentId}:${group.provider}:order`}
                    {@const isEditing = editingKey === rowKey}
                    {@const isDragOver =
                      dragOverId === account.id &&
                      dragging?.agentId === rep.agentId &&
                      dragging?.provider === group.provider &&
                      dragging?.id !== account.id}
                    <div
                      draggable={!isEditing && !busyKey}
                      role="listitem"
                      ondragstart={(e) => {
                        dragging = { agentId: rep.agentId, provider: group.provider, id: account.id };
                        if (e.dataTransfer) {
                          e.dataTransfer.effectAllowed = 'move';
                          e.dataTransfer.setData('text/plain', account.id);
                        }
                      }}
                      ondragover={(e) => {
                        if (
                          dragging &&
                          dragging.agentId === rep.agentId &&
                          dragging.provider === group.provider
                        ) {
                          e.preventDefault();
                          dragOverId = account.id;
                        }
                      }}
                      ondragleave={() => {
                        if (dragOverId === account.id) dragOverId = null;
                      }}
                      ondrop={(e) => {
                        e.preventDefault();
                        void handleDrop(rep.agentId, group.provider, group.accounts, account.id);
                      }}
                      ondragend={() => {
                        dragging = null;
                        dragOverId = null;
                      }}
                      class="iris-card-subtle flex items-center justify-between gap-2.5 rounded-lg px-2.5 py-2 text-xs transition-colors {isDragOver
                        ? 'ring-1 ring-indigo-400/70'
                        : ''}"
                    >
                      <span
                        class="cursor-grab select-none px-0.5 text-sm leading-none iris-muted active:cursor-grabbing"
                        title="Drag to reorder priority"
                        aria-hidden="true"
                      >
                        ⋮⋮
                      </span>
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
                          <div class="truncate font-medium iris-text">{account.label}</div>
                        {/if}
                        <div class="mt-0.5 text-[11px] iris-muted">
                          Priority {account.priority}
                          {#if account.status !== 'ready'}
                            · <span class="text-amber-300">{account.statusDetail ?? account.status}</span>
                          {/if}
                        </div>
                      </div>
                      <div class="flex shrink-0 items-center gap-1.5">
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
                            class="iris-control px-1.5 py-1 text-[11px] disabled:opacity-35"
                            disabled={Boolean(busyKey) || idx === 0}
                            title="Move up"
                            aria-label="Move up"
                            onclick={() => moveAccount(rep.agentId, group.provider, group.accounts, idx, -1)}
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            class="iris-control px-1.5 py-1 text-[11px] disabled:opacity-35"
                            disabled={Boolean(busyKey) || idx === group.accounts.length - 1}
                            title="Move down"
                            aria-label="Move down"
                            onclick={() => moveAccount(rep.agentId, group.provider, group.accounts, idx, 1)}
                          >
                            ↓
                          </button>
                          <button
                            type="button"
                            class="iris-control px-2 py-1 text-[11px] disabled:opacity-50"
                            disabled={Boolean(busyKey)}
                            onclick={() =>
                              startRename(rep.agentId, group.provider, account.id, account.label)}
                          >
                            Rename
                          </button>
                          {#if account.active}
                            <span class="rounded-md bg-emerald-500/20 px-2.5 py-1 text-[11px] font-medium text-emerald-300">
                              Active
                            </span>
                          {:else}
                            <button
                              type="button"
                              class="iris-control px-2.5 py-1 text-[11px] disabled:opacity-50"
                              disabled={Boolean(busyKey)}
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

        {#if single.length > 0}
          <details class="iris-card-subtle rounded-lg px-3 py-2 text-xs">
            <summary class="cursor-pointer select-none text-[11px] font-medium iris-muted">
              Single-account providers ({single.length})
            </summary>
            <div class="mt-2 space-y-1">
              {#each single as group (group.provider)}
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
                      <span class="text-amber-300">· {account.statusDetail ?? account.status}</span>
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
