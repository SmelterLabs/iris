/**
 * Virtual windowing geometry and long-line display helpers for `DiffView.svelte`.
 *
 * Plain TypeScript with no Svelte or DOM dependency. Computes prefix-sum vertical
 * offsets for unified diff rows (including gap/note rows and inline comment cards),
 * selects the mounted row slice with overscan, and caps ultra-long single lines
 * (e.g., minified bundles) until explicitly expanded.
 */
import type { DiffRow } from './diffLines';

/** Diffs at or below this row count render directly with zero virtualization overhead. */
export const DIFF_VIRTUAL_THRESHOLD = 120;
/** Extra rows mounted above and below the viewport so scrolling and keyboard focus stay smooth. */
export const DIFF_OVERSCAN_ROWS = 25;
/** Fallback viewport height when the scroller has not been laid out (hidden tab, jsdom). */
export const DIFF_DEFAULT_VIEWPORT_HEIGHT = 720;
/** Estimated height of a single monospace diff line (12px * 1.55 line-height). */
export const DIFF_DEFAULT_ROW_HEIGHT = 18.6;
/** Estimated height of a hunk gap or file-end note row (`padding: 6px 10px` + 1 line). */
export const DIFF_DEFAULT_GAP_HEIGHT = 31;
/** Estimated height of an inline comment card before DOM measurement. */
export const DIFF_DEFAULT_COMMENT_HEIGHT = 110;
/** Lines longer than this many characters are truncated for display until expanded. */
export const DIFF_LINE_DISPLAY_LIMIT = 4096;

export interface DiffRowHeights {
  row: number;
  gap: number;
  comment: number;
}

export interface DiffVirtualLayout {
  count: number;
  /** Prefix sums of row + attached comment heights: row `i` spans `[offsets[i], offsets[i + 1])`. */
  offsets: Float64Array;
  totalHeight: number;
  rowHeight: number;
}

export interface DiffWindowViewport {
  scrollTop: number;
  viewportHeight: number;
  /** Y offset of the row list relative to the scroll container content top (missing comments). */
  listOffsetTop: number;
  overscanRows?: number;
  virtualThreshold?: number;
}

export interface DiffWindow {
  start: number;
  end: number;
  topPad: number;
  bottomPad: number;
  totalHeight: number;
  virtualized: boolean;
}

export interface DiffLineDisplay {
  text: string;
  truncated: boolean;
  sizeLabel: string;
}

