import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  DEFAULT_SESSION_VIEW,
  applyProjectOrder,
  arrangeGroups,
  buildCreateSessionRequest,
  calendarBucket,
  isSessionViewCustomized,
  isWorkingStatus,
  recentRunCutoff,
  collectUniqueProjects,
  deriveSessionProject,
  filterSessions,
  formatRelativeTime,
  getProjectBadgeInfo,
  groupsOrderedByName,
  holdGroupOrder,
  insertionSlot,
  canSendDirectly,
  isOlderApiChat,
  runsOverSessionConnection,
  isWritableApiSession,
  moveItem,
  organizeSessions,
  parseProjectOrderMode,
  previewSessions,
  projectOrderAfterMove,
  reorderProjectKeys,
  seedProjectOrder,
  sessionConnectionAgents,
  resolveProjectPathForGroup,
  resolveProjectPathForSession,
  normalizePathKey,
  trimEndSlashes,
} from './sessions';
import type { AgentConfig, ProjectConfig, SessionSummary } from './types';

function makeSession(overrides: Partial<SessionSummary>): SessionSummary {
  return {
    id: 'sess-1',
    title: 'Sample session',
    preview: 'Preview text',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'Demo App',
    cwd: '/workspace/demo-app',
    gitBranch: 'main',
    model: 'demo-model',
    provider: 'demo-provider',
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_100,
    messageCount: 4,
    source: 'local',
    ...overrides,
  };
}

describe('previewSessions', () => {
  it('lists the first three and every later one that needs attention, in the same order', () => {
    const list = [
      makeSession({ id: 'a' }),
      makeSession({ id: 'b', unread: true }),
      makeSession({ id: 'c' }),
      makeSession({ id: 'd' }),
      makeSession({ id: 'e', status: 'running' }),
      makeSession({ id: 'f', status: 'error' }),
      makeSession({ id: 'g', unread: true }),
      makeSession({ id: 'h', status: 'needs_approval' }),
      makeSession({ id: 'i', status: 'needs_approval', awaiting: 'answer' }),
      makeSession({ id: 'j' }),
    ];
    const ids = (rows: SessionSummary[]) => rows.map((s) => s.id).join('');
    expect(ids(previewSessions(list))).toBe('abcfghi');
    expect(ids(previewSessions(list, (s) => s.id === 'j'))).toBe('abcfghij');
    expect(previewSessions([])).toEqual([]);
  });
});

describe('organizeSessions', () => {
  const now = 1_700_500_000;

  it('groups by project and sorts pinned sessions first', () => {
    const items = [
      makeSession({ id: 'a', projectName: 'Alpha', cwd: '/w/alpha', updatedAt: now - 10 }),
      makeSession({ id: 'b', projectName: 'Alpha', cwd: '/w/alpha', updatedAt: now - 1000, pinned: true }),
      makeSession({ id: 'c', projectName: 'Beta', cwd: '/w/beta', updatedAt: now - 5 }),
    ];

    const groups = organizeSessions(items, {
      groupBy: 'project',
      orderBy: 'updated',
      direction: 'desc',
      nowSec: now,
    });

    // Most-recently-active project group surfaces first (Beta has now - 5 vs Alpha now - 10).
    expect(groups.map((g) => g.label)).toEqual(['Beta', 'Alpha']);
    expect(groups[1].sessions.map((s) => s.id)).toEqual(['b', 'a']);
  });

  it('orders project groups by name when ordering by project or title', () => {
    const items = [
      makeSession({ id: 'a', projectName: 'Alpha', updatedAt: now - 500 }),
      makeSession({ id: 'b', projectName: 'Beta', updatedAt: now - 5 }),
      makeSession({ id: 'c', projectName: 'Unassigned', cwd: null, updatedAt: now - 1 }),
    ];
    const labels = (orderBy: 'project' | 'title' | 'updated', direction: 'asc' | 'desc') =>
      organizeSessions(items, { groupBy: 'project', orderBy, direction, nowSec: now }).map(
        (g) => g.label,
      );

    expect(labels('project', 'asc')).toEqual(['Alpha', 'Beta', 'Unassigned']);
    expect(labels('project', 'desc')).toEqual(['Beta', 'Alpha', 'Unassigned']);
    expect(labels('title', 'asc')).toEqual(['Alpha', 'Beta', 'Unassigned']);
    // Any other ordering lists the most recently active project first.
    expect(labels('updated', 'desc')).toEqual(['Beta', 'Alpha', 'Unassigned']);
  });

  it('groups by status into Working, Failed, Unread and Done', () => {
    const items = [
      makeSession({ id: 'idle', status: 'idle', updatedAt: now }),
      makeSession({ id: 'new', status: 'idle', unread: true, updatedAt: now - 10 }),
      makeSession({ id: 'run', status: 'running', updatedAt: now - 50 }),
      makeSession({ id: 'err', status: 'error', unread: true, updatedAt: now - 60 }),
      makeSession({ id: 'old', status: 'archived', archived: true, updatedAt: now - 90 }),
      makeSession({ id: 'wait', status: 'needs_approval', updatedAt: now - 200 }),
    ];

    const groups = organizeSessions(items, {
      groupBy: 'status',
      orderBy: 'updated',
      direction: 'desc',
      nowSec: now,
    });

    expect(groups.map((g) => `${g.label}:${g.sessions.map((s) => s.id).join(',')}`)).toEqual([
      'Working:run,wait',
      'Failed:err',
      'Unread:new',
      'Done:idle,old',
    ]);
    expect(groups.every((g) => !g.headless)).toBe(true);
  });

  it('lists a flat group without a header when grouping is off', () => {
    const groups = organizeSessions([makeSession({ id: 'a' })], {
      groupBy: 'none',
      orderBy: 'updated',
      direction: 'desc',
      nowSec: now,
    });
    expect(groups).toHaveLength(1);
    expect(groups[0].headless).toBe(true);
  });
});

