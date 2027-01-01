import { describe, expect, it } from 'vitest';
import {
  PAIRED_FIRST_OPEN_KEY,
  consumePairedFirstOpen,
  isOrdinaryPairedSession,
  pickLatestPairedSession,
} from './pairedOpen';
import type { SessionSummary } from './types';

function makeStore(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    removeItem: (key: string) => {
      data.delete(key);
    },
    has: (key: string) => data.has(key),
  };
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-1',
    title: 'Sample chat',
    preview: 'Hello',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'Demo',
    cwd: '/workspace/demo-app',
    gitBranch: 'main',
    model: 'demo-model',
    provider: 'test',
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 100,
    updatedAt: 200,
    messageCount: 2,
    source: 'api_server',
    ...overrides,
  };
}

describe('consumePairedFirstOpen', () => {
  it('returns true once and clears both stores so a second opening returns false', () => {
    const local = makeStore({ [PAIRED_FIRST_OPEN_KEY]: '1' });
    const session = makeStore({ [PAIRED_FIRST_OPEN_KEY]: '1' });

    expect(consumePairedFirstOpen({ isDesktop: false, local, session })).toBe(true);
    expect(local.has(PAIRED_FIRST_OPEN_KEY)).toBe(false);
    expect(session.has(PAIRED_FIRST_OPEN_KEY)).toBe(false);

    expect(consumePairedFirstOpen({ isDesktop: false, local, session })).toBe(false);
  });

  it('works with sessionStorage alone when localStorage is unavailable', () => {
    const throwingLocal = {
      getItem: () => {
        throw new Error('blocked');
      },
      removeItem: () => {
        throw new Error('blocked');
      },
    };
    const session = makeStore({ [PAIRED_FIRST_OPEN_KEY]: '1' });

    expect(consumePairedFirstOpen({ isDesktop: false, local: throwingLocal, session })).toBe(true);
    expect(session.has(PAIRED_FIRST_OPEN_KEY)).toBe(false);
  });

  it('never fires in the desktop app and leaves storage untouched', () => {
    const local = makeStore({ [PAIRED_FIRST_OPEN_KEY]: '1' });
    expect(consumePairedFirstOpen({ isDesktop: true, local })).toBe(false);
    expect(local.has(PAIRED_FIRST_OPEN_KEY)).toBe(true);
  });
});

describe('pickLatestPairedSession', () => {
  it('picks the ordinary chat with the most recent activity, regardless of pins', () => {
    const pinnedOld = makeSession({ id: 'pinned-old', pinned: true, updatedAt: 150 });
    const latest = makeSession({ id: 'latest', pinned: false, updatedAt: 400 });
    const mid = makeSession({ id: 'mid', updatedAt: 300 });

    expect(pickLatestPairedSession([pinnedOld, latest, mid])?.id).toBe('latest');
  });

  it('skips archived chats, sub-agent/worker chats and scheduled-job/automated chats while an ordinary chat exists', () => {
    const ordinary = makeSession({ id: 'ordinary', updatedAt: 200 });
    const archived = makeSession({ id: 'archived', archived: true, updatedAt: 900 });
    const archivedStatus = makeSession({ id: 'archived-status', status: 'archived', updatedAt: 910 });
    const subagent = makeSession({ id: 'sub', source: 'subagent', updatedAt: 920 });
    const delegate = makeSession({ id: 'del', source: 'delegate', updatedAt: 930 });
    const tool = makeSession({ id: 'tool', source: 'tool', updatedAt: 940 });
    const cron = makeSession({ id: 'cron', source: 'cron', updatedAt: 950 });
    const scheduler = makeSession({ id: 'sched', source: 'scheduler', updatedAt: 960 });
    const botChat = makeSession({ id: 'bot', title: 'Bot chat', updatedAt: 970 });
    const localPending = makeSession({ id: 'pending-1', localOnly: true, updatedAt: 980 });

    expect(
      pickLatestPairedSession([
        ordinary,
        archived,
        archivedStatus,
        subagent,
        delegate,
        tool,
        cron,
        scheduler,
        botChat,
        localPending,
      ])?.id,
    ).toBe('ordinary');
  });

  it('returns null for an empty list or when only archived/sub-agent/scheduled chats exist', () => {
    expect(pickLatestPairedSession([])).toBeNull();
    expect(
      pickLatestPairedSession([
        makeSession({ id: 'a', archived: true, updatedAt: 500 }),
        makeSession({ id: 'b', source: 'subagent', updatedAt: 600 }),
        makeSession({ id: 'c', source: 'cron', updatedAt: 700 }),
      ]),
    ).toBeNull();
  });

  it('marks ordinary active sessions as eligible', () => {
    expect(isOrdinaryPairedSession(makeSession({ status: 'running' }))).toBe(true);
    expect(isOrdinaryPairedSession(makeSession({ status: 'needs_approval' }))).toBe(true);
    expect(isOrdinaryPairedSession(makeSession({ source: 'local' }))).toBe(true);
  });
});
