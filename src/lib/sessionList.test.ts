import { describe, expect, it } from 'vitest';
import {
  MAX_TARGETED_SESSION_UPDATES,
  TITLE_FIELDS,
  completeAgentsForPruning,
  isEmptyOrphanedSession,
  isSessionNotFoundError,
  matchesInFlightCreate,
  mergeSessionList,
  planSessionPush,
  preserveSessionPlacement,
  reconcileSessions,
  sameSessions,
  sameSessionSummary,
  upsertSessionFront,
  withFields,
  type SessionListContext,
} from './sessionList';
import type { SessionSummary } from './types';

function session(id: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    title: 'Untitled session',
    preview: '',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'Demo App',
    cwd: '/workspace/demo-app',
    gitBranch: null,
    model: null,
    provider: null,
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
    messageCount: 0,
    source: 'api_server',
    titleOrigin: 'none',
    titleSource: null,
    ...over,
  };
}

function ctx(over: Partial<SessionListContext> = {}): SessionListContext {
  return {
    requestedAtMs: 1000,
    isLive: () => false,
    createdAtMs: new Map(),
    reviewTitle: (_, fresh) => fresh,
    ...over,
  };
}

describe('mergeSessionList', () => {
  it('takes the list as it is when nothing happened meanwhile', () => {
    const fresh = [session('a', { messageCount: 4 }), session('b')];
    const previous = [session('a', { messageCount: 9 }), session('gone')];
    expect(mergeSessionList(previous, fresh, ctx())).toEqual(fresh);
  });

  it('keeps a session created after the list was requested', () => {
    const created = session('new', { messageCount: 1 });
    const merged = mergeSessionList(
      [created, session('a')],
      [session('a')],
      ctx({ createdAtMs: new Map([['agent-alpha:new', 1500]]) }),
    );
    expect(merged.map((s) => s.id)).toEqual(['new', 'a']);
    expect(merged[0]).toBe(created);
  });

  it('keeps the open session that is older than the list reaches', () => {
    const merged = mergeSessionList(
      [session('old'), session('other-old')],
      [session('a')],
      ctx({ openedKey: 'agent-alpha:old' }),
    );
    expect(merged.map((s) => s.id)).toEqual(['old', 'a']);
  });

  it('drops a session created before the list was requested that the list does not hold', () => {
    const merged = mergeSessionList(
      [session('old'), session('a')],
      [session('a')],
      ctx({ createdAtMs: new Map([['agent-alpha:old', 500]]) }),
    );
    expect(merged.map((s) => s.id)).toEqual(['a']);
  });

  it('does not list a created session twice once the gateway reports it', () => {
    const merged = mergeSessionList(
      [session('new', { messageCount: 1 })],
      [session('new', { messageCount: 2 })],
      ctx({ createdAtMs: new Map([['agent-alpha:new', 1500]]) }),
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].messageCount).toBe(2);
  });

  it('keeps the counted message and last activity of a session with a running turn', () => {
    const merged = mergeSessionList(
      [session('a', { messageCount: 3, updatedAt: 1_700_000_500 })],
      [session('a', { messageCount: 2, updatedAt: 1_700_000_100, title: 'Plan the release' })],
      ctx({ isLive: (key) => key === 'agent-alpha:a' }),
    );
    expect(merged[0]).toMatchObject({
      messageCount: 3,
      updatedAt: 1_700_000_500,
      title: 'Plan the release',
    });
  });

  it('reconciles titles even for rows returning after a disconnect', () => {
    const renamed = session('a', { title: 'Release notes', titleOrigin: 'gateway', titleSource: 'user' });
    const merged = mergeSessionList(
      [renamed],
      [session('a', { messageCount: 5 }), session('b')],
      ctx({ reviewTitle: (prior, fresh) => prior ? withFields(fresh, prior, TITLE_FIELDS) : { ...fresh, title: 'Restored' } }),
    );
    expect(merged[0]).toMatchObject({ ...renamed, messageCount: 5 });
    expect(merged[1].title).toBe('Restored');
  });

  it('deduplicates repeated session keys returned by the gateway', () => {
    const merged = mergeSessionList(
      [],
      [
        session('a', { messageCount: 5 }),
        session('b', { messageCount: 2 }),
        session('a', { messageCount: 4 }),
      ],
      ctx(),
    );
    expect(merged.map((s) => `${s.agentId}:${s.id}`)).toEqual(['agent-alpha:a', 'agent-alpha:b']);
    expect(merged[0].messageCount).toBe(5);
  });
});

