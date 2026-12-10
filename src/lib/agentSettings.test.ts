import { describe, expect, it } from 'vitest';
import {
  EMPTY_AGENT_SETTINGS,
  NONE_CHOICE,
  describeAgentModelRow,
  describeChoice,
  describeFailedTurn,
  describeServedSwitch,
  sameModelRoute,
  describeSkippedDefault,
  findAgentOverride,
  groupAgentsByHost,
  isModelAvailabilityError,
  isModelAvailable,
  orphanedOverrides,
  parseAgentSettings,
  planFallbackSync,
  resolveAgentFallback,
  resolveAgentModel,
  sameModelId,
  unionModelOptions,
  withAgentChoice,
  withGlobalChoice,
  withResolvedDefaultModel,
  withoutAgentOverride,
} from './agentSettings';
import type {
  AgentConfig,
  AgentFallbackState,
  AgentSettings,
  HostConfig,
  ModelOptionsResponse,
  ModelProviderOption,
} from './types';

function provider(overrides: Partial<ModelProviderOption> & { slug: string }): ModelProviderOption {
  return {
    name: overrides.slug,
    isCurrent: false,
    isUserDefined: false,
    authenticated: true,
    models: [],
    featuredModels: [],
    ...overrides,
  };
}

const hosts: HostConfig[] = [
  { id: 'host-local', name: 'Local Host', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
  { id: 'host-remote', name: 'Remote Host', baseUrl: 'http://127.0.0.1:8643', secretRef: 'iris:host:host-remote' },
  { id: 'host-empty', name: 'Empty Host', baseUrl: 'http://127.0.0.1:8644', secretRef: 'iris:host:host-empty' },
];
const alpha: AgentConfig = { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: null };
const beta: AgentConfig = { id: 'agent-beta', hostId: 'host-remote', profile: 'beta', name: 'Beta', color: '#10b981', defaultProject: null };
const agents = [alpha, beta];

/** The local host offers both providers; the remote one only provider-beta. */
const localOptions: ModelOptionsResponse = {
  model: 'alpha-large',
  provider: 'provider-alpha',
  providers: [
    provider({ slug: 'provider-alpha', isCurrent: true, models: ['alpha-large', 'alpha-small'] }),
    provider({ slug: 'provider-beta', models: ['beta-one', 'beta-two'] }),
    provider({ slug: 'provider-offline', authenticated: false, models: ['offline-one'] }),
  ],
};
const remoteOptions: ModelOptionsResponse = {
  model: 'beta-one',
  provider: 'provider-beta',
  providers: [provider({ slug: 'provider-beta', isCurrent: true, models: ['beta-one'] })],
};

const ALPHA_LARGE = { provider: 'provider-alpha', model: 'alpha-large' };
const ALPHA_SMALL = { provider: 'provider-alpha', model: 'alpha-small' };
const BETA_ONE = { provider: 'provider-beta', model: 'beta-one' };
const BETA_TWO = { provider: 'provider-beta', model: 'beta-two' };
const RETIRED = { provider: 'provider-alpha', model: 'alpha-retired' };

function settings(patch: Partial<AgentSettings> = {}): AgentSettings {
  return { global: { defaultModel: null, fallbackModel: null }, agents: [], ...patch };
}

function resolveDefault(s: AgentSettings, agent: AgentConfig, options: ModelOptionsResponse | null) {
  return resolveAgentModel({ kind: 'default', settings: s, agent, options });
}

describe('parseAgentSettings', () => {
  it('returns empty settings for missing or malformed input', () => {
    for (const raw of [undefined, null, 'nope', 7, []]) {
      expect(parseAgentSettings(raw)).toEqual(EMPTY_AGENT_SETTINGS);
    }
    expect(parseAgentSettings({ global: 'x', agents: 'y' })).toEqual(EMPTY_AGENT_SETTINGS);
  });

  it('keeps well-formed values and drops what cannot be used', () => {
    const parsed = parseAgentSettings({
      global: {
        defaultModel: { provider: ' provider-alpha ', model: 'alpha-large', extra: 1 },
        fallbackModel: { provider: 'provider-beta' },
      },
      agents: [
        { hostId: 'host-local', agentId: 'agent-alpha', name: ' Alpha ', fallbackModel: { none: true } },
        { hostId: 'host-local', agentId: 'agent-alpha', defaultModel: BETA_ONE },
        { hostId: 'host-remote', agentId: 'agent-alpha', defaultModel: BETA_ONE },
        { hostId: 'host-local', agentId: 'agent-nothing' },
        { hostId: '', agentId: 'agent-x', defaultModel: BETA_ONE },
        'junk',
      ],
    });
    expect(parsed.global).toEqual({ defaultModel: ALPHA_LARGE, fallbackModel: null });
    expect(parsed.agents).toEqual([
      { hostId: 'host-local', agentId: 'agent-alpha', name: 'Alpha', defaultModel: null, fallbackModel: { none: true } },
      // The same agent id on another host is another agent.
      { hostId: 'host-remote', agentId: 'agent-alpha', name: null, defaultModel: BETA_ONE, fallbackModel: null },
    ]);
  });
});

describe('editing settings', () => {
  it('sets and clears the settings for all agents', () => {
    const set = withGlobalChoice(EMPTY_AGENT_SETTINGS, 'default', ALPHA_LARGE);
    expect(set.global).toEqual({ defaultModel: ALPHA_LARGE, fallbackModel: null });
    expect(withGlobalChoice(set, 'fallback', BETA_ONE).global).toEqual({
      defaultModel: ALPHA_LARGE,
      fallbackModel: BETA_ONE,
    });
    expect(withGlobalChoice(set, 'default', null)).toEqual(EMPTY_AGENT_SETTINGS);
    expect(EMPTY_AGENT_SETTINGS.global.defaultModel).toBeNull();
  });

  it('overrides default and fallback independently, keyed by host and agent', () => {
    let s = withAgentChoice(EMPTY_AGENT_SETTINGS, alpha, 'default', ALPHA_SMALL);
    s = withAgentChoice(s, alpha, 'fallback', NONE_CHOICE);
    expect(s.agents).toEqual([
      { hostId: 'host-local', agentId: 'agent-alpha', name: 'Alpha', defaultModel: ALPHA_SMALL, fallbackModel: { none: true } },
    ]);
    // An agent with the same id on another host gets its own entry.
    const twin = { ...alpha, hostId: 'host-remote', name: 'Alpha Remote' };
    s = withAgentChoice(s, twin, 'default', BETA_ONE);
    expect(s.agents).toHaveLength(2);
    expect(findAgentOverride(s, alpha)?.defaultModel).toEqual(ALPHA_SMALL);
    expect(findAgentOverride(s, twin)?.defaultModel).toEqual(BETA_ONE);
  });

  it('clearing one override keeps the other, and the last one removes the entry', () => {
    let s = withAgentChoice(EMPTY_AGENT_SETTINGS, alpha, 'default', ALPHA_SMALL);
    s = withAgentChoice(s, alpha, 'fallback', BETA_ONE);
    s = withAgentChoice(s, alpha, 'default', null);
    expect(findAgentOverride(s, alpha)).toMatchObject({ defaultModel: null, fallbackModel: BETA_ONE });
    s = withAgentChoice(s, alpha, 'fallback', null);
    expect(s.agents).toEqual([]);
    // Clearing what was never set changes nothing.
    expect(withAgentChoice(EMPTY_AGENT_SETTINGS, alpha, 'default', null).agents).toEqual([]);
  });

  it('lists and removes the overrides of agents that are no longer configured', () => {
    let s = withAgentChoice(EMPTY_AGENT_SETTINGS, alpha, 'default', ALPHA_SMALL);
    s = withAgentChoice(s, beta, 'default', BETA_ONE);
    expect(orphanedOverrides(s, agents)).toEqual([]);
    expect(orphanedOverrides(s, [alpha]).map((o) => o.agentId)).toEqual(['agent-beta']);
    // An agent that moved to another host no longer matches its old entry.
    expect(orphanedOverrides(s, [{ ...alpha, hostId: 'host-remote' }, beta]).map((o) => o.agentId)).toEqual([
      'agent-alpha',
    ]);
    expect(withoutAgentOverride(s, 'host-remote', 'agent-beta').agents.map((a) => a.agentId)).toEqual([
      'agent-alpha',
    ]);
  });
});

describe('resolveAgentModel: the default model', () => {
  it("uses the host's own default when nothing is set", () => {
    expect(resolveDefault(settings(), alpha, localOptions)).toEqual({
      model: ALPHA_LARGE,
      source: 'host',
      explicitNone: false,
      skipped: [],
      unverified: false,
    });
    // Without the host's answer nothing is known at all.
    expect(resolveDefault(settings(), alpha, null)).toMatchObject({ model: null, source: 'none' });
  });

  it('uses the setting for all agents before the host default', () => {
    const s = settings({ global: { defaultModel: BETA_TWO, fallbackModel: null } });
    expect(resolveDefault(s, alpha, localOptions)).toMatchObject({ model: BETA_TWO, source: 'global', skipped: [] });
  });

  it("uses the agent's override before the setting for all agents", () => {
    let s = settings({ global: { defaultModel: BETA_TWO, fallbackModel: null } });
    s = withAgentChoice(s, alpha, 'default', ALPHA_SMALL);
    expect(resolveDefault(s, alpha, localOptions)).toMatchObject({ model: ALPHA_SMALL, source: 'agent' });
    // Another agent is not affected by it.
    expect(resolveDefault(s, { ...beta, hostId: 'host-local' }, localOptions)).toMatchObject({
      model: BETA_TWO,
      source: 'global',
    });
  });

  it('falls through a stale override to the setting for all agents', () => {
    let s = settings({ global: { defaultModel: BETA_TWO, fallbackModel: null } });
    s = withAgentChoice(s, alpha, 'default', RETIRED);
    expect(resolveDefault(s, alpha, localOptions)).toEqual({
      model: BETA_TWO,
      source: 'global',
      explicitNone: false,
      skipped: [{ source: 'agent', model: RETIRED }],
      unverified: false,
    });
  });

  it('falls through to the host default when no saved model is offered', () => {
    let s = settings({ global: { defaultModel: { provider: 'provider-gone', model: 'gone-one' }, fallbackModel: null } });
    s = withAgentChoice(s, alpha, 'default', RETIRED);
    const resolved = resolveDefault(s, alpha, localOptions);
    expect(resolved).toMatchObject({ model: ALPHA_LARGE, source: 'host' });
    expect(resolved.skipped.map((x) => x.source)).toEqual(['agent', 'global']);
  });

  it('skips a model for all agents that this host does not offer', () => {
    const s = settings({ global: { defaultModel: ALPHA_LARGE, fallbackModel: null } });
    expect(resolveDefault(s, alpha, localOptions)).toMatchObject({ model: ALPHA_LARGE, source: 'global' });
    expect(resolveDefault(s, beta, remoteOptions)).toEqual({
      model: BETA_ONE,
      source: 'host',
      explicitNone: false,
      skipped: [{ source: 'global', model: ALPHA_LARGE }],
      unverified: false,
    });
  });

  it('does not count a model of a provider that is not connected', () => {
    const offline = { provider: 'provider-offline', model: 'offline-one' };
    expect(isModelAvailable(localOptions, offline)).toBe(false);
    expect(isModelAvailable(localOptions, ALPHA_SMALL)).toBe(true);
    const s = settings({ global: { defaultModel: offline, fallbackModel: null } });
    expect(resolveDefault(s, alpha, localOptions)).toMatchObject({ source: 'host', skipped: [{ source: 'global', model: offline }] });
  });

  it("returns a saved choice unchecked while the host's models are not known", () => {
    const s = withAgentChoice(settings(), alpha, 'default', RETIRED);
    expect(resolveDefault(s, alpha, null)).toEqual({
      model: RETIRED,
      source: 'agent',
      explicitNone: false,
      skipped: [],
      unverified: true,
    });
  });

  it("treats an agent's explicit none as its own default, whatever is set for all agents", () => {
    let s = settings({ global: { defaultModel: BETA_TWO, fallbackModel: null } });
    s = withAgentChoice(s, alpha, 'default', NONE_CHOICE);
    expect(resolveDefault(s, alpha, localOptions)).toMatchObject({
      model: ALPHA_LARGE,
      source: 'host',
      explicitNone: true,
    });
  });
});

describe('resolveAgentModel: the fallback model', () => {
  const gateway = (chain: Array<{ provider: string; model: string }>, extra: Partial<AgentFallbackState> = {}): AgentFallbackState => ({
    bridgeAvailable: true,
    canWrite: true,
    managed: false,
    chain: chain.map((e) => ({ ...e, customRoute: false })),
    ...extra,
  });

  it('follows the same order, ending at what the gateway itself is set to', () => {
    const own = gateway([ALPHA_SMALL]);
    expect(resolveAgentFallback(settings(), alpha, localOptions, own)).toMatchObject({ model: ALPHA_SMALL, source: 'host' });
    const global = settings({ global: { defaultModel: null, fallbackModel: BETA_ONE } });
    expect(resolveAgentFallback(global, alpha, localOptions, own)).toMatchObject({ model: BETA_ONE, source: 'global' });
    const overridden = withAgentChoice(global, alpha, 'fallback', BETA_TWO);
    expect(resolveAgentFallback(overridden, alpha, localOptions, own)).toMatchObject({ model: BETA_TWO, source: 'agent' });
  });

  it('has no fallback when nothing is set anywhere', () => {
    expect(resolveAgentFallback(settings(), alpha, localOptions, gateway([]))).toMatchObject({ model: null, source: 'none', explicitNone: false });
    expect(resolveAgentFallback(settings(), alpha, localOptions, null)).toMatchObject({ model: null, source: 'none' });
    // The host's default model is never mistaken for a fallback.
    expect(resolveAgentModel({ kind: 'fallback', settings: settings(), agent: alpha, options: localOptions }).model).toBeNull();
  });

  it('lets an agent turn the fallback off', () => {
    let s = settings({ global: { defaultModel: null, fallbackModel: BETA_ONE } });
    s = withAgentChoice(s, alpha, 'fallback', NONE_CHOICE);
    expect(resolveAgentFallback(s, alpha, localOptions, gateway([ALPHA_SMALL]))).toEqual({
      model: null,
      source: 'agent',
      explicitNone: true,
      skipped: [],
      unverified: false,
    });
  });

  it("skips a fallback for all agents that the agent's host does not offer", () => {
    const s = settings({ global: { defaultModel: null, fallbackModel: ALPHA_SMALL } });
    expect(resolveAgentFallback(s, beta, remoteOptions, gateway([]))).toMatchObject({
      model: null,
      source: 'none',
      skipped: [{ source: 'global', model: ALPHA_SMALL }],
    });
  });

  describe('planFallbackSync', () => {
    const plan = (s: AgentSettings, state: AgentFallbackState, options: ModelOptionsResponse | null = localOptions) =>
      planFallbackSync(resolveAgentFallback(s, alpha, options, state), state);
    const withFallback = settings({ global: { defaultModel: null, fallbackModel: BETA_ONE } });

    it('leaves a gateway alone when Iris sets no fallback for the agent', () => {
      expect(plan(settings(), gateway([ALPHA_SMALL]))).toEqual({ action: 'leave', reason: 'unmanaged' });
      // A saved fallback this host does not offer is not written either.
      const missing = settings({ global: { defaultModel: null, fallbackModel: RETIRED } });
      expect(plan(missing, gateway([ALPHA_SMALL]))).toEqual({ action: 'leave', reason: 'unmanaged' });
    });

    it('writes the resolved fallback when the gateway has another first entry', () => {
      expect(plan(withFallback, gateway([]))).toEqual({ action: 'set', choice: BETA_ONE });
      expect(plan(withFallback, gateway([ALPHA_SMALL, BETA_ONE]))).toEqual({ action: 'set', choice: BETA_ONE });
      expect(plan(withFallback, gateway([BETA_ONE, ALPHA_SMALL]))).toEqual({ action: 'leave', reason: 'in-sync' });
    });

    it('clears the chain for an explicit none', () => {
      const off = withAgentChoice(withFallback, alpha, 'fallback', NONE_CHOICE);
      expect(plan(off, gateway([ALPHA_SMALL]))).toEqual({ action: 'set', choice: { none: true } });
      expect(plan(off, gateway([]))).toEqual({ action: 'leave', reason: 'in-sync' });
    });

    it('never writes without the bridge, to a read-only gateway, or unchecked', () => {
      const absent: AgentFallbackState = { bridgeAvailable: false, canWrite: false, managed: false, chain: [] };
      expect(plan(withFallback, absent)).toEqual({ action: 'leave', reason: 'no-bridge' });
      expect(plan(withFallback, gateway([], { canWrite: false }))).toEqual({ action: 'leave', reason: 'read-only' });
      expect(plan(withFallback, gateway([], { managed: true }))).toEqual({ action: 'leave', reason: 'read-only' });
      expect(plan(withFallback, gateway([]), null)).toEqual({ action: 'leave', reason: 'unverified' });
    });
  });
});

describe('describeAgentModelRow', () => {
  const row = (s: AgentSettings, agent: AgentConfig, options: ModelOptionsResponse | null) =>
    describeAgentModelRow({ kind: 'default', settings: s, agent, options });

  it('shows the value for all agents as inherited', () => {
    const s = settings({ global: { defaultModel: BETA_TWO, fallbackModel: null } });
    expect(row(s, alpha, localOptions)).toMatchObject({
      overridden: false,
      shown: BETA_TWO,
      inherited: true,
      note: 'inherited',
      stale: null,
      globalMissing: null,
    });
  });

  it("shows the agent's own choice as its own", () => {
    const s = withAgentChoice(settings({ global: { defaultModel: BETA_TWO, fallbackModel: null } }), alpha, 'default', ALPHA_SMALL);
    expect(row(s, alpha, localOptions)).toMatchObject({ overridden: true, shown: ALPHA_SMALL, inherited: false, note: null });
  });

  it('keeps showing a stale override and says what is used meanwhile', () => {
    const s = withAgentChoice(settings({ global: { defaultModel: BETA_TWO, fallbackModel: null } }), alpha, 'default', RETIRED);
    const view = row(s, alpha, localOptions);
    expect(view).toMatchObject({ overridden: true, shown: RETIRED, stale: RETIRED });
    expect(view.resolved).toMatchObject({ model: BETA_TWO, source: 'global' });
  });

  it('flags a model for all agents that this host does not offer', () => {
    const s = settings({ global: { defaultModel: ALPHA_LARGE, fallbackModel: null } });
    expect(row(s, beta, remoteOptions)).toMatchObject({
      overridden: false,
      shown: BETA_ONE,
      note: "agent's own default",
      globalMissing: ALPHA_LARGE,
    });
  });

  it('labels the fallback a gateway is configured with', () => {
    const view = describeAgentModelRow({ kind: 'fallback', settings: settings(), agent: alpha, options: localOptions, hostOwn: ALPHA_SMALL });
    expect(view).toMatchObject({ shown: ALPHA_SMALL, inherited: true, note: 'set on the gateway' });
    const none = describeAgentModelRow({ kind: 'fallback', settings: settings(), agent: alpha, options: localOptions, hostOwn: null });
    expect(none).toMatchObject({ shown: null, inherited: true, note: null });
  });
});

describe('describeChoice', () => {
  it('tells unset, none, offered, missing and unknown apart', () => {
    expect(describeChoice(null, localOptions)).toBe('unset');
    expect(describeChoice(NONE_CHOICE, localOptions)).toBe('none');
    expect(describeChoice(ALPHA_SMALL, localOptions)).toBe('ok');
    expect(describeChoice(RETIRED, localOptions)).toBe('missing');
    expect(describeChoice(RETIRED, null)).toBe('unknown');
  });
});

describe('unionModelOptions', () => {
  it('is null until one host has answered', () => {
    expect(unionModelOptions([])).toBeNull();
    expect(unionModelOptions([null, undefined])).toBeNull();
  });

  it('lists every provider once with the models any host offers', () => {
    const union = unionModelOptions([localOptions, null, remoteOptions])!;
    expect(union.providers.map((p) => p.slug)).toEqual(['provider-alpha', 'provider-beta', 'provider-offline']);
    expect(union.providers[1].models).toEqual(['beta-one', 'beta-two']);
    // No single host's default is the default of the union.
    expect(union.model).toBeNull();
    expect(union.providers.every((p) => !p.isCurrent)).toBe(true);
    // The inputs are left as they were.
    expect(localOptions.providers[1].models).toEqual(['beta-one', 'beta-two']);
    expect(remoteOptions.providers[0].models).toEqual(['beta-one']);
  });

  it('counts a provider as connected when any host is signed in to it', () => {
    const signedOut = { model: null, provider: null, providers: [provider({ slug: 'provider-beta', authenticated: false, models: ['beta-three'] })] };
    const union = unionModelOptions([signedOut, remoteOptions])!;
    expect(union.providers[0].authenticated).toBe(true);
    expect(union.providers[0].models).toEqual(['beta-three', 'beta-one']);
    expect(isModelAvailable(union, { provider: 'provider-beta', model: 'beta-three' })).toBe(true);
  });
});

describe('groupAgentsByHost', () => {
  it('groups agents in roster order and leaves out hosts without agents', () => {
    const groups = groupAgentsByHost(hosts, [beta, alpha]);
    expect(groups.map((g) => [g.host.id, g.agents.map((a) => a.id)])).toEqual([
      ['host-local', ['agent-alpha']],
      ['host-remote', ['agent-beta']],
    ]);
  });
});

describe('withResolvedDefaultModel', () => {
  const resolved = (s: AgentSettings, options: ModelOptionsResponse | null = localOptions) => resolveDefault(s, alpha, options);
  const global = settings({ global: { defaultModel: BETA_TWO, fallbackModel: null } });

  it('adds the resolved default to a request that names no model', () => {
    expect(withResolvedDefaultModel<{ cwd: string; model?: string; provider?: string }>({ cwd: '/workspace/demo-app' }, resolved(global))).toEqual({
      cwd: '/workspace/demo-app',
      provider: 'provider-beta',
      model: 'beta-two',
    });
  });

  it('never replaces a model picked by hand', () => {
    const request = { provider: 'provider-alpha', model: 'alpha-small' };
    expect(withResolvedDefaultModel(request, resolved(global))).toBe(request);
  });

  it("sends no model when the resolution ends at the host's own default", () => {
    const request: { title: string; model?: string; provider?: string } = { title: 'Demo' };
    expect(withResolvedDefaultModel(request, resolved(settings()))).toBe(request);
    const stale = settings({ global: { defaultModel: RETIRED, fallbackModel: null } });
    expect(withResolvedDefaultModel(request, resolved(stale))).toBe(request);
  });

  it("sends a saved choice unchecked when the host's models could not be read", () => {
    expect(withResolvedDefaultModel({}, resolved(global, null))).toEqual({ provider: 'provider-beta', model: 'beta-two' });
  });
});

describe('model notices', () => {
  it('mentions a saved default the host does not offer', () => {
    const s = settings({ global: { defaultModel: ALPHA_LARGE, fallbackModel: null } });
    expect(describeSkippedDefault(resolveDefault(s, beta, remoteOptions))).toEqual({
      kind: 'default-skipped',
      skipped: ALPHA_LARGE,
      used: BETA_ONE,
    });
    expect(describeSkippedDefault(resolveDefault(s, alpha, localOptions))).toBeNull();
  });

  it('compares model ids without regard to routing prefixes and date stamps', () => {
    expect(sameModelId('alpha-large', 'alpha-large')).toBe(true);
    expect(sameModelId('provider-alpha/alpha-large', 'alpha-large')).toBe(true);
    expect(sameModelId('claude-haiku-4-5', 'claude-haiku-4-5-20251001')).toBe(true);
    expect(sameModelId('anthropic/claude-fable-5.2', 'claude-fable-5-2')).toBe(true);
    expect(sameModelId('alpha-large', 'alpha-small')).toBe(false);
    expect(sameModelId('alpha-large', null)).toBe(false);
  });

  it('says so when another model answered a turn, naming both', () => {
    const requested = { model: 'alpha-large', provider: 'provider-alpha' };
    expect(describeServedSwitch(requested, { model: 'beta-one', provider: 'provider-beta' }, BETA_ONE)).toEqual({
      kind: 'fallback-answered',
      requested,
      served: { model: 'beta-one', provider: 'provider-beta' },
      isFallback: true,
    });
    expect(describeServedSwitch(requested, { model: 'beta-two', provider: null }, BETA_ONE)).toMatchObject({ isFallback: false });
    expect(describeServedSwitch(requested, { model: 'provider-alpha/alpha-large', provider: null }, BETA_ONE)).toBeNull();
    expect(describeServedSwitch(null, { model: 'beta-one', provider: null }, BETA_ONE)).toBeNull();
    expect(describeServedSwitch(requested, null, BETA_ONE)).toBeNull();
  });

  it('treats the same model through another provider as a different choice', () => {
    const viaAlpha = { model: 'shared-large', provider: 'provider-alpha' };
    const viaBeta = { model: 'shared-large', provider: 'provider-beta' };
    expect(sameModelRoute(viaAlpha, viaBeta)).toBe(false);
    expect(sameModelRoute(viaAlpha, { model: 'shared-large', provider: 'Provider-Alpha' })).toBe(true);
    // An unknown provider is not held against the match.
    expect(sameModelRoute(viaAlpha, { model: 'shared-large', provider: null })).toBe(true);
    expect(sameModelRoute(viaAlpha, null)).toBe(false);

    // The fallback's provider answered: that is a switch, although the model id is the same.
    expect(describeServedSwitch(viaAlpha, viaBeta, viaBeta)).toEqual({
      kind: 'fallback-answered',
      requested: viaAlpha,
      served: viaBeta,
      isFallback: true,
    });
    // A provider named differently that is not the fallback's is not reported as a switch.
    expect(describeServedSwitch(viaAlpha, { model: 'shared-large', provider: 'provider-gamma' }, viaBeta)).toBeNull();
    expect(describeServedSwitch(viaAlpha, { model: 'shared-large', provider: null }, viaBeta)).toBeNull();
    // Another model answered, but not through the fallback's provider.
    expect(
      describeServedSwitch(viaAlpha, { model: 'beta-one', provider: 'provider-gamma' }, BETA_ONE),
    ).toMatchObject({ isFallback: false });
  });

  it('offers a fallback that is the same model through another provider', () => {
    const viaBeta = { provider: 'provider-beta', model: 'beta-one' };
    const s = settings({ global: { defaultModel: null, fallbackModel: viaBeta } });
    const fallback = resolveAgentFallback(s, alpha, localOptions, null);
    const base = { error: 'HTTP 429: quota exceeded', fallback, gatewayHasFallback: false };
    const requested = { model: 'beta-one', provider: 'provider-alpha' };
    expect(describeFailedTurn({ ...base, requested })).toEqual({ kind: 'turn-failed', requested, fallback: viaBeta });
    expect(describeFailedTurn({ ...base, requested: { model: 'beta-one', provider: 'provider-beta' } })).toBeNull();
  });

  it('recognises failures that are about the model, and only those', () => {
    for (const text of [
      'HTTP 429: rate limit exceeded',
      'Provider returned 503 Service Unavailable',
      'model_not_found: alpha-retired does not exist',
      'You exceeded your current quota',
      'The provider is overloaded',
      "No credentials found for this provider. Run the provider's sign-in command to sign in.",
    ]) {
      expect(isModelAvailabilityError(text), text).toBe(true);
    }
    for (const text of ['Tool terminal exited with code 1', 'Run was cancelled', '', null, undefined]) {
      expect(isModelAvailabilityError(text), String(text)).toBe(false);
    }
  });

  it('offers the fallback after a failed turn only when the gateway could not switch itself', () => {
    const s = settings({ global: { defaultModel: null, fallbackModel: BETA_ONE } });
    const fallback = resolveAgentFallback(s, alpha, localOptions, null);
    const requested = { model: 'alpha-large', provider: 'provider-alpha' };
    const base = { error: 'HTTP 429: rate limit exceeded', requested, fallback, gatewayHasFallback: false };
    expect(describeFailedTurn(base)).toEqual({ kind: 'turn-failed', requested, fallback: BETA_ONE });
    // The gateway had the fallback and tried it already.
    expect(describeFailedTurn({ ...base, gatewayHasFallback: true })).toBeNull();
    // Not a failure of the model.
    expect(describeFailedTurn({ ...base, error: 'Tool terminal exited with code 1' })).toBeNull();
    // The session already is on the fallback.
    expect(describeFailedTurn({ ...base, requested: { model: 'beta-one', provider: 'provider-beta' } })).toBeNull();
    // Nothing set in Iris.
    expect(describeFailedTurn({ ...base, fallback: resolveAgentFallback(settings(), alpha, localOptions, null) })).toBeNull();
  });
});
