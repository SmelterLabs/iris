/**
 * Agent settings: the default and the fallback model for all agents, and per agent.
 *
 * Plain TypeScript with no Svelte or DOM dependency. `resolveAgentModel` is the one place
 * that decides which model an agent uses; every surface that starts a session or shows
 * what a session would start on calls it, so they cannot disagree.
 */
import { describeModel } from './modelDisplay';
import { isProviderConnected, providerModels } from './modelPicker';
import type {
  AgentConfig,
  AgentFallbackState,
  AgentModelSettings,
  AgentSettings,
  AgentSettingsOverride,
  FavoriteModel,
  HostConfig,
  ModelChoice,
  ModelOptionsResponse,
  ModelProviderOption,
} from './types';

export type ModelSettingKind = 'default' | 'fallback';

const FIELD: Record<ModelSettingKind, keyof AgentModelSettings> = {
  default: 'defaultModel',
  fallback: 'fallbackModel',
};

export const NONE_CHOICE: ModelChoice = { none: true };

export const EMPTY_AGENT_SETTINGS: AgentSettings = {
  global: { defaultModel: null, fallbackModel: null },
  agents: [],
};

export function isNoneChoice(choice: ModelChoice | null | undefined): choice is { none: true } {
  return Boolean(choice && 'none' in choice && choice.none === true);
}

/** The model a choice names, or null for "none" and for no choice. */
export function choiceModel(choice: ModelChoice | null | undefined): FavoriteModel | null {
  if (!choice || isNoneChoice(choice)) return null;
  return { provider: choice.provider, model: choice.model };
}

function cleanText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function parseChoice(raw: unknown): ModelChoice | null {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw as Record<string, unknown>;
  const provider = cleanText(src.provider);
  const model = cleanText(src.model);
  if (provider && model) return { provider, model };
  return src.none === true ? { none: true } : null;
}

function parseModels(raw: unknown): AgentModelSettings {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    defaultModel: parseChoice(src.defaultModel),
    fallbackModel: parseChoice(src.fallbackModel),
  };
}

function overridesNothing(models: AgentModelSettings): boolean {
  return !models.defaultModel && !models.fallbackModel;
}

/** Sanitize agent settings read back from persisted configuration. */
export function parseAgentSettings(raw: unknown): AgentSettings {
  if (!raw || typeof raw !== 'object') return { global: { ...EMPTY_AGENT_SETTINGS.global }, agents: [] };
  const src = raw as Record<string, unknown>;
  const agents: AgentSettingsOverride[] = [];
  for (const item of Array.isArray(src.agents) ? src.agents : []) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const hostId = cleanText(entry.hostId);
    const agentId = cleanText(entry.agentId);
    const models = parseModels(entry);
    if (!hostId || !agentId || overridesNothing(models)) continue;
    if (agents.some((a) => a.hostId === hostId && a.agentId === agentId)) continue;
    agents.push({ hostId, agentId, name: cleanText(entry.name), ...models });
  }
  return { global: parseModels(src.global), agents };
}

type AgentRef = Pick<AgentConfig, 'id' | 'hostId'>;

/** The saved overrides of one agent, matched by host id and agent id together. */
export function findAgentOverride(
  settings: AgentSettings,
  agent: AgentRef,
): AgentSettingsOverride | null {
  return settings.agents.find((a) => a.hostId === agent.hostId && a.agentId === agent.id) ?? null;
}

/** Set or clear (`null`) one of the global model settings. Returns new settings. */
export function withGlobalChoice(
  settings: AgentSettings,
  kind: ModelSettingKind,
  choice: ModelChoice | null,
): AgentSettings {
  return { ...settings, global: { ...settings.global, [FIELD[kind]]: choice } };
}

/**
 * Set or clear (`null`) one override of one agent. The other override of that agent is
 * left alone, and an entry that no longer overrides anything is dropped.
 */
export function withAgentChoice(
  settings: AgentSettings,
  agent: AgentRef & { name?: string | null },
  kind: ModelSettingKind,
  choice: ModelChoice | null,
): AgentSettings {
  const existing = findAgentOverride(settings, agent);
  const next: AgentSettingsOverride = {
    hostId: agent.hostId,
    agentId: agent.id,
    name: agent.name?.trim() || existing?.name || null,
    defaultModel: existing?.defaultModel ?? null,
    fallbackModel: existing?.fallbackModel ?? null,
    [FIELD[kind]]: choice,
  };
  const others = settings.agents.filter((a) => a !== existing);
  if (overridesNothing(next)) return { ...settings, agents: others };
  if (!existing) return { ...settings, agents: [...others, next] };
  return { ...settings, agents: settings.agents.map((a) => (a === existing ? next : a)) };
}

