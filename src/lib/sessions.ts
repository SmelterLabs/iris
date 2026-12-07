import type {
  GroupByDial,
  OrderByDial,
  OrderDirection,
  SessionGroup,
  SessionStatus,
  SessionSummary,
} from './types';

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

export function updatedBucket(timestampSec: number, nowSec: number): { key: string; label: string; rank: number } {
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

  const buckets = new Map<string, { label: string; rank: number; sessions: SessionSummary[] }>();

  for (const session of sorted) {
    let key: string;
    let label: string;
    let rank = 100;

    switch (opts.groupBy) {
      case 'project':
        key = session.cwd || session.projectName || 'unassigned';
        label = session.projectName || 'Unassigned Project';
        break;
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
    } else {
      buckets.set(key, { label, rank, sessions: [session] });
    }
  }

  return [...buckets.entries()]
    .sort(([, a], [, b]) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      return a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
    })
    .map(([key, bucket]) => ({
      key,
      label: bucket.label,
      sessions: bucket.sessions,
    }));
}
