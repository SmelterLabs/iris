/**
 * Virtual windowing geometry for long sidebar session lists.
 *
 * Plain TypeScript with no Svelte or DOM dependency. Flattens non-nested session
 * groups (Updated, Status, None) into a single renderable sequence of captions
 * and session rows, and computes the mounted slice and top/bottom spacer heights
 * for both uniform lists (search results, pinned, expanded project/agent groups,
 * Smart Folders) and mixed caption+row lists.
 */
import { clampTextZoom } from './textZoom';
import type { SessionDensity, SessionGroup, SessionSummary } from './types';

/** Lists at or below this item count render directly with no spacer overhead. */
export const VIRTUAL_THRESHOLD = 60;
/** Fallback viewport height when the scroller has not been laid out (hidden drawer, jsdom). */
export const DEFAULT_VIEWPORT_HEIGHT = 720;
/** Extra rows mounted above and below the viewport so fast scrolling and Tab focus stay smooth. */
export const OVERSCAN_ROWS = 6;
/** Vertical gap between adjacent rows in the sidebar grid (`gap-px`). */
export const ROW_GAP_PX = 1;

export interface SidebarItemHeights {
  /** Session row height in px, excluding the grid gap. */
  row: number;
  /** Date/status group caption height in px, excluding the grid gap. */
  caption: number;
  /** Vertical gap between adjacent items in px. */
  gap: number;
}

export interface VirtualViewport {
  scrollTop: number;
  viewportHeight: number;
  /** Y offset of the list container relative to the top of the scroll container's content. */
  listOffsetTop: number;
  overscanRows?: number;
  virtualThreshold?: number;
}

export interface VirtualWindow {
  start: number;
  end: number;
  topPad: number;
  bottomPad: number;
  totalHeight: number;
  virtualized: boolean;
}

export type FlatSidebarItem =
  | { kind: 'caption'; key: string; group: SessionGroup }
  | { kind: 'session'; key: string; session: SessionSummary; groupKey: string };

export interface FlatVirtualLayout {
  count: number;
  /** Prefix sums of item heights + gaps: item `i` spans `[offsets[i], offsets[i + 1] - gap]`. */
  offsets: Float64Array;
  totalHeight: number;
  rowHeight: number;
  gap: number;
}

/**
 * Estimate row and caption heights from density, sidebar text zoom, and pointer coarseness.
 * Used before DOM measurement settles (and in non-layout environments such as jsdom).
 */
export function estimateSidebarHeights(opts: {
  density: SessionDensity;
  textSize: number;
  touch: boolean;
  inFolder?: boolean;
}): SidebarItemHeights {
  const scale = clampTextZoom(Number.isFinite(opts.textSize) ? opts.textSize : 100) / 100;
  const baseRow = opts.density === 'comfortable' || opts.inFolder ? 44 : 26;
  const scaledRow = Math.max(16, Math.round(baseRow * scale));
  const row = opts.touch ? Math.max(44, scaledRow) : scaledRow;
  const scaledCaption = Math.max(18, Math.round(30 * scale));
  const caption = opts.touch ? Math.max(44, scaledCaption) : scaledCaption;
  return { row, caption, gap: ROW_GAP_PX };
}

const flatSessionItemCache = new WeakMap<
  SessionSummary,
  { key: string; groupKey: string; item: Extract<FlatSidebarItem, { kind: 'session' }> }
>();

/**
 * Flatten non-nested session groups (Updated, Status, None) into a single ordered list of
 * group captions and visible session rows.
 */