/** Drop every override saved for one host id and agent id. */
export function withoutAgentOverride(
  settings: AgentSettings,
  hostId: string,
  agentId: string,
): AgentSettings {
  return {
    ...settings,
    agents: settings.agents.filter((a) => !(a.hostId === hostId && a.agentId === agentId)),
  };
}

/** Saved overrides whose agent is no longer configured on that host. */
export function orphanedOverrides(
  settings: AgentSettings,
  agents: AgentRef[],
): AgentSettingsOverride[] {
  return settings.agents.filter(
    (entry) => !agents.some((a) => a.id === entry.agentId && a.hostId === entry.hostId),
  );
}

/**
 * True when the gateway's answer lists this provider and model and the provider is
 * connected. A model of a provider that is not signed in cannot serve a turn, so it does
 * not count as offered.
 */
export function isModelAvailable(options: ModelOptionsResponse, model: FavoriteModel): boolean {
  const provider = options.providers.find((p) => p.slug === model.provider);
  return Boolean(
    provider && isProviderConnected(provider) && providerModels(provider).includes(model.model),
  );
}

/** Where a resolved model comes from. `none` means nothing applies at any step. */
export type ModelSource = 'agent' | 'global' | 'host' | 'none';

export interface SkippedChoice {
  source: 'agent' | 'global';
  model: FavoriteModel;
}

export interface ResolvedAgentModel {
  /** The model to use; null when the step that applies names none. */
  model: FavoriteModel | null;
  source: ModelSource;
  /** "None" was chosen explicitly at `source` (no fallback, or the agent's own default). */
  explicitNone: boolean;
  /** Saved choices passed over because the agent's host does not offer them, in order. */
  skipped: SkippedChoice[];
  /**
   * The host's models are not known, so a saved choice could not be checked and is
   * returned as it is. Callers that must be sure load the models first.
   */
  unverified: boolean;
}

export interface ResolveAgentModelInput {
  kind: ModelSettingKind;
  settings: AgentSettings;
  agent: AgentRef;
  /** `GET /api/model/options` of the agent, or null while it is not known. */
  options: ModelOptionsResponse | null;
  /**
   * What the host or agent itself reports for this setting. For the default model it is
   * taken from `options` when left out; for the fallback model it is the gateway's own
   * fallback setting, when that can be read.
   */
  hostOwn?: FavoriteModel | null;
}

/**
 * The model an agent uses for `kind`. The order is: the agent's own override, then the
 * setting for all agents, then whatever the host or agent itself reports. A saved model
 * the host does not offer (a stale choice, or a global choice another host offers) is
 * skipped and recorded in `skipped`; it never makes the resolution fail.
 *
 * An explicit "none" stops the search: for a fallback it means no fallback, for a
 * default model it means the agent's own default.
 */
export function resolveAgentModel(input: ResolveAgentModelInput): ResolvedAgentModel {
  const { kind, settings, agent, options } = input;
  const hostOwn =
    input.hostOwn !== undefined
      ? input.hostOwn
      : kind === 'default' && options?.model && options.provider
        ? { provider: options.provider, model: options.model }
        : null;
  const host = (skipped: SkippedChoice[]): ResolvedAgentModel => ({
    model: hostOwn,
    source: hostOwn ? 'host' : 'none',
    explicitNone: false,
    skipped,
    unverified: false,
  });

  const steps: Array<{ source: 'agent' | 'global'; choice: ModelChoice | null }> = [
    { source: 'agent', choice: findAgentOverride(settings, agent)?.[FIELD[kind]] ?? null },
    { source: 'global', choice: settings.global[FIELD[kind]] },
  ];
  const skipped: SkippedChoice[] = [];
  for (const { source, choice } of steps) {
    if (!choice) continue;
    if (isNoneChoice(choice)) {
      if (kind === 'default') return { ...host(skipped), explicitNone: true };
      return { model: null, source, explicitNone: true, skipped, unverified: false };
    }
    const model = choiceModel(choice)!;
    if (!options) return { model, source, explicitNone: false, skipped, unverified: true };
    if (isModelAvailable(options, model)) {
      return { model, source, explicitNone: false, skipped, unverified: false };
    }
    skipped.push({ source, model });
  }
  return host(skipped);
}

