/**
 * Virtual window math and bounded short-TTL session cache for `RemoteFolderBrowser.svelte`.
 * Pure TypeScript: no Svelte, DOM or IPC dependencies.
 */
import { cleanFolderPath, type FolderListing } from './projectFolder';

/** Lists at or below this size render directly with no virtual spacers. */
export const REMOTE_FOLDER_VIRTUAL_THRESHOLD = 80;
/** Default desktop row height (`min-h-[26px]`). Updated at runtime from measured rows. */
export const REMOTE_FOLDER_DEFAULT_ROW_HEIGHT = 26;
/** Default scroll container height (`max-h-56` = 14rem). Updated via `ResizeObserver`. */
export const REMOTE_FOLDER_DEFAULT_VIEWPORT_HEIGHT = 224;
/** Extra rows rendered above and below the viewport to keep fast scrolls smooth. */
export const REMOTE_FOLDER_OVERSCAN_ROWS = 8;

/** Maximum cached directory listings kept per open folder-browser session. */
export const REMOTE_FOLDER_CACHE_MAX_ENTRIES = 24;
/** How long a visited directory listing stays reusable before re-fetching from the host. */
export const REMOTE_FOLDER_CACHE_TTL_MS = 15_000;

export interface RemoteFolderWindow {
  windowed: boolean;
  start: number;
  end: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
}

/** Compute the visible slice and spacer heights for a remote folder listing. */
export function computeRemoteFolderWindow(
  totalCount: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight = REMOTE_FOLDER_DEFAULT_ROW_HEIGHT,
  overscan = REMOTE_FOLDER_OVERSCAN_ROWS,
): RemoteFolderWindow {
  const count = totalCount > 0 ? Math.floor(totalCount) : 0;
  if (count <= REMOTE_FOLDER_VIRTUAL_THRESHOLD) {
    return { windowed: false, start: 0, end: count, topSpacerPx: 0, bottomSpacerPx: 0 };
  }

  const safeRow = Number.isFinite(rowHeight) && rowHeight > 0 ? rowHeight : REMOTE_FOLDER_DEFAULT_ROW_HEIGHT;
  const safeViewport =
    Number.isFinite(viewportHeight) && viewportHeight > 0
      ? viewportHeight
      : REMOTE_FOLDER_DEFAULT_VIEWPORT_HEIGHT;
  const safeOverscan = Number.isFinite(overscan) && overscan > 0 ? Math.floor(overscan) : 0;
  const safeScrollTop = Number.isFinite(scrollTop) && scrollTop > 0 ? scrollTop : 0;

  const visibleCount = Math.max(1, Math.ceil(safeViewport / safeRow));
  const maxFirstVisible = Math.max(0, count - visibleCount);
  const firstVisible = Math.min(Math.floor(safeScrollTop / safeRow), maxFirstVisible);

  const start = Math.max(0, firstVisible - safeOverscan);
  const end = Math.min(count, firstVisible + visibleCount + safeOverscan);

  return {
    windowed: true,
    start,
    end,
    topSpacerPx: Math.round(start * safeRow),
    bottomSpacerPx: Math.round((count - end) * safeRow),
  };
}

interface CacheEntry {
  hostId: string;
  listing: FolderListing;
  storedAt: number;
}

export interface RemoteFolderCache {
  get(hostId: string, path: string, showHidden: boolean, nowMs?: number): FolderListing | null;
  set(hostId: string, path: string, showHidden: boolean, listing: FolderListing, nowMs?: number): void;
  invalidate(hostId: string, path: string, showHidden?: boolean): void;
  clear(hostId?: string): void;
  readonly size: number;
}

function cacheKey(hostId: string, normPath: string, showHidden: boolean): string {
  return `${hostId}\0${showHidden ? '1' : '0'}\0${normPath}`;
}

/**
 * Bounded LRU + TTL cache for visited folder listings inside one open browser session.
 * Keys preserve path case because remote hosts may be case-sensitive; empty paths are never cached.
 */
export function createRemoteFolderCache(
  maxEntries = REMOTE_FOLDER_CACHE_MAX_ENTRIES,
  ttlMs = REMOTE_FOLDER_CACHE_TTL_MS,
): RemoteFolderCache {
  const cap = Math.max(0, Math.floor(maxEntries));
  const entries = new Map<string, CacheEntry>();

  return {
    get(hostId, path, showHidden, nowMs = Date.now()) {
      if (cap === 0 || ttlMs <= 0) return null;
      const normPath = cleanFolderPath(path);
      if (!normPath) return null;
      const key = cacheKey(hostId, normPath, showHidden);
      const hit = entries.get(key);
      if (!hit) return null;
      if (nowMs - hit.storedAt >= ttlMs) {
        entries.delete(key);
        return null;
      }
      // Refresh LRU recency.
      entries.delete(key);
      entries.set(key, hit);
      return hit.listing;
    },

    set(hostId, path, showHidden, listing, nowMs = Date.now()) {
      if (cap === 0 || ttlMs <= 0) return;
      const normPath = cleanFolderPath(path);
      if (!normPath) return;
      const key = cacheKey(hostId, normPath, showHidden);
      entries.delete(key);
      entries.set(key, { hostId, listing, storedAt: nowMs });
      while (entries.size > cap) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },

    invalidate(hostId, path, showHidden) {
      const normPath = cleanFolderPath(path);
      if (!normPath) return;
      if (showHidden === undefined) {
        entries.delete(cacheKey(hostId, normPath, false));
        entries.delete(cacheKey(hostId, normPath, true));
      } else {
        entries.delete(cacheKey(hostId, normPath, showHidden));
      }
    },

    clear(hostId) {
      if (hostId === undefined) {
        entries.clear();
        return;
      }
      for (const [key, value] of entries) {
        if (value.hostId === hostId) entries.delete(key);
      }
    },

    get size() {
      return entries.size;
    },
  };
}