describe('Updated grouping', () => {
  // Wednesday 17 June 2026, 15:00 local time; weeks start on Monday in these tests.
  const at = (month: number, day: number, hour = 10, minute = 0, year = 2026) =>
    Math.floor(new Date(year, month - 1, day, hour, minute).getTime() / 1000);
  const now = at(6, 17, 15);
  const monthLabel = (ts: number, withYear: boolean) =>
    new Intl.DateTimeFormat(
      undefined,
      withYear ? { month: 'long', year: 'numeric' } : { month: 'long' },
    ).format(new Date(ts * 1000));

  it('names calendar ranges from earlier today back to other years', () => {
    const label = (ts: number) => calendarBucket(ts, now, 1).label;
    expect(label(at(6, 17, 9))).toBe('Earlier today');
    expect(label(at(6, 16, 23))).toBe('Yesterday');
    expect(label(at(6, 15))).toBe('Earlier this week');
    expect(label(at(6, 14))).toBe('Last week');
    expect(label(at(6, 8))).toBe('Last week');
    expect(label(at(6, 7))).toBe('Earlier this month');
    expect(label(at(5, 31))).toBe(monthLabel(at(5, 31), false));
    expect(label(at(12, 5, 10, 0, 2025))).toBe(monthLabel(at(12, 5, 10, 0, 2025), true));
  });

  it('builds no formatter to group a list, however many old sessions it holds', () => {
    const old = Array.from({ length: 300 }, (_, i) =>
      makeSession({ id: `old-${i}`, updatedAt: at(1 + (i % 5), 1 + (i % 28), 10, 0, 2025 + (i % 2)) }),
    );
    const build = vi.spyOn(Intl, 'DateTimeFormat');
    const groups = organizeSessions(old, { groupBy: 'updated', orderBy: 'updated', direction: 'desc', nowSec: now });
    expect(build).not.toHaveBeenCalled();
    build.mockRestore();
    expect(groups.length).toBeGreaterThan(9);
  });

  it('formats month labels via UTC calendar dates so a cached formatter cannot drift across time zones', () => {
    const seen: { arg: number | Date | undefined; timeZone: string }[] = [];
    const descriptor = Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, 'format')!;
    Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', {
      ...descriptor,
      get(this: Intl.DateTimeFormat) {
        const bound = descriptor.get!.call(this) as (value?: number | Date) => string;
        const timeZone = this.resolvedOptions().timeZone;
        return (value?: number | Date) => {
          seen.push({ arg: value, timeZone });
          return bound(value);
        };
      },
    });
    onTestFinished(() => {
      Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', descriptor);
    });

    calendarBucket(at(5, 1, 0, 30), now, 1);
    calendarBucket(at(12, 5, 10, 0, 2025), now, 1);
    expect(seen).toEqual([
      { arg: Date.UTC(2026, 4, 1), timeZone: 'UTC' },
      { arg: Date.UTC(2025, 11, 5), timeZone: 'UTC' },
    ]);
  });

  it('names the month of the local day after the computer moved to another time zone', () => {
    const originalZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const originalOffset = new Date(Date.UTC(2026, 4, 1)).getTimezoneOffset();
    const restoreZone = () => {
      // On Windows, unstubbing (deleting) TZ alone leaves Node stuck on the last stubbed zone
      // unless the original zone is written back before unstubbing.
      vi.stubEnv('TZ', originalZone);
      vi.unstubAllEnvs();
    };
    onTestFinished(restoreZone);

    // May 1 00:30 in UTC+14 is still April everywhere west; May 31 23:30 in UTC-11 is already
    // June everywhere east. Likewise Dec 1 / Dec 31 cross the year boundary for MONTH_AND_YEAR.
    const cases = [
      { zone: 'Pacific/Kiritimati', offset: -840, day: 1, hour: 0, minute: 30 },
      { zone: 'Pacific/Pago_Pago', offset: 660, day: 31, hour: 23, minute: 30 },
    ] as const;
    for (const { zone, offset, day, hour, minute } of cases) {
      vi.stubEnv('TZ', zone);
      expect(new Date(Date.UTC(2026, 4, 1)).getTimezoneOffset()).toBe(offset);
      const nowInZone = at(6, 17, 15);
      const mayEdge = at(5, day, hour, minute);
      expect(calendarBucket(mayEdge, nowInZone, 1)).toMatchObject({
        key: 'month-2026-5',
        label: monthLabel(mayEdge, false),
      });
      const decEdge = at(12, day, hour, minute, 2025);
      expect(calendarBucket(decEdge, nowInZone, 1)).toMatchObject({
        key: 'month-2025-12',
        label: monthLabel(decEdge, true),
      });
    }

    // Verify the restore sequence returns Node's local offset so later tests never see a leaked TZ.
    restoreZone();
    expect(new Date(Date.UTC(2026, 4, 1)).getTimezoneOffset()).toBe(originalOffset);
  });

  it('moves the week boundary with the first day of the week', () => {
    // With Sunday-first weeks, Sunday 14 June belongs to the current week.
    expect(calendarBucket(at(6, 14), now, 0).label).toBe('Earlier this week');
    expect(calendarBucket(at(6, 13), now, 0).label).toBe('Last week');
  });

  it('ranks ranges newest first', () => {
    const ranks = [at(6, 17, 9), at(6, 16), at(6, 15), at(6, 10), at(6, 2), at(5, 5), at(1, 5), at(12, 5, 10, 0, 2025)].map(
      (ts) => calendarBucket(ts, now, 1).rank,
    );
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    expect(new Set(ranks).size).toBe(ranks.length);
  });

  it('ends the most recent run at a real pause, close to five sessions', () => {
    // Three sessions this afternoon and morning, then nothing until yesterday.
    const times = [at(6, 17, 14, 50), at(6, 17, 14, 40), at(6, 17, 9), at(6, 16, 10), at(6, 15, 10)];
    expect(recentRunCutoff(times, now, 1)).toBe(at(6, 17, 9));
  });

  it('keeps an unbroken burst together as one run', () => {
    const times = [0, 5, 10, 15, 20, 25, 28].map((min) => at(6, 17, 14, 30) - min * 60);
    expect(recentRunCutoff(times, now, 1)).toBe(Number.NEGATIVE_INFINITY);
    expect(recentRunCutoff([], now, 1)).toBe(Number.NEGATIVE_INFINITY);
  });

  it('has no separate run when it would only repeat the first calendar range', () => {
    const late = at(6, 17, 23);
    expect(recentRunCutoff([at(6, 17, 22, 50), at(6, 17, 9)], late, 1)).toBe(
      Number.POSITIVE_INFINITY,
    );
  });

  it('lists the recent run without a header, then one group per calendar range', () => {
    const stamps: Record<string, number> = {
      a: at(6, 17, 14, 50),
      b: at(6, 17, 14, 40),
      c: at(6, 17, 9),
      yesterday: at(6, 16, 10),
      week: at(6, 15, 10),
      lastWeek: at(6, 10),
      month: at(6, 2),
      may: at(5, 5),
      lastYear: at(12, 5, 10, 0, 2025),
    };
    const items = Object.entries(stamps).map(([id, updatedAt]) => makeSession({ id, updatedAt }));

    const groups = organizeSessions(items.reverse(), {
      groupBy: 'updated',
      orderBy: 'updated',
      direction: 'desc',
      nowSec: now,
      weekStartsOn: 1,
    });

    expect(groups.map((g) => g.label)).toEqual([
      'Recent',
      'Yesterday',
      'Earlier this week',
      'Last week',
      'Earlier this month',
      monthLabel(stamps.may, false),
      monthLabel(stamps.lastYear, true),
    ]);
    expect(groups[0].sessions.map((s) => s.id)).toEqual(['a', 'b', 'c']);
    expect(groups.map((g) => Boolean(g.headless))).toEqual([true, false, false, false, false, false, false]);
  });

  it('keeps date ranges in place and applies the ordering inside each range', () => {
    const items = [
      makeSession({ id: 'y-b', title: 'Bravo', updatedAt: at(6, 16, 12) }),
      makeSession({ id: 'y-a', title: 'Alpha', updatedAt: at(6, 16, 11) }),
      makeSession({ id: 'w-z', title: 'Zulu', updatedAt: at(6, 15, 12) }),
      makeSession({ id: 'w-c', title: 'Charlie', updatedAt: at(6, 15, 11) }),
    ];
    const groups = organizeSessions(items, {
      groupBy: 'updated',
      orderBy: 'title',
      direction: 'asc',
      nowSec: now,
      weekStartsOn: 1,
    });

    expect(groups.map((g) => g.sessions.map((s) => s.id))).toEqual([
      ['y-a', 'y-b'],
      ['w-c', 'w-z'],
    ]);
    // The first range on screen is never labelled.
    expect(groups.map((g) => Boolean(g.headless))).toEqual([true, false]);
  });
});

