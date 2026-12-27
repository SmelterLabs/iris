/**
 * Folders taken out of the project-grouped sidebar list (`ui.hiddenProjects`).
 *
 * An entry names a folder, not a heading: a heading is only a folder's name, which unrelated
 * folders can share. Rust owns the list and is the only writer (`workspace_settings.rs`, which
 * holds the same rule for which session an entry hides); this module decides what the sidebar
 * leaves out and what a heading's "Remove from sidebar" would add.
 */
import { normalizePathKey } from './sessions';
import type { AgentConfig, HiddenProject, ProjectConfig, SessionSummary } from './types';

type PlacedSession = Pick<SessionSummary, 'cwd' | 'gitRepoRoot' | 'agentId' | 'hostId'> &
  Partial<Pick<SessionSummary, 'localOnly' | 'createdAt'>>;

/** One string per entry: a folder is hidden once per host, or once for a removed project. */
export function hiddenProjectKey(entry: Pick<HiddenProject, 'path' | 'hostId'>): string {
  return `${entry.hostId ?? ''}\n${normalizePathKey(entry.path)}`;
}

interface PathContext {
  sessionFolder(session: PlacedSession, cwdTrim: string): string | null;
  normOf(raw: string): string;
  configuredProjectLen(cwdNorm: string, folderNorm: string): number;
}

/**
 * Per-call index of agent default folders, configured project roots, and normalized path keys.
 * Kept local to one `hiddenSessionTest` / `unconfiguredFolders` call so inputs never go stale.
 */
function createPathContext(
  projects: readonly ProjectConfig[],
  agents: readonly AgentConfig[],
): PathContext {
  let agentDefaults: Map<string, string | null> | null = null;
  const projectRoots = new Set<string>();
  let minProjectLen = Number.POSITIVE_INFINITY;
  let maxProjectLen = 0;

  for (let i = 0; i < projects.length; i += 1) {
    const pNorm = normalizePathKey(projects[i].path);
    if (!pNorm) continue;
    projectRoots.add(pNorm);
    if (pNorm.length < minProjectLen) minProjectLen = pNorm.length;
    if (pNorm.length > maxProjectLen) maxProjectLen = pNorm.length;
  }

  const normCache = new Map<string, string>();
  const normOf = (raw: string): string => {
    let norm = normCache.get(raw);
    if (norm === undefined) {
      norm = normalizePathKey(raw);
      normCache.set(raw, norm);
    }
    return norm;
  };

  const matchCache = new Map<string, number>();
  const matchProjectLen = (norm: string): number => {
    if (projectRoots.size === 0 || norm.length < minProjectLen) return 0;
    const cached = matchCache.get(norm);
    if (cached !== undefined) return cached;

    let matched = 0;
    if (norm.length <= maxProjectLen && projectRoots.has(norm)) {
      matched = norm.length;
    } else {
      let slash = norm.lastIndexOf('/', maxProjectLen);
      while (slash >= minProjectLen) {
        if (projectRoots.has(norm.slice(0, slash))) {
          matched = slash;
          break;
        }
        slash = norm.lastIndexOf('/', slash - 1);
      }
    }

    matchCache.set(norm, matched);
    return matched;
  };

  return {
    sessionFolder(session, cwdTrim) {
      const repoRoot = session.gitRepoRoot?.trim();
      if (repoRoot) return repoRoot;
      if (cwdTrim) return cwdTrim;
      if (agentDefaults === null) {
        agentDefaults = new Map();
        for (let i = 0; i < agents.length; i += 1) {
          const agent = agents[i];
          if (!agentDefaults.has(agent.id)) {
            agentDefaults.set(agent.id, agent.defaultProject?.trim() || null);
          }
        }
      }
      return agentDefaults.get(session.agentId) ?? null;
    },
    normOf,
    configuredProjectLen(cwdNorm, folderNorm) {
      if (projectRoots.size === 0) return 0;
      const fromCwd = cwdNorm ? matchProjectLen(cwdNorm) : 0;
      if (fromCwd > 0) return fromCwd;
      if (!folderNorm || folderNorm === cwdNorm) return 0;
      return matchProjectLen(folderNorm);
    },
  };
}

function effectiveHiddenAt(hiddenAt: number | undefined): number {
  const value = hiddenAt ?? 0;
  return Number.isNaN(value) ? Number.POSITIVE_INFINITY : value;
}

