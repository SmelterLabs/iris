/**
 * The agent and folder of a session, as chosen beside the composer.
 *
 * A new session opens as a blank chat with these two already filled in (`startPendingSession`)
 * and both can be changed until the first message is sent. After that the session exists on a
 * gateway, which offers no way to move it to another agent or folder, so the same controls
 * show the values as fixed. Plain TypeScript, no Svelte or DOM dependency.
 */
import { folderName } from './projectFolder';
import type { PendingSession } from './pendingSessions';
import { DEFAULT_REASONING_EFFORT } from './reasoningEffort';
import type { NewSessionPrefill } from './sessionDefaults';
import { normalizePathKey } from './sessions';
import { isLocalBaseUrl } from './settings/workspace';
import type {
  AgentConfig,
  FavoriteModel,
  HostConfig,
  ProjectConfig,
  SessionSummary,
} from './types';

function cleanPath(path: string | null | undefined): string | undefined {
  return path?.trim() || undefined;
}

// --- Starting and changing a pending session ------------------------------------------------

/**
 * The blank session a New Session action opens: the pre-filled agent, and the pre-filled
 * folder or else that agent's default folder. With neither, the session starts with no
 * folder. Null when no agent is configured.
 */
export function startPendingSession(
  prefill: NewSessionPrefill,
  agents: readonly AgentConfig[],
  identity: { id: string; createdAt: number },
): PendingSession | null {
  const agent = agents.find((a) => a.id === prefill.agentId) ?? agents[0];
  if (!agent) return null;
  const chosen = cleanPath(prefill.projectPath);
  const agentDefault = cleanPath(agent.defaultProject);
  // A folder that only came from an agent's default keeps following the agent. While it
  // does, the folder is exactly that default, so the two can never disagree.
  const folderAuto = !chosen || (!prefill.projectExplicit && Boolean(agentDefault));
  const cwd = folderAuto ? agentDefault : chosen;
  return {
    id: identity.id,
    agentId: agent.id,
    request: cwd ? { cwd } : {},
    createdAt: identity.createdAt,
    pinned: false,
    folderAuto,
  };
}

/**
 * Choose the session's folder. `null` hands the choice back to the agent: its default
 * folder, or no folder when it has none.
 */
export function withPendingFolder(
  pending: PendingSession,
  path: string | null,
  agent: Pick<AgentConfig, 'defaultProject'> | null | undefined,
): PendingSession {
  const chosen = cleanPath(path);
  const cwd = chosen ?? cleanPath(agent?.defaultProject);
  const request = { ...pending.request };
  if (cwd) request.cwd = cwd;
  else delete request.cwd;
  return { ...pending, request, folderAuto: !chosen };
}

/**
 * Move the session to another agent. A folder that was not chosen follows the new agent's
 * default; a chosen one stays. A model that was applied from the saved default is withdrawn,
 * because another agent may have another default or not offer it (`withDefaultModel` applies it again if it does);
 * a model picked by hand is left alone.
 */
export function withPendingAgent(pending: PendingSession, agent: AgentConfig): PendingSession {
  if (agent.id === pending.agentId) return pending;
  let next: PendingSession = { ...pending, agentId: agent.id };
  delete next.fast;
  if (pending.folderAuto) next = withPendingFolder(next, null, agent);
  if (!pending.modelChosen) next = withPendingModel(next, null, false);
  return next;
}

function withPendingModel(
  pending: PendingSession,
  model: (FavoriteModel & { reasoningEffort?: string; fast?: boolean }) | null,
  chosen: boolean,
): PendingSession {
  const request = { ...pending.request };
  if (model) {
    request.provider = model.provider;
    request.model = model.model;
  } else {
    delete request.provider;
    delete request.model;
  }
  const next: PendingSession = { ...pending, request, modelChosen: chosen };
  if (model?.reasoningEffort) next.reasoningEffort = model.reasoningEffort;
  else delete next.reasoningEffort;
  if (model?.fast !== undefined) next.fast = model.fast;
  else delete next.fast;
  return next;
}

/**
 * The reasoning effort the first message of a new session asks for: the level picked for it,
 * else the level the user last chose anywhere (`usual`), else the default level. The caller
 * fits it to the session's model. Null while the session starts on its agent's own default
 * model: a level can only be sent together with a model, and none is set.
 */
export function startingEffort(
  pending: PendingSession | undefined,
  usual: string | null | undefined,
): string | null {
  if (!pending?.request.model) return null;
  return pending.reasoningEffort ?? (usual || DEFAULT_REASONING_EFFORT);
}

/** The user picked a model, or (`null`) the agent's own default. Either is their decision. */
export function withChosenModel(
  pending: PendingSession,
  model: (FavoriteModel & { reasoningEffort?: string; fast?: boolean }) | null,
): PendingSession {
  return withPendingModel(pending, model, true);
}

/**
 * Apply the default model to a session whose model the user has not decided. `wanted` is
 * what the Agents settings give for the session's agent (`resolveSessionStartModel` in
 * `agentModels.ts`): null while that agent's model list is unknown, and when the agent
 * starts on its host's own default. Returns the same object when nothing changes.
 */
