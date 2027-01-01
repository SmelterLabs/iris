/**
 * Agent model settings: the default model and the ordered chain of fallback models, set
 * for all agents and overridden per agent (Settings → Agents).
 *
 * This module is the single place that decides which model a new session starts on and
 * which models may stand in for it. Plain TypeScript with no Svelte or DOM dependency.
 *
 * Resolution order
 * - Default model: the agent's own override, then the global default, then whatever the
 *   agent's host reports as its default. A saved model the host does not offer is skipped,
 *   never an error.
 * - Fallback chain: the agent's own chain when it has one (even an empty one), otherwise
 *   the global chain. The two are never merged.
 */
import { isPeerDiscoveredModel, verifiedProviderModels } from './modelPicker';
import { parseReasoningEffort } from './reasoningEffort';
import type {
  AgentConfig,
  AgentOverride,
  AgentSettings,
  ComputerUseActivation,
  ComputerUseRouteConfig,
  FavoriteModel,
  ModelOptionsResponse,
  SubagentModelConfig,
} from './types';

/** Most entries a fallback chain may hold; the same limit is applied when the file is saved. */
export const MAX_FALLBACK_MODELS = 10;
/** Maximum number of scope entries (MCP servers, extra tools, exit tools) per tool route. */
export const MAX_TOOL_ROUTE_SCOPES = 64;

export const EMPTY_SUBAGENT_MODEL: SubagentModelConfig = {
  model: null,
  reasoningEffort: null,
};

export const DEFAULT_COMPUTER_USE_ROUTE: ComputerUseRouteConfig = {
  enabled: false,
  model: null,
  reasoningEffort: null,
  includeBuiltinTools: true,
  mcpServers: [],
  extraTools: [],
  exitTools: [],
  activation: 'second_call',
};

export const EMPTY_AGENT_SETTINGS: AgentSettings = {
  global: { defaultModel: null, fallbackModels: [], subagentModel: null, computerUse: null },
  agents: [],
};

/** The part of an agent that names it in the settings: its host and its id. */
export type AgentRef = Pick<AgentConfig, 'id' | 'hostId'>;

/**
 * Whether two values name the same model. Case is ignored, as it is where the gateway and
 * the bridge plugin compare chain entries, so a host that reports an id in another case is
 * not seen as holding a different model.
 */
export function sameModel(a: FavoriteModel | null, b: FavoriteModel | null): boolean {
  return Boolean(
    a &&
      b &&
      a.provider.toLowerCase() === b.provider.toLowerCase() &&
      a.model.toLowerCase() === b.model.toLowerCase(),
  );
}

function parseModel(raw: unknown): FavoriteModel | null {
  if (!raw || typeof raw !== 'object') return null;
  const { provider, model } = raw as Record<string, unknown>;
  if (typeof provider !== 'string' || typeof model !== 'string') return null;
  if (!provider.trim() || !model.trim()) return null;
  return { provider: provider.trim(), model: model.trim() };
}

function parseChain(raw: unknown): FavoriteModel[] {
  if (!Array.isArray(raw)) return [];
  const out: FavoriteModel[] = [];
  for (const item of raw) {
    const model = parseModel(item);
    if (model && !out.some((m) => sameModel(m, model))) out.push(model);
  }
  return out.slice(0, MAX_FALLBACK_MODELS);
}

export function parseSubagentModel(raw: unknown): SubagentModelConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  return {
    model: parseModel(obj.model),
    reasoningEffort: parseReasoningEffort(obj.reasoningEffort) ?? null,
  };
}

export function isEmptySubagentModel(cfg: SubagentModelConfig | null | undefined): boolean {
  return !cfg || (cfg.model === null && cfg.reasoningEffort === null);
}

export function subagentModelsEqual(
  a: SubagentModelConfig | null | undefined,
  b: SubagentModelConfig | null | undefined,
): boolean {
  const left = a ?? EMPTY_SUBAGENT_MODEL;
  const right = b ?? EMPTY_SUBAGENT_MODEL;
  const modelsMatch =
    (left.model === null && right.model === null) || sameModel(left.model, right.model);
  return modelsMatch && (left.reasoningEffort ?? null) === (right.reasoningEffort ?? null);
}