describe('session view defaults', () => {
  it('starts grouped and ordered by last update, newest first', () => {
    expect(DEFAULT_SESSION_VIEW).toEqual({
      groupBy: 'updated',
      orderBy: 'updated',
      orderDirection: 'desc',
    });
    expect(isSessionViewCustomized(DEFAULT_SESSION_VIEW)).toBe(false);
    expect(isSessionViewCustomized({ ...DEFAULT_SESSION_VIEW, groupBy: 'project' })).toBe(true);
    expect(isSessionViewCustomized({ ...DEFAULT_SESSION_VIEW, orderBy: 'title' })).toBe(true);
    expect(isSessionViewCustomized({ ...DEFAULT_SESSION_VIEW, orderDirection: 'asc' })).toBe(true);
  });

  it('treats running and waiting sessions as working', () => {
    expect(isWorkingStatus('running')).toBe(true);
    expect(isWorkingStatus('needs_approval')).toBe(true);
    expect(isWorkingStatus('idle')).toBe(false);
    expect(isWorkingStatus('error')).toBe(false);
    expect(isWorkingStatus('archived')).toBe(false);
  });
});

describe('organizeSessions ordering', () => {
  const now = 1_700_500_000;

  it('surfaces needs_approval before running and idle when ordering by status', () => {
    const items = [
      makeSession({ id: 'idle', status: 'idle', updatedAt: now }),
      makeSession({ id: 'run', status: 'running', updatedAt: now - 50 }),
      makeSession({ id: 'wait', status: 'needs_approval', updatedAt: now - 200 }),
    ];

    const groups = organizeSessions(items, {
      groupBy: 'none',
      orderBy: 'status',
      direction: 'desc',
      nowSec: now,
    });

    expect(groups[0].sessions.map((s) => s.id)).toEqual(['wait', 'run', 'idle']);
  });

  it('orders unread after failed and before read sessions when ordering by status', () => {
    const items = [
      makeSession({ id: 'old', status: 'archived', archived: true, updatedAt: now }),
      makeSession({ id: 'read', status: 'idle', updatedAt: now }),
      makeSession({ id: 'unread-old', status: 'idle', unread: true, updatedAt: now - 500 }),
      makeSession({ id: 'unread-new', status: 'idle', unread: true, updatedAt: now - 100 }),
      makeSession({ id: 'failed', status: 'error', unread: true, updatedAt: now - 300 }),
      makeSession({ id: 'run', status: 'running', updatedAt: now - 400 }),
      makeSession({ id: 'wait', status: 'needs_approval', updatedAt: now - 900 }),
    ];
    const order = (direction: 'asc' | 'desc') =>
      organizeSessions(items, { groupBy: 'none', orderBy: 'status', direction, nowSec: now })[0]
        .sessions.map((s) => s.id);

    expect(order('desc')).toEqual([
      'wait',
      'run',
      'failed',
      'unread-new',
      'unread-old',
      'read',
      'old',
    ]);
    expect(order('asc')).toEqual([
      'old',
      'read',
      'unread-old',
      'unread-new',
      'failed',
      'run',
      'wait',
    ]);
  });

  it('groups by agent across hosts', () => {
    const items = [
      makeSession({ id: '1', hostId: 'h1', agentId: 'a1', agentName: 'Alpha' }),
      makeSession({ id: '2', hostId: 'h2', agentId: 'a2', agentName: 'Beta' }),
      makeSession({ id: '3', hostId: 'h1', agentId: 'a1', agentName: 'Alpha' }),
    ];

    const groups = organizeSessions(items, {
      groupBy: 'agent',
      orderBy: 'title',
      direction: 'asc',
      nowSec: now,
    });

    expect(groups.map((g) => `${g.label}:${g.sessions.length}`)).toEqual(['Alpha:2', 'Beta:1']);
  });
});