describe('upsertSessionFront', () => {
  it('prepends a brand-new session without touching existing rows', () => {
    const a = session('a');
    const b = session('b');
    const created = session('new', { messageCount: 1 });
    expect(upsertSessionFront([a, b], created)).toEqual([created, a, b]);
  });

  it('deduplicates an existing session with the same key and keeps same-id sessions on other agents', () => {
    const a = session('a');
    const pushed = session('new', { messageCount: 0, model: 'default-model' });
    const otherAgent = session('new', { agentId: 'agent-beta', agentName: 'Beta' });
    const real = session('new', { messageCount: 1, model: 'chosen-model', reasoningEffort: 'high' });

    const out = upsertSessionFront([a, pushed, otherAgent], real);
    expect(out.map((s) => `${s.agentId}:${s.id}`)).toEqual([
      'agent-alpha:new',
      'agent-alpha:a',
      'agent-beta:new',
    ]);
    expect(out[0]).toBe(real);
  });

  it('removes both the upserted key and any extra removeKeys (such as a forked parent)', () => {
    const parent = session('parent');
    const pushedFork = session('fork-1', { title: 'Gateway push' });
    const other = session('other');
    const mergedFork = session('fork-1', { title: 'Merged fork', pinned: true });

    const out = upsertSessionFront([parent, pushedFork, other], mergedFork, ['agent-alpha:parent']);
    expect(out.map((s) => `${s.agentId}:${s.id}`)).toEqual([
      'agent-alpha:fork-1',
      'agent-alpha:other',
    ]);
    expect(out[0]).toBe(mergedFork);
  });
});

describe('matchesInFlightCreate', () => {
  it('holds previously unknown empty untitled sessions for an agent with an in-flight create', () => {
    const inFlight = [{ agentId: 'agent-alpha', requestedTitle: null }];
    expect(
      matchesInFlightCreate(session('s-new'), inFlight, { known: false, hasLiveRun: false }),
    ).toBe(true);
    // Different agent, already-known row, archived row, non-empty row, or live run are not held.
    expect(
      matchesInFlightCreate(session('s-new', { agentId: 'agent-beta' }), inFlight, { known: false, hasLiveRun: false }),
    ).toBe(false);
    expect(
      matchesInFlightCreate(session('s-new'), inFlight, { known: true, hasLiveRun: false }),
    ).toBe(false);
    expect(
      matchesInFlightCreate(session('s-new', { archived: true }), inFlight, { known: false, hasLiveRun: false }),
    ).toBe(false);
    expect(
      matchesInFlightCreate(session('s-new', { messageCount: 1 }), inFlight, { known: false, hasLiveRun: false }),
    ).toBe(false);
    expect(
      matchesInFlightCreate(session('s-new', { preview: 'Hello' }), inFlight, { known: false, hasLiveRun: false }),
    ).toBe(false);
    expect(
      matchesInFlightCreate(session('s-new'), inFlight, { known: false, hasLiveRun: true }),
    ).toBe(false);
    expect(
      matchesInFlightCreate(
        session('s-new', { title: 'Other named chat', titleOrigin: 'gateway' }),
        inFlight,
        { known: false, hasLiveRun: false },
      ),
    ).toBe(false);
  });

  it('matches an explicit requestedTitle when the pending session was renamed before sending', () => {
    const inFlight = [{ agentId: 'agent-alpha', requestedTitle: 'Sprint notes' }];
    expect(
      matchesInFlightCreate(
        session('s-new', { title: 'Sprint notes', titleOrigin: 'gateway' }),
        inFlight,
        { known: false, hasLiveRun: false },
      ),
    ).toBe(true);
  });
});

describe('isEmptyOrphanedSession', () => {
  it('suppresses orphans only while the gateway still reports them as empty and idle', () => {
    expect(isEmptyOrphanedSession({ messageCount: 0, preview: '' }, false)).toBe(true);
    expect(isEmptyOrphanedSession({ messageCount: 0, preview: '   ' }, false)).toBe(true);
    expect(isEmptyOrphanedSession({ messageCount: 1, preview: '' }, false)).toBe(false);
    expect(isEmptyOrphanedSession({ messageCount: 0, preview: 'First message' }, false)).toBe(false);
    expect(isEmptyOrphanedSession({ messageCount: 0, preview: '' }, true)).toBe(false);
  });
});