/** How one saved choice stands against the models its host offers. */
export type ChoiceState = 'unset' | 'none' | 'ok' | 'missing' | 'unknown';

export function describeChoice(
  choice: ModelChoice | null | undefined,
  options: ModelOptionsResponse | null,
): ChoiceState {
  if (!choice) return 'unset';
  if (isNoneChoice(choice)) return 'none';
  if (!options) return 'unknown';
  return isModelAvailable(options, choiceModel(choice)!) ? 'ok' : 'missing';
}

/** What one model setting of one agent looks like in the Agent settings section. */
export interface AgentModelRowView {
  /** The agent has its own choice for this setting. */
  overridden: boolean;
  /** The model the row shows: the agent's own choice, else the one it inherits. */
  shown: FavoriteModel | null;
  /** The shown value applies but was not chosen for this agent. */
  inherited: boolean;
  /** Where an inherited value comes from, in the words the row prints after it. */
  note: string | null;
  /** The agent's own saved model, when its host no longer offers it. */
  stale: FavoriteModel | null;
  /** The model set for all agents, when this agent's host does not offer it. */
  globalMissing: FavoriteModel | null;
  /** What actually applies to the agent after everything unavailable is passed over. */
  resolved: ResolvedAgentModel;
}

/**
 * Describe one model setting of one agent for display. The saved value is always what is
 * shown, also when the host no longer offers it; `resolved` says what is used meanwhile.
 */
export function describeAgentModelRow(input: ResolveAgentModelInput): AgentModelRowView {
  const { kind, settings, agent } = input;
  const own = findAgentOverride(settings, agent)?.[FIELD[kind]] ?? null;
  const resolved = resolveAgentModel(input);
  const skippedAt = (source: 'agent' | 'global') =>
    resolved.skipped.find((s) => s.source === source)?.model ?? null;
  const base = { resolved, stale: skippedAt('agent'), globalMissing: skippedAt('global') };

  if (own && !isNoneChoice(own)) {
    return { ...base, overridden: true, shown: choiceModel(own), inherited: false, note: null };
  }
  if (own) return { ...base, overridden: true, shown: null, inherited: false, note: null };

  const note =
    resolved.source === 'global'
      ? 'inherited'
      : resolved.source === 'host'
        ? kind === 'default'
          ? "agent's own default"
          : 'set on the gateway'
        : null;
  return { ...base, overridden: false, shown: resolved.model, inherited: true, note };
}

/**
 * The model lists of several agents as one, for the pickers of the settings that apply to
 * all agents. A provider offered by more than one host appears once with every model any
 * of them offers, and counts as connected when it is connected anywhere.
 */
export function unionModelOptions(
  list: Array<ModelOptionsResponse | null | undefined>,
): ModelOptionsResponse | null {
  const known = list.filter((o): o is ModelOptionsResponse => Boolean(o));
  if (known.length === 0) return null;
  const bySlug = new Map<string, ModelProviderOption>();
  for (const options of known) {
    for (const provider of options.providers) {
      const seen = bySlug.get(provider.slug);
      if (!seen) {
        bySlug.set(provider.slug, {
          ...provider,
          isCurrent: false,
          models: [...providerModels(provider)],
          featuredModels: [...provider.featuredModels],
        });
        continue;
      }
      seen.models = [...new Set([...seen.models, ...providerModels(provider)])];
      seen.featuredModels = [...new Set([...seen.featuredModels, ...provider.featuredModels])];
      seen.isUserDefined = seen.isUserDefined || provider.isUserDefined;
      if (provider.authenticated === true) seen.authenticated = true;
      else if (seen.authenticated === null) seen.authenticated = provider.authenticated;
      seen.totalModels = null;
    }
  }
  return { model: null, provider: null, providers: [...bySlug.values()] };
}

export interface HostAgentGroup {
  host: HostConfig;
  agents: AgentConfig[];
}

