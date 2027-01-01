import { describe, expect, it } from 'vitest';
import {
  EMPTY_AGENT_SETTINGS,
  EMPTY_SUBAGENT_MODEL,
  MAX_FALLBACK_MODELS,
  addFallback,
  agentsWithChangedChain,
  agentsWithChangedSubagentModel,
  applicableChain,
  applicableSubagentModel,
  chainsEqual,
  describeChain,
  describeGlobalChain,
  gatewayChainFor,
  gatewaySubagentModelFor,
  globalModelAvailability,
  mergeModelOptions,
  modelAvailability,
  moveFallback,
  nextFallbackModel,
  orphanedOverrides,
  parseAgentSettings,
  parseSubagentModel,
  peerDiscoveredDefaultCandidate,
  removeAgentOverride,
  removeFallbackAt,
  replaceFallbackAt,
  resolveAgentModels,
  resolveDefaultModel,
  resolveSessionStartModel,
  setAgentDefaultModel,
  setAgentFallbackModels,
  setAgentSubagentModel,
  setGlobalDefaultModel,
  setGlobalFallbackModels,
  setGlobalSubagentModel,
  subagentModelsEqual,
  walkFallbackChain,
} from './agentModels';
import type { AgentSettings, FavoriteModel, ModelOptionsResponse, ModelProviderOption } from './types';

function provider(slug: string, models: string[], extra: Partial<ModelProviderOption> = {}): ModelProviderOption {
  return { slug, name: slug, isCurrent: false, isUserDefined: false, authenticated: true, models, featuredModels: [], ...extra };
}

const m = (provider: string, model: string): FavoriteModel => ({ provider, model });
const LARGE = m('provider-alpha', 'alpha-large');
const SMALL = m('provider-alpha', 'alpha-small');
const BETA = m('provider-beta', 'beta-one');
const BETA2 = m('provider-beta', 'beta-two');
const GAMMA = m('provider-gamma', 'gamma-one');
const RETIRED = m('provider-alpha', 'alpha-retired');

/** The local host offers alpha and beta models and runs on alpha-small by default. */
const LOCAL: ModelOptionsResponse = {
  model: 'alpha-small',
  provider: 'provider-alpha',
  providers: [
    provider('provider-alpha', ['alpha-large', 'alpha-small'], { isCurrent: true }),
    provider('provider-beta', ['beta-one', 'beta-two']),
  ],
};
/** The remote host offers only beta and gamma models. */
const REMOTE: ModelOptionsResponse = {
  model: 'beta-one',
  provider: 'provider-beta',
  providers: [provider('provider-beta', ['beta-one']), provider('provider-gamma', ['gamma-one'])],
};

const ALPHA = { id: 'agent-alpha', hostId: 'host-local' };
const BETA_AGENT = { id: 'agent-beta', hostId: 'host-remote' };

function settings(patch: Partial<AgentSettings['global']> = {}, agents: AgentSettings['agents'] = []): AgentSettings {
  return { global: { defaultModel: null, fallbackModels: [], subagentModel: null, ...patch }, agents };
}

