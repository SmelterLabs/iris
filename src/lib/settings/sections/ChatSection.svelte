<script lang="ts">
  import ModelLabel from '../../components/ModelLabel.svelte';
  import ModelPicker from '../../components/ModelPicker.svelte';
  import { getModelOptions } from '../../ipc';
  import { labelModels, modelAccessibleName, modelDisplayName } from '../../modelDisplay';
  import { resolveFavorites, toggleFavorite } from '../../modelPicker';
  import {
    START_WITH_AGENT_AUTO,
    applyStartWithAgentChoice,
    describeNewSessionDefaults,
    describeStartWithAgent,
    modelSelectValue,
    moveFavorite,
    removeFavoriteAt,
    resolveDefaultAgent,
    startWithAgentAgentValue,
    startWithAgentHostValue,
  } from '../../sessionDefaults';
  import { pickNamingModel } from '../../sessionTitles';
  import { ACTIVITY_DETAIL_OPTIONS } from '../../transcript';
  import type {
    ActivityDetailMode,
    AgentConfig,
    FavoriteModel,
    HostConfig,
    ModelOptionsResponse,
    NewSessionDefaults,
    ProjectConfig,
  } from '../../types';
  import ChoiceGroup from '../ChoiceGroup.svelte';
  import SettingGroup from '../SettingGroup.svelte';
  import SettingRow from '../SettingRow.svelte';
  import Switch from '../Switch.svelte';

  /**
   * What a chat shows, what a new session starts with, session naming, restart resume,
   * and (until Models gets its own page) favorite models.
   */
  interface Props {
    ui: {
      activityDetail: ActivityDetailMode;
      showMessageTimestamps: boolean;
      showMessageUsage: boolean;
      favoriteModels: FavoriteModel[];
      newSessionDefaults: NewSessionDefaults;
      showNewChatIdeas: boolean;
      autoResumeAfterRestart: boolean;
    };
    config: { hosts: HostConfig[]; agents: AgentConfig[]; projects: ProjectConfig[] };
    onUiChange: (patch: {
      activityDetail?: ActivityDetailMode;
      showMessageTimestamps?: boolean;
      showMessageUsage?: boolean;
      favoriteModels?: FavoriteModel[];
      newSessionDefaults?: NewSessionDefaults;
      showNewChatIdeas?: boolean;
      autoResumeAfterRestart?: boolean;
    }) => void | Promise<void>;
  }

  let { ui, config, onUiChange }: Props = $props();

  const defaults = $derived(ui.newSessionDefaults);
  const favorites = $derived(ui.favoriteModels);

  const activityChoices = ACTIVITY_DETAIL_OPTIONS.map((option) => ({
    value: option.id,
    label: option.label,
    title: option.description,
  }));

  let modelOptions = $state<ModelOptionsResponse | null>(null);
  let loadingModels = $state(false);
  let modelsError = $state<string | null>(null);
  let reloadTick = $state(0);
  let saveError = $state<string | null>(null);

  /** The agent a new session would start on, whose gateway is asked for its models. */
  const probeAgent = $derived(resolveDefaultAgent(defaults, config) ?? config.agents[0] ?? null);
  const probeAgentId = $derived(probeAgent?.id ?? null);

  $effect(() => {
    void reloadTick;
    modelOptions = null;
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
        modelsError = `Models could not be loaded: ${err instanceof Error ? err.message : String(err)}`;
      })
      .finally(() => {
        if (!cancelled) loadingModels = false;
      });
    return () => {
      cancelled = true;
    };
  });

  const status = $derived(describeNewSessionDefaults(defaults, config));
  const startAgent = $derived(describeStartWithAgent(defaults, config));

  /** The small model naming falls back to on this agent when none is chosen. */
  const automaticNaming = $derived(pickNamingModel(modelOptions));
  const namingMissing = $derived.by(() => {
    const chosen = defaults.namingModel;
    if (!chosen || !modelOptions) return false;
    const provider = modelOptions.providers.find((p) => p.slug === chosen.provider);
    if (!provider || provider.authenticated === false) return true;
    return ![...provider.models, ...provider.featuredModels].includes(chosen.model);
  });
  const resolvedFavorites = $derived(resolveFavorites(favorites, modelOptions));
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