/** Agents grouped by their host, in roster order; hosts without agents are left out. */
export function groupAgentsByHost(hosts: HostConfig[], agents: AgentConfig[]): HostAgentGroup[] {
  return hosts
    .map((host) => ({ host, agents: agents.filter((a) => a.hostId === host.id) }))
    .filter((group) => group.agents.length > 0);
}

/**
 * The request a new session is created with. A request that already names a model (one
 * picked by hand) is returned unchanged; otherwise the resolved default model is added,
 * unless the resolution ends at the host's own default, which needs no model at all.
 */
export function withResolvedDefaultModel<T extends { model?: string; provider?: string }>(
  request: T,
  resolved: ResolvedAgentModel,
): T {
  if (request.model && request.provider) return request;
  if (!resolved.model || resolved.source === 'host' || resolved.source === 'none') return request;
  return { ...request, provider: resolved.model.provider, model: resolved.model.model };
}

/**
 * True when two model ids name the same model. A gateway can report the model that
 * answered with a routing prefix or a date stamp the session's own id does not have, so
 * ids that read as the same lab and name count as the same model.
 */
export function sameModelId(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`)) return true;
  const left = describeModel(a);
  const right = describeModel(b);
  return left.lab === right.lab && left.name === right.name;
}

/**
 * True when two choices are the same model through the same provider. The same model id
 * through another provider is a different choice: it has its own account and limits. A
 * provider that is not known on either side is not held against the match.
 */
export function sameModelRoute(
  a: { model: string; provider?: string | null } | null | undefined,
  b: { model: string; provider?: string | null } | null | undefined,
): boolean {
  if (!a || !b || !sameModelId(a.model, b.model)) return false;
  const left = a.provider?.trim().toLowerCase();
  const right = b.provider?.trim().toLowerCase();
  return !left || !right || left === right;
}

function sameChoiceModel(a: FavoriteModel, b: { provider: string; model: string }): boolean {
  return a.provider.toLowerCase() === b.provider.toLowerCase() && a.model === b.model;
}

/**
 * The fallback model of an agent: its override, then the setting for all agents, then the
 * first entry of the fallback chain its gateway is configured with (when that is known).
 */
export function resolveAgentFallback(
  settings: AgentSettings,
  agent: AgentRef,
  options: ModelOptionsResponse | null,
  gateway: AgentFallbackState | null,
): ResolvedAgentModel {
  const own = gateway?.chain[0];
  return resolveAgentModel({
    kind: 'fallback',
    settings,
    agent,
    options,
    hostOwn: own ? { provider: own.provider, model: own.model } : null,
  });
}

/**
 * Why a gateway's fallback setting is left as it is:
 * - `unmanaged`: no fallback is set in Iris for this agent, so the gateway keeps its own
 * - `in-sync`: the gateway already has what Iris resolved
 * - `unverified`: the host's models are not known, so the choice cannot be checked yet
 * - `no-bridge`: the gateway has no route for it (the bridge plugin is absent)
 * - `read-only`: the gateway cannot store it (older Hermes, or a managed configuration)
 */
export type FallbackLeaveReason = 'unmanaged' | 'in-sync' | 'unverified' | 'no-bridge' | 'read-only';

export type FallbackSyncPlan =
  | { action: 'leave'; reason: FallbackLeaveReason }
  | { action: 'set'; choice: ModelChoice };

/**
 * What has to be written to a gateway so that its own fallback setting matches what Iris
 * resolved for the agent. Hermes switches to its fallback inside a turn, so the setting
 * has to live on the gateway to take effect; Iris only ever sets the first entry, or
 * clears the chain for an explicit "none".
 */
export function planFallbackSync(
  resolved: ResolvedAgentModel,
  gateway: AgentFallbackState,
): FallbackSyncPlan {
  const managedByIris = resolved.source === 'agent' || resolved.source === 'global';
  if (!managedByIris) return { action: 'leave', reason: 'unmanaged' };
  if (resolved.unverified) return { action: 'leave', reason: 'unverified' };
  if (!gateway.bridgeAvailable) return { action: 'leave', reason: 'no-bridge' };
  if (resolved.explicitNone) {
    if (gateway.chain.length === 0) return { action: 'leave', reason: 'in-sync' };
    if (!gateway.canWrite || gateway.managed) return { action: 'leave', reason: 'read-only' };
    return { action: 'set', choice: { none: true } };
  }
  const model = resolved.model!;
  const first = gateway.chain[0];
  if (first && sameChoiceModel(model, first)) return { action: 'leave', reason: 'in-sync' };
  if (!gateway.canWrite || gateway.managed) return { action: 'leave', reason: 'read-only' };
  return { action: 'set', choice: { provider: model.provider, model: model.model } };
}

/** A model as a notice names it; the provider may be unknown. */
export interface NoticeModel {
  model: string;
  provider: string | null;
}

/**
 * A quiet line in the chat that says a session is not on the model the user set up, so a
 * model never changes without being mentioned.
 * - `default-skipped`: a saved default model is not offered by the host; `used` is what
 *   the session starts on instead (null for the host's own default when it is not known)
 * - `fallback-answered`: the turn was answered by another model than the session's
 * - `turn-failed`: the turn failed because of its model and the gateway had no fallback
 *   from Iris to switch to; `fallback` is offered as a switch the user makes
 */
export type ModelNotice =
  | { kind: 'default-skipped'; skipped: NoticeModel; used: NoticeModel | null }
  | { kind: 'fallback-answered'; requested: NoticeModel; served: NoticeModel; isFallback: boolean }
  | { kind: 'turn-failed'; requested: NoticeModel | null; fallback: FavoriteModel };

/** The notice for a new session whose saved default model was passed over, if one was. */
export function describeSkippedDefault(resolved: ResolvedAgentModel): ModelNotice | null {
  const skipped = resolved.skipped[0];
  if (!skipped) return null;
  return { kind: 'default-skipped', skipped: skipped.model, used: resolved.model };
}

/**
 * The notice for a finished turn that another model answered than the one it was sent
 * to, or null when the same model answered or either side is unknown.
 */
export function describeServedSwitch(
  requested: NoticeModel | null,
  served: NoticeModel | null,
  fallback: FavoriteModel | null,
): ModelNotice | null {
  if (!requested?.model || !served?.model) return null;
  const isFallback = sameModelRoute(fallback, served);
  if (sameModelId(requested.model, served.model)) {
    // The same model id: only a notice when it demonstrably came through the fallback's
    // provider. Gateways name providers in more than one way, so a bare difference in the
    // provider's name is not taken as a switch.
    const throughFallback =
      Boolean(served.provider && fallback) && isFallback && !sameModelRoute(requested, served);
    if (!throughFallback) return null;
  }
  return { kind: 'fallback-answered', requested, served, isFallback };
}

/**
 * The notice for a turn that failed because its model could not serve it, while the
 * gateway had not been given the fallback Iris resolved (`gatewayHasFallback` false). It
 * offers the fallback; nothing is switched or sent again without the user.
 */
export function describeFailedTurn(input: {
  error: string | null | undefined;
  requested: NoticeModel | null;
  fallback: ResolvedAgentModel;
  gatewayHasFallback: boolean;
}): ModelNotice | null {
  const { error, requested, fallback, gatewayHasFallback } = input;
  if (gatewayHasFallback || !isModelAvailabilityError(error)) return null;
  if (!fallback.model || fallback.source === 'host' || fallback.source === 'none') return null;
  if (requested && sameModelRoute(requested, fallback.model)) return null;
  return { kind: 'turn-failed', requested, fallback: fallback.model };
}

/**
 * True when a failed turn's error text says the model could not serve it: the host does
 * not offer the model, the provider failed, or a rate or quota limit was hit. Anything
 * else (a tool error, a cancelled run, a lost connection to the gateway) is not a reason
 * to change models.
 */
export function isModelAvailabilityError(message: string | null | undefined): boolean {
  if (!message) return false;
  const text = message.toLowerCase();
  if (/\b(401|402|403|404|408|409|429|500|502|503|504|529)\b/.test(text)) return true;
  return [
    'rate limit',
    'rate-limit',
    'ratelimit',
    'too many requests',
    'quota',
    'overloaded',
    'capacity',
    'insufficient',
    'billing',
    'credit',
    'usage limit',
    'model not found',
    'model_not_found',
    'unknown model',
    'no such model',
    'does not exist',
    'not available',
    'unavailable',
    'not supported',
    'provider error',
    'provider returned',
    'upstream',
    'authentication',
    'unauthorized',
    'api key',
    'api_key',
    'credential',
    'sign in',
    'signed in',
    'timed out',
    'timeout',
  ].some((needle) => text.includes(needle));
}
