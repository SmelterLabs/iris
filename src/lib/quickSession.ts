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
  /**
   * Agents whose loaded session list is cut off at the page size, so older sessions of theirs
   * are not in `sessions`.
   */
  truncatedAgentIds?: readonly string[];
}

export interface ProjectAgentResult {
  agent: AgentConfig;
  source: AgentSource;
  /**
   * The loaded session lists cannot show which agent had the most recent session in the
   * project, so this agent is a suggestion for the dialog and not a decision.
   */
  uncertain?: boolean;
}

/** The configured project a folder belongs to: the one at that folder or the nearest above it. */
function owningProject(path: string, projects: ProjectConfig[]): ProjectConfig | null {
  return findMatchingProject(path, projects) ?? null;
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
 * names an agent. When rule 3 cannot be answered from the loaded session lists (an agent's
 * list is cut off and its older sessions could be the most recent ones in the project), the
 * result is marked `uncertain`.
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
  // A cut-off list holds its agent's most recent sessions, so what is missing from it is
  // older than the oldest session it does hold. Only then can a missing session be newer
  // than the one found here.
  const latestAt = latest?.updatedAt ?? -Infinity;
  const uncertain = (input.truncatedAgentIds ?? []).some((id) => {
    if (id === latest?.agentId || !byId(id)) return false;
    let oldestLoaded = Infinity;
    for (const s of sessions) {
      if (s.agentId === id && !s.localOnly) oldestLoaded = Math.min(oldestLoaded, s.updatedAt);
    }
    return oldestLoaded > latestAt;
  });

  const recent = byId(latest?.agentId);
  if (recent) return { agent: recent, source: 'recent-session', ...(uncertain ? { uncertain } : {}) };

  const globalDefault = resolveDefaultAgent(defaults, roster);
  if (!globalDefault) return null;
  return { agent: globalDefault, source: 'global-default', ...(uncertain ? { uncertain } : {}) };
}

export type AgentAvailability = 'available' | 'unavailable' | 'unknown';

/**
 * Whether a session can be started on this agent right now, as far as Iris knows.
 * `available`: its host answered the last check and the agent's own session list loaded.
 * `unavailable`: the host is not configured, was offline, or the agent's list failed.
 * `unknown`: the host has not been checked yet (Iris just started, or the host is new), so
 * neither can be said.
 */
export function agentAvailability(
  agent: Pick<AgentConfig, 'id' | 'hostId'>,
  state: {
    hosts: readonly Pick<HostConfig, 'id'>[];
    hostHealth: readonly Pick<HostHealthStatus, 'hostId' | 'online'>[];
    fetchErrors: readonly Pick<AgentFetchError, 'agentId'>[];
  },
): AgentAvailability {
  if (!state.hosts.some((h) => h.id === agent.hostId)) return 'unavailable';
  const health = state.hostHealth.find((h) => h.hostId === agent.hostId);
  if (!health) return 'unknown';
  if (!health.online) return 'unavailable';
  return state.fetchErrors.some((e) => e.agentId === agent.id) ? 'unavailable' : 'available';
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
    /** It is a new session nothing was typed into, with no first message on its way. */
    emptyNew?: boolean;
  } | null;
  defaults: NewSessionDefaults;
  roster: Roster;
  sessions: readonly ProjectSession[];
  /** See `ProjectAgentInput.truncatedAgentIds`. */
  truncatedAgentIds?: readonly string[];
  agentAvailability: (agent: AgentConfig) => AgentAvailability;
}

/** Why the dialog is shown instead of starting the session. */
export type DialogReason =
  | 'requested'
  | 'always-ask'
  | 'no-agent'
  | 'history-incomplete'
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
  /** The empty new session in view already is what was asked for: go back to it. */
  | { kind: 'reuse' }
  /** The agent's host has not been checked yet: check it, then plan again. */
  | { kind: 'check-availability'; agentId: string }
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
  if (
    !projectPath &&
    !trigger?.noProject &&
    inView?.projectPath?.trim() &&
    (!explicitAgent || explicitAgent.id === inView.agentId)
  ) {
    // The project, not the exact folder: a session in a subfolder starts the new one where
    // the project's own "+" would.
    const borrowed = inView.projectPath.trim();
    projectPath = owningProject(borrowed, roster.projects)?.path.trim() || borrowed;
    projectName = inView.projectName ?? null;
    projectInferred = Boolean(inView.projectInferred);
  }

  let defaultsIncomplete = false;
  const hasProjectContext = Boolean(projectPath);
  if (!projectPath) {
    const defaultProject = resolveDefaultProject(defaults, roster.projects);
    // A default project that was removed is something only the user can replace.
    if (defaults.projectId && !defaultProject) defaultsIncomplete = true;
    if (defaultProject?.path.trim()) projectPath = defaultProject.path.trim();
  }

  const askFirst = Boolean(input.withOptions || defaults.alwaysAsk);
  if (!askFirst && inView?.emptyNew && (!explicitAgent || explicitAgent.id === inView.agentId)) {
    const shown = inView.projectPath?.trim() || null;
    const sameProject =
      projectPath && shown
        ? projectKeyOf(projectPath, roster.projects) === projectKeyOf(shown, roster.projects)
        : !projectPath && !shown && (!preferredAgent || preferredAgent.id === inView.agentId);
    if (sameProject) return { kind: 'reuse' };
  }

  let agent: AgentConfig | null = explicitAgent;
  let agentSource: AgentSource = 'explicit';
  let historyIncomplete = false;

  if (!agent && hasProjectContext && projectPath) {
    const resolved = resolveProjectAgent({
      projectPath,
      projectName,
      defaults,
      roster,
      sessions: input.sessions,
      truncatedAgentIds: input.truncatedAgentIds,
    });
    agent = resolved?.agent ?? null;
    if (resolved) agentSource = resolved.source;
    historyIncomplete = Boolean(resolved?.uncertain);
  } else if (!agent) {
    agent = preferredAgent ?? resolveDefaultAgent(defaults, roster);
    agentSource = preferredAgent ? 'explicit' : 'global-default';
  }

  // With nothing else to go on, the dialog at least opens on the agent the list is filtered to.
  const presetAgent = agent ?? preferredAgent;
  const preset: NewSessionDialogPreset = {
    ...(presetAgent ? { agentId: presetAgent.id } : {}),
    ...(projectPath ? { projectPath, projectInferred } : {}),
  };
  const dialog = (reason: DialogReason): NewSessionPlan => ({ kind: 'dialog', reason, preset });

  if (input.withOptions) return dialog('requested');
  if (defaults.alwaysAsk) return dialog('always-ask');
  if (!agent) return dialog('no-agent');
  if (historyIncomplete) return dialog('history-incomplete');
  if (defaultsIncomplete) return dialog('defaults-incomplete');
  const availability = input.agentAvailability(agent);
  if (availability === 'unavailable') return dialog('agent-unavailable');
  if (availability === 'unknown') return { kind: 'check-availability', agentId: agent.id };

  return {
    kind: 'create',
    agentId: agent.id,
    cwd: projectPath ?? (agent.defaultProject?.trim() || undefined),
    agentSource,
  };
}
