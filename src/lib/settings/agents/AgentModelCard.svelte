<script lang="ts">
  import type { Snippet } from 'svelte';
  import ModelLabel from '../../components/ModelLabel.svelte';
  import ModelPicker from '../../components/ModelPicker.svelte';
  import {
    applicableChain,
    chainsEqual,
    MAX_FALLBACK_MODELS,
    findAgentOverride,
    gatewayChainFor,
    resolveAgentModels,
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
  import type { HostChainView } from './hostChain';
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
    /** What the agent's gateway uses as its fallback chain now; null while not known. */
    hostChain?: HostChainView | null;
    /** Store this agent's chain on its gateway. */
    onApplyToHost?: () => void;
    /** Take the chain the gateway uses as this agent's own list, without writing to the gateway. */
    onAdoptHostChain?: () => void;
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
    hostChain = null,
    onApplyToHost,
    onAdoptHostChain,
    extra,
  }: Props = $props();

  const override = $derived(findAgentOverride(settings, agent));
  const resolved = $derived(resolveAgentModels(settings, agent, options));
  // What the agent would use without a default of its own.
  const inherited = $derived(
    resolveDefaultModel(setAgentDefaultModel(settings, agent, null), agent, options),
  );
  const ownDefault = $derived(override?.defaultModel ?? null);
  const ownChain = $derived(override?.fallbackModels ?? null);
  const ownDefaultMissing = $derived(
    resolved.default.candidates.some((c) => c.source === 'agent' && c.availability === 'missing'),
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

  // The chain this agent's gateway should hold, and whether it does. A gateway that holds
  // exactly the saved list is in step even when its model list does not name every entry:
  // that is the state after "Keep the host's list", and nothing is to be written then.
  // A host list longer than the cap is kept up to the cap, which counts as in step too.
  const wantedOnHost = $derived(gatewayChainFor(settings, agent, options));
  const hostDiffers = $derived(
    hostChain?.status === 'ready' &&
      wantedOnHost !== null &&
      !chainsEqual(hostChain.chain, wantedOnHost) &&
      !chainsEqual(hostChain.chain.slice(0, MAX_FALLBACK_MODELS), applicableChain(settings, agent)),
  );

  const profileLabel = $derived(agent.profile ? `/p/${agent.profile}` : 'root');
  const sourceNote = $derived(`Models offered by ${agent.name} on ${hostName}`);
  const idPrefix = $derived(`agent-models-${agent.hostId}-${agent.id}`);

  function nameOf(model: FavoriteModel): string {
    return modelDisplayName(model.model, { provider: model.provider });
  }

  /** What new sessions start on, in words, for the note under a skipped choice. */
  const startsOn = $derived(
    resolved.default.model ? nameOf(resolved.default.model) : "the host's own default",
  );
</script>

<section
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
        Model list unavailable · saved values shown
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

  <!-- Fallback models -->
  <div class="iris-hairline-t mt-3 pt-3" data-agent-fallback={ownChain ? 'own' : 'inherited'}>
    <div class="flex flex-wrap items-center justify-between gap-x-6 gap-y-1.5">
      <div class="min-w-[10rem] flex-1">
        <div class="text-xs font-medium iris-text">Fallback models</div>
        <p class="mt-0.5 text-[11px] leading-relaxed iris-muted">
          {#if !ownChain}
            Inherited from All agents.
          {:else if ownChain.length === 0}
            No fallback for this agent. The global chain is not used.
          {:else}
            Set for this agent. It replaces the global chain.
          {/if}
        </p>
      </div>
      <div class="flex shrink-0 items-center gap-1.5">
        {#if ownChain}
          <button
            type="button"
            class="iris-control px-2 py-1 text-[11px]"
            aria-label="Use the global fallback models for {agent.name}"
            data-agent-clear-fallback
            onclick={() => onSettingsChange(setAgentFallbackModels(settings, agent, null))}
          >
            Use global
          </button>
        {:else}
          <button
            type="button"
            class="iris-control px-2 py-1 text-[11px]"
            aria-label="Set fallback models for {agent.name}"
            data-agent-own-fallback
            onclick={() =>
              onSettingsChange(
                setAgentFallbackModels(settings, agent, [...settings.global.fallbackModels]),
              )}
          >
            Set for this agent
          </button>
          {#if settings.global.fallbackModels.length > 0}
            <button
              type="button"
              class="iris-control px-2 py-1 text-[11px]"
              aria-label="No fallback for {agent.name}"
              data-agent-no-fallback
              onclick={() => onSettingsChange(setAgentFallbackModels(settings, agent, []))}
            >
              No fallback
            </button>
          {/if}
        {/if}
      </div>
    </div>

    <div class="mt-2">
      {#if ownChain}
        <FallbackModelsList
          chain={ownChain}
          entries={resolved.fallback.entries}
          startModel={resolved.default.model ?? resolved.default.hostDefault}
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
          onChange={(chain) => onSettingsChange(setAgentFallbackModels(settings, agent, chain))}
        />
      {:else if resolved.fallback.entries.length === 0}
        <p class="text-[11px] iris-dim" data-agent-inherited-chain>No fallback · inherited</p>
      {:else}
        <ol class="space-y-1" data-agent-inherited-chain aria-label="Inherited fallback models">
          {#each resolved.fallback.entries as entry, i (entry.model.provider + '\u0000' + entry.model.model)}
            <li class="flex flex-wrap items-center gap-1.5 text-xs iris-muted" data-fallback-state={entry.state}>
              <span class="w-4 shrink-0 text-right font-mono text-[10px] iris-dim">{i + 1}</span>
              <ModelLabel
                model={entry.model.model}
                provider={entry.model.provider}
                class={entry.state === 'missing' || entry.state === 'duplicate' ? 'line-through iris-dim' : ''}
              />
              <span class="text-[11px] iris-dim">· inherited</span>
              {#if entry.state === 'missing'}
                <span
                  class="iris-tint-warn rounded px-1.5 py-0.5 text-[10px] font-medium"
                  data-agent-warning="fallback"
                  title="{hostName} does not offer this model, so this agent skips it"
                >
                  not offered on {hostName} · skipped
                </span>
              {:else if entry.state === 'duplicate'}
                <span
                  class="iris-pill px-1.5 py-0.5 text-[10px] iris-dim"
                  title="The same model as this agent's default, so it is never tried"
                >
                  same as default · skipped
                </span>
              {/if}
            </li>
          {/each}
        </ol>
      {/if}
    </div>
  </div>

  <!-- Where the chain is actually walked: the agent's gateway -->
  {#if hostChain}
    <div class="mt-2 text-[11px] leading-relaxed iris-dim" data-agent-host-chain={hostChain.status}>
      {#if hostChain.pushing}
        <span role="status">Applying to {hostName}…</span>
      {:else if hostChain.pushError}
        <span role="status" data-agent-host-chain-error>
          Could not apply the list to {hostName}: {hostChain.pushError}
        </span>
        <button type="button" class="iris-control ml-1 px-2 py-0.5 text-[11px]" onclick={onApplyToHost}>
          Try again
        </button>
      {:else if hostChain.queued}
        <span role="status">Will be applied when {hostName} can be reached.</span>
      {:else if hostChain.status === 'absent'}
        {hostName} keeps its own fallback configuration. Iris can set it once the Iris gateway
        bridge plugin is installed on that host.
      {:else if hostChain.status === 'ready' && !hostChain.writable}
        {hostName} keeps its own fallback configuration; its Hermes version cannot store a list
        sent by Iris.
      {:else if hostDiffers}
        <span class="flex flex-wrap items-center gap-x-1.5 gap-y-1" data-agent-host-differs>
          {#if hostChain.chain.length === 0}
            <span>{hostName} has no fallback set at the moment.</span>
          {:else}
            <span>{hostName} currently uses:</span>
            {#each hostChain.chain as model, i (model.provider + '\u0000' + model.model)}
              <span class="inline-flex items-center gap-1 iris-muted">
                <ModelLabel model={model.model} provider={model.provider} size="dense" />{#if i < hostChain.chain.length - 1}<span aria-hidden="true">→</span>{/if}
              </span>
            {/each}
          {/if}
          <button
            type="button"
            class="iris-control px-2 py-0.5 text-[11px]"
            aria-label="Apply the fallback models shown here to {agent.name} on {hostName}"
            data-agent-apply-chain
            onclick={onApplyToHost}
          >
            Apply this list
          </button>
          {#if hostChain.chain.length > 0}
            <button
              type="button"
              class="iris-control px-2 py-0.5 text-[11px]"
              aria-label="Use the fallback models of {hostName} for {agent.name}"
              data-agent-adopt-chain
              onclick={onAdoptHostChain}
            >
              Keep the host's list
            </button>
          {/if}
        </span>
      {:else if hostChain.status === 'ready' && wantedOnHost !== null}
        <span data-agent-host-in-sync>In use on {hostName}.</span>
      {/if}
    </div>
  {/if}

  {@render extra?.()}
</section>
