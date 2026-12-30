<script lang="ts">
  import { onMount } from 'svelte';
  import ModelLabel from '../../components/ModelLabel.svelte';
  import ModelPicker from '../../components/ModelPicker.svelte';
  import {
    DEFAULT_COMPUTER_USE_ROUTE,
    setAgentComputerUse,
    setAgentFallbackModels,
    setAgentSubagentModel,
    setGlobalComputerUse,
    setGlobalDefaultModel,
    setGlobalFallbackModels,
    setGlobalSubagentModel,
  } from '../../agentModels';
  import { modelAccessibleName, modelDisplayName } from '../../modelDisplay';
  import { parseReasoningEffort, type ReasoningEffort } from '../../reasoningEffort';
  import type {
    AgentConfig,
    AgentSettings,
    FavoriteModel,
    HostConfig,
  } from '../../types';
  import AgentModelCard from './AgentModelCard.svelte';
  import ComputerUseModelRow from './ComputerUseModelRow.svelte';
  import FallbackModelsList from './FallbackModelsList.svelte';
  import { createAgentModelsController } from './agentModelsController.svelte';
  import AdvancedBlock from '../AdvancedBlock.svelte';
  import SettingGroup from '../SettingGroup.svelte';
  import { subagentSummary } from './hostDelegation';
  import { computerUseSummary } from './hostToolRoutes';

  const SUBAGENT_EFFORT_OPTIONS: ReadonlyArray<{ value: ReasoningEffort | ''; label: string }> = [
    { value: '', label: 'Inherit' },
    { value: 'none', label: 'Off' },
    { value: 'minimal', label: 'Minimal' },
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
    { value: 'xhigh', label: 'XHigh' },
    { value: 'max', label: 'Max' },
  ];

  interface Props {
    ui: { agentSettings: AgentSettings; favoriteModels: FavoriteModel[] };
    config: { hosts: HostConfig[]; agents: AgentConfig[] };
    onUiChange: (patch: {
      agentSettings?: AgentSettings;
      favoriteModels?: FavoriteModel[];
    }) => void | Promise<void>;
  }

  let { ui, config, onUiChange }: Props = $props();

  const settings = $derived(ui.agentSettings);
  const favorites = $derived(ui.favoriteModels);

  const ctrl = createAgentModelsController({
    getSettings: () => settings,
    getFavorites: () => favorites,
    getHosts: () => config.hosts,
    getAgents: () => config.agents,
    onUiChange: (patch) => onUiChange(patch),
  });

  // One batched request per host when the page is shown, and again when the roster changes.
  const agentIds = $derived(config.agents.map((a) => a.id).join('\u0000'));
  $effect(() => {
    void agentIds;
    ctrl.loadPendingAgents();
  });

  onMount(() => ctrl.startRecoveryPolling());

  const groups = $derived(
    config.hosts
      .map((host) => ({ host, agents: config.agents.filter((a) => a.hostId === host.id) }))
      .filter((group) => group.agents.length > 0),
  );
</script>

<p class="px-1 text-xs leading-relaxed iris-muted">
  The model a new session starts on, and the models tried in order when that model is
  unavailable. Default changes affect new sessions only. Hermes uses the fallback list
  on each agent's host for the next turn, including turns started outside Iris.
</p>

<!-- All agents -->
<SettingGroup
  title="All agents"
  note="Defaults for agents without an override."
  inert={ctrl.busy}
  data-agents-global