describe('sameSessions', () => {
  it('sees a changed value, an added field, distinct undefined keys, another order and another length', () => {
    const list = [session('a'), session('b')];
    expect(sameSessions(list, [session('a'), session('b')])).toBe(true);
    expect(sameSessions(list, [session('a'), session('b', { messageCount: 1 })])).toBe(false);
    expect(sameSessions(list, [session('a'), session('b', { reasoningEffort: 'high' })])).toBe(false);
    expect(sameSessions([session('a', { reasoningEffort: undefined })], [session('a', { titleSource: undefined })])).toBe(false);
    expect(sameSessions(list, [session('b'), session('a')])).toBe(false);
    expect(sameSessions(list, [session('a')])).toBe(false);
  });
});

describe('withFields', () => {
  it('takes only the fields that were asked to change from the answer', () => {
    const current = session('a', { title: 'Release notes', messageCount: 3, pinned: false });
    const answer = session('a', { title: 'Untitled session', messageCount: 2, pinned: true });
    expect(withFields(current, answer, ['pinned'])).toEqual({ ...current, pinned: true });
  });

  it('can take a pin back', () => {
    const current = session('a', { pinned: true });
    expect(withFields(current, session('a', { pinned: false }), ['pinned']).pinned).toBe(false);
  });

  it('takes the name and where it comes from together', () => {
    const current = session('a', { messageCount: 3 });
    const answer = session('a', { title: 'Release notes', titleOrigin: 'gateway', titleSource: 'user' });
    expect(withFields(current, answer, TITLE_FIELDS)).toEqual({
      ...current,
      title: 'Release notes',
      titleOrigin: 'gateway',
      titleSource: 'user',
    });
  });
});

describe('preserveSessionPlacement', () => {
  it('keeps list placement when single-session lookup synthesizes a different gitRepoRoot for the same cwd', () => {
    const previous = session('a', {
      cwd: '/workspace/monorepo/packages/app',
      gitRepoRoot: null,
      projectName: 'app',
      projectInferred: false,
    });
    const fresh = session('a', {
      cwd: '/workspace/monorepo/packages/app',
      gitRepoRoot: '/workspace/monorepo',
      projectName: 'monorepo',
      projectInferred: false,
      messageCount: 7,
    });
    expect(preserveSessionPlacement(previous, fresh)).toMatchObject({
      messageCount: 7,
      cwd: '/workspace/monorepo/packages/app',
      gitRepoRoot: null,
      projectName: 'app',
      projectInferred: false,
    });
  });

  it('treats Windows slash and case differences in cwd as the same folder', () => {
    const previous = session('a', {
      cwd: 'C:\\dev\\repo\\sub',
      gitRepoRoot: null,
      projectName: 'sub',
    });
    const fresh = session('a', {
      cwd: 'c:/dev/repo/sub/',
      gitRepoRoot: 'C:/dev/repo',
      projectName: 'repo',
    });
    expect(preserveSessionPlacement(previous, fresh)).toMatchObject({
      gitRepoRoot: null,
      projectName: 'sub',
    });
  });

  it('adopts the fresh placement when cwd actually changed or was previously empty', () => {
    const unassigned = session('a', { cwd: null, gitRepoRoot: null, projectName: 'Unassigned' });
    const moved = session('a', {
      cwd: '/workspace/new-proj',
      gitRepoRoot: '/workspace/new-proj',
      projectName: 'new-proj',
    });
    expect(preserveSessionPlacement(unassigned, moved)).toEqual(moved);

    const oldDir = session('a', { cwd: '/workspace/old', gitRepoRoot: null, projectName: 'old' });
    expect(preserveSessionPlacement(oldDir, moved)).toEqual(moved);
  });

  it('clears projectInferred once the gateway confirms the same cwd', () => {
    const inferred = session('a', {
      cwd: '/workspace/monorepo/sub',
      gitRepoRoot: null,
      projectName: 'sub',
      projectInferred: true,
    });
    const confirmed = session('a', {
      cwd: '/workspace/monorepo/sub',
      gitRepoRoot: '/workspace/monorepo',
      projectName: 'monorepo',
      projectInferred: false,
    });
    expect(preserveSessionPlacement(inferred, confirmed)).toMatchObject({
      projectName: 'sub',
      gitRepoRoot: null,
      projectInferred: false,
    });
  });

  it('returns fresh as-is for brand-new sessions', () => {
    const fresh = session('brand-new', { gitRepoRoot: '/workspace/demo-app' });
    expect(preserveSessionPlacement(undefined, fresh)).toBe(fresh);
  });
});

