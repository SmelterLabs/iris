/**
 * New-session defaults: what a new session starts with.
 *
 * Plain TypeScript with no Svelte or DOM dependency. Every default is optional, and one
 * that names a host, agent or project that no longer exists is ignored when a session is
 * started (the session starts as if it were unset) and reported as `missing` so Settings
 * can say so.
 *
 * The model a new session starts on is not decided here: see `agentModels.ts`.
 */
import type {
  AgentConfig,
  FavoriteModel,
  HostConfig,
  NewSessionDefaults,
  ProjectConfig,
} from './types';

export const EMPTY_NEW_SESSION_DEFAULTS: NewSessionDefaults = {
  hostId: null,
  agentId: null,
  projectId: null,
  autoName: true,
  namingModel: null,
};

function cleanId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Sanitize defaults read back from persisted configuration. */
export function parseNewSessionDefaults(raw: unknown): NewSessionDefaults {
  if (!raw || typeof raw !== 'object') return { ...EMPTY_NEW_SESSION_DEFAULTS };
  const src = raw as Record<string, unknown>;
  const readModel = (value: unknown): FavoriteModel | null => {
    if (!value || typeof value !== 'object') return null;
    const provider = cleanId((value as Record<string, unknown>).provider);
    const id = cleanId((value as Record<string, unknown>).model);
    return provider && id ? { provider, model: id } : null;
  };
  return {
    hostId: cleanId(src.hostId),
    agentId: cleanId(src.agentId),
    projectId: cleanId(src.projectId),
    // On unless switched off: a config file written before the setting existed has no key.
    autoName: src.autoName !== false,
    namingModel: readModel(src.namingModel),
  };
}

interface Roster {
  hosts: HostConfig[];
  agents: AgentConfig[];
  projects: ProjectConfig[];
}

/**
 * The agent a new session starts on by default: the default agent if it still exists,
 * otherwise the first agent on the default host, otherwise none.
 */
export function resolveDefaultAgent(
  defaults: NewSessionDefaults,
  roster: Pick<Roster, 'hosts' | 'agents'>,
): AgentConfig | null {
  if (defaults.agentId) {
    const agent = roster.agents.find((a) => a.id === defaults.agentId);
    if (agent) return agent;
  }
  if (defaults.hostId && roster.hosts.some((h) => h.id === defaults.hostId)) {
    return roster.agents.find((a) => a.hostId === defaults.hostId) ?? null;
  }
  return null;
}

export function resolveDefaultProject(
  defaults: NewSessionDefaults,
  projects: ProjectConfig[],
): ProjectConfig | null {
  if (!defaults.projectId) return null;
  return projects.find((p) => p.id === defaults.projectId) ?? null;
}

export interface NewSessionPrefillInput {
  /** Explicit context of the click: "+" on a sidebar group, `/new` in a chat, an agent filter. */
  preset: { agentId?: string | null; projectPath?: string | null; projectInferred?: boolean } | null;
  defaults: NewSessionDefaults;
  roster: Roster;
  /** The session in view, with the project folder resolved for it. */
  inView: { agentId: string; projectPath: string | null; projectInferred?: boolean } | null;
}

export interface NewSessionPrefill {
  agentId: string | null;
  /** Folder to start in; null leaves the session on the agent's default folder, if any. */
  projectPath: string | null;
  /**
   * True when `projectPath` was chosen explicitly (sidebar project `+`, saved default project,
   * or a recorded session in view) rather than inferred from an agent's default folder.
   */
  projectExplicit: boolean;
}

/**
 * Decide what a new session starts with. For each field the order is: the
 * explicit context of the click, then the saved default, then what Iris did before
 * defaults existed (the agent and project of the session in view, then the first agent).
 */
export function resolveNewSessionPrefill(input: NewSessionPrefillInput): NewSessionPrefill {
  const { preset, defaults, roster, inView } = input;
  const exists = (id: string | null | undefined) =>
    id && roster.agents.some((a) => a.id === id) ? id : null;

  const agentId =
    exists(preset?.agentId) ??
    resolveDefaultAgent(defaults, roster)?.id ??
    exists(inView?.agentId) ??
    roster.agents[0]?.id ??
    null;

  const presetPath = preset?.projectPath?.trim();
  if (presetPath) {
    return { agentId, projectPath: presetPath, projectExplicit: !preset?.projectInferred };
  }

  const defaultProject = resolveDefaultProject(defaults, roster.projects);
  if (defaultProject?.path.trim()) {
    return { agentId, projectPath: defaultProject.path, projectExplicit: true };
  }

  // The project in view only carries over when the new session stays on the same agent.
  if (inView && inView.agentId === agentId && inView.projectPath?.trim()) {
    return {
      agentId,
      projectPath: inView.projectPath,
      projectExplicit: !inView.projectInferred,
    };
  }
  return { agentId, projectPath: null, projectExplicit: false };
}

export type DefaultState = 'unset' | 'ok' | 'missing';

export interface NewSessionDefaultsStatus {
  host: DefaultState;
  agent: DefaultState;
  project: DefaultState;
}

export function describeNewSessionDefaults(
  defaults: NewSessionDefaults,
  roster: Roster,
): NewSessionDefaultsStatus {
  const state = (id: string | null, found: boolean): DefaultState =>
    !id ? 'unset' : found ? 'ok' : 'missing';
  return {
    host: state(defaults.hostId, roster.hosts.some((h) => h.id === defaults.hostId)),
    agent: state(defaults.agentId, roster.agents.some((a) => a.id === defaults.agentId)),
    project: state(defaults.projectId, roster.projects.some((p) => p.id === defaults.projectId)),
  };
}