describe('filterSessions and formatting helpers', () => {
  it('excludes internal work even when automation, pins and archives are visible', () => {
    const chat = makeSession({ id: 'chat', source: 'api_server', title: 'Tool review' });
    const workers = ['tool', ' SUBAGENT ', 'delegate'].map((source, i) =>
      makeSession({ id: `worker-${i}`, agentId: `agent-${i}`, source, title: 'Internal review',
        pinned: true, unread: true, archived: i === 2 }),
    );
    const items = [chat, ...workers];
    for (const hideAutomated of [true, false]) {
      const options = { hideAutomated, showArchived: true };
      expect(filterSessions(items, options)).toEqual([chat]);
      expect(filterSessions(items, { ...options, search: 'Internal' })).toEqual([]);
      expect(filterSessions(items, { ...options, pinnedOnly: true })).toEqual([]);
    }
    expect(items).toEqual([chat, ...workers]);
  });

  it('filters by host, agent, project, search, archived, pinned, and automated flags', () => {
    const items = [
      makeSession({ id: '1', hostId: 'h1', agentId: 'a1', projectName: 'Core', title: 'Build API' }),
      makeSession({ id: '2', hostId: 'h2', agentId: 'a2', projectName: 'Web', title: 'UI polish', pinned: true }),
      makeSession({ id: '3', hostId: 'h1', agentId: 'a1', projectName: 'Core', title: 'Old task', archived: true }),
      makeSession({ id: '4', hostId: 'h1', agentId: 'a1', projectName: 'Core', title: 'Nightly run', source: 'cron' }),
    ];

    expect(filterSessions(items, {}).map((s) => s.id)).toEqual(['1', '2', '4']);
    expect(filterSessions(items, { showArchived: true }).map((s) => s.id)).toEqual(['1', '2', '3', '4']);
    expect(filterSessions(items, { hideAutomated: true }).map((s) => s.id)).toEqual(['1', '2']);
    expect(filterSessions(items, { pinnedOnly: true }).map((s) => s.id)).toEqual(['2']);
    expect(filterSessions(items, { hostId: 'h1', projectName: 'Core', search: 'build' }).map((s) => s.id)).toEqual(['1']);
    expect(collectUniqueProjects(items)).toEqual(['Core', 'Web']);
  });

  it('formats relative time and tells writable sessions apart', () => {
    const now = 1_700_500_000;
    expect(formatRelativeTime(now - 20, now)).toBe('now');
    expect(formatRelativeTime(now - 300, now)).toBe('5m');
    expect(formatRelativeTime(now - 7200, now)).toBe('2h');
    expect(formatRelativeTime(now - 86_400 * 3, now)).toBe('3d');

    expect(isWritableApiSession({ source: 'api_server' })).toBe(true);
    expect(isWritableApiSession({ source: 'bot_room' })).toBe(true);
    expect(isWritableApiSession({ source: 'local' })).toBe(false);
    expect(isWritableApiSession({ source: 'telegram' })).toBe(false);
  });
});