describe('planSessionPush', () => {
  const agents = [
    { id: 'agent-local-default', hostId: 'host-local', profile: null },
    { id: 'agent-local-p1', hostId: 'host-local', profile: 'p1' },
    { id: 'agent-remote-default', hostId: 'host-remote', profile: null },
  ];
  const existing = [
    session('s1', { hostId: 'host-local', agentId: 'agent-local-default' }),
    session('s2', { hostId: 'host-local', agentId: 'agent-local-p1' }),
    session('s1', { hostId: 'host-remote', agentId: 'agent-remote-default' }),
  ];

  it('isolates updates by hostId and profile and ignores unconfigured profiles', () => {
    const seq = new Map<string, number>();
    const plan = planSessionPush(
      {
        hostId: 'host-local',
        type: 'sessions.changed',
        changes: [
          { profile: 'default', seq: 1, session_ids: ['s1'], deleted_ids: [], full_refresh: false },
          { profile: 'unconfigured', seq: 1, session_ids: ['sx'], full_refresh: false },
        ],
      },
      { agents, sessions: existing, lastSeqByScope: seq },
    );
    expect(plan).toEqual({
      kind: 'targeted',
      updated: [{ agentId: 'agent-local-default', sessionId: 's1' }],
      deletedKeys: [],
    });
    expect(seq.get('host-local:default')).toBe(1);
    expect(seq.has('host-local:unconfigured')).toBe(false);

    // Later gaps or full_refresh on an unconfigured profile do not force a full refresh.
    expect(
      planSessionPush(
        {
          hostId: 'host-local',
          type: 'sessions.changed',
          changes: [{ profile: 'unconfigured', seq: 99, full_refresh: true }],
        },
        { agents, sessions: existing, lastSeqByScope: seq },
      ),
    ).toEqual({ kind: 'targeted', updated: [], deletedKeys: [] });
  });

  it('tracks seq independently per host so multi-host pushes never clobber each other', () => {
    const seq = new Map<string, number>();
    expect(
      planSessionPush(
        {
          hostId: 'host-local',
          type: 'sessions.changed',
          changes: [{ profile: 'default', seq: 500, session_ids: ['s1'] }],
        },
        { agents, sessions: existing, lastSeqByScope: seq },
      ),
    ).toEqual({
      kind: 'targeted',
      updated: [{ agentId: 'agent-local-default', sessionId: 's1' }],
      deletedKeys: [],
    });
    expect(
      planSessionPush(
        {
          hostId: 'host-remote',
          type: 'sessions.changed',
          changes: [{ profile: 'default', seq: 1, session_ids: ['s1'] }],
        },
        { agents, sessions: existing, lastSeqByScope: seq },
      ),
    ).toEqual({
      kind: 'targeted',
      updated: [{ agentId: 'agent-remote-default', sessionId: 's1' }],
      deletedKeys: [],
    });
    expect(
      planSessionPush(
        {
          hostId: 'host-local',
          type: 'sessions.changed',
          changes: [{ profile: 'default', seq: 501, session_ids: ['s1'] }],
        },
        { agents, sessions: existing, lastSeqByScope: seq },
      ),
    ).toEqual({
      kind: 'targeted',
      updated: [{ agentId: 'agent-local-default', sessionId: 's1' }],
      deletedKeys: [],
    });
    expect(
      planSessionPush(
        {
          hostId: 'host-remote',
          type: 'sessions.changed',
          changes: [{ profile: 'default', seq: 2, session_ids: ['s1'] }],
        },
        { agents, sessions: existing, lastSeqByScope: seq },
      ),
    ).toEqual({
      kind: 'targeted',
      updated: [{ agentId: 'agent-remote-default', sessionId: 's1' }],
      deletedKeys: [],
    });
    expect(seq.get('host-local:default')).toBe(501);
    expect(seq.get('host-remote:default')).toBe(2);
  });

  it('triggers full refresh on gateway restart seq reset (500 -> 1) without mutating seq map', () => {
    const seq = new Map<string, number>([['host-local:default', 500]]);
    expect(
      planSessionPush(
        {
          hostId: 'host-local',
          type: 'sessions.changed',
          changes: [{ profile: 'default', seq: 1, session_ids: ['s1'] }],
        },
        { agents, sessions: existing, lastSeqByScope: seq },
      ),
    ).toEqual({ kind: 'full' });
    expect(seq.get('host-local:default')).toBe(500);
  });

  it('handles sequential deltas for the same profile in one event and ignores removed hosts', () => {
    const seq = new Map<string, number>([['host-local:default', 4]]);
    expect(
      planSessionPush(
        {
          hostId: 'host-local',
          type: 'sessions.changed',
          changes: [
            { profile: 'default', seq: 5, session_ids: ['s1'] },
            { profile: 'default', seq: 6, session_ids: ['s2'] },
          ],
        },
        { agents, sessions: existing, lastSeqByScope: seq },
      ),
    ).toEqual({
      kind: 'targeted',
      updated: [
        { agentId: 'agent-local-default', sessionId: 's1' },
        { agentId: 'agent-local-default', sessionId: 's2' },
      ],
      deletedKeys: [],
    });
    expect(seq.get('host-local:default')).toBe(6);

    // Removed / unknown host never triggers a refresh or pollutes lastSeqByScope.
    expect(
      planSessionPush(
        { hostId: 'host-removed', type: 'host.reconnected' },
        { agents, sessions: existing, lastSeqByScope: seq },
      ),
    ).toEqual({ kind: 'targeted', updated: [], deletedKeys: [] });
    expect(
      planSessionPush(
        {
          hostId: 'host-removed',
          type: 'sessions.changed',
          changes: [{ profile: 'default', seq: 1, session_ids: ['s9'] }],
        },
        { agents, sessions: existing, lastSeqByScope: seq },
      ),
    ).toEqual({ kind: 'targeted', updated: [], deletedKeys: [] });
    expect(seq.has('host-removed:default')).toBe(false);
  });

  it('handles deletions and deduplicates overlapping updated/deleted ids', () => {
    const seq = new Map<string, number>();
    const plan = planSessionPush(
      {
        hostId: 'host-local',
        type: 'sessions.changed',
        changes: [
          { profile: 'p1', seq: 1, session_ids: ['s-new', 's-gone'], deleted_ids: ['s-gone'] },
        ],
      },
      { agents, sessions: existing, lastSeqByScope: seq },
    );
    expect(plan).toEqual({
      kind: 'targeted',
      updated: [{ agentId: 'agent-local-p1', sessionId: 's-new' }],
      deletedKeys: ['agent-local-p1:s-gone'],
    });
  });

  it('falls back to full refresh on reconnect, full_refresh, legacy payload, bulk updates, or seq gap', () => {
    const seq = new Map<string, number>([['host-local:default', 5]]);
    expect(planSessionPush({ hostId: 'host-local', type: 'host.reconnected' }, { agents, sessions: existing, lastSeqByScope: seq })).toEqual({ kind: 'full' });
    expect(planSessionPush({ hostId: 'host-local', type: 'sessions.changed', fullRefresh: true, changes: [{ profile: 'default', seq: 6, session_ids: ['s1'] }] }, { agents, sessions: existing, lastSeqByScope: seq })).toEqual({ kind: 'full' });
    expect(planSessionPush({ hostId: 'host-local', type: 'sessions.changed', changes: [{ profile: 'default', seq: 6, full_refresh: true }] }, { agents, sessions: existing, lastSeqByScope: seq })).toEqual({ kind: 'full' });
    expect(planSessionPush({ hostId: 'host-local', type: 'sessions.changed' }, { agents, sessions: existing, lastSeqByScope: seq })).toEqual({ kind: 'full' });
    // Bulk: > MAX_TARGETED_SESSION_UPDATES
    const manyIds = Array.from({ length: MAX_TARGETED_SESSION_UPDATES + 1 }, (_, i) => `s-${i}`);
    expect(planSessionPush({ hostId: 'host-local', type: 'sessions.changed', changes: [{ profile: 'default', seq: 6, session_ids: manyIds }] }, { agents, sessions: existing, lastSeqByScope: seq })).toEqual({ kind: 'full' });
    // Sequence gap: 5 -> 7
    expect(planSessionPush({ hostId: 'host-local', type: 'sessions.changed', changes: [{ profile: 'default', seq: 7, session_ids: ['s1'] }] }, { agents, sessions: existing, lastSeqByScope: seq })).toEqual({ kind: 'full' });
    // Sequence duplicate: 5 -> 5 is skipped cleanly with zero fetches
    expect(planSessionPush({ hostId: 'host-local', type: 'sessions.changed', changes: [{ profile: 'default', seq: 5, session_ids: ['s1'] }] }, { agents, sessions: existing, lastSeqByScope: seq })).toEqual({ kind: 'targeted', updated: [], deletedKeys: [] });
  });

  it('targets matching existing sessions on session.title and falls back when unknown', () => {
    const seq = new Map<string, number>();
    expect(planSessionPush({ hostId: 'host-local', type: 'session.title', sessionId: 's1', title: 'Renamed' }, { agents, sessions: existing, lastSeqByScope: seq })).toEqual({
      kind: 'targeted',
      updated: [{ agentId: 'agent-local-default', sessionId: 's1' }],
      deletedKeys: [],
    });
    expect(planSessionPush({ hostId: 'host-local', type: 'session.title', sessionId: 'unknown' }, { agents, sessions: existing, lastSeqByScope: seq })).toEqual({ kind: 'full' });
  });
});