/**
 * Change the default host. A default agent on another host is cleared, because the two
 * would contradict each other.
 */
export function withDefaultHost(
  defaults: NewSessionDefaults,
  hostId: string | null,
  agents: AgentConfig[],
): NewSessionDefaults {
  const agent = agents.find((a) => a.id === defaults.agentId);
  const keepAgent = !hostId || !defaults.agentId || !agent || agent.hostId === hostId;
  return { ...defaults, hostId, agentId: keepAgent ? defaults.agentId : null };
}

/** Encoded `<select>` option values for the joined "Start with agent" choice. */
export const START_WITH_AGENT_AUTO = '';
export const startWithAgentHostValue = (hostId: string) => `host:${hostId}`;
export const startWithAgentAgentValue = (agentId: string) => `agent:${agentId}`;

export interface StartWithAgentState {
  /** Selected `<option>` value for the joined "Start with agent" control. */
  value: string;
  kind: 'auto' | 'host' | 'agent' | 'empty-host' | 'missing-host' | 'missing-agent';
  /** The missing agent or gateway id when `kind` is `'missing-agent'` or `'missing-host'`. */
  missingId: string | null;
  /** The gateway whose first agent applies (or that has no agents yet), when applicable. */
  host: HostConfig | null;
  /** The selected agent, when `kind === 'agent'`. */
  agent: AgentConfig | null;
}

/**
 * Read the saved `(hostId, agentId)` pair into the single state shown by Settings → Chat →
 * Start with agent, handling every saved combination including a gateway with no agents and
 * an agent or gateway that was removed.
 */
export function describeStartWithAgent(
  defaults: Pick<NewSessionDefaults, 'hostId' | 'agentId'>,
  roster: Pick<Roster, 'hosts' | 'agents'>,
): StartWithAgentState {
  if (defaults.agentId) {
    const agent = roster.agents.find((a) => a.id === defaults.agentId) ?? null;
    if (agent) {
      const host = roster.hosts.find((h) => h.id === agent.hostId) ?? null;
      return {
        value: startWithAgentAgentValue(agent.id),
        kind: 'agent',
        missingId: null,
        host,
        agent,
      };
    }
    const fallbackHost = defaults.hostId
      ? (roster.hosts.find((h) => h.id === defaults.hostId) ?? null)
      : null;
    return {
      value: `missing-agent:${defaults.agentId}`,
      kind: 'missing-agent',
      missingId: defaults.agentId,
      host: fallbackHost,
      agent: null,
    };
  }

  if (defaults.hostId) {
    const host = roster.hosts.find((h) => h.id === defaults.hostId) ?? null;
    if (!host) {
      return {
        value: `missing-host:${defaults.hostId}`,
        kind: 'missing-host',
        missingId: defaults.hostId,
        host: null,
        agent: null,
      };
    }
    const hasAgent = roster.agents.some((a) => a.hostId === host.id);
    return {
      value: startWithAgentHostValue(host.id),
      kind: hasAgent ? 'host' : 'empty-host',
      missingId: null,
      host,
      agent: null,
    };
  }

  return {
    value: START_WITH_AGENT_AUTO,
    kind: 'auto',
    missingId: null,
    host: null,
    agent: null,
  };
}

/**
 * Write a choice from the joined "Start with agent" `<select>` back to the existing
 * `hostId` and `agentId` fields of `NewSessionDefaults`.
 */
export function applyStartWithAgentChoice(
  defaults: NewSessionDefaults,
  value: string,
  agents: readonly AgentConfig[],
): NewSessionDefaults {
  if (value === START_WITH_AGENT_AUTO) {
    return { ...defaults, hostId: null, agentId: null };
  }
  if (value.startsWith('host:')) {
    const hostId = value.slice('host:'.length) || null;
    return { ...defaults, hostId, agentId: null };
  }
  if (value.startsWith('agent:')) {
    const agentId = value.slice('agent:'.length) || null;
    const agent = agentId ? agents.find((a) => a.id === agentId) : undefined;
    return {
      ...defaults,
      hostId: agent?.hostId ?? null,
      agentId,
    };
  }
  return defaults;
}

/** Value used by `<select>` elements for a provider and model pair. */
export function modelSelectValue(model: FavoriteModel): string {
  return `${model.provider}::${model.model}`;
}

export function parseModelSelectValue(value: string): FavoriteModel | null {
  const idx = value.indexOf('::');
  if (idx <= 0 || idx + 2 >= value.length) return null;
  return { provider: value.slice(0, idx), model: value.slice(idx + 2) };
}

/** Move the favorite at `index` by `delta` places; out-of-range moves return the same list. */
export function moveFavorite(
  favorites: FavoriteModel[],
  index: number,
  delta: number,
): FavoriteModel[] {
  const to = index + delta;
  if (index < 0 || index >= favorites.length || to < 0 || to >= favorites.length || delta === 0) {
    return favorites;
  }
  const next = [...favorites];
  const [item] = next.splice(index, 1);
  next.splice(to, 0, item);
  return next;
}

export function removeFavoriteAt(favorites: FavoriteModel[], index: number): FavoriteModel[] {
  if (index < 0 || index >= favorites.length) return favorites;
  return favorites.filter((_, i) => i !== index);
}