function cleanScopeList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 200 || /[\u0000-\u001f\u007f]/.test(trimmed)) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
    if (out.length >= MAX_TOOL_ROUTE_SCOPES) break;
  }
  return out;
}

export function parseComputerUseActivation(raw: unknown): ComputerUseActivation {
  if (typeof raw !== 'string') return 'second_call';
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'immediate' || normalized === 'first_call' || normalized === 'first-call') {
    return 'immediate';
  }
  return 'second_call';
}

export function parseComputerUseRoute(raw: unknown): ComputerUseRouteConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const model = parseModel(obj.model);
  return {
    enabled: obj.enabled === true && model !== null,
    model,
    reasoningEffort: parseReasoningEffort(obj.reasoningEffort) ?? null,
    includeBuiltinTools: typeof obj.includeBuiltinTools === 'boolean' ? obj.includeBuiltinTools : true,
    mcpServers: cleanScopeList(obj.mcpServers),
    extraTools: cleanScopeList(obj.extraTools),
    exitTools: cleanScopeList(obj.exitTools),
    activation: parseComputerUseActivation(obj.activation),
  };
}

export function isDefaultOffComputerUse(cfg: ComputerUseRouteConfig | null | undefined): boolean {
  if (!cfg) return true;
  return (
    !cfg.enabled &&
    cfg.model === null &&
    cfg.reasoningEffort === null &&
    cfg.includeBuiltinTools &&
    cfg.mcpServers.length === 0 &&
    cfg.extraTools.length === 0 &&
    cfg.exitTools.length === 0 &&
    cfg.activation === 'second_call'
  );
}

function stringListsEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function computerUseRoutesEqual(
  a: ComputerUseRouteConfig | null | undefined,
  b: ComputerUseRouteConfig | null | undefined,
): boolean {
  const left = a ?? DEFAULT_COMPUTER_USE_ROUTE;
  const right = b ?? DEFAULT_COMPUTER_USE_ROUTE;
  const leftOn = Boolean(left.enabled && left.model);
  const rightOn = Boolean(right.enabled && right.model);
  if (!leftOn && !rightOn) return true;
  if (leftOn !== rightOn) return false;
  return (
    sameModel(left.model, right.model) &&
    (left.reasoningEffort ?? null) === (right.reasoningEffort ?? null) &&
    left.includeBuiltinTools === right.includeBuiltinTools &&
    stringListsEqual(left.mcpServers, right.mcpServers) &&
    stringListsEqual(left.extraTools, right.extraTools) &&
    stringListsEqual(left.exitTools, right.exitTools) &&
    left.activation === right.activation
  );
}

/** Sanitize settings read back from persisted configuration; anything malformed is dropped. */
export function parseAgentSettings(raw: unknown): AgentSettings {
  if (!raw || typeof raw !== 'object') {
    return {
      global: { defaultModel: null, fallbackModels: [], subagentModel: null, computerUse: null },
      agents: [],
    };
  }
  const src = raw as Record<string, unknown>;
  const global = (src.global && typeof src.global === 'object' ? src.global : {}) as Record<string, unknown>;
  const agents: AgentOverride[] = [];
  if (Array.isArray(src.agents)) {
    for (const item of src.agents) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      const hostId = typeof entry.hostId === 'string' ? entry.hostId.trim() : '';
      const agentId = typeof entry.agentId === 'string' ? entry.agentId.trim() : '';
      if (!hostId || !agentId) continue;
      const subagentModel = parseSubagentModel(entry.subagentModel);
      const computerUse = parseComputerUseRoute(entry.computerUse);
      const cleaned: AgentOverride = {
        hostId,
        agentId,
        defaultModel: parseModel(entry.defaultModel),
        // Only an array is a chain of its own; anything else inherits.
        fallbackModels: Array.isArray(entry.fallbackModels) ? parseChain(entry.fallbackModels) : null,
        subagentModel,
        computerUse,
      };
      const at = agents.findIndex((a) => a.hostId === hostId && a.agentId === agentId);
      if (at >= 0) agents.splice(at, 1);
      if (
        cleaned.defaultModel ||
        cleaned.fallbackModels ||
        cleaned.subagentModel !== null ||
        cleaned.computerUse !== null
      ) {
        agents.push(cleaned);
      }
    }
  }
  const parsedGlobalSubagent = parseSubagentModel(global.subagentModel);
  const parsedGlobalComputerUse = parseComputerUseRoute(global.computerUse);
  return {
    global: {
      defaultModel: parseModel(global.defaultModel),
      fallbackModels: parseChain(global.fallbackModels),
      subagentModel: isEmptySubagentModel(parsedGlobalSubagent) ? null : parsedGlobalSubagent,
      computerUse: isDefaultOffComputerUse(parsedGlobalComputerUse) ? null : parsedGlobalComputerUse,
    },
    agents,
  };
}