describe('isSessionNotFoundError', () => {
  it('matches 404 and session-gone errors without matching unrelated failures', () => {
    expect(isSessionNotFoundError(new Error('gateway refused: Session not found (/api/sessions/s1)'))).toBe(true);
    expect(isSessionNotFoundError('HTTP 404 (/api/sessions/s1)')).toBe(true);
    expect(isSessionNotFoundError('Preview mode: that session no longer exists.')).toBe(true);
    expect(isSessionNotFoundError('method not found: plugin.x')).toBe(false);
    expect(isSessionNotFoundError('HTTP 503 Service Unavailable')).toBe(false);
  });
});

describe('reconcileSessions and sameSessionSummary', () => {
  it('returns the exact previous array reference when every session matches in the same order', () => {
    const previous = [session('a', { messageCount: 4 }), session('b', { pinned: true })];
    const incoming = previous.map((s) => JSON.parse(JSON.stringify(s)) as SessionSummary);

    const reconciled = reconcileSessions(previous, incoming);
    expect(reconciled).toBe(previous);
    expect(reconciled[0]).toBe(previous[0]);
    expect(reconciled[1]).toBe(previous[1]);
  });

  it('returns the exact previous array reference for empty lists and identical references', () => {
    const empty: SessionSummary[] = [];
    expect(reconcileSessions(empty, [])).toBe(empty);
    const populated = [session('a')];
    expect(reconcileSessions(populated, populated)).toBe(populated);
  });

  it('reuses exact object references for all unchanged sessions when 1 of 1000 changes', () => {
    const previous = Array.from({ length: 1000 }, (_, i) => session(`s-${i}`, { messageCount: i }));
    const incoming = previous.map((s) => ({ ...s }));
    incoming[412] = { ...incoming[412], messageCount: 9999, updatedAt: 1_700_009_999 };

    const reconciled = reconcileSessions(previous, incoming);
    expect(reconciled).not.toBe(previous);
    expect(reconciled).toHaveLength(1000);
    for (let i = 0; i < 1000; i += 1) {
      if (i === 412) {
        expect(reconciled[i]).toBe(incoming[412]);
        expect(reconciled[i]).not.toBe(previous[412]);
      } else {
        expect(reconciled[i]).toBe(previous[i]);
      }
    }
  });

  it('reuses unchanged object references when an updated session moves to the front', () => {
    const previous = [session('a'), session('b'), session('c')];
    const updatedC = session('c', { messageCount: 5, updatedAt: 1_700_000_999 });
    const incoming = [updatedC, session('a'), session('b')];

    const reconciled = reconcileSessions(previous, incoming);
    expect(reconciled).not.toBe(previous);
    expect(reconciled[0]).toBe(updatedC);
    expect(reconciled[1]).toBe(previous[0]);
    expect(reconciled[2]).toBe(previous[1]);
  });

  it('invalidates the array while sharing row references on order, add and delete changes', () => {
    const a = session('a');
    const b = session('b');
    const c = session('c');
    const previous = [a, b];

    // Swap order
    const swapped = reconcileSessions(previous, [{ ...b }, { ...a }]);
    expect(swapped).not.toBe(previous);
    expect(swapped[0]).toBe(b);
    expect(swapped[1]).toBe(a);

    // Append
    const appended = reconcileSessions(previous, [{ ...a }, { ...b }, c]);
    expect(appended).not.toBe(previous);
    expect(appended[0]).toBe(a);
    expect(appended[1]).toBe(b);
    expect(appended[2]).toBe(c);

    // Truncate trailing row
    const truncated = reconcileSessions(previous, [{ ...a }]);
    expect(truncated).not.toBe(previous);
    expect(truncated).toHaveLength(1);
    expect(truncated[0]).toBe(a);

    // Delete leading row
    const shifted = reconcileSessions(previous, [{ ...b }]);
    expect(shifted).not.toBe(previous);
    expect(shifted).toHaveLength(1);
    expect(shifted[0]).toBe(b);
  });

  it('invalidates on every SessionSummary field change and dynamic nested fields', () => {
    const base: SessionSummary = {
      ...session('s1'),
      projectInferred: false,
      gitRepoRoot: '/workspace/demo-app',
      reasoningEffort: null,
      titlePending: false,
      titleProvisional: false,
      titleWanted: false,
      activity: 'thinking',
      activityTool: 'search',
      failure: 'failed',
      awaiting: undefined,
      unread: false,
      localOnly: false,
    };
    const changes: Array<[string, Record<string, unknown>]> = [
      ['id', { id: 's2' }],
      ['title', { title: 'Changed' }],
      ['preview', { preview: 'New preview' }],
      ['hostId', { hostId: 'host-remote' }],
      ['agentId', { agentId: 'agent-beta' }],
      ['agentName', { agentName: 'Beta' }],
      ['agentColor', { agentColor: '#10b981' }],
      ['projectName', { projectName: 'Other App' }],
      ['projectInferred', { projectInferred: true }],
      ['cwd', { cwd: '/workspace/other' }],
      ['gitBranch', { gitBranch: 'dev' }],
      ['gitRepoRoot', { gitRepoRoot: '/workspace/other' }],
      ['model', { model: 'model-x' }],
      ['provider', { provider: 'provider-x' }],
      ['reasoningEffort', { reasoningEffort: 'high' }],
      ['status', { status: 'running' }],
      ['pinned', { pinned: true }],
      ['archived', { archived: true }],
      ['createdAt', { createdAt: 1_700_000_001 }],
      ['updatedAt', { updatedAt: 1_700_000_001 }],
      ['messageCount', { messageCount: 1 }],
      ['source', { source: 'cron' }],
      ['titleOrigin', { titleOrigin: 'gateway' }],
      ['titleSource', { titleSource: 'user' }],
      ['titlePending', { titlePending: true }],
      ['titleProvisional', { titleProvisional: true }],
      ['titleWanted', { titleWanted: true }],
      ['activity', { activity: 'writing' }],
      ['activityTool', { activityTool: 'terminal' }],
      ['failure', { failure: 'interrupted' }],
      ['awaiting', { awaiting: 'answer' }],
      ['unread', { unread: true }],
      ['localOnly', { localOnly: true }],
      ['unknownExtraKey', { futureField: 'added' }],
      ['unknownNestedArray', { tags: ['a', 'b'] }],
      ['unknownNestedObject', { meta: { nested: 1 } }],
    ];

    for (const [field, patch] of changes) {
      const prev = [{ ...base }];
      const next = [{ ...base, ...patch } as SessionSummary];
      const out = reconcileSessions(prev, next);
      expect(out, `array changed for ${field}`).not.toBe(prev);
      expect(out[0], `item changed for ${field}`).not.toBe(prev[0]);
    }
  });

  it('deep-compares nested objects/arrays, key presence, NaN, Date and exotic objects safely', () => {
    const withNested = (obj: Record<string, unknown>) => ({ ...session('a'), ...obj } as SessionSummary);

    // Deep equal nested objects (different key insertion order) and nested arrays
    const a = withNested({ meta: { x: 1, y: [1, { z: 'ok' }] } });
    const b = withNested({ meta: { y: [1, { z: 'ok' }], x: 1 } });
    expect(sameSessionSummary(a, b)).toBe(true);

    // Deep leaf change in nested array/object
    const c = withNested({ meta: { x: 1, y: [1, { z: 'changed' }] } });
    expect(sameSessionSummary(a, c)).toBe(false);

    // Nested array length change
    const d = withNested({ meta: { x: 1, y: [1] } });
    expect(sameSessionSummary(a, d)).toBe(false);

    // Own undefined key vs absent key, and different undefined keys
    expect(sameSessionSummary(withNested({ extra: undefined }), session('a'))).toBe(false);
    expect(sameSessionSummary(withNested({ keyA: undefined }), withNested({ keyB: undefined }))).toBe(false);

    // NaN stays equal to NaN
    expect(sameSessionSummary(withNested({ score: Number.NaN }), withNested({ score: Number.NaN }))).toBe(true);

    // Date compares timestamp
    expect(sameSessionSummary(withNested({ at: new Date(1000) }), withNested({ at: new Date(1000) }))).toBe(true);
    expect(sameSessionSummary(withNested({ at: new Date(1000) }), withNested({ at: new Date(2000) }))).toBe(false);

    // Non-plain exotic instances (Set/Map) are never falsely treated as equal
    expect(sameSessionSummary(withNested({ s: new Set([1]) }), withNested({ s: new Set([2]) }))).toBe(false);
    expect(sameSessionSummary(withNested({ m: new Map([['a', 1]]) }), withNested({ m: new Map([['b', 2]]) }))).toBe(false);
  });

  it('preserves array and row identity through mergeSessionList on unchanged and 1-changed refreshes', () => {
    const previous = [session('a', { messageCount: 4 }), session('b', { messageCount: 2 })];
    const sameFresh = [session('a', { messageCount: 4 }), session('b', { messageCount: 2 })];
    expect(mergeSessionList(previous, sameFresh, ctx())).toBe(previous);

    const oneChanged = [session('a', { messageCount: 4 }), session('b', { messageCount: 3 })];
    const merged = mergeSessionList(previous, oneChanged, ctx());
    expect(merged).not.toBe(previous);
    expect(merged[0]).toBe(previous[0]);
    expect(merged[1]).not.toBe(previous[1]);
    expect(merged[1].messageCount).toBe(3);

    // Unchanged refresh that keeps a locally-created session still returns exact previous array
    const withKept = [session('new', { messageCount: 1 }), session('a', { messageCount: 4 })];
    const mergedKept = mergeSessionList(
      withKept,
      [session('a', { messageCount: 4 })],
      ctx({ createdAtMs: new Map([['agent-alpha:new', 1500]]) }),
    );
    expect(mergedKept).toBe(withKept);
  });
});