describe('default model resolution', () => {
  it("uses the agent's own model before the global one", () => {
    const s = setAgentDefaultModel(settings({ defaultModel: LARGE }), ALPHA, BETA);
    const resolved = resolveDefaultModel(s, ALPHA, LOCAL);
    expect(resolved.model).toEqual(BETA);
    expect(resolved.source).toBe('agent');
    expect(resolved.skipped).toEqual([]);
    expect(resolveSessionStartModel(s, ALPHA, LOCAL)).toEqual(BETA);
  });

  it('uses the global model for an agent without one of its own', () => {
    const resolved = resolveDefaultModel(settings({ defaultModel: LARGE }), ALPHA, LOCAL);
    expect(resolved.model).toEqual(LARGE);
    expect(resolved.source).toBe('global');
  });

  it("leaves the choice to the host when nothing is saved, and reports the host's default", () => {
    const resolved = resolveDefaultModel(EMPTY_AGENT_SETTINGS, ALPHA, LOCAL);
    expect(resolved.model).toBeNull();
    expect(resolved.source).toBe('host');
    expect(resolved.hostDefault).toEqual(SMALL);
    expect(resolveSessionStartModel(EMPTY_AGENT_SETTINGS, ALPHA, LOCAL)).toBeNull();
  });

  it('keeps a stale choice of the agent but skips it, moving on to the global one', () => {
    const s = setAgentDefaultModel(settings({ defaultModel: LARGE }), ALPHA, RETIRED);
    const resolved = resolveDefaultModel(s, ALPHA, LOCAL);
    expect(resolved.model).toEqual(LARGE);
    expect(resolved.source).toBe('global');
    expect(resolved.skipped.map((c) => [c.source, c.model])).toEqual([['agent', RETIRED]]);
    // The saved value itself is untouched.
    expect(s.agents[0].defaultModel).toEqual(RETIRED);
  });

  it("falls through to the host's default when a global model is not offered on that agent's host", () => {
    const resolved = resolveDefaultModel(settings({ defaultModel: LARGE }), BETA_AGENT, REMOTE);
    expect(resolved.model).toBeNull();
    expect(resolved.source).toBe('host');
    expect(resolved.hostDefault).toEqual(BETA);
    expect(resolved.skipped.map((c) => c.source)).toEqual(['global']);
  });

  it('skips both saved choices when neither is offered', () => {
    const s = setAgentDefaultModel(settings({ defaultModel: LARGE }), BETA_AGENT, SMALL);
    const resolved = resolveDefaultModel(s, BETA_AGENT, REMOTE);
    expect(resolved.model).toBeNull();
    expect(resolved.skipped.map((c) => c.source)).toEqual(['agent', 'global']);
  });

  it('sends no model while the model list of the host is unknown, and calls nothing missing', () => {
    const resolved = resolveDefaultModel(settings({ defaultModel: LARGE }), ALPHA, null);
    expect(resolved.model).toBeNull();
    expect(resolved.verified).toBe(false);
    expect(resolved.skipped).toEqual([]);
    expect(resolved.candidates[0].availability).toBe('unknown');
  });

  it('only matches an override of the same host and agent id', () => {
    const s = setAgentDefaultModel(settings(), { id: 'agent-alpha', hostId: 'host-other' }, BETA);
    expect(resolveDefaultModel(s, ALPHA, LOCAL).model).toBeNull();
  });
});

describe('fallback chain resolution', () => {
  it('inherits the global chain and marks what this host does not offer', () => {
    const s = settings({ defaultModel: BETA, fallbackModels: [LARGE, GAMMA, BETA2] });
    const local = resolveAgentModels(s, ALPHA, LOCAL).fallback;
    expect(local.source).toBe('global');
    expect(local.entries.map((e) => e.state)).toEqual(['ok', 'missing', 'ok']);
    expect(local.usable).toEqual([LARGE, BETA2]);
    expect(local.explicitlyEmpty).toBe(false);

    const remote = resolveAgentModels(s, BETA_AGENT, REMOTE).fallback;
    expect(remote.entries.map((e) => e.state)).toEqual(['missing', 'ok', 'missing']);
    expect(remote.usable).toEqual([GAMMA]);
  });

  it("replaces the global chain with the agent's own, without merging", () => {
    const s = setAgentFallbackModels(settings({ fallbackModels: [LARGE, BETA] }), ALPHA, [BETA2]);
    const chain = resolveAgentModels(s, ALPHA, LOCAL).fallback;
    expect(chain.source).toBe('agent');
    expect(chain.usable).toEqual([BETA2]);
  });

  it('tells an explicit empty chain from an inherited empty one', () => {
    const inherited = resolveAgentModels(settings(), ALPHA, LOCAL).fallback;
    expect(inherited).toMatchObject({ source: 'global', usable: [], explicitlyEmpty: false });

    const s = setAgentFallbackModels(settings({ fallbackModels: [LARGE, GAMMA] }), ALPHA, []);
    const none = resolveAgentModels(s, ALPHA, LOCAL).fallback;
    expect(none).toMatchObject({ source: 'agent', usable: [], explicitlyEmpty: true });
    // Another agent still inherits the global chain.
    expect(resolveAgentModels(s, BETA_AGENT, REMOTE).fallback.usable).toEqual([GAMMA]);
  });

  it('skips an entry equal to the model the session starts on, or to an earlier entry', () => {
    const entries = describeChain([LARGE, BETA, BETA, SMALL], LARGE, LOCAL);
    expect(entries.map((e) => e.state)).toEqual(['duplicate', 'ok', 'duplicate', 'ok']);
  });

  it("stands in for the host's own default when no model is saved", () => {
    // The local host runs on alpha-small, so that entry can never be a fallback there.
    const chain = resolveAgentModels(settings({ fallbackModels: [SMALL, BETA] }), ALPHA, LOCAL).fallback;
    expect(chain.entries.map((e) => e.state)).toEqual(['duplicate', 'ok']);
  });

  it('cannot check anything while the model list is unknown', () => {
    const chain = resolveAgentModels(settings({ fallbackModels: [LARGE, BETA] }), ALPHA, null).fallback;
    expect(chain.entries.map((e) => e.state)).toEqual(['unknown', 'unknown']);
    expect(chain.usable).toEqual([]);
  });
});

