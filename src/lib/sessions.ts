import type {
  AgentConfig,
  CreateSessionRequest,
  GroupByDial,
  OrderByDial,
  OrderDirection,
  ProjectConfig,
  SessionGroup,
  SessionStatus,
  SessionSummary,
} from './types';

export interface SessionFilterOptions {
  hostId?: string | null;
  agentId?: string | null;
  projectName?: string | null;
  search?: string;
  pinnedOnly?: boolean;
  showArchived?: boolean;
  hideAutomated?: boolean;
}

const AUTOMATED_SOURCES = new Set([
  'cron',
  'oneshot',
  'webhook',
  'subagent',
  'delegate',
  'email',
  'scheduler',
]);

const STATUS_PRIORITY: Record<SessionStatus, number> = {
  needs_approval: 0,
  running: 1,
  error: 2,
  idle: 3,
  archived: 4,
};

const STATUS_LABELS: Record<SessionStatus, string> = {
  needs_approval: 'Needs Approval',
  running: 'Running',
  error: 'Error',
  idle: 'Idle',
  archived: 'Archived',
};

export function isAutomatedSession(session: SessionSummary): boolean {
  const src = (session.source ?? '').trim().toLowerCase();
  if (AUTOMATED_SOURCES.has(src)) return true;
  if (session.title.trim().toLowerCase() === 'bot chat') return true;
  return false;
}

/**
 * Hermes `:8642` `/v1/runs` only admits turns to sessions owned by `api_server` or `bot_room`.
 * Sessions created on other surfaces (`local`, `cli`, `telegram`, `discord`, etc.) must be
 * forked into an `api_server` branch before sending new turns.
 */
export function isWritableApiSession(session: Pick<SessionSummary, 'source'>): boolean {
  const src = (session.source ?? '').trim().toLowerCase();
  return src === '' || src === 'api_server' || src === 'bot_room';
}

export function filterSessions(
  sessions: SessionSummary[],
  opts: SessionFilterOptions,
): SessionSummary[] {
  const needle = (opts.search ?? '').trim().toLowerCase();

  return sessions.filter((s) => {
    if (!opts.showArchived && (s.archived || s.status === 'archived')) {
      return false;
    }
    if (opts.pinnedOnly && !s.pinned) {
      return false;
    }
    if (opts.hideAutomated && isAutomatedSession(s)) {
      return false;
    }
    if (opts.hostId && s.hostId !== opts.hostId) {
      return false;
    }
    if (opts.agentId && s.agentId !== opts.agentId) {
      return false;
    }
    if (opts.projectName && s.projectName !== opts.projectName) {
      return false;
    }
    if (needle) {
      const haystack = [
        s.title,
        s.preview,
        s.agentName,
        s.projectName,
        s.projectInferred ? 'inferred' : '',
        s.gitBranch ?? '',
        s.model ?? '',
        s.cwd ?? '',
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(needle)) {
        return false;
      }
    }
    return true;
  });
}

export function collectUniqueProjects(sessions: SessionSummary[]): string[] {
  const set = new Set<string>();
  for (const s of sessions) {
    if (s.projectName && s.projectName.trim()) {
      set.add(s.projectName.trim());
    }
  }
  return [...set].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

export function formatRelativeTime(timestampSec: number, nowSec?: number): string {
  if (!timestampSec || timestampSec <= 0) return '—';
  const now = nowSec ?? Math.floor(Date.now() / 1000);
  const diff = Math.max(0, now - timestampSec);
  if (diff < 60) return 'now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86_400) return `${Math.floor(diff / 3600)}h`;
  if (diff < 86_400 * 14) return `${Math.floor(diff / 86_400)}d`;
  if (diff < 86_400 * 60) return `${Math.floor(diff / (86_400 * 7))}w`;
  return `${Math.floor(diff / (86_400 * 30))}mo`;
}

export function formatModelBadge(model: string | null | undefined): string | null {
  if (!model) return null;
  let clean = model.trim();
  if (!clean) return null;
  // Strip provider prefix like "anthropic/" or "google/"
  const slash = clean.lastIndexOf('/');
  if (slash !== -1 && slash + 1 < clean.length) {
    clean = clean.slice(slash + 1);
  }
  // Strip context brackets like "[1m]"
  clean = clean.replace(/\[[^\]]+\]/g, '').trim();
  if (clean.length <= 22) return clean;
  return `${clean.slice(0, 21)}…`;
}