describe('new session cwd resolution and inferred project badges', () => {
  const projects: ProjectConfig[] = [
    { id: 'demo-app', name: 'Demo App', path: '/workspace/demo-app' },
    { id: 'worker-proj', name: 'Worker Proj', path: '/workspace/worker-proj' },
  ];

  const agentWithDefault: AgentConfig = {
    id: 'agent-alpha',
    hostId: 'host-local',
    profile: null,
    name: 'Alpha',
    color: '#6366f1',
    defaultProject: '/workspace/worker-proj',
  };

  const agentWithoutDefault: AgentConfig = {
    id: 'agent-beta',
    hostId: 'host-local',
    profile: 'beta',
    name: 'Beta',
    color: '#10b981',
    defaultProject: null,
  };

  it('builds create-session request with selected project, agent default, or neither', () => {
    // 1. Selected project overrides agent default.
    const withSelected = buildCreateSessionRequest({
      title: 'Feature work',
      selectedProjectPath: '/workspace/demo-app',
      agent: agentWithDefault,
    });
    expect(withSelected.cwd).toBe('/workspace/demo-app');
    expect(withSelected.title).toBe('Feature work');

    // 2. Only agent default available -> falls back to agent.defaultProject.
    const withAgentDefault = buildCreateSessionRequest({
      selectedProjectPath: '',
      customCwd: '',
      agent: agentWithDefault,
    });
    expect(withAgentDefault.cwd).toBe('/workspace/worker-proj');

    // 3. Neither selected project nor agent default -> cwd omitted (unassigned).
    const withNeither = buildCreateSessionRequest({
      selectedProjectPath: '',
      customCwd: '',
      agent: agentWithoutDefault,
    });
    expect(withNeither.cwd).toBeUndefined();
  });

  it('resolves project path from the session currently in view', () => {
    const recorded = makeSession({ cwd: '/workspace/demo-app', agentId: 'agent-beta' });
    expect(resolveProjectPathForSession(recorded, projects, [agentWithoutDefault])).toBe(
      '/workspace/demo-app',
    );

    const inferred = makeSession({
      cwd: null,
      projectName: 'Worker Proj',
      projectInferred: true,
      agentId: 'agent-alpha',
    });
    expect(resolveProjectPathForSession(inferred, projects, [agentWithDefault])).toBe(
      '/workspace/worker-proj',
    );

    const unassigned = makeSession({
      cwd: null,
      projectName: 'Unassigned',
      projectInferred: false,
      agentId: 'agent-beta',
    });
    expect(resolveProjectPathForSession(unassigned, projects, [agentWithoutDefault])).toBeUndefined();
  });

  it('resolves project path for a sidebar project group + button', () => {
    // 1. Configured project matches by name even with no sessions yet.
    expect(
      resolveProjectPathForGroup('demo app', 'Demo App', [], projects, [agentWithDefault]),
    ).toBe('/workspace/demo-app');

    // 2. Unconfigured project group prefers gitRepoRoot over a subfolder cwd.
    const noCwd = makeSession({ id: 's1', cwd: null, agentId: 'agent-alpha' });
    const withSubfolder = makeSession({
      id: 's2',
      cwd: '/workspace/ad-hoc/packages/web',
      gitRepoRoot: '/workspace/ad-hoc',
      agentId: 'agent-alpha',
    });
    expect(
      resolveProjectPathForGroup('ad-hoc', 'ad-hoc', [noCwd, withSubfolder], projects, [
        agentWithDefault,
      ]),
    ).toBe('/workspace/ad-hoc');

    // 3. Falls back to recorded cwd when no gitRepoRoot is present.
    const withCwdOnly = makeSession({ id: 's3', cwd: '/workspace/plain-dir', agentId: 'agent-alpha' });
    expect(
      resolveProjectPathForGroup('plain-dir', 'plain-dir', [noCwd, withCwdOnly], projects, [
        agentWithDefault,
      ]),
    ).toBe('/workspace/plain-dir');

    // 4. Unassigned group never falls back to an agent default project.
    expect(
      resolveProjectPathForGroup('unassigned', 'Unassigned', [noCwd], projects, [agentWithDefault]),
    ).toBeUndefined();
  });

  it('derives inferred project badge when folderless with agent default and Unassigned without', () => {
    const withDefault = deriveSessionProject(
      { cwd: null, gitRepoRoot: null, agentDefaultProject: '/workspace/worker-proj' },
      projects,
    );
    expect(withDefault).toEqual({ projectName: 'Worker Proj', projectInferred: true });

    const inferredBadge = getProjectBadgeInfo({
      projectName: withDefault.projectName,
      projectInferred: withDefault.projectInferred,
      cwd: null,
    });
    expect(inferredBadge.inferred).toBe(true);
    expect(inferredBadge.label).toBe('Worker Proj (inferred)');
    expect(inferredBadge.tooltip).toContain('Inferred');

    const withoutDefault = deriveSessionProject(
      { cwd: null, gitRepoRoot: null, agentDefaultProject: null },
      projects,
    );
    expect(withoutDefault).toEqual({ projectName: 'Unassigned', projectInferred: false });

    // Configured nested project matching cwd wins over enclosing parent gitRepoRoot.
    const nestedProjects: ProjectConfig[] = [
      ...projects,
      { id: 'nested-pkg', name: 'Nested Pkg', path: '/workspace/demo-app/packages/nested' },
    ];
    expect(
      deriveSessionProject(
        { cwd: '/workspace/demo-app/packages/nested', gitRepoRoot: '/workspace/demo-app' },
        nestedProjects,
      ),
    ).toEqual({ projectName: 'Nested Pkg', projectInferred: false });
    // Unconfigured subfolder inside an unconfigured repo still groups under gitRepoRoot.
    expect(
      deriveSessionProject(
        { cwd: '/workspace/ad-hoc/packages/web', gitRepoRoot: '/workspace/ad-hoc' },
        nestedProjects,
      ),
    ).toEqual({ projectName: 'ad-hoc', projectInferred: false });

    const unassignedBadge = getProjectBadgeInfo({
      projectName: withoutDefault.projectName,
      projectInferred: withoutDefault.projectInferred,
      cwd: null,
    });
    expect(unassignedBadge.inferred).toBe(false);
    expect(unassignedBadge.label).toBe('Unassigned');

    // Inferred sessions group under their inferred project rather than Unassigned.
    const grouped = organizeSessions(
      [
        makeSession({
          id: 'inferred-1',
          cwd: null,
          projectName: 'Worker Proj',
          projectInferred: true,
        }),
        makeSession({
          id: 'unassigned-1',
          cwd: null,
          projectName: 'Unassigned',
          projectInferred: false,
        }),
      ],
      { groupBy: 'project', orderBy: 'updated', direction: 'desc', nowSec: 1_700_500_000 },
    );
    expect(grouped.map((g) => g.label)).toEqual(['Worker Proj', 'Unassigned']);
    expect(grouped[0].sessions[0].projectInferred).toBe(true);
  });
});