describe('walking a chain', () => {
  const failing = (...models: FavoriteModel[]) => (model: FavoriteModel) =>
    models.some((x) => x.provider === model.provider && x.model === model.model);

  it('stays on the starting model when it answers', () => {
    expect(walkFallbackChain(LARGE, [BETA, SMALL], LOCAL, failing())).toEqual({
      used: LARGE,
      tried: [LARGE],
      exhausted: false,
    });
  });

  it('moves through several entries in order until one answers', () => {
    const walk = walkFallbackChain(LARGE, [BETA, SMALL, BETA2], LOCAL, failing(LARGE, BETA, SMALL));
    expect(walk.used).toEqual(BETA2);
    expect(walk.tried).toEqual([LARGE, BETA, SMALL, BETA2]);
    expect(walk.exhausted).toBe(false);
  });

  it('passes over entries the host does not offer', () => {
    const walk = walkFallbackChain(LARGE, [GAMMA, RETIRED, BETA], LOCAL, failing(LARGE));
    expect(walk.used).toEqual(BETA);
    expect(walk.tried).toEqual([LARGE, BETA]);
    const step = nextFallbackModel([GAMMA, RETIRED, BETA], [LARGE], LOCAL);
    expect(step.next).toEqual(BETA);
    expect(step.skipped.map((e) => [e.model, e.state])).toEqual([
      [GAMMA, 'missing'],
      [RETIRED, 'missing'],
    ]);
  });

  it('passes over an entry identical to one already tried', () => {
    const walk = walkFallbackChain(LARGE, [LARGE, BETA, BETA, SMALL], LOCAL, failing(LARGE, BETA));
    expect(walk.tried).toEqual([LARGE, BETA, SMALL]);
    expect(walk.used).toEqual(SMALL);
  });

  it('stops when the chain is exhausted and reports every model tried, without looping', () => {
    let calls = 0;
    const walk = walkFallbackChain(LARGE, [BETA, LARGE, SMALL, BETA], LOCAL, () => {
      calls += 1;
      return true;
    });
    expect(walk).toEqual({ used: null, tried: [LARGE, BETA, SMALL], exhausted: true });
    expect(calls).toBe(3);
  });

  it('has nothing to move to with an empty chain', () => {
    expect(walkFallbackChain(LARGE, [], LOCAL, failing(LARGE))).toEqual({
      used: null,
      tried: [LARGE],
      exhausted: true,
    });
    expect(nextFallbackModel([], [LARGE], LOCAL)).toEqual({ next: null, skipped: [] });
  });

  it('tries an entry it cannot check when the model list is unknown', () => {
    expect(nextFallbackModel([GAMMA], [LARGE], null).next).toEqual(GAMMA);
  });
});