export function updatedBucket(
  timestampSec: number,
  nowSec: number,
): { key: string; label: string; rank: number } {
  const ageSec = Math.max(0, nowSec - timestampSec);
  const day = 86_400;
  if (ageSec < day) return { key: 'today', label: 'Today', rank: 0 };
  if (ageSec < day * 2) return { key: 'yesterday', label: 'Yesterday', rank: 1 };
  if (ageSec < day * 7) return { key: 'week', label: 'This Week', rank: 2 };
  return { key: 'older', label: 'Older', rank: 3 };
}

export function compareSessions(
  a: SessionSummary,
  b: SessionSummary,
  orderBy: OrderByDial,
  direction: OrderDirection,
): number {
  // Pinned sessions always stay surfaced within their group.
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;

  let cmp = 0;
  switch (orderBy) {
    case 'updated':
      cmp = a.updatedAt - b.updatedAt;
      break;
    case 'created':
      cmp = a.createdAt - b.createdAt;
      break;
    case 'status':
      // Lower priority number = more urgent; invert so 'desc' puts urgent first.
      cmp = STATUS_PRIORITY[b.status] - STATUS_PRIORITY[a.status];
      if (cmp === 0) cmp = a.updatedAt - b.updatedAt;
      break;
    case 'agent':
      cmp = a.agentName.localeCompare(b.agentName, undefined, { sensitivity: 'base' });
      break;
    case 'project':
      cmp = a.projectName.localeCompare(b.projectName, undefined, { sensitivity: 'base' });
      break;
    case 'title':
      cmp = a.title.localeCompare(b.title, undefined, { sensitivity: 'base' });
      break;
  }

  if (cmp === 0) {
    cmp = a.updatedAt - b.updatedAt;
  }

  return direction === 'desc' ? -cmp : cmp;
}

export function organizeSessions(
  sessions: SessionSummary[],
  opts: {
    groupBy: GroupByDial;
    orderBy: OrderByDial;
    direction: OrderDirection;
    nowSec?: number;
  },
): SessionGroup[] {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const sorted = [...sessions].sort((a, b) =>
    compareSessions(a, b, opts.orderBy, opts.direction),
  );

  if (opts.groupBy === 'none') {
    return [{ key: 'all', label: 'All Sessions', sessions: sorted }];
  }

  const buckets = new Map<
    string,
    { label: string; rank: number; latestUpdated: number; sessions: SessionSummary[] }
  >();

  for (const session of sorted) {
    let key: string;
    let label: string;
    let rank = 100;

    switch (opts.groupBy) {
      case 'project': {
        const name = (session.projectName || 'Unassigned').trim();
        const isUnassigned = name.toLowerCase() === UNASSIGNED_GROUP_KEY;
        key = isUnassigned ? UNASSIGNED_GROUP_KEY : name.toLowerCase();
        label = isUnassigned ? 'Unassigned' : name;
        rank = isUnassigned ? 900 : 100;
        break;
      }
      case 'agent':
        key = `${session.hostId}:${session.agentId}`;
        label = session.agentName;
        break;
      case 'updated': {
        const b = updatedBucket(session.updatedAt, nowSec);
        key = b.key;
        label = b.label;
        rank = b.rank;
        break;
      }
      case 'status':
        key = session.status;
        label = STATUS_LABELS[session.status];
        rank = STATUS_PRIORITY[session.status];
        break;
    }

    const existing = buckets.get(key);
    if (existing) {
      existing.sessions.push(session);
      if (session.updatedAt > existing.latestUpdated) {
        existing.latestUpdated = session.updatedAt;
      }
    } else {
      buckets.set(key, {
        label,
        rank,
        latestUpdated: session.updatedAt,
        sessions: [session],
      });
    }
  }

  return [...buckets.entries()]
    .sort(([, a], [, b]) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (opts.groupBy === 'project' || opts.groupBy === 'agent') {
        if (opts.orderBy === 'title') {
          const cmp = a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
          return opts.direction === 'desc' ? -cmp : cmp;
        }
        if (a.latestUpdated !== b.latestUpdated) {
          return b.latestUpdated - a.latestUpdated;
        }
      }
      return a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
    })
    .map(([key, bucket]) => ({
      key,
      label: bucket.label,
      sessions: bucket.sessions,
    }));
}

