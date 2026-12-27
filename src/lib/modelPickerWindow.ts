import { labelModelIds, modelSearchText, type ModelLabelText } from './modelDisplay';
import { providerModels, type ProviderGroup } from './modelPicker';
import type { ModelProviderOption } from './types';

/** Lists at or below this size render all rows directly without virtualization. */
export const VIRTUAL_ROW_THRESHOLD = 80;
/** Fallback model row height (px) before DOM measurement (or in jsdom). */
export const DEFAULT_ROW_HEIGHT = 30;
/** Fallback scroll viewport height (px) before DOM measurement (or in jsdom). */
export const DEFAULT_VIEWPORT_HEIGHT = 480;
/** Extra rows kept mounted above and below the viewport to prevent blank flashes while scrolling. */
export const VIRTUAL_OVERSCAN = 8;

export interface VirtualWindow {
  virtualized: boolean;
  start: number;
  end: number;
  topPad: number;
  bottomPad: number;
}

export interface VirtualWindowOptions {
  threshold?: number;
  overscan?: number;
  pinnedIndex?: number | null;
}

/**
 * Compute the contiguous slice `[start, end)` and top/bottom spacer heights for a uniform-height
 * row list. Lists at or below `threshold` bypass virtualization completely. When `pinnedIndex`
 * falls outside the scroll slice (e.g. keyboard Home/End or ArrowUp from the effort bar), the
 * window re-anchors around it without expanding past the bounded window size.
 */
export function computeVirtualWindow(
  count: number,
  localScrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  options: VirtualWindowOptions = {},
): VirtualWindow {
  const threshold = options.threshold ?? VIRTUAL_ROW_THRESHOLD;
  if (count <= threshold) {
    return { virtualized: false, start: 0, end: count, topPad: 0, bottomPad: 0 };
  }
  const overscan = options.overscan ?? VIRTUAL_OVERSCAN;
  const safeRow = rowHeight > 0 ? rowHeight : DEFAULT_ROW_HEIGHT;
  const safeView = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT;
  const visibleCount = Math.max(1, Math.ceil(safeView / safeRow));
  const rawStart = Math.floor(localScrollTop / safeRow) - overscan;
  const rawEnd = Math.ceil((localScrollTop + safeView) / safeRow) + overscan;

  let start: number;
  let end: number;
  if (rawEnd <= 0) {
    start = 0;
    end = 0;
  } else if (rawStart >= count) {
    start = count;
    end = count;
  } else {
    start = Math.max(0, Math.min(count, rawStart));
    end = Math.max(start, Math.min(count, rawEnd));
  }

  const pinned = options.pinnedIndex;
  if (pinned != null && pinned >= 0 && pinned < count && (pinned < start || pinned >= end)) {
    const span = Math.min(count, visibleCount + overscan * 2);
    start = Math.max(0, pinned - overscan);
    end = Math.min(count, start + span);
    if (end - start < span) {
      start = Math.max(0, end - span);
    }
  }

  return {
    virtualized: true,
    start,
    end,
    topPad: start * safeRow,
    bottomPad: (count - end) * safeRow,
  };
}

/** Minimal scrollTop change that brings `[itemTop, itemTop + itemHeight]` inside the viewport. */
export function scrollOffsetForItem(
  scrollTop: number,
  viewportHeight: number,
  itemTop: number,
  itemHeight: number,
): number {
  const safeView = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT;
  if (itemTop < scrollTop) return Math.max(0, itemTop);
  if (itemTop + itemHeight > scrollTop + safeView) {
    return Math.max(0, itemTop + itemHeight - safeView);
  }
  return scrollTop;
}

export interface BrowseSectionLayout {
  favoritesTop: number;
  groupTops: Map<string, number>;
}

export interface BrowseLayoutMetrics {
  rowHeight: number;
  headerHeight: number;
  headingHeight: number;
  defaultHeight: number;
  listTopPadding?: number;
}

/**
 * Estimate the vertical offset (px from top of `.iris-picker-list`) of the Favorites list and
 * each expanded provider's model container so multiple expanded providers virtualize without
 * forcing layout reflows.
 */
