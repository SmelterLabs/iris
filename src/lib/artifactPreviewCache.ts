/**
 * Bounded, freshness-invalidated LRU cache for text previews and pre-rendered HTML of open
 * Artifacts tabs (`ArtifactViewerTab.svelte`).
 *
 * Plain TypeScript with no Svelte or DOM dependency. Only successful text previews (`status === 'ok'`
 * and `encoding === 'text'`) are stored; binary/base64 payloads, object URLs, errors, and single
 * entries larger than the byte cap are never cached.
 *
 * Freshness rules:
 * - Keys isolate `(hostId, agentId, relative base / projectRoot, normalized path, format kind, language)`
 *   so two hosts or projects with the same relative path never collide.
 * - Entries expire automatically after `ttlMs` (default 60 s) to bound external-edit staleness.
 * - Explicit Reload, re-opening a file from chat, closing a pill, detected file edits, and
 *   completed agent turns / file-mutating tools invalidate the affected entry or agent scope.
 */
import {
  artifactIdentityPath,
  isAbsoluteArtifactPath,
  type ArtifactItem,
  type FilePreview,
} from './artifacts';
import type { HighlightedSource } from './artifactRender';

/** Maximum number of open text artifact previews kept warm in memory. */
export const ARTIFACT_PREVIEW_CACHE_MAX_ENTRIES = 8;
/** Maximum combined UTF-16 byte weight of cached raw text + rendered HTML/source. */
export const ARTIFACT_PREVIEW_CACHE_MAX_BYTES = 4 * 1024 * 1024;
/** Maximum age of a cached preview before the next tab switch re-reads from disk/gateway. */
export const ARTIFACT_PREVIEW_CACHE_TTL_MS = 60_000;

export interface ArtifactPreviewScope {
  hostId?: string | null;
  projectRoot?: string | null;
}

export interface CachedArtifactPreview {
  /** Backend preview metadata with `content: null`. */
  preview: FilePreview;
  /** Raw UTF-16 text content of the file. */
  text: string;
  /** Cached sanitized Markdown HTML, populated lazily on first Markdown render. */
  documentHtml: string | null;
  /** Cached highlighted code + line gutter, populated lazily on first source render. */
  source: HighlightedSource | null;
  /** Timestamp (ms) when the preview was fetched. */
  storedAt: number;
  /** Conservative UTF-16 byte weight of this entry. */
  bytes: number;
}

export interface ArtifactPreviewCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
  ttlMs?: number;
  now?: () => number;
}

export interface ArtifactPreviewCache {
  readonly size: number;
  readonly totalBytes: number;
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly ttlMs: number;
  /** Monotonic counter incremented on scope invalidation or clear; guards in-flight loads. */
  readonly invalidationVersion: number;
  get(key: string): CachedArtifactPreview | null;
  set(key: string, preview: FilePreview, text: string): boolean;
  getOrRenderMarkdown(key: string | null, text: string, render: (source: string) => string): string;
  getOrHighlightSource(
    key: string | null,
    text: string,
    language: string,
    highlight: (source: string, language: string) => HighlightedSource,
  ): HighlightedSource;
  delete(key: string): boolean;
  invalidateScope(hostId: string | null | undefined, agentId: string): number;
  clear(): void;
}

function utf16Bytes(value: string | null | undefined): number {
  return value ? value.length * 2 : 0;
}

function entryBytes(
  text: string,
  documentHtml: string | null,
  source: HighlightedSource | null,
): number {
  return (
    utf16Bytes(text) +
    utf16Bytes(documentHtml) +
    (source ? utf16Bytes(source.html) + utf16Bytes(source.gutter) : 0)
  );
}

/** Scope prefix shared by every cached file on the same `(hostId, agentId)`. */
export function artifactPreviewScopePrefix(
  hostId: string | null | undefined,
  agentId: string,
): string {
  return `${hostId ?? ''}\0${agentId}\0`;
}

/**
 * Exact cache key for a file artifact, scoped by host, agent, relative base / project root,
 * normalized path, format kind, and highlight language.
 */
export function artifactPreviewCacheKey(
  item: Pick<ArtifactItem, 'agentId' | 'path' | 'base' | 'format'>,
  scope: ArtifactPreviewScope = {},
): string {
  const effectiveBase = item.base ?? scope.projectRoot ?? null;
  const resolved = artifactIdentityPath(item.path, effectiveBase);
  const relativeScope = isAbsoluteArtifactPath(item.path) ? '' : (effectiveBase ?? '');
  return (
    artifactPreviewScopePrefix(scope.hostId, item.agentId) +
    `${relativeScope}\0${resolved}\0${item.format.kind}\0${item.format.language}`
  );
}