/** Build the test for whether a session is left out of the project-grouped list. */
export function hiddenSessionTest(
  entries: readonly HiddenProject[],
  projects: ProjectConfig[],
  agents: readonly AgentConfig[],
): (session: PlacedSession) => boolean {
  if (entries.length === 0) return () => false;

  const ctx = createPathContext(projects, agents);
  const byHostRoot = new Map<string, Map<string, number>>();
  const globalRootMaxHiddenAt = new Map<string, number>();
  let emptyGlobalMaxHiddenAt: number | null = null;
  let minGlobalLen = Number.POSITIVE_INFINITY;
  let maxGlobalLen = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const root = normalizePathKey(entry.path);
    const hiddenAt = effectiveHiddenAt(entry.hiddenAt);
    if (entry.hostId) {
      let hostRoots = byHostRoot.get(entry.hostId);
      if (hostRoots === undefined) {
        hostRoots = new Map();
        byHostRoot.set(entry.hostId, hostRoots);
      }
      const prev = hostRoots.get(root);
      if (prev === undefined || hiddenAt > prev) hostRoots.set(root, hiddenAt);
    } else if (root === '') {
      if (emptyGlobalMaxHiddenAt === null || hiddenAt > emptyGlobalMaxHiddenAt) {
        emptyGlobalMaxHiddenAt = hiddenAt;
      }
    } else {
      const prev = globalRootMaxHiddenAt.get(root);
      if (prev === undefined || hiddenAt > prev) globalRootMaxHiddenAt.set(root, hiddenAt);
      if (root.length < minGlobalLen) minGlobalLen = root.length;
      if (root.length > maxGlobalLen) maxGlobalLen = root.length;
    }
  }

  const hasHostEntries = byHostRoot.size > 0;
  const hasGlobalRoots = globalRootMaxHiddenAt.size > 0;

  const hasMatchingGlobalRoot = (
    norm: string,
    minLen: number,
    localOnly: boolean,
    createdAt: number,
  ): boolean => {
    if (norm.length < minLen) return false;
    if (norm.length <= maxGlobalLen) {
      const hiddenAt = globalRootMaxHiddenAt.get(norm);
      if (hiddenAt !== undefined && (!localOnly || !(createdAt > hiddenAt))) return true;
    }
    let slash = norm.lastIndexOf('/', maxGlobalLen);
    while (slash >= minLen) {
      const hiddenAt = globalRootMaxHiddenAt.get(norm.slice(0, slash));
      if (hiddenAt !== undefined && (!localOnly || !(createdAt > hiddenAt))) return true;
      slash = norm.lastIndexOf('/', slash - 1);
    }
    return false;
  };

  const evaluate = (
    hostId: string,
    folder: string,
    cwdTrim: string,
    localOnly: boolean,
    createdAt: number,
  ): boolean => {
    const folderNorm = ctx.normOf(folder);
    const cwdNorm = cwdTrim ? (cwdTrim === folder ? folderNorm : ctx.normOf(cwdTrim)) : '';
    const configuredLen = ctx.configuredProjectLen(cwdNorm, folderNorm);

    if (configuredLen === 0 && hasHostEntries) {
      const hostRoots = byHostRoot.get(hostId);
      if (hostRoots !== undefined) {
        const hiddenAt = hostRoots.get(folderNorm);
        if (hiddenAt !== undefined && (!localOnly || !(createdAt > hiddenAt))) return true;
      }
    }

    if (
      emptyGlobalMaxHiddenAt !== null &&
      configuredLen === 0 &&
      (!localOnly || !(createdAt > emptyGlobalMaxHiddenAt)) &&
      (cwdNorm.startsWith('/') || folderNorm.startsWith('/'))
    ) {
      return true;
    }

    if (hasGlobalRoots) {
      const minLen = configuredLen >= minGlobalLen ? configuredLen + 1 : minGlobalLen;
      if (minLen <= maxGlobalLen) {
        if (cwdNorm && hasMatchingGlobalRoot(cwdNorm, minLen, localOnly, createdAt)) {
          return true;
        }
        if (
          folderNorm &&
          folderNorm !== cwdNorm &&
          hasMatchingGlobalRoot(folderNorm, minLen, localOnly, createdAt)
        ) {
          return true;
        }
      }
    }

    return false;
  };

  const verdictCache = new Map<string, boolean>();

  return (session) => {
    const cwdTrim = session.cwd?.trim() ?? '';
    const folder = ctx.sessionFolder(session, cwdTrim);
    if (!folder) return false;

    // A session being started there now depends on `createdAt > hiddenAt`, so never share
    // a cached verdict across `localOnly` sessions.
    if (session.localOnly) {
      return evaluate(session.hostId, folder, cwdTrim, true, session.createdAt ?? 0);
    }

    const vKey = hasHostEntries
      ? `${session.hostId}\0${folder}\0${cwdTrim}`
      : `${folder}\0${cwdTrim}`;
    const cached = verdictCache.get(vKey);
    if (cached !== undefined) return cached;

    const hidden = evaluate(session.hostId, folder, cwdTrim, false, 0);
    verdictCache.set(vKey, hidden);
    return hidden;
  };
}

/** The folders under a heading that belong to no configured project, once per host. */
export function unconfiguredFolders(
  sessions: readonly PlacedSession[],
  projects: ProjectConfig[],
  agents: readonly AgentConfig[],
  name: string,
): HiddenProject[] {
  if (sessions.length === 0) return [];
  const ctx = createPathContext(projects, agents);
  const found = new Map<string, HiddenProject>();
  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i];
    const cwdTrim = session.cwd?.trim() ?? '';
    const path = ctx.sessionFolder(session, cwdTrim);
    if (!path) continue;
    const pathNorm = ctx.normOf(path);
    const key = `${session.hostId ?? ''}\n${pathNorm}`;
    if (found.has(key)) continue;
    const cwdNorm = cwdTrim ? (cwdTrim === path ? pathNorm : ctx.normOf(cwdTrim)) : '';
    if (ctx.configuredProjectLen(cwdNorm, pathNorm) > 0) continue;
    found.set(key, { name, path, hostId: session.hostId });
  }
  return [...found.values()];
}