describe('custom project order', () => {
  // Automatic order as produced by organizeSessions, with the fixed Unassigned group last.
  const auto = ['gamma', 'alpha', 'beta', 'unassigned'].map((key) => ({ key }));
  const keys = (groups: { key: string }[]) => groups.map((g) => g.key);

  it('applies the saved order to project groups', () => {
    expect(keys(applyProjectOrder(auto, ['beta', 'gamma', 'alpha']))).toEqual([
      'beta',
      'gamma',
      'alpha',
      'unassigned',
    ]);
  });

  it('appends projects missing from the saved order in automatic order', () => {
    expect(keys(applyProjectOrder(auto, ['beta']))).toEqual([
      'beta',
      'gamma',
      'alpha',
      'unassigned',
    ]);
  });

  it('ignores stale and duplicate saved keys without creating empty groups', () => {
    const result = applyProjectOrder(auto, ['removed-project', 'alpha', 'alpha', 'gone']);
    expect(keys(result)).toEqual(['alpha', 'gamma', 'beta', 'unassigned']);
    expect(result).toHaveLength(auto.length);
  });

  it('keeps the Unassigned group in its fixed position even if it is in the saved list', () => {
    expect(keys(applyProjectOrder(auto, ['unassigned', 'beta']))).toEqual([
      'beta',
      'gamma',
      'alpha',
      'unassigned',
    ]);
  });

  it('returns the automatic order when the saved order is reset to empty', () => {
    expect(applyProjectOrder(auto, [])).toBe(auto);
  });

  it('keeps sessions inside a moved group in their existing order', () => {
    const now = 1_700_500_000;
    const groups = organizeSessions(
      [
        makeSession({ id: 'a1', projectName: 'Alpha', updatedAt: now - 10 }),
        makeSession({ id: 'a2', projectName: 'Alpha', updatedAt: now - 20 }),
        makeSession({ id: 'b1', projectName: 'Beta', updatedAt: now - 5 }),
      ],
      { groupBy: 'project', orderBy: 'updated', direction: 'desc', nowSec: now },
    );
    expect(groups.map((g) => g.label)).toEqual(['Beta', 'Alpha']);
    const reordered = applyProjectOrder(groups, ['alpha', 'beta']);
    expect(reordered.map((g) => g.label)).toEqual(['Alpha', 'Beta']);
    expect(reordered[0].sessions.map((s) => s.id)).toEqual(['a1', 'a2']);
  });

  it('moves a key up and down and clamps at the boundaries', () => {
    const list = ['a', 'b', 'c'];
    expect(moveItem(list, 1, 0)).toEqual(['b', 'a', 'c']);
    expect(moveItem(list, 1, 2)).toEqual(['a', 'c', 'b']);
    expect(moveItem(list, 0, -1)).toEqual(['a', 'b', 'c']);
    expect(moveItem(list, 2, 3)).toEqual(['a', 'b', 'c']);
    expect(moveItem(list, 5, 0)).toEqual(['a', 'b', 'c']);
    expect(list).toEqual(['a', 'b', 'c']);
  });

  it('builds the saved order from the visible order after a move', () => {
    expect(reorderProjectKeys([], ['a', 'b', 'c'], 'c', 0)).toEqual(['c', 'a', 'b']);
    expect(reorderProjectKeys(['c', 'a', 'b'], ['c', 'a', 'b'], 'c', 1)).toEqual(['a', 'c', 'b']);
    // Boundary moves leave the order unchanged.
    expect(reorderProjectKeys([], ['a', 'b', 'c'], 'a', -1)).toEqual(['a', 'b', 'c']);
    expect(reorderProjectKeys([], ['a', 'b', 'c'], 'c', 3)).toEqual(['a', 'b', 'c']);
  });

  it('keeps saved keys that are not currently visible next to their saved neighbour', () => {
    // 'b' is saved but has no visible group right now; 'd' is a new project.
    expect(reorderProjectKeys(['a', 'b', 'c'], ['a', 'c', 'd'], 'd', 0)).toEqual([
      'd',
      'a',
      'b',
      'c',
    ]);
    expect(reorderProjectKeys(['b', 'a'], ['a', 'c'], 'c', 0)).toEqual(['b', 'c', 'a']);
  });

  it('leaves the saved order alone when the moved key is not visible', () => {
    expect(reorderProjectKeys(['a', 'b'], ['a', 'b'], 'missing', 0)).toEqual(['a', 'b']);
  });
});