describe('saved settings', () => {
  it('reads a well-formed value and keeps the order of each chain', () => {
    const parsed = parseAgentSettings({
      global: { defaultModel: LARGE, fallbackModels: [BETA, SMALL, GAMMA] },
      agents: [
        { hostId: 'host-local', agentId: 'agent-alpha', defaultModel: BETA, fallbackModels: null },
        { hostId: 'host-remote', agentId: 'agent-beta', defaultModel: null, fallbackModels: [] },
      ],
    });
    expect(parsed.global).toEqual({
      defaultModel: LARGE,
      fallbackModels: [BETA, SMALL, GAMMA],
      subagentModel: null,
      computerUse: null,
    });
    expect(parsed.agents).toEqual([
      {
        hostId: 'host-local',
        agentId: 'agent-alpha',
        defaultModel: BETA,
        fallbackModels: null,
        subagentModel: null,
        computerUse: null,
      },
      {
        hostId: 'host-remote',
        agentId: 'agent-beta',
        defaultModel: null,
        fallbackModels: [],
        subagentModel: null,
        computerUse: null,
      },
    ]);
  });

  it('reads anything damaged as empty settings', () => {
    for (const raw of [null, undefined, 'text', 3, [], { global: 'x', agents: 'y' }]) {
      expect(parseAgentSettings(raw)).toEqual(EMPTY_AGENT_SETTINGS);
    }
  });

  it('drops malformed models, repeats, entries that override nothing and anything past the cap', () => {
    const long = Array.from({ length: MAX_FALLBACK_MODELS + 3 }, (_, i) => m('provider-alpha', `alpha-${i}`));
    const parsed = parseAgentSettings({
      global: { defaultModel: { provider: 'provider-alpha' }, fallbackModels: [BETA, 'x', BETA, { model: 'y' }, SMALL, m(BETA.provider.toUpperCase(), BETA.model.toUpperCase())] },
      agents: [
        { hostId: 'host-local', agentId: 'agent-alpha', defaultModel: null, fallbackModels: null },
        { hostId: '', agentId: 'agent-x', defaultModel: BETA },
        { hostId: 'host-local', agentId: 'agent-long', fallbackModels: long },
        // A later entry for the same agent replaces the earlier one.
        { hostId: 'host-remote', agentId: 'agent-beta', defaultModel: BETA },
        { hostId: 'host-remote', agentId: 'agent-beta', defaultModel: GAMMA },
      ],
    });
    expect(parsed.global).toEqual({
      defaultModel: null,
      fallbackModels: [BETA, SMALL],
      subagentModel: null,
      computerUse: null,
    });
    expect(parsed.agents.map((a) => a.agentId)).toEqual(['agent-long', 'agent-beta']);
    expect(parsed.agents[0].fallbackModels).toHaveLength(MAX_FALLBACK_MODELS);
    expect(parsed.agents[1].defaultModel).toEqual(GAMMA);
  });

  it('holds no secrets: only host ids, agent ids, providers and models', () => {
    const s = setAgentFallbackModels(setGlobalDefaultModel(settings(), LARGE), ALPHA, [BETA]);
    const keys = new Set<string>();
    JSON.stringify(s, (key, value) => {
      if (key && Number.isNaN(Number(key))) keys.add(key);
      return value;
    });
    expect([...keys].sort()).toEqual(
      [
        'agentId',
        'agents',
        'computerUse',
        'defaultModel',
        'fallbackModels',
        'global',
        'hostId',
        'model',
        'provider',
        'subagentModel',
      ].sort(),
    );
  });
});

