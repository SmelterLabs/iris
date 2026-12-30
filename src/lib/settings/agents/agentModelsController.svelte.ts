import { untrack } from 'svelte';
import {
  agentsWithChangedChain,
  agentsWithChangedComputerUse,
  agentsWithChangedSubagentModel,
  chainsEqual,
  computerUseRoutesEqual,
  DEFAULT_COMPUTER_USE_ROUTE,
  describeGlobalChain,
  EMPTY_SUBAGENT_MODEL,
  findAgentOverride,
  gatewayChainFor,
  gatewayComputerUseFor,
  gatewaySubagentModelFor,
  globalModelAvailability,
  mergeModelOptions,
  orphanedOverrides,
  removeAgentOverride,
  subagentModelsEqual,
} from '../../agentModels';
import { confirmDialog } from '../../confirmDialog.svelte';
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
import { modelDisplayName } from '../../modelDisplay';
import { toggleFavorite } from '../../modelPicker';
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
import { captureFallbackFocus } from './fallbackFocus';
import { chainNames, chainSource, hostResult, UNKNOWN_HOST_CHAIN, type HostChainView } from './hostChain';
import {
  delegationSource,
  differsFromGlobalSubagent,
  hostDelegationResult,
  UNKNOWN_HOST_DELEGATION,
  type HostDelegationView,
} from './hostDelegation';
import {
  computerUseSource,
  hostToolRoutesResult,
  UNKNOWN_HOST_TOOL_ROUTES,
  type HostToolRoutesView,
} from './hostToolRoutes';

export interface AgentModelsState {
  options: ModelOptionsResponse | null;
  loading: boolean;
  error: string | null;
}

export interface AgentModelsControllerDeps {
  getSettings: () => AgentSettings;
  getFavorites: () => FavoriteModel[];
  getHosts: () => readonly Pick<HostConfig, 'id' | 'name'>[];
  getAgents: () => readonly AgentConfig[];
  onUiChange: (patch: {
    agentSettings?: AgentSettings;
    favoriteModels?: FavoriteModel[];
  }) => void | Promise<void>;
}

/** How often an unreachable gateway is looked at again while a models/agents page is open. */
export const RECOVERY_POLL_MS = 10_000;

interface FallbackWrite {
  agent: AgentConfig;
  before: FavoriteModel[];
  target: FavoriteModel[];
}

interface SubagentWrite {
  agent: AgentConfig;
  before: SubagentModelConfig;
  target: SubagentModelConfig;
}

interface ComputerUseWrite {
  agent: AgentConfig;
  before: ComputerUseRouteConfig | null;
  target: ComputerUseRouteConfig | null;
}

/**
 * Shared state and safe gateway write coordination for Settings → Models and Settings → Agents.
 *
 * Guarantees preserved across all model surfaces:
 * - One batched `getAgentModelsBundle` request per gateway on load.
 * - Re-reads the gateway before every write and refuses when the live value changed meanwhile.
 * - Asks for confirmation before clearing fallback models.
 * - Re-reads after a failed or lost write reply so unconfirmed writes are reported accurately.
 * - Retries unreachable gateways once `/health` reports them online again.
 */
