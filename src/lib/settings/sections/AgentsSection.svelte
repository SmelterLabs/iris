<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import ModelLabel from '../../components/ModelLabel.svelte';
  import ModelPicker from '../../components/ModelPicker.svelte';
  import {
    agentsWithChangedChain,
    agentsWithChangedComputerUse,
    agentsWithChangedSubagentModel,
    chainsEqual,
    computerUseRoutesEqual,
    DEFAULT_COMPUTER_USE_ROUTE,
    EMPTY_SUBAGENT_MODEL,
    findAgentOverride,
    setAgentComputerUse,
    setAgentFallbackModels,
    setAgentSubagentModel,
    describeGlobalChain,
    gatewayChainFor,
    gatewayComputerUseFor,
    gatewaySubagentModelFor,
    globalModelAvailability,
    mergeModelOptions,
    orphanedOverrides,
    removeAgentOverride,
    setGlobalComputerUse,
    setGlobalDefaultModel,
    setGlobalFallbackModels,
    setGlobalSubagentModel,
    subagentModelsEqual,
  } from '../../agentModels';
  import { getDelegationRouting, setDelegationBackend } from '../../delegationIpc';
  import {
    getAgentDelegationDefaults,
    getAgentFallbackChain,
    getAgentModelsBundle,
    getAgentToolRoutes,
    getHostsHealth,
    getModelOptions,
    setAgentDelegationDefaults,
    setAgentFallbackChain,
    setAgentToolRoutes,
  } from '../../ipc';
  import { modelAccessibleName, modelDisplayName } from '../../modelDisplay';
  import { toggleFavorite } from '../../modelPicker';
  import { parseReasoningEffort, type ReasoningEffort } from '../../reasoningEffort';
  import type {
    AgentConfig,
    AgentSettings,
    ComputerUseRouteConfig,
    DelegationRoutingResponse,
    FavoriteModel,
    HostConfig,
    ModelOptionsResponse,
    SubagentModelConfig,
  } from '../../types';
  import AgentModelCard from '../agents/AgentModelCard.svelte';
  import ComputerUseModelRow from '../agents/ComputerUseModelRow.svelte';
  import FallbackModelsList from '../agents/FallbackModelsList.svelte';
  import AdvancedBlock from '../AdvancedBlock.svelte';
  import SettingGroup from '../SettingGroup.svelte';
  import { confirmDialog } from '../../confirmDialog.svelte';
  import { captureFallbackFocus } from '../agents/fallbackFocus';
  import { chainNames, chainSource, hostResult, UNKNOWN_HOST_CHAIN, type HostChainView } from '../agents/hostChain';
  import {
    delegationSource,
    differsFromGlobalSubagent,
    hostDelegationResult,
    subagentSummary,
    UNKNOWN_HOST_DELEGATION,
    type HostDelegationView,
  } from '../agents/hostDelegation';
  import {
    computerUseSource,
    computerUseSummary,
    hostToolRoutesResult,
    UNKNOWN_HOST_TOOL_ROUTES,
    type HostToolRoutesView,
  } from '../agents/hostToolRoutes';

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
   * Settings → Agent models: the default model and the fallback chain for all agents, and the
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

  let hostChains = $state<Record<string, HostChainView>>({});
  let hostDelegations = $state<Record<string, HostDelegationView>>({});
  let hostToolRoutes = $state<Record<string, HostToolRoutesView>>({});
  /** The last definite answer per agent; a refresh or a dropped connection does not clear it. */
  let toolRoutesSupported = $state<Record<string, boolean>>({});
  let delegationByAgent = $state<Record<string, DelegationRoutingResponse>>({});
  let savingDelegation = $state<Record<string, boolean>>({});
  let delegationError = $state<Record<string, string | null>>({});
  let busy = $state(false);
  let checking = $state<string[]>([]);
  let checkingSubagent = $state<string[]>([]);
  let checkingComputerUse = $state<string[]>([]);
  let confirming = $state(false);
  let closed = false;

  function hostChainOf(agentId: string): HostChainView {
    return hostChains[agentId] ?? UNKNOWN_HOST_CHAIN;
  }

  function hostDelegationOf(agentId: string): HostDelegationView {
    return hostDelegations[agentId] ?? UNKNOWN_HOST_DELEGATION;
  }

  function hostToolRoutesOf(agentId: string): HostToolRoutesView {
    return hostToolRoutes[agentId] ?? UNKNOWN_HOST_TOOL_ROUTES;
  }

  function setHostToolRoutes(agentId: string, view: HostToolRoutesView) {
    hostToolRoutes[agentId] = view;
    if (view.status === 'ready' || view.status === 'absent') {
      toolRoutesSupported[agentId] = view.supported;
    }
  }

  async function readChain(agentId: string): Promise<HostChainView> {
    try {
      return hostResult(await getAgentFallbackChain(agentId));
    } catch {
      return { ...UNKNOWN_HOST_CHAIN, status: 'unavailable' };
    }
  }

  async function readDelegationDefaults(agentId: string): Promise<HostDelegationView> {
    try {
      return hostDelegationResult(await getAgentDelegationDefaults(agentId));
    } catch {
      return { ...UNKNOWN_HOST_DELEGATION, status: 'unavailable' };
    }
  }

  async function readToolRoutes(agentId: string): Promise<HostToolRoutesView> {
    try {
      return hostToolRoutesResult(await getAgentToolRoutes(agentId));
    } catch {
      return { ...UNKNOWN_HOST_TOOL_ROUTES, status: 'unavailable' };
    }
  }

  async function handleChangeDelegationBackend(agentId: string, backend: string) {
    savingDelegation = { ...savingDelegation, [agentId]: true };
    delegationError = { ...delegationError, [agentId]: null };
    try {
      await setDelegationBackend(agentId, backend);
      const refreshed = await getDelegationRouting(agentId);
      delegationByAgent = { ...delegationByAgent, [agentId]: refreshed };
    } catch (err) {
      delegationError = {
        ...delegationError,
        [agentId]: err instanceof Error ? err.message : String(err),
      };
    } finally {
      savingDelegation = { ...savingDelegation, [agentId]: false };
    }
  }

  async function readModels(agentId: string): Promise<AgentModels> {
    try {
      return { options: await getModelOptions(agentId), loading: false, error: null };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return { options: null, loading: false, error: `Models could not be loaded: ${reason}` };
    }
  }

  // The picker and the profile are independent. Neither reads nor recovery ever issue a PUT.
  // Each host group is loaded in a single batched RPC so an unreachable host cannot stall healthy
  // hosts and all agents on a host commit synchronously in one reactive pass.
  async function loadAgentBatch(batchIds: string[]) {
    if (busy || batchIds.length === 0) return;
    const meta = new Map<
      string,
      { seq: number; pushError: string | null; subPushError: string | null; cuPushError: string | null }
    >();
    for (const agentId of batchIds) {
      const seq = (requestSeq.get(agentId) ?? 0) + 1;
      requestSeq.set(agentId, seq);
      const pushError = hostChainOf(agentId).pushError;
      const subPushError = hostDelegationOf(agentId).pushError;
      const cuPushError = hostToolRoutesOf(agentId).pushError;
      meta.set(agentId, { seq, pushError, subPushError, cuPushError });
      models[agentId] = { ...stateOf(agentId), loading: true };
      hostChains[agentId] = { ...UNKNOWN_HOST_CHAIN, pushError };
      hostDelegations[agentId] = { ...UNKNOWN_HOST_DELEGATION, pushError: subPushError };
      setHostToolRoutes(agentId, { ...UNKNOWN_HOST_TOOL_ROUTES, pushError: cuPushError });
    }
    try {
      const entries = await getAgentModelsBundle(batchIds);
      if (closed) return;
      const byId = new Map(entries.map((entry) => [entry.agentId, entry]));
      for (const agentId of batchIds) {
        const saved = meta.get(agentId)!;
        if (requestSeq.get(agentId) !== saved.seq) continue;
        const entry = byId.get(agentId);
        if (!entry) {
          models[agentId] = {
            options: null,
            loading: false,
            error: 'Models could not be loaded: Missing response.',
          };
          hostChains[agentId] = { ...UNKNOWN_HOST_CHAIN, status: 'unavailable', pushError: saved.pushError };
          hostDelegations[agentId] = {
            ...UNKNOWN_HOST_DELEGATION,
            status: 'unavailable',
            pushError: saved.subPushError,
          };
          setHostToolRoutes(agentId, {
            ...UNKNOWN_HOST_TOOL_ROUTES,
            status: 'unavailable',
            pushError: saved.cuPushError,
          });
          continue;
        }
        models[agentId] = entry.modelOptions
          ? { options: entry.modelOptions, loading: false, error: null }
          : {
              options: null,
              loading: false,
              error: `Models could not be loaded: ${entry.modelOptionsError ?? 'Unavailable'}`,
            };
        hostChains[agentId] = entry.fallbackChain
          ? { ...hostResult(entry.fallbackChain), pushError: saved.pushError }
          : { ...UNKNOWN_HOST_CHAIN, status: 'unavailable', pushError: saved.pushError };
        hostDelegations[agentId] = entry.delegationDefaults
          ? { ...hostDelegationResult(entry.delegationDefaults), pushError: saved.subPushError }
          : {
              ...UNKNOWN_HOST_DELEGATION,
              status: 'unavailable',
              pushError: saved.subPushError,
            };
        setHostToolRoutes(
          agentId,
          entry.toolRoutes
            ? { ...hostToolRoutesResult(entry.toolRoutes), pushError: saved.cuPushError }
            : {
                ...UNKNOWN_HOST_TOOL_ROUTES,
                status: 'unavailable',
                pushError: saved.cuPushError,
              },
        );
        if (entry.delegationRouting) delegationByAgent[agentId] = entry.delegationRouting;
      }
    } catch (err) {
      if (closed) return;
      const reason = err instanceof Error ? err.message : String(err);
      for (const agentId of batchIds) {
        const saved = meta.get(agentId)!;
        if (requestSeq.get(agentId) !== saved.seq) continue;
        models[agentId] = { options: null, loading: false, error: `Models could not be loaded: ${reason}` };
        hostChains[agentId] = { ...UNKNOWN_HOST_CHAIN, status: 'unavailable', pushError: saved.pushError };
        hostDelegations[agentId] = {
          ...UNKNOWN_HOST_DELEGATION,
          status: 'unavailable',
          pushError: saved.subPushError,
        };
        setHostToolRoutes(agentId, {
          ...UNKNOWN_HOST_TOOL_ROUTES,
          status: 'unavailable',
          pushError: saved.cuPushError,
        });
      }
    }
  }

  async function loadAgentsByHost(agents: readonly AgentConfig[]) {
    if (busy || agents.length === 0) return;
    const byHost = new Map<string, string[]>();
    for (const agent of agents) {
      const list = byHost.get(agent.hostId);
      if (list) list.push(agent.id);
      else byHost.set(agent.hostId, [agent.id]);
    }
    await Promise.all([...byHost.values()].map((ids) => loadAgentBatch(ids)));
  }

  // One batched request per host when the page is shown, and again when the roster changes.
  const agentIds = $derived(config.agents.map((a) => a.id).join('\u0000'));
  $effect(() => {
    void agentIds;
    const pending = untrack(() => config.agents.filter((agent) => !models[agent.id]));
    if (pending.length > 0) void loadAgentsByHost(pending);
  });

  /**
   * Agents whose model list could not be loaded are retried once their host answers
   * `/health` again. This runs only while something is unavailable and the page is visible.
   */
  async function recoverUnavailable() {
    if (typeof document !== 'undefined' && document.hidden) return;
    const failed = config.agents.filter(({ id }) =>
      !stateOf(id).loading &&
      (stateOf(id).error ||
        hostChainOf(id).status === 'unavailable' ||
        hostDelegationOf(id).status === 'unavailable' ||
        hostToolRoutesOf(id).status === 'unavailable'),
    );
    if (busy || !failed.length) return;
    try {
      const health = await getHostsHealth();
      if (closed) return;
      const online = new Set(health.filter((h) => h.online).map((h) => h.hostId));
      const toRetry = failed.filter((agent) => online.has(agent.hostId));
      if (toRetry.length > 0) void loadAgentsByHost(toRetry);
    } catch {
      // The next tick tries again.
    }
  }

  onMount(() => {
    const timer = setInterval(() => void recoverUnavailable(), RECOVERY_POLL_MS);
    return () => {
      closed = true;
      clearInterval(timer);
    };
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
  const globalSubagent = $derived(settings.global.subagentModel ?? EMPTY_SUBAGENT_MODEL);
  const globalSubagentMissing = $derived(
    globalSubagent.model !== null &&
      globalModelAvailability(merged, everyHostAnswered, globalSubagent.model) === 'missing',
  );
  /** What the hosts really do, next to the global row, so it never reads as applying where it does not. */
  const differingSubagents = $derived(
    config.agents.filter((a) =>
      differsFromGlobalSubagent(settings, a, stateOf(a.id).options, hostDelegationOf(a.id)),
    ),
  );
  const unverifiedSubagents = $derived(
    config.agents.filter(({ id }) =>
      ['absent', 'unavailable'].includes(hostDelegationOf(id).status),
    ),
  );
  const globalComputerUse = $derived(settings.global.computerUse ?? DEFAULT_COMPUTER_USE_ROUTE);
  const showGlobalComputerUse = $derived(config.agents.some((a) => toolRoutesSupported[a.id]));
  const globalComputerUseWarning = $derived.by(() => {
    if (
      !globalComputerUse.enabled ||
      !globalComputerUse.model ||
      globalModelAvailability(merged, everyHostAnswered, globalComputerUse.model) !== 'missing'
    ) {
      return null;
    }
    return {
      badge: 'No longer offered',
      message: `No host offers ${modelDisplayName(globalComputerUse.model.model, { provider: globalComputerUse.model.provider })} now. The choice is kept and skipped until a host offers it again.`,
    };
  });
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
    void loadAgentsByHost(config.agents);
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

  // Defaults never go through fallback reconciliation, even after a failed write.
  async function save(next: AgentSettings) {
    if (busy) return;
    busy = true;
    try {
      await apply({ agentSettings: next });
    } finally {
      busy = false;
    }
  }

  interface Write {
    agent: AgentConfig;
    before: FavoriteModel[];
    target: FavoriteModel[];
  }

  function inherits(agent: AgentConfig) {
    const host = hostChainOf(agent.id);
    const { loading, options } = stateOf(agent.id);
    if (!host.writable || host.pushError || loading || !options) return false;
    return chainSource(settings, agent, options, host) === 'global';
  }

  // Re-read before deciding what needs confirmation, including on a manual retry.
  async function planWrite(agent: AgentConfig, next: AgentSettings, globalEdit: boolean): Promise<Write | null> {
    const id = agent.id;
    const shown = hostChainOf(id);
    const [host, modelState] = await Promise.all([readChain(id), readModels(id)]);
    models[id] = modelState;
    hostChains[id] = { ...host, pushError: shown.pushError };
    if (!host.writable || !modelState.options || !chainsEqual(host.chain, shown.chain) ||
        (globalEdit && !inherits(agent))) {
      if (!globalEdit) throw new Error(`Review the refreshed fallbacks for ${agent.name} and try again.`);
      return null;
    }
    const target = gatewayChainFor(next, agent, modelState.options, host.chain);
    if (!target || chainsEqual(host.chain, target)) return null;
    return { agent, before: host.chain, target };
  }

  async function writeChain({ agent, before, target }: Write) {
    const id = agent.id;
    try {
      // Confirmation and the local save can both take time. Never substitute a new
      // target for the one reviewed, or overwrite a profile that changed meanwhile.
      const current = await readChain(id);
      if (!current.writable || !chainsEqual(current.chain, before)) {
        throw new Error('The host list changed or could not be verified. Review it before retrying.');
      }
      const result = hostResult(await setAgentFallbackChain(id, target));
      if (result.status !== 'ready' || !chainsEqual(result.chain, target)) {
        throw new Error('The host did not confirm the requested list.');
      }
      hostChains[id] = result;
    } catch (err) {
      // A lost reply does not tell us whether the write reached Hermes.
      const actual = await readChain(id);
      hostChains[id] = {
        ...actual,
        pushError: actual.status === 'ready' && chainsEqual(actual.chain, target)
          ? null : err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function confirmClear(removals: string[], returnFocus?: HTMLElement) {
    confirming = true;
    const confirmed = await confirmDialog({
      title: 'Clear fallback models?',
      message: removals.join(' '),
      detail: 'An agent left without fallbacks cannot switch models if its current model fails.',
      confirmLabel: 'Clear fallbacks',
      returnFocus,
      destructive: true,
    });
    confirming = false;
    return confirmed;
  }

  // Serialize settings edits. No local mutation, write or deferred work before consent.
  async function changeFallbacks(
    next: AgentSettings,
    agent?: AgentConfig,
    action: 'edit' | 'keep' | 'retry' = 'edit',
  ) {
    if (busy) return;
    const focus = captureFallbackFocus();
    busy = true;
    saveError = null;
    const affected = agent ? [agent] : agentsWithChangedChain(settings, next, config.agents);
    const candidates = agent ? [agent] : affected.filter(inherits);
    try {
      checking = candidates.map((a) => a.id);
      const plans = action === 'keep'
        ? []
        : await Promise.all(candidates.map((a) => planWrite(a, next, !agent)));
      checking = [];
      if (closed) return;
      const writes = plans.filter((w): w is Write => w !== null);
      const removals: string[] = [];
      if (!agent && settings.global.fallbackModels.length && !next.global.fallbackModels.length) {
        removals.push(`Remove the global list of ${chainNames(settings.global.fallbackModels)}.`);
      }
      for (const write of writes) {
        if (write.target.length === 0) {
          removals.push(`${write.agent.name} on ${hostName(write.agent.hostId)} will lose ${chainNames(write.before)}.`);
        }
      }
      if (agent && action !== 'retry') {
        const saved = findAgentOverride(settings, agent)?.fallbackModels;
        const replacement = gatewayChainFor(next, agent, stateOf(agent.id).options, hostChainOf(agent.id).chain);
        if (saved?.length && !replacement?.length && !writes.some((w) => chainsEqual(w.before, saved))) {
          removals.push(`Remove the saved list for ${agent.name} on ${hostName(agent.hostId)} (${chainNames(saved)}).`);
        }
      }
      if (removals.length && !(await confirmClear(removals, focus?.opener))) return;
      if (closed) return;

      for (const { agent: a } of writes) hostChains[a.id].pushing = true;
      if (action !== 'retry' && !(await apply({ agentSettings: next }))) return;
      for (const a of affected) {
        if (hostChains[a.id]) hostChains[a.id].pushError = null;
      }
      await Promise.all(writes.map(writeChain));
    } catch (err) {
      saveError = err instanceof Error ? err.message : String(err);
    } finally {
      checking = [];
      for (const a of candidates) hostChains[a.id].pushing = false;
      busy = false;
      await focus?.restore();
    }
  }

  interface SubagentWrite {
    agent: AgentConfig;
    before: SubagentModelConfig;
    target: SubagentModelConfig;
  }

  function inheritsSubagent(agent: AgentConfig) {
    const host = hostDelegationOf(agent.id);
    const { loading, options } = stateOf(agent.id);
    if (!host.writable || host.customEndpoint || host.pushError || loading || !options) return false;
    return delegationSource(settings, agent, options, host) === 'global';
  }

  async function planSubagentWrite(
    agent: AgentConfig,
    next: AgentSettings,
    globalEdit: boolean,
  ): Promise<SubagentWrite | null> {
    const id = agent.id;
    const shown = hostDelegationOf(id);
    const [host, modelState] = await Promise.all([readDelegationDefaults(id), readModels(id)]);
    models[id] = modelState;
    hostDelegations[id] = { ...host, pushError: shown.pushError };
    if (
      host.status !== 'ready' ||
      !host.writable ||
      host.customEndpoint ||
      host.customEndpoint !== shown.customEndpoint ||
      !subagentModelsEqual(host.defaults, shown.defaults) ||
      (globalEdit && !inheritsSubagent(agent))
    ) {
      if (!globalEdit) {
        throw new Error(`Review the refreshed sub-agent settings for ${agent.name} and try again.`);
      }
      return null;
    }
    const target = gatewaySubagentModelFor(next, agent, modelState.options, host.defaults);
    if (!target || subagentModelsEqual(host.defaults, target)) return null;
    return { agent, before: host.defaults, target };
  }

  async function writeSubagentDefaults({ agent, before, target }: SubagentWrite) {
    const id = agent.id;
    try {
      const current = await readDelegationDefaults(id);
      if (current.status !== 'ready' || !current.writable || !subagentModelsEqual(current.defaults, before)) {
        throw new Error(
          'The host sub-agent setting changed or could not be verified. Review it before retrying.',
        );
      }
      const result = hostDelegationResult(await setAgentDelegationDefaults(id, target));
      if (result.status !== 'ready' || !subagentModelsEqual(result.defaults, target)) {
        throw new Error('The host did not confirm the requested sub-agent setting.');
      }
      hostDelegations[id] = result;
    } catch (err) {
      const actual = await readDelegationDefaults(id);
      hostDelegations[id] = {
        ...actual,
        pushError:
          actual.status === 'ready' && subagentModelsEqual(actual.defaults, target)
            ? null
            : err instanceof Error
              ? err.message
              : String(err),
      };
    }
  }

  async function changeSubagent(
    next: AgentSettings,
    agent?: AgentConfig,
    action: 'edit' | 'keep' | 'retry' = 'edit',
  ) {
    if (busy) return;
    busy = true;
    saveError = null;
    const affected = agent ? [agent] : agentsWithChangedSubagentModel(settings, next, config.agents);
    const candidates = agent ? [agent] : affected.filter(inheritsSubagent);
    try {
      checkingSubagent = candidates.map((a) => a.id);
      const plans =
        action === 'keep'
          ? []
          : await Promise.all(candidates.map((a) => planSubagentWrite(a, next, !agent)));
      checkingSubagent = [];
      if (closed) return;
      const writes = plans.filter((w): w is SubagentWrite => w !== null);
      for (const { agent: a } of writes) hostDelegations[a.id].pushing = true;
      if (action !== 'retry' && !(await apply({ agentSettings: next }))) return;
      for (const a of affected) {
        if (hostDelegations[a.id]) hostDelegations[a.id].pushError = null;
      }
      await Promise.all(writes.map(writeSubagentDefaults));
    } catch (err) {
      saveError = err instanceof Error ? err.message : String(err);
    } finally {
      checkingSubagent = [];
      for (const a of candidates) {
        if (hostDelegations[a.id]) hostDelegations[a.id].pushing = false;
      }
      busy = false;
    }
  }

  interface ComputerUseWrite {
    agent: AgentConfig;
    before: ComputerUseRouteConfig | null;
    target: ComputerUseRouteConfig | null;
  }

  function inheritsComputerUse(agent: AgentConfig) {
    const host = hostToolRoutesOf(agent.id);
    const { loading, options } = stateOf(agent.id);
    if (host.status !== 'ready' || !host.writable || host.pushError || loading || !options) {
      return false;
    }
    return computerUseSource(settings, agent, options, host) === 'global';
  }

  async function planComputerUseWrite(
    agent: AgentConfig,
    next: AgentSettings,
    globalEdit: boolean,
  ): Promise<ComputerUseWrite | null> {
    const id = agent.id;
    const shown = hostToolRoutesOf(id);
    const [host, modelState] = await Promise.all([readToolRoutes(id), readModels(id)]);
    models[id] = modelState;
    setHostToolRoutes(id, { ...host, pushError: shown.pushError });
    if (host.status === 'absent') {
      // No tool-routes bridge on this host: still save in Iris without attempting a host write.
      return null;
    }
    if (
      host.status !== 'ready' ||
      !host.writable ||
      !computerUseRoutesEqual(host.route, shown.route) ||
      (globalEdit && !inheritsComputerUse(agent))
    ) {
      if (!globalEdit) {
        throw new Error(
          `Review the refreshed computer-use settings for ${agent.name} and try again.`,
        );
      }
      return null;
    }
    const target = gatewayComputerUseFor(next, agent, modelState.options, host.route);
    if (target === undefined || computerUseRoutesEqual(host.route, target)) return null;
    return { agent, before: host.route, target };
  }

  async function writeComputerUse({ agent, before, target }: ComputerUseWrite) {
    const id = agent.id;
    try {
      const current = await readToolRoutes(id);
      if (
        current.status !== 'ready' ||
        !current.writable ||
        !computerUseRoutesEqual(current.route, before)
      ) {
        throw new Error(
          'The host computer-use setting changed or could not be verified. Review it before retrying.',
        );
      }
      const result = hostToolRoutesResult(await setAgentToolRoutes(id, target));
      if (result.status !== 'ready' || !computerUseRoutesEqual(result.route, target)) {
        throw new Error('The host did not confirm the requested computer-use setting.');
      }
      setHostToolRoutes(id, result);
    } catch (err) {
      const actual = await readToolRoutes(id);
      setHostToolRoutes(id, {
        ...actual,
        pushError:
          actual.status === 'ready' && computerUseRoutesEqual(actual.route, target)
            ? null
            : err instanceof Error
              ? err.message
              : String(err),
      });
    }
  }

  async function changeComputerUse(
    next: AgentSettings,
    agent?: AgentConfig,
    action: 'edit' | 'keep' | 'retry' = 'edit',
  ) {
    if (busy) return;
    busy = true;
    saveError = null;
    const affected = agent ? [agent] : agentsWithChangedComputerUse(settings, next, config.agents);
    const candidates = agent ? [agent] : affected.filter(inheritsComputerUse);
    try {
      checkingComputerUse = candidates.map((a) => a.id);
      const plans =
        action === 'keep'
          ? []
          : await Promise.all(candidates.map((a) => planComputerUseWrite(a, next, !agent)));
      checkingComputerUse = [];
      if (closed) return;
      const writes = plans.filter((w): w is ComputerUseWrite => w !== null);
      for (const { agent: a } of writes) hostToolRoutes[a.id].pushing = true;
      if (action !== 'retry' && !(await apply({ agentSettings: next }))) return;
      for (const a of affected) {
        if (hostToolRoutes[a.id]) hostToolRoutes[a.id].pushError = null;
      }
      await Promise.all(writes.map(writeComputerUse));
    } catch (err) {
      saveError = err instanceof Error ? err.message : String(err);
    } finally {
      checkingComputerUse = [];
      for (const a of candidates) {
        if (hostToolRoutes[a.id]) hostToolRoutes[a.id].pushing = false;
      }
      busy = false;
    }
  }

  async function removeOrphan(entry: AgentSettings['agents'][number]) {
    if (entry.fallbackModels?.length && !(await confirmClear([
      `Remove saved settings for ${entry.agentId} on ${hostName(entry.hostId)}, including ${chainNames(entry.fallbackModels)}.`,
    ]))) return;
    await save(removeAgentOverride(settings, entry));
  }

  function handleToggleFavorite(fav: FavoriteModel) {
    void apply({ favoriteModels: toggleFavorite(favorites, fav) });
  }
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
  inert={busy}
  data-agents-global
>
  {#if checking.length || (busy && !confirming) || anyLoading || (unavailableCount > 0 && merged)}
    <p class="px-4 py-2.5 text-xs iris-muted" role="status">
      {#if checking.length}
        Checking host lists…
      {:else if busy && !confirming}
        Saving…
      {:else if anyLoading}
        Loading models…
      {:else if unavailableCount > 0 && merged}
        {unavailableCount === 1
          ? 'One agent could not be reached; its models are not listed.'
          : `${unavailableCount} agents could not be reached; their models are not listed.`}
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
      <p class="w-full text-xs" data-global-warning="default">
        <span class="iris-tint-warn rounded px-1.5 py-0.5 text-[11px] font-medium">No longer offered</span>
        <span class="iris-muted">
          No host offers {modelDisplayName(globalDefault.model, { provider: globalDefault.provider })}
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
        onChange={(chain) => changeFallbacks(setGlobalFallbackModels(settings, chain))}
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
        sourceNote={globalSourceNote}
        defaultOption={{
          label: 'Same as agent',
          hint: 'Sub-agents inherit the model of the agent that spawns them.',
        }}
        currentModel={globalSubagent.model?.model ?? null}
        currentProvider={globalSubagent.model?.provider ?? null}
        showReasoning={true}
        allowInheritEffort={true}
        reasoningEffort={globalSubagent.reasoningEffort}
        options={merged}
        loading={anyLoading}
        loadError={globalLoadError}
        {favorites}
        triggerClass="iris-control flex min-w-0 max-w-[20rem] items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs"
        triggerAriaLabel={globalSubagent.model
          ? `Sub-agent model for all agents: ${modelAccessibleName(globalSubagent.model.model, { provider: globalSubagent.model.provider })}. Change model`
          : 'Sub-agent model for all agents: same as agent. Change model'}
        onRefresh={config.agents.length > 0 ? reloadAll : null}
        onToggleFavorite={handleToggleFavorite}
        onSelect={(selection) =>
          changeSubagent(
            setGlobalSubagentModel(
              settings,
              selection
                ? {
                    model: { provider: selection.provider, model: selection.model },
                    reasoningEffort: parseReasoningEffort(selection.reasoningEffort) ?? null,
                  }
                : {
                    model: null,
                    reasoningEffort: globalSubagent.reasoningEffort,
                  },
            ),
          )}
      />
      {#if globalSubagent.model === null}
        <label class="flex items-center gap-1.5 text-[11px] iris-muted">
          <span>Effort</span>
          <select
            class="iris-control rounded-lg px-2 py-1 text-xs"
            aria-label="Sub-agent reasoning effort for all agents"
            data-global-subagent-effort
            value={globalSubagent.reasoningEffort ?? ''}
            disabled={busy}
            onchange={(e) =>
              void changeSubagent(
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
    {#if globalSubagentMissing && globalSubagent.model}
      <p class="w-full text-[11px]" data-global-warning="subagent">
        <span class="iris-tint-warn rounded px-1.5 py-0.5 font-medium">No longer offered</span>
        <span class="iris-muted">
          No host offers {modelDisplayName(globalSubagent.model.model, { provider: globalSubagent.model.provider })}
          now. The choice is kept and skipped until a host offers it again.
        </span>
      </p>
    {/if}
    {#if differingSubagents.length > 0}
      <ul class="w-full space-y-1 text-[11px]" data-global-subagent-differs>
        {#each differingSubagents as agent (agent.id)}
          {@const host = hostDelegationOf(agent.id)}
          <li class="flex flex-wrap items-center gap-x-2 gap-y-1" data-differs-agent={agent.id}>
            <span class="iris-tint-warn rounded px-1.5 py-0.5 font-medium">Different</span>
            <span class="min-w-0 iris-muted">
              <span class="iris-text">{agent.name}</span> on {hostName(agent.hostId)}:
              {host.customEndpoint ? 'a custom endpoint set on the host' : subagentSummary(host.defaults)}
            </span>
            {#if host.writable && !host.customEndpoint}
              <button
                type="button"
                class="iris-control shrink-0 px-2 py-0.5 text-[11px]"
                aria-label="Use the All agents sub-agent setting for {agent.name}"
                disabled={busy}
                onclick={() => changeSubagent(setAgentSubagentModel(settings, agent, null), agent)}
              >
                {host.pushing ? 'Updating…' : 'Match'}
              </button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
    {#if unverifiedSubagents.length > 0}
      <p class="w-full text-[11px] iris-muted" data-global-subagent-unverified>
        Could not check: {unverifiedSubagents.map((a) => a.name).join(', ')}. These may use a
        different sub-agent setting.
      </p>
    {/if}
  </div>

  {#if showGlobalComputerUse}
    <ComputerUseModelRow
      mode="global"
      idPrefix="agents-global"
      subject="all agents"
      sourceNote={globalSourceNote}
      options={merged}
      loading={anyLoading}
      loadError={globalLoadError}
      {favorites}
      {busy}
      value={globalComputerUse}
      warning={globalComputerUseWarning}
      onRefresh={config.agents.length > 0 ? reloadAll : null}
      onToggleFavorite={handleToggleFavorite}
      onChange={(next) => changeComputerUse(setGlobalComputerUse(settings, next))}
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
      {@const state = stateOf(agent.id)}
      <AgentModelCard
        {agent}
        hostName={group.host.name}
        {settings}
        options={state.options}
        loading={state.loading}
        loadError={state.error}
        {favorites}
        onRefresh={() => void loadAgentBatch([agent.id])}
        onToggleFavorite={handleToggleFavorite}
        onSettingsChange={save}
        {busy}
        checking={checking.includes(agent.id)}
        hostChain={hostChainOf(agent.id)}
        onFallbackChange={(chain) => changeFallbacks(setAgentFallbackModels(settings, agent, chain), agent)}
        onRetry={() => changeFallbacks(settings, agent, 'retry')}
        onAdoptHostChain={() => changeFallbacks(
          setAgentFallbackModels(settings, agent, hostChainOf(agent.id).chain), agent, 'keep',
        )}
        checkingSubagent={checkingSubagent.includes(agent.id)}
        hostDelegation={hostDelegationOf(agent.id)}
        onSubagentChange={(subagent) =>
          changeSubagent(setAgentSubagentModel(settings, agent, subagent), agent)}
        onRetrySubagent={() => changeSubagent(settings, agent, 'retry')}
        onAdoptHostSubagent={() =>
          changeSubagent(
            setAgentSubagentModel(settings, agent, hostDelegationOf(agent.id).defaults),
            agent,
            'keep',
          )}
        showComputerUse={toolRoutesSupported[agent.id] ?? false}
        checkingComputerUse={checkingComputerUse.includes(agent.id)}
        hostToolRoutes={hostToolRoutesOf(agent.id)}
        onComputerUseChange={(route) =>
          changeComputerUse(setAgentComputerUse(settings, agent, route), agent)}
        onRetryComputerUse={() => changeComputerUse(settings, agent, 'retry')}
        onAdoptHostComputerUse={() =>
          changeComputerUse(
            setAgentComputerUse(
              settings,
              agent,
              hostToolRoutesOf(agent.id).route ?? DEFAULT_COMPUTER_USE_ROUTE,
            ),
            agent,
            'keep',
          )}
        delegationRouting={delegationByAgent[agent.id] ?? null}
        savingDelegation={Boolean(savingDelegation[agent.id])}
        delegationError={delegationError[agent.id] ?? null}
        onChangeDelegationBackend={(backend) => handleChangeDelegationBackend(agent.id, backend)}
      />
      {/each}
    </div>
  {/each}
{/if}

<!-- Saved settings of agents that are no longer configured -->
{#if orphans.length > 0}
  <AdvancedBlock label="No longer available ({orphans.length})" data-agents-orphans>
    <p class="px-4 py-3 text-xs leading-relaxed iris-muted">
      Settings saved for agents that are not configured any more. They are kept in case the
      agent comes back, and apply again if it does.
    </p>
    <ul class="divide-y divide-[var(--glass-hairline)]">
      {#each orphans as entry (entry.hostId + '\u0000' + entry.agentId)}
        <li class="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
          <div class="min-w-0 flex-1 text-xs">
            <div class="iris-text">
              <span class="font-mono">{entry.agentId}</span>
              <span class="iris-dim">on</span>
              <span>{hostName(entry.hostId)}</span>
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
            aria-label="Remove the saved settings of {entry.agentId} on {hostName(entry.hostId)}"
            disabled={busy}
            onclick={() => removeOrphan(entry)}
          >
            Remove
          </button>
        </li>
      {/each}
    </ul>
  </AdvancedBlock>
{/if}

{#if saveError}
  <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{saveError}</p>
{/if}
