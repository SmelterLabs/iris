/**
 * Starting a session without the New Session dialog.
 *
 * `planNewSession` decides, for one "new session" action, whether the session can start at
 * once and with what, or whether the dialog has to be shown (and what it opens with). Plain
 * TypeScript with no Svelte or DOM dependency; `App.svelte` carries the plan out.
 */
import { resolveDefaultAgent, resolveDefaultProject } from './sessionDefaults';
import { findMatchingProject, normalizePathKey } from './sessions';
import type {
  AgentConfig,
  AgentFetchError,
  HostConfig,
  HostHealthStatus,
  NewSessionDefaults,
  ProjectConfig,
  SessionSummary,
} from './types';

interface Roster {
  hosts: HostConfig[];
  agents: AgentConfig[];
  projects: ProjectConfig[];
}

/** What the "new session" action was taken on. */
export interface NewSessionTrigger {
  /** An agent named by the action itself: an agent group, the agent filter, `/new` in a chat. */
  agentId?: string | null;
  /** Folder of the project the action was taken on. */
  projectPath?: string | null;
  /** Name the project is listed under, for projects that are not configured. */
  projectName?: string | null;
  /** True when the folder is only an agent's default folder, not a recorded one. */
  projectInferred?: boolean;
  /** The action was taken on sessions without a project: do not borrow the project in view. */
  noProject?: boolean;
}

/** Which rule picked the agent, in the order the rules are tried. */
export type AgentSource =
  | 'explicit'
  | 'project-default'
  | 'home-project'
  | 'recent-session'
  | 'global-default';

type ProjectSession = Pick<
  SessionSummary,
  'agentId' | 'cwd' | 'gitRepoRoot' | 'projectName' | 'updatedAt' | 'localOnly'
>;

