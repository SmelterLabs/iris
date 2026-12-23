/**
 * Folders taken out of the project-grouped sidebar list (`ui.hiddenProjects`).
 *
 * An entry names a folder, not a heading: a heading is only a folder's name, which unrelated
 * folders can share. Rust owns the list and is the only writer (`workspace_settings.rs`, which
 * holds the same rule for which session an entry hides); this module decides what the sidebar
 * leaves out and what a heading's "Remove from sidebar" would add.
 */
import { findMatchingProject, normalizePathKey } from './sessions';
import type { AgentConfig, HiddenProject, ProjectConfig, SessionSummary } from './types';

type PlacedSession = Pick<SessionSummary, 'cwd' | 'gitRepoRoot' | 'agentId' | 'hostId'> &
  Partial<Pick<SessionSummary, 'localOnly' | 'createdAt'>>;

/** One string per entry: a folder is hidden once per host, or once for a removed project. */
export function hiddenProjectKey(entry: Pick<HiddenProject, 'path' | 'hostId'>): string {
  return `${entry.hostId ?? ''}\n${normalizePathKey(entry.path)}`;
}

/** The folder a session is grouped by, with the precedence of `deriveSessionProject`. */
function sessionFolder(session: PlacedSession, agents: readonly AgentConfig[]): string | null {
  return (
    session.gitRepoRoot?.trim() ||
    session.cwd?.trim() ||
    agents.find((a) => a.id === session.agentId)?.defaultProject?.trim() ||
    null
  );
}

function configuredProject(session: PlacedSession, folder: string, projects: ProjectConfig[]) {
  return findMatchingProject(session.cwd, projects) ?? findMatchingProject(folder, projects);
}

function isWithin(path: string | null | undefined, root: string): boolean {
  const key = normalizePathKey(path ?? '');
  return key !== '' && (key === root || key.startsWith(`${root}/`));
}

/** Build the test for whether a session is left out of the project-grouped list. */
export function hiddenSessionTest(
  entries: readonly HiddenProject[],
  projects: ProjectConfig[],
  agents: readonly AgentConfig[],
): (session: PlacedSession) => boolean {
  if (entries.length === 0) return () => false;
  const hidden = entries.map((entry) => ({ ...entry, root: normalizePathKey(entry.path) }));
  return (session) => {
    const folder = sessionFolder(session, agents);
    if (!folder) return false;
    const key = normalizePathKey(folder);
    const configured = configuredProject(session, folder, projects);
    return hidden.some((entry) => {
      // A session being started there now is shown, so its draft is not lost from view.
      if (session.localOnly && (session.createdAt ?? 0) > (entry.hiddenAt ?? 0)) return false;
      if (entry.hostId) return !configured && entry.hostId === session.hostId && entry.root === key;
      // A removed project hides what it held, except a project configured further inside it.
      return (
        (isWithin(session.cwd, entry.root) || isWithin(folder, entry.root)) &&
        (!configured || normalizePathKey(configured.path).length < entry.root.length)
      );
    });
  };
}

/** The folders under a heading that belong to no configured project, once per host. */
export function unconfiguredFolders(
  sessions: readonly PlacedSession[],
  projects: ProjectConfig[],
  agents: readonly AgentConfig[],
  name: string,
): HiddenProject[] {
  const found = new Map<string, HiddenProject>();
  for (const session of sessions) {
    const path = sessionFolder(session, agents);
    if (!path || configuredProject(session, path, projects)) continue;
    const entry = { name, path, hostId: session.hostId };
    const key = hiddenProjectKey(entry);
    if (!found.has(key)) found.set(key, entry);
  }
  return [...found.values()];
}
