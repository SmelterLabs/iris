// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EXISTING_DRAFT_STORAGE_PREFIX,
  buildStartupPrunePatch,
  clearExistingSessionDraft,
  clearSessionDraft,
  createExistingDraftStore,
  createLocalStatePatchQueue,
  diffLocalSessionState,
  isExistingSessionKey,
  isLocalStatePatchEmpty,
  loadExistingSessionDrafts,
  mergeLocalStatePatches,
  mergeRestoredExistingDrafts,
  pruneExistingSessionDrafts,
  setSessionDraft,
  writeExistingSessionDraft,
} from './drafts';
import { loadHeldMessages, storeHeldMessage } from './heldMessages';
import type { LocalSessionState, LocalStatePatch, PendingSessionRecord } from './types';

function makeState(over: Partial<LocalSessionState> = {}): LocalSessionState {
  return {
    version: 1,
    pendingSessions: [],
    orphanedSessions: [],
    leftoverCleanupAgents: [],
    titleRecords: {},
    ...over,
  };
}

function makePending(id: string, agentId: string, draft: string): PendingSessionRecord {
  return {
    id: `pending-${id}`,
    agentId,
    request: { cwd: '/workspace/demo-app' },
    createdAt: 1_700_000_000,
    draft,
    pinned: false,
  };
}

beforeEach(() => {
  localStorage.clear();
  vi.useRealTimers();
});

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

