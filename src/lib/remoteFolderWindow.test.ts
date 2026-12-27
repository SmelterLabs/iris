import { describe, expect, it } from 'vitest';
import type { FolderListing } from './projectFolder';
import {
  REMOTE_FOLDER_CACHE_MAX_ENTRIES,
  REMOTE_FOLDER_CACHE_TTL_MS,
  REMOTE_FOLDER_DEFAULT_ROW_HEIGHT,
  REMOTE_FOLDER_DEFAULT_VIEWPORT_HEIGHT,
  REMOTE_FOLDER_OVERSCAN_ROWS,
  REMOTE_FOLDER_VIRTUAL_THRESHOLD,
  computeRemoteFolderWindow,
  createRemoteFolderCache,
} from './remoteFolderWindow';

function makeListing(path: string, names: string[] = ['app']): FolderListing {
  return {
    path,
    name: path.split('/').pop() || '/',
    parent: path === '/' ? null : path.slice(0, path.lastIndexOf('/')) || '/',
    separator: '/',
    home: '/home/demo',
    roots: ['/'],
    entries: names.map((name) => ({ name, path: `${path === '/' ? '' : path}/${name}` })),
    truncated: false,
    git: { isRepo: false, isRoot: false, branch: null },
  };
}

describe('computeRemoteFolderWindow', () => {
  it('bypasses virtualization at and below the small-list threshold', () => {
    for (const count of [0, 1, 25, REMOTE_FOLDER_VIRTUAL_THRESHOLD]) {
      expect(computeRemoteFolderWindow(count, 100, 224, 26)).toEqual({
        windowed: false,
        start: 0,
        end: count,
        topSpacerPx: 0,
        bottomSpacerPx: 0,
      });
    }
  });

  it('windows large lists with generous overscan and accurate spacer totals', () => {
    const top = computeRemoteFolderWindow(2000, 0, 224, 26);
    expect(top.windowed).toBe(true);
    expect(top.start).toBe(0);
    expect(top.end).toBe(Math.ceil(224 / 26) + REMOTE_FOLDER_OVERSCAN_ROWS);
    expect(top.topSpacerPx).toBe(0);
    expect(top.bottomSpacerPx).toBe((2000 - top.end) * 26);

    const mid = computeRemoteFolderWindow(2000, 1000 * 26, 224, 26);
    expect(mid.windowed).toBe(true);
    expect(mid.start).toBe(1000 - REMOTE_FOLDER_OVERSCAN_ROWS);
    expect(mid.end).toBe(1000 + Math.ceil(224 / 26) + REMOTE_FOLDER_OVERSCAN_ROWS);
    expect(mid.topSpacerPx + (mid.end - mid.start) * 26 + mid.bottomSpacerPx).toBe(2000 * 26);
  });

  it('clamps overscrolled offsets so the bottom rows remain mounted', () => {
    const bottom = computeRemoteFolderWindow(2000, 999_999, 224, 26);
    expect(bottom.windowed).toBe(true);
    expect(bottom.end).toBe(2000);
    expect(bottom.bottomSpacerPx).toBe(0);
    expect(bottom.end - bottom.start).toBeGreaterThanOrEqual(Math.ceil(224 / 26));
  });

  it('adapts cleanly to 44px phone touch rows and fractional zoomed rows', () => {
    const phone = computeRemoteFolderWindow(2000, 1950 * 44, 224, 44);
    expect(phone.windowed).toBe(true);
    expect(phone.start).toBeLessThanOrEqual(1950);
    expect(phone.end).toBeGreaterThan(1950);
    expect(phone.topSpacerPx).toBe(phone.start * 44);
    expect(phone.bottomSpacerPx).toBe((2000 - phone.end) * 44);

    const zoomed = computeRemoteFolderWindow(500, 250 * 32.5, 224, 32.5);
    expect(zoomed.start).toBeLessThanOrEqual(250);
    expect(zoomed.end).toBeGreaterThan(250);
  });

  it('falls back safely on non-positive or non-finite inputs', () => {
    expect(computeRemoteFolderWindow(-5, -10, 0, 0)).toEqual({
      windowed: false,
      start: 0,
      end: 0,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
    });
    const safe = computeRemoteFolderWindow(500, Number.NaN, 0, -4, Number.NaN);
    expect(safe.windowed).toBe(true);
    expect(safe.start).toBe(0);
    expect(safe.end).toBe(Math.ceil(REMOTE_FOLDER_DEFAULT_VIEWPORT_HEIGHT / REMOTE_FOLDER_DEFAULT_ROW_HEIGHT));
  });
});