// --- Editing -------------------------------------------------------------------------

export function findAgentOverride(settings: AgentSettings, agent: AgentRef): AgentOverride | null {
  return settings.agents.find((a) => a.hostId === agent.hostId && a.agentId === agent.id) ?? null;
}

function withOverride(
  settings: AgentSettings,
  agent: AgentRef,
  change: (entry: AgentOverride) => AgentOverride,
): AgentSettings {
  const current =
    findAgentOverride(settings, agent) ??
    ({
      hostId: agent.hostId,
      agentId: agent.id,
      defaultModel: null,
      fallbackModels: null,
      subagentModel: null,
      computerUse: null,
    } as AgentOverride);
  const next = change(current);
  const others = settings.agents.filter((a) => !(a.hostId === agent.hostId && a.agentId === agent.id));
  // An entry that overrides nothing is not kept.
  const keep =
    next.defaultModel !== null ||
    next.fallbackModels !== null ||
    (next.subagentModel ?? null) !== null ||
    (next.computerUse ?? null) !== null;
  if (!keep) return { ...settings, agents: others };
  const at = settings.agents.findIndex((a) => a.hostId === agent.hostId && a.agentId === agent.id);
  if (at < 0) return { ...settings, agents: [...settings.agents, next] };
  return { ...settings, agents: settings.agents.map((a, i) => (i === at ? next : a)) };
}

export function setGlobalDefaultModel(settings: AgentSettings, model: FavoriteModel | null): AgentSettings {
  return { ...settings, global: { ...settings.global, defaultModel: model } };
}

export function setGlobalFallbackModels(settings: AgentSettings, chain: FavoriteModel[]): AgentSettings {
  return { ...settings, global: { ...settings.global, fallbackModels: chain } };
}

export function setGlobalSubagentModel(
  settings: AgentSettings,
  subagent: SubagentModelConfig | null,
): AgentSettings {
  const normalized = isEmptySubagentModel(subagent) ? null : subagent;
  return { ...settings, global: { ...settings.global, subagentModel: normalized } };
}

export function setGlobalComputerUse(
  settings: AgentSettings,
  computerUse: ComputerUseRouteConfig | null,
): AgentSettings {
  const parsed = computerUse ? parseComputerUseRoute(computerUse) : null;
  const normalized = isDefaultOffComputerUse(parsed) ? null : parsed;
  return { ...settings, global: { ...settings.global, computerUse: normalized } };
}

/** Set an agent's own default model; `null` goes back to the global default. */
export function setAgentDefaultModel(
  settings: AgentSettings,
  agent: AgentRef,
  model: FavoriteModel | null,
): AgentSettings {
  return withOverride(settings, agent, (entry) => ({ ...entry, defaultModel: model }));
}

/**
 * Set an agent's own fallback chain. `null` goes back to the global chain; an empty list
 * means "no fallback for this agent" and is kept as such.
 */
export function setAgentFallbackModels(
  settings: AgentSettings,
  agent: AgentRef,
  chain: FavoriteModel[] | null,
): AgentSettings {
  return withOverride(settings, agent, (entry) => ({ ...entry, fallbackModels: chain }));
}

/**
 * Set an agent's own sub-agent default model & effort. `null` inherits the global setting;
 * `{ model: null, reasoningEffort: null }` is kept as an explicit "Same as agent" override.
 */
export function setAgentSubagentModel(
  settings: AgentSettings,
  agent: AgentRef,
  subagent: SubagentModelConfig | null,
): AgentSettings {
  return withOverride(settings, agent, (entry) => ({ ...entry, subagentModel: subagent }));
}

