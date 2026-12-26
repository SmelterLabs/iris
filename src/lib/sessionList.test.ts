import { describe, expect, it } from 'vitest';
import {
  TITLE_FIELDS,
  mergeSessionList,
  reconcileSessions,
  sameSessionSummary,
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