export function computeBrowseSectionLayout(
  hasDefault: boolean,
  favoriteCount: number,
  connectedGroups: readonly ProviderGroup[],
  showUnconnected: boolean,
  otherGroups: readonly ProviderGroup[],
  metrics: BrowseLayoutMetrics,
): BrowseSectionLayout {
  const groupTops = new Map<string, number>();
  let y = metrics.listTopPadding ?? 4;
  if (hasDefault) y += metrics.defaultHeight;
  let favoritesTop = y;
  if (favoriteCount > 0) {
    y += metrics.headingHeight;
    favoritesTop = y;
    y += favoriteCount * metrics.rowHeight;
  }
  y += metrics.headingHeight;
  const walkGroups = (list: readonly ProviderGroup[]) => {
    for (const group of list) {
      y += metrics.headerHeight;
      if (group.expanded) {
        groupTops.set(group.provider.slug, y);
        y += (group.models.length > 0 ? group.models.length : 1) * metrics.rowHeight + 5;
      }
    }
  };
  walkGroups(connectedGroups);
  if (otherGroups.length > 0) {
    y += metrics.headerHeight;
    if (showUnconnected) {
      y += 1;
      walkGroups(otherGroups);
    }
  }
  return { favoritesTop, groupTops };
}

interface CachedProviderEntry {
  source: readonly string[];
  sourceLength: number;
  first: string | undefined;
  last: string | undefined;
  models: string[];
  labels: Map<string, ModelLabelText> | null;
  searchTexts: string[] | null;
}

export type LabelModelIdsFn = (
  ids: string[],
  provider?: string | null,
) => Map<string, ModelLabelText>;

export interface ProviderCatalogCache {
  getModels(provider: ModelProviderOption): string[];
  getLabels(provider: ModelProviderOption): Map<string, ModelLabelText>;
  filterModels(provider: ModelProviderOption, query: string): string[];
  prune(providers: readonly ModelProviderOption[]): void;
}

/**
 * Per-popover memoized cache for deduplicated provider model lists, disambiguated model labels
 * (`labelModelIds`), and lowercased search haystacks. Entries are keyed by provider slug and
 * invalidated automatically whenever the provider's backing model array reference or boundary
 * shape changes, so typing search queries or toggling groups does zero redundant labeling.
 */
export function createProviderCatalogCache(
  labelFn: LabelModelIdsFn = labelModelIds,
): ProviderCatalogCache {
  const entries = new Map<string, CachedProviderEntry>();

  function sameStringList(a: readonly string[], b: readonly string[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function entryFor(provider: ModelProviderOption): CachedProviderEntry {
    const source = provider.models.length > 0 ? provider.models : provider.featuredModels;
    const hit = entries.get(provider.slug);
    if (hit && hit.sourceLength === source.length && hit.first === source[0] && hit.last === source[source.length - 1]) {
      if (hit.source === source) return hit;
      if (sameStringList(hit.source, source)) {
        hit.source = source;
        return hit;
      }
    }
    const next: CachedProviderEntry = {
      source,
      sourceLength: source.length,
      first: source[0],
      last: source[source.length - 1],
      models: providerModels(provider),
      labels: null,
      searchTexts: null,
    };
    entries.set(provider.slug, next);
    return next;
  }

  return {
    getModels(provider) {
      return entryFor(provider).models;
    },
    getLabels(provider) {
      const entry = entryFor(provider);
      if (!entry.labels) {
        entry.labels = labelFn(entry.models, provider.slug);
      }
      return entry.labels;
    },
    filterModels(provider, query) {
      const entry = entryFor(provider);
      const q = query.trim().toLowerCase();
      if (!q) return entry.models;
      if (provider.name.toLowerCase().includes(q) || provider.slug.toLowerCase().includes(q)) {
        return entry.models;
      }
      if (!entry.searchTexts) {
        entry.searchTexts = entry.models.map((id) =>
          modelSearchText(id, { provider: provider.slug }),
        );
      }
      const terms = q.split(/\s+/).filter(Boolean);
      const texts = entry.searchTexts;
      const matches: string[] = [];
      for (let i = 0; i < entry.models.length; i += 1) {
        const text = texts[i];
        let ok = true;
        for (let t = 0; t < terms.length; t += 1) {
          if (!text.includes(terms[t])) {
            ok = false;
            break;
          }
        }
        if (ok) matches.push(entry.models[i]);
      }
      return matches;
    },
    prune(providers) {
      if (entries.size === 0) return;
      const active = new Set(providers.map((p) => p.slug));
      for (const slug of entries.keys()) {
        if (!active.has(slug)) entries.delete(slug);
      }
    },
  };
}
