/**
 * What a new chat offers under its message box: requests the user saved from messages they
 * sent (`ui.savedRequests`) and three ready-made ideas. Both only fill the message box;
 * nothing here sends. A saved request is plain text: attachments, permissions and the agent
 * it once went to are not part of it.
 */
import { deriveSessionProject, findMatchingProject, normalizePathKey, resolveProjectPathForSession } from './sessions';
import type { AgentConfig, ProjectConfig, SavedRequest, SessionSummary } from './types';

/** A longer message is a document, not a request; it would be written with every setting. */
export const SAVED_REQUEST_MAX_CHARS = 20_000;
export const SAVED_REQUEST_NAME_MAX = 80;

export interface RequestProject {
  name: string;
  path: string;
}

export interface Idea {
  label: string;
  text: string;
}

export const IDEAS: readonly Idea[] = [
  {
    label: 'Look through this folder and explain it',
    text: 'Look through this folder and explain it: what it is for, how it is organized and where to start.',
  },
  {
    label: 'Write a one-page summary',
    text: 'Write a one-page summary of ',
  },
  {
    label: 'Set up a daily briefing',
    text: 'Set up a daily briefing for me. Before you schedule anything, ask me what it should cover and when I want it.',
  },
];

/** First starter idea when a new chat has no project or folder selected. */
export const FOLDERLESS_IDEA: Idea = {
  label: 'Help me plan a task or answer a question',
  text: 'Help me plan a task or answer a question: ',
};

/** Starter ideas tailored to whether the new chat has a folder selected. */
export function ideasForChat(hasFolder: boolean): readonly Idea[] {
  return hasFolder ? IDEAS : [FOLDERLESS_IDEA, ...IDEAS.slice(1)];
}

/** Read the stored list; a row that is not a request is left out. */
export function parseSavedRequests(value: unknown): SavedRequest[] {
  if (!Array.isArray(value)) return [];
  const ids = new Set<string>();
  const out: SavedRequest[] = [];
  for (const row of value as Array<Partial<SavedRequest> | null>) {
    if (typeof row?.id !== 'string' || typeof row.text !== 'string') continue;
    if (!row.id || !row.text.trim() || ids.has(row.id)) continue;
    ids.add(row.id);
    const name = typeof row.name === 'string' ? row.name.trim() : '';
    const projectPath = typeof row.projectPath === 'string' ? row.projectPath.trim() : '';
    out.push({ id: row.id, text: row.text, ...(name && { name }), ...(projectPath && { projectPath }) });
  }
  return out;
}

/**
 * The project a chat belongs to, by folder: a project's name can be changed and is not
 * unique. Null for a chat without a folder.
 */
export function requestProject(
  session: Pick<SessionSummary, 'cwd' | 'gitRepoRoot' | 'agentId' | 'projectName'>,
  projects: ProjectConfig[],
  agents: AgentConfig[],
): RequestProject | null {
  const configured = findMatchingProject(session.cwd, projects);
  const folder =
    configured?.path || session.gitRepoRoot?.trim() || resolveProjectPathForSession(session, projects, agents);
  if (!folder) return null;
  const { projectName } = deriveSessionProject({ cwd: folder }, projects);
  return { name: projectName, path: findMatchingProject(folder, projects)?.path ?? folder };
}

/** Whether something kept for the project at `projectPath` is shown in a chat of `project`. */
export function belongsToProject(projectPath: string, project: RequestProject, projects: ProjectConfig[]): boolean {
  const here = normalizePathKey(project.path);
  const root = normalizePathKey(projectPath);
  // A new chat does not know its repository yet, so a folder inside one counts as part of it,
  // unless the folder is a project of its own.
  return here === root || (here.startsWith(`${root}/`) && !findMatchingProject(project.path, projects));
}

/** The requests a chat in `project` offers: its own and those for every project, in order. */
export function requestsForProject(
  requests: readonly SavedRequest[],
  project: RequestProject | null,
  projects: ProjectConfig[],
): SavedRequest[] {
  return requests.filter(
    (request) =>
      !request.projectPath || (project !== null && belongsToProject(request.projectPath, project, projects)),
  );
}

/** What a request is called: the name it was given, or its first line. */
export function requestLabel(request: SavedRequest): string {
  if (request.name) return request.name;
  const line = request.text.trim().split(/\r?\n/, 1)[0].replace(/\s+/g, ' ').trim();
  return line.length > SAVED_REQUEST_NAME_MAX ? `${line.slice(0, SAVED_REQUEST_NAME_MAX - 1).trimEnd()}…` : line;
}

const sameScope = (a: string | null | undefined, b: string | null | undefined) =>
  normalizePathKey(a ?? '') === normalizePathKey(b ?? '');

/** Whether this text is already saved for the same project (null: for every project). */
export function hasRequest(requests: readonly SavedRequest[], text: string, projectPath: string | null): boolean {
  return requests.some((r) => r.text === text.trim() && sameScope(r.projectPath, projectPath));
}

export function addRequest(requests: readonly SavedRequest[], text: string, projectPath: string | null): SavedRequest[] {
  if (!text.trim() || hasRequest(requests, text, projectPath)) return [...requests];
  // Not `randomUUID`: a browser that opened Iris over plain http has none.
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return [...requests, { id, text: text.trim(), ...(projectPath && { projectPath }) }];
}

/** Give a request a name; an empty one brings its first line back. */
export function renameRequest(requests: readonly SavedRequest[], id: string, name: string): SavedRequest[] {
  const clean = name.replace(/\s+/g, ' ').trim().slice(0, SAVED_REQUEST_NAME_MAX);
  return requests.map((request) => {
    if (request.id !== id) return request;
    const { name: _old, ...rest } = request;
    return clean && clean !== requestLabel(rest) ? { ...rest, name: clean } : rest;
  });
}

export function removeRequest(requests: readonly SavedRequest[], id: string): SavedRequest[] {
  return requests.filter((request) => request.id !== id);
}

/** Move a request one place among the `shown` ones; those of other projects keep their places. */
export function moveRequest(
  requests: readonly SavedRequest[],
  shown: readonly SavedRequest[],
  id: string,
  step: -1 | 1,
): SavedRequest[] {
  const neighbour = shown[shown.findIndex((r) => r.id === id) + step];
  const from = requests.findIndex((r) => r.id === id);
  const to = requests.findIndex((r) => r.id === neighbour?.id);
  if (from < 0 || to < 0) return [...requests];
  const next = [...requests];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

/** What a click on a request or an idea left in the message box. */
export interface Fill {
  draft: string;
  /** The user's own words above the request; empty when the box held none. */
  typed: string;
}

/**
 * The message box after a click on a request or an idea. It takes the place of an earlier one
 * that was not edited; what the user typed is never replaced, the text goes below it.
 */
export function filledDraft(draft: string, last: Fill | null, text: string): Fill {
  const typed = (draft === last?.draft ? last.typed : draft).trimEnd();
  return { draft: typed ? `${typed}\n\n${text}` : text, typed };
}
