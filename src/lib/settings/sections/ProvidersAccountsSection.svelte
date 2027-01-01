<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import {
    getAccountPool,
    getModelOptions,
    getProviderAuth,
    refreshModelOptions,
    renameAccountPoolCredential,
    reorderAccountPoolCredentials,
    resetAccountPoolCooldowns,
    setAccountPoolPriority,
  } from '../../ipc';
  import type {
    AccountPoolSnapshot,
    ModelOptionsResponse,
    ProviderAccountPool,
    ProviderAuthSnapshot,
  } from '../../types';
  import ChoiceGroup from '../ChoiceGroup.svelte';
  import SettingGroup from '../SettingGroup.svelte';
  import CustomEndpoints from '../providers/CustomEndpoints.svelte';
  import ProviderRow from '../providers/ProviderRow.svelte';
  import { joinProviderAccounts } from '../providerAccounts';
  import { defaultAgentForHost } from '../providerAuth';
  import { settingsFocus } from '../settingsFocus.svelte';
  import type { SettingsSectionProps } from '../types';

  /**
   * Settings → Providers & accounts: one page per gateway (with an agent-profile picker when
   * a gateway has several profiles), grouping Signed in (providers with their pooled accounts
   * beneath), Local and custom (each endpoint once), and Not signed in.
   */
  let { config }: SettingsSectionProps = $props();

  const hosts = $derived(config.hosts ?? []);
  const agents = $derived(config.agents ?? []);

  let selectedHostId = $state('');
  let agentByHost = $state<Record<string, string>>({});

  // Cached per agentId so switching gateways or profiles stays responsive without mixing data.
  let optionsByAgent = $state<Record<string, ModelOptionsResponse>>({});
  let authByAgent = $state<Record<string, ProviderAuthSnapshot>>({});
  let poolByAgent = $state<Record<string, AccountPoolSnapshot>>({});
  let loadedAtByAgent = $state<Record<string, number>>({});
  let loadingByAgent = $state<Record<string, boolean>>({});
  let refreshingByAgent = $state<Record<string, boolean>>({});
  let errorByAgent = $state<Record<string, string>>({});
  let authErrorByAgent = $state<Record<string, string>>({});
  let poolErrorByAgent = $state<Record<string, string>>({});

  let accountBusyKey = $state<string | null>(null);
  let copiedBridgeHostId = $state<string | null>(null);
  let endpointsRefreshToken = $state(0);

  let destroyed = false;
  const loadSeqByAgent = new Map<string, number>();

  const activeHost = $derived(hosts.find((h) => h.id === selectedHostId) ?? hosts[0] ?? null);
  const hostAgents = $derived(
    activeHost ? agents.filter((a) => a.hostId === activeHost.id) : [],
  );
  const activeAgent = $derived.by(() => {
    if (!activeHost) return null;
    const chosenId = agentByHost[activeHost.id];
    const match = chosenId ? hostAgents.find((a) => a.id === chosenId) : null;
    return match ?? defaultAgentForHost(hostAgents, activeHost.id);
  });

  const activeAgentId = $derived(activeAgent?.id ?? null);
  const activeProfile = $derived((activeAgent?.profile ?? '').trim() || null);
  const activeOptions = $derived(activeAgentId ? (optionsByAgent[activeAgentId] ?? null) : null);
  const activeAuth = $derived(activeAgentId ? (authByAgent[activeAgentId] ?? null) : null);
  const activePool = $derived(activeAgentId ? (poolByAgent[activeAgentId] ?? null) : null);
  const activeLoading = $derived(activeAgentId ? Boolean(loadingByAgent[activeAgentId]) : false);
  const activeRefreshing = $derived(activeAgentId ? Boolean(refreshingByAgent[activeAgentId]) : false);
  const activeError = $derived(activeAgentId ? (errorByAgent[activeAgentId] ?? null) : null);
  const activeAuthError = $derived(activeAgentId ? (authErrorByAgent[activeAgentId] ?? null) : null);
  const activePoolError = $derived(activeAgentId ? (poolErrorByAgent[activeAgentId] ?? null) : null);

  const groups = $derived.by(() => {
    if (!activeOptions && !activePool) return null;
    return joinProviderAccounts(
      activeOptions,
      activeAuth,
      activePool?.bridgeAvailable ? activePool.providers : [],
      {
        profile: activeProfile,
        now: (activeAgentId ? loadedAtByAgent[activeAgentId] : null) ?? Date.now(),
      },
    );
  });

  const bridgeMissing = $derived(
    Boolean(
      (activeAuth && !activeAuth.bridgeAvailable) ||
        (activePool && !activePool.bridgeAvailable),
    ),
  );

  const gatewayChoices = $derived(
    hosts.map((host) => ({
      value: host.id,
      label: host.name,
    })),
  );

  function messageOf(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  function clearKey<T>(record: Record<string, T>, key: string): Record<string, T> {
    if (!(key in record)) return record;
    const { [key]: _removed, ...rest } = record;
    return rest;
  }

  function isCurrent(target: string, seq: number): boolean {
    return !destroyed && loadSeqByAgent.get(target) === seq && agents.some((a) => a.id === target);
  }

  async function loadAgent(target: string, deep = false) {
    const seq = (loadSeqByAgent.get(target) ?? 0) + 1;
    loadSeqByAgent.set(target, seq);

    if (deep) {
      refreshingByAgent = { ...refreshingByAgent, [target]: true };
    } else {
      loadingByAgent = { ...loadingByAgent, [target]: true };
    }
    errorByAgent = clearKey(errorByAgent, target);
    authErrorByAgent = clearKey(authErrorByAgent, target);
    poolErrorByAgent = clearKey(poolErrorByAgent, target);

    const [optionsResult, authResult, poolResult] = await Promise.allSettled([
      deep ? refreshModelOptions(target) : getModelOptions(target),
      getProviderAuth(target),
      getAccountPool(target),
    ]);

    if (!isCurrent(target, seq)) return;

    if (optionsResult.status === 'fulfilled') {
      optionsByAgent = { ...optionsByAgent, [target]: optionsResult.value };
    } else {
      if (!deep) optionsByAgent = clearKey(optionsByAgent, target);
      errorByAgent = { ...errorByAgent, [target]: messageOf(optionsResult.reason) };
    }

    if (authResult.status === 'fulfilled') {
      authByAgent = { ...authByAgent, [target]: authResult.value };
    } else {
      authByAgent = clearKey(authByAgent, target);
      if (optionsResult.status === 'fulfilled') {
        authErrorByAgent = { ...authErrorByAgent, [target]: messageOf(authResult.reason) };
      }
    }

    if (poolResult.status === 'fulfilled') {
      poolByAgent = { ...poolByAgent, [target]: poolResult.value };
    } else {
      poolByAgent = clearKey(poolByAgent, target);
      if (optionsResult.status === 'fulfilled') {
        poolErrorByAgent = { ...poolErrorByAgent, [target]: messageOf(poolResult.reason) };
      }
    }

    loadedAtByAgent = { ...loadedAtByAgent, [target]: Date.now() };
    loadingByAgent = clearKey(loadingByAgent, target);
    refreshingByAgent = clearKey(refreshingByAgent, target);
  }

  function handleGatewayChange(hostId: string) {
    selectedHostId = hostId;
  }

  function handleProfileChange(agentId: string) {
    if (!activeHost) return;
    agentByHost = { ...agentByHost, [activeHost.id]: agentId };
  }

  function handleRefresh() {
    if (!activeAgentId) return;
    endpointsRefreshToken += 1;
    void loadAgent(activeAgentId, true);
  }

  async function copyBridgeHint(hostId: string) {
    try {
      await navigator.clipboard.writeText(
        'Download iris-gateway-bridge.tar.gz from https://github.com/SmelterLabs/iris/releases/latest, extract it into ~/.hermes/plugins/iris-gateway-bridge/ on this gateway, then run: hermes plugins enable iris-gateway-bridge && hermes gateway restart',
      );
      if (destroyed) return;
      copiedBridgeHostId = hostId;
      setTimeout(() => {
        if (!destroyed && copiedBridgeHostId === hostId) copiedBridgeHostId = null;
      }, 2000);
    } catch {
      // Non-fatal clipboard refusal
    }
  }

  function updateProviderPool(target: string, updated: ProviderAccountPool) {
    const existing = poolByAgent[target];
    if (!existing) return;
    const found = existing.providers.some((p) => p.provider === updated.provider);
    poolByAgent = {
      ...poolByAgent,
      [target]: {
        ...existing,
        providers: found
          ? existing.providers.map((p) => (p.provider === updated.provider ? updated : p))
          : [...existing.providers, updated],
      },
    };
  }

  async function handlePromote(target: string, provider: string, credentialId: string) {
    const key = `${target}:${provider}:${credentialId}`;
    accountBusyKey = key;
    try {
      const updated = await setAccountPoolPriority(provider, credentialId, target);
      if (destroyed) return;
      updateProviderPool(target, updated);
      poolErrorByAgent = clearKey(poolErrorByAgent, target);
    } catch (err) {
      if (destroyed) return;
      poolErrorByAgent = { ...poolErrorByAgent, [target]: messageOf(err) };
    } finally {
      if (!destroyed) accountBusyKey = null;
    }
  }

  async function handleResetCooldowns(target: string, provider: string) {
    const key = `${target}:${provider}:reset`;
    accountBusyKey = key;
    try {
      const updated = await resetAccountPoolCooldowns(provider, target);
      if (destroyed) return;
      updateProviderPool(target, updated);
      poolErrorByAgent = clearKey(poolErrorByAgent, target);
    } catch (err) {
      if (destroyed) return;
      poolErrorByAgent = { ...poolErrorByAgent, [target]: messageOf(err) };
    } finally {
      if (!destroyed) accountBusyKey = null;
    }
  }

  async function handleRename(target: string, provider: string, credentialId: string, label: string): Promise<boolean> {
    const key = `${target}:${provider}:${credentialId}:rename`;
    accountBusyKey = key;
    try {
      const updated = await renameAccountPoolCredential(provider, credentialId, label, target);
      if (destroyed) return false;
      updateProviderPool(target, updated);
      poolErrorByAgent = clearKey(poolErrorByAgent, target);
      return true;
    } catch (err) {
      if (destroyed) return false;
      poolErrorByAgent = { ...poolErrorByAgent, [target]: messageOf(err) };
      return false;
    } finally {
      if (!destroyed) accountBusyKey = null;
    }
  }

  async function handleReorder(target: string, provider: string, orderedIds: string[]) {
    const key = `${target}:${provider}:order`;
    accountBusyKey = key;
    try {
      const updated = await reorderAccountPoolCredentials(provider, orderedIds, target);
      if (destroyed) return;
      updateProviderPool(target, updated);
      poolErrorByAgent = clearKey(poolErrorByAgent, target);
    } catch (err) {
      if (destroyed) return;
      poolErrorByAgent = { ...poolErrorByAgent, [target]: messageOf(err) };
    } finally {
      if (!destroyed) accountBusyKey = null;
    }
  }

  // Apply one-shot host/agent focus requests (for example from the readiness checklist or model picker).
  $effect(() => {
    const focus = settingsFocus.providersTarget;
    if (!focus) return;
    if (!hosts.some((h) => h.id === focus.hostId)) return;
    untrack(() => {
      const target = settingsFocus.takeProviders();
      if (!target) return;
      selectedHostId = target.hostId;
      if (target.agentId && agents.some((a) => a.id === target.agentId && a.hostId === target.hostId)) {
        agentByHost = { ...agentByHost, [target.hostId]: target.agentId };
      }
    });
  });

  // Keep selectedHostId valid as the configured gateway list changes.
  $effect(() => {
    const list = hosts;
    if (list.length === 0) {
      if (selectedHostId) selectedHostId = '';
      return;
    }
    if (!list.some((h) => h.id === selectedHostId)) {
      selectedHostId = list[0].id;
    }
  });

  // Load the active gateway/profile whenever it changes and has not yet been fetched.
  $effect(() => {
    const target = activeAgentId;
    if (!target) return;
    untrack(() => {
      if (!optionsByAgent[target] && !loadingByAgent[target] && !errorByAgent[target]) {
        void loadAgent(target, false);
      }
    });
  });

  onDestroy(() => {
    destroyed = true;
    loadSeqByAgent.clear();
  });
</script>

{#if hosts.length === 0}
  <SettingGroup label="Providers & accounts">
    <p class="px-4 py-3.5 text-xs iris-muted">No gateways are configured yet.</p>
  </SettingGroup>
{:else if activeHost}
  <div class="flex flex-wrap items-center gap-2.5" data-providers-toolbar>
    {#if hosts.length > 1}
      <div data-providers-gateway-tabs>
        <ChoiceGroup
          label="Gateway"
          value={activeHost.id}
          choices={gatewayChoices}
          onChange={handleGatewayChange}
        />
      </div>
    {/if}

    {#if hostAgents.length > 1 && activeAgent}
      <label class="sr-only" for="providers-profile-{activeHost.id}">
        Agent profile on {activeHost.name}
      </label>
      <select
        id="providers-profile-{activeHost.id}"
        class="iris-control px-2.5 py-1.5 text-xs"
        value={activeAgent.id}
        disabled={activeLoading || activeRefreshing}
        title="Each agent profile on a gateway has its own provider sign-ins"
        data-providers-profile-select
        onchange={(e) => handleProfileChange(e.currentTarget.value)}
      >
        {#each hostAgents as a (a.id)}
          <option value={a.id}>{a.name}{(a.profile ?? '').trim() ? ` (${a.profile})` : ''}</option>
        {/each}
      </select>
    {/if}

    <button
      type="button"
      class="iris-control ml-auto px-3 py-1.5 text-xs disabled:opacity-50"
      disabled={!activeAgent}
      aria-busy={activeLoading || activeRefreshing}
      title="Ask the gateway to re-check every provider, account and endpoint"
      onclick={handleRefresh}
    >
      {activeRefreshing ? 'Refreshing…' : 'Refresh'}
    </button>
  </div>

  {#if !activeAgent}
    <SettingGroup label={activeHost.name}>
      <p class="px-4 py-3.5 text-xs iris-muted">No agent uses {activeHost.name}.</p>
    </SettingGroup>
  {:else}
    <div class="space-y-6" data-providers-host={activeHost.id} data-providers-agent={activeAgent.id}>
      {#if activeError}
        <div class="space-y-2">
          <p class="iris-tint-err select-text rounded-lg px-3.5 py-2.5 text-xs" role="alert">
            {activeOptions ? 'Refresh failed; showing the last list. ' : `${activeHost.name} did not answer. `}{activeError}
          </p>
          {#if !activeOptions}
            <button
              type="button"
              class="iris-control px-3 py-1.5 text-xs"
              disabled={activeLoading}
              onclick={() => void loadAgent(activeAgent.id, false)}
            >
              {activeLoading ? 'Trying…' : 'Try again'}
            </button>
          {/if}
        </div>
      {/if}

      {#if activePoolError}
        <p class="iris-tint-err select-text rounded-lg px-3.5 py-2.5 text-xs" role="alert">
          {activePoolError}
        </p>
      {/if}

      {#if bridgeMissing}
        <div
          class="iris-card-subtle flex flex-wrap items-center justify-between gap-2.5 rounded-xl px-4 py-3 text-xs"
          data-providers-bridge-notice
        >
          <p class="min-w-0 flex-1 leading-relaxed iris-muted">
            Install or update <code class="font-mono iris-ink">iris-gateway-bridge</code> on {activeHost.name} to
            sign in, switch or reorder accounts, and manage custom endpoints from Iris.
          </p>
          <button
            type="button"
            class="iris-control shrink-0 px-2.5 py-1 text-xs"
            onclick={() => void copyBridgeHint(activeHost.id)}
          >
            {copiedBridgeHostId === activeHost.id ? 'Copied' : 'Copy setup note'}
          </button>
        </div>
      {:else if activeAuthError}
        <p class="select-text px-1 text-xs leading-relaxed iris-muted">
          Sign-in details could not be read ({activeAuthError}). Showing only what the model list reports.
        </p>
      {:else if activeAuth && (!activeAuth.deviceLogin || !activeAuth.apiKeyWrite)}
        <p class="px-1 text-xs leading-relaxed iris-muted">
          {`This gateway's Hermes version does not support ${
            !activeAuth.deviceLogin && !activeAuth.apiKeyWrite
              ? 'signing in or storing API keys'
              : !activeAuth.deviceLogin
                ? 'one-time-code sign-in'
                : 'storing API keys'
          } from Iris. Affected providers show the terminal command instead.`}
        </p>
      {/if}

      {#if !groups && activeLoading}
        <SettingGroup title="Signed in">
          <p class="px-4 py-3.5 text-xs iris-muted">Asking {activeHost.name}…</p>
        </SettingGroup>
      {:else if groups}
        <SettingGroup title="Signed in" data-providers-signed-in>
          {#if groups.signedIn.length === 0}
            <p class="px-4 py-3.5 text-xs iris-muted">
              No providers are signed in on {activeHost.name} yet.
            </p>
          {:else}
            {#each groups.signedIn as item (item.view.id)}
              <ProviderRow
                view={item.view}
                agentId={activeAgent.id}
                gatewayName={activeHost.name}
                profile={activeProfile}
                pool={item.pool}
                showAccounts={item.showAccounts}
                outsidePool={item.outsidePool}
                {accountBusyKey}
                onRecheck={() => loadAgent(activeAgent.id, false)}
                onPromoteAccount={(provider, credId) => handlePromote(activeAgent.id, provider, credId)}
                onResetCooldowns={(provider) => handleResetCooldowns(activeAgent.id, provider)}
                onRenameAccount={(provider, credId, label) => handleRename(activeAgent.id, provider, credId, label)}
                onReorderAccounts={(provider, ids) => handleReorder(activeAgent.id, provider, ids)}
              />
            {/each}
          {/if}
        </SettingGroup>

        {#key activeAgent.id}
          <CustomEndpoints
            agentId={activeAgent.id}
            catalogProviders={groups.customCatalog}
            refreshToken={endpointsRefreshToken}
            onChanged={async (target) => {
              const seq = target === activeAgentId ? (loadSeqByAgent.get(target) ?? 0) + 1 : null;
              if (seq !== null) {
                loadSeqByAgent.set(target, seq);
                loadingByAgent = clearKey(loadingByAgent, target);
                refreshingByAgent = { ...refreshingByAgent, [target]: true };
              }
              try {
                const updated = await refreshModelOptions(target);
                if (seq !== null && isCurrent(target, seq)) {
                  optionsByAgent = { ...optionsByAgent, [target]: updated };
                }
                window.dispatchEvent(
                  new CustomEvent('iris-endpoints-changed', {
                    detail: { agentId: target, options: updated },
                  }),
                );
              } catch {
                window.dispatchEvent(
                  new CustomEvent('iris-endpoints-changed', {
                    detail: { agentId: target, options: null },
                  }),
                );
                throw new Error(
                  'Endpoint saved. The model list could not be refreshed; use Refresh to try again.',
                );
              } finally {
                if (seq !== null && isCurrent(target, seq)) {
                  refreshingByAgent = clearKey(refreshingByAgent, target);
                }
              }
            }}
          />
        {/key}

        {#if groups.notSignedIn.length > 0}
          <SettingGroup title="Not signed in" data-providers-not-signed-in>
            {#each groups.notSignedIn as item (item.view.id)}
              <ProviderRow
                view={item.view}
                agentId={activeAgent.id}
                gatewayName={activeHost.name}
                profile={activeProfile}
                onRecheck={() => loadAgent(activeAgent.id, false)}
              />
            {/each}
          </SettingGroup>
        {/if}
      {/if}
    </div>
  {/if}
{/if}