describe('editing', () => {
  it('sets and clears the default and the chain of an agent independently', () => {
    let s = setAgentDefaultModel(settings({ defaultModel: LARGE, fallbackModels: [BETA] }), ALPHA, SMALL);
    expect(s.agents).toEqual([
      {
        hostId: 'host-local',
        agentId: 'agent-alpha',
        defaultModel: SMALL,
        fallbackModels: null,
        subagentModel: null,
        computerUse: null,
      },
    ]);
    s = setAgentFallbackModels(s, ALPHA, [BETA2]);
    expect(s.agents[0]).toMatchObject({ defaultModel: SMALL, fallbackModels: [BETA2] });
    // Clearing the default keeps the chain.
    s = setAgentDefaultModel(s, ALPHA, null);
    expect(s.agents[0]).toMatchObject({ defaultModel: null, fallbackModels: [BETA2] });
    // Clearing the chain as well leaves nothing to keep.
    s = setAgentFallbackModels(s, ALPHA, null);
    expect(s.agents).toEqual([]);
    expect(s.global).toEqual({ defaultModel: LARGE, fallbackModels: [BETA], subagentModel: null });
  });

  it('keeps an empty chain of an agent as "no fallback"', () => {
    const s = setAgentFallbackModels(settings({ fallbackModels: [BETA] }), ALPHA, []);
    expect(s.agents[0].fallbackModels).toEqual([]);
    expect(applicableChain(s, ALPHA)).toEqual([]);
    expect(applicableChain(s, BETA_AGENT)).toEqual([BETA]);
  });

  it('sets the global values without touching agents', () => {
    const start = setAgentDefaultModel(settings(), ALPHA, SMALL);
    const s = setGlobalFallbackModels(setGlobalDefaultModel(start, LARGE), [BETA, GAMMA]);
    expect(s.global).toEqual({ defaultModel: LARGE, fallbackModels: [BETA, GAMMA], subagentModel: null });
    expect(s.agents).toEqual(start.agents);
  });

  it('adds, replaces, removes and moves chain entries', () => {
    let chain = addFallback([], BETA);
    chain = addFallback(chain, SMALL);
    chain = addFallback(chain, GAMMA);
    expect(chain).toEqual([BETA, SMALL, GAMMA]);
    // A model already in the chain is not added or put in a second place.
    expect(addFallback(chain, SMALL)).toBe(chain);
    expect(replaceFallbackAt(chain, 0, GAMMA)).toBe(chain);
    expect(replaceFallbackAt(chain, 1, LARGE)).toEqual([BETA, LARGE, GAMMA]);
    expect(removeFallbackAt(chain, 1)).toEqual([BETA, GAMMA]);
    expect(removeFallbackAt(chain, 9)).toBe(chain);
    expect(moveFallback(chain, 2, 0)).toEqual([GAMMA, BETA, SMALL]);
    expect(moveFallback(chain, 0, 1)).toEqual([SMALL, BETA, GAMMA]);
    expect(moveFallback(chain, 0, -1)).toBe(chain);
    expect(moveFallback(chain, 2, 3)).toBe(chain);
  });

  it('holds more than one fallback, up to the stated cap', () => {
    expect(MAX_FALLBACK_MODELS).toBeGreaterThanOrEqual(5);
    let chain: FavoriteModel[] = [];
    for (let i = 0; i < MAX_FALLBACK_MODELS + 2; i += 1) chain = addFallback(chain, m('provider-alpha', `alpha-${i}`));
    expect(chain).toHaveLength(MAX_FALLBACK_MODELS);
  });

  it('finds the settings of agents that are no longer configured, and removes them on request', () => {
    const gone = { id: 'agent-gone', hostId: 'host-local' };
    const s = setAgentDefaultModel(setAgentDefaultModel(settings(), ALPHA, SMALL), gone, BETA);
    const orphans = orphanedOverrides(s, [ALPHA, BETA_AGENT]);
    expect(orphans.map((o) => o.agentId)).toEqual(['agent-gone']);
    // Still saved, and it applies again if the agent comes back.
    expect(resolveDefaultModel(s, gone, LOCAL).model).toEqual(BETA);
    expect(removeAgentOverride(s, orphans[0]).agents.map((a) => a.agentId)).toEqual(['agent-alpha']);
  });
});

