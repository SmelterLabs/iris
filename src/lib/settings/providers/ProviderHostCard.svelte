<script lang="ts">
  import { onMount } from 'svelte';
  import { getModelOptions, getProviderAuth, refreshModelOptions } from '../../ipc';
  import type {
    AgentConfig,
    HostConfig,
    ModelOptionsResponse,
    ProviderAuthSnapshot,
  } from '../../types';
  import {
    buildProviderViews,
    defaultAgentForHost,
    isProminent,
    summarizeProviders,
  } from '../providerAuth';
  import ProviderRow from './ProviderRow.svelte';
  import CustomEndpoints from './CustomEndpoints.svelte';

  /**
   * Providers of one host. Loads once when shown and again only when asked (Refresh, Re-check,
   * or after a sign-in); there is no timer here.
   */
  interface Props {
    host: HostConfig;
    /** Agents configured on this host; each is a Hermes profile with its own sign-ins. */
    agents: AgentConfig[];
  }

  let { host, agents }: Props = $props();

  let agentId = $state('');
  let options = $state<ModelOptionsResponse | null>(null);
  let auth = $state<ProviderAuthSnapshot | null>(null);
  let loading = $state(false);
  let refreshing = $state(false);
  let error = $state<string | null>(null);
  let authError = $state<string | null>(null);
  let loadedAt = $state<number | null>(null);
  let showSignedOut = $state(false);
  let requestSeq = 0;

  const agent = $derived(agents.find((a) => a.id === agentId) ?? null);
  const profile = $derived((agent?.profile ?? '').trim() || null);
  const views = $derived(
    options ? buildProviderViews(options, auth, { profile, now: loadedAt ?? Date.now() }) : [],
  );
  const summary = $derived(summarizeProviders(views));
  const prominent = $derived(views.filter(isProminent));
  const signedOut = $derived(views.filter((view) => !isProminent(view)));

  function messageOf(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  /** `deep` asks the gateway to re-probe every provider catalog, which is slower. */
  async function load(deep = false) {
    if (!agentId) return;
    const seq = ++requestSeq;
    const target = agentId;
    if (deep) refreshing = true;
    else loading = true;
    error = null;
    authError = null;
    const [optionsResult, authResult] = await Promise.allSettled([
      deep ? refreshModelOptions(target) : getModelOptions(target),
      getProviderAuth(target),
    ]);
    if (seq !== requestSeq) return;
    if (optionsResult.status === 'fulfilled') {
      options = optionsResult.value;
    } else {
      // Keep the last good list on a failed refresh, but say that it failed.
      if (!deep) options = null;
      error = messageOf(optionsResult.reason);
    }
    if (authResult.status === 'fulfilled') {
      auth = authResult.value;
    } else {
      auth = null;
      if (optionsResult.status === 'fulfilled') authError = messageOf(authResult.reason);
    }
    loadedAt = Date.now();
    loading = false;
    refreshing = false;
  }

  function handleProfileChange(next: string) {
    agentId = next;
    options = null;
    auth = null;
    showSignedOut = false;
    void load();
  }

  onMount(() => {
    agentId = defaultAgentForHost(agents, host.id)?.id ?? '';
    void load();
  });
</script>

<section class="iris-card overflow-hidden" aria-label="Providers on {host.name}">
  <header class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
    <div class="min-w-0">
      <h2 class="truncate text-[13px] font-medium iris-ink">{host.name}</h2>
      <p class="truncate text-[11px] iris-muted">
        {#if !agent}
          No agent uses this host.
        {:else if loading && !options}
          Asking the gateway…
        {:else if options}
          {summary.signedIn} of {summary.total} providers signed in{summary.attention > 0
            ? ` · ${summary.attention} need attention`
            : ''}
        {:else}
          Not loaded
        {/if}
      </p>
    </div>
    <div class="flex shrink-0 flex-wrap items-center gap-1.5 max-md:w-full max-md:flex-nowrap">
      {#if agents.length > 1}
        <label class="sr-only" for="provider-profile-{host.id}">Agent profile on {host.name}</label>
        <select
          id="provider-profile-{host.id}"
          class="iris-control px-2 py-1 text-[11px] max-md:flex-1"
          value={agentId}
          disabled={loading || refreshing}
          title="Each agent profile on a host has its own provider sign-ins"
          onchange={(e) => handleProfileChange(e.currentTarget.value)}
        >
          {#each agents as a (a.id)}
            <option value={a.id}>{a.name}{(a.profile ?? '').trim() ? ` (${a.profile})` : ''}</option>
          {/each}
        </select>
      {/if}
      <button
        type="button"
        class="iris-control px-2.5 py-1 text-[11px] disabled:opacity-50"
        disabled={!agent || loading || refreshing}
        title="Ask the gateway to re-check every provider and its models"
        onclick={() => void load(true)}
      >
        {refreshing ? 'Refreshing…' : 'Refresh'}
      </button>
    </div>
  </header>

  {#if error}
    <div class="iris-hairline-t space-y-2 px-4 py-3">
      <p class="iris-tint-err select-text rounded-lg px-3 py-2 text-xs" role="alert">
        {options ? 'Refresh failed; showing the last list. ' : `${host.name} did not answer. `}{error}
      </p>
      {#if !options}
        <button type="button" class="iris-control px-2.5 py-1 text-[11px]" disabled={loading} onclick={() => void load()}>
          {loading ? 'Trying…' : 'Try again'}
        </button>
      {/if}
    </div>
  {/if}

  {#if options && agent}
    {#if auth && !auth.bridgeAvailable}
      <p class="iris-hairline-t px-4 py-2.5 text-[11px] leading-relaxed iris-muted">
        This gateway does not have the optional <span class="iris-ink">iris-gateway-bridge</span>
        plugin (or has an older copy), so Iris can show which providers are connected but cannot
        show sign-in details or sign in from here. Each provider lists the command to run on the
        host instead.
      </p>
    {:else if authError}
      <p class="iris-hairline-t select-text px-4 py-2.5 text-[11px] leading-relaxed iris-muted">
        Sign-in details could not be read ({authError}). Showing only what the model list reports.
      </p>
    {:else if auth && (!auth.deviceLogin || !auth.apiKeyWrite)}
      <p class="iris-hairline-t px-4 py-2.5 text-[11px] leading-relaxed iris-muted">
        This gateway's Hermes version does not support
        {!auth.deviceLogin && !auth.apiKeyWrite
          ? 'signing in or storing API keys'
          : !auth.deviceLogin
            ? 'one-time-code sign-in'
            : 'storing API keys'} from Iris. The affected providers list the command to run on the host.
      </p>
    {/if}

    {#if views.length === 0}
      <p class="iris-hairline-t px-4 py-3 text-xs iris-muted">The gateway reports no providers.</p>
    {:else}
      <ul>
        {#each prominent as view (view.id)}
          <ProviderRow {view} agentId={agent.id} hostName={host.name} onRecheck={() => load()} />
        {/each}
        {#if showSignedOut}
          {#each signedOut as view (view.id)}
            <ProviderRow {view} agentId={agent.id} hostName={host.name} onRecheck={() => load()} />
          {/each}
        {/if}
      </ul>
      {#if signedOut.length > 0}
        <div class="iris-hairline-t px-4 py-2">
          <button
            type="button"
            class="iris-wash-hover rounded px-1.5 py-1 text-[11px] iris-muted"
            aria-expanded={showSignedOut}
            onclick={() => (showSignedOut = !showSignedOut)}
          >
            {showSignedOut ? 'Hide' : 'Show'}
            {signedOut.length}
            {signedOut.length === 1 ? 'provider that is' : 'providers that are'} not signed in
          </button>
        </div>
      {/if}
    {/if}
  {/if}
  {#if agent}
    {#key agent.id}
      <CustomEndpoints agentId={agent.id} onChanged={async (target) => {
        const seq = agentId === target ? ++requestSeq : null;
        if (seq !== null) {
          loading = false;
          refreshing = true;
        }
        try {
          const updated = await refreshModelOptions(target);
          if (seq === requestSeq && agentId === target) options = updated;
          window.dispatchEvent(new CustomEvent('iris-endpoints-changed', { detail: { agentId: target, options: updated } }));
        } catch {
          window.dispatchEvent(new CustomEvent('iris-endpoints-changed', { detail: { agentId: target, options: null } }));
          throw new Error('Endpoint saved. The model list could not be refreshed; use Refresh to try again.');
        } finally {
          if (seq === requestSeq) refreshing = false;
        }
      }} />
    {/key}
  {/if}
</section>