describe('project order mode', () => {
  it('starts a config without the setting in the mode that keeps its list as it was', () => {
    // An arranged list stays arranged; a list in automatic order stays automatic.
    expect(parseProjectOrderMode(undefined, ['docs-site', 'demo-app'])).toBe('manual');
    expect(parseProjectOrderMode(undefined, [])).toBe('recent');
    expect(parseProjectOrderMode(null, [])).toBe('recent');
  });

  it('keeps a stored choice whatever the saved order holds', () => {
    expect(parseProjectOrderMode('recent', ['docs-site', 'demo-app'])).toBe('recent');
    expect(parseProjectOrderMode('manual', [])).toBe('manual');
  });

  it('treats an unknown stored value like a missing one', () => {
    expect(parseProjectOrderMode('newest', ['demo-app'])).toBe('manual');
    expect(parseProjectOrderMode(7, [])).toBe('recent');
  });

  it('edits the saved order on a move in manual mode', () => {
    // 'billing' is saved but not on screen; it keeps its place beside 'demo-app'.
    expect(
      projectOrderAfterMove(
        'manual',
        ['demo-app', 'billing', 'docs-site'],
        ['demo-app', 'docs-site', 'api-server'],
        'api-server',
        0,
      ),
    ).toEqual(['api-server', 'demo-app', 'billing', 'docs-site']);
  });

  it('starts the manual order from what is on screen on a move in most-recent-first mode', () => {
    // The older saved order is replaced by the order on screen plus the move.
    expect(
      projectOrderAfterMove(
        'recent',
        ['docs-site', 'demo-app', 'billing'],
        ['api-server', 'demo-app', 'docs-site'],
        'docs-site',
        0,
      ),
    ).toEqual(['docs-site', 'api-server', 'demo-app']);
    expect(projectOrderAfterMove('recent', [], ['a', 'b', 'c'], 'a', 2)).toEqual(['b', 'c', 'a']);
  });

  it('gives the projects a filter hides a place in a manual order started by a move', () => {
    // On screen under a filter: api-server, demo-app. Hidden: docs-site, billing.
    const all = ['docs-site', 'api-server', 'billing', 'demo-app'];
    expect(
      projectOrderAfterMove('recent', [], ['api-server', 'demo-app'], 'demo-app', 0, all),
    ).toEqual(['docs-site', 'demo-app', 'api-server', 'billing']);
    // Manual with nothing saved yet starts the same way.
    expect(
      projectOrderAfterMove('manual', [], ['api-server', 'demo-app'], 'demo-app', 0, all),
    ).toEqual(['docs-site', 'demo-app', 'api-server', 'billing']);
    // A saved manual order is edited, not replaced.
    expect(
      projectOrderAfterMove('manual', ['demo-app', 'api-server'], ['demo-app', 'api-server'], 'api-server', 0, all),
    ).toEqual(['api-server', 'demo-app']);
  });

  it('starts a manual order from the order on screen plus the hidden projects', () => {
    const all = ['docs-site', 'api-server', 'billing', 'demo-app'];
    // Nothing hidden: the order on screen.
    expect(seedProjectOrder(all, ['demo-app', 'billing', 'api-server', 'docs-site'])).toEqual([
      'demo-app',
      'billing',
      'api-server',
      'docs-site',
    ]);
    // A filter shows two projects, in an order of its own; the hidden ones keep their neighbour.
    expect(seedProjectOrder(all, ['demo-app', 'api-server'])).toEqual([
      'docs-site',
      'demo-app',
      'api-server',
      'billing',
    ]);
    // Nothing on screen (a search): every project in automatic order.
    expect(seedProjectOrder(all, [])).toEqual(all);
  });

  it('names when project groups follow the ordering instead of recent activity', () => {
    expect(groupsOrderedByName('project', 'updated')).toBe(false);
    expect(groupsOrderedByName('project', 'agent')).toBe(false);
    expect(groupsOrderedByName('project', 'project')).toBe(true);
    expect(groupsOrderedByName('project', 'title')).toBe(true);
    expect(groupsOrderedByName('agent', 'agent')).toBe(true);
  });
});

describe('insertionSlot', () => {
  // Three groups of different heights, stacked.
  const blocks = [
    { top: 100, height: 40 },
    { top: 140, height: 120 },
    { top: 260, height: 40 },
  ];

  it('counts the groups whose middle is above the pointer', () => {
    expect(insertionSlot(90, blocks)).toBe(0);
    expect(insertionSlot(119, blocks)).toBe(0);
    expect(insertionSlot(121, blocks)).toBe(1);
    expect(insertionSlot(199, blocks)).toBe(1);
    // Past the middle of the tall group, on its session rows: the drop lands after it.
    expect(insertionSlot(201, blocks)).toBe(2);
    expect(insertionSlot(400, blocks)).toBe(3);
  });

  it('is zero for an empty list', () => {
    expect(insertionSlot(50, [])).toBe(0);
  });
});