export function withDefaultModel(
  pending: PendingSession,
  wanted: FavoriteModel | null,
): PendingSession {
  if (pending.modelChosen) return pending;
  const sameModel =
    (pending.request.model ?? null) === (wanted?.model ?? null) &&
    (pending.request.provider ?? null) === (wanted?.provider ?? null);
  return sameModel ? pending : withPendingModel(pending, wanted, false);
}

// --- What the folder control shows ----------------------------------------------------------

export const FOLDER_FIXED_NOTE =
  'The folder is set when the first message is sent and cannot be changed afterwards. ' +
  'Start a new session to work in another folder.';
export const FOLDER_REQUESTED_LABEL = 'Requested (not confirmed)';
export const FOLDER_REQUESTED_NOTE =
  'Iris requested or inferred this folder on an HTTP host without gateway confirmation. ' +
  'The gateway may run in a different working directory unless its bridge plugin confirms it.';
export const AGENT_FIXED_NOTE =
  'A session stays with the agent it was started on. Start a new session to use another agent.';

export type FolderCertainty = 'confirmed' | 'requested' | 'none';

/** True when the host uses the legacy HTTP API (`LegacyHttpApi`) rather than a native session link. */
export function isHttpHost(
  host: Pick<HostConfig, 'baseUrl' | 'sessionConnection'> | null | undefined,
): boolean {
  if (!host) return false;
  if (host.sessionConnection === 'api') return true;
  if (host.sessionConnection === 'native') return false;
  return !isLocalBaseUrl(host.baseUrl);
}

export interface SessionFolderView {
  /** Text of the control: the project or folder name, or "No folder". */
  label: string;
  /** False for the "No folder" state. */
  hasFolder: boolean;
  /** The full path, when one is known. */
  path: string | null;
  /** The folder is the agent's default, not one recorded or chosen for the session. */
  fromAgentDefault: boolean;
  /** Whether the folder is confirmed by the gateway or only requested/inferred without confirmation. */
  certainty: FolderCertainty;
}

export const NO_FOLDER_LABEL = 'No folder';

/** The folder of a session, pending or existing, as the control beside the composer names it. */
export function describeSessionFolder(
  session: Pick<SessionSummary, 'cwd' | 'projectName' | 'projectInferred' | 'localOnly'>,
  options: { folderAuto?: boolean; httpHost?: boolean } = {},
): SessionFolderView {
  const path = cleanPath(session.cwd) ?? null;
  const project = session.projectName?.trim() ?? '';
  const named = project && project.toLowerCase() !== 'unassigned' ? project : '';
  const label = named || (path ? folderName(path) : '');
  if (!label) {
    return {
      label: NO_FOLDER_LABEL,
      hasFolder: false,
      path: null,
      fromAgentDefault: false,
      certainty: 'none',
    };
  }
  const unconfirmed =
    Boolean(session.projectInferred) ||
    (Boolean(options.httpHost) && Boolean(session.localOnly));
  return {
    label,
    hasFolder: true,
    path,
    fromAgentDefault: Boolean(options.folderAuto) || Boolean(session.projectInferred),
    certainty: unconfirmed ? 'requested' : 'confirmed',
  };
}

export interface FolderChoice {
  /** The folder's display name: the project name, or the folder's own name. */
  name: string;
  path: string;
}

/** How many recent folders the chooser lists. */
export const RECENT_FOLDER_LIMIT = 5;

/**
 * Folders of the most recent sessions on one host that are not a configured project's own
 * folder, newest first. A folder path only means something on the host it was recorded on,
 * so other hosts' sessions are left out.
 */
export function recentSessionFolders(
  sessions: readonly Pick<SessionSummary, 'cwd' | 'hostId' | 'updatedAt' | 'localOnly'>[],
  projects: readonly ProjectConfig[],
  hostId: string | null,
  limit = RECENT_FOLDER_LIMIT,
): FolderChoice[] {
  if (!hostId) return [];
  const taken = new Set(projects.map((p) => normalizePathKey(p.path)));
  const recent: FolderChoice[] = [];
  const ordered = sessions
    .filter((s) => s.hostId === hostId && !s.localOnly && cleanPath(s.cwd))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  for (const s of ordered) {
    const path = (s.cwd ?? '').trim();
    const key = normalizePathKey(path);
    if (!key || taken.has(key)) continue;
    taken.add(key);
    recent.push({ name: folderName(path), path });
    if (recent.length >= limit) break;
  }
  return recent;
}

/** Whether two folder paths name the same folder. */
export function sameFolder(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = cleanPath(a);
  const right = cleanPath(b);
  return Boolean(left && right) && normalizePathKey(left ?? '') === normalizePathKey(right ?? '');
}

// --- What the agent control lists -----------------------------------------------------------

export interface AgentChoiceGroup {
  host: HostConfig;
  agents: AgentConfig[];
}

/** Agents grouped under their host, hosts in configured order; hosts without agents left out. */
export function groupAgentsByHost(
  hosts: readonly HostConfig[],
  agents: readonly AgentConfig[],
): AgentChoiceGroup[] {
  return hosts
    .map((host) => ({ host, agents: agents.filter((a) => a.hostId === host.id) }))
    .filter((group) => group.agents.length > 0);
}

/** "root", or the profile path the agent is served under. */
export function agentProfileLabel(agent: Pick<AgentConfig, 'profile'>): string {
  return agent.profile ? `/p/${agent.profile}` : 'root';
}