export function flattenSessionGroups(
  groups: readonly SessionGroup[],
  isCollapsed: (groupKey: string) => boolean,
  sessionKeyOf: (session: SessionSummary) => string,
): FlatSidebarItem[] {
  const out: FlatSidebarItem[] = [];
  for (const group of groups) {
    if (!group.headless) {
      out.push({ kind: 'caption', key: `caption:${group.key}`, group });
    }
    const collapsed = !group.headless && isCollapsed(group.key);
    if (!collapsed) {
      for (const session of group.sessions) {
        const key = `session:${sessionKeyOf(session)}`;
        const cached = flatSessionItemCache.get(session);
        if (cached && cached.key === key && cached.groupKey === group.key) {
          out.push(cached.item);
        } else {
          const item: Extract<FlatSidebarItem, { kind: 'session' }> = {
            kind: 'session',
            key,
            session,
            groupKey: group.key,
          };
          flatSessionItemCache.set(session, { key, groupKey: group.key, item });
          out.push(item);
        }
      }
    }
  }
  return out;
}

/** Build prefix-sum layout offsets for a flattened caption+session list. */
export function buildFlatLayout(
  items: readonly FlatSidebarItem[],
  heights: SidebarItemHeights,
): FlatVirtualLayout {
  const count = items.length;
  const offsets = new Float64Array(count + 1);
  const gap = Math.max(0, heights.gap);
  const rowHeight = Math.max(1, heights.row);
  const captionHeight = Math.max(1, heights.caption);
  let y = 0;
  for (let i = 0; i < count; i++) {
    offsets[i] = y;
    y += (items[i].kind === 'caption' ? captionHeight : rowHeight) + gap;
  }
  offsets[count] = y;
  const totalHeight = count > 0 ? Math.max(0, y - gap) : 0;
  return { count, offsets, totalHeight, rowHeight, gap };
}

