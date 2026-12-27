import type { PersistedMessage } from './types';

/**
 * Strict freshness stamp for a cached session transcript.
 *
 * Every field must match the current session summary and history revision before a cached
 * transcript can be reused. Missing or zero timestamps/counts are treated as uncacheable so
 * incomplete metadata never serves stale messages.
 */
export interface TranscriptFingerprint {
  hostId: string;
  agentId: string;
  sessionId: string;
  updatedAt: number;
  messageCount: number;
  preview: string;
  historyVersion: number;
}

export interface TranscriptCacheEntry {
  items: PersistedMessage[];
  nextCursor: string | null;
  hasMore: boolean;
  olderPagesLoaded: boolean;
  forkRevision: string | null;
  loadedAtMs: number;
}

export interface CachedTranscript extends TranscriptCacheEntry {
  fingerprint: TranscriptFingerprint;
  estimatedBytes: number;
}

export interface TranscriptCacheOptions {
  maxSessions?: number;
  maxBytes?: number;
}

export const DEFAULT_TRANSCRIPT_CACHE_SESSIONS = 10;
export const DEFAULT_TRANSCRIPT_CACHE_BYTES = 12 * 1024 * 1024;

const MESSAGE_OVERHEAD_BYTES = 128;

export function transcriptCacheKey(hostId: string, agentId: string, sessionId: string): string {
  return `${hostId}\0${agentId}\0${sessionId}`;
}

export function isCacheableFingerprint(fp: TranscriptFingerprint): boolean {
  return (
    fp.hostId.length > 0 &&
    fp.agentId.length > 0 &&
    fp.sessionId.length > 0 &&
    Number.isFinite(fp.updatedAt) &&
    fp.updatedAt > 0 &&
    Number.isFinite(fp.messageCount) &&
    fp.messageCount >= 0 &&
    typeof fp.preview === 'string' &&
    Number.isFinite(fp.historyVersion) &&
    fp.historyVersion >= 0
  );
}

function stringBytes(value: unknown): number {
  return typeof value === 'string' ? value.length * 2 : 0;
}

/** Cheap single-pass UTF-16 byte estimate so huge transcripts cannot crowd RAM. */
export function estimateMessagesBytes(items: readonly PersistedMessage[]): number {
  let total = 0;
  for (const m of items) {
    total +=
      MESSAGE_OVERHEAD_BYTES +
      stringBytes(m.content) +
      stringBytes(m.reasoning) +
      stringBytes(m.reasoning_content) +
      stringBytes(m.tool_name) +
      stringBytes(m.tool_call_id);
    if (Array.isArray(m.tool_calls)) {
      for (const call of m.tool_calls) {
        total += 64 + stringBytes(call.id) + stringBytes(call.function?.name) + stringBytes(call.function?.arguments);
      }
    }
  }
  return total;
}

function fingerprintsMatch(a: TranscriptFingerprint, b: TranscriptFingerprint): boolean {
  return (
    a.hostId === b.hostId &&
    a.agentId === b.agentId &&
    a.sessionId === b.sessionId &&
    a.updatedAt === b.updatedAt &&
    a.messageCount === b.messageCount &&
    a.preview === b.preview &&
    a.historyVersion === b.historyVersion
  );
}

/**
 * Bounded LRU cache for loaded session transcripts, guarded by both a session cap and a
 * byte cap. Any fingerprint mismatch evicts the stale entry immediately.
 */
export class TranscriptCache {
  readonly maxSessions: number;
  readonly maxBytes: number;
  private readonly entries = new Map<string, CachedTranscript>();
  private totalBytes = 0;
  private invalidationEpoch = 0;

  constructor(options: TranscriptCacheOptions = {}) {
    this.maxSessions = Math.max(1, options.maxSessions ?? DEFAULT_TRANSCRIPT_CACHE_SESSIONS);
    this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_TRANSCRIPT_CACHE_BYTES);
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  /** Monotonic counter bumped on every invalidation; pass to `set` to reject stale in-flight writes. */
  get epoch(): number {
    return this.invalidationEpoch;
  }

  private deleteKey(key: string): boolean {
    const existing = this.entries.get(key);
    if (!existing) return false;
    this.entries.delete(key);
    this.totalBytes -= existing.estimatedBytes;
    return true;
  }

  get(fp: TranscriptFingerprint): CachedTranscript | null {
    const key = transcriptCacheKey(fp.hostId, fp.agentId, fp.sessionId);
    if (!isCacheableFingerprint(fp)) {
      this.deleteKey(key);
      return null;
    }
    const existing = this.entries.get(key);
    if (!existing) return null;
    if (!fingerprintsMatch(existing.fingerprint, fp)) {
      this.deleteKey(key);
      return null;
    }
    // Refresh LRU recency.
    this.entries.delete(key);
    this.entries.set(key, existing);
    return existing;
  }

  set(fp: TranscriptFingerprint, entry: TranscriptCacheEntry, expectedEpoch?: number): boolean {
    if (expectedEpoch !== undefined && expectedEpoch !== this.invalidationEpoch) {
      return false;
    }
    const key = transcriptCacheKey(fp.hostId, fp.agentId, fp.sessionId);
    this.deleteKey(key);
    if (!isCacheableFingerprint(fp)) return false;
    const estimatedBytes = estimateMessagesBytes(entry.items);
    if (estimatedBytes > this.maxBytes) return false;
    const stored: CachedTranscript = {
      ...entry,
      fingerprint: { ...fp },
      estimatedBytes,
    };
    this.entries.set(key, stored);
    this.totalBytes += estimatedBytes;
    while (this.entries.size > this.maxSessions || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.deleteKey(oldest);
    }
    return true;
  }

  deleteSession(hostId: string, agentId: string, sessionId: string): boolean {
    this.invalidationEpoch += 1;
    return this.deleteKey(transcriptCacheKey(hostId, agentId, sessionId));
  }

  deleteBySessionId(hostId: string, sessionId: string): number {
    this.invalidationEpoch += 1;
    let removed = 0;
    for (const [key, entry] of [...this.entries]) {
      if (entry.fingerprint.hostId === hostId && entry.fingerprint.sessionId === sessionId) {
        if (this.deleteKey(key)) removed += 1;
      }
    }
    return removed;
  }

  deleteByHost(hostId: string): number {
    this.invalidationEpoch += 1;
    let removed = 0;
    for (const [key, entry] of [...this.entries]) {
      if (entry.fingerprint.hostId === hostId) {
        if (this.deleteKey(key)) removed += 1;
      }
    }
    return removed;
  }

  deleteByAgent(agentId: string): number {
    this.invalidationEpoch += 1;
    let removed = 0;
    for (const [key, entry] of [...this.entries]) {
      if (entry.fingerprint.agentId === agentId) {
        if (this.deleteKey(key)) removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.invalidationEpoch += 1;
    this.entries.clear();
    this.totalBytes = 0;
  }
}
