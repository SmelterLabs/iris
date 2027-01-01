<script lang="ts">
  import { onMount } from 'svelte';
  import ModelLabel from '../../components/ModelLabel.svelte';
  import ModelPicker from '../../components/ModelPicker.svelte';
  import {
    setAgentSubagentModel,
    setGlobalComputerUse,
    setGlobalDefaultModel,
    setGlobalFallbackModels,
    setGlobalSubagentModel,
  } from '../../agentModels';
  import { labelModels, modelAccessibleName, modelDisplayName } from '../../modelDisplay';
  import { resolveFavorites } from '../../modelPicker';
  import { parseReasoningEffort, type ReasoningEffort } from '../../reasoningEffort';
  import { modelSelectValue, moveFavorite, removeFavoriteAt } from '../../sessionDefaults';
  import type { AgentConfig, AgentSettings, FavoriteModel, HostConfig } from '../../types';
  import ComputerUseModelRow from '../agents/ComputerUseModelRow.svelte';
  import FallbackModelsList from '../agents/FallbackModelsList.svelte';
  import { createAgentModelsController } from '../agents/agentModelsController.svelte';
  import { subagentSummary } from '../agents/hostDelegation';
  import SettingGroup from '../SettingGroup.svelte';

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

  /**
   * Settings → Models: the default, fallback, sub-agent and computer-use models used by every
   * agent unless it sets its own, plus the user's favorite models list.
   */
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

  const agentIds = $derived(config.agents.map((a) => a.id).join('\u0000'));
  $effect(() => {
    void agentIds;
    ctrl.loadPendingAgents();
  });

  onMount(() => ctrl.startRecoveryPolling());

  const resolvedFavorites = $derived(resolveFavorites(favorites, ctrl.merged));
  const favoriteLabels = $derived(labelModels(resolvedFavorites));
</script>

<!-- All agents -->
<SettingGroup
  title="All agents"
  note="Used unless an agent sets its own."
  inert={ctrl.busy}
  data-agents-global
>
  {#if ctrl.checking.length || (ctrl.busy && !ctrl.confirming) || ctrl.anyLoading || (ctrl.unavailableCount > 0 && ctrl.merged)}
    <p class="px-4 py-2.5 text-xs iris-muted" role="status">
      {#if ctrl.checking.length}
        Checking gateway lists…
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
      <label for="agents-global-default" class="text-scaled-[13px] font-medium iris-ink">Default model</label>
      <p class="mt-0.5 text-xs leading-relaxed iris-muted">
        What new sessions start on. Changes affect new sessions only.
      </p>
    </div>
    <div class="min-w-0 max-w-full">
      <ModelPicker
        triggerId="agents-global-default"
        title="Default model for all agents"
        sourceNote={ctrl.globalSourceNote}
        defaultOption={{
          label: "Each agent's own default",
          hint: 'New sessions start on the model each gateway is configured to use.',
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
        <span class="iris-tint-warn rounded px-1.5 py-0.5 text-scaled-[11px] font-medium">No longer offered</span>
        <span class="iris-muted">
          No gateway offers {modelDisplayName(ctrl.globalDefault.model, { provider: ctrl.globalDefault.provider })}
          now. The choice is kept and skipped until a gateway offers it again.
        </span>
      </p>
    {/if}
  </div>

  <div class="px-4 py-3.5" data-setting-row data-global-fallback>
    <div class="text-scaled-[13px] font-medium iris-ink">Fallback models</div>
    <p class="mt-0.5 text-xs leading-relaxed iris-muted">
      Tried in order when the default model is unavailable.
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
      <label for="agents-global-subagent" class="text-scaled-[13px] font-medium iris-ink">Sub-agent model</label>
      <p class="mt-0.5 text-xs leading-relaxed iris-muted">
        Default model and effort for delegated sub-agents.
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
        <label class="flex items-center gap-1.5 text-xs iris-muted">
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
      <p class="w-full text-xs" data-global-warning="subagent">
        <span class="iris-tint-warn rounded px-1.5 py-0.5 text-scaled-[11px] font-medium">No longer offered</span>
        <span class="iris-muted">
          No gateway offers {modelDisplayName(ctrl.globalSubagent.model.model, { provider: ctrl.globalSubagent.model.provider })}
          now. The choice is kept and skipped until a gateway offers it again.
        </span>
      </p>
    {/if}
    {#if ctrl.differingSubagents.length > 0}
      <ul class="w-full space-y-1 text-xs" data-global-subagent-differs>
        {#each ctrl.differingSubagents as agent (agent.id)}
          {@const host = ctrl.hostDelegationOf(agent.id)}
          <li class="flex flex-wrap items-center gap-x-2 gap-y-1" data-differs-agent={agent.id}>
            <span class="iris-tint-warn rounded px-1.5 py-0.5 text-scaled-[11px] font-medium">Different</span>
            <span class="min-w-0 iris-muted">
              <span class="iris-text">{agent.name}</span> on {ctrl.hostName(agent.hostId)}:
              {host.customEndpoint ? 'a custom endpoint set on the gateway' : subagentSummary(host.defaults)}
            </span>
            {#if host.writable && !host.customEndpoint}
              <button
                type="button"
                class="iris-control shrink-0 px-2 py-0.5 text-xs"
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
      <p class="w-full text-xs iris-muted" data-global-subagent-unverified>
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

<!-- Favorite models -->
<SettingGroup title="Favorite models" label="Favorite models" note="Star a model in any picker to add it here.">
  {#if favorites.length === 0}
    <p class="px-4 py-3.5 text-xs iris-muted">No favorite models yet.</p>
  {:else}
    <ol class="divide-y divide-[var(--glass-hairline)]">
      {#each resolvedFavorites as fav, i (modelSelectValue(fav))}
        {@const favName = modelAccessibleName(fav.model, { provider: fav.provider })}
        <li class="flex items-center gap-2 px-4 py-2.5">
          <span class="w-4 shrink-0 text-right font-mono text-scaled-[11px] iris-dim">{i + 1}</span>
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
                class="iris-pill shrink-0 px-1.5 py-0.5 text-scaled-[11px] iris-dim"
                title="Not offered by any connected gateway right now"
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
            onclick={() => void ctrl.apply({ favoriteModels: moveFavorite(favorites, i, -1) })}
          >
            ↑
          </button>
          <button
            type="button"
            class="iris-control px-2 py-1 text-xs disabled:opacity-40"
            disabled={i === favorites.length - 1}
            aria-label="Move {favName} down"
            title="Move down"
            onclick={() => void ctrl.apply({ favoriteModels: moveFavorite(favorites, i, 1) })}
          >
            ↓
          </button>
          <button
            type="button"
            class="iris-control px-2.5 py-1 text-xs"
            aria-label="Remove {favName} from favorites"
            onclick={() => void ctrl.apply({ favoriteModels: removeFavoriteAt(favorites, i) })}
          >
            Remove
          </button>
        </li>
      {/each}
    </ol>
  {/if}
</SettingGroup>

{#if ctrl.saveError}
  <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{ctrl.saveError}</p>
{/if}
