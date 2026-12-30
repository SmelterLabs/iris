<script lang="ts">
  import { agentColorStyle } from '../../agentColor';
  import type { Snippet } from 'svelte';
  import ModelLabel from '../../components/ModelLabel.svelte';
  import ModelPicker from '../../components/ModelPicker.svelte';
  import {
    applicableComputerUse,
    applicableSubagentModel,
    DEFAULT_COMPUTER_USE_ROUTE,
    describeChain,
    EMPTY_SUBAGENT_MODEL,
    MAX_FALLBACK_MODELS,
    findAgentOverride,
    gatewayChainFor,
    gatewayComputerUseFor,
    gatewaySubagentModelFor,
    modelAvailability,
    resolveDefaultModel,
    setAgentComputerUse,
    setAgentDefaultModel,
    setAgentFallbackModels,
    setAgentSubagentModel,
  } from '../../agentModels';
  import { modelAccessibleName, modelDisplayName } from '../../modelDisplay';
  import { effortText, parseReasoningEffort, type ReasoningEffort } from '../../reasoningEffort';
  import type {
    AgentConfig,
    AgentSettings,
    ComputerUseRouteConfig,
    DelegationRoutingResponse,
    FavoriteModel,
    ModelOptionsResponse,
    SubagentModelConfig,
  } from '../../types';
  import { chainSource, chainNames, type HostChainView } from './hostChain';
  import {
    delegationSource,
    subagentSummary,
    UNKNOWN_HOST_DELEGATION,
    type HostDelegationView,
  } from './hostDelegation';
  import {
    computerUseSource,
    computerUseSummary,
    UNKNOWN_HOST_TOOL_ROUTES,
    type HostToolRoutesView,
  } from './hostToolRoutes';
  import ComputerUseModelRow from './ComputerUseModelRow.svelte';
  import FallbackModelsList from './FallbackModelsList.svelte';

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
   * One agent's settings card. Today it holds the model settings; a further setting is
   * added as another row of the same shape (label and help on the left, control on the
   * right), or through the `extra` snippet.
   */
  interface Props {
    agent: AgentConfig;
    hostName: string;
    settings: AgentSettings;
    /** The agent's own model list; null while loading or when its host cannot be reached. */
    options: ModelOptionsResponse | null;
    loading: boolean;
    /** Why the model list could not be loaded, when it could not. */
    loadError: string | null;
    favorites: FavoriteModel[];
    onRefresh: () => void;
    onToggleFavorite: (fav: FavoriteModel) => void;
    onSettingsChange: (next: AgentSettings) => void;
    busy: boolean;
    checking: boolean;
    hostChain: HostChainView;
    onFallbackChange: (chain: FavoriteModel[] | null) => Promise<void>;
    onRetry: () => void;
    onAdoptHostChain: () => void;
    checkingSubagent?: boolean;
    hostDelegation?: HostDelegationView;
    onSubagentChange?: (subagent: SubagentModelConfig | null) => Promise<void> | void;
    onRetrySubagent?: () => void;
    onAdoptHostSubagent?: () => void;
    /** Whether this agent's host has reported that it supports computer-use routing. */
    showComputerUse?: boolean;
    checkingComputerUse?: boolean;
    hostToolRoutes?: HostToolRoutesView;
    onComputerUseChange?: (route: ComputerUseRouteConfig | null) => Promise<void> | void;
    onRetryComputerUse?: () => void;
    onAdoptHostComputerUse?: () => void;
    delegationRouting?: DelegationRoutingResponse | null;
    savingDelegation?: boolean;
    delegationError?: string | null;
    onChangeDelegationBackend?: (backend: string) => Promise<void> | void;
    /** Further rows for this agent, rendered below the model settings. */
    extra?: Snippet;
  }

  let {
    agent,
    hostName,
    settings,
    options,
    loading,
    loadError,
    favorites,
    onRefresh,
    onToggleFavorite,
    onSettingsChange,
    busy,
    checking,
    hostChain,
    onFallbackChange,
    onRetry,
    onAdoptHostChain,
    checkingSubagent = false,
    hostDelegation = UNKNOWN_HOST_DELEGATION,
    onSubagentChange = () => {},
    onRetrySubagent = () => {},
    onAdoptHostSubagent = () => {},
    showComputerUse = false,
    checkingComputerUse = false,
    hostToolRoutes = UNKNOWN_HOST_TOOL_ROUTES,
    onComputerUseChange = () => {},
    onRetryComputerUse = () => {},
    onAdoptHostComputerUse = () => {},
    delegationRouting = null,
    savingDelegation = false,
    delegationError = null,
    onChangeDelegationBackend = () => {},
    extra,
  }: Props = $props();

  const override = $derived(findAgentOverride(settings, agent));
  const resolved = $derived(resolveDefaultModel(settings, agent, options));
  // What the agent would use without a default of its own.
  const inherited = $derived(
    resolveDefaultModel(setAgentDefaultModel(settings, agent, null), agent, options),
  );
  const ownDefault = $derived(override?.defaultModel ?? null);
  const ownDefaultMissing = $derived(
    resolved.candidates.some((c) => c.source === 'agent' && c.availability === 'missing'),
  );
  const globalDefaultMissing = $derived(
    !ownDefault && inherited.candidates.some((c) => c.availability === 'missing'),
  );

  /** The inherited value shown in the picker: the global default, else the host's own. */
  const inheritedShown = $derived.by(() => {
    if (inherited.model) return { model: inherited.model, label: 'inherited' };
    // An unverified global default is still what the agent is set to inherit.
    if (!inherited.verified && settings.global.defaultModel) {
      return { model: settings.global.defaultModel, label: 'inherited' };
    }
    if (inherited.hostDefault) return { model: inherited.hostDefault, label: 'host default' };
    return { model: null, label: 'Host default' };
  });

  const source = $derived(chainSource(settings, agent, options, hostChain));
  const chain = $derived(hostChain.chain);
  const startModel = $derived(resolved.model ?? resolved.hostDefault);
  const entries = $derived(describeChain(chain, startModel, options));
  const tooLong = $derived(chain.length > MAX_FALLBACK_MODELS);
  const editable = $derived(hostChain.writable && options && !loading && !tooLong);
  const globalTarget = $derived(
    gatewayChainFor(setAgentFallbackModels(settings, agent, null), agent, options, chain) ?? [],
  );
  const retryTarget = $derived(gatewayChainFor(settings, agent, options, chain) ?? []);
  let editingHost = $state(false);

  async function change(chain: FavoriteModel[] | null) {
    await onFallbackChange(chain);
    // Cancelling a clear must leave the host editor and its focused row in place.
    if (source !== 'host') editingHost = false;
  }

  const profileLabel = $derived(agent.profile ? `/p/${agent.profile}` : 'root');
  const sourceNote = $derived(`Models offered by ${agent.name} on ${hostName}`);
  const idPrefix = $derived(`agent-models-${agent.hostId}-${agent.id}`);

  function nameOf(model: FavoriteModel): string {
    return modelDisplayName(model.model, { provider: model.provider });
  }

  /** What new sessions start on, in words, for the note under a skipped choice. */
  const startsOn = $derived(
    resolved.model ? nameOf(resolved.model) : "the host's own default",
  );

  // --- Sub-agent default model & reasoning effort ---
  const subSource = $derived(delegationSource(settings, agent, options, hostDelegation));
  const ownSubagent = $derived(override?.subagentModel ?? null);
  const globalSubagent = $derived(settings.global.subagentModel ?? EMPTY_SUBAGENT_MODEL);
  const savedSubagent = $derived(applicableSubagentModel(settings, agent));
  const displayedSubagent = $derived(
    hostDelegation.status === 'ready' ? hostDelegation.defaults : savedSubagent,
  );
  const subagentEditable = $derived(
    hostDelegation.status === 'ready' &&
      hostDelegation.writable &&
      !hostDelegation.customEndpoint &&
      !hostDelegation.pushing,
  );
  const ownSubagentMissing = $derived(
    ownSubagent?.model != null && modelAvailability(options, ownSubagent.model) === 'missing',
  );
  const globalSubagentMissing = $derived(
    ownSubagent === null &&
      globalSubagent.model !== null &&
      modelAvailability(options, globalSubagent.model) === 'missing',
  );
  const hostSubagentMissing = $derived(
    !ownSubagentMissing &&
      !globalSubagentMissing &&
      hostDelegation.status === 'ready' &&
      hostDelegation.defaults.model !== null &&
      modelAvailability(options, hostDelegation.defaults.model) === 'missing',
  );
  const globalSubagentTarget = $derived(
    gatewaySubagentModelFor(
      setAgentSubagentModel(settings, agent, null),
      agent,
      options,
      hostDelegation.defaults,
    ) ?? EMPTY_SUBAGENT_MODEL,
  );
  const retrySubagentTarget = $derived(
    gatewaySubagentModelFor(settings, agent, options, hostDelegation.defaults) ?? EMPTY_SUBAGENT_MODEL,
  );
  const namedRoutesOverrideDefault = $derived(
    Boolean(
      delegationRouting?.supported &&
        (delegationRouting.configured === 'model_map' ||
          delegationRouting.configured === 'profile_routes'),
    ),
  );

  // --- Computer use model routing ---
  const cuSource = $derived(computerUseSource(settings, agent, options, hostToolRoutes));
  const ownComputerUse = $derived(override?.computerUse ?? null);
  const globalComputerUse = $derived(settings.global.computerUse ?? DEFAULT_COMPUTER_USE_ROUTE);
  const savedComputerUse = $derived(applicableComputerUse(settings, agent));
  const displayedComputerUse = $derived(
    hostToolRoutes.status === 'ready'
      ? (hostToolRoutes.route ?? DEFAULT_COMPUTER_USE_ROUTE)
      : savedComputerUse,
  );
  const cuWarning = $derived.by(() => {
    if (
      ownComputerUse?.enabled &&
      ownComputerUse.model &&
      modelAvailability(options, ownComputerUse.model) === 'missing'
    ) {
      return {
        badge: 'Not offered',
        message: `${hostName} does not offer ${nameOf(ownComputerUse.model)}. The saved choice is kept while computer-use routing stays off here.`,
      };
    }
    if (
      ownComputerUse === null &&
      globalComputerUse.enabled &&
      globalComputerUse.model &&
      modelAvailability(options, globalComputerUse.model) === 'missing'
    ) {
      return {
        badge: 'Not offered',
        message: `${hostName} does not offer the global computer-use model, ${nameOf(globalComputerUse.model)}, so computer-use routing stays off here.`,
      };
    }
    if (
      hostToolRoutes.status === 'ready' &&
      hostToolRoutes.route?.enabled &&
      hostToolRoutes.route.model &&
      modelAvailability(options, hostToolRoutes.route.model) === 'missing'
    ) {
      return {
        badge: 'Not offered',
        message: `${hostName} does not list ${nameOf(hostToolRoutes.route.model)} in its model catalog.`,
      };
    }
    return null;
  });
  const globalComputerUseTarget = $derived(
    gatewayComputerUseFor(
      setAgentComputerUse(settings, agent, null),
      agent,
      options,
      hostToolRoutes.route,
    ) ?? null,
  );
  const retryComputerUseTarget = $derived(
    gatewayComputerUseFor(settings, agent, options, hostToolRoutes.route) ?? null,
  );