describe('existing-chat draft storage', () => {
  it('distinguishes existing gateway session keys from pending draft keys', () => {
    expect(isExistingSessionKey('agent-alpha:sess-1')).toBe(true);
    expect(isExistingSessionKey('agent-alpha:pending-abc')).toBe(false);
    expect(isExistingSessionKey('no-colon')).toBe(false);
    expect(isExistingSessionKey(':sess-1')).toBe(false);
    expect(isExistingSessionKey('agent-alpha:')).toBe(false);
  });

  it('round-trips unsent existing-chat drafts and ignores unknown agents, pending keys, and corrupt rows', () => {
    const agents = new Set(['agent-alpha', 'agent-beta']);
    expect(writeExistingSessionDraft('agent-alpha:sess-1', 'check the migration diff', 1000)).toEqual({ ok: true });
    expect(writeExistingSessionDraft('agent-beta:sess-2', 'draft two', 2000)).toEqual({ ok: true });
    expect(writeExistingSessionDraft('agent-gone:sess-3', 'orphan agent', 3000)).toEqual({ ok: true });
    expect(writeExistingSessionDraft('agent-alpha:pending-1', 'pending ignored', 4000)).toEqual({ ok: true });
    localStorage.setItem(`${EXISTING_DRAFT_STORAGE_PREFIX}agent-alpha:bad`, '{not json');
    localStorage.setItem(`${EXISTING_DRAFT_STORAGE_PREFIX}agent-alpha:blank`, '{"text":"   ","updatedAt":10}');

    expect(loadExistingSessionDrafts(agents)).toEqual({
      'agent-alpha:sess-1': { text: 'check the migration diff', updatedAt: 1000 },
      'agent-beta:sess-2': { text: 'draft two', updatedAt: 2000 },
    });
  });

  it('keeps queued Send when done messages cleanly separate from device-local unsent drafts', () => {
    const agents = new Set(['agent-alpha']);
    const key = 'agent-alpha:sess-1';
    storeHeldMessage(key, { text: 'queued follow-up', attachments: [], state: 'waiting' });
    writeExistingSessionDraft(key, 'separate composer note', 5000);

    const drafts = loadExistingSessionDrafts(agents);
    const held = loadHeldMessages(agents);
    expect(drafts[key]?.text).toBe('separate composer note');
    expect(held[key]?.text).toBe('queued follow-up');
    expect(held[key]?.state).toBe('asking');

    clearExistingSessionDraft(key);
    expect(loadExistingSessionDrafts(agents)).toEqual({});
    expect(loadHeldMessages(agents)[key]?.text).toBe('queued follow-up');
  });

  it('debounces edits, flushes synchronously on eviction, and clears immediately on send or manual clear', () => {
    vi.useFakeTimers();
    let now = 1000;
    const mirrored: Array<{ key: string; text: string; updatedAt: number }> = [];
    const store = createExistingDraftStore({
      debounceMs: 250,
      now: () => (now += 10),
      onPersist: (key, text, updatedAt) => mirrored.push({ key, text, updatedAt }),
    });

    store.set('agent-alpha:sess-1', 'first');
    store.set('agent-alpha:sess-1', 'first revision');
    // Not written before debounce unless flushed.
    expect(localStorage.getItem(`${EXISTING_DRAFT_STORAGE_PREFIX}agent-alpha:sess-1`)).toBeNull();

    vi.advanceTimersByTime(250);
    expect(loadExistingSessionDrafts(new Set(['agent-alpha']))['agent-alpha:sess-1']?.text).toBe(
      'first revision',
    );
    expect(mirrored).toHaveLength(1);

    // Edit again and simulate mobile tab eviction via flush().
    store.set('agent-alpha:sess-1', 'unsaved before eviction');
    store.flush();
    expect(loadExistingSessionDrafts(new Set(['agent-alpha']))['agent-alpha:sess-1']?.text).toBe(
      'unsaved before eviction',
    );

    // Clearing (e.g. on successful send) removes immediately without waiting for debounce.
    store.clear('agent-alpha:sess-1');
    expect(localStorage.getItem(`${EXISTING_DRAFT_STORAGE_PREFIX}agent-alpha:sess-1`)).toBeNull();
    expect(mirrored.at(-1)?.text).toBe('');
  });

  it('surfaces storage write failures instead of dropping them silently and clears on recovery', () => {
    let fail = true;
    const backing = new Map<string, string>();
    const flakyStorage = {
      get length() {
        return backing.size;
      },
      key: (i: number) => [...backing.keys()][i] ?? null,
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (fail) throw new Error('QuotaExceededError: storage full');
        backing.set(k, v);
      },
      removeItem: (k: string) => {
        backing.delete(k);
      },
      clear: () => backing.clear(),
    } as Storage;

    const errors: Array<string | null> = [];
    const store = createExistingDraftStore({
      storage: flakyStorage,
      onError: (msg) => errors.push(msg),
    });

    store.set('agent-alpha:sess-1', 'important text');
    store.flush();
    expect(errors.at(-1)).toContain('QuotaExceededError');

    fail = false;
    store.set('agent-alpha:sess-1', 'important text');
    store.flush();
    expect(errors.at(-1)).toBeNull();
    expect(loadExistingSessionDrafts(new Set(['agent-alpha']), flakyStorage)['agent-alpha:sess-1']?.text).toBe(
      'important text',
    );
  });

  it('merges restored drafts favoring newer timestamps without overwriting live typing', () => {
    const merged = mergeRestoredExistingDrafts(
      { 'agent-alpha:typing': 'already typing' },
      {
        'agent-alpha:typing': { text: 'older stored', updatedAt: 9999 },
        'agent-alpha:local-newer': { text: 'from localStorage', updatedAt: 500 },
        'agent-alpha:state-newer': { text: 'stale local', updatedAt: 100 },
      },
      {
        'agent-alpha:local-newer': { text: 'older disk', updatedAt: 400 },
        'agent-alpha:state-newer': { text: 'newer disk', updatedAt: 900 },
        'agent-alpha:disk-only': { text: 'recovered from disk', updatedAt: 300 },
      },
    );
    expect(merged).toEqual({
      'agent-alpha:typing': 'already typing',
      'agent-alpha:local-newer': 'from localStorage',
      'agent-alpha:state-newer': 'newer disk',
      'agent-alpha:disk-only': 'recovered from disk',
    });
  });

  it('updates and clears immutable draft maps cleanly', () => {
    const d0: Record<string, string> = {};
    const d1 = setSessionDraft(d0, 'agent-alpha:s1', 'hello');
    expect(d1).toEqual({ 'agent-alpha:s1': 'hello' });
    expect(setSessionDraft(d1, 'agent-alpha:s1', 'hello')).toBe(d1);
    const d2 = clearSessionDraft(d1, 'agent-alpha:s1');
    expect(d2).toEqual({});
    expect('agent-alpha:s1' in d2).toBe(false);
  });
});

