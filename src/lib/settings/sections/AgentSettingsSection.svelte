<script lang="ts">
  import { untrack } from 'svelte';
  import ModelLabel from '../../components/ModelLabel.svelte';
  import ModelPicker from '../../components/ModelPicker.svelte';
  import {
    type FallbackSyncResult,
    syncAgentFallback,
  } from '../../agentFallbackSync';
  import {
    type ModelSettingKind,
    NONE_CHOICE,
    choiceModel,
    describeAgentModelRow,
    describeChoice,
    groupAgentsByHost,
    orphanedOverrides,
    resolveAgentFallback,
    sameModelRoute,
    unionModelOptions,
    withAgentChoice,
    withGlobalChoice,
    withoutAgentOverride,
  } from '../../agentSettings';
  import { getAgentFallback, getHostsHealth, getModelOptions } from '../../ipc';
  import { modelAccessibleName } from '../../modelDisplay';
  import { type ModelPickerSelection, toggleFavorite } from '../../modelPicker';
  import type {
    AgentConfig,
    AgentFallbackState,
    AgentSettings,
    FavoriteModel,
    HostConfig,
    ModelChoice,
    ModelOptionsResponse,
  } from '../../types';

  /**
   * The default and the fallback model: for all agents, and for each agent that overrides
   * them. Every change is saved at once through `onUiChange`. Each agent's models and its
   * gateway's own fallback setting are read when the section is shown; nothing runs while
   * Settings is closed.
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

  /** How often an unreachable host is asked whether it is back. */
  const RECOVERY_POLL_MS = 10_000;

  type LoadState = 'loading' | 'ok' | 'failed';

  const settings = $derived(ui.agentSettings);
  const favorites = $derived(ui.favoriteModels);

  let optionsByAgent = $state<Record<string, ModelOptionsResponse>>({});
  let loadByAgent = $state<Record<string, LoadState>>({});
  let loadErrorByAgent = $state<Record<string, string>>({});
  let fallbackByAgent = $state<Record<string, AgentFallbackState>>({});
  let syncByAgent = $state<Record<string, FallbackSyncResult>>({});
  let saveError = $state<string | null>(null);
  /** Counts loads per agent, so a slow answer never overwrites a newer one. */
  const loadSerial = new Map<string, number>();

  const groups = $derived(groupAgentsByHost(config.hosts, config.agents));
  const orphans = $derived(orphanedOverrides(settings, config.agents));
  const unionOptions = $derived(unionModelOptions(config.agents.map((a) => optionsByAgent[a.id])));
  const anyLoading = $derived(config.agents.some((a) => loadByAgent[a.id] === 'loading'));
  const failedAgents = $derived(config.agents.filter((a) => loadByAgent[a.id] === 'failed'));
  const globalDefault = $derived(choiceModel(settings.global.defaultModel));
  const globalFallback = $derived(choiceModel(settings.global.fallbackModel));

  function hostName(hostId: string): string {
    return config.hosts.find((h) => h.id === hostId)?.name ?? hostId;
  }

  function agentLabel(agent: AgentConfig): string {
    return `${agent.name}${agent.profile ? ` (/p/${agent.profile})` : ' (root)'}`;
  }

  /**
   * Syncs run one at a time per agent. A write that is on its way changes what the gateway
   * holds, so the next change must be compared with the answer to that write, never with
   * what was known before it. `syncWanted` is the latest settings still to be brought to the
   * gateway; changes made while a sync runs collapse into one sync of the newest.
   */
  const syncQueue = new Map<string, Promise<void>>();
  const syncWanted = new Map<string, AgentSettings>();

  function syncAgent(agent: AgentConfig, next: AgentSettings = settings): Promise<void> {
    if (loadByAgent[agent.id] !== 'ok') return Promise.resolve();
    syncWanted.set(agent.id, next);
    const run = (syncQueue.get(agent.id) ?? Promise.resolve()).then(async () => {
      const wanted = syncWanted.get(agent.id);
      // A sync queued before this one already took the newest settings.
      if (!wanted) return;
      syncWanted.delete(agent.id);
      const result = await syncAgentFallback({
        settings: wanted,
        agent,
        options: optionsByAgent[agent.id] ?? null,
        // Read by the sync itself when it is not known, or no longer certain.
        gateway: fallbackByAgent[agent.id] ?? null,
      });
      syncByAgent = { ...syncByAgent, [agent.id]: result };
      if (result.status === 'failed') {
        // A failed write may or may not have reached the gateway: read it again next time.
        const { [agent.id]: _uncertain, ...known } = fallbackByAgent;
        fallbackByAgent = known;
      } else if (result.gateway) {
        fallbackByAgent = { ...fallbackByAgent, [agent.id]: result.gateway };
      }
    });
    syncQueue.set(agent.id, run);
    return run;
  }

  /** Read one agent's models and its gateway's own fallback, then bring the gateway in line. */
  async function loadAgent(agent: AgentConfig) {
    const serial = (loadSerial.get(agent.id) ?? 0) + 1;
    loadSerial.set(agent.id, serial);
    loadByAgent = { ...loadByAgent, [agent.id]: 'loading' };
    const [options, fallback] = await Promise.allSettled([
      getModelOptions(agent.id),
      getAgentFallback(agent.id),
    ]);
    if (loadSerial.get(agent.id) !== serial) return;
    if (options.status === 'rejected') {
      const reason = options.reason instanceof Error ? options.reason.message : String(options.reason);
      loadErrorByAgent = { ...loadErrorByAgent, [agent.id]: reason };
      loadByAgent = { ...loadByAgent, [agent.id]: 'failed' };
      return;
    }
    optionsByAgent = { ...optionsByAgent, [agent.id]: options.value };
    loadByAgent = { ...loadByAgent, [agent.id]: 'ok' };
    if (fallback.status === 'fulfilled') {
      fallbackByAgent = { ...fallbackByAgent, [agent.id]: fallback.value };
      await syncAgent(agent);
    } else {
      // The models were read but the gateway's fallback was not: say so, with a way to retry.
      const reason =
        fallback.reason instanceof Error ? fallback.reason.message : String(fallback.reason);
      syncByAgent = {
        ...syncByAgent,
        [agent.id]: { status: 'failed', gateway: null, error: reason },
      };
    }
  }

  // One read per agent when the section is shown, and again when the roster changes.
  const rosterKey = $derived(config.agents.map((a) => `${a.hostId}/${a.id}/${a.profile ?? ''}`).join('|'));
  $effect(() => {
    void rosterKey;
    untrack(() => {
      for (const agent of config.agents) void loadAgent(agent);
    });
  });

  // While a host cannot be reached, ask for host health now and then (only while this
  // section is on screen) and read its agents again as soon as it answers.
  $effect(() => {
    if (failedAgents.length === 0) return;
    const timer = setInterval(() => {
      if (document.hidden) return;
      void getHostsHealth()
        .then((health) => {
          const online = new Set(health.filter((h) => h.online).map((h) => h.hostId));
          for (const agent of untrack(() => failedAgents)) {
            if (online.has(agent.hostId) && loadByAgent[agent.id] === 'failed') void loadAgent(agent);
          }
        })
        .catch(() => {
          // Asked again at the next interval.
        });
    }, RECOVERY_POLL_MS);
    return () => clearInterval(timer);
  });

  async function save(next: AgentSettings, touched: AgentConfig[]) {
    saveError = null;
    try {
      await onUiChange({ agentSettings: next });
    } catch (err) {
      saveError = `Could not save: ${err instanceof Error ? err.message : String(err)}`;
      return;
    }
    // A fallback only takes effect once the agent's gateway has it.
    for (const agent of touched) void syncAgent(agent, next);
  }

  function toChoice(selection: ModelPickerSelection | null, empty: ModelChoice | null): ModelChoice | null {
    return selection ? { provider: selection.provider, model: selection.model } : empty;
  }

  function setGlobal(kind: ModelSettingKind, choice: ModelChoice | null) {
    void save(withGlobalChoice(settings, kind, choice), kind === 'fallback' ? config.agents : []);
  }

  function setAgent(agent: AgentConfig, kind: ModelSettingKind, choice: ModelChoice | null) {
    void save(withAgentChoice(settings, agent, kind, choice), kind === 'fallback' ? [agent] : []);
  }

  async function toggleFavoriteModel(fav: FavoriteModel) {
    saveError = null;
    try {
      await onUiChange({ favoriteModels: toggleFavorite(favorites, fav) });
    } catch (err) {
      saveError = `Could not save favorites: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  function rowView(agent: AgentConfig, kind: ModelSettingKind) {
    const options = optionsByAgent[agent.id] ?? null;
    if (kind === 'default') return describeAgentModelRow({ kind, settings, agent, options });
    const own = fallbackByAgent[agent.id]?.chain[0];
    return describeAgentModelRow({
      kind,
      settings,
      agent,
      options,
      hostOwn: own ? { provider: own.provider, model: own.model } : null,
    });
  }

  /** True when the agent's fallback is the model its sessions start on anyway. */
  function fallbackEqualsDefault(agent: AgentConfig): boolean {
    const options = optionsByAgent[agent.id] ?? null;
    const fallback = resolveAgentFallback(settings, agent, options, fallbackByAgent[agent.id] ?? null);
    const start = rowView(agent, 'default').resolved.model;
    return sameModelRoute(fallback.model, start);
  }

  const triggerClass =
    'iris-control flex min-w-0 max-w-[26rem] items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs';
  const KIND_LABEL: Record<ModelSettingKind, string> = {
    default: 'Default model',
    fallback: 'Fallback model',
  };
</script>

{#snippet warn(text: string)}
  <p class="flex w-full items-start gap-1.5 text-[11px] leading-relaxed" data-agent-warning>
    <span class="iris-tint-warn shrink-0 rounded px-1.5 py-0.5 font-medium">Not offered</span>
    <span class="iris-muted">{text}</span>
  </p>
{/snippet}

{#snippet usedInstead(model: FavoriteModel | null, kind: ModelSettingKind)}
  <span class="inline-flex flex-wrap items-center gap-1">
    {#if model}
      <ModelLabel model={model.model} provider={model.provider} size="dense" class="iris-text" />
      <span>is used instead.</span>
    {:else if kind === 'default'}
      <span>The agent's own default is used instead.</span>
    {:else}
      <span>No fallback applies meanwhile.</span>
    {/if}
  </span>
{/snippet}

<p class="px-1 text-xs leading-relaxed iris-muted">
  New sessions start on the default model. The fallback model takes over when the default model
  cannot answer a turn: the host does not offer it, its provider fails, or a rate or quota limit
  is reached. An agent uses its own setting when it has one, then the setting for all agents,
  then what its gateway is configured with. Sessions that already exist keep their model.
</p>

<!-- All agents -->
<section class="iris-card px-4 py-3.5" aria-label="All agents" data-agent-settings="global">
  <div class="text-[13px] font-medium iris-ink">All agents</div>
  <p class="mt-0.5 text-xs leading-relaxed iris-muted">
    Used by every agent that has no setting of its own below. The pickers list every model that
    any of your hosts offers.
  </p>

  <div class="mt-3 space-y-3">
    {#each ['default', 'fallback'] as const as kind (kind)}
      {@const choice = kind === 'default' ? settings.global.defaultModel : settings.global.fallbackModel}
      {@const model = kind === 'default' ? globalDefault : globalFallback}
      {@const state = describeChoice(choice, unionOptions)}
      <div class="flex flex-wrap items-center justify-between gap-x-6 gap-y-2" data-model-row={kind}>
        <div class="min-w-[11rem] flex-1">
          <label for="agent-settings-global-{kind}" class="text-xs font-medium iris-ink">
            {KIND_LABEL[kind]}
          </label>
          <p class="mt-0.5 text-[11px] leading-relaxed iris-dim">
            {kind === 'default'
              ? 'The model new sessions start on.'
              : 'The model that takes over when the default model cannot answer.'}
          </p>
        </div>
        <div class="flex min-w-0 max-w-full items-center gap-1.5">
          <ModelPicker
            triggerId="agent-settings-global-{kind}"
            title="{KIND_LABEL[kind]} for all agents"
            sourceNote="Models offered by any of your hosts"
            defaultOption={kind === 'default'
              ? {
                  label: "Each agent's own default",
                  hint: 'New sessions start on the model each agent is configured to use.',
                }
              : {
                  label: 'Not set',
                  hint: 'Each gateway keeps the fallback it is configured with, if any.',
                }}
            currentModel={model?.model ?? null}
            currentProvider={model?.provider ?? null}
            options={unionOptions}
            loading={anyLoading && !unionOptions}
            loadError={unionOptions || anyLoading
              ? null
              : config.agents.length === 0
                ? 'Add an agent to list its models.'
                : 'Models are unavailable while no host can be reached.'}
            {favorites}
            {triggerClass}
            triggerAriaLabel={model
              ? `${KIND_LABEL[kind]} for all agents: ${modelAccessibleName(model.model, { provider: model.provider })}. Change model`
              : `${KIND_LABEL[kind]} for all agents: not set. Change model`}
            onRefresh={() => {
              for (const agent of config.agents) void loadAgent(agent);
            }}
            onToggleFavorite={(fav) => void toggleFavoriteModel(fav)}
            onSelect={(selection) => setGlobal(kind, toChoice(selection, null))}
          />
        </div>
        {#if state === 'missing' && model}
          {@render warn('None of your hosts offers this model any more. It is kept, and every agent uses the next setting that applies.')}
        {/if}
      </div>
    {/each}
    {#if sameModelRoute(globalDefault, globalFallback)}
      <p class="text-[11px] iris-dim" data-agent-hint="same-model">
        The fallback model is the same as the default model, so it has no effect.
      </p>
    {/if}
  </div>
</section>

<!-- One card per agent, grouped by host when there is more than one -->
{#if config.agents.length === 0}
  <div class="iris-card px-4 py-3.5 text-xs iris-muted">
    No agents are configured. Add one under Agents &amp; projects.
  </div>
{/if}

{#each groups as group (group.host.id)}
  {#if groups.length > 1}
    <h3 class="px-1 pt-1 text-[11px] font-semibold uppercase tracking-wider iris-dim" data-agent-host={group.host.id}>
      {group.host.name}
    </h3>
  {/if}
  {#each group.agents as agent (agent.id)}
    {@const load = loadByAgent[agent.id] ?? 'loading'}
    {@const options = optionsByAgent[agent.id] ?? null}
    {@const gateway = fallbackByAgent[agent.id] ?? null}
    {@const sync = syncByAgent[agent.id] ?? null}
    <section class="iris-card px-4 py-3.5" aria-label={agentLabel(agent)} data-agent-card={agent.id}>
      <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span class="size-2 shrink-0 rounded-full" style="background: {agent.color};" aria-hidden="true"></span>
        <span class="text-[13px] font-medium iris-ink">{agent.name}</span>
        <span class="text-[11px] iris-dim">
          {agent.profile ? `/p/${agent.profile}` : 'root'}{groups.length > 1 ? '' : ` · ${group.host.name}`}
        </span>
        {#if load === 'failed'}
          <span class="ml-auto flex items-center gap-1.5 text-[11px] iris-dim" data-agent-unavailable>
            <span title={loadErrorByAgent[agent.id] ?? ''}>Models unavailable: the host cannot be reached</span>
            <button type="button" class="iris-control px-2 py-0.5 text-[11px]" onclick={() => void loadAgent(agent)}>
              Try again
            </button>
          </span>
        {:else if load === 'loading' && !options}
          <span class="ml-auto text-[11px] iris-dim">Loading models…</span>
        {/if}
      </div>

      <!-- Further per-agent settings get a row of their own in this list. -->
      <div class="mt-3 space-y-3">
        {#each ['default', 'fallback'] as const as kind (kind)}
          {@const view = rowView(agent, kind)}
          <div
            class="flex flex-wrap items-center justify-between gap-x-6 gap-y-2"
            data-model-row={kind}
            data-overridden={view.overridden}
          >
            <label for="agent-settings-{agent.id}-{kind}" class="min-w-[11rem] flex-1 text-xs font-medium iris-ink">
              {KIND_LABEL[kind]}
            </label>
            <div class="flex min-w-0 max-w-full items-center gap-1.5">
              <ModelPicker
                triggerId="agent-settings-{agent.id}-{kind}"
                title="{KIND_LABEL[kind]} for {agent.name}"
                sourceNote="Models offered by {agent.name} on {hostName(agent.hostId)}"
                activeLabel={view.inherited ? 'in use' : 'selected'}
                defaultOption={kind === 'default'
                  ? {
                      label: "The agent's own default",
                      hint: 'Start on the model this agent is configured with, whatever is set for all agents.',
                      model: options?.model ?? null,
                      provider: options?.provider ?? null,
                    }
                  : { label: 'No fallback', hint: 'Turn the fallback off for this agent.' }}
                currentModel={view.shown?.model ?? null}
                currentProvider={view.shown?.provider ?? null}
                note={view.inherited ? (view.note ?? (kind === 'fallback' ? 'none set' : null)) : null}
                muted={view.inherited}
                {options}
                loading={load === 'loading'}
                loadError={load === 'failed'
                  ? `Models are unavailable: ${loadErrorByAgent[agent.id] ?? 'the host cannot be reached'}`
                  : null}
                {favorites}
                {triggerClass}
                triggerAriaLabel="{KIND_LABEL[kind]} for {agent.name}: {view.shown
                  ? modelAccessibleName(view.shown.model, { provider: view.shown.provider })
                  : kind === 'default'
                    ? "the agent's own default"
                    : 'no fallback'}{view.inherited ? ` (${view.note ?? 'not set'})` : ''}. Change model"
                onRefresh={() => void loadAgent(agent)}
                onToggleFavorite={(fav) => void toggleFavoriteModel(fav)}
                onSelect={(selection) => setAgent(agent, kind, toChoice(selection, NONE_CHOICE))}
              />
              {#if view.overridden}
                <button
                  type="button"
                  class="iris-control shrink-0 px-2 py-1 text-[11px]"
                  aria-label="Use the setting for all agents as the {KIND_LABEL[kind].toLowerCase()} of {agent.name}"
                  onclick={() => setAgent(agent, kind, null)}
                >
                  Use global
                </button>
              {/if}
            </div>

            {#if view.stale}
              <p class="flex w-full flex-wrap items-center gap-1.5 text-[11px] leading-relaxed" data-agent-warning="stale">
                <span class="iris-tint-warn shrink-0 rounded px-1.5 py-0.5 font-medium">Not offered</span>
                <span class="iris-muted">This host no longer offers the saved model. It is kept.</span>
                <span class="iris-muted">{@render usedInstead(view.resolved.model, kind)}</span>
              </p>
            {/if}
            {#if view.globalMissing}
              <p class="flex w-full flex-wrap items-center gap-1.5 text-[11px] leading-relaxed" data-agent-warning="global">
                <span class="iris-tint-warn shrink-0 rounded px-1.5 py-0.5 font-medium">Not offered</span>
                <ModelLabel
                  model={view.globalMissing.model}
                  provider={view.globalMissing.provider}
                  size="dense"
                  class="iris-text"
                />
                <span class="iris-muted">(set for all agents) is not offered by this host.</span>
                <span class="iris-muted">{@render usedInstead(view.resolved.model, kind)}</span>
              </p>
            {/if}

            {#if kind === 'fallback'}
              {#if fallbackEqualsDefault(agent)}
                <p class="w-full text-[11px] iris-dim" data-agent-hint="same-model">
                  The fallback model is the same as the default model, so it has no effect.
                </p>
              {/if}
              {#if view.resolved.explicitNone && gateway && gateway.chain.length > 0 && sync?.status === 'read-only'}
                <p class="w-full text-[11px] iris-dim" data-fallback-sync="read-only">
                  This gateway still has a fallback of its own, and its configuration cannot be changed from Iris.
                </p>
              {:else if view.resolved.explicitNone && (sync?.status === 'applied' || sync?.status === 'in-sync')}
                <p class="w-full text-[11px] iris-dim" data-fallback-sync="cleared">
                  The gateway has no fallback for this agent.
                </p>
              {:else if view.resolved.explicitNone && sync?.status === 'no-bridge'}
                <p class="w-full text-[11px] iris-dim" data-fallback-sync="no-bridge">
                  Iris offers no fallback for this agent. A fallback configured on the gateway
                  itself still applies: changing it needs the iris-gateway-bridge plugin.
                </p>
              {:else if sync?.status === 'applied' || sync?.status === 'in-sync'}
                <p class="w-full text-[11px] iris-dim" data-fallback-sync="stored">
                  Stored on the gateway, which switches to it by itself during a turn.
                </p>
              {:else if sync?.status === 'read-only'}
                <p class="w-full text-[11px] iris-dim" data-fallback-sync="read-only">
                  This gateway's configuration cannot be changed from Iris, so it keeps its own
                  fallback setting. After a failed turn Iris offers this model as a switch.
                </p>
              {:else if sync?.status === 'no-bridge'}
                <p class="w-full text-[11px] iris-dim" data-fallback-sync="no-bridge">
                  Not stored on the gateway: it needs the iris-gateway-bridge plugin for that.
                  After a failed turn Iris offers this model as a switch instead.
                </p>
              {:else if sync?.status === 'failed'}
                <p class="flex w-full flex-wrap items-center gap-1.5 text-[11px] iris-dim" data-fallback-sync="failed">
                  <span>The gateway's fallback setting could not be read or changed: {sync.error}</span>
                  <button type="button" class="iris-control px-2 py-0.5 text-[11px]" onclick={() => void syncAgent(agent)}>
                    Try again
                  </button>
                </p>
              {:else if load === 'ok' && gateway && !gateway.bridgeAvailable && view.inherited && !view.shown}
                <p class="w-full text-[11px] iris-dim" data-fallback-sync="unknown">
                  This gateway's own fallback setting cannot be read without the iris-gateway-bridge plugin.
                </p>
              {/if}
            {/if}
          </div>
        {/each}
      </div>
    </section>
  {/each}
{/each}

<!-- Overrides of agents that are no longer configured: kept until removed here -->
{#if orphans.length > 0}
  <details class="iris-card px-4 py-3.5" data-agent-settings="orphans">
    <summary class="cursor-pointer text-[13px] font-medium iris-ink">
      No longer available ({orphans.length})
    </summary>
    <p class="mt-1.5 text-xs leading-relaxed iris-muted">
      Settings saved for agents that are not configured any more. They are kept in case the
      agent comes back, and apply again when it does.
    </p>
    <ul class="mt-2.5">
      {#each orphans as entry, i (`${entry.hostId}/${entry.agentId}`)}
        {@const kept = [
          { label: 'Default', choice: entry.defaultModel },
          { label: 'Fallback', choice: entry.fallbackModel },
        ].filter((item) => item.choice)}
        <li class="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5 {i > 0 ? 'iris-hairline-t' : ''}">
          <span class="min-w-0 flex-1 text-xs iris-text">
            {entry.name ?? entry.agentId}
            <span class="iris-dim">· {entry.agentId} on {hostName(entry.hostId)}</span>
          </span>
          {#each kept as item (item.label)}
            {@const model = choiceModel(item.choice)}
            <span class="flex items-center gap-1 text-[11px] iris-muted">
              <span>{item.label}:</span>
              {#if model}
                <ModelLabel model={model.model} provider={model.provider} size="dense" class="iris-text" />
              {:else}
                <span>none</span>
              {/if}
            </span>
          {/each}
          <button
            type="button"
            class="iris-control px-2 py-0.5 text-[11px]"
            aria-label="Remove the saved settings of {entry.name ?? entry.agentId}"
            onclick={() => void save(withoutAgentOverride(settings, entry.hostId, entry.agentId), [])}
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
