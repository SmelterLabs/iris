import type {
  AgentConfig,
  CreateSessionRequest,
  GroupByDial,
  OrderByDial,
  OrderDirection,
  ProjectConfig,
  ProjectOrderMode,
  SessionGroup,
  SessionLinkStatus,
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

const INTERNAL_SOURCES = new Set(['tool', 'subagent', 'delegate']);

/** True for internal worker sessions (`tool`, `subagent`, `delegate`) excluded from the sidebar. */
export function isInternalSessionSource(source: string | null | undefined): boolean {
  return INTERNAL_SOURCES.has((source ?? '').trim().toLowerCase());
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

/**
 * Urgency of a session for the Status ordering, lower first: waiting for approval,
 * running, failed, unread, read, archived.
 */
export function statusPriority(session: Pick<SessionSummary, 'status' | 'unread'>): number {
  switch (session.status) {
    case 'needs_approval':
      return 0;
    case 'running':
      return 1;
    case 'error':
      return 2;
    case 'archived':
      return 5;
    default:
      return session.unread ? 3 : 4;
  }
}

/** Groups of the Status grouping, in display order. */
function statusGroup(session: Pick<SessionSummary, 'status' | 'unread'>): {
  key: string;
  label: string;
  rank: number;
} {
  if (isWorkingStatus(session.status)) return { key: 'working', label: 'Working', rank: 0 };
  if (session.status === 'error') return { key: 'failed', label: 'Failed', rank: 1 };
  if (session.unread) return { key: 'unread', label: 'Unread', rank: 2 };
  return { key: 'done', label: 'Done', rank: 3 };
}

/** The sidebar view a new installation starts with, and what "Reset to defaults" restores. */
export const DEFAULT_SESSION_VIEW: {
  groupBy: GroupByDial;
  orderBy: OrderByDial;
  orderDirection: OrderDirection;
} = { groupBy: 'updated', orderBy: 'updated', orderDirection: 'desc' };

/** Sessions shown under a project or agent header before "Show all" is clicked. */
export const GROUP_PREVIEW_COUNT = 3;

/** A session waiting for an approval or an answer, or one that failed. */
export function sessionNeedsUser(session: Pick<SessionSummary, 'status'>): boolean {
  return session.status === 'needs_approval' || session.status === 'error';
}

/**
 * The sessions a project or agent group lists before "Show all" is clicked: the first
 * `GROUP_PREVIEW_COUNT`, plus every other one that is unread, needs the user or is kept by
 * `keep`. The extras have no limit, and the order of `sessions` is unchanged.
 */
export function previewSessions(
  sessions: readonly SessionSummary[],
  keep: (session: SessionSummary) => boolean = () => false,
): SessionSummary[] {
  return sessions.filter(
    (s, i) => i < GROUP_PREVIEW_COUNT || Boolean(s.unread) || sessionNeedsUser(s) || keep(s),
  );
}

export function isSessionViewCustomized(view: {
  groupBy: GroupByDial;
  orderBy: OrderByDial;
  orderDirection: OrderDirection;
}): boolean {
  return (
    view.groupBy !== DEFAULT_SESSION_VIEW.groupBy ||
    view.orderBy !== DEFAULT_SESSION_VIEW.orderBy ||
    view.orderDirection !== DEFAULT_SESSION_VIEW.orderDirection
  );
}

/** A session with a turn in flight or waiting on the user. */
export function isWorkingStatus(status: SessionStatus): boolean {
  return status === 'needs_approval' || status === 'running';
}

export function isAutomatedSession(session: SessionSummary): boolean {
  const src = (session.source ?? '').trim().toLowerCase();
  if (AUTOMATED_SOURCES.has(src)) return true;
  if (session.title.trim().toLowerCase() === 'bot chat') return true;
  return false;
}

/**
 * Hermes `:8642` `/v1/runs` only admits turns to sessions owned by `api_server` or `bot_room`.
 * Sessions created on other surfaces (`local`, `cli`, `telegram`, `discord`, etc.) must be
 * forked into an `api_server` branch before sending new turns over the HTTP API. Whether a
 * message can be sent as it is, by either way, is `canSendDirectly`.
 */
export function isWritableApiSession(session: Pick<SessionSummary, 'source'>): boolean {
  const src = (session.source ?? '').trim().toLowerCase();
  return src === '' || src === 'api_server' || src === 'bot_room';
}

/**
 * Agents whose host runs in native gateway mode, from the answer of `get_session_links`.
 * Native hosts never silently fall back to the HTTP API, so an agent in native mode stays
 * in this set even if its gateway is temporarily unavailable.
 */
export function sessionConnectionAgents(links: readonly SessionLinkStatus[]): ReadonlySet<string> {
  return new Set(
    links.filter((link) => link.mode === 'session').map((link) => link.agentId),
  );
}

/**
 * Sources of the sessions a gateway's session connection runs: its own (`local`), and the
 * ones its terminal and desktop clients create, which become `local` with their first turn.
 */
const CONNECTION_SOURCES = new Set(['local', 'tui', 'gui']);

/** Whether the session is run over its gateway's session connection. */
export function runsOverSessionConnection(
  session: Pick<SessionSummary, 'source' | 'agentId'>,
  connectionAgents: ReadonlySet<string>,
): boolean {
  const src = (session.source ?? '').trim().toLowerCase();
  return CONNECTION_SOURCES.has(src) && connectionAgents.has(session.agentId);
}

/**
 * Whether a message can be sent into the session as it is. A session the HTTP API owns
 * always can. One of the gateway's own can when its agent runs over the session connection.
 * Anything else is forked first.
 */
export function canSendDirectly(
  session: Pick<SessionSummary, 'source' | 'agentId'>,
  connectionAgents: ReadonlySet<string>,
): boolean {
  return isWritableApiSession(session) || runsOverSessionConnection(session, connectionAgents);
}

/**
 * Whether a chat is an older HTTP-API (`api_server`) conversation on an agent that now
 * runs native gateway sessions. Older chats still open and accept messages, but stay
 * clearly marked so they can be told apart from native sessions.
 */
export function isOlderApiChat(
  session: Pick<SessionSummary, 'source' | 'agentId'>,
  connectionAgents: ReadonlySet<string>,
): boolean {
  const src = (session.source ?? '').trim().toLowerCase();
  return src === 'api_server' && connectionAgents.has(session.agentId);
}

export function filterSessions(
  sessions: readonly SessionSummary[],
  opts: SessionFilterOptions,
): SessionSummary[] {
  const needle = (opts.search ?? '').trim().toLowerCase();

  return sessions.filter((s) => {
    if (INTERNAL_SOURCES.has((s.source ?? '').trim().toLowerCase())) return false;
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

const DAY_MS = 86_400_000;

function localDayStartMs(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** First day of the week for the user's locale (0 = Sunday); Monday when unknown. */
export function localeWeekStartDay(): number {
  try {
    const locale = new Intl.Locale(new Intl.DateTimeFormat().resolvedOptions().locale) as Intl.Locale & {
      weekInfo?: { firstDay?: number };
      getWeekInfo?: () => { firstDay?: number };
    };
    const firstDay = (locale.getWeekInfo?.() ?? locale.weekInfo)?.firstDay;
    if (typeof firstDay === 'number') return firstDay % 7;
  } catch {
    // Older runtimes: fall through to Monday.
  }
  return 1;
}

const LOCALE_WEEK_START = localeWeekStartDay();

// Building a formatter costs far more than using it, and one is needed for every session older
// than this month. They are given the local calendar day as a UTC one: a formatter keeps the
// time zone it was built in, and this computer can move to another while Iris runs.
const MONTH_NAME = new Intl.DateTimeFormat(undefined, { month: 'long', timeZone: 'UTC' });
const MONTH_AND_YEAR = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });

/**
 * Calendar range a timestamp falls in, relative to now: earlier today, yesterday,
 * earlier this week, last week, earlier this month, then one range per month (with the
 * year once it differs from the current one). `rank` orders ranges newest first.
 */
export function calendarBucket(
  timestampSec: number,
  nowSec: number,
  weekStartsOn = 1,
): { key: string; label: string; rank: number } {
  const day = localDayStartMs(timestampSec * 1000);
  const today = localDayStartMs(nowSec * 1000);
  // Rounded, so a 23- or 25-hour day around a clock change still counts as one day.
  const dayDiff = Math.round((today - day) / DAY_MS);

  if (dayDiff <= 0) return { key: 'today', label: 'Earlier today', rank: 0 };
  if (dayDiff === 1) return { key: 'yesterday', label: 'Yesterday', rank: 1 };

  const now = new Date(today);
  const daysIntoWeek = (now.getDay() - weekStartsOn + 7) % 7;
  if (dayDiff <= daysIntoWeek) return { key: 'this-week', label: 'Earlier this week', rank: 2 };
  if (dayDiff <= daysIntoWeek + 7) return { key: 'last-week', label: 'Last week', rank: 3 };

  const d = new Date(day);
  const monthsAgo = (now.getFullYear() - d.getFullYear()) * 12 + now.getMonth() - d.getMonth();
  if (monthsAgo <= 0) return { key: 'this-month', label: 'Earlier this month', rank: 4 };

  const sameYear = d.getFullYear() === now.getFullYear();
  const label = (sameYear ? MONTH_NAME : MONTH_AND_YEAR).format(
    Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()),
  );
  return { key: `month-${d.getFullYear()}-${d.getMonth() + 1}`, label, rank: 4 + monthsAgo };
}

const HEAD_TARGET_SESSIONS = 5;
const HEAD_MIN_BREAK_SEC = 30 * 60;
const HEAD_MAX_GAP_SEC = 8 * 3600;

/**
 * Oldest timestamp that still belongs to the unlabelled "most recent" run at the top of
 * the Updated grouping.
 *
 * The run is the newest stretch of activity, ended at a real pause: candidate ends are
 * gaps of at least 30 minutes, the run never continues across a gap of more than
 * 8 hours, and among the candidates the one leaving closest to five sessions wins.
 *
 * Returns `-Infinity` when every session belongs to the run, and `Infinity` when there
 * is no separate run (it would only repeat the first calendar range).
 */
export function recentRunCutoff(timestampsSec: number[], nowSec: number, weekStartsOn = 1): number {
  const times = [...timestampsSec].sort((a, b) => b - a);
  let best = -1;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestEndsRun = false;

  for (let i = 1; i < times.length; i += 1) {
    const gap = times[i - 1] - times[i];
    const endsRun = gap > HEAD_MAX_GAP_SEC;
    if (gap >= HEAD_MIN_BREAK_SEC || endsRun) {
      // A cut here leaves `i` sessions in the run.
      const score = Math.abs(Math.log(i / HEAD_TARGET_SESSIONS));
      if (score < bestScore) {
        bestScore = score;
        best = i;
        bestEndsRun = endsRun;
      }
    }
    if (endsRun) break;
  }

  if (best === -1) return Number.NEGATIVE_INFINITY;
  if (
    bestEndsRun &&
    calendarBucket(times[0], nowSec, weekStartsOn).key ===
      calendarBucket(times[best], nowSec, weekStartsOn).key
  ) {
    return Number.POSITIVE_INFINITY;
  }
  return times[best - 1];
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
      cmp = statusPriority(b) - statusPriority(a);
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

/**
 * Whether project or agent groups are listed by name. Group order follows the ordering
 * when it names the groups themselves (title, or the dimension being grouped by);
 * otherwise the most recently active group comes first.
 */
export function groupsOrderedByName(groupBy: GroupByDial, orderBy: OrderByDial): boolean {
  return (
    orderBy === 'title' ||
    (groupBy === 'project' && orderBy === 'project') ||
    (groupBy === 'agent' && orderBy === 'agent')
  );
}

export function organizeSessions(
  sessions: SessionSummary[],
  opts: {
    groupBy: GroupByDial;
    orderBy: OrderByDial;
    direction: OrderDirection;
    nowSec?: number;
    /** First day of the week (0 = Sunday) for the Updated grouping; locale default. */
    weekStartsOn?: number;
  },
): SessionGroup[] {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const sorted = [...sessions].sort((a, b) =>
    compareSessions(a, b, opts.orderBy, opts.direction),
  );

  if (opts.groupBy === 'none') {
    return [{ key: 'all', label: 'All Sessions', sessions: sorted, headless: true }];
  }

  const weekStartsOn = opts.weekStartsOn ?? LOCALE_WEEK_START;
  const recentCutoff =
    opts.groupBy === 'updated'
      ? recentRunCutoff(
          sorted.map((s) => s.updatedAt),
          nowSec,
          weekStartsOn,
        )
      : 0;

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
        if (session.updatedAt >= recentCutoff) {
          key = 'recent';
          label = 'Recent';
          rank = -1;
          break;
        }
        const b = calendarBucket(session.updatedAt, nowSec, weekStartsOn);
        key = b.key;
        label = b.label;
        rank = b.rank;
        break;
      }
      case 'status': {
        ({ key, label, rank } = statusGroup(session));
        break;
      }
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

  const byName = groupsOrderedByName(opts.groupBy, opts.orderBy);

  return [...buckets.entries()]
    .sort(([, a], [, b]) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (opts.groupBy === 'project' || opts.groupBy === 'agent') {
        if (byName) {
          const cmp = a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
          return opts.direction === 'desc' ? -cmp : cmp;
        }
        if (a.latestUpdated !== b.latestUpdated) {
          return b.latestUpdated - a.latestUpdated;
        }
      }
      return a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
    })
    .map(([key, bucket], index) => ({
      key,
      label: bucket.label,
      sessions: bucket.sessions,
      // In the Updated grouping the first range is never labelled: a caption only ever
      // separates two ranges.
      ...(opts.groupBy === 'updated' && index === 0 ? { headless: true } : {}),
    }));
}

/**
 * A path or address without the slashes at its end. Not `/\/+$/`: that takes time that grows with
 * the square of a run of slashes, and paths come from the gateway. `slashes` names other
 * characters to cut as well, such as the backslash.
 */
export function trimEndSlashes(path: string, slashes = '/'): string {
  let end = path.length;
  while (end > 0 && slashes.includes(path[end - 1])) end -= 1;
  return path.slice(0, end);
}

export function normalizePathKey(raw: string): string {
  return trimEndSlashes(raw.trim().replace(/\\/g, '/')).toLowerCase();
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
  let bestLen = -1;
  for (const p of projects) {
    const pNorm = normalizePathKey(p.path);
    if (!pNorm) continue;
    if (norm === pNorm || norm.startsWith(`${pNorm}/`)) {
      if (!best || pNorm.length > bestLen) {
        best = p;
        bestLen = pNorm.length;
      }
    }
  }
  return best;
}

function folderBasename(pathStr: string): string {
  const cleaned = trimEndSlashes(pathStr.trim().replace(/\\/g, '/'));
  const parts = cleaned.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? pathStr.trim();
}

export interface DerivedSessionProject {
  projectName: string;
  projectInferred: boolean;
}

/**
 * Mirrors Rust `derive_project`: prefers a configured project matching `cwd` (so a nested
 * project inside a parent git repository stays in its own group), otherwise uses recorded
 * `gitRepoRoot`/`cwd`, then falls back to the agent's configured `defaultProject` (visibly
 * marked `projectInferred: true`), or `Unassigned` when neither is available.
 */
export function deriveSessionProject(
  input: {
    cwd?: string | null;
    gitRepoRoot?: string | null;
    agentDefaultProject?: string | null;
  },
  projects: ProjectConfig[],
): DerivedSessionProject {
  const cwd = input.cwd?.trim();
  const repoRoot = input.gitRepoRoot?.trim();
  if (cwd) {
    const matchedCwd = findMatchingProject(cwd, projects);
    if (matchedCwd) {
      return {
        projectName: matchedCwd.name,
        projectInferred: false,
      };
    }
  }

  const recorded = repoRoot || cwd;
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

/**
 * Resolve the folder path for a sidebar project group when starting a new session from its `+`
 * button. Never falls back to an agent default for the `Unassigned` group.
 */
export function resolveProjectPathForGroup(
  groupKey: string,
  groupLabel: string,
  groupSessions: readonly Pick<SessionSummary, 'cwd' | 'gitRepoRoot' | 'agentId'>[],
  projects: readonly ProjectConfig[],
  agents: readonly AgentConfig[],
): string | undefined {
  if (groupKey === UNASSIGNED_GROUP_KEY) return undefined;

  const labelKey = groupLabel.trim().toLowerCase();
  if (labelKey && labelKey !== UNASSIGNED_GROUP_KEY) {
    const configured = projects.find((p) => p.name.trim().toLowerCase() === labelKey);
    if (configured?.path.trim()) return configured.path.trim();
  }

  const repoRoot = groupSessions.find((s) => s.gitRepoRoot?.trim())?.gitRepoRoot?.trim();
  if (repoRoot) return repoRoot;

  const recorded = groupSessions.find((s) => s.cwd?.trim())?.cwd?.trim();
  if (recorded) return recorded;

  const sample = groupSessions[0];
  if (sample) {
    const agentDefault = agents.find((a) => a.id === sample.agentId)?.defaultProject?.trim();
    if (agentDefault) return agentDefault;
  }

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

/**
 * The project order mode to use for a stored value. A config file written before the
 * setting existed has none: a saved order then means the list was arranged by hand
 * (`manual`), and no saved order means it was in automatic order (`recent`), so the list
 * looks the same as before.
 */
export function parseProjectOrderMode(
  value: unknown,
  savedOrder: readonly string[],
): ProjectOrderMode {
  if (value === 'manual' || value === 'recent') return value;
  return savedOrder.length > 0 ? 'manual' : 'recent';
}

/**
 * A first manual order: the projects on screen (`visibleKeys`) in the order shown, with
 * the projects a filter hides (the rest of `allKeys`, every project in automatic order)
 * kept next to their neighbour, so no project is left without a place.
 */
export function seedProjectOrder(
  allKeys: readonly string[],
  visibleKeys: readonly string[],
): string[] {
  if (visibleKeys.length === 0) return [...new Set(allKeys)];
  // A move of the first key to the first place changes nothing and merges the two lists.
  return reorderProjectKeys(allKeys, visibleKeys, visibleKeys[0], 0);
}

/**
 * The order to save after moving `key` to `toIndex` among the project groups on screen.
 * In `manual` mode the saved order is edited (`reorderProjectKeys`). In `recent` mode,
 * or with nothing saved yet, the move starts a new manual order from what is on screen,
 * replacing any older saved one; `allKeys` (every project, in automatic order) gives the
 * projects a filter hides their place in it.
 */
export function projectOrderAfterMove(
  mode: ProjectOrderMode,
  savedOrder: readonly string[],
  visibleKeys: readonly string[],
  key: string,
  toIndex: number,
  allKeys: readonly string[] = [],
): string[] {
  const base = mode === 'manual' && savedOrder.length > 0 ? savedOrder : allKeys;
  return reorderProjectKeys(base, visibleKeys, key, toIndex);
}

/**
 * Where a dragged group would be inserted: the number of groups whose vertical middle
 * lies above the pointer. `blocks` are the groups in displayed order, each measured over
 * its header and the sessions under it, so a drop anywhere on a neighbour counts.
 */
export function insertionSlot(
  pointerY: number,
  blocks: readonly { top: number; height: number }[],
): number {
  let slot = 0;
  for (const block of blocks) {
    if (pointerY > block.top + block.height / 2) slot += 1;
  }
  return slot;
}

/**
 * Group keys in the order to keep on screen while the list is held steady. Keys already
 * shown keep their place, keys that are gone are dropped, and a new key goes right after
 * the nearest group that precedes it in `nextKeys` (first when there is none).
 */
export function holdGroupOrder(
  shownKeys: readonly string[],
  nextKeys: readonly string[],
): string[] {
  const next = new Set(nextKeys);
  const result = shownKeys.filter((key) => next.has(key));
  const placed = new Set(result);
  nextKeys.forEach((key, i) => {
    if (placed.has(key)) return;
    let anchor = -1;
    for (let j = i - 1; j >= 0 && anchor < 0; j -= 1) anchor = result.indexOf(nextKeys[j]);
    result.splice(anchor + 1, 0, key);
    placed.add(key);
  });
  return result;
}

/** `groups` rearranged to follow `keys`; every group's key must be in `keys`. */
export function arrangeGroups<T extends { key: string }>(groups: T[], keys: readonly string[]): T[] {
  const rank = new Map(keys.map((key, i) => [key, i]));
  return [...groups].sort((a, b) => (rank.get(a.key) ?? 0) - (rank.get(b.key) ?? 0));
}