describe('model lists across hosts', () => {
  it('merges what every host offers, by provider', () => {
    const merged = mergeModelOptions([LOCAL, null, REMOTE])!;
    expect(merged.model).toBeNull();
    expect(merged.providers.map((p) => p.slug)).toEqual(['provider-alpha', 'provider-beta', 'provider-gamma']);
    expect(merged.providers[1].models).toEqual(['beta-one', 'beta-two']);
    expect(merged.providers.every((p) => !p.isCurrent)).toBe(true);
    expect(mergeModelOptions([null, undefined])).toBeNull();
  });

  it('calls a global choice missing only when every host answered and none offers it', () => {
    const merged = mergeModelOptions([LOCAL, REMOTE]);
    expect(globalModelAvailability(merged, true, GAMMA)).toBe('offered');
    expect(globalModelAvailability(merged, true, RETIRED)).toBe('missing');
    expect(globalModelAvailability(mergeModelOptions([LOCAL]), false, GAMMA)).toBe('unknown');
    expect(globalModelAvailability(null, false, LARGE)).toBe('unknown');
    expect(describeGlobalChain([GAMMA, RETIRED], null, mergeModelOptions([LOCAL]), false).map((e) => e.state)).toEqual([
      'unknown',
      'unknown',
    ]);
    expect(describeGlobalChain([GAMMA, RETIRED, GAMMA], null, merged, true).map((e) => e.state)).toEqual([
      'ok',
      'missing',
      'duplicate',
    ]);
  });

  it('deduplicates shared catalog references and merges multi-host providers with exact parity', () => {
    const hostA: ModelOptionsResponse = {
      model: 'm1',
      provider: 'p1',
      providers: [
        {
          slug: 'p1',
          name: 'P1',
          isCurrent: true,
          isUserDefined: false,
          authenticated: false,
          models: ['m1', 'm2'],
          featuredModels: ['m1'],
          totalModels: 2,
        },
        {
          slug: 'custom:ep',
          name: 'Custom EP',
          isCurrent: false,
          isUserDefined: true,
          authenticated: true,
          models: [],
          featuredModels: ['c1'],
          endpointAgentIds: ['agent-a'],
        },
      ],
    };
    const hostB: ModelOptionsResponse = {
      model: 'm3',
      provider: 'p1',
      providers: [
        {
          slug: 'p1',
          name: 'P1',
          isCurrent: false,
          isUserDefined: false,
          authenticated: true,
          models: ['m2', 'm3'],
          featuredModels: ['m3'],
          totalModels: 2,
        },
        {
          slug: 'custom:ep',
          name: 'Custom EP',
          isCurrent: false,
          isUserDefined: false,
          authenticated: null,
          models: ['c2'],
          featuredModels: ['c2'],
          endpointAgentIds: ['agent-b'],
        },
      ],
    };

    const sharedResult = mergeModelOptions([hostA, hostA, hostA, hostB, hostB])!;
    const distinctResult = mergeModelOptions([
      structuredClone(hostA),
      structuredClone(hostA),
      structuredClone(hostB),
    ])!;
    expect(sharedResult).toEqual(distinctResult);
    expect(sharedResult.model).toBeNull();
    expect(sharedResult.provider).toBeNull();
    expect(sharedResult.providers[0]).toMatchObject({
      slug: 'p1',
      isCurrent: false,
      authenticated: true,
      models: ['m1', 'm2', 'm3'],
      featuredModels: ['m1', 'm3'],
      totalModels: 3,
    });
    expect(sharedResult.providers[1]).toMatchObject({
      slug: 'custom:ep',
      isCurrent: false,
      isUserDefined: true,
      authenticated: true,
      models: ['c1', 'c2'],
      featuredModels: ['c1', 'c2'],
      endpointAgentIds: ['agent-a', 'agent-b'],
      totalModels: 2,
    });

    // Single-reference repeated catalog stays clean without mutating the input.
    const singleShared = mergeModelOptions([hostA, hostA, null])!;
    expect(singleShared.providers[0].isCurrent).toBe(false);
    expect(hostA.providers[0].isCurrent).toBe(true);
    expect(singleShared.providers[1].models).toEqual(['c1']);
  });
});