describe('createRemoteFolderCache', () => {
  it('keys entries by host, normalized path (case-sensitive), and showHidden', () => {
    const cache = createRemoteFolderCache();
    const listingA = makeListing('/workspace/App', ['one']);
    const listingLower = makeListing('/workspace/app', ['two']);
    const listingHidden = makeListing('/workspace/App', ['.git', 'one']);
    const listingHostB = makeListing('/workspace/App', ['other-host']);

    cache.set('host-a', '/workspace/App/', false, listingA, 1000);
    cache.set('host-a', '/workspace/app', false, listingLower, 1000);
    cache.set('host-a', '/workspace/App', true, listingHidden, 1000);
    cache.set('host-b', '/workspace/App', false, listingHostB, 1000);

    expect(cache.get('host-a', '/workspace/App', false, 2000)).toBe(listingA);
    expect(cache.get('host-a', '/workspace/App///', false, 2000)).toBe(listingA);
    expect(cache.get('host-a', '/workspace/app', false, 2000)).toBe(listingLower);
    expect(cache.get('host-a', '/workspace/App', true, 2000)).toBe(listingHidden);
    expect(cache.get('host-b', '/workspace/App', false, 2000)).toBe(listingHostB);
  });

  it('never caches empty or whitespace-only paths', () => {
    const cache = createRemoteFolderCache();
    cache.set('host-a', '', false, makeListing('/home/demo'), 1000);
    cache.set('host-a', '   ', false, makeListing('/home/demo'), 1000);
    expect(cache.size).toBe(0);
    expect(cache.get('host-a', '', false, 1000)).toBeNull();
  });

  it('expires entries after TTL and drops them', () => {
    const cache = createRemoteFolderCache(REMOTE_FOLDER_CACHE_MAX_ENTRIES, REMOTE_FOLDER_CACHE_TTL_MS);
    const item = makeListing('/workspace/big');
    cache.set('host-a', '/workspace/big', false, item, 10_000);

    expect(cache.get('host-a', '/workspace/big', false, 10_000 + REMOTE_FOLDER_CACHE_TTL_MS - 1)).toBe(item);
    expect(cache.get('host-a', '/workspace/big', false, 10_000 + REMOTE_FOLDER_CACHE_TTL_MS)).toBeNull();
    expect(cache.size).toBe(0);
  });

  it('enforces bounded LRU capacity', () => {
    const cache = createRemoteFolderCache(3, 15_000);
    cache.set('host-a', '/a', false, makeListing('/a'), 1000);
    cache.set('host-a', '/b', false, makeListing('/b'), 1001);
    cache.set('host-a', '/c', false, makeListing('/c'), 1002);
    // Touch /a so /b becomes least-recently used.
    expect(cache.get('host-a', '/a', false, 1003)?.path).toBe('/a');
    cache.set('host-a', '/d', false, makeListing('/d'), 1004);

    expect(cache.size).toBe(3);
    expect(cache.get('host-a', '/b', false, 1005)).toBeNull();
    expect(cache.get('host-a', '/a', false, 1005)?.path).toBe('/a');
    expect(cache.get('host-a', '/c', false, 1005)?.path).toBe('/c');
    expect(cache.get('host-a', '/d', false, 1005)?.path).toBe('/d');
  });

  it('invalidates single entries and clears per-host or globally', () => {
    const cache = createRemoteFolderCache();
    cache.set('host-a', '/work', false, makeListing('/work'), 1000);
    cache.set('host-a', '/work', true, makeListing('/work'), 1000);
    cache.set('host-a', '/other', false, makeListing('/other'), 1000);
    cache.set('host-b', '/work', false, makeListing('/work'), 1000);

    cache.invalidate('host-a', '/work', true);
    expect(cache.get('host-a', '/work', true, 1001)).toBeNull();
    expect(cache.get('host-a', '/work', false, 1001)).not.toBeNull();

    cache.set('host-a', '/work', true, makeListing('/work'), 1002);
    cache.invalidate('host-a', '/work');
    expect(cache.get('host-a', '/work', false, 1003)).toBeNull();
    expect(cache.get('host-a', '/work', true, 1003)).toBeNull();

    cache.clear('host-a');
    expect(cache.get('host-a', '/other', false, 1004)).toBeNull();
    expect(cache.get('host-b', '/work', false, 1004)).not.toBeNull();

    cache.clear();
    expect(cache.size).toBe(0);
  });
});
