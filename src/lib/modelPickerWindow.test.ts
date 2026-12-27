import { describe, expect, it, vi } from 'vitest';
import { labelModelIds } from './modelDisplay';
import {
  computeBrowseSectionLayout,
  computeVirtualWindow,
  createProviderCatalogCache,
  DEFAULT_ROW_HEIGHT,
  DEFAULT_VIEWPORT_HEIGHT,
  scrollOffsetForItem,
  VIRTUAL_OVERSCAN,
  VIRTUAL_ROW_THRESHOLD,
} from './modelPickerWindow';
import type { ProviderGroup } from './modelPicker';
import type { ModelProviderOption } from './types';

function makeProvider(overrides: Partial<ModelProviderOption> & { slug: string }): ModelProviderOption {
  return {
    name: overrides.slug,
    isCurrent: false,
    isUserDefined: false,
    authenticated: true,
    models: [],
    featuredModels: [],
    ...overrides,
  };
}

describe('computeVirtualWindow', () => {
  it('bypasses virtualization at or below the threshold', () => {
    for (const count of [0, 1, 50, VIRTUAL_ROW_THRESHOLD]) {
      expect(computeVirtualWindow(count, 120, 400, 30)).toEqual({
        virtualized: false,
        start: 0,
        end: count,
        topPad: 0,
        bottomPad: 0,
      });
    }
  });

  it('windows large lists with exact spacer height preservation', () => {
    const count = 1500;
    const rowHeight = 30;
    const viewportHeight = 450;
    const maxSlice = Math.ceil(viewportHeight / rowHeight) + VIRTUAL_OVERSCAN * 2 + 1;

    for (const scrollTop of [0, 300, 12_000, 44_550]) {
      const win = computeVirtualWindow(count, scrollTop, viewportHeight, rowHeight);
      expect(win.virtualized).toBe(true);
      expect(win.end - win.start).toBeLessThanOrEqual(maxSlice);
      expect(win.topPad + (win.end - win.start) * rowHeight + win.bottomPad).toBe(count * rowHeight);
    }
  });

  it('renders zero rows for completely off-screen sections while preserving total height', () => {
    const above = computeVirtualWindow(500, -2000, 400, 30);
    expect(above).toEqual({
      virtualized: true,
      start: 0,
      end: 0,
      topPad: 0,
      bottomPad: 15_000,
    });

    const below = computeVirtualWindow(500, 20_000, 400, 30);
    expect(below).toEqual({
      virtualized: true,
      start: 500,
      end: 500,
      topPad: 15_000,
      bottomPad: 0,
    });
  });

  it('re-anchors around pinnedIndex without expanding past the bounded window size', () => {
    const count = 1500;
    const rowHeight = 30;
    const viewportHeight = 450;
    const maxSlice = Math.ceil(viewportHeight / rowHeight) + VIRTUAL_OVERSCAN * 2;

    for (const pinnedIndex of [0, 750, 1499]) {
      const win = computeVirtualWindow(count, 0, viewportHeight, rowHeight, { pinnedIndex });
      expect(win.virtualized).toBe(true);
      expect(win.start).toBeLessThanOrEqual(pinnedIndex);
      expect(win.end).toBeGreaterThan(pinnedIndex);
      expect(win.end - win.start).toBeLessThanOrEqual(maxSlice);
      expect(win.topPad + (win.end - win.start) * rowHeight + win.bottomPad).toBe(count * rowHeight);
    }
  });

  it('falls back to default dimensions when DOM metrics are zero', () => {
    const win = computeVirtualWindow(200, 0, 0, 0);
    expect(win.virtualized).toBe(true);
    expect(win.start).toBe(0);
    expect(win.end).toBe(Math.ceil(DEFAULT_VIEWPORT_HEIGHT / DEFAULT_ROW_HEIGHT) + VIRTUAL_OVERSCAN);
    expect(win.topPad + (win.end - win.start) * DEFAULT_ROW_HEIGHT + win.bottomPad).toBe(
      200 * DEFAULT_ROW_HEIGHT,
    );
  });
});

describe('scrollOffsetForItem', () => {
  it('keeps scrollTop when the item is already visible and shifts minimally otherwise', () => {
    expect(scrollOffsetForItem(100, 300, 150, 30)).toBe(100);
    expect(scrollOffsetForItem(100, 300, 60, 30)).toBe(60);
    expect(scrollOffsetForItem(100, 300, 420, 30)).toBe(150);
    expect(scrollOffsetForItem(0, 300, 44_970, 30)).toBe(44_700);
  });
});

