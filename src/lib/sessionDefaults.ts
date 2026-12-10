/**
 * New-session defaults: what a new session starts with, and what the new-session dialog is
 * pre-filled with when it is shown.
 *
 * Plain TypeScript with no Svelte or DOM dependency. Every default is optional, and one
 * that names a host, agent, project or model that no longer exists is ignored when a
 * session is started (the dialog behaves as if it were unset) and reported as `missing`
 * so Settings can say so.
 */
import { providerModels } from './modelPicker';
import type {
  AgentConfig,
  FavoriteModel,
  HostConfig,
  ModelOptionsResponse,
  NewSessionDefaults,
  ProjectConfig,
} from './types';

export const EMPTY_NEW_SESSION_DEFAULTS: NewSessionDefaults = {
  hostId: null,
  agentId: null,
  projectId: null,
  model: null,
  alwaysAsk: false,
};

function cleanId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Sanitize defaults read back from persisted configuration. */
export function parseNewSessionDefaults(raw: unknown): NewSessionDefaults {
  if (!raw || typeof raw !== 'object') return { ...EMPTY_NEW_SESSION_DEFAULTS };
  const src = raw as Record<string, unknown>;
  let model: FavoriteModel | null = null;
  if (src.model && typeof src.model === 'object') {
    const provider = cleanId((src.model as Record<string, unknown>).provider);
    const id = cleanId((src.model as Record<string, unknown>).model);
    if (provider && id) model = { provider, model: id };
  }
  return {
    hostId: cleanId(src.hostId),
    agentId: cleanId(src.agentId),
    projectId: cleanId(src.projectId),
    model,
    alwaysAsk: src.alwaysAsk === true,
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

/** True when the gateway's current answer lists this provider and model. */
export function isModelOffered(
  options: ModelOptionsResponse | null,
  model: FavoriteModel,
): boolean {
  const provider = options?.providers.find((p) => p.slug === model.provider);
  return provider ? providerModels(provider).includes(model.model) : false;
}

/**
 * The default model to pre-select for an agent whose model options have loaded, or null
 * when there is no default or that gateway does not offer it.
 */
export function resolveDefaultModel(
  defaults: NewSessionDefaults,
  options: ModelOptionsResponse | null,
): FavoriteModel | null {
  if (!defaults.model || !options) return null;
  return isModelOffered(options, defaults.model) ? defaults.model : null;
}

/**
 * The request of a new session with the default model filled in. A model already chosen for
 * the session is kept, and so is the request when the gateway does not offer the default.
 */
export function withDefaultModel<T extends { provider?: string; model?: string }>(
  request: T,
  model: FavoriteModel,
  options: ModelOptionsResponse | null,
): T {
  if (request.model || !isModelOffered(options, model)) return request;
  return { ...request, provider: model.provider, model: model.model };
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
  /** Folder to pre-select; null leaves the dialog on the agent's default project. */
  projectPath: string | null;
  /**
   * True when `projectPath` was chosen explicitly (sidebar project `+`, saved default project,
   * or a recorded session in view) rather than inferred from an agent's default folder.
   */
  projectExplicit: boolean;
}

/**
 * Decide what the new-session dialog opens with. For each field the order is: the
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

/** `unknown` is only used for the model while the gateway's offer could not be read. */
export type DefaultState = 'unset' | 'ok' | 'missing' | 'unknown';

export interface NewSessionDefaultsStatus {
  host: DefaultState;
  agent: DefaultState;
  project: DefaultState;
  model: DefaultState;
}

export function describeNewSessionDefaults(
  defaults: NewSessionDefaults,
  roster: Roster,
  modelOptions: ModelOptionsResponse | null,
): NewSessionDefaultsStatus {
  const state = (id: string | null, found: boolean): DefaultState =>
    !id ? 'unset' : found ? 'ok' : 'missing';
  return {
    host: state(defaults.hostId, roster.hosts.some((h) => h.id === defaults.hostId)),
    agent: state(defaults.agentId, roster.agents.some((a) => a.id === defaults.agentId)),
    project: state(defaults.projectId, roster.projects.some((p) => p.id === defaults.projectId)),
    model: !defaults.model
      ? 'unset'
      : !modelOptions
        ? 'unknown'
        : isModelOffered(modelOptions, defaults.model)
          ? 'ok'
          : 'missing',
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