/**
 * Set an agent's own computer-use model routing config. `null` inherits the global setting;
 * a disabled object (`{ ...DEFAULT_COMPUTER_USE_ROUTE, enabled: false }`) is kept as an
 * explicit "Off for this agent" override even when a global route is enabled.
 */
export function setAgentComputerUse(
  settings: AgentSettings,
  agent: AgentRef,
  computerUse: ComputerUseRouteConfig | null,
): AgentSettings {
  const normalized = computerUse ? parseComputerUseRoute(computerUse) : null;
  return withOverride(settings, agent, (entry) => ({ ...entry, computerUse: normalized }));
}

export function removeAgentOverride(
  settings: AgentSettings,
  ref: { hostId: string; agentId: string },
): AgentSettings {
  return {
    ...settings,
    agents: settings.agents.filter((a) => !(a.hostId === ref.hostId && a.agentId === ref.agentId)),
  };
}

/** Saved overrides whose agent is no longer configured. They are kept until removed by hand. */
export function orphanedOverrides(settings: AgentSettings, agents: readonly AgentRef[]): AgentOverride[] {
  return settings.agents.filter(
    (entry) => !agents.some((a) => a.hostId === entry.hostId && a.id === entry.agentId),
  );
}

/** Append a model to a chain. A model already in it, or a full chain, returns the same list. */
export function addFallback(chain: FavoriteModel[], model: FavoriteModel): FavoriteModel[] {
  if (chain.length >= MAX_FALLBACK_MODELS || chain.some((m) => sameModel(m, model))) return chain;
  return [...chain, { provider: model.provider, model: model.model }];
}

/** Put another model in place `index`. A model used elsewhere in the chain is refused. */
export function replaceFallbackAt(
  chain: FavoriteModel[],
  index: number,
  model: FavoriteModel,
): FavoriteModel[] {
  if (index < 0 || index >= chain.length) return chain;
  if (chain.some((m, i) => i !== index && sameModel(m, model))) return chain;
  return chain.map((m, i) => (i === index ? { provider: model.provider, model: model.model } : m));
}

export function removeFallbackAt(chain: FavoriteModel[], index: number): FavoriteModel[] {
  if (index < 0 || index >= chain.length) return chain;
  return chain.filter((_, i) => i !== index);
}