describe('key-level LocalStatePatch diffing and serialized queue', () => {
  it('emits minimal per-key patches so unrelated entries from other devices are never touched', () => {
    const base = makeState({
      pendingSessions: [makePending('a', 'agent-alpha', 'hello')],
      titleRecords: {
        'agent-alpha:s1': { phase: 'settled', title: 'One' },
      },
      usualReasoningEffort: 'medium',
    });

    const next = makeState({
      pendingSessions: [
        makePending('a', 'agent-alpha', 'hello'),
        makePending('b', 'agent-beta', 'second draft'),
      ],
      titleRecords: {
        'agent-alpha:s1': { phase: 'settled', title: 'One' },
      },
      usualReasoningEffort: 'medium',
    });

    const patch = diffLocalSessionState(base, next, 12345);
    expect(patch.upsertPendingSessions).toEqual([
      { ...makePending('b', 'agent-beta', 'second draft'), updatedAt: 12345 },
    ]);
    expect(patch.removePendingSessions).toBeUndefined();
    expect(patch.upsertTitleRecords).toBeUndefined();
    expect(patch.usualReasoningEffort).toBeUndefined();
    expect(isLocalStatePatchEmpty(diffLocalSessionState(next, next, 12345))).toBe(true);
  });

  it('coalesces upserts and removes cleanly when merging queued patches', () => {
    const p1 = makePending('a', 'agent-alpha', 'v1');
    const p2 = makePending('a', 'agent-alpha', 'v2');
    const mergedRemove = mergeLocalStatePatches(
      { upsertPendingSessions: [p1], upsertSessionDrafts: { 'agent-alpha:s1': { text: 'hi', updatedAt: 1 } } },
      { removePendingSessions: ['agent-alpha:pending-a'], removeSessionDrafts: ['agent-alpha:s1'] },
    );
    expect(mergedRemove.upsertPendingSessions).toBeUndefined();
    expect(mergedRemove.removePendingSessions).toEqual(['agent-alpha:pending-a']);
    expect(mergedRemove.upsertSessionDrafts).toBeUndefined();
    expect(mergedRemove.removeSessionDrafts).toEqual(['agent-alpha:s1']);

    const mergedReadd = mergeLocalStatePatches(mergedRemove, { upsertPendingSessions: [p2] });
    expect(mergedReadd.removePendingSessions).toBeUndefined();
    expect(mergedReadd.upsertPendingSessions).toEqual([p2]);
  });

  it('retains failed patches for retry and surfaces/clears save errors', async () => {
    let shouldFail = true;
    const sent: LocalStatePatch[] = [];
    const errors: Array<string | null> = [];
    const queue = createLocalStatePatchQueue({
      send: async (patch) => {
        if (shouldFail) throw new Error('disk read-only');
        sent.push(patch);
      },
      onError: (msg) => errors.push(msg),
    });

    await queue.enqueue({ upsertPendingSessions: [makePending('a', 'agent-alpha', 'draft a')] });
    expect(sent).toHaveLength(0);
    expect(errors.at(-1)).toBe('disk read-only');
    expect(queue.hasPending()).toBe(true);

    // Another edit arrives while disk recovers: both patches coalesce and save cleanly.
    shouldFail = false;
    await queue.enqueue({ upsertPendingSessions: [makePending('b', 'agent-beta', 'draft b')] });
    expect(errors.at(-1)).toBeNull();
    expect(queue.hasPending()).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0].upsertPendingSessions?.map((p) => p.id)).toEqual(['pending-a', 'pending-b']);
  });

  it('builds a removal-only startup prune patch for entries filtered out on restore', () => {
    const stored = makeState({
      pendingSessions: [
        makePending('keep', 'agent-alpha', 'still configured'),
        makePending('gone', 'agent-removed', 'orphaned pending'),
      ],
      orphanedSessions: [
        { agentId: 'agent-alpha', sessionId: 's1' },
        { agentId: 'agent-removed', sessionId: 's2' },
      ],
      titleRecords: {
        'agent-alpha:s1': { phase: 'settled', title: 'Kept' },
        'agent-removed:s2': { phase: 'settled', title: 'Removed' },
      },
      usualReasoningEffort: 'high',
    });
    const restored = makeState({
      pendingSessions: [makePending('keep', 'agent-alpha', 'still configured')],
      orphanedSessions: [{ agentId: 'agent-alpha', sessionId: 's1' }],
      titleRecords: {
        'agent-alpha:s1': { phase: 'settled', title: 'Kept' },
      },
      usualReasoningEffort: 'high',
    });

    const prune = buildStartupPrunePatch(stored, restored);
    expect(prune).toEqual({
      removePendingSessions: ['agent-removed:pending-gone'],
      removeOrphanedSessions: [{ agentId: 'agent-removed', sessionId: 's2' }],
      removeTitleRecords: ['agent-removed:s2'],
    });
    expect(isLocalStatePatchEmpty(buildStartupPrunePatch(restored, restored))).toBe(true);
  });

  it('prunes localStorage drafts for removed agents and confirmed-vanished sessions without touching offline hosts', () => {
    writeExistingSessionDraft('agent-alpha:live', 'keep live', 100);
    writeExistingSessionDraft('agent-alpha:gone', 'deleted elsewhere', 100);
    writeExistingSessionDraft('agent-alpha:open', 'currently open', 100);
    writeExistingSessionDraft('agent-offline:maybe', 'host silent', 100);
    writeExistingSessionDraft('agent-removed:old', 'agent deleted', 100);

    const pruned = pruneExistingSessionDrafts({
      agentIds: new Set(['agent-alpha', 'agent-offline']),
      completeAgentIds: new Set(['agent-alpha']),
      liveKeys: new Set(['agent-alpha:live']),
      excludeKeys: new Set(['agent-alpha:open']),
    });

    expect(pruned.sort()).toEqual(['agent-alpha:gone', 'agent-removed:old']);
    expect(
      Object.keys(loadExistingSessionDrafts(new Set(['agent-alpha', 'agent-offline']))).sort(),
    ).toEqual(['agent-alpha:live', 'agent-alpha:open', 'agent-offline:maybe']);
  });
});