export function normalizePathKey(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function findMatchingProject(
  pathStr: string | null | undefined,
  projects: ProjectConfig[],
): ProjectConfig | undefined {
  const trimmed = pathStr?.trim();
  if (!trimmed) return undefined;
  const norm = normalizePathKey(trimmed);
  if (!norm) return undefined;
  let best: ProjectConfig | undefined;
  for (const p of projects) {
    const pNorm = normalizePathKey(p.path);
    if (!pNorm) continue;
    if (norm === pNorm || norm.startsWith(`${pNorm}/`)) {
      if (!best || p.path.length > best.path.length) {
        best = p;
      }
    }
  }
  return best;
}

function folderBasename(pathStr: string): string {
  const cleaned = pathStr.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = cleaned.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? pathStr.trim();
}

export interface DerivedSessionProject {
  projectName: string;
  projectInferred: boolean;
}

/**
 * Mirrors Rust `derive_project`: uses recorded `gitRepoRoot`/`cwd` first, then falls back
 * to the agent's configured `defaultProject` (visibly marked `projectInferred: true`),
 * or `Unassigned` when neither is available.
 */
export function deriveSessionProject(
  input: {
    cwd?: string | null;
    gitRepoRoot?: string | null;
    agentDefaultProject?: string | null;
  },
  projects: ProjectConfig[],
): DerivedSessionProject {
  const recorded = input.gitRepoRoot?.trim() || input.cwd?.trim();
  if (recorded) {
    const matched = findMatchingProject(recorded, projects);
    return {
      projectName: matched?.name ?? folderBasename(recorded),
      projectInferred: false,
    };
  }

  const fallback = input.agentDefaultProject?.trim();
  if (fallback) {
    const matched = findMatchingProject(fallback, projects);
    return {
      projectName: matched?.name ?? folderBasename(fallback),
      projectInferred: true,
    };
  }

  return {
    projectName: 'Unassigned',
    projectInferred: false,
  };
}

export interface ProjectBadgeInfo {
  name: string;
  inferred: boolean;
  label: string;
  tooltip: string;
}

export function getProjectBadgeInfo(
  session: Pick<SessionSummary, 'projectName' | 'projectInferred' | 'cwd'>,
): ProjectBadgeInfo {
  const name = (session.projectName || 'Unassigned').trim() || 'Unassigned';
  const inferred = Boolean(session.projectInferred);
  if (inferred) {
    return {
      name,
      inferred: true,
      label: `${name} (inferred)`,
      tooltip:
        'Inferred from agent default folder — no working folder was recorded for this session',
    };
  }
  if (name.toLowerCase() === UNASSIGNED_GROUP_KEY) {
    return {
      name: 'Unassigned',
      inferred: false,
      label: 'Unassigned',
      tooltip: 'No working folder recorded for this session and no agent default folder configured',
    };
  }
  return {
    name,
    inferred: false,
    label: name,
    tooltip: session.cwd ?? name,
  };
}

export function resolveProjectPathForSession(
  session: Pick<SessionSummary, 'cwd' | 'projectName' | 'agentId'> | null | undefined,
  projects: ProjectConfig[],
  agents: AgentConfig[],
): string | undefined {
  if (!session) return undefined;
  const recorded = session.cwd?.trim();
  if (recorded) return recorded;

  const projectName = session.projectName?.trim().toLowerCase();
  if (projectName && projectName !== UNASSIGNED_GROUP_KEY) {
    const configured = projects.find((p) => p.name.trim().toLowerCase() === projectName);
    if (configured?.path.trim()) return configured.path.trim();
  }

  const agentDefault = agents.find((a) => a.id === session.agentId)?.defaultProject?.trim();
  if (agentDefault) return agentDefault;

  return undefined;
}

export interface ResolveNewSessionCwdInput {
  customCwd?: string | null;
  selectedProjectPath?: string | null;
  contextProjectPath?: string | null;
  agent?: Pick<AgentConfig, 'defaultProject'> | null;
}

export function resolveNewSessionCwd(input: ResolveNewSessionCwdInput): string | undefined {
  const candidates = [
    input.customCwd,
    input.selectedProjectPath,
    input.contextProjectPath,
    input.agent?.defaultProject,
  ];
  for (const raw of candidates) {
    const trimmed = raw?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

export function buildCreateSessionRequest(input: {
  title?: string | null;
  customCwd?: string | null;
  selectedProjectPath?: string | null;
  contextProjectPath?: string | null;
  agent?: Pick<AgentConfig, 'defaultProject'> | null;
  selectedModel?: string | null;
}): CreateSessionRequest {
  const cwd = resolveNewSessionCwd({
    customCwd: input.customCwd,
    selectedProjectPath: input.selectedProjectPath,
    contextProjectPath: input.contextProjectPath,
    agent: input.agent,
  });

  let provider: string | undefined;
  let model: string | undefined;
  if (input.selectedModel && input.selectedModel.includes('::')) {
    const [p, m] = input.selectedModel.split('::', 2);
    provider = p || undefined;
    model = m || undefined;
  }

  const trimmedTitle = input.title?.trim();
  return {
    title: trimmedTitle || undefined,
    cwd,
    provider,
    model,
  };
}

/** Key of the fixed group for sessions with no project; it is never reordered. */
export const UNASSIGNED_GROUP_KEY = 'unassigned';

export function isReorderableProjectKey(key: string): boolean {
  return key !== UNASSIGNED_GROUP_KEY;
}

/**
 * Apply a saved custom project order to automatically ordered project groups.
 *
 * - Groups whose key is in `savedOrder` come first, in that order.
 * - Groups not in `savedOrder` follow in their existing (automatic) order.
 * - Saved keys that match no group are ignored.
 * - Fixed groups (Unassigned) keep the position they already had.
 */
export function applyProjectOrder<T extends { key: string }>(
  groups: T[],
  savedOrder: readonly string[],
): T[] {
  if (savedOrder.length === 0) return groups;

  const movable = groups.filter((g) => isReorderableProjectKey(g.key));
  const byKey = new Map(movable.map((g) => [g.key, g]));
  const ordered: T[] = [];
  const placed = new Set<string>();

  for (const key of savedOrder) {
    const group = byKey.get(key);
    if (group && !placed.has(key)) {
      ordered.push(group);
      placed.add(key);
    }
  }
  for (const group of movable) {
    if (!placed.has(group.key)) ordered.push(group);
  }

  let next = 0;
  return groups.map((g) => (isReorderableProjectKey(g.key) ? ordered[next++] : g));
}

/** Move one item to a new index, clamped to the list bounds. Returns a new array. */
export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  const result = [...items];
  if (from < 0 || from >= result.length) return result;
  const target = Math.max(0, Math.min(result.length - 1, to));
  const [item] = result.splice(from, 1);
  result.splice(target, 0, item);
  return result;
}

/**
 * Compute the custom order to save after moving `key` to `toIndex` within the project
 * groups currently on screen (`visibleKeys`, in displayed order).
 *
 * Saved keys that are not on screen right now (a project whose sessions are all hidden,
 * or one that no longer exists) are kept next to their previous saved neighbour, so a
 * project that reappears later returns to the place the user gave it.
 */
export function reorderProjectKeys(
  savedOrder: readonly string[],
  visibleKeys: readonly string[],
  key: string,
  toIndex: number,
): string[] {
  const saved = [...new Set(savedOrder)];
  const from = visibleKeys.indexOf(key);
  if (from < 0) return saved;

  const next = moveItem(visibleKeys, from, toIndex);
  const visible = new Set(visibleKeys);

  saved.forEach((savedKey, i) => {
    if (visible.has(savedKey)) return;
    const anchor = i > 0 ? next.indexOf(saved[i - 1]) : -1;
    next.splice(anchor + 1, 0, savedKey);
  });

  return next;
}
