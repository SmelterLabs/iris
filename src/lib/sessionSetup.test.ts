import { describe, expect, it } from 'vitest';
import {
  buildPendingSummary,
  leaveSession,
  sessionKeyOf,
  type PendingSession,
} from './pendingSessions';
import {
  EMPTY_AGENT_SETTINGS,
  resolveSessionStartModel,
  setAgentDefaultModel,
  setGlobalDefaultModel,
} from './agentModels';
import { EMPTY_NEW_SESSION_DEFAULTS, resolveNewSessionPrefill } from './sessionDefaults';
import {
  FOLDER_REQUESTED_LABEL,
  NO_FOLDER_LABEL,
  agentProfileLabel,
  describeSessionFolder,
  groupAgentsByHost,
  isHttpHost,
  recentSessionFolders,
  sameFolder,
  startPendingSession,
  startingEffort,
  withChosenModel,
  withDefaultModel,
  withPendingAgent,
  withPendingFolder,
} from './sessionSetup';
import type {
  AgentConfig,
  AgentSettings,
  FavoriteModel,
  HostConfig,
  ModelOptionsResponse,
  NewSessionDefaults,
  ProjectConfig,
  SessionSummary,
} from './types';

const hosts: HostConfig[] = [
  { id: 'host-local', name: 'Local', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
  { id: 'host-remote', name: 'Remote', baseUrl: 'http://10.0.0.2:8642', secretRef: 'iris:host:host-remote' },
  { id: 'host-empty', name: 'Empty', baseUrl: 'http://10.0.0.3:8642', secretRef: 'iris:host:host-empty' },
];
const agents: AgentConfig[] = [
  { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: '/workspace/demo-app' },
  { id: 'agent-beta', hostId: 'host-remote', profile: 'beta', name: 'Beta', color: '#10b981', defaultProject: null },
  { id: 'agent-gamma', hostId: 'host-remote', profile: 'gamma', name: 'Gamma', color: '#f59e0b', defaultProject: '/workspace/gamma-home' },
];
const projects: ProjectConfig[] = [
  { id: 'demo-app', name: 'Demo App', path: '/workspace/demo-app' },
  { id: 'docs-site', name: 'Docs Site', path: '/workspace/docs-site' },
];
const roster = { hosts, agents, projects };

/** What the Agents settings give a pending session's agent, applied the way `App.svelte` does. */
function applySettings(
  pending: PendingSession,
  settings: AgentSettings,
  options: ModelOptionsResponse | null,
): PendingSession {
  const agent = agents.find((a) => a.id === pending.agentId)!;
  return withDefaultModel(pending, resolveSessionStartModel(settings, agent, options));
}

/** The same with one default model saved for all agents (`null`: none). */
function applyDefault(
  pending: PendingSession,
  saved: FavoriteModel | null,
  options: ModelOptionsResponse | null,
): PendingSession {
  return applySettings(pending, setGlobalDefaultModel(EMPTY_AGENT_SETTINGS, saved), options);
}
const identity = { id: 'pending-test', createdAt: 1_700_000_000 };

const alphaOptions: ModelOptionsResponse = {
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
const betaOptions: ModelOptionsResponse = {
  model: 'beta-one',
  provider: 'provider-beta',
  providers: [
    {
      slug: 'provider-beta',
      name: 'Provider Beta',
      isCurrent: true,
      isUserDefined: false,
      authenticated: true,
      models: ['beta-one'],
      featuredModels: [],
    },
  ],
};

function defaults(patch: Partial<NewSessionDefaults>): NewSessionDefaults {
  return { ...EMPTY_NEW_SESSION_DEFAULTS, ...patch };
}

/** The blank session a New Session action opens, for a click context and saved defaults. */
function open(
  preset: Parameters<typeof resolveNewSessionPrefill>[0]['preset'],
  saved: NewSessionDefaults = EMPTY_NEW_SESSION_DEFAULTS,
  inView: Parameters<typeof resolveNewSessionPrefill>[0]['inView'] = null,
  rosterOverride = roster,
): PendingSession | null {
  const prefill = resolveNewSessionPrefill({ preset, defaults: saved, roster: rosterOverride, inView });
  return startPendingSession(prefill, rosterOverride.agents, identity);
}

describe('startPendingSession', () => {
  it('starts on the saved default agent and project', () => {
    const pending = open(null, defaults({ agentId: 'agent-beta', projectId: 'docs-site' }));
    expect(pending).toMatchObject({
      id: 'pending-test',
      agentId: 'agent-beta',
      request: { cwd: '/workspace/docs-site' },
      pinned: false,
      folderAuto: false,
    });
  });

  it('falls back to the first agent and its default folder without saved defaults', () => {
    const pending = open(null);
    expect(pending).toMatchObject({
      agentId: 'agent-alpha',
      request: { cwd: '/workspace/demo-app' },
      folderAuto: true,
    });
  });

  it('starts with no folder when there is nothing to pre-fill', () => {
    const pending = open(null, defaults({ agentId: 'agent-beta' }));
    expect(pending?.agentId).toBe('agent-beta');
    expect(pending?.request).toEqual({});
    expect(pending?.folderAuto).toBe(true);
    const summary = buildPendingSummary(pending!, agents, projects)!;
    expect(describeSessionFolder(summary, { folderAuto: true })).toMatchObject({
      label: NO_FOLDER_LABEL,
      hasFolder: false,
    });
  });

  it('ignores a saved default that names a removed agent or project', () => {
    const pending = open(null, defaults({ agentId: 'agent-gone', projectId: 'project-gone' }));
    expect(pending).toMatchObject({ agentId: 'agent-alpha', request: { cwd: '/workspace/demo-app' } });
  });

  it('presets the project of a project group and keeps it as a chosen folder', () => {
    const pending = open({ projectPath: '/workspace/docs-site' }, defaults({ agentId: 'agent-gamma' }));
    expect(pending).toMatchObject({
      agentId: 'agent-gamma',
      request: { cwd: '/workspace/docs-site' },
      folderAuto: false,
    });
  });

  it('presets the agent of an agent group, with that agent\'s default folder', () => {
    const pending = open({ agentId: 'agent-gamma' }, defaults({ agentId: 'agent-alpha' }));
    expect(pending).toMatchObject({
      agentId: 'agent-gamma',
      request: { cwd: '/workspace/gamma-home' },
      folderAuto: true,
    });
  });

  it('carries over the agent and recorded folder of the session in view', () => {
    const pending = open(null, EMPTY_NEW_SESSION_DEFAULTS, {
      agentId: 'agent-beta',
      projectPath: '/workspace/elsewhere',
    });
    expect(pending).toMatchObject({
      agentId: 'agent-beta',
      request: { cwd: '/workspace/elsewhere' },
      folderAuto: false,
    });
  });

  it('keeps a folder that was only inferred from the agent following the agent', () => {
    const pending = open(null, EMPTY_NEW_SESSION_DEFAULTS, {
      agentId: 'agent-alpha',
      projectPath: '/workspace/demo-app',
      projectInferred: true,
    });
    expect(pending).toMatchObject({ request: { cwd: '/workspace/demo-app' }, folderAuto: true });
  });

  it('returns nothing when no agent is configured', () => {
    expect(open(null, EMPTY_NEW_SESSION_DEFAULTS, null, { hosts, agents: [], projects })).toBeNull();
  });
});

describe('changing the folder before the first message', () => {
  const start = open(null)!;

  it('uses the chosen folder and stops following the agent', () => {
    const next = withPendingFolder(start, ' /workspace/docs-site ', agents[0]);
    expect(next.request.cwd).toBe('/workspace/docs-site');
    expect(next.folderAuto).toBe(false);
    expect(buildPendingSummary(next, agents, projects)).toMatchObject({
      projectName: 'Docs Site',
      projectInferred: false,
      cwd: '/workspace/docs-site',
    });
  });

  it('hands the folder back to the agent default', () => {
    const chosen = withPendingFolder(start, '/workspace/docs-site', agents[0]);
    const back = withPendingFolder(chosen, null, agents[0]);
    expect(back.request.cwd).toBe('/workspace/demo-app');
    expect(back.folderAuto).toBe(true);
  });

  it('leaves no folder for an agent without a default', () => {
    const next = withPendingFolder({ ...start, agentId: 'agent-beta' }, null, agents[1]);
    expect('cwd' in next.request).toBe(false);
    expect(next.folderAuto).toBe(true);
  });

  it('keeps the rest of the request', () => {
    const titled = { ...start, request: { ...start.request, title: 'Plan', model: 'alpha-small', provider: 'provider-alpha' } };
    expect(withPendingFolder(titled, '/workspace/docs-site', agents[0]).request).toEqual({
      title: 'Plan',
      model: 'alpha-small',
      provider: 'provider-alpha',
      cwd: '/workspace/docs-site',
    });
  });
});

describe('changing the agent before the first message', () => {
  it('moves a folder that follows the agent to the new agent\'s default', () => {
    const start = open(null)!;
    const gamma = withPendingAgent(start, agents[2]);
    expect(gamma).toMatchObject({ agentId: 'agent-gamma', request: { cwd: '/workspace/gamma-home' }, folderAuto: true });
    const beta = withPendingAgent(gamma, agents[1]);
    expect(beta.agentId).toBe('agent-beta');
    expect('cwd' in beta.request).toBe(false);
  });

  it('keeps a folder that was chosen', () => {
    const start = withPendingFolder(open(null)!, '/workspace/docs-site', agents[0]);
    const next = withPendingAgent(start, agents[2]);
    expect(next).toMatchObject({ agentId: 'agent-gamma', request: { cwd: '/workspace/docs-site' }, folderAuto: false });
  });

  it('withdraws a model applied from the saved default and keeps one picked by hand', () => {
    const start = open(null)!;
    const auto = applyDefault(start, { provider: 'provider-alpha', model: 'alpha-small' }, alphaOptions);
    expect(auto.request).toMatchObject({ provider: 'provider-alpha', model: 'alpha-small' });
    const moved = withPendingAgent(auto, agents[1]);
    expect(moved.request.model).toBeUndefined();
    expect(moved.request.provider).toBeUndefined();

    const picked = withChosenModel(start, { provider: 'provider-alpha', model: 'alpha-small', reasoningEffort: 'high' });
    const movedPicked = withPendingAgent(picked, agents[1]);
    expect(movedPicked.request).toMatchObject({ provider: 'provider-alpha', model: 'alpha-small' });
    expect(movedPicked.reasoningEffort).toBe('high');
  });

  it('returns the same session for the agent it is already on', () => {
    const start = open(null)!;
    expect(withPendingAgent(start, agents[0])).toBe(start);
  });

  it('gives the session a new key, under which it is still discarded when left empty', () => {
    const start = open(null)!;
    const moved = withPendingAgent(start, agents[1]);
    expect(sessionKeyOf(moved)).toBe('agent-beta:pending-test');
    const state = { pending: [moved], drafts: {}, attachments: {}, sending: new Set<string>() };
    expect(leaveSession(state, sessionKeyOf(moved)).discarded).toBe(true);
  });
});

describe('the saved default model', () => {
  const start = open(null)!;
  const saved = { provider: 'provider-alpha', model: 'alpha-small' };

  it('waits for the agent\'s model list and applies only what that gateway offers', () => {
    expect(applyDefault(start, saved, null)).toBe(start);
    expect(applyDefault(start, saved, betaOptions)).toBe(start);
    const applied = applyDefault(start, saved, alphaOptions);
    expect(applied.request).toMatchObject(saved);
    expect(applied.modelChosen).toBe(false);
    expect(applyDefault(applied, saved, alphaOptions)).toBe(applied);
  });

  it('is withdrawn when the default is cleared or no longer offered', () => {
    const applied = applyDefault(start, saved, alphaOptions);
    expect(applyDefault(applied, null, alphaOptions).request.model).toBeUndefined();
    expect(applyDefault(applied, saved, betaOptions).request.model).toBeUndefined();
  });

  it('never replaces a model the user picked, nor their choice of the agent default', () => {
    const picked = withChosenModel(start, { provider: 'provider-alpha', model: 'alpha-large' });
    expect(applyDefault(picked, saved, alphaOptions)).toBe(picked);
    const agentDefault = withChosenModel(applyDefault(start, saved, alphaOptions), null);
    expect(agentDefault.request.model).toBeUndefined();
    expect(agentDefault.modelChosen).toBe(true);
    expect(applyDefault(agentDefault, saved, alphaOptions)).toBe(agentDefault);
  });

  it("prefers the agent's own default over the one for all agents, also after a move", () => {
    const own = { provider: 'provider-alpha', model: 'alpha-large' };
    const settings = setAgentDefaultModel(setGlobalDefaultModel(EMPTY_AGENT_SETTINGS, saved), agents[0], own);
    const applied = applySettings(start, settings, alphaOptions);
    expect(applied.request).toMatchObject(own);
    // Another agent has no model of its own, and its gateway does not offer the global one.
    const moved = withPendingAgent(applied, agents[1]);
    expect(moved.request.model).toBeUndefined();
    expect(applySettings(moved, settings, betaOptions)).toBe(moved);
  });

  it('starts a session that has a model on the level picked, else the usual one, else Medium', () => {
    const withModel = withChosenModel(start, { provider: 'provider-alpha', model: 'alpha-large' });
    expect(startingEffort(withModel, null)).toBe('medium');
    expect(startingEffort(withModel, '')).toBe('medium');
    expect(startingEffort(withModel, 'xhigh')).toBe('xhigh');
    // A level picked for this session outranks the usual one.
    const picked = withChosenModel(start, { provider: 'provider-alpha', model: 'alpha-large', reasoningEffort: 'low' });
    expect(startingEffort(picked, 'xhigh')).toBe('low');
  });

  it('has no starting level for a session left on its agent default, or for none at all', () => {
    expect(startingEffort(withChosenModel(start, null), 'xhigh')).toBeNull();
    expect(startingEffort(undefined, 'xhigh')).toBeNull();
  });

  it('drops the reasoning effort with the model it was picked for', () => {
    const picked = withChosenModel(start, { provider: 'provider-alpha', model: 'alpha-large', reasoningEffort: 'low' });
    expect(picked.reasoningEffort).toBe('low');
    expect('reasoningEffort' in withChosenModel(picked, null)).toBe(false);
  });
});

describe('describeSessionFolder', () => {
  it('names the project, else the folder', () => {
    expect(
      describeSessionFolder({ cwd: '/workspace/demo-app', projectName: 'Demo App', projectInferred: false }),
    ).toEqual({
      label: 'Demo App',
      hasFolder: true,
      path: '/workspace/demo-app',
      fromAgentDefault: false,
      certainty: 'confirmed',
    });
    expect(describeSessionFolder({ cwd: 'C:\\work\\notes\\', projectName: '', projectInferred: false }).label).toBe('notes');
  });

  it('has a clear state for a session without a folder', () => {
    for (const projectName of ['Unassigned', 'unassigned', '']) {
      expect(describeSessionFolder({ cwd: null, projectName, projectInferred: false })).toEqual({
        label: NO_FOLDER_LABEL,
        hasFolder: false,
        path: null,
        fromAgentDefault: false,
        certainty: 'none',
      });
    }
  });

  it('marks a folder that comes from the agent default', () => {
    expect(
      describeSessionFolder({ cwd: null, projectName: 'Demo App', projectInferred: true }),
    ).toMatchObject({ label: 'Demo App', hasFolder: true, path: null, fromAgentDefault: true });
    expect(
      describeSessionFolder({ cwd: '/workspace/demo-app', projectName: 'Demo App', projectInferred: false }, { folderAuto: true })
        .fromAgentDefault,
    ).toBe(true);
  });
});

describe('recentSessionFolders', () => {
  function session(cwd: string | null, updatedAt: number, hostId = 'host-local', localOnly = false) {
    return { cwd, updatedAt, hostId, localOnly } as Pick<SessionSummary, 'cwd' | 'hostId' | 'updatedAt' | 'localOnly'>;
  }

  it('lists folders of this host\'s sessions, newest first, without projects and repeats', () => {
    const list = recentSessionFolders(
      [
        session('/workspace/scratch', 10),
        session('/workspace/demo-app', 50),
        session('/workspace/tools/', 30),
        session('/workspace/Tools', 20),
        session('/workspace/remote-only', 40, 'host-remote'),
        session('/workspace/unsent', 60, 'host-local', true),
        session(null, 70),
      ],
      projects,
      'host-local',
    );
    expect(list).toEqual([
      { name: 'tools', path: '/workspace/tools/' },
      { name: 'scratch', path: '/workspace/scratch' },
    ]);
  });

  it('stops at the limit and lists nothing without a host', () => {
    const many = Array.from({ length: 9 }, (_, i) => session(`/workspace/f${i}`, i));
    expect(recentSessionFolders(many, [], 'host-local')).toHaveLength(5);
    expect(recentSessionFolders(many, [], 'host-local', 2).map((f) => f.name)).toEqual(['f8', 'f7']);
    expect(recentSessionFolders(many, [], null)).toEqual([]);
  });
});

describe('helpers', () => {
  it('compares folders without regard to case, slashes and trailing separators', () => {
    expect(sameFolder('C:\\Work\\Demo\\', 'c:/work/demo')).toBe(true);
    expect(sameFolder('/workspace/a', '/workspace/b')).toBe(false);
    expect(sameFolder(null, null)).toBe(false);
    expect(sameFolder('', '  ')).toBe(false);
  });

  it('groups agents under their host and leaves out hosts without agents', () => {
    const groups = groupAgentsByHost(hosts, agents);
    expect(groups.map((g) => [g.host.id, g.agents.map((a) => a.id)])).toEqual([
      ['host-local', ['agent-alpha']],
      ['host-remote', ['agent-beta', 'agent-gamma']],
    ]);
  });

  it('labels the profile an agent is served under', () => {
    expect(agentProfileLabel(agents[0])).toBe('root');
    expect(agentProfileLabel(agents[1])).toBe('/p/beta');
  });

  it('classifies HTTP hosts and marks unconfirmed HTTP folders as requested rather than confirmed', () => {
    expect(isHttpHost(hosts[0])).toBe(false);
    expect(isHttpHost({ ...hosts[0], sessionConnection: 'api' })).toBe(true);
    expect(isHttpHost(hosts[1])).toBe(true);
    expect(isHttpHost({ ...hosts[1], sessionConnection: 'native' })).toBe(false);

    // HTTP host draft or inferred folder -> requested (not confirmed).
    expect(
      describeSessionFolder(
        { cwd: '/workspace/demo-app', projectName: 'Demo App', projectInferred: true, localOnly: false },
        { httpHost: true },
      ).certainty,
    ).toBe('requested');
    expect(
      describeSessionFolder(
        { cwd: '/workspace/demo-app', projectName: 'Demo App', projectInferred: false, localOnly: true },
        { httpHost: true },
      ).certainty,
    ).toBe('requested');

    // Gateway-confirmed folder on HTTP host or local native draft -> confirmed.
    expect(
      describeSessionFolder(
        { cwd: '/workspace/demo-app', projectName: 'Demo App', projectInferred: false, localOnly: false },
        { httpHost: true },
      ).certainty,
    ).toBe('confirmed');
    expect(
      describeSessionFolder(
        { cwd: '/workspace/demo-app', projectName: 'Demo App', projectInferred: false, localOnly: true },
        { httpHost: false },
      ).certainty,
    ).toBe('confirmed');
    expect(FOLDER_REQUESTED_LABEL).toBe('Requested (not confirmed)');
  });
});
