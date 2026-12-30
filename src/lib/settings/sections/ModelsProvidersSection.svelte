<script lang="ts">
  import { onMount } from 'svelte';
  import { getAppBootstrap } from '../../ipc';
  import type { AgentConfig, HostConfig } from '../../types';
  import ProviderHostCard from '../providers/ProviderHostCard.svelte';
  import SettingGroup from '../SettingGroup.svelte';
  import type { SettingsSectionProps } from '../types';

  /**
   * Model providers per host: which are signed in, how many models each offers, and the best
   * sign-in action Iris can offer. Hermes owns the logins; Iris reads status and, where the
   * gateway allows it, starts a sign-in there.
   */

  // Standard section props. This section loads its own data, so it reads none of them.
  const _sectionProps: SettingsSectionProps = $props();

  let hosts = $state<HostConfig[]>([]);
  let agents = $state<AgentConfig[]>([]);
  let loaded = $state(false);
  let loadError = $state<string | null>(null);

  onMount(async () => {
    try {
      const bootstrap = await getAppBootstrap();
      hosts = bootstrap.config.hosts;
      agents = bootstrap.config.agents;
    } catch (err) {
      loadError = err instanceof Error ? err.message : String(err);
    } finally {
      loaded = true;
    }
  });
</script>

<p class="px-1 text-xs leading-relaxed iris-muted">
  Hermes on each host owns its provider logins and keys. Iris shows what each gateway reports
  and never stores a provider credential. The list is read when you open this page and when
  you choose Refresh.
</p>

{#if !loaded}
  <SettingGroup label="Providers">
    <p class="px-4 py-3.5 text-xs iris-muted">Loading hosts…</p>
  </SettingGroup>
{:else if loadError}
  <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{loadError}</p>
{:else if hosts.length === 0}
  <SettingGroup label="Providers">
    <p class="px-4 py-3.5 text-xs iris-muted">No hosts are configured.</p>
  </SettingGroup>
{:else}
  {#each hosts as host (host.id)}
    <ProviderHostCard {host} agents={agents.filter((agent) => agent.hostId === host.id)} />
  {/each}
{/if}
