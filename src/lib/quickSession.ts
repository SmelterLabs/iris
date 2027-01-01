/**
 * What a new session starts with.
 *
 * `planNewSession` decides, for one "new session" action, the project and agent the blank
 * session opens with, or that the untouched new session already in view is the one asked for.
 * Agent, folder and model stay changeable beside the composer until the first message, so a
 * choice made here is a starting point and never a dead end. Plain TypeScript with no Svelte
 * or DOM dependency; `App.svelte` carries the plan out.
 */
import {
  resolveDefaultAgent,
  resolveDefaultProject,
  type NewSessionPrefill,
} from './sessionDefaults';
import { findMatchingProject, normalizePathKey, resolveProjectPathForSession } from './sessions';
import type {
  AgentConfig,
  HostConfig,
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
  /** An agent named by the action itself: an agent group, `/new` in a chat. */
  agentId?: string | null;
  /**
   * The agent the sidebar is filtered to. A filter is a way of looking at the list, so it
   * never decides the agent of a project; it only stands in for the default agent when the
   * session has no project.
   */
  preferredAgentId?: string | null;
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

export interface ProjectAgentResult {
  agent: AgentConfig;
  source: AgentSource;
}

/** The configured project a folder belongs to: the one at that folder or the nearest above it. */
function owningProject(path: string, projects: ProjectConfig[]): ProjectConfig | null {
  return findMatchingProject(path, projects) ?? null;
}

/**
 * The folder that says which project a session belongs to, with the precedence the sidebar
 * groups by: a recorded folder matching a configured project (so nested projects inside a
 * parent repository stay in their own group), else the recorded repository root, else the
 * recorded folder, else the project it is listed under, else its agent's default folder.
 * So New from a chat and the "+" of the group that chat is listed in always mean the same project.
 */
export function sessionProjectPath(
  session: Pick<SessionSummary, 'cwd' | 'gitRepoRoot' | 'projectName' | 'agentId'>,
  projects: ProjectConfig[],
  agents: AgentConfig[],
): string | null {
  const cwd = session.cwd?.trim();
  if (cwd && findMatchingProject(cwd, projects)) return cwd;
  return (
    session.gitRepoRoot?.trim() || resolveProjectPathForSession(session, projects, agents) || null
  );
}

/** One key per project: the owning configured project's folder, else the folder itself. */
function projectKeyOf(path: string, projects: ProjectConfig[]): string {
  return normalizePathKey(owningProject(path, projects)?.path ?? path);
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
 * A folder inside a configured project counts as that project. Returns null when no rule
 * names an agent. Rule 3 only sees the sessions Iris has loaded.
 */
export function resolveProjectAgent(input: ProjectAgentInput): ProjectAgentResult | null {
  const { roster, defaults, sessions } = input;
  if (!normalizePathKey(input.projectPath)) return null;
  const configured = owningProject(input.projectPath, roster.projects);
  const pathKey = normalizePathKey(configured?.path ?? input.projectPath);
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
    const cwd = s.cwd?.trim();
    const repoRoot = s.gitRepoRoot?.trim();
    const recorded = cwd && findMatchingProject(cwd, roster.projects) ? cwd : (repoRoot || cwd);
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

export interface NewSessionPlanInput {
  trigger: NewSessionTrigger | null;
  /** The session on screen, with the project folder resolved for it. */
  inView: {
    agentId: string;
    projectPath: string | null;
    projectName?: string | null;
    projectInferred?: boolean;
    /** It is a new session nothing was typed into, with no first message on its way. */
    emptyNew?: boolean;
  } | null;
  defaults: NewSessionDefaults;
  roster: Roster;
  sessions: readonly ProjectSession[];
}

export type NewSessionPlan =
  /** The empty new session in view already is what was asked for: go back to it. */
  | { kind: 'reuse' }
  | {
      kind: 'create';
      /** What the blank session opens with (`startPendingSession`). */
      prefill: NewSessionPrefill;
      /** The rule that picked the agent; `fallback` when no rule did. */
      agentSource: AgentSource | 'fallback';
    };

/**
 * Decide what one "new session" action does.
 *
 * The project is the one the action was taken on, else the project of the session in view
 * (only while the new session stays on that session's agent, when the action names one),
 * else the saved default project. With a project from the action or the session in view the
 * agent comes from `resolveProjectAgent`; otherwise it is the agent the sidebar is filtered
 * to, else the saved default agent. When no rule names an agent the session opens on the
 * agent of the session in view, else the first agent, and the user picks beside the composer.
 *
 * Before any agent is worked out: when the session in view is an untouched new session for
 * the same project, the plan is to go back to it, whatever agent and model it was given.
 */
export function planNewSession(input: NewSessionPlanInput): NewSessionPlan {
  const { trigger, inView, defaults, roster } = input;
  const byId = (id: string | null | undefined) =>
    id ? (roster.agents.find((a) => a.id === id) ?? null) : null;
  const explicitAgent = byId(trigger?.agentId);
  const preferredAgent = byId(trigger?.preferredAgentId);

  let projectPath = trigger?.projectPath?.trim() || null;
  let projectName = trigger?.projectName ?? null;
  let projectInferred = Boolean(trigger?.projectInferred);
  // The agent whose default folder an inferred project is.
  let inferredFromAgentId = trigger?.agentId ?? null;
  if (
    !projectPath &&
    !trigger?.noProject &&
    inView?.projectPath?.trim() &&
    (!explicitAgent || explicitAgent.id === inView.agentId) &&
    (!preferredAgent || preferredAgent.id === inView.agentId)
  ) {
    // The project, not the exact folder: a session in a subfolder starts the new one where
    // the project's own "+" would.
    const borrowed = inView.projectPath.trim();
    projectPath = owningProject(borrowed, roster.projects)?.path.trim() || borrowed;
    projectName = inView.projectName ?? null;
    projectInferred = Boolean(inView.projectInferred);
    inferredFromAgentId = inView.agentId;
  }

  const hasProjectContext = Boolean(projectPath);
  if (!projectPath) {
    const defaultProject = resolveDefaultProject(defaults, roster.projects);
    if (defaultProject?.path.trim()) projectPath = defaultProject.path.trim();
  }

  let agent: AgentConfig | null = explicitAgent;
  let agentSource: AgentSource | 'fallback' = 'explicit';
  if (!agent && hasProjectContext && projectPath) {
    const resolved = resolveProjectAgent({
      projectPath,
      projectName,
      defaults,
      roster,
      sessions: input.sessions,
    });
    agent = resolved?.agent ?? null;
    if (resolved) agentSource = resolved.source;
  } else if (!agent) {
    agent = preferredAgent ?? resolveDefaultAgent(defaults, roster);
    agentSource = preferredAgent ? 'explicit' : 'global-default';
  }
  if (!agent) {
    // No rule names an agent: open on the nearest one and leave the choice to the composer.
    agent = preferredAgent ?? byId(inView?.agentId) ?? roster.agents[0] ?? null;
    agentSource = 'fallback';
  }

  if (inView?.emptyNew && (!explicitAgent || explicitAgent.id === inView.agentId)) {
    const shown = inView.projectPath?.trim() || null;
    const sameProject =
      projectPath && shown
        ? projectKeyOf(projectPath, roster.projects) === projectKeyOf(shown, roster.projects)
        : !projectPath && !shown;
    // Never reuse an untouched draft belonging to another agent when the selected sidebar chip
    // resolves to a different agent.
    const agentCompatible =
      !preferredAgent || preferredAgent.id === inView.agentId || agent?.id === inView.agentId;
    if (sameProject && agentCompatible) return { kind: 'reuse' };
  }

  return {
    kind: 'create',
    prefill: {
      agentId: agent?.id ?? null,
      projectPath,
      // A folder inferred from an agent's default keeps following that agent, and only that
      // agent. Once the project's rules pick another one the folder is the project's and must
      // stay exactly as it is, or the session would move to the other agent's default folder.
      projectExplicit:
        Boolean(projectPath) &&
        !(hasProjectContext && projectInferred && agent !== null && agent.id === inferredFromAgentId),
    },
    agentSource,
  };
}
