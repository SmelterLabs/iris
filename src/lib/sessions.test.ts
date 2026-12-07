import { describe, expect, it } from 'vitest';
import { organizeSessions } from './sessions';
import type { SessionSummary } from './types';

const NOW = 1_700_000_000;

function makeSession(overrides: Partial<SessionSummary>): SessionSummary {
  return {
    id: 's1',
    title: 'Demo session',
    preview: '',
    hostId: 'local',
    agentId: 'alpha',
    agentName: 'Agent Alpha',
    agentColor: '#6366f1',
    projectName: 'Demo App',
    cwd: '/workspace/demo-app',
    gitBranch: 'main',
    model: 'model-a',
    provider: 'provider-a',
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: NOW - 3600,
    updatedAt: NOW - 600,
    messageCount: 4,
    ...overrides,
  };
}

describe('organizeSessions two-dial grouping and ordering', () => {
  const sample: SessionSummary[] = [
    makeSession({ id: 'a', title: 'Beta fix', agentId: 'beta', agentName: 'Agent Beta', projectName: 'Core', cwd: '/ws/core', status: 'idle', createdAt: NOW - 10_000, updatedAt: NOW - 200 }),
    makeSession({ id: 'b', title: 'Alpha feature', agentId: 'alpha', agentName: 'Agent Alpha', projectName: 'Web', cwd: '/ws/web', status: 'needs_approval', createdAt: NOW - 5_000, updatedAt: NOW - 90_000 }),
    makeSession({ id: 'c', title: 'Core refactor', agentId: 'alpha', agentName: 'Agent Alpha', projectName: 'Core', cwd: '/ws/core', status: 'running', pinned: true, createdAt: NOW - 20_000, updatedAt: NOW - 500_000 }),
  ];

  it('groups by project and keeps pinned sessions first inside each group', () => {
    const groups = organizeSessions(sample, {
      groupBy: 'project',
      orderBy: 'updated',
      direction: 'desc',
      nowSec: NOW,
    });
    expect(groups.map((g) => g.label)).toEqual(['Core', 'Web']);
    expect(groups[0].sessions.map((s) => s.id)).toEqual(['c', 'a']);
  });

  it('groups by agent cleanly', () => {
    const groups = organizeSessions(sample, {
      groupBy: 'agent',
      orderBy: 'created',
      direction: 'desc',
      nowSec: NOW,
    });
    expect(groups.map((g) => g.label)).toEqual(['Agent Alpha', 'Agent Beta']);
    expect(groups[0].sessions.map((s) => s.id)).toEqual(['c', 'b']);
  });

  it('groups by status with needs_approval and running first', () => {
    const groups = organizeSessions(sample, {
      groupBy: 'status',
      orderBy: 'updated',
      direction: 'desc',
      nowSec: NOW,
    });
    expect(groups.map((g) => g.key)).toEqual(['needs_approval', 'running', 'idle']);
  });

  it('groups by updated recency buckets in chronological order', () => {
    const groups = organizeSessions(sample, {
      groupBy: 'updated',
      orderBy: 'updated',
      direction: 'desc',
      nowSec: NOW,
    });
    expect(groups.map((g) => g.key)).toEqual(['today', 'yesterday', 'week']);
  });
});
