/**
 * Virtual windowing geometry for `FileExplorerTab.svelte`.
 *
 * Plain TypeScript with no Svelte or DOM dependency. Computes the mounted row slice
 * `[start, end)` and top/bottom spacer heights for large directory trees and filter
 * result lists while bypassing virtualization completely for small lists.
 */

/** Lists at or below this row count render directly with zero virtualization spacers. */
export const FILE_EXPLORER_VIRTUAL_THRESHOLD = 80;
/** Extra rows kept mounted above and below the viewport so fast scrolling stays smooth. */
export const FILE_EXPLORER_OVERSCAN = 12;
/** Fallback desktop row height (1.5rem = 24px) before DOM measurement. */
export const FILE_EXPLORER_DESKTOP_ROW_HEIGHT = 24;
/** Fallback compact/phone row height (44px) before DOM measurement. */
export const FILE_EXPLORER_COMPACT_ROW_HEIGHT = 44;
/** Fallback viewport height (px) before DOM measurement or in jsdom. */
export const FILE_EXPLORER_DEFAULT_VIEWPORT_HEIGHT = 600;
/** Top padding of `.iris-file-tree` (px). */
export const FILE_EXPLORER_TREE_PADDING_TOP = 4;

export interface FileExplorerWindow {
  virtualized: boolean;
  start: number;
  end: number;
  topPad: number;
  bottomPad: number;
}

export interface FileExplorerWindowOptions {
  threshold?: number;
  overscan?: number;
  pinnedIndex?: number | null;
  paddingTop?: number;
}

/**
 * Compute the contiguous mounted row slice `[start, end)` and top/bottom spacer heights.
 * Lists at or below `threshold` bypass virtualization completely with zero spacers.
 * When `pinnedIndex` falls outside the scroll slice (e.g. keyboard Home/End navigation),
 * the window re-anchors around it without expanding past the bounded window size.
 */
export function computeFileExplorerWindow(
  count: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  options: FileExplorerWindowOptions = {},
): FileExplorerWindow {
  const safeCount = Math.max(0, Math.floor(count));
  const threshold = options.threshold ?? FILE_EXPLORER_VIRTUAL_THRESHOLD;
  if (safeCount <= threshold) {
    return { virtualized: false, start: 0, end: safeCount, topPad: 0, bottomPad: 0 };
  }
  const safeRow = rowHeight > 0 ? rowHeight : FILE_EXPLORER_DESKTOP_ROW_HEIGHT;
  const safeView = viewportHeight > 0 ? viewportHeight : FILE_EXPLORER_DEFAULT_VIEWPORT_HEIGHT;
  const overscan = Math.max(0, options.overscan ?? FILE_EXPLORER_OVERSCAN);
  const paddingTop = Math.max(0, options.paddingTop ?? FILE_EXPLORER_TREE_PADDING_TOP);
  const totalHeight = safeCount * safeRow;
  const maxLocalTop = Math.max(0, totalHeight - safeView);
  const localTop = Math.max(0, Math.min(scrollTop - paddingTop, maxLocalTop));

  const visibleCount = Math.max(1, Math.ceil(safeView / safeRow));
  let start = Math.max(0, Math.floor(localTop / safeRow) - overscan);
  let end = Math.min(safeCount, Math.ceil((localTop + safeView) / safeRow) + overscan);
  if (end <= start) {
    end = Math.min(safeCount, start + 1);
  }

  const pinned = options.pinnedIndex;
  if (pinned != null && pinned >= 0 && pinned < safeCount && (pinned < start || pinned >= end)) {
    const span = Math.min(safeCount, visibleCount + overscan * 2);
    start = Math.max(0, pinned - overscan);
    end = Math.min(safeCount, start + span);
    if (end - start < span) {
      start = Math.max(0, end - span);
    }
  }

  return {
    virtualized: true,
    start,
    end,
    topPad: Math.round(start * safeRow),
    bottomPad: Math.round((safeCount - end) * safeRow),
  };
}

/** Minimal scrollTop change that brings row `index` completely inside the viewport. */
export function scrollOffsetForFileRow(
  scrollTop: number,
  viewportHeight: number,
  index: number,
  rowHeight: number,
  paddingTop = FILE_EXPLORER_TREE_PADDING_TOP,
): number {
  const safeRow = rowHeight > 0 ? rowHeight : FILE_EXPLORER_DESKTOP_ROW_HEIGHT;
  const safeView = viewportHeight > 0 ? viewportHeight : FILE_EXPLORER_DEFAULT_VIEWPORT_HEIGHT;
  const safePad = Math.max(0, paddingTop);
  const safeIndex = Math.max(0, Math.floor(index));
  const itemTop = safePad + safeIndex * safeRow;
  const itemBottom = itemTop + safeRow;
  if (itemTop < scrollTop) {
    return safeIndex === 0 ? 0 : Math.max(0, Math.round(itemTop));
  }
  if (itemBottom > scrollTop + safeView) {
    return Math.max(0, Math.round(itemBottom - safeView));
  }
  return scrollTop;
}

/**
 * Whether a scroll position change is large enough to recompute the virtual window.
 * Skips sub-row ticks while updating immediately at the top and bottom edges.
 */
export function shouldUpdateFileExplorerScroll(
  prevScrollTop: number,
  nextScrollTop: number,
  rowHeight: number,
  maxScrollTop: number,
): boolean {
  if (prevScrollTop === nextScrollTop) return false;
  if (nextScrollTop <= 0 || (maxScrollTop > 0 && nextScrollTop >= maxScrollTop - 2)) return true;
  const safeRow = rowHeight > 0 ? rowHeight : FILE_EXPLORER_DESKTOP_ROW_HEIGHT;
  const step = Math.max(24, Math.floor(safeRow * 2));
  return Math.abs(nextScrollTop - prevScrollTop) >= step;
}