function folderBasename(path: string): string {
  const parts = path.trim().replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

export interface ProjectAgentInput {
  /** Folder of the project the session is for. */
  projectPath: string;
  /** Name the project is listed under when it is not a configured project. */
  projectName?: string | null;
  defaults: NewSessionDefaults;
  roster: Roster;
  sessions: readonly ProjectSession[];
}

/**
 * The agent a new session in a project starts on. The first rule that names an existing
 * agent wins:
 *
 * 1. the default agent set on the project;
 * 2. the one agent whose default project is this project's folder (several such agents do
 *    not decide it);
 * 3. the agent of the most recently updated session in the project;
 * 4. the default agent for new sessions.
 *
 * Returns null when none of them does.
 */
export function resolveProjectAgent(
  input: ProjectAgentInput,
): { agent: AgentConfig; source: AgentSource } | null {
  const { roster, defaults, sessions } = input;
  const pathKey = normalizePathKey(input.projectPath);
  if (!pathKey) return null;
  const project = findMatchingProject(input.projectPath, roster.projects) ?? null;
  const configured = project && normalizePathKey(project.path) === pathKey ? project : null;
  const byId = (id: string | null | undefined) =>
    id ? (roster.agents.find((a) => a.id === id) ?? null) : null;

  const projectDefault = byId(configured?.defaultAgentId);
  if (projectDefault) return { agent: projectDefault, source: 'project-default' };

  const atHome = roster.agents.filter(
    (a) => a.defaultProject?.trim() && normalizePathKey(a.defaultProject) === pathKey,
  );
  if (atHome.length === 1) return { agent: atHome[0], source: 'home-project' };

  const nameKey = (configured?.name ?? input.projectName ?? folderBasename(input.projectPath))
    .trim()
    .toLowerCase();
  let latest: ProjectSession | null = null;
  for (const s of sessions) {
    if (s.localOnly || !byId(s.agentId)) continue;
    const recorded = s.gitRepoRoot?.trim() || s.cwd?.trim();
    let inProject: boolean;
    if (recorded) {
      const key = normalizePathKey(recorded);
      inProject = configured
        ? findMatchingProject(recorded, roster.projects)?.id === configured.id
        : key === pathKey || key.startsWith(`${pathKey}/`);
    } else {
      inProject = Boolean(nameKey) && (s.projectName ?? '').trim().toLowerCase() === nameKey;
    }
    if (inProject && (!latest || s.updatedAt > latest.updatedAt)) latest = s;
  }
  const recent = byId(latest?.agentId);
  if (recent) return { agent: recent, source: 'recent-session' };

  const globalDefault = resolveDefaultAgent(defaults, roster);
  return globalDefault ? { agent: globalDefault, source: 'global-default' } : null;
}

/**
 * Whether a session can be started on this agent right now, as far as Iris knows: its host
 * is configured, was not offline at the last check, and the agent's own session list loaded.
 * A host that has not been checked yet counts as available.
 */
export function isAgentAvailable(
  agent: Pick<AgentConfig, 'id' | 'hostId'>,
  state: {
    hosts: readonly Pick<HostConfig, 'id'>[];
    hostHealth: readonly Pick<HostHealthStatus, 'hostId' | 'online'>[];
    fetchErrors: readonly Pick<AgentFetchError, 'agentId'>[];
  },
): boolean {
  if (!state.hosts.some((h) => h.id === agent.hostId)) return false;
  if (state.hostHealth.some((h) => h.hostId === agent.hostId && !h.online)) return false;
  return !state.fetchErrors.some((e) => e.agentId === agent.id);
}

export interface NewSessionPlanInput {
  trigger: NewSessionTrigger | null;
  /** The user asked for the dialog: "New session with options", Shift+click, its shortcut. */
  withOptions?: boolean;
  /** The session in view, with the project folder resolved for it. */
  inView: {
    agentId: string;
    projectPath: string | null;
    projectName?: string | null;
    projectInferred?: boolean;
  } | null;
  defaults: NewSessionDefaults;
  roster: Roster;
  sessions: readonly ProjectSession[];
  isAgentAvailable: (agent: AgentConfig) => boolean;
}

/** Why the dialog is shown instead of starting the session. */
export type DialogReason =
  | 'requested'
  | 'always-ask'
  | 'no-agent'
  | 'agent-unavailable'
  | 'defaults-incomplete';

export interface NewSessionDialogPreset {
  agentId?: string;
  projectPath?: string;
  projectInferred?: boolean;
}

export type NewSessionPlan =
  | {
      kind: 'create';
      agentId: string;
      /** Folder of the session; undefined starts it without a project. */
      cwd: string | undefined;
      agentSource: AgentSource;
    }
  | {
      kind: 'dialog';
      reason: DialogReason;
      /** Everything that is known, so the user only picks what is missing. */
      preset: NewSessionDialogPreset;
    };

/**
 * Decide what one "new session" action does.
 *
 * The project is the one the action was taken on, else the project of the session in view
 * (only while the new session stays on that session's agent, when the action names one).
 * With a project the agent comes from `resolveProjectAgent`; without one, the saved
 * new-session defaults must resolve: the default agent, and the default project if one is set.
 * The session starts at once when an agent was found and is available; in every other case
 * the result is the dialog, pre-filled with what was found.
 */
export function planNewSession(input: NewSessionPlanInput): NewSessionPlan {
  const { trigger, inView, defaults, roster } = input;
  const explicitAgent = trigger?.agentId
    ? (roster.agents.find((a) => a.id === trigger.agentId) ?? null)
    : null;

  let projectPath = trigger?.projectPath?.trim() || null;
  let projectName = trigger?.projectName ?? null;
  let projectInferred = Boolean(trigger?.projectInferred);
  if (
    !projectPath &&
    !trigger?.noProject &&
    inView?.projectPath?.trim() &&
    (!explicitAgent || explicitAgent.id === inView.agentId)
  ) {
    projectPath = inView.projectPath.trim();
    projectName = inView.projectName ?? null;
    projectInferred = Boolean(inView.projectInferred);
  }

  let agent: AgentConfig | null = explicitAgent;
  let agentSource: AgentSource = 'explicit';
  let defaultsIncomplete = false;

  if (projectPath) {
    if (!agent) {
      const resolved = resolveProjectAgent({
        projectPath,
        projectName,
        defaults,
        roster,
        sessions: input.sessions,
      });
      agent = resolved?.agent ?? null;
      if (resolved) agentSource = resolved.source;
    }
  } else {
    if (!agent) {
      agent = resolveDefaultAgent(defaults, roster);
      agentSource = 'global-default';
    }
    const defaultProject = resolveDefaultProject(defaults, roster.projects);
    // A default project that was removed is something only the user can replace.
    if (defaults.projectId && !defaultProject) defaultsIncomplete = true;
    if (defaultProject?.path.trim()) projectPath = defaultProject.path.trim();
  }

  const preset: NewSessionDialogPreset = {
    ...(agent ? { agentId: agent.id } : {}),
    ...(projectPath ? { projectPath, projectInferred } : {}),
  };
  const dialog = (reason: DialogReason): NewSessionPlan => ({ kind: 'dialog', reason, preset });

  if (input.withOptions) return dialog('requested');
  if (defaults.alwaysAsk) return dialog('always-ask');
  if (!agent) return dialog('no-agent');
  if (defaultsIncomplete) return dialog('defaults-incomplete');
  if (!input.isAgentAvailable(agent)) return dialog('agent-unavailable');

  return {
    kind: 'create',
    agentId: agent.id,
    cwd: projectPath ?? (agent.defaultProject?.trim() || undefined),
    agentSource,
  };
}