/** Build prefix-sum layout offsets for every diff row and any inline comment cards under it. */
export function buildDiffLayout(
  rows: readonly DiffRow[],
  commentCounts: ReadonlyMap<number, number>,
  measuredCommentHeights: ReadonlyMap<number, number>,
  heights: Partial<DiffRowHeights> = {},
): DiffVirtualLayout {
  const count = rows.length;
  const rowHeight = Math.max(1, heights.row ?? DIFF_DEFAULT_ROW_HEIGHT);
  const gapHeight = Math.max(1, heights.gap ?? DIFF_DEFAULT_GAP_HEIGHT);
  const commentHeight = Math.max(1, heights.comment ?? DIFF_DEFAULT_COMMENT_HEIGHT);
  const offsets = new Float64Array(count + 1);
  let y = 0;
  for (let i = 0; i < count; i += 1) {
    offsets[i] = y;
    const kind = rows[i].kind;
    y += kind === 'gap' || kind === 'note' ? gapHeight : rowHeight;
    const commentCount = commentCounts.get(i) ?? 0;
    if (commentCount > 0) {
      const measured = measuredCommentHeights.get(i);
      y += measured && measured > 0 ? measured : commentCount * commentHeight;
    }
  }
  offsets[count] = y;
  return { count, offsets, totalHeight: y, rowHeight };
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

/** Compute the mounted row slice `[start, end)` and top/bottom spacer heights. */
export function computeDiffWindow(
  layout: DiffVirtualLayout,
  viewport: DiffWindowViewport,
): DiffWindow {
  const { count, offsets, totalHeight, rowHeight } = layout;
  if (count === 0) {
    return { start: 0, end: 0, topPad: 0, bottomPad: 0, totalHeight: 0, virtualized: false };
  }
  const threshold = viewport.virtualThreshold ?? DIFF_VIRTUAL_THRESHOLD;
  if (count <= threshold) {
    return { start: 0, end: count, topPad: 0, bottomPad: 0, totalHeight, virtualized: false };
  }
  const vh = viewport.viewportHeight > 0 ? viewport.viewportHeight : DIFF_DEFAULT_VIEWPORT_HEIGHT;
  const overscan = (viewport.overscanRows ?? DIFF_OVERSCAN_ROWS) * rowHeight;
  const rawTop = viewport.scrollTop - viewport.listOffsetTop;
  const maxLocalTop = Math.max(0, totalHeight - vh);
  const localTop = Math.max(0, Math.min(rawTop, maxLocalTop));
  const localBottom = Math.min(totalHeight, localTop + vh);
  const start = indexAtOffset(offsets, count, Math.max(0, localTop - overscan));
  const last = indexAtOffset(offsets, count, Math.min(totalHeight, localBottom + overscan));
  const end = Math.min(count, Math.max(start + 1, last + 1));
  const topPad = start > 0 ? offsets[start] : 0;
  const bottomPad = end < count ? Math.max(0, totalHeight - offsets[end]) : 0;
  return { start, end, topPad, bottomPad, totalHeight, virtualized: true };
}

/**
 * Scroll position that brings `index` into view, or `null` when it is already fully visible.
 */
export function scrollTopForDiffRow(
  layout: DiffVirtualLayout,
  index: number,
  opts: {
    listOffsetTop: number;
    scrollTop: number;
    viewportHeight: number;
    align?: 'nearest' | 'center';
  },
): number | null {
  if (index < 0 || index >= layout.count) return null;
  const vh = opts.viewportHeight > 0 ? opts.viewportHeight : DIFF_DEFAULT_VIEWPORT_HEIGHT;
  const itemTop = opts.listOffsetTop + layout.offsets[index];
  const itemBottom = opts.listOffsetTop + layout.offsets[index + 1];
  if (itemTop >= opts.scrollTop && itemBottom <= opts.scrollTop + vh) {
    return null;
  }
  if (opts.align === 'center') {
    const itemHeight = itemBottom - itemTop;
    return Math.max(0, Math.round(itemTop - Math.max(0, vh - itemHeight) / 2));
  }
  if (itemTop < opts.scrollTop) return Math.max(0, Math.round(itemTop));
  return Math.max(0, Math.round(itemBottom - vh));
}

/**
 * Whether a scroll position change is large enough to recompute the virtual window.
 * Skips sub-row ticks while updating immediately at the top/bottom edges.
 */
export function shouldUpdateDiffScroll(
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

/** Human-readable size label for an ultra-long single line. */
export function formatLineSize(chars: number): string {
  if (chars >= 1024 * 1024) return `${(chars / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(chars / 1024))} KB`;
}

/**
 * Format a single diff row's text for display, truncating ultra-long lines (minified JS/JSON/base64)
 * while keeping the underlying `DiffRow.text` intact for copy and commenting.
 */
export function formatDiffLineDisplay(
  text: string,
  expanded: boolean,
  limit = DIFF_LINE_DISPLAY_LIMIT,
): DiffLineDisplay {
  if (text.length <= limit) {
    return { text, truncated: false, sizeLabel: '' };
  }
  const sizeLabel = formatLineSize(text.length);
  if (expanded) {
    return { text, truncated: false, sizeLabel };
  }
  return {
    text: `${text.slice(0, limit)}…`,
    truncated: true,
    sizeLabel,
  };
}