describe('completeAgentsForPruning', () => {
  const many = (agentId: string, count: number) =>
    Array.from({ length: count }, (_, i) => session(`s-${i}`, { agentId }));

  it('treats a native agent with >= 100 sessions as complete when hasMoreByAgent is false', () => {
    const complete = completeAgentsForPruning(
      many('agent-alpha', 150),
      new Set(['agent-alpha']),
      { 'agent-alpha': false },
      100,
    );
    expect([...complete]).toEqual(['agent-alpha']);
  });

  it('treats an agent as incomplete when hasMoreByAgent is true, regardless of row count', () => {
    const complete = completeAgentsForPruning(
      [...many('agent-alpha', 150), ...many('agent-beta', 12)],
      new Set(['agent-alpha', 'agent-beta']),
      { 'agent-alpha': true, 'agent-beta': true },
      100,
    );
    expect([...complete]).toEqual([]);
  });

  it('falls back to the page-limit heuristic only when hasMoreByAgent omits the agent', () => {
    const complete = completeAgentsForPruning(
      [...many('agent-small', 99), ...many('agent-full', 100), ...many('agent-native', 250)],
      new Set(['agent-small', 'agent-full', 'agent-native']),
      { 'agent-native': false },
      100,
    );
    expect([...complete].sort()).toEqual(['agent-native', 'agent-small']);

    const fallbackOnly = completeAgentsForPruning(
      [...many('agent-small', 99), ...many('agent-full', 100)],
      new Set(['agent-small', 'agent-full']),
      undefined,
      100,
    );
    expect([...fallbackOnly]).toEqual(['agent-small']);
  });

  it('never marks an unanswered agent complete even if hasMoreByAgent mentions it', () => {
    const complete = completeAgentsForPruning(
      [],
      new Set(),
      { 'agent-alpha': false },
      100,
    );
    expect([...complete]).toEqual([]);
  });
});
