<script lang="ts">
  import ModelPicker from '../../components/ModelPicker.svelte';
  import ModelLabel from '../../components/ModelLabel.svelte';
  import { getModelOptions } from '../../ipc';
  import { labelModels, modelAccessibleName, modelDisplayName } from '../../modelDisplay';
  import { resolveFavorites, toggleFavorite } from '../../modelPicker';
  import {
    describeNewSessionDefaults,
    modelSelectValue,
    moveFavorite,
    removeFavoriteAt,
    resolveDefaultAgent,
    withDefaultHost,
  } from '../../sessionDefaults';
  import { pickNamingModel } from '../../sessionTitles';
  import type {
    AgentConfig,
    FavoriteModel,
    HostConfig,
    ModelOptionsResponse,
    NewSessionDefaults,
    ProjectConfig,
  } from '../../types';

  /**
   * What a new session starts with, and the favorite models list.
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
  let modelsError = $state<string | null>(null);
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
    modelsError = null;
    if (!probeAgentId) return;
    let cancelled = false;
    loadingModels = true;
    getModelOptions(probeAgentId)
      .then((res) => {
        if (!cancelled) modelOptions = res;
      })
      .catch((err) => {
        if (cancelled) return;
        modelsFailed = true;
        modelsError = `Models could not be loaded: ${err instanceof Error ? err.message : String(err)}`;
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
  /** The small model naming falls back to on this agent when none is chosen. */
  const automaticNaming = $derived(pickNamingModel(modelOptions));
  const namingMissing = $derived.by(() => {
    const chosen = defaults.namingModel;
    if (!chosen || !modelOptions) return false;
    const provider = modelOptions.providers.find((p) => p.slug === chosen.provider);
    // The same test naming applies: a signed-out provider's model is not used either.
    if (!provider || provider.authenticated === false) return true;
    return ![...provider.models, ...provider.featuredModels].includes(chosen.model);
  });
  const resolvedFavorites = $derived(resolveFavorites(favorites, modelOptions));
  // The same model can be a favorite through two providers; the labels tell them apart.
  const favoriteLabels = $derived(labelModels(resolvedFavorites));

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
      The agent a new session starts on. Starting a session from a sidebar group or from
      inside a chat still uses that group's or chat's agent.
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
      The project folder a new session starts in. Automatic uses the project of the session
      in view when it belongs to the same agent, otherwise the agent's default project.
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
      The model a new session starts on. When the session's agent does not offer it, the
      session starts on the agent's own default.
    </p>
  </div>
  <!-- The shared picker, listing the models of the agent new sessions would start on -->
  <div class="min-w-0 max-w-full">
    <ModelPicker
      triggerId="settings-default-model"
      title="Default Model"
      sourceNote={probeAgent
        ? `Models offered by ${probeAgent.name} on ${hostName(probeAgent.hostId)}`
        : null}
      defaultOption={{
        label: "The agent's own default",
        hint: 'New sessions start on the model each agent is configured to use.',
      }}
      currentModel={defaults.model?.model ?? null}
      currentProvider={defaults.model?.provider ?? null}
      options={modelOptions}
      loading={loadingModels}
      loadError={probeAgent ? modelsError : 'Add an agent to list its models.'}
      {favorites}
      triggerClass="iris-control flex min-w-0 max-w-[22rem] items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs"
      triggerAriaLabel={defaults.model
        ? `Default model: ${modelAccessibleName(defaults.model.model, { provider: defaults.model.provider })}. Change model`
        : "Default model: the agent's own default. Change model"}
      onRefresh={probeAgentId ? () => (reloadTick += 1) : null}
      onToggleFavorite={(fav) => void apply({ favoriteModels: toggleFavorite(favorites, fav) })}
      onSelect={(selection) =>
        setDefaults({
          ...defaults,
          model: selection ? { provider: selection.provider, model: selection.model } : null,
        })}
    />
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
      `${probeAgent.name} no longer offers ${modelDisplayName(defaults.model.model, { provider: defaults.model.provider })} (${defaults.model.provider}).`,
      () => setDefaults({ ...defaults, model: null }),
    )}
  {/if}
</div>