{#snippet missingNote(what: string, instead: string, onClear: () => void)}
  <p class="flex w-full flex-wrap items-center gap-2 text-xs">
    <span class="iris-tint-warn rounded px-1.5 py-0.5 text-[11px] font-medium">No longer available</span>
    <span class="iris-muted">{what} {instead}</span>
    <button type="button" class="iris-control px-2 py-0.5 text-xs" onclick={onClear}>
      Clear
    </button>
  </p>
{/snippet}

<SettingGroup title="Reading">
  <SettingRow
    label="Agent activity"
    description="What stays on screen after the agent finishes: tool calls, reasoning, updates."
  >
    <ChoiceGroup
      label="Agent activity"
      value={ui.activityDetail}
      choices={activityChoices}
      onChange={(activityDetail) => void apply({ activityDetail })}
    />
  </SettingRow>

  <SettingRow label="Message times">
    <Switch
      label="Message times"
      checked={ui.showMessageTimestamps}
      onChange={(showMessageTimestamps) => void apply({ showMessageTimestamps })}
    />
  </SettingRow>

  <SettingRow label="Token count on replies">
    <Switch
      label="Token count on replies"
      checked={ui.showMessageUsage}
      onChange={(showMessageUsage) => void apply({ showMessageUsage })}
    />
  </SettingRow>
</SettingGroup>

<SettingGroup title="New sessions">
  <SettingRow
    label="Start with agent"
    description="Used when you start outside a project or agent."
    controlId="settings-start-with-agent"
  >
    <select
      id="settings-start-with-agent"
      class="iris-control max-w-full px-2.5 py-1.5 text-xs"
      value={startAgent.value}
      onchange={(e) =>
        setDefaults(applyStartWithAgentChoice(defaults, e.currentTarget.value, config.agents))}
    >
      <option value={START_WITH_AGENT_AUTO} selected={startAgent.value === START_WITH_AGENT_AUTO}>
        Same as the open session
      </option>
      {#each config.hosts as host (host.id)}
        {@const hostAgents = config.agents.filter((a) => a.hostId === host.id)}
        {@const hostValue = startWithAgentHostValue(host.id)}
        <optgroup label={host.name}>
          <option value={hostValue} selected={startAgent.value === hostValue}>
            First agent on {host.name}
          </option>
          {#each hostAgents as agent (agent.id)}
            {@const agentValue = startWithAgentAgentValue(agent.id)}
            <option value={agentValue} selected={startAgent.value === agentValue}>
              {agentLabel(agent)}
            </option>
          {/each}
        </optgroup>
      {/each}
      {#if startAgent.kind === 'missing-agent' || startAgent.kind === 'missing-host'}
        <option value={startAgent.value} selected>{startAgent.missingId} (no longer available)</option>
      {/if}
    </select>
    {#snippet below()}
      {#if startAgent.kind === 'missing-agent'}
        {@render missingNote(
          `The agent “${startAgent.missingId}” was removed.`,
          startAgent.host && config.agents.some((a) => a.hostId === startAgent.host!.id)
            ? `New sessions start on the first agent of ${startAgent.host.name} instead.`
            : "New sessions use the open session's agent instead.",
          () => setDefaults({ ...defaults, hostId: null, agentId: null }),
        )}
      {:else if startAgent.kind === 'missing-host'}
        {@render missingNote(
          `The gateway “${startAgent.missingId}” was removed.`,
          "New sessions use the open session's agent instead.",
          () => setDefaults({ ...defaults, hostId: null, agentId: null }),
        )}
      {:else if startAgent.kind === 'empty-host' && startAgent.host}
        <p class="w-full text-xs iris-muted">
          {startAgent.host.name} has no agents yet, so new sessions use the open session's agent.
        </p>
      {/if}
    {/snippet}
  </SettingRow>

  <SettingRow label="Start in project" controlId="settings-default-project">
    <select
      id="settings-default-project"
      class="iris-control max-w-full px-2.5 py-1.5 text-xs"
      value={defaults.projectId ?? ''}
      onchange={(e) => setDefaults({ ...defaults, projectId: e.currentTarget.value || null })}
    >
      <option value="" selected={!defaults.projectId}>Same as the open session</option>
      {#each config.projects as project (project.id)}
        <option value={project.id} selected={defaults.projectId === project.id} title={project.path}>
          {project.name}
        </option>
      {/each}
      {#if status.project === 'missing'}
        <option value={defaults.projectId} selected>{defaults.projectId} (no longer available)</option>
      {/if}
    </select>
    {#snippet below()}
      {#if status.project === 'missing'}
        {@render missingNote(
          `The project “${defaults.projectId}” was removed.`,
          "New sessions use the open session's project instead.",
          () => setDefaults({ ...defaults, projectId: null }),
        )}
      {/if}
    {/snippet}
  </SettingRow>

  <SettingRow
    label="Show ideas"
    description="Three ready-made requests under the message box."
  >
    <Switch
      label="Show ideas"
      checked={ui.showNewChatIdeas}
      onChange={(showNewChatIdeas) => void apply({ showNewChatIdeas })}
    />
  </SettingRow>
</SettingGroup>

<SettingGroup title="Session names">
  <SettingRow
    label="Name sessions for me"
    description="From your first message. A name you type is never replaced."
  >
    <Switch
      label="Name sessions for me"
      checked={defaults.autoName}
      onChange={(autoName) => setDefaults({ ...defaults, autoName })}
    />
  </SettingRow>

  <SettingRow
    label="Model that writes the names"
    controlId="settings-naming-model"
    sub
    dimmed={!defaults.autoName}
  >
    <ModelPicker
      triggerId="settings-naming-model"
      title="Naming Model"
      sourceNote={probeAgent
        ? `Models offered by ${probeAgent.name} on ${hostName(probeAgent.hostId)}. Naming uses a small number of tokens per session.`
        : null}
      defaultOption={{
        label: 'Automatic: small and fast',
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
        ? `Model that writes the names: ${modelAccessibleName(defaults.namingModel.model, { provider: defaults.namingModel.provider })}. Change model`
        : 'Model that writes the names: automatic. Change model'}
      onRefresh={probeAgentId ? () => (reloadTick += 1) : null}
      onToggleFavorite={(fav) => void apply({ favoriteModels: toggleFavorite(favorites, fav) })}
      onSelect={(selection) =>
        setDefaults({
          ...defaults,
          namingModel: selection ? { provider: selection.provider, model: selection.model } : null,
        })}
    />
    {#snippet below()}
      <p class="w-full text-xs iris-dim" aria-live="polite">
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
    {/snippet}
  </SettingRow>
</SettingGroup>

<SettingGroup title="After a restart">
  <SettingRow
    label="Continue interrupted sessions"
    description="Sessions waiting for your answer are left alone."
  >
    <Switch
      label="Continue interrupted sessions"
      checked={ui.autoResumeAfterRestart}
      onChange={(autoResumeAfterRestart) => void apply({ autoResumeAfterRestart })}
    />
  </SettingRow>
</SettingGroup>

<SettingGroup title="Favorite models" label="Favorite models" note="Star a model in the picker to add it here.">
  {#if favorites.length === 0}
    <p class="px-4 py-3.5 text-xs iris-muted">No favorite models yet.</p>
  {:else}
    <ol class="divide-y divide-[var(--glass-hairline)]">
      {#each resolvedFavorites as fav, i (modelSelectValue(fav))}
        {@const favName = modelAccessibleName(fav.model, { provider: fav.provider })}
        <li class="flex items-center gap-2 px-4 py-2.5">
          <span class="w-4 shrink-0 text-right font-mono text-[11px] iris-dim">{i + 1}</span>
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
                class="iris-pill shrink-0 px-1.5 py-0.5 text-[11px] iris-dim"
                title="Not offered by {probeAgent?.name ?? 'this agent'}; another agent may still offer it"
              >
                no longer available
              </span>
            {/if}
          </span>
          <button
            type="button"
            class="iris-control px-2 py-1 text-xs disabled:opacity-40"
            disabled={i === 0}
            aria-label="Move {favName} up"
            title="Move up"
            onclick={() => apply({ favoriteModels: moveFavorite(favorites, i, -1) })}
          >
            ↑
          </button>
          <button
            type="button"
            class="iris-control px-2 py-1 text-xs disabled:opacity-40"
            disabled={i === favorites.length - 1}
            aria-label="Move {favName} down"
            title="Move down"
            onclick={() => apply({ favoriteModels: moveFavorite(favorites, i, 1) })}
          >
            ↓
          </button>
          <button
            type="button"
            class="iris-control px-2.5 py-1 text-xs"
            aria-label="Remove {favName} from favorites"
            onclick={() => apply({ favoriteModels: removeFavoriteAt(favorites, i) })}
          >
            Remove
          </button>
        </li>
      {/each}
    </ol>
  {/if}
</SettingGroup>

{#if saveError}
  <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{saveError}</p>
{/if}
