import { describe, expect, it } from 'vitest';
import {
  EMPTY_NEW_SESSION_DEFAULTS,
  START_WITH_AGENT_AUTO,
  applyStartWithAgentChoice,
  describeNewSessionDefaults,
  describeStartWithAgent,
  modelSelectValue,
  moveFavorite,
  parseModelSelectValue,
  parseNewSessionDefaults,
  removeFavoriteAt,
  resolveDefaultAgent,
  resolveNewSessionPrefill,
  startWithAgentAgentValue,
  startWithAgentHostValue,
  withDefaultHost,
} from './sessionDefaults';
import type {
  AgentConfig,
  HostConfig,
  ModelOptionsResponse,
  NewSessionDefaults,
  ProjectConfig,
} from './types';

const hosts: HostConfig[] = [
  { id: 'host-local', name: 'Local', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
  { id: 'host-remote', name: 'Remote', baseUrl: 'http://10.0.0.2:8642', secretRef: 'iris:host:host-remote' },
];
const agents: AgentConfig[] = [
  { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: '/workspace/demo-app' },
  { id: 'agent-beta', hostId: 'host-remote', profile: 'beta', name: 'Beta', color: '#10b981', defaultProject: null },
  { id: 'agent-gamma', hostId: 'host-remote', profile: 'gamma', name: 'Gamma', color: '#f59e0b', defaultProject: null },
];
const projects: ProjectConfig[] = [
  { id: 'demo-app', name: 'Demo App', path: '/workspace/demo-app' },
  { id: 'docs-site', name: 'Docs Site', path: '/workspace/docs-site' },
];
const roster = { hosts, agents, projects };

const options: ModelOptionsResponse = {
  model: 'alpha-large',
  provider: 'provider-alpha',
  providers: [
    {
      slug: 'provider-alpha',
      name: 'Provider Alpha',
      isCurrent: true,
      isUserDefined: false,
      authenticated: true,
      models: ['alpha-large', 'alpha-small'],
      featuredModels: ['alpha-large'],
    },
  ],
};

function defaults(patch: Partial<NewSessionDefaults>): NewSessionDefaults {
  return { ...EMPTY_NEW_SESSION_DEFAULTS, ...patch };
}

describe('parseNewSessionDefaults', () => {
  it('returns empty defaults for missing or malformed input', () => {
    expect(parseNewSessionDefaults(undefined)).toEqual(EMPTY_NEW_SESSION_DEFAULTS);
    expect(parseNewSessionDefaults('nope')).toEqual(EMPTY_NEW_SESSION_DEFAULTS);
    expect(parseNewSessionDefaults({ hostId: 3, agentId: '  ', model: { provider: 'p' } })).toEqual(
      EMPTY_NEW_SESSION_DEFAULTS,
    );
  });

  it('keeps well-formed values and leaves out the model, which moved to the Agents settings', () => {
    expect(
      parseNewSessionDefaults({
        hostId: 'host-local',
        agentId: ' agent-alpha ',
        projectId: 'demo-app',
        model: { provider: 'provider-alpha', model: 'alpha-large', extra: 1 },
      }),
    ).toEqual({
      hostId: 'host-local',
      agentId: 'agent-alpha',
      projectId: 'demo-app',
      autoName: true,
      namingModel: null,
    });
  });

  it('reads the naming settings, with auto-naming on unless switched off', () => {
    expect(parseNewSessionDefaults({}).autoName).toBe(true);
    expect(parseNewSessionDefaults({ autoName: 'no' }).autoName).toBe(true);
    const off = parseNewSessionDefaults({
      autoName: false,
      namingModel: { provider: 'provider-alpha', model: 'alpha-mini', extra: 1 },
    });
    expect(off.autoName).toBe(false);
    expect(off.namingModel).toEqual({ provider: 'provider-alpha', model: 'alpha-mini' });
    expect(parseNewSessionDefaults({ namingModel: { provider: 'p' } }).namingModel).toBeNull();
  });
});

describe('resolveDefaultAgent', () => {
  it('prefers the default agent, then the first agent on the default host', () => {
    expect(resolveDefaultAgent(defaults({ agentId: 'agent-gamma' }), roster)?.id).toBe('agent-gamma');
    expect(resolveDefaultAgent(defaults({ hostId: 'host-remote' }), roster)?.id).toBe('agent-beta');
    expect(
      resolveDefaultAgent(defaults({ hostId: 'host-remote', agentId: 'agent-removed' }), roster)?.id,
    ).toBe('agent-beta');
  });

  it('resolves to nothing when the default is unset or gone', () => {
    expect(resolveDefaultAgent(EMPTY_NEW_SESSION_DEFAULTS, roster)).toBeNull();
    expect(resolveDefaultAgent(defaults({ agentId: 'agent-removed' }), roster)).toBeNull();
    expect(resolveDefaultAgent(defaults({ hostId: 'host-removed' }), roster)).toBeNull();
    expect(
      resolveDefaultAgent(defaults({ hostId: 'host-local' }), { hosts, agents: agents.slice(1) }),
    ).toBeNull();
  });
});

describe('resolveNewSessionPrefill', () => {
  const inView = { agentId: 'agent-beta', projectPath: '/workspace/docs-site' };

  it('behaves as before when no defaults are set', () => {
    expect(
      resolveNewSessionPrefill({ preset: null, defaults: EMPTY_NEW_SESSION_DEFAULTS, roster, inView }),
    ).toEqual({ agentId: 'agent-beta', projectPath: '/workspace/docs-site', projectExplicit: true });
    expect(
      resolveNewSessionPrefill({
        preset: null,
        defaults: EMPTY_NEW_SESSION_DEFAULTS,
        roster,
        inView: { ...inView, projectInferred: true },
      }),
    ).toEqual({ agentId: 'agent-beta', projectPath: '/workspace/docs-site', projectExplicit: false });
    expect(
      resolveNewSessionPrefill({ preset: null, defaults: EMPTY_NEW_SESSION_DEFAULTS, roster, inView: null }),
    ).toEqual({ agentId: 'agent-alpha', projectPath: null, projectExplicit: false });
    // An agent preset for another agent drops the project in view.
    expect(
      resolveNewSessionPrefill({
        preset: { agentId: 'agent-alpha' },
        defaults: EMPTY_NEW_SESSION_DEFAULTS,
        roster,
        inView,
      }),
    ).toEqual({ agentId: 'agent-alpha', projectPath: null, projectExplicit: false });
  });

  it('uses the saved defaults ahead of the session in view', () => {
    expect(
      resolveNewSessionPrefill({
        preset: null,
        defaults: defaults({ agentId: 'agent-gamma', projectId: 'demo-app' }),
        roster,
        inView,
      }),
    ).toEqual({ agentId: 'agent-gamma', projectPath: '/workspace/demo-app', projectExplicit: true });
  });

  it('does not carry the project in view over to a different default agent', () => {
    expect(
      resolveNewSessionPrefill({ preset: null, defaults: defaults({ agentId: 'agent-alpha' }), roster, inView }),
    ).toEqual({ agentId: 'agent-alpha', projectPath: null, projectExplicit: false });
  });

  it('lets the context of the click win over the defaults', () => {
    expect(
      resolveNewSessionPrefill({
        preset: { agentId: 'agent-beta', projectPath: '/workspace/docs-site' },
        defaults: defaults({ agentId: 'agent-alpha', projectId: 'demo-app' }),
        roster,
        inView: null,
      }),
    ).toEqual({ agentId: 'agent-beta', projectPath: '/workspace/docs-site', projectExplicit: true });
    // A preset with only a project keeps the default agent.
    expect(
      resolveNewSessionPrefill({
        preset: { projectPath: '/workspace/docs-site' },
        defaults: defaults({ agentId: 'agent-gamma' }),
        roster,
        inView,
      }),
    ).toEqual({ agentId: 'agent-gamma', projectPath: '/workspace/docs-site', projectExplicit: true });
    // An inferred preset (e.g. /new from an inferred session) stays non-explicit so switching agents updates it.
    expect(
      resolveNewSessionPrefill({
        preset: { agentId: 'agent-alpha', projectPath: '/workspace/demo-app', projectInferred: true },
        defaults: EMPTY_NEW_SESSION_DEFAULTS,
        roster,
        inView: null,
      }),
    ).toEqual({ agentId: 'agent-alpha', projectPath: '/workspace/demo-app', projectExplicit: false });
  });

  it('falls back silently when a default no longer exists', () => {
    expect(
      resolveNewSessionPrefill({
        preset: null,
        defaults: defaults({ hostId: 'host-removed', agentId: 'agent-removed', projectId: 'project-removed' }),
        roster,
        inView,
      }),
    ).toEqual({ agentId: 'agent-beta', projectPath: '/workspace/docs-site', projectExplicit: true });
  });

  it('copes with an empty roster', () => {
    expect(
      resolveNewSessionPrefill({
        preset: null,
        defaults: defaults({ agentId: 'agent-alpha' }),
        roster: { hosts: [], agents: [], projects: [] },
        inView: null,
      }),
    ).toEqual({ agentId: null, projectPath: null, projectExplicit: false });
  });
});

describe('model select value', () => {
  it('round-trips through a select value, including model ids that contain colons', () => {
    const model = { provider: 'provider-alpha', model: 'family::variant:latest' };
    expect(parseModelSelectValue(modelSelectValue(model))).toEqual(model);
    expect(parseModelSelectValue('')).toBeNull();
    expect(parseModelSelectValue('provider-alpha::')).toBeNull();
  });
});

describe('describeNewSessionDefaults', () => {
  it('reports unset, present and missing values', () => {
    expect(describeNewSessionDefaults(EMPTY_NEW_SESSION_DEFAULTS, roster)).toEqual({
      host: 'unset',
      agent: 'unset',
      project: 'unset',
    });
    expect(
      describeNewSessionDefaults(
        defaults({ hostId: 'host-local', agentId: 'agent-removed', projectId: 'docs-site' }),
        roster,
      ),
    ).toEqual({ host: 'ok', agent: 'missing', project: 'ok' });
  });
});

describe('withDefaultHost', () => {
  it('clears a default agent that lives on another host', () => {
    const start = defaults({ hostId: 'host-local', agentId: 'agent-alpha' });
    expect(withDefaultHost(start, 'host-remote', agents)).toEqual(
      defaults({ hostId: 'host-remote', agentId: null }),
    );
  });

  it('keeps the agent when it is on the new host or the host is cleared', () => {
    const start = defaults({ agentId: 'agent-beta' });
    expect(withDefaultHost(start, 'host-remote', agents).agentId).toBe('agent-beta');
    expect(withDefaultHost(defaults({ hostId: 'host-remote', agentId: 'agent-beta' }), null, agents)).toEqual(
      defaults({ agentId: 'agent-beta' }),
    );
  });
});

describe('favorites editing', () => {
  const favs = [
    { provider: 'provider-alpha', model: 'alpha-large' },
    { provider: 'provider-alpha', model: 'alpha-small' },
    { provider: 'provider-beta', model: 'beta-one' },
  ];

  it('moves a favorite up or down and leaves the input untouched', () => {
    expect(moveFavorite(favs, 2, -1).map((f) => f.model)).toEqual(['alpha-large', 'beta-one', 'alpha-small']);
    expect(moveFavorite(favs, 0, 1).map((f) => f.model)).toEqual(['alpha-small', 'alpha-large', 'beta-one']);
    expect(favs.map((f) => f.model)).toEqual(['alpha-large', 'alpha-small', 'beta-one']);
  });

  it('ignores moves past either end', () => {
    expect(moveFavorite(favs, 0, -1)).toBe(favs);
    expect(moveFavorite(favs, 2, 1)).toBe(favs);
    expect(moveFavorite(favs, 5, -1)).toBe(favs);
  });

  it('removes by position', () => {
    expect(removeFavoriteAt(favs, 1).map((f) => f.model)).toEqual(['alpha-large', 'beta-one']);
    expect(removeFavoriteAt(favs, 9)).toBe(favs);
  });
});

describe('joined Start with agent choice', () => {
  const hostEmpty: HostConfig = {
    id: 'host-empty',
    name: 'Empty Gateway',
    baseUrl: 'http://10.0.0.3:8642',
    secretRef: 'iris:host:host-empty',
  };
  const extendedRoster = { hosts: [...hosts, hostEmpty], agents };

  it('reads every saved combination of hostId and agentId accurately', () => {
    expect(describeStartWithAgent(EMPTY_NEW_SESSION_DEFAULTS, extendedRoster)).toEqual({
      value: START_WITH_AGENT_AUTO,
      kind: 'auto',
      missingId: null,
      host: null,
      agent: null,
    });

    expect(describeStartWithAgent(defaults({ hostId: 'host-remote' }), extendedRoster)).toMatchObject({
      value: startWithAgentHostValue('host-remote'),
      kind: 'host',
      missingId: null,
      host: hosts[1],
      agent: null,
    });

    expect(describeStartWithAgent(defaults({ hostId: 'host-empty' }), extendedRoster)).toMatchObject({
      value: startWithAgentHostValue('host-empty'),
      kind: 'empty-host',
      missingId: null,
      host: hostEmpty,
      agent: null,
    });

    // Specific agent with matching host, null host, or even a stale/different host all resolve to that agent.
    for (const saved of [
      defaults({ hostId: 'host-remote', agentId: 'agent-gamma' }),
      defaults({ hostId: null, agentId: 'agent-gamma' }),
      defaults({ hostId: 'host-local', agentId: 'agent-gamma' }),
      defaults({ hostId: 'host-removed', agentId: 'agent-gamma' }),
    ]) {
      expect(describeStartWithAgent(saved, extendedRoster)).toMatchObject({
        value: startWithAgentAgentValue('agent-gamma'),
        kind: 'agent',
        missingId: null,
        host: hosts[1],
        agent: agents[2],
      });
    }

    // Removed agent with a valid host reports missing-agent and keeps the fallback host.
    expect(
      describeStartWithAgent(defaults({ hostId: 'host-remote', agentId: 'agent-removed' }), extendedRoster),
    ).toMatchObject({
      value: 'missing-agent:agent-removed',
      kind: 'missing-agent',
      missingId: 'agent-removed',
      host: hosts[1],
      agent: null,
    });

    // Removed agent with null or removed host reports missing-agent with null host.
    expect(
      describeStartWithAgent(defaults({ hostId: null, agentId: 'agent-removed' }), extendedRoster),
    ).toMatchObject({
      value: 'missing-agent:agent-removed',
      kind: 'missing-agent',
      missingId: 'agent-removed',
      host: null,
      agent: null,
    });

    // Removed host with no agent reports missing-host.
    expect(
      describeStartWithAgent(defaults({ hostId: 'host-removed', agentId: null }), extendedRoster),
    ).toMatchObject({
      value: 'missing-host:host-removed',
      kind: 'missing-host',
      missingId: 'host-removed',
      host: null,
      agent: null,
    });
  });

  it('writes existing hostId and agentId fields and round-trips every choice', () => {
    const base = defaults({ projectId: 'demo-app', autoName: false });

    const auto = applyStartWithAgentChoice(
      defaults({ ...base, hostId: 'host-remote', agentId: 'agent-gamma' }),
      START_WITH_AGENT_AUTO,
      agents,
    );
    expect(auto).toEqual({ ...base, hostId: null, agentId: null });
    expect(describeStartWithAgent(auto, extendedRoster).kind).toBe('auto');
    expect(resolveDefaultAgent(auto, extendedRoster)).toBeNull();

    const firstOnRemote = applyStartWithAgentChoice(
      base,
      startWithAgentHostValue('host-remote'),
      agents,
    );
    expect(firstOnRemote).toEqual({ ...base, hostId: 'host-remote', agentId: null });
    expect(describeStartWithAgent(firstOnRemote, extendedRoster).value).toBe('host:host-remote');
    expect(resolveDefaultAgent(firstOnRemote, extendedRoster)?.id).toBe('agent-beta');

    const firstOnEmpty = applyStartWithAgentChoice(
      base,
      startWithAgentHostValue('host-empty'),
      agents,
    );
    expect(firstOnEmpty).toEqual({ ...base, hostId: 'host-empty', agentId: null });
    expect(describeStartWithAgent(firstOnEmpty, extendedRoster).kind).toBe('empty-host');
    expect(resolveDefaultAgent(firstOnEmpty, extendedRoster)).toBeNull();

    const specific = applyStartWithAgentChoice(
      base,
      startWithAgentAgentValue('agent-gamma'),
      agents,
    );
    expect(specific).toEqual({ ...base, hostId: 'host-remote', agentId: 'agent-gamma' });
    expect(describeStartWithAgent(specific, extendedRoster).value).toBe('agent:agent-gamma');
    expect(resolveDefaultAgent(specific, extendedRoster)?.id).toBe('agent-gamma');
  });
});
