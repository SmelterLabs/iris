import { describe, expect, it } from 'vitest';
import {
  planNewSession,
  sessionProjectPath,
  resolveProjectAgent,
  type NewSessionPlanInput,
} from './quickSession';
import { EMPTY_NEW_SESSION_DEFAULTS } from './sessionDefaults';
import { startPendingSession } from './sessionSetup';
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

  it('applies the rules of the project a subfolder belongs to', () => {
    expect(resolve({}, `${DEMO}/src`)).toBe('agent-alpha (project-default)');
    expect(resolve({ projects }, `${DEMO}/src/lib`)).toBe('agent-beta (home-project)');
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

describe('planNewSession', () => {
  const homeAgents = [agent('agent-alpha', { defaultProject: DEMO }), ...agents.slice(1)];
  const plan = (over: Partial<NewSessionPlanInput> = {}) =>
    planNewSession({
      trigger: null,
      inView: null,
      defaults: defaults(),
      roster: { hosts, agents: homeAgents, projects },
      sessions: [],
      ...over,
    });
  const created = (over: Partial<NewSessionPlanInput> = {}) => {
    const result = plan(over);
    if (result.kind !== 'create') throw new Error(`expected a new session, got ${result.kind}`);
    return { ...result.prefill, agentSource: result.agentSource };
  };

  it('starts from a project with that project and its agent', () => {
    expect(plan({ trigger: { projectPath: DEMO } })).toEqual({
      kind: 'create',
      prefill: { agentId: 'agent-alpha', projectPath: DEMO, projectExplicit: true },
      agentSource: 'home-project',
    });
  });

  it('uses the project of the session in view for the shortcut and the New button', () => {
    const inView = { agentId: 'agent-gamma', projectPath: DOCS, projectName: 'Docs Site' };
    const sessions = [session('agent-gamma', 10, { cwd: DOCS, projectName: 'Docs Site' })];
    expect(created({ inView, sessions })).toMatchObject({ agentId: 'agent-gamma', projectPath: DOCS });
    // The project's own agent wins over the agent of the session that happens to be open.
    const withDefault = [projects[0], { ...projects[1], defaultAgentId: 'agent-beta' }];
    expect(created({ inView, sessions, roster: { hosts, agents: homeAgents, projects: withDefault } })).toMatchObject({
      agentId: 'agent-beta',
      agentSource: 'project-default',
    });
    // It also wins over a saved default project.
    expect(created({ inView, sessions, defaults: defaults({ projectId: 'demo-app' }) }).projectPath).toBe(DOCS);
  });

  it('lets the project the action was taken on win over the project in view', () => {
    const inView = { agentId: 'agent-gamma', projectPath: DOCS };
    expect(created({ trigger: { projectPath: DEMO }, inView })).toMatchObject({
      agentId: 'agent-alpha',
      projectPath: DEMO,
    });
  });

  it('keeps an agent named by the action, and only borrows the project in view for that agent', () => {
    const inView = { agentId: 'agent-gamma', projectPath: DOCS };
    expect(created({ trigger: { agentId: 'agent-gamma' }, inView })).toEqual({
      agentId: 'agent-gamma',
      projectPath: DOCS,
      projectExplicit: true,
      agentSource: 'explicit',
    });
    // Another agent: no folder is named, so the session follows that agent's default folder.
    expect(created({ trigger: { agentId: 'agent-beta' }, inView })).toMatchObject({
      agentId: 'agent-beta',
      projectPath: null,
      projectExplicit: false,
    });
    expect(created({ trigger: { agentId: 'agent-beta', projectPath: DEMO } })).toMatchObject({
      agentId: 'agent-beta',
      projectPath: DEMO,
    });
  });

  it('never lets the agent filter decide the agent of a project', () => {
    const withDefault = [{ ...projects[0], defaultAgentId: 'agent-gamma' }, projects[1]];
    const roster = { hosts, agents: homeAgents, projects: withDefault };
    // The project's "+", and New while one of its sessions is in view.
    expect(created({ trigger: { preferredAgentId: 'agent-beta', projectPath: DEMO }, roster })).toMatchObject({
      agentId: 'agent-gamma',
      agentSource: 'project-default',
    });
    const inView = { agentId: 'agent-beta', projectPath: DEMO };
    expect(created({ trigger: { preferredAgentId: 'agent-beta' }, inView, roster })).toMatchObject({
      agentId: 'agent-gamma',
      projectPath: DEMO,
    });
    // Without a project the filter stands in for the default agent.
    expect(
      created({ trigger: { preferredAgentId: 'agent-beta' }, defaults: defaults({ agentId: 'agent-delta' }) }),
    ).toMatchObject({ agentId: 'agent-beta', agentSource: 'explicit' });
    // And it is the starting point when no rule names an agent for the project.
    expect(created({ trigger: { preferredAgentId: 'agent-beta', projectPath: DOCS } })).toEqual({
      agentId: 'agent-beta',
      projectPath: DOCS,
      projectExplicit: true,
      agentSource: 'fallback',
    });
  });

  it('treats a session in a subfolder as a session of its project', () => {
    const withDefault = [{ ...projects[0], defaultAgentId: 'agent-gamma' }, projects[1]];
    const inView = { agentId: 'agent-beta', projectPath: `${DEMO}/src` };
    const sessions = [session('agent-beta', 900, { cwd: `${DEMO}/src` })];
    expect(
      created({ inView, sessions, roster: { hosts, agents, projects: withDefault }, defaults: defaults({ agentId: 'agent-beta' }) }),
    ).toEqual({ agentId: 'agent-gamma', projectPath: DEMO, projectExplicit: true, agentSource: 'project-default' });
    // A folder outside every configured project is used as it is.
    expect(
      created({ inView: { agentId: 'agent-beta', projectPath: '/workspace/scratch/notes' }, defaults: defaults({ agentId: 'agent-beta' }) })
        .projectPath,
    ).toBe('/workspace/scratch/notes');
  });

  it('keeps a folder that is only an agent default following the agent', () => {
    const inView = { agentId: 'agent-alpha', projectPath: DEMO, projectInferred: true };
    expect(created({ inView })).toMatchObject({ projectPath: DEMO, projectExplicit: false });
  });

  it('stays in the project when its rules pick another agent than the one it was inferred from', () => {
    // The chat's folder is only agent-alpha's default; the project's own agent has another home.
    const roster = {
      hosts,
      agents: [homeAgents[0], agent('agent-beta', { defaultProject: DOCS }), ...agents.slice(2)],
      projects: [{ ...projects[0], defaultAgentId: 'agent-beta' }, projects[1]],
    };
    const result = plan({ inView: { agentId: 'agent-alpha', projectPath: DEMO, projectInferred: true }, roster });
    if (result.kind !== 'create') throw new Error('expected a new session');
    const pending = startPendingSession(result.prefill, roster.agents, { id: 'pending-a', createdAt: 1 });
    expect(pending).toMatchObject({ agentId: 'agent-beta', request: { cwd: DEMO }, folderAuto: false });
  });

  it('keeps the exact folder when the other agent has a home that differs only in spelling', () => {
    // On a case-sensitive host these are two folders.
    const upper = '/workspace/Demo';
    const roster = {
      hosts,
      agents: [agent('agent-alpha', { defaultProject: upper }), agent('agent-beta', { defaultProject: '/workspace/demo' })],
      projects: [{ id: 'demo', name: 'Demo', path: upper, defaultAgentId: 'agent-beta' }],
    };
    const result = plan({ inView: { agentId: 'agent-alpha', projectPath: upper, projectInferred: true }, roster });
    if (result.kind !== 'create') throw new Error('expected a new session');
    const pending = startPendingSession(result.prefill, roster.agents, { id: 'pending-a', createdAt: 1 });
    expect(pending).toMatchObject({ agentId: 'agent-beta', request: { cwd: upper }, folderAuto: false });
  });

  it('means the same project as the sidebar group a chat is listed in', () => {
    // A repository root and a folder nested in it are separate projects with different agents.
    const nested: ProjectConfig[] = [
      { ...projects[0], defaultAgentId: 'agent-gamma' },
      { id: 'core', name: 'Core', path: `${DEMO}/packages/core`, defaultAgentId: 'agent-delta' },
    ];
    const chat = { agentId: 'agent-beta', cwd: `${DEMO}/packages/core/src`, gitRepoRoot: DEMO, projectName: 'Core' };
    // The sidebar lists the chat under the configured nested project, so New from it is for Core.
    const projectPath = sessionProjectPath(chat, nested, agents);
    expect(projectPath).toBe(`${DEMO}/packages/core/src`);
    expect(created({ inView: { agentId: chat.agentId, projectPath }, roster: { hosts, agents, projects: nested } })).toMatchObject({
      agentId: 'agent-delta',
      projectPath: `${DEMO}/packages/core`,
    });
    // An unconfigured subfolder inside an unconfigured repo still uses gitRepoRoot.
    expect(
      sessionProjectPath(
        { agentId: 'agent-beta', cwd: '/workspace/ad-hoc/packages/web', gitRepoRoot: '/workspace/ad-hoc', projectName: 'ad-hoc' },
        nested,
        agents,
      ),
    ).toBe('/workspace/ad-hoc');
    expect(sessionProjectPath({ ...chat, gitRepoRoot: null }, nested, agents)).toBe(`${DEMO}/packages/core/src`);
    expect(sessionProjectPath({ agentId: 'agent-beta', cwd: null, projectName: 'Unassigned' }, nested, agents)).toBeNull();
  });

  describe('sitting in an untouched new session', () => {
    // Opened for the project, then moved to another agent beside the composer.
    const inView = { agentId: 'agent-beta', projectPath: DEMO, emptyNew: true };

    it('goes back to it for the same project, whatever agent it has', () => {
      expect(plan({ trigger: { projectPath: DEMO }, inView })).toEqual({ kind: 'reuse' });
      expect(plan({ inView })).toEqual({ kind: 'reuse' });
      expect(plan({ trigger: { projectPath: `${DEMO}/` }, inView: { ...inView, projectPath: `${DEMO}/src` } })).toEqual({
        kind: 'reuse',
      });
      expect(plan({ trigger: { agentId: 'agent-beta' }, inView })).toEqual({ kind: 'reuse' });
    });

    it('starts another one for a different project or a different named agent', () => {
      expect(created({ trigger: { projectPath: DOCS }, inView }).projectPath).toBe(DOCS);
      expect(created({ trigger: { agentId: 'agent-alpha' }, inView }).agentId).toBe('agent-alpha');
      expect(created({ trigger: { projectPath: DEMO }, inView: { ...inView, emptyNew: false } }).agentId).toBe(
        'agent-alpha',
      );
    });

    it('goes back to one without a project when no project is asked for', () => {
      const loose = { agentId: 'agent-beta', projectPath: null, emptyNew: true };
      const withAgent = defaults({ agentId: 'agent-delta' });
      expect(plan({ inView: loose, defaults: withAgent })).toEqual({ kind: 'reuse' });
      expect(plan({ trigger: { noProject: true }, inView: loose, defaults: withAgent })).toEqual({ kind: 'reuse' });
      expect(
        created({ inView: loose, defaults: defaults({ agentId: 'agent-delta', projectId: 'docs-site' }) }).projectPath,
      ).toBe(DOCS);
    });
  });

  it('does not borrow the project in view for an action on sessions without a project', () => {
    const inView = { agentId: 'agent-gamma', projectPath: DOCS };
    expect(
      created({ trigger: { noProject: true }, inView, defaults: defaults({ agentId: 'agent-beta' }) }),
    ).toMatchObject({ agentId: 'agent-beta', projectPath: null });
  });

  describe('with no project context', () => {
    it('uses the saved defaults', () => {
      expect(created({ defaults: defaults({ agentId: 'agent-beta', projectId: 'docs-site' }) })).toEqual({
        agentId: 'agent-beta',
        projectPath: DOCS,
        projectExplicit: true,
        agentSource: 'global-default',
      });
      expect(created({ defaults: defaults({ hostId: 'host-remote' }) })).toMatchObject({
        agentId: 'agent-beta',
        projectPath: null,
      });
      // A default project that was removed is passed over.
      expect(
        created({ defaults: defaults({ agentId: 'agent-beta', projectId: 'project-removed' }) }).projectPath,
      ).toBeNull();
    });

    it('treats a session in view without a project as no context', () => {
      const inView = { agentId: 'agent-gamma', projectPath: null };
      expect(created({ inView, defaults: defaults({ agentId: 'agent-beta' }) }).agentId).toBe('agent-beta');
    });
  });

  describe('when no rule names an agent', () => {
    it('opens on the agent of the session in view, else the first agent', () => {
      expect(created({ trigger: { projectPath: DOCS }, inView: { agentId: 'agent-gamma', projectPath: DEMO } })).toEqual({
        agentId: 'agent-gamma',
        projectPath: DOCS,
        projectExplicit: true,
        agentSource: 'fallback',
      });
      expect(created()).toEqual({
        agentId: 'agent-alpha',
        projectPath: null,
        projectExplicit: false,
        agentSource: 'fallback',
      });
      expect(created({ defaults: defaults({ agentId: 'agent-removed' }) }).agentSource).toBe('fallback');
    });

    it('names no agent when none is configured', () => {
      expect(created({ roster: { hosts, agents: [], projects } }).agentId).toBeNull();
    });
  });
});