/** Largest index `i` in `[0, count - 1]` with `offsets[i] <= y`. */
function indexAtOffset(offsets: Float64Array, count: number, y: number): number {
  if (y <= 0 || count <= 1) return 0;
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (offsets[mid] <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Compute the visible slice and spacer heights for a flattened caption+session list. */
export function computeFlatWindow(
  layout: FlatVirtualLayout,
  viewport: VirtualViewport,
): VirtualWindow {
  const { count, offsets, totalHeight, rowHeight, gap } = layout;
  if (count === 0) {
    return { start: 0, end: 0, topPad: 0, bottomPad: 0, totalHeight: 0, virtualized: false };
  }
  const threshold = viewport.virtualThreshold ?? VIRTUAL_THRESHOLD;
  if (count <= threshold) {
    return { start: 0, end: count, topPad: 0, bottomPad: 0, totalHeight, virtualized: false };
  }
  const vh = viewport.viewportHeight > 0 ? viewport.viewportHeight : DEFAULT_VIEWPORT_HEIGHT;
  const overscan = (viewport.overscanRows ?? OVERSCAN_ROWS) * (rowHeight + gap);
  const localTop = viewport.scrollTop - viewport.listOffsetTop;
  const localBottom = localTop + vh;
  if (localBottom + overscan <= 0 || localTop - overscan >= totalHeight) {
    return { start: 0, end: 0, topPad: totalHeight, bottomPad: 0, totalHeight, virtualized: true };
  }
  const start = indexAtOffset(offsets, count, Math.max(0, localTop - overscan));
  const last = indexAtOffset(offsets, count, Math.min(totalHeight, localBottom + overscan));
  const end = Math.min(count, Math.max(start + 1, last + 1));
  const topPad = start > 0 ? Math.max(0, offsets[start] - gap) : 0;
  const bottomPad = end < count ? Math.max(0, totalHeight - offsets[end]) : 0;
  return { start, end, topPad, bottomPad, totalHeight, virtualized: true };
}

/** Compute the visible slice and spacer heights for a uniform-height list in O(1) time. */
export function computeUniformWindow(
  count: number,
  rowHeight: number,
  gap: number,
  viewport: VirtualViewport,
): VirtualWindow {
  if (count <= 0) {
    return { start: 0, end: 0, topPad: 0, bottomPad: 0, totalHeight: 0, virtualized: false };
  }
  const h = Math.max(1, rowHeight);
  const g = Math.max(0, gap);
  const stride = h + g;
  const totalHeight = count * stride - g;
  const threshold = viewport.virtualThreshold ?? VIRTUAL_THRESHOLD;
  if (count <= threshold) {
    return { start: 0, end: count, topPad: 0, bottomPad: 0, totalHeight, virtualized: false };
  }
  const vh = viewport.viewportHeight > 0 ? viewport.viewportHeight : DEFAULT_VIEWPORT_HEIGHT;
  const overscan = (viewport.overscanRows ?? OVERSCAN_ROWS) * stride;
  const localTop = viewport.scrollTop - viewport.listOffsetTop;
  const localBottom = localTop + vh;
  if (localBottom + overscan <= 0 || localTop - overscan >= totalHeight) {
    return { start: 0, end: 0, topPad: totalHeight, bottomPad: 0, totalHeight, virtualized: true };
  }
  const start = Math.max(0, Math.min(count - 1, Math.floor(Math.max(0, localTop - overscan) / stride)));
  const last = Math.max(start, Math.min(count - 1, Math.floor(Math.min(totalHeight, localBottom + overscan) / stride)));
  const end = Math.min(count, last + 1);
  const topPad = start > 0 ? Math.max(0, start * stride - g) : 0;
  const bottomPad = end < count ? Math.max(0, totalHeight - end * stride) : 0;
  return { start, end, topPad, bottomPad, totalHeight, virtualized: true };
}

function scrollTargetForSpan(
  itemTop: number,
  itemBottom: number,
  opts: { scrollTop: number; viewportHeight: number; align?: 'nearest' | 'center' },
): number | null {
  const vh = opts.viewportHeight > 0 ? opts.viewportHeight : DEFAULT_VIEWPORT_HEIGHT;
  if (itemTop >= opts.scrollTop && itemBottom <= opts.scrollTop + vh) {
    return null;
  }
  if (opts.align === 'nearest') {
    if (itemTop < opts.scrollTop) return Math.max(0, Math.round(itemTop));
    return Math.max(0, Math.round(itemBottom - vh));
  }
  const itemHeight = itemBottom - itemTop;
  return Math.max(0, Math.round(itemTop - Math.max(0, vh - itemHeight) / 2));
}

/**
 * Scroll position that brings `index` in a flattened layout into view, or `null` when
 * it is already fully inside the visible viewport.
 */
export function scrollTopForFlatIndex(
  layout: FlatVirtualLayout,
  index: number,
  opts: { listOffsetTop: number; scrollTop: number; viewportHeight: number; align?: 'nearest' | 'center' },
): number | null {
  if (index < 0 || index >= layout.count) return null;
  const itemTop = opts.listOffsetTop + layout.offsets[index];
  const itemBottom = opts.listOffsetTop + layout.offsets[index + 1] - layout.gap;
  return scrollTargetForSpan(itemTop, itemBottom, opts);
}

/**
 * Scroll position that brings `index` in a uniform-height list into view, or `null` when
 * it is already fully inside the visible viewport.
 */
export function scrollTopForUniformIndex(
  count: number,
  index: number,
  rowHeight: number,
  gap: number,
  opts: { listOffsetTop: number; scrollTop: number; viewportHeight: number; align?: 'nearest' | 'center' },
): number | null {
  if (index < 0 || index >= count) return null;
  const h = Math.max(1, rowHeight);
  const g = Math.max(0, gap);
  const itemTop = opts.listOffsetTop + index * (h + g);
  const itemBottom = itemTop + h;
  return scrollTargetForSpan(itemTop, itemBottom, opts);
}

/**
 * Whether a scroll position change is large enough to warrant recomputing the virtual window.
 * Skips sub-row scroll ticks while still updating immediately at the top/bottom edges.
 */
export function shouldUpdateScrollWindow(
  prevScrollTop: number,
  nextScrollTop: number,
  rowHeight: number,
  maxScrollTop: number,
): boolean {
  if (prevScrollTop === nextScrollTop) return false;
  if (nextScrollTop <= 0 || (maxScrollTop > 0 && nextScrollTop >= maxScrollTop - 2)) return true;
  const step = Math.max(24, Math.floor(Math.max(1, rowHeight) * 2));
  return Math.abs(nextScrollTop - prevScrollTop) >= step;
}
