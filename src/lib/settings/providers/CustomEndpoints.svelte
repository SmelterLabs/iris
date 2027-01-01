<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { customEndpoints } from '../../ipc';
  import type {
    CustomEndpoint,
    CustomEndpointReply,
    CustomEndpointRequest,
    ModelProviderOption,
  } from '../../types';
  import LocalModelConfirm from '../../components/LocalModelConfirm.svelte';
  import ModelLabel from '../../components/ModelLabel.svelte';
  import {
    applyLocalModel,
    bindingFor,
    canUnload,
    LOCAL_MODEL_CHECKING,
    localModelRuntime,
    matchesBinding,
    planLocalModel,
    type LocalModelEntry,
    type LocalModelList,
    type LocalModelPlan,
    type LocalProgram,
  } from '../../localModels';
  import SettingGroup from '../SettingGroup.svelte';
  import {
    formatCommandArgs,
    LOCAL_RUNTIME_PRESETS,
    parseCommandArgs,
    type LocalRuntimePreset,
  } from './localEndpointHelpers';

  interface Props {
    agentId: string;
    onChanged: (target: string) => Promise<void>;
    /** Custom endpoints reported by the model catalog, used for model lists and bridge-less fallback. */
    catalogProviders?: readonly ModelProviderOption[];
    /** Increment to reload endpoints and local runtime status when the parent page refreshes. */
    refreshToken?: number;
  }

  let { agentId, onChanged, catalogProviders = [], refreshToken = 0 }: Props = $props();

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

  // Local model Load / Unload state (shares the confirmation flow with the model picker and GPU panel).
  let pendingConfirm = $state<{ entry: LocalModelEntry; plan: LocalModelPlan } | null>(null);
  let modelActionEndpointId = $state<string | null>(null);
  let modelActionNotice = $state('');
  let confirmCancelButton = $state<HTMLButtonElement | null>(null);

  function isLoopback(url: string) {
    return /^https?:\/\/(localhost|127(?:\.\d{1,3}){3}|\[::1\])(?=[:/]|$)/i.test(url);
  }

  function runtimeEntryFor(endpoint: CustomEndpoint): LocalModelEntry | undefined {
    return runtime?.entries.find(
      (entry) => !entry.stale && matchesBinding(entry.binding, bindingFor(endpoint)),
    );
  }

  function catalogFor(endpoint: CustomEndpoint): ModelProviderOption | undefined {
    return catalogProviders.find(
      (p) =>
        p.slug === endpoint.id ||
        p.aliases?.includes(endpoint.id) ||
        (p.apiUrl && p.apiUrl === endpoint.apiUrl),
    );
  }

  function endpointStatus(endpoint: CustomEndpoint): { label: string; tone: 'ok' | 'dim' } | null {
    const rt = runtimeEntryFor(endpoint);
    if (rt?.status === 'Ready') return { label: 'Loaded', tone: 'ok' };
    if (rt?.status === 'Stopped') return { label: 'Offline', tone: 'dim' };
    if (rt?.status === 'Unverified') return { label: 'Unverified', tone: 'dim' };
    const cat = catalogFor(endpoint);
    if (!cat) return null;
    const hasModels = cat.models.length > 0 || cat.featuredModels.length > 0;
    if (cat.authenticated === true && hasModels) return { label: 'Loaded', tone: 'ok' };
    if (cat.authenticated === false) return { label: 'Offline', tone: 'dim' };
    return null;
  }

  function editRuntime(endpoint: CustomEndpoint) {
    const settings = runtimeEntryFor(endpoint)?.settings;
    startExecutable = settings?.start?.executable ?? '';
    startArgs = formatCommandArgs(settings?.start?.args ?? []);
    stopExecutable = settings?.stop?.executable ?? '';
    stopArgs = formatCommandArgs(settings?.stop?.args ?? []);
    gpuGroup = settings?.group ?? 'default';
    conflictPort = settings?.conflictPort ?? undefined;
    runtimeEndpoint = endpoint;
    pendingConfirm = null;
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
      const settings = remove
        ? null
        : {
            start: program(startExecutable, startArgs),
            stop: program(stopExecutable, stopArgs),
            group: gpuGroup.trim(),
            conflictPort: conflictPort ?? null,
          };
      const result = await localModelRuntime(target, { action: 'save', binding, settings });
      if (target === agentId) {
        runtime = result;
        runtimeEndpoint = null;
      }
    } catch (err) {
      if (target === agentId) error = String(err);
    } finally {
      if (target === agentId) busy = false;
    }
  }

  async function requestModelAction(entry: LocalModelEntry, unload: boolean) {
    if (busy || modelActionEndpointId) return;
    const target = agentId;
    modelActionEndpointId = entry.binding.endpointId;
    modelActionNotice = LOCAL_MODEL_CHECKING;
    pendingConfirm = null;
    error = '';
    try {
      const plan = await planLocalModel(entry, unload);
      if (target !== agentId) return;
      pendingConfirm = { entry, plan };
      modelActionNotice = '';
      await tick();
      confirmCancelButton?.focus();
    } catch (err) {
      if (target === agentId) {
        error = err instanceof Error ? err.message : String(err);
        modelActionNotice = '';
      }
    } finally {
      if (target === agentId) modelActionEndpointId = null;
    }
  }

  async function confirmModelAction() {
    if (!pendingConfirm || busy || modelActionEndpointId) return;
    const target = agentId;
    const { entry, plan } = pendingConfirm;
    pendingConfirm = null;
    modelActionEndpointId = entry.binding.endpointId;
    modelActionNotice = plan.unload ? 'Unloading…' : 'Starting…';
    error = '';
    try {
      await applyLocalModel(entry, plan);
      if (target !== agentId) return;
      const local = await localModelRuntime(target, { action: 'list', probe: true }).catch(() => null);
      if (target === agentId && local) runtime = local;
      await onChanged(target);
    } catch (err) {
      if (target === agentId) error = err instanceof Error ? err.message : String(err);
    } finally {
      if (target === agentId) {
        modelActionEndpointId = null;
        modelActionNotice = '';
      }
    }
  }

  async function load() {
    const target = agentId;
    busy = true;
    error = '';
    runtimeEndpoint = null;
    pendingConfirm = null;
    editing = false;
    removing = null;
    runtime = null;
    try {
      const result = await customEndpoints(target, { action: 'list' });
      if (target !== agentId) return;
      snapshot = result;
      const local = await localModelRuntime(target, { action: 'list' }).catch(() => null);
      if (target !== agentId) return;
      runtime = local;
      if (local?.available && local.entries.some((e) => !e.stale)) {
        const probed = await localModelRuntime(target, { action: 'list', probe: true }).catch(() => null);
        if (target === agentId && probed) runtime = probed;
      }
    } catch (err) {
      if (target === agentId) error = String(err);
    } finally {
      if (target === agentId) busy = false;
    }
  }

  let lastLoadedAgentId: string | null = null;
  $effect(() => {
    const currentAgent = agentId;
    void refreshToken;
    const agentChanged = currentAgent !== lastLoadedAgentId;
    lastLoadedAgentId = currentAgent;
    if (!agentChanged && untrack(() => editing || runtimeEndpoint !== null)) {
      return;
    }
    void load();
  });

  function edit(endpoint?: CustomEndpoint) {
    original = endpoint?.id ?? null;
    name = endpoint?.name ?? '';
    apiUrl = endpoint?.apiUrl ?? '';
    model = endpoint?.model ?? '';
    discovered = [];
    tested = false;
    error = '';
    pendingConfirm = null;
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

{#snippet addEndpointAction()}
  <button
    type="button"
    class="iris-control px-2.5 py-1 text-xs disabled:opacity-50"
    disabled={busy || !snapshot?.writable || editing || runtimeEndpoint !== null}
    onclick={() => edit()}
  >
    Add endpoint
  </button>
{/snippet}

<SettingGroup title="Local and custom" action={addEndpointAction} data-custom-endpoints>
  {#if error}
    <div class="px-4 py-3">
      <p role="alert" class="iris-tint-err rounded-lg px-3 py-2 text-xs">{error}</p>
    </div>
  {/if}
  {#if busy && snapshot}
    <p role="status" class="px-4 py-2.5 text-xs iris-muted">Working…</p>
  {/if}
  {#if modelActionNotice}
    <p role="status" class="px-4 py-2.5 text-xs iris-muted">{modelActionNotice}</p>
  {/if}

  {#if !snapshot}
    <div class="px-4 py-3.5">
      {#if busy}
        <p class="text-xs iris-muted">Loading endpoints…</p>
      {:else}
        <button type="button" class="iris-control px-2.5 py-1 text-xs" onclick={load}>Try again</button>
      {/if}
    </div>
  {:else if !snapshot.bridgeAvailable}
    {#each catalogProviders as provider (provider.slug)}
      {@const models = provider.models.length > 0 ? provider.models : provider.featuredModels}
      <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-3" data-endpoint-row={provider.slug}>
        <div class="min-w-0">
          <div class="text-scaled-[13px] font-medium iris-ink">{provider.name}</div>
          {#if provider.apiUrl}
            <div class="mt-0.5 break-all font-mono text-xs iris-muted">{provider.apiUrl}</div>
          {/if}
          {#if models.length > 0}
            <div class="mt-1 flex flex-wrap items-center gap-1.5">
              <ModelLabel model={models[0]} provider={provider.slug} size="dense" />
              {#if models.length > 1}
                <span class="text-xs iris-dim">+{models.length - 1} more</span>
              {/if}
            </div>
          {/if}
        </div>
        {#if provider.authenticated === false}
          <span class="iris-pill iris-dim rounded-full px-2 py-0.5 text-scaled-[11px] font-medium">
            Offline
          </span>
        {:else if provider.authenticated === true && models.length > 0}
          <span class="iris-tint-ok rounded-full px-2 py-0.5 text-scaled-[11px] font-medium">
            Loaded
          </span>
        {/if}
      </div>
    {/each}
    <p class="px-4 py-3 text-xs iris-muted">
      Custom endpoint management requires a newer iris-gateway-bridge.
    </p>
  {:else}
    {#if !snapshot.writable}
      <p class="px-4 py-2.5 text-xs iris-muted">This profile's configuration is read-only.</p>
    {/if}

    {#each snapshot.endpoints as endpoint (endpoint.id)}
      {@const rt = runtimeEntryFor(endpoint)}
      {@const status = endpointStatus(endpoint)}
      {@const cat = catalogFor(endpoint)}
      {@const catModels = cat ? (cat.models.length > 0 ? cat.models : cat.featuredModels) : []}
      {@const extraModels = catModels.filter((m) => m !== endpoint.model)}
      {@const isActionBusy = modelActionEndpointId === endpoint.id}
      <div class="px-4 py-3" data-endpoint-row={endpoint.id}>
        <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-scaled-[13px] font-medium iris-ink">{endpoint.name}</span>
              {#if status}
                <span
                  class="rounded-full px-2 py-0.5 text-scaled-[11px] font-medium {status.tone === 'ok'
                    ? 'iris-tint-ok'
                    : 'iris-pill iris-dim'}"
                >
                  {status.label}
                </span>
              {/if}
            </div>
            <div class="mt-0.5 break-all font-mono text-xs iris-muted">{endpoint.apiUrl}</div>
            {#if endpoint.model}
              <div class="mt-1 flex flex-wrap items-center gap-1.5">
                <ModelLabel model={endpoint.model} provider={endpoint.id} size="dense" />
                {#if extraModels.length > 0}
                  <span class="text-xs iris-dim">
                    +{extraModels.length} {extraModels.length === 1 ? 'other model' : 'other models'}
                  </span>
                {/if}
              </div>
            {:else}
              <p class="mt-0.5 text-xs iris-muted">No model ID configured</p>
            {/if}
          </div>

          {#if removing === endpoint.id}
            <div class="flex items-center gap-2 text-xs">
              <span class="iris-muted">Delete endpoint?</span>
              <button
                type="button"
                class="iris-btn-danger px-2.5 py-1 text-xs"
                disabled={busy}
                onclick={() => run({ action: 'delete', id: endpoint.id })}
              >
                Delete
              </button>
              <button
                type="button"
                class="iris-control px-2.5 py-1 text-xs"
                disabled={busy}
                onclick={() => (removing = null)}
              >
                Cancel
              </button>
            </div>
          {:else}
            <div class="flex flex-wrap items-center gap-1.5">
              {#if rt && canUnload(rt)}
                <button
                  type="button"
                  class="iris-control px-2.5 py-1 text-xs disabled:opacity-50"
                  disabled={busy || isActionBusy || editing || runtimeEndpoint !== null}
                  onclick={() => void requestModelAction(rt, true)}
                >
                  Unload
                </button>
              {:else if rt && rt.status !== 'Ready' && rt.settings.start}
                <button
                  type="button"
                  class="iris-control px-2.5 py-1 text-xs disabled:opacity-50"
                  disabled={busy || isActionBusy || editing || runtimeEndpoint !== null}
                  onclick={() => void requestModelAction(rt, false)}
                >
                  Load
                </button>
              {/if}
              {#if runtime?.available && isLoopback(endpoint.apiUrl) && endpoint.model}
                <button
                  type="button"
                  class="iris-control px-2.5 py-1 text-xs disabled:opacity-50"
                  disabled={busy || editing || runtimeEndpoint !== null}
                  aria-label="Local commands for {endpoint.name}"
                  onclick={() => editRuntime(endpoint)}
                >
                  Local commands
                </button>
              {/if}
              {#if endpoint.readOnly}
                <span
                  class="self-center text-xs iris-muted"
                  title="Defined in this profile's Hermes configuration under providers. Edit it there."
                >
                  From Hermes config
                </span>
              {:else}
                <button
                  type="button"
                  class="iris-control px-2.5 py-1 text-xs disabled:opacity-50"
                  disabled={busy || editing || runtimeEndpoint !== null || !snapshot.writable}
                  aria-label="Edit {endpoint.name}"
                  onclick={() => edit(endpoint)}
                >
                  Edit
                </button>
                <button
                  type="button"
                  class="iris-control px-2.5 py-1 text-xs disabled:opacity-50"
                  disabled={busy || editing || runtimeEndpoint !== null || !snapshot.writable}
                  aria-label="Delete {endpoint.name}"
                  onclick={() => (removing = endpoint.id)}
                >
                  Delete
                </button>
              {/if}
            </div>
          {/if}
        </div>

        {#if pendingConfirm && pendingConfirm.entry.binding.endpointId === endpoint.id}
          <div class="iris-card-subtle mt-3 p-3">
            <LocalModelConfirm
              entry={pendingConfirm.entry}
              plan={pendingConfirm.plan}
              bind:cancelButton={confirmCancelButton}
              onCancel={() => (pendingConfirm = null)}
              onConfirm={() => void confirmModelAction()}
            />
          </div>
        {/if}
      </div>
    {:else}
      <p class="px-4 py-3.5 text-xs iris-muted">No custom endpoints configured.</p>
    {/each}

    {#each runtime?.entries.filter((entry) => entry.stale || !snapshot?.endpoints.some((endpoint) => matchesBinding(entry.binding, bindingFor(endpoint)))) ?? [] as entry}
      <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs">
        <p class="iris-muted">Local commands for {entry.binding.endpointId} are out of date.</p>
        <button
          type="button"
          class="iris-control px-2.5 py-1 text-xs"
          disabled={busy || editing || runtimeEndpoint !== null}
          onclick={() =>
            editRuntime({
              id: entry.binding.endpointId,
              name: entry.binding.endpointId,
              apiUrl: entry.binding.apiUrl,
              model: entry.binding.model,
            })}
        >
          Review commands
        </button>
      </div>
    {/each}

    {#if runtimeEndpoint}
      <form
        class="space-y-2.5 px-4 py-3.5"
        onsubmit={(event) => {
          event.preventDefault();
          void saveRuntime();
        }}
      >
        <h4 class="text-scaled-[13px] font-medium iris-ink">Local commands · {runtimeEndpoint.name}</h4>
        <p class="text-xs iris-muted">
          Optional start and stop commands on this computer so Iris can load, unload, or swap this server after you confirm.
        </p>
        <label class="block text-xs iris-muted">Start executable (absolute path)
          <input
            class="iris-input mt-1 block w-full px-2.5 py-2 text-xs"
            placeholder="/usr/local/bin/llama-server or C:\path\to\llama-server.exe"
            bind:value={startExecutable}
            disabled={busy}
          />
        </label>
        <label class="block text-xs iris-muted">Start arguments
          <input
            class="iris-input mt-1 block w-full px-2.5 py-2 text-xs"
            placeholder="--model &quot;path/to/model.gguf&quot; --port 8080"
            bind:value={startArgs}
            disabled={busy}
          />
        </label>
        <label class="block text-xs iris-muted">Stop executable (absolute path)
          <input
            class="iris-input mt-1 block w-full px-2.5 py-2 text-xs"
            placeholder="Optional absolute path to a stop command"
            bind:value={stopExecutable}
            disabled={busy}
          />
        </label>
        <label class="block text-xs iris-muted">Stop arguments
          <input
            class="iris-input mt-1 block w-full px-2.5 py-2 text-xs"
            placeholder="Optional arguments"
            bind:value={stopArgs}
            disabled={busy}
          />
        </label>
        <label class="block text-xs iris-muted">GPU exclusivity group
          <input
            class="iris-input mt-1 block w-full px-2.5 py-2 text-xs"
            placeholder="default"
            bind:value={gpuGroup}
            disabled={busy}
            required
          />
        </label>
        <label class="block text-xs iris-muted">Other app TCP port (optional)
          <input
            class="iris-input mt-1 block w-full px-2.5 py-2 text-xs"
            type="number"
            min="1"
            max="65535"
            bind:value={conflictPort}
            disabled={busy}
          />
        </label>
        <div class="flex flex-wrap gap-2 pt-1">
          <button
            class="iris-btn-primary px-3 py-1.5 text-xs disabled:opacity-50"
            disabled={busy || (!startExecutable.trim() && !stopExecutable.trim())}
            type="submit"
          >
            Save local commands
          </button>
          <button
            class="iris-control px-3 py-1.5 text-xs"
            type="button"
            disabled={busy}
            onclick={() => void saveRuntime(true)}
          >
            Remove local commands
          </button>
          <button
            class="iris-control px-3 py-1.5 text-xs"
            type="button"
            disabled={busy}
            onclick={() => (runtimeEndpoint = null)}
          >
            Cancel
          </button>
        </div>
      </form>
    {/if}

    {#if editing}
      <form
        class="space-y-2.5 px-4 py-3.5"
        onsubmit={(event) => {
          event.preventDefault();
          void run({ action: 'save', id: original, name, api_url: apiUrl, model });
        }}
      >
        {#if !original}
          <div class="space-y-1.5">
            <p class="text-xs iris-muted">Quick fill for a local runtime</p>
            <div class="flex flex-wrap gap-1.5">
              {#each LOCAL_RUNTIME_PRESETS as preset (preset.id)}
                <button
                  type="button"
                  class="iris-control px-2.5 py-1 text-xs"
                  disabled={busy}
                  onclick={() => void applyPreset(preset)}
                >
                  {preset.label}
                </button>
              {/each}
            </div>
          </div>
        {/if}
        <label class="block text-xs iris-muted">Name
          <input
            class="iris-input mt-1 block w-full px-2.5 py-2 text-xs"
            required
            bind:value={name}
            disabled={busy}
          />
        </label>
        <label class="block text-xs iris-muted">API base URL
          <input
            class="iris-input mt-1 block w-full px-2.5 py-2 text-xs"
            required
            type="url"
            placeholder="http://127.0.0.1:8080/v1"
            bind:value={apiUrl}
            disabled={busy}
            oninput={() => {
              tested = false;
              discovered = [];
            }}
          />
        </label>
        <button
          class="iris-control px-2.5 py-1 text-xs"
          type="button"
          disabled={busy || !apiUrl.trim()}
          onclick={() => run({ action: 'discover', api_url: apiUrl })}
        >
          Test / Discover
        </button>
        {#if tested}
          <p role="status" class="text-xs iris-muted">
            {discovered.length === 0
              ? 'No models discovered. You can enter the model ID manually.'
              : model && !discovered.includes(model)
                ? 'The entered model is absent from the discovered list.'
                : `${discovered.length} models discovered.`}
          </p>
        {/if}
        <label class="block text-xs iris-muted">Model ID
          <input
            class="iris-input mt-1 block w-full px-2.5 py-2 text-xs"
            required
            bind:value={model}
            disabled={busy}
            placeholder="Enter model ID"
          />
        </label>
        {#if discovered.length > 0}
          <label class="block text-xs iris-muted">Discovered models
            <select
              class="iris-control mt-1 block w-full px-2.5 py-2 text-xs"
              disabled={busy}
              value={discovered.includes(model) ? model : ''}
              onchange={(event) => (model = event.currentTarget.value)}
            >
              <option value="" disabled>Choose a discovered model</option>
              {#each discovered as id (id)}
                <option value={id}>{id}</option>
              {/each}
            </select>
          </label>
        {/if}
        <div class="flex gap-2 pt-1">
          <button
            class="iris-btn-primary px-3 py-1.5 text-xs disabled:opacity-50"
            disabled={busy || !name.trim() || !apiUrl.trim() || !model.trim()}
            type="submit"
          >
            Save endpoint
          </button>
          <button
            class="iris-control px-3 py-1.5 text-xs"
            type="button"
            disabled={busy}
            onclick={() => (editing = false)}
          >
            Cancel
          </button>
        </div>
      </form>
    {/if}
  {/if}
</SettingGroup>