export function createAgentModelsController(deps: AgentModelsControllerDeps) {
  let models = $state<Record<string, AgentModelsState>>({});
  let saveError = $state<string | null>(null);
  const requestSeq = new Map<string, number>();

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

  function stateOf(agentId: string): AgentModelsState {
    return models[agentId] ?? { options: null, loading: false, error: null };
  }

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

  function hostName(hostId: string): string {
    return deps.getHosts().find((h) => h.id === hostId)?.name ?? hostId;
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

  async function readModels(agentId: string): Promise<AgentModelsState> {
    try {
      return { options: await getModelOptions(agentId), loading: false, error: null };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return { options: null, loading: false, error: `Models could not be loaded: ${reason}` };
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

  // The picker and the profile are independent. Neither reads nor recovery ever issue a PUT.
  // Each gateway group is loaded in a single batched RPC so an unreachable gateway cannot stall
  // healthy gateways and all agents on a gateway commit synchronously in one reactive pass.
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

  function loadPendingAgents() {
    const pending = untrack(() => deps.getAgents().filter((agent) => !models[agent.id]));
    if (pending.length > 0) void loadAgentsByHost(pending);
  }

  function reloadAll() {
    void loadAgentsByHost(deps.getAgents());
  }

  /**
   * Agents whose model list could not be loaded are retried once their gateway answers
   * `/health` again. Runs only while something is unavailable and the page is visible.
   */
  async function recoverUnavailable() {
    if (typeof document !== 'undefined' && document.hidden) return;
    const agents = deps.getAgents();
    const failed = agents.filter(({ id }) =>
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

  function startRecoveryPolling(): () => void {
    const timer = setInterval(() => void recoverUnavailable(), RECOVERY_POLL_MS);
    return () => {
      closed = true;
      clearInterval(timer);
    };
  }

  async function apply(patch: Parameters<AgentModelsControllerDeps['onUiChange']>[0]): Promise<boolean> {
    saveError = null;
    try {
      await deps.onUiChange(patch);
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

  function inherits(agent: AgentConfig) {
    const host = hostChainOf(agent.id);
    const { loading, options } = stateOf(agent.id);
    if (!host.writable || host.pushError || loading || !options) return false;
    return chainSource(deps.getSettings(), agent, options, host) === 'global';
  }

  // Re-read before deciding what needs confirmation, including on a manual retry.
  async function planWrite(
    agent: AgentConfig,
    next: AgentSettings,
    globalEdit: boolean,
  ): Promise<FallbackWrite | null> {
    const id = agent.id;
    const shown = hostChainOf(id);
    const [host, modelState] = await Promise.all([readChain(id), readModels(id)]);
    models[id] = modelState;
    hostChains[id] = { ...host, pushError: shown.pushError };
    if (
      !host.writable ||
      !modelState.options ||
      !chainsEqual(host.chain, shown.chain) ||
      (globalEdit && !inherits(agent))
    ) {
      if (!globalEdit) throw new Error(`Review the refreshed fallbacks for ${agent.name} and try again.`);
      return null;
    }
    const target = gatewayChainFor(next, agent, modelState.options, host.chain);
    if (!target || chainsEqual(host.chain, target)) return null;
    return { agent, before: host.chain, target };
  }

  async function writeChain({ agent, before, target }: FallbackWrite) {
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
        pushError:
          actual.status === 'ready' && chainsEqual(actual.chain, target)
            ? null
            : err instanceof Error
              ? err.message
              : String(err),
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
    const settings = deps.getSettings();
    const agents = deps.getAgents();
    const affected = agent ? [agent] : agentsWithChangedChain(settings, next, agents);
    const candidates = agent ? [agent] : affected.filter(inherits);
    try {
      checking = candidates.map((a) => a.id);
      const plans =
        action === 'keep'
          ? []
          : await Promise.all(candidates.map((a) => planWrite(a, next, !agent)));
      checking = [];
      if (closed) return;
      const writes = plans.filter((w): w is FallbackWrite => w !== null);
      const removals: string[] = [];
      if (!agent && settings.global.fallbackModels.length && !next.global.fallbackModels.length) {
        removals.push(`Remove the global list of ${chainNames(settings.global.fallbackModels)}.`);
      }
      for (const write of writes) {
        if (write.target.length === 0) {
          removals.push(
            `${write.agent.name} on ${hostName(write.agent.hostId)} will lose ${chainNames(write.before)}.`,
          );
        }
      }
      if (agent && action !== 'retry') {
        const saved = findAgentOverride(settings, agent)?.fallbackModels;
        const replacement = gatewayChainFor(
          next,
          agent,
          stateOf(agent.id).options,
          hostChainOf(agent.id).chain,
        );
        if (saved?.length && !replacement?.length && !writes.some((w) => chainsEqual(w.before, saved))) {
          removals.push(
            `Remove the saved list for ${agent.name} on ${hostName(agent.hostId)} (${chainNames(saved)}).`,
          );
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
      for (const a of candidates) {
        if (hostChains[a.id]) hostChains[a.id].pushing = false;
      }
      busy = false;
      await focus?.restore();
    }
  }

  function inheritsSubagent(agent: AgentConfig) {
    const host = hostDelegationOf(agent.id);
    const { loading, options } = stateOf(agent.id);
    if (!host.writable || host.customEndpoint || host.pushError || loading || !options) return false;
    return delegationSource(deps.getSettings(), agent, options, host) === 'global';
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
    const settings = deps.getSettings();
    const agents = deps.getAgents();
    const affected = agent ? [agent] : agentsWithChangedSubagentModel(settings, next, agents);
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

  function inheritsComputerUse(agent: AgentConfig) {
    const host = hostToolRoutesOf(agent.id);
    const { loading, options } = stateOf(agent.id);
    if (host.status !== 'ready' || !host.writable || host.pushError || loading || !options) {
      return false;
    }
    return computerUseSource(deps.getSettings(), agent, options, host) === 'global';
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
      // No tool-routes bridge on this gateway: still save in Iris without attempting a gateway write.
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
    const settings = deps.getSettings();
    const agents = deps.getAgents();
    const affected = agent ? [agent] : agentsWithChangedComputerUse(settings, next, agents);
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
    if (
      entry.fallbackModels?.length &&
      !(await confirmClear([
        `Remove saved settings for ${entry.agentId} on ${hostName(entry.hostId)}, including ${chainNames(entry.fallbackModels)}.`,
      ]))
    ) {
      return;
    }
    await save(removeAgentOverride(deps.getSettings(), entry));
  }

  function handleToggleFavorite(fav: FavoriteModel) {
    void apply({ favoriteModels: toggleFavorite(deps.getFavorites(), fav) });
  }

  const everyHostAnswered = $derived(
    deps.getAgents().length > 0 && deps.getAgents().every((a) => stateOf(a.id).options !== null),
  );
  const anyLoading = $derived(deps.getAgents().some((a) => stateOf(a.id).loading));
  const unavailableCount = $derived(deps.getAgents().filter((a) => stateOf(a.id).error).length);
  const merged = $derived(mergeModelOptions(deps.getAgents().map((a) => stateOf(a.id).options)));
  const globalLoadError = $derived(
    deps.getAgents().length === 0
      ? 'Add an agent to list its models.'
      : !merged && unavailableCount > 0
        ? 'No gateway could be reached, so no models are listed. Saved values are kept.'
        : null,
  );
  const globalDefault = $derived(deps.getSettings().global.defaultModel);
  const globalDefaultMissing = $derived(
    globalDefault !== null &&
      globalModelAvailability(merged, everyHostAnswered, globalDefault) === 'missing',
  );
  const globalSubagent = $derived(deps.getSettings().global.subagentModel ?? EMPTY_SUBAGENT_MODEL);
  const globalSubagentMissing = $derived(
    globalSubagent.model !== null &&
      globalModelAvailability(merged, everyHostAnswered, globalSubagent.model) === 'missing',
  );
  const differingSubagents = $derived(
    deps.getAgents().filter((a) =>
      differsFromGlobalSubagent(
        deps.getSettings(),
        a,
        stateOf(a.id).options,
        hostDelegationOf(a.id),
      ),
    ),
  );
  const unverifiedSubagents = $derived(
    deps.getAgents().filter(({ id }) => ['absent', 'unavailable'].includes(hostDelegationOf(id).status)),
  );
  const globalComputerUse = $derived(
    deps.getSettings().global.computerUse ?? DEFAULT_COMPUTER_USE_ROUTE,
  );
  const showGlobalComputerUse = $derived(deps.getAgents().some((a) => toolRoutesSupported[a.id]));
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
      message: `No gateway offers ${modelDisplayName(globalComputerUse.model.model, { provider: globalComputerUse.model.provider })} now. The choice is kept and skipped until a gateway offers it again.`,
    };
  });
  const globalEntries = $derived(
    describeGlobalChain(
      deps.getSettings().global.fallbackModels,
      globalDefault,
      merged,
      everyHostAnswered,
    ),
  );
  const globalSourceNote = $derived(
    deps.getHosts().length > 1
      ? 'Models offered by any of your gateways'
      : 'Models offered by your gateway',
  );
  const orphans = $derived(orphanedOverrides(deps.getSettings(), deps.getAgents()));

  return {
    get saveError() {
      return saveError;
    },
    get busy() {
      return busy;
    },
    get confirming() {
      return confirming;
    },
    get checking() {
      return checking;
    },
    get checkingSubagent() {
      return checkingSubagent;
    },
    get checkingComputerUse() {
      return checkingComputerUse;
    },
    get toolRoutesSupported() {
      return toolRoutesSupported;
    },
    get delegationByAgent() {
      return delegationByAgent;
    },
    get savingDelegation() {
      return savingDelegation;
    },
    get delegationError() {
      return delegationError;
    },
    get everyHostAnswered() {
      return everyHostAnswered;
    },
    get anyLoading() {
      return anyLoading;
    },
    get unavailableCount() {
      return unavailableCount;
    },
    get merged() {
      return merged;
    },
    get globalLoadError() {
      return globalLoadError;
    },
    get globalDefault() {
      return globalDefault;
    },
    get globalDefaultMissing() {
      return globalDefaultMissing;
    },
    get globalSubagent() {
      return globalSubagent;
    },
    get globalSubagentMissing() {
      return globalSubagentMissing;
    },
    get differingSubagents() {
      return differingSubagents;
    },
    get unverifiedSubagents() {
      return unverifiedSubagents;
    },
    get globalComputerUse() {
      return globalComputerUse;
    },
    get showGlobalComputerUse() {
      return showGlobalComputerUse;
    },
    get globalComputerUseWarning() {
      return globalComputerUseWarning;
    },
    get globalEntries() {
      return globalEntries;
    },
    get globalSourceNote() {
      return globalSourceNote;
    },
    get orphans() {
      return orphans;
    },
    stateOf,
    hostChainOf,
    hostDelegationOf,
    hostToolRoutesOf,
    hostName,
    loadAgentBatch,
    loadAgentsByHost,
    loadPendingAgents,
    reloadAll,
    recoverUnavailable,
    startRecoveryPolling,
    apply,
    save,
    changeFallbacks,
    changeSubagent,
    changeComputerUse,
    handleChangeDelegationBackend,
    removeOrphan,
    handleToggleFavorite,
  };
}

export type AgentModelsController = ReturnType<typeof createAgentModelsController>;
