<script lang="ts">
  import { customEndpoints } from '../../ipc';
  import type { CustomEndpoint, CustomEndpointReply, CustomEndpointRequest } from '../../types';
  import ModelLabel from '../../components/ModelLabel.svelte';

  let { agentId, onChanged }: { agentId: string; onChanged: (target: string) => Promise<void> } = $props();
  let snapshot = $state<CustomEndpointReply | null>(null);
  let editing = $state(false);
  let original = $state<string | null>(null);
  let name = $state('');
  let apiUrl = $state('');
  let model = $state('');
  let discovered = $state<string[]>([]);
  let tested = $state(false);
  let busy = $state(false);
  let error = $state('');
  let removing = $state<string | null>(null);

  async function load() {
    busy = true;
    error = '';
    try {
      snapshot = await customEndpoints(agentId, { action: 'list' });
    } catch (err) {
      error = String(err);
    } finally {
      busy = false;
    }
  }

  $effect(() => { void load(); });

  function edit(endpoint?: CustomEndpoint) {
    original = endpoint?.id ?? null;
    name = endpoint?.name ?? '';
    apiUrl = endpoint?.apiUrl ?? '';
    model = endpoint?.model ?? '';
    discovered = [];
    tested = false;
    error = '';
    editing = true;
  }

  async function run(request: CustomEndpointRequest) {
    const target = agentId;
    busy = true;
    error = '';
    try {
      const result = await customEndpoints(target, request);
      if (!result.bridgeAvailable) {
        snapshot = result;
        editing = false;
        return;
      }
      if (request.action === 'discover') {
        discovered = result.models;
        tested = true;
        if (!model && discovered.length === 1) model = discovered[0];
      } else {
        snapshot = result;
        editing = false;
        removing = null;
        await onChanged(target);
      }
    } catch (err) {
      error = String(err);
    } finally {
      busy = false;
    }
  }
</script>

<section class="iris-hairline-t space-y-3 px-4 py-3" aria-label="Local & custom endpoints">
  <div class="flex items-center justify-between gap-2">
    <h3 class="text-xs font-medium iris-ink">Local &amp; custom endpoints</h3>
    <button type="button" class="iris-control px-2.5 py-1 text-[11px]"
      disabled={busy || !snapshot?.writable || editing} onclick={() => edit()}>Add endpoint</button>
  </div>
  {#if error}
    <p role="alert" class="iris-tint-err rounded-lg px-3 py-2 text-xs">{error}</p>
  {/if}
  {#if busy && snapshot}
    <p role="status" class="text-xs iris-muted">Working…</p>
  {/if}
  {#if !snapshot}
    {#if busy}<p class="text-xs iris-muted">Loading endpoints…</p>
    {:else}<button type="button" class="iris-control px-2 py-1 text-xs" onclick={load}>Try again</button>{/if}
  {:else if !snapshot.bridgeAvailable}
    <p class="text-xs iris-muted">Custom endpoint management requires a newer iris-gateway-bridge.</p>
  {:else}
    {#if !snapshot.writable}<p class="text-xs iris-muted">This profile's configuration is read-only.</p>{/if}
    {#each snapshot.endpoints as endpoint (endpoint.id)}
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="min-w-0 text-xs">
          <p class="iris-ink font-medium">{endpoint.name}</p>
          <p class="iris-muted break-all">{endpoint.apiUrl}</p>
          {#if endpoint.model}
            <ModelLabel model={endpoint.model} provider={endpoint.id} size="dense" />
          {:else}
            <p class="iris-muted">No model ID configured</p>
          {/if}
        </div>
        {#if removing === endpoint.id}
          <div class="flex items-center gap-2 text-xs">
            <span class="iris-muted">Delete endpoint?</span>
            <button type="button" class="iris-control px-2 py-1" disabled={busy}
              onclick={() => run({action: 'delete', id: endpoint.id})}>Delete</button>
            <button type="button" class="iris-control px-2 py-1" disabled={busy}
              onclick={() => removing = null}>Cancel</button>
          </div>
        {:else}
          <div class="flex gap-1.5">
            <button type="button" class="iris-control px-2 py-1 text-[11px]" disabled={busy || editing || !snapshot.writable}
              aria-label="Edit {endpoint.name}" onclick={() => edit(endpoint)}>Edit</button>
            <button type="button" class="iris-control px-2 py-1 text-[11px]" disabled={busy || editing || !snapshot.writable}
              aria-label="Delete {endpoint.name}" onclick={() => removing = endpoint.id}>Delete</button>
          </div>
        {/if}
      </div>
    {:else}
      <p class="text-xs iris-muted">No custom endpoints configured.</p>
    {/each}
    {#if editing}
      <form class="iris-hairline-t space-y-2 pt-3" onsubmit={(event) => {
        event.preventDefault();
        void run({action: 'save', id: original, name, api_url: apiUrl, model});
      }}>
        <label class="block text-xs iris-muted">Name
          <input class="iris-input mt-1 block w-full px-2.5 py-2 text-xs" required bind:value={name} disabled={busy} />
        </label>
        <label class="block text-xs iris-muted">API base URL
          <input class="iris-input mt-1 block w-full px-2.5 py-2 text-xs" required type="url"
            placeholder="http://127.0.0.1:8080/v1" bind:value={apiUrl} disabled={busy}
            oninput={() => { tested = false; discovered = []; }} />
        </label>
        <button class="iris-control px-2.5 py-1 text-xs" type="button" disabled={busy || !apiUrl.trim()}
          onclick={() => run({action: 'discover', api_url: apiUrl})}>Test / Discover</button>
        {#if tested}
          <p role="status" class="text-xs iris-muted">
            {discovered.length === 0 ? 'No models discovered. You can enter the model ID manually.' :
              model && !discovered.includes(model) ? 'The entered model is absent from the discovered list.' :
              `${discovered.length} models discovered.`}
          </p>
        {/if}
        <label class="block text-xs iris-muted">Model ID
          <input class="iris-input mt-1 block w-full px-2.5 py-2 text-xs" required bind:value={model}
            disabled={busy} placeholder="Enter model ID" />
        </label>
        {#if discovered.length > 0}
          <label class="block text-xs iris-muted">Discovered models
            <select class="iris-control mt-1 block w-full px-2.5 py-2 text-xs" disabled={busy}
              value={discovered.includes(model) ? model : ''} onchange={(event) => model = event.currentTarget.value}>
              <option value="" disabled>Choose a discovered model</option>
              {#each discovered as id (id)}<option value={id}>{id}</option>{/each}
            </select>
          </label>
        {/if}
        <div class="flex gap-2">
          <button class="iris-control px-3 py-1.5 text-xs" disabled={busy || !name.trim() || !apiUrl.trim() || !model.trim()} type="submit">Save endpoint</button>
          <button class="iris-control px-3 py-1.5 text-xs" type="button" disabled={busy} onclick={() => editing = false}>Cancel</button>
        </div>
      </form>
    {/if}
  {/if}
</section>
