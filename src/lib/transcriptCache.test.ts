import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TRANSCRIPT_CACHE_SESSIONS,
  TranscriptCache,
  estimateMessagesBytes,
  isCacheableFingerprint,
  type TranscriptCacheEntry,
  type TranscriptFingerprint,
} from './transcriptCache';
import type { PersistedMessage } from './types';

function fp(over: Partial<TranscriptFingerprint> = {}): TranscriptFingerprint {
  return {
    hostId: 'host-local',
    agentId: 'agent-alpha',
    sessionId: 'sess-a',
    updatedAt: 1_700_000_000,
    messageCount: 12,
    preview: 'Latest preview',
    historyVersion: 0,
    ...over,
  };
}

function entry(content = 'Hello', over: Partial<TranscriptCacheEntry> = {}): TranscriptCacheEntry {
  const items: PersistedMessage[] = [
    { id: 1, role: 'user', content },
    { id: 2, role: 'assistant', content: `Reply to ${content}` },
  ];
  return {
    items,
    nextCursor: null,
    hasMore: false,
    olderPagesLoaded: false,
    forkRevision: 'r1',
    loadedAtMs: 1_700_000_100,
    ...over,
  };
}

describe('TranscriptCache', () => {
  it('returns cached transcript on exact fingerprint match and preserves pagination metadata', () => {
    const cache = new TranscriptCache();
    const key = fp();
    const stored = entry('First', {
      nextCursor: 'cursor-50',
      hasMore: true,
      olderPagesLoaded: true,
      forkRevision: 'rev-abc',
    });
    expect(cache.set(key, stored)).toBe(true);
    expect(cache.size).toBe(1);

    const hit = cache.get(fp());
    expect(hit).not.toBeNull();
    expect(hit!.items).toBe(stored.items);
    expect(hit!.nextCursor).toBe('cursor-50');
    expect(hit!.hasMore).toBe(true);
    expect(hit!.olderPagesLoaded).toBe(true);
    expect(hit!.forkRevision).toBe('rev-abc');
    expect(hit!.loadedAtMs).toBe(stored.loadedAtMs);
  });

  it.each([
    ['updatedAt', { updatedAt: 1_700_000_001 }],
    ['messageCount', { messageCount: 13 }],
    ['preview', { preview: 'Updated preview' }],
    ['historyVersion', { historyVersion: 1 }],
  ] as const)('misses and evicts stale entry when %s changes', (_field, diff) => {
    const cache = new TranscriptCache();
    cache.set(fp(), entry('Old'));
    expect(cache.size).toBe(1);

    expect(cache.get(fp(diff))).toBeNull();
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);
  });

  it('separates entries by hostId, agentId, and sessionId', () => {
    const cache = new TranscriptCache();
    cache.set(fp({ hostId: 'host-a', agentId: 'agent-1', sessionId: 's1' }), entry('Host A'));
    cache.set(fp({ hostId: 'host-b', agentId: 'agent-1', sessionId: 's1' }), entry('Host B'));
    cache.set(fp({ hostId: 'host-a', agentId: 'agent-2', sessionId: 's1' }), entry('Agent 2'));

    expect(cache.size).toBe(3);
    expect(cache.get(fp({ hostId: 'host-a', agentId: 'agent-1', sessionId: 's1' }))?.items[0].content).toBe('Host A');
    expect(cache.get(fp({ hostId: 'host-b', agentId: 'agent-1', sessionId: 's1' }))?.items[0].content).toBe('Host B');
    expect(cache.get(fp({ hostId: 'host-a', agentId: 'agent-2', sessionId: 's1' }))?.items[0].content).toBe('Agent 2');
  });

  it('rejects incomplete or invalid fingerprints and never serves stale entries for them', () => {
    const cache = new TranscriptCache();
    cache.set(fp(), entry('Valid'));
    expect(isCacheableFingerprint(fp({ updatedAt: 0 }))).toBe(false);
    expect(isCacheableFingerprint(fp({ updatedAt: Number.NaN }))).toBe(false);
    expect(isCacheableFingerprint(fp({ messageCount: -1 }))).toBe(false);
    expect(isCacheableFingerprint(fp({ hostId: '' }))).toBe(false);

    expect(cache.set(fp({ sessionId: 'bad', updatedAt: 0 }), entry('Bad'))).toBe(false);
    expect(cache.get(fp({ updatedAt: 0 }))).toBeNull();
    expect(cache.size).toBe(0);
  });

  it('enforces bounded LRU session eviction and promotes recently accessed sessions', () => {
    const cache = new TranscriptCache({ maxSessions: DEFAULT_TRANSCRIPT_CACHE_SESSIONS });
    for (let i = 0; i < 10; i += 1) {
      cache.set(fp({ sessionId: `sess-${i}` }), entry(`Msg ${i}`));
    }
    expect(cache.size).toBe(10);

    // Touch sess-0 so it becomes most recently used; sess-1 is now oldest.
    expect(cache.get(fp({ sessionId: 'sess-0' }))).not.toBeNull();

    // Insert 15 more sessions (total 25 unique chats).
    for (let i = 10; i < 25; i += 1) {
      cache.set(fp({ sessionId: `sess-${i}` }), entry(`Msg ${i}`));
    }
    expect(cache.size).toBe(10);
    expect(cache.get(fp({ sessionId: 'sess-0' }))).toBeNull();
    expect(cache.get(fp({ sessionId: 'sess-14' }))).toBeNull();
    expect(cache.get(fp({ sessionId: 'sess-15' }))).not.toBeNull();
    expect(cache.get(fp({ sessionId: 'sess-24' }))).not.toBeNull();
  });

  it('enforces byte cap and skips entries larger than maxBytes without keeping stale versions', () => {
    const largeText = 'x'.repeat(2000);
    const singleSize = estimateMessagesBytes([{ id: 1, role: 'assistant', content: largeText }]);
    const cache = new TranscriptCache({ maxSessions: 10, maxBytes: singleSize * 2 + 512 });

    expect(cache.set(fp({ sessionId: 's1' }), entry('', { items: [{ id: 1, role: 'assistant', content: largeText }] }))).toBe(true);
    expect(cache.set(fp({ sessionId: 's2' }), entry('', { items: [{ id: 1, role: 'assistant', content: largeText }] }))).toBe(true);
    expect(cache.size).toBe(2);

    // Third large entry triggers byte-cap eviction of s1.
    expect(cache.set(fp({ sessionId: 's3' }), entry('', { items: [{ id: 1, role: 'assistant', content: largeText }] }))).toBe(true);
    expect(cache.size).toBe(2);
    expect(cache.get(fp({ sessionId: 's1' }))).toBeNull();
    expect(cache.get(fp({ sessionId: 's2' }))).not.toBeNull();
    expect(cache.get(fp({ sessionId: 's3' }))).not.toBeNull();
    expect(cache.bytes).toBeLessThanOrEqual(cache.maxBytes);

    // An oversized update to s2 evicts the prior s2 and refuses to store the giant payload.
    const giant = 'y'.repeat(10_000);
    expect(cache.set(fp({ sessionId: 's2' }), entry('', { items: [{ id: 1, role: 'assistant', content: giant }] }))).toBe(false);
    expect(cache.get(fp({ sessionId: 's2' }))).toBeNull();
    expect(cache.size).toBe(1);
  });

  it('supports targeted invalidation by session, sessionId, host, agent, and clear', () => {
    const cache = new TranscriptCache();
    cache.set(fp({ hostId: 'h1', agentId: 'a1', sessionId: 's1' }), entry('1'));
    cache.set(fp({ hostId: 'h1', agentId: 'a2', sessionId: 's1' }), entry('2'));
    cache.set(fp({ hostId: 'h1', agentId: 'a1', sessionId: 's2' }), entry('3'));
    cache.set(fp({ hostId: 'h2', agentId: 'a3', sessionId: 's3' }), entry('4'));

    expect(cache.deleteBySessionId('h1', 's1')).toBe(2);
    expect(cache.size).toBe(2);
    expect(cache.deleteByAgent('a1')).toBe(1);
    expect(cache.size).toBe(1);
    expect(cache.deleteByHost('h2')).toBe(1);
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);

    cache.set(fp(), entry('Again'));
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);
  });

  it('rejects stale in-flight writes when invalidation epoch advanced mid-fetch', () => {
    const cache = new TranscriptCache();
    const fetchEpoch = cache.epoch;
    // Simulated reconnect/clear while a fetch was in flight.
    cache.clear();
    expect(cache.set(fp(), entry('Pre-reconnect response'), fetchEpoch)).toBe(false);
    expect(cache.size).toBe(0);

    // Fresh fetch started after invalidation succeeds.
    expect(cache.set(fp(), entry('Fresh response'), cache.epoch)).toBe(true);
    expect(cache.get(fp())?.items[0].content).toBe('Fresh response');
  });
});