/** Move the entry at `from` to position `to`; an out-of-range move returns the same list. */
export function moveFallback(chain: FavoriteModel[], from: number, to: number): FavoriteModel[] {
  if (from === to || from < 0 || to < 0 || from >= chain.length || to >= chain.length) return chain;
  const next = [...chain];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

// --- Resolution ----------------------------------------------------------------------

/** `unknown` while the host's model list could not be read. */
export type ModelAvailability = 'offered' | 'missing' | 'unknown';

export function modelAvailability(
  options: ModelOptionsResponse | null,
  model: FavoriteModel,
): ModelAvailability {
  if (!options) return 'unknown';
  const provider = options.providers.find((p) => p.slug === model.provider);
  return provider && verifiedProviderModels(provider).includes(model.model) ? 'offered' : 'missing';
}

/**
 * Returns the highest-priority saved default candidate (agent override, then global) that is
 * missing from the target profile's verified catalog but present as a same-host peer discovery
 * hint — signalling that the target profile should be refreshed before treating it as verified.
 */
export function peerDiscoveredDefaultCandidate(
  settings: AgentSettings,
  agent: AgentRef,
  rawOptions: ModelOptionsResponse | null,
  displayOptions: ModelOptionsResponse | null,
): FavoriteModel | null {
  if (!rawOptions || !displayOptions) return null;
  const resolved = resolveDefaultModel(settings, agent, rawOptions);
  for (const candidate of resolved.candidates) {
    if (candidate.availability === 'offered') return null;
    if (isPeerDiscoveredModel(displayOptions, candidate.model.provider, candidate.model.model)) {
      return candidate.model;
    }
  }
  return null;
}

/** The model a host reports as its own default, when it names both parts. */
export function hostDefaultModel(options: ModelOptionsResponse | null): FavoriteModel | null {
  return options?.model && options.provider
    ? { provider: options.provider, model: options.model }
    : null;
}

export type ModelSource = 'agent' | 'global' | 'host';

export interface DefaultCandidate {
  model: FavoriteModel;
  source: 'agent' | 'global';
  availability: ModelAvailability;
}

export interface ResolvedDefaultModel {
  /**
   * The model a new session is started on. `null` means no model is sent and the host
   * uses its own default.
   */
  model: FavoriteModel | null;
  source: ModelSource;
  /** The saved choices in the order they are considered: the agent's, then the global one. */
  candidates: DefaultCandidate[];
  /** Saved choices passed over because the host does not offer them. */
  skipped: DefaultCandidate[];
  /** What the host reports as its own default; null while unknown. */
  hostDefault: FavoriteModel | null;
  /** False while the host's model list is unknown, so no saved choice could be checked. */
  verified: boolean;
}

/** Why a chain entry is, or is not, tried. */
export type ChainEntryState =
  | 'ok'
  /** Not offered by this agent's host; skipped. */
  | 'missing'
  /** The same model as the one the session starts on, or as an earlier entry; skipped. */
  | 'duplicate'
  /** The host's model list is unknown, so the entry could not be checked. */
  | 'unknown';

export interface ChainEntry {
  model: FavoriteModel;
  state: ChainEntryState;
}

export interface ResolvedFallbackChain {
  /** Whose list this is. An agent with its own chain never sees the global one. */
  source: 'agent' | 'global';
  /** Every saved entry of that list, in order, with its state. */
  entries: ChainEntry[];
  /** The entries that are actually tried, in order. */
  usable: FavoriteModel[];
  /** The agent chose "no fallback", as opposed to inheriting an empty global chain. */
  explicitlyEmpty: boolean;
}

export interface ResolvedAgentModels {
  default: ResolvedDefaultModel;
  fallback: ResolvedFallbackChain;
}

/**
 * Which default model applies to an agent. Every place where a new session picks its
 * model calls this (through `resolveAgentModels` or `resolveSessionStartModel`).
 */
export function resolveDefaultModel(
  settings: AgentSettings,
  agent: AgentRef,
  options: ModelOptionsResponse | null,
): ResolvedDefaultModel {
  const override = findAgentOverride(settings, agent);
  const candidates: DefaultCandidate[] = [];
  if (override?.defaultModel) {
    candidates.push({
      model: override.defaultModel,
      source: 'agent',
      availability: modelAvailability(options, override.defaultModel),
    });
  }
  if (settings.global.defaultModel) {
    candidates.push({
      model: settings.global.defaultModel,
      source: 'global',
      availability: modelAvailability(options, settings.global.defaultModel),
    });
  }
  const chosen = candidates.find((c) => c.availability === 'offered') ?? null;
  const skipped = chosen
    ? candidates.slice(0, candidates.indexOf(chosen)).filter((c) => c.availability === 'missing')
    : candidates.filter((c) => c.availability === 'missing');
  return {
    model: chosen?.model ?? null,
    source: chosen?.source ?? 'host',
    candidates,
    skipped,
    hostDefault: hostDefaultModel(options),
    verified: options !== null,
  };
}

/**
 * Mark each entry of a chain: tried, or skipped and why. `startModel` is the model the
 * chain stands in for; an entry equal to it, or to an earlier entry, is a duplicate.
 */
export function describeChain(
  chain: readonly FavoriteModel[],
  startModel: FavoriteModel | null,
  options: ModelOptionsResponse | null,
): ChainEntry[] {
  const seen: FavoriteModel[] = startModel ? [startModel] : [];
  return chain.map((model) => {
    if (seen.some((m) => sameModel(m, model))) return { model, state: 'duplicate' as const };
    seen.push(model);
    const availability = modelAvailability(options, model);
    return {
      model,
      state: availability === 'offered' ? 'ok' : availability === 'missing' ? 'missing' : 'unknown',
    };
  });
}

/** Which fallback chain applies to an agent, standing in for `startModel`. */
export function resolveFallbackChain(
  settings: AgentSettings,
  agent: AgentRef,
  options: ModelOptionsResponse | null,
  startModel: FavoriteModel | null,
): ResolvedFallbackChain {
  const own = findAgentOverride(settings, agent)?.fallbackModels ?? null;
  const chain = own ?? settings.global.fallbackModels;
  const entries = describeChain(chain, startModel, options);
  return {
    source: own ? 'agent' : 'global',
    entries,
    usable: entries.filter((e) => e.state === 'ok').map((e) => e.model),
    explicitlyEmpty: own !== null && own.length === 0,
  };
}

/**
 * Everything Iris decides about an agent's models: the model a new session starts on and
 * the chain that stands in for it. `options` is that agent's `GET /api/model/options`
 * answer, or null while it is unknown.
 */
export function resolveAgentModels(
  settings: AgentSettings,
  agent: AgentRef,
  options: ModelOptionsResponse | null,
): ResolvedAgentModels {
  const resolved = resolveDefaultModel(settings, agent, options);
  // The chain stands in for the model the session really starts on, which is the host's
  // own default when no saved choice applies.
  const startModel = resolved.model ?? resolved.hostDefault;
  return {
    default: resolved,
    fallback: resolveFallbackChain(settings, agent, options, startModel),
  };
}

/**
 * The model to send when a new session is created without a model chosen by hand, or
 * null to let the host use its own default.
 */
export function resolveSessionStartModel(
  settings: AgentSettings,
  agent: AgentRef,
  options: ModelOptionsResponse | null,
): FavoriteModel | null {
  return resolveDefaultModel(settings, agent, options).model;
}

// --- Walking the chain ---------------------------------------------------------------

export interface FallbackStep {
  /** The model to move to, or null when nothing is left to try. */
  next: FavoriteModel | null;
  /** Entries passed over on the way, with the reason. */
  skipped: ChainEntry[];
}

/**
 * The next model to try after `tried` have failed, or null when the chain is exhausted.
 * An entry is passed over when the host does not offer it or when it was already tried,
 * so the walk only ever moves forward and cannot loop.
 */
export function nextFallbackModel(
  chain: readonly FavoriteModel[],
  tried: readonly FavoriteModel[],
  options: ModelOptionsResponse | null,
): FallbackStep {
  const skipped: ChainEntry[] = [];
  const seen = [...tried];
  for (const model of chain) {
    if (seen.some((m) => sameModel(m, model))) {
      skipped.push({ model, state: 'duplicate' });
      continue;
    }
    seen.push(model);
    // With an unknown model list nothing can be ruled out, so the entry is tried.
    if (modelAvailability(options, model) === 'missing') {
      skipped.push({ model, state: 'missing' });
      continue;
    }
    return { next: model, skipped };
  }
  return { next: null, skipped };
}

export interface FallbackWalk {
  /** The model that answered, or null when every model failed. */
  used: FavoriteModel | null;
  /** Every model that was tried, in order, the one that answered included. */
  tried: FavoriteModel[];
  exhausted: boolean;
}

/**
 * Walk a chain to its end: start on `startModel`, and each time `fails` says the current
 * model cannot answer, move to the next usable entry. Used to preview what a chain does,
 * and as the reference for the order every walk follows.
 */
export function walkFallbackChain(
  startModel: FavoriteModel,
  chain: readonly FavoriteModel[],
  options: ModelOptionsResponse | null,
  fails: (model: FavoriteModel) => boolean,
): FallbackWalk {
  const tried: FavoriteModel[] = [startModel];
  let current: FavoriteModel | null = startModel;
  while (current && fails(current)) {
    current = nextFallbackModel(chain, tried, options).next;
    if (current) tried.push(current);
  }
  return { used: current, tried, exhausted: current === null };
}

// --- Model lists across hosts --------------------------------------------------------

/**
 * One model list holding everything any of the given hosts offers, for the pickers of
 * the settings that apply to all agents. Providers are merged by slug; a provider counts
 * as connected when it is on any host. The result names no default model.
 */
export function mergeModelOptions(
  list: ReadonlyArray<ModelOptionsResponse | null | undefined>,
): ModelOptionsResponse | null {
  type Provider = ModelOptionsResponse['providers'][number];
  interface Accum {
    base: Provider;
    merged: boolean;
    models: Set<string>;
    featured: Set<string> | null;
    endpointAgentIds: Set<string> | null;
    authenticated: Provider['authenticated'];
    isUserDefined: boolean;
  }
  let hasAny = false;
  const seenOptions = new Set<ModelOptionsResponse>();
  const bySlug = new Map<string, Accum>();
  for (const options of list) {
    if (!options) continue;
    hasAny = true;
    if (seenOptions.has(options)) continue;
    seenOptions.add(options);
    for (const provider of options.providers) {
      const pool = provider.models.length > 0 ? provider.models : provider.featuredModels;
      const existing = bySlug.get(provider.slug);
      if (!existing) {
        bySlug.set(provider.slug, {
          base: provider,
          merged: false,
          models: new Set(pool),
          featured: null,
          endpointAgentIds: provider.endpointAgentIds ? new Set(provider.endpointAgentIds) : null,
          authenticated: provider.authenticated,
          isUserDefined: provider.isUserDefined,
        });
        continue;
      }
      if (!existing.merged) {
        existing.merged = true;
        existing.featured = new Set(existing.base.featuredModels);
      }
      for (const m of pool) existing.models.add(m);
      for (const m of provider.featuredModels) existing.featured!.add(m);
      if (provider.endpointAgentIds) {
        if (!existing.endpointAgentIds) existing.endpointAgentIds = new Set();
        for (const id of provider.endpointAgentIds) existing.endpointAgentIds.add(id);
      }
      existing.authenticated =
        existing.authenticated === true || provider.authenticated === true
          ? true
          : (existing.authenticated ?? provider.authenticated);
      existing.isUserDefined = existing.isUserDefined || provider.isUserDefined;
    }
  }
  if (!hasAny) return null;
  const providers: Provider[] = [];
  for (const acc of bySlug.values()) {
    const models = [...acc.models];
    if (!acc.merged) {
      providers.push({
        ...acc.base,
        isCurrent: false,
        models,
        featuredModels: [...acc.base.featuredModels],
      });
    } else {
      providers.push({
        ...acc.base,
        ...(acc.endpointAgentIds ? { endpointAgentIds: [...acc.endpointAgentIds] } : {}),
        isCurrent: false,
        authenticated: acc.authenticated,
        isUserDefined: acc.isUserDefined,
        models,
        featuredModels: [...acc.featured!],
        totalModels: models.length,
      });
    }
  }
  return { model: null, provider: null, providers };
}

/**
 * Availability of a model for the settings that apply to all agents: offered when any
 * host lists it, missing only when every host answered and none does.
 */
export function globalModelAvailability(
  merged: ModelOptionsResponse | null,
  everyHostAnswered: boolean,
  model: FavoriteModel,
): ModelAvailability {
  const availability = modelAvailability(merged, model);
  if (availability === 'offered') return 'offered';
  return everyHostAnswered && merged ? 'missing' : 'unknown';
}

/** `describeChain` for the global list, where an entry is missing only if no host offers it. */
export function describeGlobalChain(
  chain: readonly FavoriteModel[],
  startModel: FavoriteModel | null,
  merged: ModelOptionsResponse | null,
  everyHostAnswered: boolean,
): ChainEntry[] {
  return describeChain(chain, startModel, merged).map((entry) =>
    entry.state === 'missing' && !everyHostAnswered ? { ...entry, state: 'unknown' as const } : entry,
  );
}

// --- The chain on the gateway --------------------------------------------------------

/**
 * Hermes walks the fallback chain itself, from the chain stored in the agent's profile.
 * Iris therefore writes an agent's chain to its gateway (through the optional bridge
 * plugin) instead of retrying a failed turn on another model, which could run tools twice.
 */

/** The saved chain that applies to an agent: its own when it has one, else the global one. */
export function applicableChain(settings: AgentSettings, agent: AgentRef): FavoriteModel[] {
  return findAgentOverride(settings, agent)?.fallbackModels ?? settings.global.fallbackModels;
}

export function chainsEqual(a: readonly FavoriteModel[], b: readonly FavoriteModel[]): boolean {
  return a.length === b.length && a.every((model, i) => sameModel(model, b[i]));
}

/**
 * The chain to store on an agent's gateway: the applicable chain without the entries its
 * host does not offer. Preserve entries already on the host when editing in place, even
 * custom routes absent from the picker. Null while the model list is unknown, because nothing can
 * be checked then and a partial list must not be written.
 */
export function gatewayChainFor(
  settings: AgentSettings,
  agent: AgentRef,
  options: ModelOptionsResponse | null,
  existing: readonly FavoriteModel[] = [],
): FavoriteModel[] | null {
  if (!options) return null;
  return applicableChain(settings, agent).filter(
    (model) => modelAvailability(options, model) === 'offered' || existing.some((m) => sameModel(model, m)),
  );
}

/**
 * Candidates for a global edit. Callers must also verify the current host list before writing.
 */
export function agentsWithChangedChain<T extends AgentRef>(
  before: AgentSettings,
  after: AgentSettings,
  agents: readonly T[],
): T[] {
  return agents.filter(
    (agent) => !chainsEqual(applicableChain(before, agent), applicableChain(after, agent)),
  );
}

// --- Sub-agent default model & effort on the gateway ---------------------------------

/** The saved sub-agent default that applies to an agent: its own override, else global. */
export function applicableSubagentModel(
  settings: AgentSettings,
  agent: AgentRef,
): SubagentModelConfig {
  const own = findAgentOverride(settings, agent)?.subagentModel;
  if (own !== undefined && own !== null) return own;
  return settings.global.subagentModel ?? EMPTY_SUBAGENT_MODEL;
}

/**
 * The sub-agent defaults to store on an agent's gateway. If the applicable model is not
 * offered by that host (and is not already set on the host), fall back to inheriting the
 * parent agent's model (`model: null`) while still applying `reasoningEffort`. Returns
 * `null` while the host's model list is unknown and a specific model needs verification.
 */
export function gatewaySubagentModelFor(
  settings: AgentSettings,
  agent: AgentRef,
  options: ModelOptionsResponse | null,
  existing: SubagentModelConfig | null = null,
): SubagentModelConfig | null {
  const wanted = applicableSubagentModel(settings, agent);
  if (!wanted.model) {
    return { model: null, reasoningEffort: wanted.reasoningEffort };
  }
  if (!options) return null;
  const offered =
    modelAvailability(options, wanted.model) === 'offered' ||
    sameModel(wanted.model, existing?.model ?? null);
  return {
    model: offered ? wanted.model : null,
    reasoningEffort: wanted.reasoningEffort,
  };
}

/** Candidates for a global sub-agent model/effort edit. */
export function agentsWithChangedSubagentModel<T extends AgentRef>(
  before: AgentSettings,
  after: AgentSettings,
  agents: readonly T[],
): T[] {
  return agents.filter(
    (agent) =>
      !subagentModelsEqual(
        applicableSubagentModel(before, agent),
        applicableSubagentModel(after, agent),
      ),
  );
}

// --- Computer use model routing on the gateway ---------------------------------------

/** The saved computer-use route that applies to an agent: its own override, else global. */
export function applicableComputerUse(
  settings: AgentSettings,
  agent: AgentRef,
): ComputerUseRouteConfig {
  const own = findAgentOverride(settings, agent)?.computerUse;
  if (own !== undefined && own !== null) return own;
  return settings.global.computerUse ?? DEFAULT_COMPUTER_USE_ROUTE;
}

/**
 * The computer-use route to store on an agent's gateway.
 * - Returns `null` when computer-use routing is off for this agent (or its target model is
 *   not offered by this host and not already configured on the host).
 * - Returns `undefined` while the host's model list is unknown and an enabled model needs
 *   verification before writing.
 */
export function gatewayComputerUseFor(
  settings: AgentSettings,
  agent: AgentRef,
  options: ModelOptionsResponse | null,
  existing: ComputerUseRouteConfig | null = null,
): ComputerUseRouteConfig | null | undefined {
  const wanted = applicableComputerUse(settings, agent);
  if (!wanted.enabled || !wanted.model) {
    return null;
  }
  if (!options) return undefined;
  const offered =
    modelAvailability(options, wanted.model) === 'offered' ||
    sameModel(wanted.model, existing?.model ?? null);
  return offered ? wanted : null;
}

/** Candidates for a global computer-use model/scope edit. */
export function agentsWithChangedComputerUse<T extends AgentRef>(
  before: AgentSettings,
  after: AgentSettings,
  agents: readonly T[],
): T[] {
  return agents.filter(
    (agent) =>
      !computerUseRoutesEqual(
        applicableComputerUse(before, agent),
        applicableComputerUse(after, agent),
      ),
  );
}