describe('computeBrowseSectionLayout', () => {
  it('tracks offsets across favorites, connected expanded groups, and unconnected groups', () => {
    const g1: ProviderGroup = {
      provider: makeProvider({ slug: 'p1', name: 'P1', models: ['a', 'b'] }),
      models: ['a', 'b'],
      totalCount: 2,
      connected: true,
      expanded: true,
      containsActive: false,
    };
    const g2: ProviderGroup = {
      provider: makeProvider({ slug: 'p2', name: 'P2', models: ['c'] }),
      models: ['c'],
      totalCount: 1,
      connected: true,
      expanded: false,
      containsActive: false,
    };
    const off: ProviderGroup = {
      provider: makeProvider({ slug: 'p3', name: 'P3', authenticated: false, models: ['d'] }),
      models: ['d'],
      totalCount: 1,
      connected: false,
      expanded: true,
      containsActive: false,
    };
    const layout = computeBrowseSectionLayout(true, 3, [g1, g2], true, [off], {
      rowHeight: 30,
      headerHeight: 30,
      headingHeight: 24,
      defaultHeight: 36,
    });
    // 4 (pad) + 36 (default) + 24 (Favorites heading) = 64
    expect(layout.favoritesTop).toBe(64);
    // 64 + 90 (3 favs) + 24 (All models heading) + 30 (p1 header) = 208
    expect(layout.groupTops.get('p1')).toBe(208);
    expect(layout.groupTops.has('p2')).toBe(false);
    // 208 + 65 (2 rows + 5 margin) + 30 (p2 header) + 30 (Not connected) + 1 + 30 (p3 header) = 364
    expect(layout.groupTops.get('p3')).toBe(364);
  });
});

describe('createProviderCatalogCache', () => {
  it('memoizes labelModelIds per provider across repeated lookups and searches', () => {
    const spy = vi.fn(labelModelIds);
    const cache = createProviderCatalogCache(spy);
    const alpha = makeProvider({
      slug: 'provider-alpha',
      name: 'Provider Alpha',
      models: ['claude-sonnet-4-20250514', 'claude-sonnet-4-20250929', 'gpt-5-mini'],
    });
    const beta = makeProvider({
      slug: 'provider-beta',
      name: 'Provider Beta',
      models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
    });

    const first = cache.getLabels(alpha);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(first.get('claude-sonnet-4-20250514')?.tag).toBe('2025-05-14');
    expect(first.get('claude-sonnet-4-20250929')?.tag).toBe('2025-09-29');

    // Repeated label reads and search queries do zero redundant labeling.
    expect(cache.getLabels(alpha)).toBe(first);
    expect(cache.filterModels(alpha, 'sonnet')).toEqual([
      'claude-sonnet-4-20250514',
      'claude-sonnet-4-20250929',
    ]);
    expect(cache.filterModels(alpha, 'anthropic mini')).toEqual([]);
    expect(cache.filterModels(alpha, 'openai mini')).toEqual(['gpt-5-mini']);
    expect(cache.filterModels(alpha, 'provider alpha')).toHaveLength(3);
    expect(cache.getLabels(alpha)).toBe(first);
    expect(spy).toHaveBeenCalledTimes(1);

    // Labeling beta calls labelModelIds once for beta only.
    cache.getLabels(beta);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('invalidates only the provider whose model list changes', () => {
    const spy = vi.fn(labelModelIds);
    const cache = createProviderCatalogCache(spy);
    const alphaModels = ['alpha-model-20250101'];
    const betaModels = ['beta-one', 'beta-two'];
    const alpha = makeProvider({ slug: 'alpha', models: alphaModels });
    const beta = makeProvider({ slug: 'beta', models: betaModels });

    const alphaLabels1 = cache.getLabels(alpha);
    const betaLabels1 = cache.getLabels(beta);
    expect(alphaLabels1.get('alpha-model-20250101')?.tag).toBeNull();
    expect(spy).toHaveBeenCalledTimes(2);

    // Replace alpha's model list with a new array; keep beta's array reference unchanged.
    const alphaUpdated = makeProvider({
      slug: 'alpha',
      models: ['alpha-model-20250101', 'alpha-model-20250601'],
    });
    const betaSame = makeProvider({ slug: 'beta', models: betaModels });

    const alphaLabels2 = cache.getLabels(alphaUpdated);
    const betaLabels2 = cache.getLabels(betaSame);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(betaLabels2).toBe(betaLabels1);
    expect(alphaLabels2).not.toBe(alphaLabels1);
    expect(alphaLabels2.get('alpha-model-20250101')?.tag).toBe('2025-01-01');
    expect(alphaLabels2.get('alpha-model-20250601')?.tag).toBe('2025-06-01');

    // Switching from featuredModels fallback to models invalidates as well.
    const fallback = makeProvider({ slug: 'local', models: [], featuredModels: ['local-one'] });
    expect(cache.getModels(fallback)).toEqual(['local-one']);
    const populated = makeProvider({ slug: 'local', models: ['local-one', 'local-two'], featuredModels: ['local-one'] });
    expect(cache.getModels(populated)).toEqual(['local-one', 'local-two']);
    expect(cache.filterModels(populated, 'two')).toEqual(['local-two']);

    // Fresh array with identical contents (e.g. gateway refresh or proxy re-wrap) reuses cache.
    const betaCloned = makeProvider({ slug: 'beta', models: [...betaModels] });
    expect(cache.getLabels(betaCloned)).toBe(betaLabels1);
    expect(spy).toHaveBeenCalledTimes(3);

    // Same length and endpoints with a changed middle element invalidates.
    const tri = makeProvider({ slug: 'tri', models: ['a', 'b', 'c'] });
    cache.getLabels(tri);
    expect(spy).toHaveBeenCalledTimes(4);
    const triEdited = makeProvider({ slug: 'tri', models: ['a', 'b-v2', 'c'] });
    cache.getLabels(triEdited);
    expect(spy).toHaveBeenCalledTimes(5);

    // Pruning drops removed slugs so re-adding recomputes.
    cache.prune([alphaUpdated]);
    cache.getLabels(betaSame);
    expect(spy).toHaveBeenCalledTimes(6);
  });
});
