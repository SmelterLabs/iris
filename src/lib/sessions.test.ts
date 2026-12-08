import { describe, expect, it } from 'vitest';
import {
  applyProjectOrder,
  collectUniqueProjects,
  filterSessions,
  formatModelBadge,
  formatRelativeTime,
  isWritableApiSession,
  moveItem,
  organizeSessions,
  reorderProjectKeys,
} from './sessions';
import type { SessionSummary } from './types';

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

  it('groups by updated recency buckets in chronological order', () => {
    const items = [
      makeSession({ id: 'old', updatedAt: now - 86_400 * 14 }),
      makeSession({ id: 'today', updatedAt: now - 600 }),
      makeSession({ id: 'week', updatedAt: now - 86_400 * 4 }),
      makeSession({ id: 'yesterday', updatedAt: now - 86_400 * 1.5 }),
    ];

    const groups = organizeSessions(items, {
      groupBy: 'updated',
      orderBy: 'updated',
      direction: 'desc',
      nowSec: now,
    });

    expect(groups.map((g) => g.label)).toEqual(['Today', 'Yesterday', 'This Week', 'Older']);
  });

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

  it('formats relative time and concise model badges', () => {
    const now = 1_700_500_000;
    expect(formatRelativeTime(now - 20, now)).toBe('now');
    expect(formatRelativeTime(now - 300, now)).toBe('5m');
    expect(formatRelativeTime(now - 7200, now)).toBe('2h');
    expect(formatRelativeTime(now - 86_400 * 3, now)).toBe('3d');

    expect(formatModelBadge('anthropic/claude-opus-5-5[1m]')).toBe('claude-opus-5-5');
    expect(formatModelBadge('google/gemini-4-neon')).toBe('gemini-4-neon');
    expect(formatModelBadge(null)).toBeNull();

    expect(isWritableApiSession({ source: 'api_server' })).toBe(true);
    expect(isWritableApiSession({ source: 'bot_room' })).toBe(true);
    expect(isWritableApiSession({ source: 'local' })).toBe(false);
    expect(isWritableApiSession({ source: 'telegram' })).toBe(false);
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
