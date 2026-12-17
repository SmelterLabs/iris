<script lang="ts">
  import { customEndpoints } from '../../ipc';
  import type { CustomEndpoint, CustomEndpointReply, CustomEndpointRequest } from '../../types';
  import ModelLabel from '../../components/ModelLabel.svelte';
  import { bindingFor, localModelRuntime, matchesBinding, type LocalModelList, type LocalProgram } from '../../localModels';
  import { formatCommandArgs, LOCAL_RUNTIME_PRESETS, parseCommandArgs, type LocalRuntimePreset } from './localEndpointHelpers';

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
  let runtime = $state<LocalModelList | null>(null);
  let runtimeEndpoint = $state<CustomEndpoint | null>(null);
  let startExecutable = $state('');
  let startArgs = $state('');
  let stopExecutable = $state('');
  let stopArgs = $state('');
  let gpuGroup = $state('default');
  let conflictPort = $state<number | undefined>(undefined);

  function isLoopback(url: string) {
    return /^https?:\/\/(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?=[:/]|$)/i.test(url);
  }

  function editRuntime(endpoint: CustomEndpoint) {
    const settings = runtime?.entries.find((entry) => !entry.stale && matchesBinding(entry.binding, bindingFor(endpoint)))?.settings;
    startExecutable = settings?.start?.executable ?? '';
    startArgs = formatCommandArgs(settings?.start?.args ?? []);
    stopExecutable = settings?.stop?.executable ?? '';
    stopArgs = formatCommandArgs(settings?.stop?.args ?? []);
    gpuGroup = settings?.group ?? 'default';
    conflictPort = settings?.conflictPort ?? undefined;
    runtimeEndpoint = endpoint;
    error = '';
  }

  function program(executable: string, rawArgs: string): LocalProgram | null {
    if (!executable.trim()) return null;
    return { executable: executable.trim(), args: parseCommandArgs(rawArgs) };
  }

  async function applyPreset(preset: LocalRuntimePreset) {
    if (!name.trim() || LOCAL_RUNTIME_PRESETS.some((item) => item.name === name.trim())) {
      name = preset.name;
    }
    apiUrl = preset.apiUrl;
    model = '';
    discovered = [];
    tested = false;
    error = '';
    await run({ action: 'discover', api_url: preset.apiUrl });
  }

  async function saveRuntime(remove = false) {
    if (!runtimeEndpoint || busy) return;
    const target = agentId;
    busy = true;
    error = '';
    try {
      const binding = bindingFor(runtimeEndpoint);
      const settings = remove ? null : { start: program(startExecutable, startArgs), stop: program(stopExecutable, stopArgs), group: gpuGroup.trim(), conflictPort: conflictPort ?? null };
      const result = await localModelRuntime(target, { action: 'save', binding, settings });
      if (target === agentId) { runtime = result; runtimeEndpoint = null; }
    } catch (err) { if (target === agentId) error = String(err); }
    finally { if (target === agentId) busy = false; }
  }

  async function load() {
    const target = agentId;
    busy = true;
    error = '';
    runtimeEndpoint = null;
    editing = false;
    removing = null;
    runtime = null;
    try {
      const result = await customEndpoints(target, { action: 'list' });
      if (target !== agentId) return;
      snapshot = result;
      const local = await localModelRuntime(target, { action: 'list' });
      if (target === agentId) runtime = local;
    } catch (err) {
      if (target === agentId) error = String(err);
    } finally {
      if (target === agentId) busy = false;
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
      if (target !== agentId) return;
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
      if (target === agentId) error = String(err);
    } finally {
      if (target === agentId) busy = false;
    }
  }
</script>