</script>

<section
  inert={busy}
  class="iris-card iris-setting-card"
  aria-label="{agent.name} on {hostName}"
  data-agent-card="{agent.hostId}/{agent.id}"
>
  <header class="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 py-3">
    <span class="iris-agent-dot h-2.5 w-2.5 shrink-0 rounded-full" style={agentColorStyle(agent.color)} aria-hidden="true"></span>
    <h3 class="text-[13px] font-semibold iris-ink">{agent.name}</h3>
    <span class="font-mono text-xs iris-dim">{profileLabel}</span>
    {#if loading}
      <span class="text-xs iris-dim" role="status">Loading models…</span>
    {:else if loadError}
      <span class="text-xs iris-dim" role="status" title={loadError} data-agent-unavailable>
        Model list unavailable
      </span>
      <button type="button" class="iris-control px-2.5 py-1 text-xs" onclick={onRefresh}>
        Try again
      </button>
    {/if}
  </header>

  <!-- Default model -->
  <div class="flex flex-wrap items-center justify-between gap-x-5 gap-y-2.5 px-4 py-3.5" data-setting-row data-agent-default>
    <div class="min-w-[12rem] flex-1">
      <label for="{idPrefix}-default" class="text-[13px] font-medium iris-ink">Default model</label>
      <p class="mt-0.5 text-xs leading-relaxed iris-muted">
        {#if ownDefault}
          Set for this agent.
        {:else}
          Inherited. Pick a model to set one for this agent.
        {/if}
      </p>
    </div>
    <div class="flex min-w-0 max-w-full items-center gap-1.5">
      <ModelPicker
        triggerId="{idPrefix}-default"
        title="Default model for {agent.name}"
        {sourceNote}
        defaultOption={{
          label: inheritedShown.label,
          hint: 'Use the default set for all agents; without one, the host decides.',
          model: inheritedShown.model?.model ?? null,
          provider: inheritedShown.model?.provider ?? null,
          triggerOrder: 'model-first',
        }}
        currentModel={ownDefault?.model ?? null}
        currentProvider={ownDefault?.provider ?? null}
        {options}
        {loading}
        {loadError}
        {favorites}
        triggerClass="iris-control flex min-w-0 max-w-[20rem] items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs"
        triggerAriaLabel={ownDefault
          ? `Default model for ${agent.name}: ${modelAccessibleName(ownDefault.model, { provider: ownDefault.provider })}. Change model`
          : `Default model for ${agent.name}: ${inheritedShown.model ? `${modelAccessibleName(inheritedShown.model.model, { provider: inheritedShown.model.provider })}, ` : ''}${inheritedShown.label.toLowerCase()}. Change model`}
        {onRefresh}
        {onToggleFavorite}
        onSelect={(selection) =>
          onSettingsChange(
            setAgentDefaultModel(
              settings,
              agent,
              selection ? { provider: selection.provider, model: selection.model } : null,
            ),
          )}
      />
      {#if ownDefault}
        <button
          type="button"
          class="iris-control shrink-0 px-2 py-1 text-[11px]"
          aria-label="Use the global default model for {agent.name}"
          data-agent-clear-default
          onclick={() => onSettingsChange(setAgentDefaultModel(settings, agent, null))}
        >
          Use global
        </button>
      {/if}
    </div>
    {#if ownDefaultMissing && ownDefault}
      <p class="w-full text-[11px]" data-agent-warning="default">
        <span class="iris-tint-warn rounded px-1.5 py-0.5 font-medium">Not offered</span>
        <span class="iris-muted">
          {hostName} no longer offers {nameOf(ownDefault)}. The choice is kept and skipped: new
          sessions start on {startsOn}.
        </span>
      </p>
    {:else if globalDefaultMissing && settings.global.defaultModel}
      <p class="w-full text-[11px]" data-agent-warning="default">
        <span class="iris-tint-warn rounded px-1.5 py-0.5 font-medium">Not offered</span>
        <span class="iris-muted">
          {hostName} does not offer the global default, {nameOf(settings.global.defaultModel)}, so
          this agent starts on its host's own default.
        </span>
      </p>
    {/if}
  </div>

  <!-- Only the profile response supplies rows, including the starting point of an edit. -->
  <div
    class="px-4 py-3.5"
    data-setting-row
    data-agent-fallback={source === 'agent' ? 'own' : source === 'global' ? 'inherited' : source ?? 'unknown'}
    data-agent-host-chain={hostChain.status}
  >
    <div class="flex flex-wrap items-center justify-between gap-x-5 gap-y-2">
      <div class="min-w-[12rem] flex-1">
        <div class="text-[13px] font-medium iris-ink">Fallback models</div>
        <p class="mt-0.5 text-xs leading-relaxed iris-muted">
          {#if checking}
            <span role="status">Checking fallbacks on {hostName}…</span>
          {:else if hostChain.pushing}
            <span role="status">Updating {hostName}… Last confirmed list below.</span>
          {:else if hostChain.status === 'loading'}
            <span role="status">Checking fallbacks on {hostName}…</span>
          {:else if hostChain.status === 'absent'}
            {hostName} keeps its own fallback configuration. Install the Iris gateway bridge to see it here.
          {:else if hostChain.status === 'unavailable'}
            <span role="status">Could not verify fallbacks on {hostName}.</span>
          {:else if hostChain.pushError}
            Current list on {hostName}. The update is unconfirmed.
          {:else if source === 'host'}
            <span data-agent-host-differs>Configured directly on {hostName}. This list differs from Iris settings.</span>
          {:else if source === 'global'}
            Inherited from All agents.
          {:else}
            Set for this agent. It replaces the global list.
          {/if}
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-1.5">
        {#if hostChain.status === 'unavailable' && !loadError}
          <button type="button" class="iris-control px-2 py-1 text-[11px]" onclick={onRefresh}>
            Try again
          </button>
        {:else if editable && !hostChain.pushing}
          {#if source === 'global'}
            <button
              type="button"
              class="iris-control px-2 py-1 text-[11px]"
              aria-label="Set fallback models for {agent.name}"
              data-agent-own-fallback
              onclick={onAdoptHostChain}
            >
              Set for this agent
            </button>
            {#if chain.length}
              <button
                type="button"
                class="iris-control px-2 py-1 text-[11px]"
                aria-label="Clear fallbacks for {agent.name}"
                data-agent-no-fallback
                onclick={() => change([])}
              >
                Clear fallbacks
              </button>
            {/if}
          {:else}
            {#if source === 'host'}
              <button type="button" class="iris-control px-2 py-1 text-[11px]"
                onclick={() => (editingHost = !editingHost)}>
                {editingHost ? 'Cancel edit' : 'Edit this list'}
              </button>
              <button
                type="button"
                class="iris-control px-2 py-1 text-[11px]"
                title="Save this as the agent’s list in Iris without changing {hostName}"
                data-agent-adopt-chain
                onclick={onAdoptHostChain}
              >
                Keep host list
              </button>
            {/if}
            {#if !hostChain.pushError || override?.fallbackModels}
              <button
                type="button"
                class="iris-control px-2 py-1 text-[11px]"
                title={globalTarget.length ? chainNames(globalTarget) : 'The global list has no models available here.'}
                data-agent-clear-fallback
                onclick={() => change(null)}
              >
                {#if globalTarget.length}
                  Use global ({globalTarget.length} {globalTarget.length === 1 ? 'model' : 'models'})
                {:else}
                  {chain.length ? 'Use global and clear fallbacks' : 'Use global (empty)'}
                {/if}
              </button>
            {/if}
          {/if}
        {/if}
      </div>
    </div>

    {#if hostChain.status === 'ready'}
      <div class="mt-2">
        {#if editable && !hostChain.pushing && (source === 'agent' || (source === 'host' && editingHost))}
          <FallbackModelsList
            {chain}
            {entries}
            {startModel}
            {options}
            {loading}
            {loadError}
            {favorites}
            {idPrefix}
            subject={agent.name}
            {sourceNote}
            {hostName}
            {onRefresh}
            {onToggleFavorite}
            onChange={change}
          />
        {:else if !chain.length}
          <p class="text-[11px] iris-dim">No fallback{source === 'global' ? ' · inherited' : ''}</p>
        {:else}
          <ol class="space-y-1" data-agent-inherited-chain={source === 'global' ? '' : undefined}
            aria-label="Fallback models for {agent.name}">
            {#each entries as entry, i (entry.model.provider + '\u0000' + entry.model.model)}
              <li class="flex flex-wrap items-center gap-1.5 text-xs iris-muted" data-fallback-state={entry.state}>
                <span class="w-4 shrink-0 text-right font-mono text-[10px] iris-dim">{i + 1}</span>
                <ModelLabel model={entry.model.model} provider={entry.model.provider} />
                {#if source === 'global'}
                  <span class="text-[11px] iris-dim">· inherited</span>
                {/if}
                {#if entry.state === 'missing'}
                  <span class="iris-tint-warn rounded px-1.5 py-0.5 text-[10px] font-medium" data-agent-warning="fallback">
                    Not listed by {hostName}
                  </span>
                {:else if entry.state === 'duplicate'}
                  <span class="iris-pill px-1.5 py-0.5 text-[10px] iris-dim">same as default · skipped</span>
                {/if}
              </li>
            {/each}
          </ol>
        {/if}
      </div>
      {#if !hostChain.pushing}
        <p class="mt-2 text-[11px] leading-relaxed iris-dim" data-agent-host-in-sync={source !== 'host' ? '' : undefined}>
          In use on {hostName}.
          {#if !hostChain.writable}
            Read-only. This host cannot save changes from Iris.
          {:else if tooLong}
            Edit this list on the host. Iris can save up to {MAX_FALLBACK_MODELS} models.
          {:else if source === 'global' && chain.length < settings.global.fallbackModels.length}
            Only models offered here are included.
          {:else if source === 'host' && editingHost}
            Changes save immediately for this agent.
          {/if}
        </p>
      {/if}
    {/if}
    {#if hostChain.pushError && !hostChain.pushing}
      <div class="mt-2 text-[11px] iris-muted" role="status" data-agent-host-chain-error>
        Saved in Iris. Could not update {hostName}. {hostChain.pushError}
        {#if editable}
          <button type="button" class="iris-control ml-1 max-w-full break-words px-2 py-0.5 text-[11px]" onclick={onRetry}>
            {retryTarget.length ? `Retry with ${chainNames(retryTarget)}` : 'Retry clearing fallbacks'}
          </button>
        {/if}
      </div>
    {/if}
  </div>

  <!-- Sub-agent default model, reasoning effort, and delegation routing -->
  <div
    class="px-4 py-3.5"
    data-setting-row
    data-agent-subagent={subSource === 'agent' ? 'own' : subSource === 'global' ? 'inherited' : subSource ?? 'unknown'}
    data-agent-host-delegation={hostDelegation.status}
  >
    <div class="flex flex-wrap items-center justify-between gap-x-5 gap-y-2.5">
      <div class="min-w-[12rem] flex-1">
        <label for="{idPrefix}-subagent" class="text-[13px] font-medium iris-ink">
          Sub-agent model &amp; effort
        </label>
        <p class="mt-0.5 text-xs leading-relaxed iris-muted">
          {#if checkingSubagent || hostDelegation.status === 'loading'}
            <span role="status">Checking sub-agent settings on {hostName}…</span>
          {:else if hostDelegation.pushing}
            <span role="status">Updating {hostName}…</span>
          {:else if hostDelegation.status === 'absent'}
            {hostName} keeps its own sub-agent settings. Update or install the Iris gateway bridge to sync them here.
          {:else if hostDelegation.status === 'unavailable'}
            <span role="status">Could not verify sub-agent settings on {hostName}.</span>
          {:else if hostDelegation.pushError}
            Current setting on {hostName}. The update is unconfirmed.
          {:else if subSource === 'host'}
            <span data-agent-subagent-host-differs>
              Configured directly on {hostName}. Differs from Iris settings.
            </span>
          {:else if subSource === 'global'}
            Inherited from All agents.
          {:else}
            Set for this agent.
          {/if}
        </p>
      </div>
      <div class="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
        {#if hostDelegation.status === 'unavailable' && !loadError}
          <button type="button" class="iris-control px-2 py-1 text-[11px]" onclick={onRefresh}>
            Try again
          </button>
        {:else if subagentEditable}
          <ModelPicker
            triggerId="{idPrefix}-subagent"
            title="Sub-agent default model for {agent.name}"
            {sourceNote}
            defaultOption={{
              label: 'Same as agent',
              hint: "Sub-agents use this agent's model.",
            }}
            currentModel={displayedSubagent.model?.model ?? null}
            currentProvider={displayedSubagent.model?.provider ?? null}
            showReasoning={true}
            allowInheritEffort={true}
            reasoningEffort={displayedSubagent.reasoningEffort}
            {options}
            {loading}
            {loadError}
            {favorites}
            triggerClass="iris-control flex min-w-0 max-w-[20rem] items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs"
            triggerAriaLabel={displayedSubagent.model
              ? `Sub-agent model for ${agent.name}: ${modelAccessibleName(displayedSubagent.model.model, { provider: displayedSubagent.model.provider })}. Change model`
              : `Sub-agent model for ${agent.name}: same as agent. Change model`}
            {onRefresh}
            {onToggleFavorite}
            onSelect={(selection) =>
              onSubagentChange(
                selection
                  ? {
                      model: { provider: selection.provider, model: selection.model },
                      reasoningEffort: parseReasoningEffort(selection.reasoningEffort) ?? null,
                    }
                  : {
                      model: null,
                      reasoningEffort: displayedSubagent.reasoningEffort,
                    },
              )}
          />
          {#if displayedSubagent.model === null}
            <label class="flex items-center gap-1.5 text-[11px] iris-muted">
              <span>Effort</span>
              <select
                class="iris-control rounded-lg px-2 py-1 text-xs"
                aria-label="Sub-agent reasoning effort for {agent.name}"
                data-agent-subagent-effort
                value={displayedSubagent.reasoningEffort ?? ''}
                disabled={busy}
                onchange={(e) =>
                  void onSubagentChange({
                    model: null,
                    reasoningEffort:
                      parseReasoningEffort((e.currentTarget as HTMLSelectElement).value) ?? null,
                  })}
              >
                {#each SUBAGENT_EFFORT_OPTIONS as opt (opt.value)}
                  <option value={opt.value}>{opt.label}</option>
                {/each}
              </select>
            </label>
          {/if}
          {#if subSource === 'host'}
            <button
              type="button"
              class="iris-control shrink-0 px-2 py-1 text-[11px]"
              title="Save this as the agent's sub-agent setting in Iris without changing {hostName}"
              data-agent-adopt-subagent
              onclick={onAdoptHostSubagent}
            >
              Keep host setting
            </button>
          {/if}
          {#if subSource === 'agent' || subSource === 'host'}
            <button
              type="button"
              class="iris-control shrink-0 px-2 py-1 text-[11px]"
              title={subagentSummary(globalSubagentTarget)}
              aria-label="Use the global sub-agent setting for {agent.name}"
              data-agent-clear-subagent
              onclick={() => void onSubagentChange(null)}
            >
              Use global
            </button>
          {/if}
        {:else if hostDelegation.status === 'ready' && hostDelegation.customEndpoint}
          <span class="text-xs iris-muted" data-agent-subagent-custom-endpoint>
            Custom endpoint{hostDelegation.defaults.reasoningEffort
              ? ` · ${effortText(hostDelegation.defaults.reasoningEffort).name}`
              : ''}
          </span>
        {:else if hostDelegation.status === 'ready'}
          <span class="text-xs iris-muted" data-agent-subagent-readonly>
            {subagentSummary(hostDelegation.defaults)}
          </span>
        {/if}
      </div>
    </div>

    {#if ownSubagentMissing && ownSubagent?.model}
      <p class="mt-1.5 text-[11px]" data-agent-warning="subagent">
        <span class="iris-tint-warn rounded px-1.5 py-0.5 font-medium">Not offered</span>
        <span class="iris-muted">
          {hostName} does not offer {modelDisplayName(ownSubagent.model.model, { provider: ownSubagent.model.provider })}.
          The saved choice is kept while sub-agents fall back to this agent's model.
        </span>
      </p>
    {:else if globalSubagentMissing && globalSubagent.model}
      <p class="mt-1.5 text-[11px]" data-agent-warning="subagent">
        <span class="iris-tint-warn rounded px-1.5 py-0.5 font-medium">Not offered</span>
        <span class="iris-muted">
          {hostName} does not offer the global sub-agent model,
          {modelDisplayName(globalSubagent.model.model, { provider: globalSubagent.model.provider })},
          so sub-agents use this agent's model.
        </span>
      </p>
    {:else if hostSubagentMissing && hostDelegation.defaults.model}
      <p class="mt-1.5 text-[11px]" data-agent-warning="subagent">
        <span class="iris-tint-warn rounded px-1.5 py-0.5 font-medium">Not offered</span>
        <span class="iris-muted">
          {hostName} does not list
          {modelDisplayName(hostDelegation.defaults.model.model, { provider: hostDelegation.defaults.model.provider })}
          in its model catalog.
        </span>
      </p>
    {/if}

    {#if namedRoutesOverrideDefault && delegationRouting}
      <p class="mt-1.5 text-[11px] leading-relaxed iris-dim" data-agent-subagent-route-hint>
        Named routes (<code class="iris-ink">{delegationRouting.configured}</code>) override the
        default sub-agent model when matched.
      </p>
    {/if}

    {#if hostDelegation.status === 'ready' && !hostDelegation.pushing}
      <p
        class="mt-1.5 text-[11px] leading-relaxed iris-dim"
        data-agent-host-delegation-in-sync={subSource !== 'host' ? '' : undefined}
      >
        In use on {hostName}.
        {#if !hostDelegation.writable}
          Read-only. This host cannot save changes from Iris.
        {:else if hostDelegation.customEndpoint}
          Edit this custom endpoint on the host.
        {/if}
      </p>
    {/if}

    {#if hostDelegation.pushError && !hostDelegation.pushing}
      <div class="mt-1.5 text-[11px] iris-muted" role="status" data-agent-host-subagent-error>
        Saved in Iris. Could not update {hostName}. {hostDelegation.pushError}
        {#if subagentEditable}
          <button
            type="button"
            class="iris-control ml-1 max-w-full break-words px-2 py-0.5 text-[11px]"
            onclick={onRetrySubagent}
          >
            Retry with {subagentSummary(retrySubagentTarget)}
          </button>
        {/if}
      </div>
    {/if}

    {#if delegationRouting?.supported}
      <div class="mt-3 pt-2.5 iris-hairline-t" data-agent-delegation-routing={agent.id}>
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div class="text-xs font-medium iris-ink">Sub-agent model routing</div>
            <p class="text-[11px] iris-dim">
              Choose how delegated workers pick their model (use <code class="iris-ink">iris_models</code> for <code class="iris-ink">@model</code> mentions in chat).
            </p>
          </div>
          <select
            class="iris-control rounded-lg px-2 py-1 text-xs"
            aria-label={`Sub-agent model routing for ${agent.name}`}
            value={delegationRouting.configured}
            disabled={busy || savingDelegation}
            onchange={(e) =>
              void onChangeDelegationBackend((e.currentTarget as HTMLSelectElement).value)}
          >
            {#each delegationRouting.backends as backend (backend.name)}
              <option value={backend.name} disabled={backend.available === false}>
                {backend.name}{backend.available === false ? ' (unavailable)' : ''}
              </option>
            {/each}
          </select>
        </div>
        {#if delegationRouting.blockedReason}
          <p class="iris-tint-warn mt-1.5 rounded px-2 py-1 text-[11px]" role="status">
            {delegationRouting.blockedReason}
          </p>
        {/if}
        {#if delegationError}
          <p class="iris-tint-err mt-1.5 rounded px-2 py-1 text-[11px]" role="alert">
            {delegationError}
          </p>
        {/if}
      </div>
    {/if}
  </div>

  <!-- Computer use model routing -->
  {#if showComputerUse}
    <ComputerUseModelRow
      mode="agent"
      {idPrefix}
      subject={agent.name}
      {hostName}
      {sourceNote}
      {options}
      {loading}
      {loadError}
      {favorites}
      {busy}
      value={displayedComputerUse}
      source={cuSource}
      hasOwnOverride={ownComputerUse !== null}
      {hostToolRoutes}
      checking={checkingComputerUse}
      globalSummary={computerUseSummary(globalComputerUseTarget)}
      retrySummary={computerUseSummary(retryComputerUseTarget)}
      warning={cuWarning}
      {onRefresh}
      {onToggleFavorite}
      onChange={(next) => onComputerUseChange(next)}
      onClearOverride={() => onComputerUseChange(null)}
      onAdoptHost={onAdoptHostComputerUse}
      onRetry={onRetryComputerUse}
    />
  {/if}

  {@render extra?.()}
</section>