>
  {#if ctrl.checking.length || (ctrl.busy && !ctrl.confirming) || ctrl.anyLoading || (ctrl.unavailableCount > 0 && ctrl.merged)}
    <p class="px-4 py-2.5 text-xs iris-muted" role="status">
      {#if ctrl.checking.length}
        Checking host lists…
      {:else if ctrl.busy && !ctrl.confirming}
        Saving…
      {:else if ctrl.anyLoading}
        Loading models…
      {:else if ctrl.unavailableCount > 0 && ctrl.merged}
        {ctrl.unavailableCount === 1
          ? 'One agent could not be reached; its models are not listed.'
          : `${ctrl.unavailableCount} agents could not be reached; their models are not listed.`}
      {/if}
    </p>
  {/if}

  <div class="flex flex-wrap items-center justify-between gap-x-5 gap-y-2.5 px-4 py-3.5" data-setting-row data-global-default>
    <div class="min-w-[12rem] flex-1">
      <label for="agents-global-default" class="text-[13px] font-medium iris-ink">Default model</label>
      <p class="mt-0.5 text-xs leading-relaxed iris-muted">
        New sessions start on this model. An agent whose host does not offer it starts on
        its host's own default.
      </p>
    </div>
    <div class="min-w-0 max-w-full">
      <ModelPicker
        triggerId="agents-global-default"
        title="Default model for all agents"
        sourceNote={ctrl.globalSourceNote}
        defaultOption={{
          label: "Each agent's own default",
          hint: 'New sessions start on the model each host is configured to use.',
        }}
        currentModel={ctrl.globalDefault?.model ?? null}
        currentProvider={ctrl.globalDefault?.provider ?? null}
        options={ctrl.merged}
        loading={ctrl.anyLoading}
        loadError={ctrl.globalLoadError}
        {favorites}
        triggerClass="iris-control flex min-w-0 max-w-[20rem] items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs"
        triggerAriaLabel={ctrl.globalDefault
          ? `Default model for all agents: ${modelAccessibleName(ctrl.globalDefault.model, { provider: ctrl.globalDefault.provider })}. Change model`
          : "Default model for all agents: each agent's own default. Change model"}
        onRefresh={config.agents.length > 0 ? ctrl.reloadAll : null}
        onToggleFavorite={ctrl.handleToggleFavorite}
        onSelect={(selection) =>
          ctrl.save(
            setGlobalDefaultModel(
              settings,
              selection ? { provider: selection.provider, model: selection.model } : null,
            ),
          )}
      />
    </div>
    {#if ctrl.globalDefaultMissing && ctrl.globalDefault}
      <p class="w-full text-xs" data-global-warning="default">
        <span class="iris-tint-warn rounded px-1.5 py-0.5 text-[11px] font-medium">No longer offered</span>
        <span class="iris-muted">
          No host offers {modelDisplayName(ctrl.globalDefault.model, { provider: ctrl.globalDefault.provider })}
          now. The choice is kept and skipped until a host offers it again.
        </span>
      </p>
    {/if}
  </div>

  <div class="px-4 py-3.5" data-setting-row data-global-fallback>
    <div class="text-[13px] font-medium iris-ink">Fallback models</div>
    <p class="mt-0.5 text-xs leading-relaxed iris-muted">
      Updates only connected, writable agents that already use the global list.
    </p>
    <div class="mt-2">
      <FallbackModelsList
        chain={settings.global.fallbackModels}
        entries={ctrl.globalEntries}
        startModel={ctrl.globalDefault}
        options={ctrl.merged}
        loading={ctrl.anyLoading}
        loadError={ctrl.globalLoadError}
        {favorites}
        idPrefix="agents-global"
        subject="all agents"
        sourceNote={ctrl.globalSourceNote}
        onRefresh={config.agents.length > 0 ? ctrl.reloadAll : null}
        onToggleFavorite={ctrl.handleToggleFavorite}
        onChange={(chain) => ctrl.changeFallbacks(setGlobalFallbackModels(settings, chain))}
      />
    </div>
  </div>

  <div
    class="flex flex-wrap items-center justify-between gap-x-5 gap-y-2.5 px-4 py-3.5"
    data-setting-row
    data-global-subagent
  >
    <div class="min-w-[12rem] flex-1">
      <label for="agents-global-subagent" class="text-[13px] font-medium iris-ink">Sub-agent model</label>
      <p class="mt-0.5 text-xs leading-relaxed iris-muted">
        Default model and reasoning effort for delegated sub-agents. Updates connected, writable
        agents that already use the global setting.
      </p>
    </div>
    <div class="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
      <ModelPicker
        triggerId="agents-global-subagent"
        title="Sub-agent default model for all agents"
        sourceNote={ctrl.globalSourceNote}
        defaultOption={{
          label: 'Same as agent',
          hint: 'Sub-agents inherit the model of the agent that spawns them.',
        }}
        currentModel={ctrl.globalSubagent.model?.model ?? null}
        currentProvider={ctrl.globalSubagent.model?.provider ?? null}
        showReasoning={true}
        allowInheritEffort={true}
        reasoningEffort={ctrl.globalSubagent.reasoningEffort}
        options={ctrl.merged}
        loading={ctrl.anyLoading}
        loadError={ctrl.globalLoadError}
        {favorites}
        triggerClass="iris-control flex min-w-0 max-w-[20rem] items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs"
        triggerAriaLabel={ctrl.globalSubagent.model
          ? `Sub-agent model for all agents: ${modelAccessibleName(ctrl.globalSubagent.model.model, { provider: ctrl.globalSubagent.model.provider })}. Change model`
          : 'Sub-agent model for all agents: same as agent. Change model'}
        onRefresh={config.agents.length > 0 ? ctrl.reloadAll : null}
        onToggleFavorite={ctrl.handleToggleFavorite}
        onSelect={(selection) =>
          ctrl.changeSubagent(
            setGlobalSubagentModel(
              settings,
              selection
                ? {
                    model: { provider: selection.provider, model: selection.model },
                    reasoningEffort: parseReasoningEffort(selection.reasoningEffort) ?? null,
                  }
                : {
                    model: null,
                    reasoningEffort: ctrl.globalSubagent.reasoningEffort,
                  },
            ),
          )}
      />
      {#if ctrl.globalSubagent.model === null}
        <label class="flex items-center gap-1.5 text-[11px] iris-muted">
          <span>Effort</span>
          <select
            class="iris-control rounded-lg px-2 py-1 text-xs"
            aria-label="Sub-agent reasoning effort for all agents"
            data-global-subagent-effort
            value={ctrl.globalSubagent.reasoningEffort ?? ''}
            disabled={ctrl.busy}
            onchange={(e) =>
              void ctrl.changeSubagent(
                setGlobalSubagentModel(settings, {
                  model: null,
                  reasoningEffort:
                    parseReasoningEffort((e.currentTarget as HTMLSelectElement).value) ?? null,
                }),
              )}
          >
            {#each SUBAGENT_EFFORT_OPTIONS as opt (opt.value)}
              <option value={opt.value}>{opt.label}</option>
            {/each}
          </select>
        </label>
      {/if}
    </div>
    {#if ctrl.globalSubagentMissing && ctrl.globalSubagent.model}
      <p class="w-full text-[11px]" data-global-warning="subagent">
        <span class="iris-tint-warn rounded px-1.5 py-0.5 font-medium">No longer offered</span>
        <span class="iris-muted">
          No host offers {modelDisplayName(ctrl.globalSubagent.model.model, { provider: ctrl.globalSubagent.model.provider })}
          now. The choice is kept and skipped until a host offers it again.
        </span>
      </p>
    {/if}
    {#if ctrl.differingSubagents.length > 0}
      <ul class="w-full space-y-1 text-[11px]" data-global-subagent-differs>
        {#each ctrl.differingSubagents as agent (agent.id)}
          {@const host = ctrl.hostDelegationOf(agent.id)}
          <li class="flex flex-wrap items-center gap-x-2 gap-y-1" data-differs-agent={agent.id}>
            <span class="iris-tint-warn rounded px-1.5 py-0.5 font-medium">Different</span>
            <span class="min-w-0 iris-muted">
              <span class="iris-text">{agent.name}</span> on {ctrl.hostName(agent.hostId)}:
              {host.customEndpoint ? 'a custom endpoint set on the host' : subagentSummary(host.defaults)}
            </span>
            {#if host.writable && !host.customEndpoint}
              <button
                type="button"
                class="iris-control shrink-0 px-2 py-0.5 text-[11px]"
                aria-label="Use the All agents sub-agent setting for {agent.name}"
                disabled={ctrl.busy}
                onclick={() => ctrl.changeSubagent(setAgentSubagentModel(settings, agent, null), agent)}
              >
                {host.pushing ? 'Updating…' : 'Match'}
              </button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
    {#if ctrl.unverifiedSubagents.length > 0}
      <p class="w-full text-[11px] iris-muted" data-global-subagent-unverified>
        Could not check: {ctrl.unverifiedSubagents.map((a) => a.name).join(', ')}. These may use a
        different sub-agent setting.
      </p>
    {/if}
  </div>

  {#if ctrl.showGlobalComputerUse}
    <ComputerUseModelRow
      mode="global"
      idPrefix="agents-global"
      subject="all agents"
      sourceNote={ctrl.globalSourceNote}
      options={ctrl.merged}
      loading={ctrl.anyLoading}
      loadError={ctrl.globalLoadError}
      {favorites}
      busy={ctrl.busy}
      value={ctrl.globalComputerUse}
      warning={ctrl.globalComputerUseWarning}
      onRefresh={config.agents.length > 0 ? ctrl.reloadAll : null}
      onToggleFavorite={ctrl.handleToggleFavorite}
      onChange={(next) => ctrl.changeComputerUse(setGlobalComputerUse(settings, next))}
    />
  {/if}
</SettingGroup>

<!-- Each agent -->
{#if config.agents.length === 0}
  <SettingGroup label="Agents">
    <p class="px-4 py-3.5 text-xs iris-muted">
      No agents are configured yet. Add one under Agents &amp; projects.
    </p>
  </SettingGroup>
{:else}
  {#each groups as group (group.host.id)}
    <div class="space-y-4">
      {#if groups.length > 1}
        <h2
          class="px-0.5 text-[13px] font-semibold iris-ink"
          data-agents-host={group.host.id}
        >
          {group.host.name}
        </h2>
      {/if}
      {#each group.agents as agent (agent.id)}
      {@const state = ctrl.stateOf(agent.id)}
      <AgentModelCard
        {agent}
        hostName={group.host.name}
        {settings}
        options={state.options}
        loading={state.loading}
        loadError={state.error}
        {favorites}
        onRefresh={() => void ctrl.loadAgentBatch([agent.id])}
        onToggleFavorite={ctrl.handleToggleFavorite}
        onSettingsChange={ctrl.save}
        busy={ctrl.busy}
        checking={ctrl.checking.includes(agent.id)}
        hostChain={ctrl.hostChainOf(agent.id)}
        onFallbackChange={(chain) => ctrl.changeFallbacks(setAgentFallbackModels(settings, agent, chain), agent)}
        onRetry={() => ctrl.changeFallbacks(settings, agent, 'retry')}
        onAdoptHostChain={() => ctrl.changeFallbacks(
          setAgentFallbackModels(settings, agent, ctrl.hostChainOf(agent.id).chain), agent, 'keep',
        )}
        checkingSubagent={ctrl.checkingSubagent.includes(agent.id)}
        hostDelegation={ctrl.hostDelegationOf(agent.id)}
        onSubagentChange={(subagent) =>
          ctrl.changeSubagent(setAgentSubagentModel(settings, agent, subagent), agent)}
        onRetrySubagent={() => ctrl.changeSubagent(settings, agent, 'retry')}
        onAdoptHostSubagent={() =>
          ctrl.changeSubagent(
            setAgentSubagentModel(settings, agent, ctrl.hostDelegationOf(agent.id).defaults),
            agent,
            'keep',
          )}
        showComputerUse={ctrl.toolRoutesSupported[agent.id] ?? false}
        checkingComputerUse={ctrl.checkingComputerUse.includes(agent.id)}
        hostToolRoutes={ctrl.hostToolRoutesOf(agent.id)}
        onComputerUseChange={(route) =>
          ctrl.changeComputerUse(setAgentComputerUse(settings, agent, route), agent)}
        onRetryComputerUse={() => ctrl.changeComputerUse(settings, agent, 'retry')}
        onAdoptHostComputerUse={() =>
          ctrl.changeComputerUse(
            setAgentComputerUse(
              settings,
              agent,
              ctrl.hostToolRoutesOf(agent.id).route ?? DEFAULT_COMPUTER_USE_ROUTE,
            ),
            agent,
            'keep',
          )}
        delegationRouting={ctrl.delegationByAgent[agent.id] ?? null}
        savingDelegation={Boolean(ctrl.savingDelegation[agent.id])}
        delegationError={ctrl.delegationError[agent.id] ?? null}
        onChangeDelegationBackend={(backend) => ctrl.handleChangeDelegationBackend(agent.id, backend)}
      />
      {/each}
    </div>
  {/each}
{/if}

<!-- Saved settings of agents that are no longer configured -->
{#if ctrl.orphans.length > 0}
  <AdvancedBlock label="No longer available ({ctrl.orphans.length})" data-agents-orphans>
    <p class="px-4 py-3 text-xs leading-relaxed iris-muted">
      Settings saved for agents that are not configured any more. They are kept in case the
      agent comes back, and apply again if it does.
    </p>
    <ul class="divide-y divide-[var(--glass-hairline)]">
      {#each ctrl.orphans as entry (entry.hostId + '\u0000' + entry.agentId)}
        <li class="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
          <div class="min-w-0 flex-1 text-xs">
            <div class="iris-text">
              <span class="font-mono">{entry.agentId}</span>
              <span class="iris-dim">on</span>
              <span>{ctrl.hostName(entry.hostId)}</span>
            </div>
            <div class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs iris-muted">
              {#if entry.defaultModel}
                <span class="flex items-center gap-1">
                  Default:
                  <ModelLabel
                    model={entry.defaultModel.model}
                    provider={entry.defaultModel.provider}
                    size="dense"
                  />
                </span>
              {/if}
              {#if entry.fallbackModels}
                <span>
                  {entry.fallbackModels.length === 0
                    ? 'No fallback'
                    : `${entry.fallbackModels.length} fallback ${entry.fallbackModels.length === 1 ? 'model' : 'models'}`}
                </span>
              {/if}
              {#if entry.subagentModel}
                <span>Sub-agent: {subagentSummary(entry.subagentModel)}</span>
              {/if}
              {#if entry.computerUse}
                <span>Computer use: {computerUseSummary(entry.computerUse)}</span>
              {/if}
            </div>
          </div>
          <button
            type="button"
            class="iris-control px-2.5 py-1 text-xs"
            aria-label="Remove the saved settings of {entry.agentId} on {ctrl.hostName(entry.hostId)}"
            disabled={ctrl.busy}
            onclick={() => ctrl.removeOrphan(entry)}
          >
            Remove
          </button>
        </li>
      {/each}
    </ul>
  </AdvancedBlock>
{/if}

{#if ctrl.saveError}
  <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{ctrl.saveError}</p>
{/if}
