<script lang="ts">
  import { getModelOptions } from '../../ipc';
  import { isProviderConnected, providerModels, resolveFavorites, sortProviders } from '../../modelPicker';
  import {
    describeNewSessionDefaults,
    modelSelectValue,
    moveFavorite,
    parseModelSelectValue,
    removeFavoriteAt,
    resolveDefaultAgent,
    withDefaultHost,
  } from '../../sessionDefaults';
  import type {
    AgentConfig,
    FavoriteModel,
    HostConfig,
    ModelOptionsResponse,
    NewSessionDefaults,
    ProjectConfig,
  } from '../../types';

  /**
   * What the new-session dialog opens with, and the favorite models list.
   * Each change is applied and saved at once through `onUiChange`.
   */
  interface Props {
    ui: { favoriteModels: FavoriteModel[]; newSessionDefaults: NewSessionDefaults };
    config: { hosts: HostConfig[]; agents: AgentConfig[]; projects: ProjectConfig[] };
    onUiChange: (patch: {
      favoriteModels?: FavoriteModel[];
      newSessionDefaults?: NewSessionDefaults;
    }) => void | Promise<void>;
  }

  let { ui, config, onUiChange }: Props = $props();

  const defaults = $derived(ui.newSessionDefaults);
  const favorites = $derived(ui.favoriteModels);

  let modelOptions = $state<ModelOptionsResponse | null>(null);
  let loadingModels = $state(false);
  let modelsFailed = $state(false);
  let reloadTick = $state(0);
  let saveError = $state<string | null>(null);

  /** The agent a new session would start on, whose gateway is asked for its models. */
  const probeAgent = $derived(resolveDefaultAgent(defaults, config) ?? config.agents[0] ?? null);
  const probeAgentId = $derived(probeAgent?.id ?? null);

  // One request per visit (and per agent change or manual refresh); nothing repeats on a timer.
  $effect(() => {
    void reloadTick;
    modelOptions = null;
    modelsFailed = false;
    if (!probeAgentId) return;
    let cancelled = false;
    loadingModels = true;
    getModelOptions(probeAgentId)
      .then((res) => {
        if (!cancelled) modelOptions = res;
      })
      .catch(() => {
        if (!cancelled) modelsFailed = true;
      })
      .finally(() => {
        if (!cancelled) loadingModels = false;
      });
    return () => {
      cancelled = true;
    };
  });

  const status = $derived(describeNewSessionDefaults(defaults, config, modelOptions));
  const defaultHost = $derived(config.hosts.find((h) => h.id === defaults.hostId) ?? null);
  const agentChoices = $derived(
    defaultHost ? config.agents.filter((a) => a.hostId === defaultHost.id) : config.agents,
  );
  const resolvedFavorites = $derived(resolveFavorites(favorites, modelOptions));
  const modelProviders = $derived(
    modelOptions
      ? sortProviders(modelOptions.providers).filter(
          (p) => isProviderConnected(p) && providerModels(p).length > 0,
        )
      : [],
  );
  const modelValue = $derived(defaults.model ? modelSelectValue(defaults.model) : '');
  const availableFavorites = $derived(resolvedFavorites.filter((f) => f.available));
  /** False when the saved default is not among the options below and needs its own entry. */
  const modelListed = $derived(
    !defaults.model ||
      availableFavorites.some((f) => modelSelectValue(f) === modelValue) ||
      modelProviders.some(
        (p) => p.slug === defaults.model?.provider && providerModels(p).includes(defaults.model.model),
      ),
  );

  function agentLabel(agent: AgentConfig): string {
    return `${agent.name}${agent.profile ? ` (/p/${agent.profile})` : ' (root)'}`;
  }

  function hostName(hostId: string): string {
    return config.hosts.find((h) => h.id === hostId)?.name ?? hostId;
  }

  async function apply(patch: Parameters<Props['onUiChange']>[0]) {
    saveError = null;
    try {
      await onUiChange(patch);
    } catch (err) {
      saveError = `Could not save: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  function setDefaults(next: NewSessionDefaults) {
    void apply({ newSessionDefaults: next });
  }
</script>

{#snippet missingNote(what: string, onClear: () => void)}
  <p class="flex w-full flex-wrap items-center gap-2 text-[11px]">
    <span class="iris-tint-warn rounded px-1.5 py-0.5 font-medium">No longer available</span>
    <span class="iris-muted">{what} New sessions use the automatic choice instead.</span>
    <button type="button" class="iris-control px-2 py-0.5 text-[11px]" onclick={onClear}>
      Clear
    </button>
  </p>
{/snippet}

<!-- Default host -->
<div class="iris-card flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-3.5">
  <div class="min-w-[12rem] flex-1">
    <label for="settings-default-host" class="text-[13px] font-medium iris-ink">Default host</label>
    <p class="mt-0.5 text-xs leading-relaxed iris-muted">
      New sessions start on this host. Without a default agent, the first agent on the host is used.
    </p>
  </div>
  <select
    id="settings-default-host"
    class="iris-control max-w-full px-2.5 py-1.5 text-xs"
    value={defaults.hostId ?? ''}
    onchange={(e) =>
      setDefaults(withDefaultHost(defaults, e.currentTarget.value || null, config.agents))}
  >
    <option value="">No default host</option>
    {#each config.hosts as host (host.id)}
      <option value={host.id}>{host.name}</option>
    {/each}
    {#if status.host === 'missing'}
      <option value={defaults.hostId}>{defaults.hostId} (no longer available)</option>
    {/if}
  </select>
  {#if status.host === 'missing'}
    {@render missingNote(`The host “${defaults.hostId}” was removed.`, () =>
      setDefaults({ ...defaults, hostId: null }),
    )}
  {/if}
</div>

<!-- Default agent -->
<div class="iris-card flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-3.5">
  <div class="min-w-[12rem] flex-1">
    <label for="settings-default-agent" class="text-[13px] font-medium iris-ink">Default agent</label>
    <p class="mt-0.5 text-xs leading-relaxed iris-muted">
      The agent pre-selected in the new session dialog. Starting a session from a sidebar
      group or from inside a chat still uses that group's or chat's agent.
    </p>
  </div>
  <select
    id="settings-default-agent"
    class="iris-control max-w-full px-2.5 py-1.5 text-xs"
    value={defaults.agentId ?? ''}
    onchange={(e) => setDefaults({ ...defaults, agentId: e.currentTarget.value || null })}
  >
    <option value="">
      {defaultHost ? `First agent on ${defaultHost.name}` : 'Automatic (agent of the session in view)'}
    </option>
    {#if defaultHost}
      {#each agentChoices as agent (agent.id)}
        <option value={agent.id}>{agentLabel(agent)}</option>
      {/each}
    {:else}
      {#each config.hosts as host (host.id)}
        {@const hostAgents = config.agents.filter((a) => a.hostId === host.id)}
        {#if hostAgents.length > 0}
          <optgroup label={host.name}>
            {#each hostAgents as agent (agent.id)}
              <option value={agent.id}>{agentLabel(agent)}</option>
            {/each}
          </optgroup>
        {/if}
      {/each}
    {/if}
    {#if status.agent === 'missing'}
      <option value={defaults.agentId}>{defaults.agentId} (no longer available)</option>
    {/if}
  </select>
  {#if status.agent === 'missing'}
    {@render missingNote(`The agent “${defaults.agentId}” was removed.`, () =>
      setDefaults({ ...defaults, agentId: null }),
    )}
  {:else if defaultHost && agentChoices.length === 0}
    <p class="mt-2 w-full text-[11px] iris-muted">
      {defaultHost.name} has no agents yet, so the automatic choice is used.
    </p>
  {/if}
</div>

<!-- Default project -->
<div class="iris-card flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-3.5">
  <div class="min-w-[12rem] flex-1">
    <label for="settings-default-project" class="text-[13px] font-medium iris-ink">
      Default project
    </label>
    <p class="mt-0.5 text-xs leading-relaxed iris-muted">
      The project folder pre-selected in the new session dialog. Automatic uses the project
      of the session in view when it belongs to the same agent, otherwise the agent's default
      project.
    </p>
  </div>
  <select
    id="settings-default-project"
    class="iris-control max-w-full px-2.5 py-1.5 text-xs"
    value={defaults.projectId ?? ''}
    onchange={(e) => setDefaults({ ...defaults, projectId: e.currentTarget.value || null })}
  >
    <option value="">Automatic</option>
    {#each config.projects as project (project.id)}
      <option value={project.id} title={project.path}>{project.name}</option>
    {/each}
    {#if status.project === 'missing'}
      <option value={defaults.projectId}>{defaults.projectId} (no longer available)</option>
    {/if}
  </select>
  {#if status.project === 'missing'}
    {@render missingNote(`The project “${defaults.projectId}” was removed.`, () =>
      setDefaults({ ...defaults, projectId: null }),
    )}
  {/if}
</div>

<!-- Default model -->
<div class="iris-card flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-3.5">
  <div class="min-w-[12rem] flex-1">
    <label for="settings-default-model" class="text-[13px] font-medium iris-ink">Default model</label>
    <p class="mt-0.5 text-xs leading-relaxed iris-muted">
      The starting model pre-selected in the new session dialog. When the chosen agent's
      gateway does not offer it, the session starts on the agent's own default.
    </p>
  </div>
  <div class="flex min-w-0 max-w-full items-center gap-1.5">
    <select
      id="settings-default-model"
      class="iris-control min-w-0 max-w-[18rem] px-2.5 py-1.5 text-xs"
      value={modelValue}
      onchange={(e) =>
        setDefaults({ ...defaults, model: parseModelSelectValue(e.currentTarget.value) })}
    >
      <option value="">The agent's own default</option>
      {#if defaults.model && (!modelListed || status.model === 'missing')}
        <option value={modelValue}>
          {defaults.model.model} ({defaults.model.provider}){status.model === 'missing'
            ? ' (no longer available)'
            : ''}
        </option>
      {/if}
      {#if availableFavorites.length > 0}
        <optgroup label="Favorites">
          {#each availableFavorites as fav (modelSelectValue(fav))}
            <option value={modelSelectValue(fav)}>{fav.model} ({fav.providerName})</option>
          {/each}
        </optgroup>
      {/if}
      {#each modelProviders as provider (provider.slug)}
        <optgroup label={provider.name}>
          {#each providerModels(provider) as model (model)}
            <option value={modelSelectValue({ provider: provider.slug, model })}>{model}</option>
          {/each}
        </optgroup>
      {/each}
    </select>
    <button
      type="button"
      class="iris-control px-2 py-1.5 text-xs disabled:opacity-50"
      disabled={loadingModels || !probeAgentId}
      aria-label="Reload the model list"
      title="Reload the model list"
      onclick={() => (reloadTick += 1)}
    >
      {loadingModels ? '…' : '↻'}
    </button>
  </div>
  <p class="w-full text-[11px] iris-dim" aria-live="polite">
    {#if !probeAgent}
      Add an agent to list its models.
    {:else if loadingModels}
      Loading models from {probeAgent.name} on {hostName(probeAgent.hostId)}…
    {:else if modelsFailed}
      Could not reach {probeAgent.name} on {hostName(probeAgent.hostId)}, so its models are not
      listed{defaults.model ? ' and the default model could not be checked' : ''}. Your setting is kept.
    {:else}
      Models offered by {probeAgent.name} on {hostName(probeAgent.hostId)}.
    {/if}
  </p>
  {#if status.model === 'missing' && defaults.model && probeAgent}
    {@render missingNote(
      `${probeAgent.name} no longer offers ${defaults.model.model} (${defaults.model.provider}).`,
      () => setDefaults({ ...defaults, model: null }),
    )}
  {/if}
</div>

<!-- Favorite models -->
<section class="iris-card px-4 py-3.5" aria-label="Favorite models">
  <div class="text-[13px] font-medium iris-ink">Favorite models</div>
  <p class="mt-0.5 text-xs leading-relaxed iris-muted">
    Favorites appear at the top of the model picker in this order. Star a model in the picker
    to add it here.
  </p>
  {#if favorites.length === 0}
    <p class="mt-3 text-xs iris-dim">No favorite models yet.</p>
  {:else}
    <ol class="mt-2.5">
      {#each resolvedFavorites as fav, i (modelSelectValue(fav))}
        <li class="flex items-center gap-2 py-1.5 {i > 0 ? 'iris-hairline-t' : ''}">
          <span class="w-4 shrink-0 text-right font-mono text-[10px] iris-dim">{i + 1}</span>
          <span class="flex min-w-0 flex-1 items-baseline gap-1.5">
            <span class="truncate font-mono text-[11.5px] iris-text" title={fav.model}>{fav.model}</span>
            <span class="shrink-0 text-[10.5px] iris-dim">{fav.providerName}</span>
            {#if !fav.available}
              <span
                class="iris-pill shrink-0 px-1.5 py-0.5 text-[10px] iris-dim"
                title="Not offered by {probeAgent?.name ?? 'this agent'}; another agent may still offer it"
              >
                no longer available
              </span>
            {/if}
          </span>
          <button
            type="button"
            class="iris-control px-1.5 py-0.5 text-xs disabled:opacity-40"
            disabled={i === 0}
            aria-label="Move {fav.model} up"
            title="Move up"
            onclick={() => apply({ favoriteModels: moveFavorite(favorites, i, -1) })}
          >
            ↑
          </button>
          <button
            type="button"
            class="iris-control px-1.5 py-0.5 text-xs disabled:opacity-40"
            disabled={i === favorites.length - 1}
            aria-label="Move {fav.model} down"
            title="Move down"
            onclick={() => apply({ favoriteModels: moveFavorite(favorites, i, 1) })}
          >
            ↓
          </button>
          <button
            type="button"
            class="iris-control px-2 py-0.5 text-[11px]"
            aria-label="Remove {fav.model} from favorites"
            onclick={() => apply({ favoriteModels: removeFavoriteAt(favorites, i) })}
          >
            Remove
          </button>
        </li>
      {/each}
    </ol>
  {/if}
</section>

{#if saveError}
  <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{saveError}</p>
{/if}