describe('the chain stored on a gateway', () => {
  it('is the applicable chain without what the host does not offer', () => {
    const s = setAgentFallbackModels(settings({ fallbackModels: [LARGE, GAMMA, BETA] }), BETA_AGENT, [GAMMA, LARGE]);
    expect(gatewayChainFor(s, ALPHA, LOCAL)).toEqual([LARGE, BETA]);
    expect(gatewayChainFor(s, BETA_AGENT, REMOTE)).toEqual([GAMMA]);
  });

  it('is not known while the model list of the host is unknown, so nothing partial is written', () => {
    expect(gatewayChainFor(settings({ fallbackModels: [LARGE] }), ALPHA, null)).toBeNull();
  });

  it('is empty for an agent that chose no fallback', () => {
    const s = setAgentFallbackModels(settings({ fallbackModels: [LARGE] }), ALPHA, []);
    expect(gatewayChainFor(s, ALPHA, LOCAL)).toEqual([]);
  });

  it('is rewritten only for agents whose applicable chain an edit changed', () => {
    const agents = [ALPHA, BETA_AGENT];
    const before = setAgentFallbackModels(settings({ fallbackModels: [LARGE] }), ALPHA, [BETA]);
    // A new global chain reaches only the agent that inherits it.
    expect(agentsWithChangedChain(before, setGlobalFallbackModels(before, [LARGE, BETA]), agents)).toEqual([BETA_AGENT]);
    // An agent's own chain reaches only that agent.
    expect(agentsWithChangedChain(before, setAgentFallbackModels(before, ALPHA, [BETA2]), agents)).toEqual([ALPHA]);
    // Going back to the global chain changes what applies to the agent.
    expect(agentsWithChangedChain(before, setAgentFallbackModels(before, ALPHA, null), agents)).toEqual([ALPHA]);
    // A default model is not part of the chain.
    expect(agentsWithChangedChain(before, setGlobalDefaultModel(before, SMALL), agents)).toEqual([]);
    expect(chainsEqual([LARGE, BETA], [BETA, LARGE])).toBe(false);
    expect(chainsEqual([], [])).toBe(true);
  });

  it('ignores case when comparing models, as the gateway does', () => {
    const shouting = m(LARGE.provider.toUpperCase(), LARGE.model.toUpperCase());
    expect(chainsEqual([LARGE, BETA], [shouting, BETA])).toBe(true);
    expect(addFallback([LARGE], shouting)).toEqual([LARGE]);
    expect(replaceFallbackAt([LARGE, BETA], 1, shouting)).toEqual([LARGE, BETA]);
  });
});