describe('holding the group order', () => {
  it('keeps the order on screen when the wanted order changes', () => {
    expect(holdGroupOrder(['a', 'b', 'c'], ['c', 'a', 'b'])).toEqual(['a', 'b', 'c']);
  });

  it('drops groups that are gone', () => {
    expect(holdGroupOrder(['a', 'b', 'c'], ['c', 'a'])).toEqual(['a', 'c']);
  });

  it('puts a new group after the nearest group that precedes it in the wanted order', () => {
    expect(holdGroupOrder(['a', 'b', 'c'], ['c', 'new', 'a', 'b'])).toEqual(['a', 'b', 'c', 'new']);
    expect(holdGroupOrder(['a', 'b', 'unassigned'], ['b', 'a', 'new', 'unassigned'])).toEqual([
      'a',
      'new',
      'b',
      'unassigned',
    ]);
  });

  it('puts a new group first when nothing precedes it', () => {
    expect(holdGroupOrder(['a', 'b'], ['new', 'b', 'a'])).toEqual(['new', 'a', 'b']);
  });

  it('gives a new group a place that does not change on a second pass', () => {
    const once = holdGroupOrder(['a', 'b'], ['b', 'new', 'a']);
    expect(holdGroupOrder(once, ['new', 'b', 'a'])).toEqual(once);
  });

  it('arranges groups by the held keys', () => {
    const groups = [{ key: 'c' }, { key: 'a' }, { key: 'b' }];
    expect(arrangeGroups(groups, ['a', 'b', 'c']).map((g) => g.key)).toEqual(['a', 'b', 'c']);
    expect(groups.map((g) => g.key)).toEqual(['c', 'a', 'b']);
  });
});

describe('sending into a session as it is', () => {
  const links = sessionConnectionAgents([
    { agentId: 'agent-alpha', mode: 'session', state: 'connected', detail: null },
    { agentId: 'agent-beta', mode: 'session', state: 'idle', detail: null },
    { agentId: 'agent-gamma', mode: 'api', state: 'unavailable', detail: 'the gateway is not ready' },
    { agentId: 'agent-delta', mode: 'api', state: 'off', detail: null },
    { agentId: 'agent-epsilon', mode: 'session', state: 'unavailable', detail: null },
  ]);

  it('counts every agent in native gateway mode even when transiently unavailable', () => {
    expect([...links].sort()).toEqual(['agent-alpha', 'agent-beta', 'agent-epsilon']);
    expect(sessionConnectionAgents([]).size).toBe(0);
  });

  it("sends into the gateway's own sessions only over that connection", () => {
    expect(canSendDirectly({ source: 'local', agentId: 'agent-alpha' }, links)).toBe(true);
    expect(canSendDirectly({ source: ' Local ', agentId: 'agent-beta' }, links)).toBe(true);
    expect(canSendDirectly({ source: 'local', agentId: 'agent-gamma' }, links)).toBe(false);
    expect(canSendDirectly({ source: 'local', agentId: 'agent-delta' }, links)).toBe(false);
    expect(canSendDirectly({ source: 'local', agentId: 'agent-alpha' }, new Set())).toBe(false);
    // A session created over the connection reports how it was created until its first turn.
    expect(canSendDirectly({ source: 'tui', agentId: 'agent-alpha' }, links)).toBe(true);
    expect(canSendDirectly({ source: 'gui', agentId: 'agent-alpha' }, links)).toBe(true);
    expect(runsOverSessionConnection({ source: 'tui', agentId: 'agent-alpha' }, links)).toBe(true);
    expect(runsOverSessionConnection({ source: 'api_server', agentId: 'agent-alpha' }, links)).toBe(false);
    expect(runsOverSessionConnection({ source: 'local', agentId: 'agent-delta' }, links)).toBe(false);
  });

  it('keeps the rules of the HTTP API for every other session', () => {
    expect(canSendDirectly({ source: 'api_server', agentId: 'agent-delta' }, links)).toBe(true);
    expect(canSendDirectly({ source: null, agentId: 'agent-delta' }, links)).toBe(true);
    expect(canSendDirectly({ source: 'telegram', agentId: 'agent-alpha' }, links)).toBe(false);
    expect(canSendDirectly({ source: 'cli', agentId: 'agent-alpha' }, links)).toBe(false);
    expect(canSendDirectly({ source: 'desktop', agentId: 'agent-alpha' }, links)).toBe(false);
    expect(canSendDirectly({ source: 'cron', agentId: 'agent-alpha' }, links)).toBe(false);
  });

  it('marks older api_server chats only on agents running over the native session connection', () => {
    expect(isOlderApiChat({ source: 'api_server', agentId: 'agent-alpha' }, links)).toBe(true);
    expect(isOlderApiChat({ source: 'api_server', agentId: 'agent-beta' }, links)).toBe(true);
    expect(isOlderApiChat({ source: 'local', agentId: 'agent-alpha' }, links)).toBe(false);
    expect(isOlderApiChat({ source: 'tui', agentId: 'agent-alpha' }, links)).toBe(false);
    expect(isOlderApiChat({ source: 'telegram', agentId: 'agent-alpha' }, links)).toBe(false);
    // Remote / HTTP-API-only agents do not mark their normal chats as older.
    expect(isOlderApiChat({ source: 'api_server', agentId: 'agent-delta' }, links)).toBe(false);
    expect(isOlderApiChat({ source: 'api_server', agentId: 'agent-gamma' }, links)).toBe(false);
  });
});

describe('trimEndSlashes', () => {
  it('cuts slashes at the end only, however many a path has', () => {
    expect(trimEndSlashes('/workspace//demo-app///')).toBe('/workspace//demo-app');
    expect(trimEndSlashes('///')).toBe('');
    expect(trimEndSlashes('C:\\demo\\/\\', '/\\')).toBe('C:\\demo');
    const started = performance.now();
    expect(normalizePathKey(`${'/'.repeat(400_000)}a`)).toHaveLength(400_001);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