export function createArtifactPreviewCache(
  options: ArtifactPreviewCacheOptions = {},
): ArtifactPreviewCache {
  const maxEntries = Math.max(0, options.maxEntries ?? ARTIFACT_PREVIEW_CACHE_MAX_ENTRIES);
  const maxBytes = Math.max(0, options.maxBytes ?? ARTIFACT_PREVIEW_CACHE_MAX_BYTES);
  const ttlMs = Math.max(0, options.ttlMs ?? ARTIFACT_PREVIEW_CACHE_TTL_MS);
  const now = options.now ?? Date.now;

  const entries = new Map<string, CachedArtifactPreview>();
  let totalBytes = 0;
  let invalidationVersion = 0;

  function removeKey(key: string): boolean {
    const existing = entries.get(key);
    if (!existing) return false;
    entries.delete(key);
    totalBytes -= existing.bytes;
    return true;
  }

  function touch(key: string, entry: CachedArtifactPreview): void {
    entries.delete(key);
    entries.set(key, entry);
  }

  function evictOverflow(keepKey?: string): void {
    for (const candidateKey of entries.keys()) {
      if (entries.size <= maxEntries && totalBytes <= maxBytes) break;
      if (candidateKey === keepKey) continue;
      removeKey(candidateKey);
    }
  }

  function isExpired(entry: CachedArtifactPreview): boolean {
    return ttlMs > 0 && now() - entry.storedAt > ttlMs;
  }

  function attachRendered(
    key: string,
    entry: CachedArtifactPreview,
    patch: { documentHtml?: string; source?: HighlightedSource },
  ): void {
    const nextHtml = patch.documentHtml !== undefined ? patch.documentHtml : entry.documentHtml;
    const nextSource = patch.source !== undefined ? patch.source : entry.source;
    const nextBytes = entryBytes(entry.text, nextHtml, nextSource);
    // Never exceed the byte budget or evict healthy entries for an oversized render.
    if (nextBytes > maxBytes) return;
    totalBytes += nextBytes - entry.bytes;
    entry.documentHtml = nextHtml;
    entry.source = nextSource;
    entry.bytes = nextBytes;
    touch(key, entry);
    evictOverflow(key);
  }

  return {
    get size() {
      return entries.size;
    },
    get totalBytes() {
      return totalBytes;
    },
    maxEntries,
    maxBytes,
    ttlMs,
    get invalidationVersion() {
      return invalidationVersion;
    },

    get(key: string): CachedArtifactPreview | null {
      const entry = entries.get(key);
      if (!entry) return null;
      if (isExpired(entry)) {
        removeKey(key);
        return null;
      }
      touch(key, entry);
      return entry;
    },

    set(key: string, preview: FilePreview, text: string): boolean {
      if (preview.status !== 'ok' || preview.encoding !== 'text') {
        removeKey(key);
        return false;
      }
      const bytes = entryBytes(text, null, null);
      if (maxEntries === 0 || bytes > maxBytes) {
        removeKey(key);
        return false;
      }
      removeKey(key);
      const entry: CachedArtifactPreview = {
        preview: preview.content === null ? preview : { ...preview, content: null },
        text,
        documentHtml: null,
        source: null,
        storedAt: now(),
        bytes,
      };
      entries.set(key, entry);
      totalBytes += bytes;
      evictOverflow(key);
      return true;
    },

    getOrRenderMarkdown(
      key: string | null,
      text: string,
      render: (source: string) => string,
    ): string {
      if (!key) return render(text);
      const entry = entries.get(key);
      if (entry && entry.text === text && entry.documentHtml !== null) {
        return entry.documentHtml;
      }
      const html = render(text);
      if (entry && entry.text === text) {
        attachRendered(key, entry, { documentHtml: html });
      }
      return html;
    },

    getOrHighlightSource(
      key: string | null,
      text: string,
      language: string,
      highlight: (source: string, language: string) => HighlightedSource,
    ): HighlightedSource {
      if (!key) return highlight(text, language);
      const entry = entries.get(key);
      if (entry && entry.text === text && entry.source !== null) {
        return entry.source;
      }
      const highlighted = highlight(text, language);
      if (entry && entry.text === text) {
        attachRendered(key, entry, { source: highlighted });
      }
      return highlighted;
    },

    delete(key: string): boolean {
      return removeKey(key);
    },

    invalidateScope(hostId: string | null | undefined, agentId: string): number {
      invalidationVersion += 1;
      const prefix = artifactPreviewScopePrefix(hostId, agentId);
      let removed = 0;
      for (const key of Array.from(entries.keys())) {
        if (key.startsWith(prefix) && removeKey(key)) removed += 1;
      }
      return removed;
    },

    clear(): void {
      invalidationVersion += 1;
      entries.clear();
      totalBytes = 0;
    },
  };
}