describe('sub-agent default model and effort', () => {
  it('parses all four combinations and keeps an explicit inherit override on an agent', () => {
    const parsed = parseAgentSettings({
      global: { subagentModel: { model: SMALL, reasoningEffort: 'low' } },
      agents: [
        { hostId: 'host-local', agentId: 'agent-alpha', subagentModel: { model: null, reasoningEffort: null } },
        { hostId: 'host-remote', agentId: 'agent-beta', subagentModel: { model: null, reasoningEffort: 'xhigh' } },
      ],
    });
    expect(parsed.global.subagentModel).toEqual({ model: SMALL, reasoningEffort: 'low' });
    expect(parsed.agents).toHaveLength(2);
    expect(parsed.agents[0].subagentModel).toEqual(EMPTY_SUBAGENT_MODEL);
    expect(parsed.agents[1].subagentModel).toEqual({ model: null, reasoningEffort: 'xhigh' });
    expect(parseSubagentModel({ model: null, reasoningEffort: 'bogus' })).toEqual(EMPTY_SUBAGENT_MODEL);
  });

  it('resolves global, per-agent override, and explicit inherit override independently', () => {
    let s = setGlobalSubagentModel(settings(), { model: LARGE, reasoningEffort: 'medium' });
    expect(applicableSubagentModel(s, ALPHA)).toEqual({ model: LARGE, reasoningEffort: 'medium' });

    // Explicit inherit override beats global setting.
    s = setAgentSubagentModel(s, ALPHA, { model: null, reasoningEffort: null });
    expect(applicableSubagentModel(s, ALPHA)).toEqual(EMPTY_SUBAGENT_MODEL);
    expect(applicableSubagentModel(s, BETA_AGENT)).toEqual({ model: LARGE, reasoningEffort: 'medium' });

    // Clearing the override returns to global.
    s = setAgentSubagentModel(s, ALPHA, null);
    expect(s.agents).toEqual([]);
    expect(applicableSubagentModel(s, ALPHA)).toEqual({ model: LARGE, reasoningEffort: 'medium' });
  });

  it('computes gateway target: checks availability and falls back to parent model while preserving effort', () => {
    const s = setGlobalSubagentModel(settings(), { model: LARGE, reasoningEffort: 'low' });
    expect(gatewaySubagentModelFor(s, ALPHA, LOCAL)).toEqual({ model: LARGE, reasoningEffort: 'low' });
    // Remote host does not offer LARGE: falls back to model: null, keeps effort.
    expect(gatewaySubagentModelFor(s, BETA_AGENT, REMOTE)).toEqual({ model: null, reasoningEffort: 'low' });
    // Unknown options with a pinned model waits rather than guessing.
    expect(gatewaySubagentModelFor(s, ALPHA, null)).toBeNull();
    // Effort-only override needs no model verification.
    const effortOnly = setGlobalSubagentModel(settings(), { model: null, reasoningEffort: 'high' });
    expect(gatewaySubagentModelFor(effortOnly, ALPHA, null)).toEqual({ model: null, reasoningEffort: 'high' });
  });

  it('identifies only agents whose applicable sub-agent setting changed', () => {
    const before = setAgentSubagentModel(
      setGlobalSubagentModel(settings(), { model: SMALL, reasoningEffort: 'low' }),
      ALPHA,
      { model: BETA, reasoningEffort: null },
    );
    const afterGlobal = setGlobalSubagentModel(before, { model: SMALL, reasoningEffort: 'high' });
    expect(agentsWithChangedSubagentModel(before, afterGlobal, [ALPHA, BETA_AGENT])).toEqual([BETA_AGENT]);
    expect(
      subagentModelsEqual(
        { model: m('PROVIDER-ALPHA', 'ALPHA-SMALL'), reasoningEffort: 'low' },
        { model: SMALL, reasoningEffort: 'low' },
      ),
    ).toBe(true);
  });

  it('never treats peer-discovered models as verified defaults and flags them for target refresh', () => {
    const rawTarget: ModelOptionsResponse = {
      model: 'alpha-large',
      provider: 'provider-alpha',
      providers: [
        {
          slug: 'provider-alpha',
          name: 'Provider Alpha',
          isCurrent: true,
          isUserDefined: false,
          authenticated: true,
          models: ['alpha-large'],
          featuredModels: ['alpha-large'],
        },
      ],
    };
    const displayWithPeer: ModelOptionsResponse = {
      ...rawTarget,
      providers: [
        {
          ...rawTarget.providers[0],
          models: ['alpha-large', 'alpha-small'],
          peerDiscoveredModels: ['alpha-small'],
        },
      ],
    };
    const s = setAgentDefaultModel(settings(), ALPHA, SMALL);

    // Peer-only model is NOT treated as offered/verified even when present on displayOptions.
    expect(modelAvailability(displayWithPeer, SMALL)).toBe('missing');
    expect(resolveSessionStartModel(s, ALPHA, displayWithPeer)).toBeNull();
    // Helper identifies it as a peer-discovered default candidate so the caller refreshes target first.
    expect(peerDiscoveredDefaultCandidate(s, ALPHA, rawTarget, displayWithPeer)).toEqual(SMALL);
    // Once target profile verifies it directly, it becomes offered and no refresh is needed.
    expect(peerDiscoveredDefaultCandidate(s, ALPHA, LOCAL, LOCAL)).toBeNull();
    expect(resolveSessionStartModel(s, ALPHA, LOCAL)).toEqual(SMALL);
  });
});