<!-- Auto-name sessions -->
<div class="iris-card flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-3.5">
  <div class="min-w-[12rem] flex-1">
    <div class="text-[13px] font-medium iris-ink">Auto-name sessions</div>
    <p class="mt-0.5 text-xs leading-relaxed iris-muted">
      Gives each new session a short name written by a model from your first message, a few
      seconds after you send it. A name you type yourself is never replaced. When this is off,
      a session shows the start of its first message until you rename it or the gateway names it.
    </p>
  </div>
  <button
    type="button"
    role="switch"
    aria-checked={defaults.autoName}
    aria-label="Auto-name sessions"
    class="px-3 py-1.5 text-xs {defaults.autoName ? 'iris-control-active font-medium' : 'iris-control'}"
    onclick={() => setDefaults({ ...defaults, autoName: !defaults.autoName })}
  >
    {defaults.autoName ? 'On' : 'Off'}
  </button>
</div>

<!-- Naming model -->
<div
  class="iris-card flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-3.5"
  class:opacity-60={!defaults.autoName}
>
  <div class="min-w-[12rem] flex-1">
    <label for="settings-naming-model" class="text-[13px] font-medium iris-ink">Naming model</label>
    <p class="mt-0.5 text-xs leading-relaxed iris-muted">
      The model that writes session names. Naming uses a small number of tokens per session,
      so a small, fast model is the best fit. The request runs on the gateway, beside your
      turn, and never appears in the conversation.
    </p>
  </div>
  <div class="min-w-0 max-w-full">
    <ModelPicker
      triggerId="settings-naming-model"
      title="Naming Model"
      sourceNote={probeAgent
        ? `Models offered by ${probeAgent.name} on ${hostName(probeAgent.hostId)}. Naming uses a small number of tokens per session.`
        : null}
      defaultOption={{
        label: 'Automatic (a small, fast model)',
        hint: 'Iris picks a small model from what each gateway offers. Naming uses a small number of tokens per session.',
      }}
      currentModel={defaults.namingModel?.model ?? null}
      currentProvider={defaults.namingModel?.provider ?? null}
      options={modelOptions}
      loading={loadingModels}
      loadError={probeAgent ? modelsError : 'Add an agent to list its models.'}
      {favorites}
      triggerClass="iris-control flex min-w-0 max-w-[22rem] items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs"
      triggerAriaLabel={defaults.namingModel
        ? `Naming model: ${modelAccessibleName(defaults.namingModel.model, { provider: defaults.namingModel.provider })}. Change model`
        : 'Naming model: automatic. Change model'}
      onRefresh={probeAgentId ? () => (reloadTick += 1) : null}
      onToggleFavorite={(fav) => void apply({ favoriteModels: toggleFavorite(favorites, fav) })}
      onSelect={(selection) =>
        setDefaults({
          ...defaults,
          namingModel: selection ? { provider: selection.provider, model: selection.model } : null,
        })}
    />
  </div>
  <p class="w-full text-[11px] iris-dim" aria-live="polite">
    {#if !defaults.autoName}
      Auto-naming is off; this model is still used when you choose Regenerate title.
    {:else if defaults.namingModel && namingMissing && probeAgent}
      {probeAgent.name} does not offer this model or is not signed in to its provider, so its sessions are named by the automatic choice.
    {:else if defaults.namingModel}
      Used wherever a gateway offers it; other gateways use the automatic choice.
    {:else if automaticNaming}
      Automatic currently picks {modelDisplayName(automaticNaming.model, { provider: automaticNaming.provider })}
      on {probeAgent?.name ?? 'this agent'}.
    {:else if modelOptions}
      No small model is listed, so the gateway's own naming model is used.
    {:else}
      A small model is picked from what each gateway offers.
    {/if}
  </p>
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
        {@const favName = modelAccessibleName(fav.model, { provider: fav.provider })}
        <li class="flex items-center gap-2 py-1.5 {i > 0 ? 'iris-hairline-t' : ''}">
          <span class="w-4 shrink-0 text-right font-mono text-[10px] iris-dim">{i + 1}</span>
          <span class="flex min-w-0 flex-1 items-center gap-1.5">
            <ModelLabel
              model={fav.model}
              provider={fav.provider}
              providerName={fav.providerName}
              tag={favoriteLabels[i]?.tag ?? null}
              class="text-xs iris-text"
            />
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
            aria-label="Move {favName} up"
            title="Move up"
            onclick={() => apply({ favoriteModels: moveFavorite(favorites, i, -1) })}
          >
            ↑
          </button>
          <button
            type="button"
            class="iris-control px-1.5 py-0.5 text-xs disabled:opacity-40"
            disabled={i === favorites.length - 1}
            aria-label="Move {favName} down"
            title="Move down"
            onclick={() => apply({ favoriteModels: moveFavorite(favorites, i, 1) })}
          >
            ↓
          </button>
          <button
            type="button"
            class="iris-control px-2 py-0.5 text-[11px]"
            aria-label="Remove {favName} from favorites"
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
