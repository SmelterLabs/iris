import { describe, expect, it } from 'vitest';
import {
  collectUniqueProjects,
  filterSessions,
  formatModelBadge,
  formatRelativeTime,
  isWritableApiSession,
  organizeSessions,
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