<section class="iris-hairline-t space-y-3 px-4 py-3" aria-label="Local & custom endpoints">
  <div class="flex items-center justify-between gap-2">
    <h3 class="text-xs font-medium iris-ink">Local &amp; custom endpoints</h3>
    <button type="button" class="iris-control px-2.5 py-1 text-[11px]"
      disabled={busy || !snapshot?.writable || editing || runtimeEndpoint !== null} onclick={() => edit()}>Add endpoint</button>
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
            {#if runtime?.available && isLoopback(endpoint.apiUrl) && endpoint.model}
              <button type="button" class="iris-control px-2 py-1 text-[11px]" disabled={busy || editing || runtimeEndpoint !== null}
                aria-label="Local commands for {endpoint.name}" onclick={() => editRuntime(endpoint)}>Local commands</button>
            {/if}
            {#if endpoint.readOnly}
              <span class="self-center text-[11px] iris-muted" title="Defined in this profile's Hermes configuration under providers. Edit it there.">From Hermes config</span>
            {:else}
              <button type="button" class="iris-control px-2 py-1 text-[11px]" disabled={busy || editing || runtimeEndpoint !== null || !snapshot.writable}
                aria-label="Edit {endpoint.name}" onclick={() => edit(endpoint)}>Edit</button>
              <button type="button" class="iris-control px-2 py-1 text-[11px]" disabled={busy || editing || runtimeEndpoint !== null || !snapshot.writable}
                aria-label="Delete {endpoint.name}" onclick={() => removing = endpoint.id}>Delete</button>
            {/if}
          </div>
        {/if}
      </div>
    {:else}
      <p class="text-xs iris-muted">No custom endpoints configured.</p>
    {/each}
    {#each runtime?.entries.filter((entry) => entry.stale || !snapshot?.endpoints.some((endpoint) => matchesBinding(entry.binding, bindingFor(endpoint)))) ?? [] as entry}
      <div class="iris-hairline-t flex flex-wrap items-center justify-between gap-2 pt-2 text-xs">
        <p class="iris-muted">Local commands for {entry.binding.endpointId} are out of date.</p>
        <button type="button" class="iris-control px-2 py-1" disabled={busy || editing || runtimeEndpoint !== null}
          onclick={() => editRuntime({ id: entry.binding.endpointId, name: entry.binding.endpointId, apiUrl: entry.binding.apiUrl, model: entry.binding.model })}>Review commands</button>
      </div>
    {/each}
    {#if runtimeEndpoint}
      <form class="iris-hairline-t space-y-2 pt-3" onsubmit={(event) => { event.preventDefault(); void saveRuntime(); }}>
        <h4 class="text-xs font-medium iris-ink">Local commands · {runtimeEndpoint.name}</h4>
        <p class="text-xs iris-muted">Optional start and stop commands on this computer so the model picker can load, unload, or swap this server after you confirm. Enter arguments as you would on a command line (quote paths with spaces).</p>
        <label class="block text-xs iris-muted">Start executable (absolute path)
          <input class="iris-input mt-1 block w-full px-2.5 py-2 text-xs" placeholder="/usr/local/bin/llama-server or C:\path\to\llama-server.exe" bind:value={startExecutable} disabled={busy} />
        </label>
        <label class="block text-xs iris-muted">Start arguments
          <input class="iris-input mt-1 block w-full px-2.5 py-2 text-xs" placeholder="--model &quot;path/to/model.gguf&quot; --port 8080" bind:value={startArgs} disabled={busy} />
        </label>
        <label class="block text-xs iris-muted">Stop executable (absolute path)
          <input class="iris-input mt-1 block w-full px-2.5 py-2 text-xs" placeholder="Optional absolute path to a stop command" bind:value={stopExecutable} disabled={busy} />
        </label>
        <label class="block text-xs iris-muted">Stop arguments
          <input class="iris-input mt-1 block w-full px-2.5 py-2 text-xs" placeholder="Optional arguments" bind:value={stopArgs} disabled={busy} />
        </label>
        <label class="block text-xs iris-muted">GPU exclusivity group
          <input class="iris-input mt-1 block w-full px-2.5 py-2 text-xs" placeholder="default" bind:value={gpuGroup} disabled={busy} required />
        </label>
        <label class="block text-xs iris-muted">Other app TCP port (optional)
          <input class="iris-input mt-1 block w-full px-2.5 py-2 text-xs" type="number" min="1" max="65535" bind:value={conflictPort} disabled={busy} />
        </label>
        <div class="flex flex-wrap gap-2">
          <button class="iris-control px-3 py-1.5 text-xs" disabled={busy || (!startExecutable.trim() && !stopExecutable.trim())} type="submit">Save local commands</button>
          <button class="iris-control px-3 py-1.5 text-xs" type="button" disabled={busy} onclick={() => void saveRuntime(true)}>Remove local commands</button>
          <button class="iris-control px-3 py-1.5 text-xs" type="button" disabled={busy} onclick={() => runtimeEndpoint = null}>Cancel</button>
        </div>
      </form>
    {/if}
    {#if editing}
      <form class="iris-hairline-t space-y-2 pt-3" onsubmit={(event) => {
        event.preventDefault();
        void run({action: 'save', id: original, name, api_url: apiUrl, model});
      }}>
        {#if !original}
          <div class="space-y-1">
            <p class="text-[11px] iris-muted">Quick fill for a local runtime</p>
            <div class="flex flex-wrap gap-1.5">
              {#each LOCAL_RUNTIME_PRESETS as preset (preset.id)}
                <button type="button" class="iris-control px-2 py-1 text-[11px]" disabled={busy}
                  onclick={() => void applyPreset(preset)}>{preset.label}</button>
              {/each}
            </div>
          </div>
        {/if}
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
