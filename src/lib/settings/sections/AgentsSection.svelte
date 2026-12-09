<script lang="ts">
  import { onMount } from 'svelte';
  import ModelLabel from '../../components/ModelLabel.svelte';
  import ModelPicker from '../../components/ModelPicker.svelte';
  import {
    agentsWithChangedChain,
    MAX_FALLBACK_MODELS,
    setAgentFallbackModels,
    describeGlobalChain,
    gatewayChainFor,
    globalModelAvailability,
    mergeModelOptions,
    orphanedOverrides,
    removeAgentOverride,
    setGlobalDefaultModel,
    setGlobalFallbackModels,
  } from '../../agentModels';
  import {
    getAgentFallbackChain,
    getHostsHealth,
    getModelOptions,
    setAgentFallbackChain,
  } from '../../ipc';
  import { modelAccessibleName, modelDisplayName } from '../../modelDisplay';
  import { toggleFavorite } from '../../modelPicker';
  import type {
    AgentConfig,
    AgentSettings,
    FavoriteModel,
    HostConfig,
    ModelOptionsResponse,
  } from '../../types';
  import AgentModelCard from '../agents/AgentModelCard.svelte';
  import FallbackModelsList from '../agents/FallbackModelsList.svelte';
  import { UNKNOWN_HOST_CHAIN, type HostChainView } from '../agents/hostChain';

  /**
   * Settings → Agents: the default model and the fallback chain for all agents, and the
   * same two settings per agent. Every change is applied and saved at once.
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

  interface AgentModels {
    options: ModelOptionsResponse | null;
    loading: boolean;
    error: string | null;
  }

  /** How often an unreachable host is looked at again, while this page is on screen. */
  const RECOVERY_POLL_MS = 10_000;

  const settings = $derived(ui.agentSettings);
  const favorites = $derived(ui.favoriteModels);

  let models = $state<Record<string, AgentModels>>({});
  let saveError = $state<string | null>(null);
  const requestSeq = new Map<string, number>();

  function stateOf(agentId: string): AgentModels {
    return models[agentId] ?? { options: null, loading: false, error: null };
  }

  /** Ask one agent's gateway for its models. A list already shown stays up while it reloads. */
  async function loadAgent(agentId: string) {
    const seq = (requestSeq.get(agentId) ?? 0) + 1;
    requestSeq.set(agentId, seq);
    models = { ...models, [agentId]: { ...stateOf(agentId), loading: true } };
    try {
      const options = await getModelOptions(agentId);
      if (requestSeq.get(agentId) !== seq) return;
      models = { ...models, [agentId]: { options, loading: false, error: null } };
      // The host answers, so its chain can be read and a waiting write can go out.
      if (queued.has(agentId)) pushChain(agentId);
      else void loadHostChain(agentId);
    } catch (err) {
      if (requestSeq.get(agentId) !== seq) return;
      const reason = err instanceof Error ? err.message : String(err);
      models = {
        ...models,
        [agentId]: { options: null, loading: false, error: `Models could not be loaded: ${reason}` },
      };
    }
  }

  // --- The chain stored on each agent's gateway ---------------------------------------
  //
  // Hermes walks the fallback chain itself, from the chain in the agent's profile. Iris
  // writes an agent's chain there when an edit changes it, or when asked to with "Apply
  // this list". Opening this page only reads, so a chain set up on a host by hand stays
  // until the user decides otherwise.

  let hostChains = $state<Record<string, HostChainView>>({});
  /** Agents whose chain is to be written once their host can be reached. */
  const queued = new Set<string>();
  const pushQueue = new Map<string, Promise<void>>();

  function hostChainOf(agentId: string): HostChainView {
    return hostChains[agentId] ?? UNKNOWN_HOST_CHAIN;
  }

  function setHostChain(agentId: string, patch: Partial<HostChainView>) {
    hostChains = { ...hostChains, [agentId]: { ...hostChainOf(agentId), ...patch } };
  }

  /**
   * Counts the reads and writes of each agent's chain. An answer is used only while it is
   * the newest, so a read that started before a write cannot put the old chain back.
   */
  const chainSeq = new Map<string, number>();

  function nextChainSeq(agentId: string): number {
    const seq = (chainSeq.get(agentId) ?? 0) + 1;
    chainSeq.set(agentId, seq);
    return seq;
  }

  async function loadHostChain(agentId: string) {
    const seq = nextChainSeq(agentId);
    try {
      const answer = await getAgentFallbackChain(agentId);
      if (chainSeq.get(agentId) !== seq || hostChainOf(agentId).pushing) return;
      setHostChain(
        agentId,
        answer.bridgeAvailable
          ? { status: 'ready', chain: answer.chain, writable: answer.writable }
          : { status: 'absent', chain: [], writable: false },
      );
    } catch {
      // Unreachable: nothing is shown, and the recovery check reads it again.
    }
  }

  async function writeChain(agentId: string) {
    const agent = config.agents.find((a) => a.id === agentId);
    if (!agent) {
      queued.delete(agentId);
      return;
    }
    // Always the settings as they are now, so the last edit wins when several follow closely.
    const chain = gatewayChainFor(ui.agentSettings, agent, stateOf(agentId).options);
    if (chain === null) {
      // The host's models are unknown, so the list cannot be checked yet.
      queued.add(agentId);
      setHostChain(agentId, { queued: true, pushError: null });
      return;
    }
    setHostChain(agentId, { pushing: true, pushError: null, queued: false });
    // Any read still on its way was started before this write and would show the old chain.
    nextChainSeq(agentId);
    try {
      const answer = await setAgentFallbackChain(agentId, chain);
      // A read started while the write was under way may predate it as well.
      nextChainSeq(agentId);
      queued.delete(agentId);
      setHostChain(
        agentId,
        answer.bridgeAvailable
          ? { status: 'ready', chain: answer.chain, writable: answer.writable, pushing: false }
          : { status: 'absent', chain: [], writable: false, pushing: false },
      );
    } catch (err) {
      queued.add(agentId);
      setHostChain(agentId, {
        pushing: false,
        pushError: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Write one agent's chain to its gateway; writes for the same agent run one after another. */
  function pushChain(agentId: string) {
    const status = hostChainOf(agentId);
    if (status.status === 'absent' || (status.status === 'ready' && !status.writable)) {
      queued.delete(agentId);
      return;
    }
    const previous = pushQueue.get(agentId) ?? Promise.resolve();
    pushQueue.set(
      agentId,
      previous.then(() => writeChain(agentId)),
    );
  }

  // One request per agent when the page is shown, and again when the roster changes.
  const agentIds = $derived(config.agents.map((a) => a.id).join('\u0000'));
  $effect(() => {
    void agentIds;
    for (const agent of config.agents) {
      if (!models[agent.id]) void loadAgent(agent.id);
    }
  });

  /**
   * Agents whose model list could not be loaded are retried once their host answers
   * `/health` again. This runs only while something is unavailable and the page is visible.
   */
  async function recoverUnavailable() {
    if (typeof document !== 'undefined' && document.hidden) return;
    const failed = config.agents.filter((a) => stateOf(a.id).error && !stateOf(a.id).loading);
    // A write that failed on a reachable host is tried again as well.
    const waiting = config.agents.filter(
      (a) => queued.has(a.id) && !failed.includes(a) && !hostChainOf(a.id).pushing,
    );
    if (failed.length === 0 && waiting.length === 0) return;
    try {
      const health = await getHostsHealth();
      const online = new Set(health.filter((h) => h.online).map((h) => h.hostId));
      for (const agent of failed) {
        if (online.has(agent.hostId)) void loadAgent(agent.id);
      }
      for (const agent of waiting) {
        if (online.has(agent.hostId)) pushChain(agent.id);
      }
    } catch {
      // The next tick tries again.
    }
  }

  onMount(() => {
    const timer = setInterval(() => void recoverUnavailable(), RECOVERY_POLL_MS);
    return () => clearInterval(timer);
  });

  const everyHostAnswered = $derived(
    config.agents.length > 0 && config.agents.every((a) => stateOf(a.id).options !== null),
  );
  const anyLoading = $derived(config.agents.some((a) => stateOf(a.id).loading));
  const unavailableCount = $derived(config.agents.filter((a) => stateOf(a.id).error).length);
  const merged = $derived(mergeModelOptions(config.agents.map((a) => stateOf(a.id).options)));
  const globalLoadError = $derived(
    config.agents.length === 0
      ? 'Add an agent to list its models.'
      : !merged && unavailableCount > 0
        ? 'No host could be reached, so no models are listed. Saved values are kept.'
        : null,
  );
  const globalDefault = $derived(settings.global.defaultModel);
  const globalDefaultMissing = $derived(
    globalDefault !== null &&
      globalModelAvailability(merged, everyHostAnswered, globalDefault) === 'missing',
  );
  const globalEntries = $derived(
    describeGlobalChain(settings.global.fallbackModels, globalDefault, merged, everyHostAnswered),
  );
  const globalSourceNote = $derived(
    config.hosts.length > 1 ? 'Models offered by any of your hosts' : 'Models offered by your host',
  );

  const groups = $derived(
    config.hosts
      .map((host) => ({ host, agents: config.agents.filter((a) => a.hostId === host.id) }))
      .filter((group) => group.agents.length > 0),
  );
  const orphans = $derived(orphanedOverrides(settings, config.agents));

  function hostName(hostId: string): string {
    return config.hosts.find((h) => h.id === hostId)?.name ?? hostId;
  }

  function reloadAll() {
    for (const agent of config.agents) void loadAgent(agent.id);
  }

  async function apply(patch: Parameters<Props['onUiChange']>[0]): Promise<boolean> {
    saveError = null;
    try {
      await onUiChange(patch);
      return true;
    } catch (err) {
      saveError = `Could not save: ${err instanceof Error ? err.message : String(err)}`;
      return false;
    }
  }

  /**
   * "Keep the host's list": take the chain a host uses as that agent's own list. Only the
   * settings are saved. Nothing is written to that agent's gateway, whose list is the one
   * being kept: a write would send it back without the entries its model list does not
   * name and cut to the cap, and so change the list the user asked to keep.
   */
  async function adoptHostChain(agent: AgentConfig) {
    // A saved list holds at most the cap; a longer host list is kept up to it.
    const kept = hostChainOf(agent.id).chain.slice(0, MAX_FALLBACK_MODELS);
    if (kept.length === 0) return;
    // An override changes the chain of this agent only, so no other gateway needs a write.
    if (!(await apply({ agentSettings: setAgentFallbackModels(settings, agent, [...kept]) }))) return;
    queued.delete(agent.id);
  }

  /** Save the settings, then write the chain of every agent whose chain the edit changed. */
  async function save(next: AgentSettings) {
    const changed = agentsWithChangedChain(settings, next, config.agents);
    if (!(await apply({ agentSettings: next }))) return;
    for (const agent of changed) pushChain(agent.id);
  }

  function handleToggleFavorite(fav: FavoriteModel) {
    void apply({ favoriteModels: toggleFavorite(favorites, fav) });
  }
</script>

<p class="px-1 text-xs leading-relaxed iris-muted">
  The model a new session starts on, and the models tried in order when that model is
  unavailable. Changes apply to the next session you start; sessions that already exist
  keep their model. The fallback list is stored on each agent's host, which does the
  switching, so it also applies to that agent's turns started outside Iris.
</p>

<!-- All agents -->
<section class="iris-card px-4 py-3.5" aria-label="All agents" data-agents-global>
  <h2 class="text-[13px] font-medium iris-ink">All agents</h2>
  <p class="mt-0.5 text-xs leading-relaxed iris-muted">
    Used by every agent that does not set its own value below.
    {#if anyLoading}
      <span role="status">Loading models…</span>
    {:else if unavailableCount > 0 && merged}
      <span role="status">
        {unavailableCount === 1
          ? 'One agent could not be reached; its models are not listed.'
          : `${unavailableCount} agents could not be reached; their models are not listed.`}
      </span>
    {/if}
  </p>

  <div class="mt-3 flex flex-wrap items-center justify-between gap-x-6 gap-y-2" data-global-default>
    <div class="min-w-[10rem] flex-1">
      <label for="agents-global-default" class="text-xs font-medium iris-text">Default model</label>
      <p class="mt-0.5 text-[11px] leading-relaxed iris-muted">
        New sessions start on this model. An agent whose host does not offer it starts on
        its host's own default.
      </p>
    </div>
    <div class="min-w-0 max-w-full">
      <ModelPicker
        triggerId="agents-global-default"
        title="Default model for all agents"
        sourceNote={globalSourceNote}
        defaultOption={{
          label: "Each agent's own default",
          hint: 'New sessions start on the model each host is configured to use.',
        }}
        currentModel={globalDefault?.model ?? null}
        currentProvider={globalDefault?.provider ?? null}
        options={merged}
        loading={anyLoading}
        loadError={globalLoadError}
        {favorites}
        triggerClass="iris-control flex min-w-0 max-w-[20rem] items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs"
        triggerAriaLabel={globalDefault
          ? `Default model for all agents: ${modelAccessibleName(globalDefault.model, { provider: globalDefault.provider })}. Change model`
          : "Default model for all agents: each agent's own default. Change model"}
        onRefresh={config.agents.length > 0 ? reloadAll : null}
        onToggleFavorite={handleToggleFavorite}
        onSelect={(selection) =>
          save(
            setGlobalDefaultModel(
              settings,
              selection ? { provider: selection.provider, model: selection.model } : null,
            ),
          )}
      />
    </div>
    {#if globalDefaultMissing && globalDefault}
      <p class="w-full text-[11px]" data-global-warning="default">
        <span class="iris-tint-warn rounded px-1.5 py-0.5 font-medium">No longer offered</span>
        <span class="iris-muted">
          No host offers {modelDisplayName(globalDefault.model, { provider: globalDefault.provider })}
          now. The choice is kept and skipped until a host offers it again.
        </span>
      </p>
    {/if}
  </div>

  <div class="iris-hairline-t mt-3 pt-3" data-global-fallback>
    <div class="text-xs font-medium iris-text">Fallback models</div>
    <p class="mt-0.5 text-[11px] leading-relaxed iris-muted">
      Tried in this order when the current model is unavailable. Leave it empty for no fallback.
    </p>
    <div class="mt-2">
      <FallbackModelsList
        chain={settings.global.fallbackModels}
        entries={globalEntries}
        startModel={globalDefault}
        options={merged}
        loading={anyLoading}
        loadError={globalLoadError}
        {favorites}
        idPrefix="agents-global"
        subject="all agents"
        sourceNote={globalSourceNote}
        onRefresh={config.agents.length > 0 ? reloadAll : null}
        onToggleFavorite={handleToggleFavorite}
        onChange={(chain) => save(setGlobalFallbackModels(settings, chain))}
      />
    </div>
  </div>
</section>

<!-- Each agent -->
{#if config.agents.length === 0}
  <div class="iris-card px-4 py-3.5 text-xs iris-muted">
    No agents are configured yet. Add one under Agents & projects.
  </div>
{:else}
  {#each groups as group (group.host.id)}
    {#if groups.length > 1}
      <h2
        class="px-1 pt-2 text-[11px] font-semibold uppercase tracking-wider iris-dim"
        data-agents-host={group.host.id}
      >
        {group.host.name}
      </h2>
    {/if}
    {#each group.agents as agent (agent.id)}
      {@const state = stateOf(agent.id)}
      <AgentModelCard
        {agent}
        hostName={group.host.name}
        {settings}
        options={state.options}
        loading={state.loading}
        loadError={state.error}
        {favorites}
        onRefresh={() => void loadAgent(agent.id)}
        onToggleFavorite={handleToggleFavorite}
        onSettingsChange={save}
        hostChain={hostChains[agent.id] ?? null}
        onApplyToHost={() => pushChain(agent.id)}
        onAdoptHostChain={() => void adoptHostChain(agent)}
      />
    {/each}
  {/each}
{/if}

<!-- Saved settings of agents that are no longer configured -->
{#if orphans.length > 0}
  <details class="iris-card px-4 py-3" data-agents-orphans>
    <summary class="cursor-pointer text-[13px] font-medium iris-ink">
      No longer available ({orphans.length})
    </summary>
    <p class="mt-1.5 text-xs leading-relaxed iris-muted">
      Settings saved for agents that are not configured any more. They are kept in case the
      agent comes back, and apply again if it does.
    </p>
    <ul class="mt-2">
      {#each orphans as entry, i (entry.hostId + '\u0000' + entry.agentId)}
        <li class="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 {i > 0 ? 'iris-hairline-t' : ''}">
          <div class="min-w-0 flex-1 text-xs">
            <div class="iris-text">
              <span class="font-mono">{entry.agentId}</span>
              <span class="iris-dim">on</span>
              <span>{hostName(entry.hostId)}</span>
            </div>
            <div class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] iris-muted">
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
            </div>
          </div>
          <button
            type="button"
            class="iris-control px-2 py-0.5 text-[11px]"
            aria-label="Remove the saved settings of {entry.agentId} on {hostName(entry.hostId)}"
            onclick={() => save(removeAgentOverride(settings, entry))}
          >
            Remove
          </button>
        </li>
      {/each}
    </ul>
  </details>
{/if}

{#if saveError}
  <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{saveError}</p>
{/if}
