<script lang="ts">
  import type { Snippet } from 'svelte';
  import ModelLabel from '../../components/ModelLabel.svelte';
  import ModelPicker from '../../components/ModelPicker.svelte';
  import {
    describeChain,
    MAX_FALLBACK_MODELS,
    findAgentOverride,
    gatewayChainFor,
    resolveDefaultModel,
    setAgentDefaultModel,
    setAgentFallbackModels,
  } from '../../agentModels';
  import { modelAccessibleName, modelDisplayName } from '../../modelDisplay';
  import type {
    AgentConfig,
    AgentSettings,
    FavoriteModel,
    ModelOptionsResponse,
  } from '../../types';
  import { chainSource, chainNames, type HostChainView } from './hostChain';
  import FallbackModelsList from './FallbackModelsList.svelte';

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
</script>

<section
  inert={busy}
  class="iris-card px-4 py-3.5"
  aria-label="{agent.name} on {hostName}"
  data-agent-card="{agent.hostId}/{agent.id}"
>
  <header class="flex flex-wrap items-center gap-x-2 gap-y-1">
    <span class="h-2 w-2 shrink-0 rounded-full" style="background: {agent.color};" aria-hidden="true"></span>
    <h3 class="text-[13px] font-medium iris-ink">{agent.name}</h3>
    <span class="font-mono text-[10px] iris-dim">{profileLabel}</span>
    {#if loading}
      <span class="text-[11px] iris-dim" role="status">Loading models…</span>
    {:else if loadError}
      <span class="text-[11px] iris-dim" role="status" title={loadError} data-agent-unavailable>
        Model list unavailable
      </span>
      <button type="button" class="iris-control px-2 py-0.5 text-[11px]" onclick={onRefresh}>
        Try again
      </button>
    {/if}
  </header>

  <!-- Default model -->
  <div class="mt-3 flex flex-wrap items-center justify-between gap-x-6 gap-y-2" data-agent-default>
    <div class="min-w-[10rem] flex-1">
      <label for="{idPrefix}-default" class="text-xs font-medium iris-text">Default model</label>
      <p class="mt-0.5 text-[11px] leading-relaxed iris-muted">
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
    class="iris-hairline-t mt-3 pt-3"
    data-agent-fallback={source === 'agent' ? 'own' : source === 'global' ? 'inherited' : source ?? 'unknown'}
    data-agent-host-chain={hostChain.status}
  >
    <div class="flex flex-wrap items-center justify-between gap-x-6 gap-y-1.5">
      <div class="min-w-[10rem] flex-1">
        <div class="text-xs font-medium iris-text">Fallback models</div>
        <p class="mt-0.5 text-[11px] leading-relaxed iris-muted">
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

  {@render extra?.()}
</section>
