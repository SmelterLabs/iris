import { describe, expect, it } from 'vitest';
import {
  isAgentAvailable,
  planNewSession,
  resolveProjectAgent,
  type NewSessionPlanInput,
} from './quickSession';
import { EMPTY_NEW_SESSION_DEFAULTS } from './sessionDefaults';
import type {
  AgentConfig,
  HostConfig,
  NewSessionDefaults,
  ProjectConfig,
  SessionSummary,
} from './types';

const hosts: HostConfig[] = [
  { id: 'host-local', name: 'Local', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
  { id: 'host-remote', name: 'Remote', baseUrl: 'http://10.0.0.2:8642', secretRef: 'iris:host:host-remote' },
];

function agent(id: string, over: Partial<AgentConfig> = {}): AgentConfig {
  return { id, hostId: 'host-local', profile: id, name: id, color: '#6366f1', defaultProject: null, ...over };
}

const DEMO = '/workspace/demo-app';
const DOCS = '/workspace/docs-site';

const agents: AgentConfig[] = [
  agent('agent-alpha'),
  agent('agent-beta', { hostId: 'host-remote' }),
  agent('agent-gamma', { hostId: 'host-remote' }),
  agent('agent-delta'),
];
const projects: ProjectConfig[] = [
  { id: 'demo-app', name: 'Demo App', path: DEMO },
  { id: 'docs-site', name: 'Docs Site', path: DOCS },
];

function defaults(patch: Partial<NewSessionDefaults> = {}): NewSessionDefaults {
  return { ...EMPTY_NEW_SESSION_DEFAULTS, ...patch };
}

type ProjectSession = Pick<
  SessionSummary,
  'agentId' | 'cwd' | 'gitRepoRoot' | 'projectName' | 'updatedAt' | 'localOnly'
>;

function session(agentId: string, updatedAt: number, over: Partial<ProjectSession> = {}): ProjectSession {
  return { agentId, cwd: DEMO, projectName: 'Demo App', updatedAt, ...over };
}

describe('resolveProjectAgent', () => {
  // Every rule below has an answer here, and each test removes the ones above the rule it checks.
  const everyRule = {
    projects: [{ ...projects[0], defaultAgentId: 'agent-alpha' }, projects[1]],
    agents: [agents[0], agent('agent-beta', { hostId: 'host-remote', defaultProject: DEMO }), agents[2], agents[3]],
    sessions: [session('agent-gamma', 300), session('agent-alpha', 100)],
    defaults: defaults({ agentId: 'agent-delta' }),
  };
  const resolve = (over: Partial<typeof everyRule> = {}, projectPath = DEMO) => {
    const setup = { ...everyRule, ...over };
    const found = resolveProjectAgent({
      projectPath,
      defaults: setup.defaults,
      roster: { hosts, agents: setup.agents, projects: setup.projects },
      sessions: setup.sessions,
    });
    return found ? `${found.agent.id} (${found.source})` : null;
  };

  it('uses the default agent set on the project first', () => {
    expect(resolve()).toBe('agent-alpha (project-default)');
  });

  it('then the agent whose default project is this project', () => {
    expect(resolve({ projects })).toBe('agent-beta (home-project)');
    // The folder is compared the way projects are, so spelling differences do not matter.
    const spelled = [agents[0], agent('agent-beta', { defaultProject: 'C:\\Workspace\\Demo-App\\' })];
    expect(
      resolveProjectAgent({
        projectPath: 'c:/workspace/demo-app',
        defaults: defaults(),
        roster: { hosts, agents: spelled, projects: [] },
        sessions: [],
      })?.agent.id,
    ).toBe('agent-beta');
  });

  it('then the agent of the most recent session in the project', () => {
    expect(resolve({ projects, agents })).toBe('agent-gamma (recent-session)');
  });

  it('then the default agent for new sessions', () => {
    expect(resolve({ projects, agents, sessions: [] })).toBe('agent-delta (global-default)');
    // The first agent on the default host counts, as it does everywhere else.
    expect(
      resolve({ projects, agents, sessions: [], defaults: defaults({ hostId: 'host-remote' }) }),
    ).toBe('agent-beta (global-default)');
  });

  it('finds no agent when no rule names one', () => {
    expect(resolve({ projects, agents, sessions: [], defaults: defaults() })).toBeNull();
  });

  it('skips a project default that names a removed agent', () => {
    const stale = [{ ...projects[0], defaultAgentId: 'agent-removed' }, projects[1]];
    expect(resolve({ projects: stale })).toBe('agent-beta (home-project)');
  });

  it('does not let several agents with the same default project decide', () => {
    const twoAtHome = [
      agent('agent-alpha', { defaultProject: DEMO }),
      agent('agent-beta', { defaultProject: DEMO }),
      agents[2],
      agents[3],
    ];
    expect(resolve({ projects, agents: twoAtHome })).toBe('agent-gamma (recent-session)');
    expect(resolve({ projects, agents: twoAtHome, sessions: [], defaults: defaults() })).toBeNull();
  });

  it('only counts sessions of this project, and never an unsent new session', () => {
    const sessions = [
      session('agent-gamma', 900, { cwd: DOCS, projectName: 'Docs Site' }),
      session('agent-beta', 800, { localOnly: true }),
      session('agent-removed', 700),
      session('agent-alpha', 200, { cwd: `${DEMO}/packages/core` }),
      session('agent-delta', 100, { cwd: null, gitRepoRoot: DEMO }),
    ];
    expect(resolve({ projects, agents, sessions, defaults: defaults() })).toBe('agent-alpha (recent-session)');
    // A session with no recorded folder belongs to the project it is listed under.
    const listed = [session('agent-gamma', 50, { cwd: null, projectName: 'demo app' })];
    expect(resolve({ projects, agents, sessions: listed, defaults: defaults() })).toBe(
      'agent-gamma (recent-session)',
    );
  });

  it('keeps a nested project apart from the project around it', () => {
    const nested: ProjectConfig[] = [...projects, { id: 'core', name: 'Core', path: `${DEMO}/packages/core` }];
    const sessions = [session('agent-gamma', 900, { cwd: `${DEMO}/packages/core/src` }), session('agent-alpha', 100)];
    expect(resolve({ projects: nested, agents, sessions, defaults: defaults() })).toBe(
      'agent-alpha (recent-session)',
    );
    expect(resolve({ projects: nested, agents, sessions, defaults: defaults() }, `${DEMO}/packages/core`)).toBe(
      'agent-gamma (recent-session)',
    );
  });

  it('works for a folder that is not a configured project', () => {
    const sessions = [session('agent-beta', 10, { cwd: '/workspace/scratch/notes', projectName: 'scratch' })];
    expect(
      resolveProjectAgent({
        projectPath: '/workspace/scratch',
        projectName: 'scratch',
        defaults: defaults(),
        roster: { hosts, agents, projects },
        sessions,
      })?.agent.id,
    ).toBe('agent-beta');
  });
});

describe('isAgentAvailable', () => {
  const state = {
    hosts,
    hostHealth: [
      { hostId: 'host-local', online: true },
      { hostId: 'host-remote', online: false },
    ],
    fetchErrors: [{ agentId: 'agent-delta' }],
  };

  it('needs a configured host that was online and an agent that answered', () => {
    expect(isAgentAvailable(agent('agent-alpha'), state)).toBe(true);
    expect(isAgentAvailable(agent('agent-beta', { hostId: 'host-remote' }), state)).toBe(false);
    expect(isAgentAvailable(agent('agent-delta'), state)).toBe(false);
    expect(isAgentAvailable(agent('agent-alpha', { hostId: 'host-removed' }), state)).toBe(false);
  });

  it('treats a host that was not checked yet as available', () => {
    expect(isAgentAvailable(agent('agent-beta', { hostId: 'host-remote' }), { ...state, hostHealth: [] })).toBe(true);
  });
});

describe('planNewSession', () => {
  const homeAgents = [agent('agent-alpha', { defaultProject: DEMO }), ...agents.slice(1)];
  const plan = (over: Partial<NewSessionPlanInput> = {}) =>
    planNewSession({
      trigger: null,
      inView: null,
      defaults: defaults(),
      roster: { hosts, agents: homeAgents, projects },
      sessions: [],
      isAgentAvailable: () => true,
      ...over,
    });

  it('starts at once from a project with that project and its agent', () => {
    expect(plan({ trigger: { projectPath: DEMO } })).toEqual({
      kind: 'create',
      agentId: 'agent-alpha',
      cwd: DEMO,
      agentSource: 'home-project',
    });
  });

  it('uses the project of the session in view for the shortcut and the New button', () => {
    const inView = { agentId: 'agent-gamma', projectPath: DOCS, projectName: 'Docs Site' };
    const sessions = [session('agent-gamma', 10, { cwd: DOCS, projectName: 'Docs Site' })];
    expect(plan({ inView, sessions })).toMatchObject({ kind: 'create', agentId: 'agent-gamma', cwd: DOCS });
    // The project's own agent wins over the agent of the session that happens to be open.
    const withDefault = [projects[0], { ...projects[1], defaultAgentId: 'agent-beta' }];
    expect(
      plan({ inView, sessions, roster: { hosts, agents: homeAgents, projects: withDefault } }),
    ).toMatchObject({ kind: 'create', agentId: 'agent-beta', agentSource: 'project-default' });
  });

  it('lets the project the action was taken on win over the project in view', () => {
    const inView = { agentId: 'agent-gamma', projectPath: DOCS };
    expect(plan({ trigger: { projectPath: DEMO }, inView })).toMatchObject({ agentId: 'agent-alpha', cwd: DEMO });
  });

  it('keeps an agent named by the action, and only borrows the project in view for that agent', () => {
    const inView = { agentId: 'agent-gamma', projectPath: DOCS };
    expect(plan({ trigger: { agentId: 'agent-gamma' }, inView })).toEqual({
      kind: 'create',
      agentId: 'agent-gamma',
      cwd: DOCS,
      agentSource: 'explicit',
    });
    // Another agent: its own default folder, not the folder of the session in view.
    expect(plan({ trigger: { agentId: 'agent-alpha' }, inView })).toMatchObject({ agentId: 'agent-alpha', cwd: DEMO });
    expect(plan({ trigger: { agentId: 'agent-beta' }, inView })).toMatchObject({ agentId: 'agent-beta', cwd: undefined });
    expect(plan({ trigger: { agentId: 'agent-beta', projectPath: DEMO } })).toMatchObject({
      agentId: 'agent-beta',
      cwd: DEMO,
    });
  });

  it('does not borrow the project in view for an action on sessions without a project', () => {
    const inView = { agentId: 'agent-gamma', projectPath: DOCS };
    expect(
      plan({ trigger: { noProject: true }, inView, defaults: defaults({ agentId: 'agent-beta' }) }),
    ).toMatchObject({ kind: 'create', agentId: 'agent-beta', cwd: undefined });
  });

  describe('falling back to the dialog', () => {
    it('opens it with the project filled in when no agent can be worked out', () => {
      expect(plan({ trigger: { projectPath: DOCS } })).toEqual({
        kind: 'dialog',
        reason: 'no-agent',
        preset: { projectPath: DOCS, projectInferred: false },
      });
    });

    it('opens it with agent and project filled in when the agent or its host is unavailable', () => {
      expect(plan({ trigger: { projectPath: DEMO }, isAgentAvailable: () => false })).toEqual({
        kind: 'dialog',
        reason: 'agent-unavailable',
        preset: { agentId: 'agent-alpha', projectPath: DEMO, projectInferred: false },
      });
    });

    it('opens it empty when nothing is in view and no default agent is set', () => {
      expect(plan()).toEqual({ kind: 'dialog', reason: 'no-agent', preset: {} });
    });

    it('opens it when a saved default names something that was removed', () => {
      expect(plan({ defaults: defaults({ agentId: 'agent-removed' }) })).toMatchObject({
        kind: 'dialog',
        reason: 'no-agent',
      });
      expect(plan({ defaults: defaults({ agentId: 'agent-beta', projectId: 'project-removed' }) })).toEqual({
        kind: 'dialog',
        reason: 'defaults-incomplete',
        preset: { agentId: 'agent-beta' },
      });
    });

    it('carries the inferred mark of the project in view into the dialog', () => {
      const inView = { agentId: 'agent-alpha', projectPath: DEMO, projectInferred: true };
      expect(plan({ inView, withOptions: true })).toEqual({
        kind: 'dialog',
        reason: 'requested',
        preset: { agentId: 'agent-alpha', projectPath: DEMO, projectInferred: true },
      });
    });
  });

  describe('with no project context', () => {
    it('uses the saved defaults when they resolve', () => {
      expect(plan({ defaults: defaults({ agentId: 'agent-beta', projectId: 'docs-site' }) })).toEqual({
        kind: 'create',
        agentId: 'agent-beta',
        cwd: DOCS,
        agentSource: 'global-default',
      });
      // No default project: the agent's own default folder, or none.
      expect(plan({ defaults: defaults({ agentId: 'agent-alpha' }) })).toMatchObject({ kind: 'create', cwd: DEMO });
      expect(plan({ defaults: defaults({ hostId: 'host-remote' }) })).toMatchObject({
        kind: 'create',
        agentId: 'agent-beta',
        cwd: undefined,
      });
    });

    it('treats a session in view without a project as no context', () => {
      const inView = { agentId: 'agent-gamma', projectPath: null };
      expect(plan({ inView })).toMatchObject({ kind: 'dialog', reason: 'no-agent' });
      expect(plan({ inView, defaults: defaults({ agentId: 'agent-beta' }) })).toMatchObject({
        kind: 'create',
        agentId: 'agent-beta',
      });
    });
  });

  describe('asking for the dialog', () => {
    it('opens it pre-filled for "New session with options", even when everything resolves', () => {
      expect(plan({ trigger: { projectPath: DEMO }, withOptions: true })).toEqual({
        kind: 'dialog',
        reason: 'requested',
        preset: { agentId: 'agent-alpha', projectPath: DEMO, projectInferred: false },
      });
    });

    it('opens it every time while "Always ask" is on', () => {
      const always = defaults({ alwaysAsk: true, agentId: 'agent-beta', projectId: 'docs-site' });
      expect(plan({ trigger: { projectPath: DEMO }, defaults: always })).toEqual({
        kind: 'dialog',
        reason: 'always-ask',
        preset: { agentId: 'agent-alpha', projectPath: DEMO, projectInferred: false },
      });
      expect(plan({ defaults: always })).toMatchObject({
        kind: 'dialog',
        reason: 'always-ask',
        preset: { agentId: 'agent-beta', projectPath: DOCS },
      });
      expect(plan({ trigger: { agentId: 'agent-gamma' }, defaults: always })).toMatchObject({ kind: 'dialog' });
    });

    it('starts at once again when "Always ask" is off', () => {
      const off = defaults({ alwaysAsk: false, agentId: 'agent-beta' });
      expect(plan({ trigger: { projectPath: DEMO }, defaults: off }).kind).toBe('create');
      expect(plan({ defaults: off }).kind).toBe('create');
    });
  });
});
