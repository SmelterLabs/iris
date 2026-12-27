/**
 * Virtual windowing geometry and keyboard navigation helpers for `ChangesTab.svelte`.
 *
 * Plain TypeScript with no Svelte or DOM dependency. Both the `This session` and `Repo`
 * file lists render uniform single-line rows (24 px on desktop, 44 px on compact touch
 * screens), so a fixed-stride window over a measured row height keeps mounted DOM rows
 * O(viewport) up to the 2,000-file cap while bypassing virtualization for typical lists.
 */

/** Lists at or below this size render directly with zero spacers or scroll listeners. */
export const CHANGES_VIRTUAL_THRESHOLD = 80;
/** Extra rows mounted above and below the viewport so fast scrolling and Tab focus stay seamless. */
export const CHANGES_OVERSCAN_ROWS = 12;
/** Fallback desktop row height (px) before DOM measurement (or in jsdom). */
export const CHANGES_DEFAULT_ROW_HEIGHT = 24;
/** Fallback scroll viewport height (px) before DOM measurement (or in jsdom). */
export const CHANGES_DEFAULT_VIEWPORT_HEIGHT = 480;

export interface ChangesListWindow {
  virtualized: boolean;
  start: number;
  end: number;
  topPad: number;
  bottomPad: number;
  totalHeight: number;
}

export interface ChangesListWindowOptions {
  threshold?: number;
  overscan?: number;
  /** Top padding inside the scrolling `<ul>` (`py-1.5` = 6 px). */
  listPaddingTop?: number;
}

/**
 * Compute the mounted slice `[start, end)` and top/bottom spacer heights for a uniform-height
 * changed-file list. Lists at or below `threshold` bypass virtualization completely.
 */
export function computeChangesListWindow(
  count: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  options: ChangesListWindowOptions = {},
): ChangesListWindow {
  const safeCount = Math.max(0, Math.floor(count));
  const safeRow =
    Number.isFinite(rowHeight) && rowHeight > 0 ? rowHeight : CHANGES_DEFAULT_ROW_HEIGHT;
  const totalHeight = safeCount * safeRow;
  const threshold = options.threshold ?? CHANGES_VIRTUAL_THRESHOLD;

  if (safeCount === 0 || safeCount <= threshold) {
    return {
      virtualized: false,
      start: 0,
      end: safeCount,
      topPad: 0,
      bottomPad: 0,
      totalHeight,
    };
  }

  const safeView =
    Number.isFinite(viewportHeight) && viewportHeight > 0
      ? viewportHeight
      : CHANGES_DEFAULT_VIEWPORT_HEIGHT;
  const overscan = Math.max(0, Math.floor(options.overscan ?? CHANGES_OVERSCAN_ROWS));
  const padTop =
    Number.isFinite(options.listPaddingTop) && (options.listPaddingTop ?? 0) > 0
      ? (options.listPaddingTop ?? 0)
      : 0;
  const maxLocalTop = Math.max(0, totalHeight - safeView);
  const localTop = Math.max(
    0,
    Math.min(Number.isFinite(scrollTop) ? scrollTop - padTop : 0, maxLocalTop),
  );
  const start = Math.max(0, Math.floor(localTop / safeRow) - overscan);
  const end = Math.min(
    safeCount,
    Math.max(start + 1, Math.ceil((localTop + safeView) / safeRow) + overscan),
  );

  return {
    virtualized: true,
    start,
    end,
    topPad: start * safeRow,
    bottomPad: (safeCount - end) * safeRow,
    totalHeight,
  };
}

/**
 * Minimal `scrollTop` that brings row `index` fully into view, or `null` when it is
 * already fully visible (or out of range).
 */
export function scrollTopForChangeRow(
  index: number,
  count: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  listPaddingTop = 0,
): number | null {
  if (!Number.isInteger(index) || index < 0 || index >= count) return null;
  const safeRow =
    Number.isFinite(rowHeight) && rowHeight > 0 ? rowHeight : CHANGES_DEFAULT_ROW_HEIGHT;
  const safeView =
    Number.isFinite(viewportHeight) && viewportHeight > 0
      ? viewportHeight
      : CHANGES_DEFAULT_VIEWPORT_HEIGHT;
  const padTop = Number.isFinite(listPaddingTop) && listPaddingTop > 0 ? listPaddingTop : 0;
  const currentTop = Number.isFinite(scrollTop) && scrollTop > 0 ? scrollTop : 0;
  const itemTop = padTop + index * safeRow;
  const itemBottom = itemTop + safeRow;

  if (itemTop >= currentTop && itemBottom <= currentTop + safeView) return null;
  if (itemTop < currentTop) return Math.max(0, Math.round(itemTop));
  return Math.max(0, Math.round(itemBottom - safeView));
}

/** Target row index for vertical list keyboard navigation, or `null` for unrelated keys. */
export function nextChangeRowIndex(
  currentIndex: number,
  count: number,
  key: string,
  pageSize: number,
): number | null {
  if (count <= 0) return null;
  const step = Math.max(1, Math.floor(pageSize));
  switch (key) {
    case 'ArrowDown':
      return Math.min(count - 1, currentIndex + 1);
    case 'ArrowUp':
      return Math.max(0, currentIndex - 1);
    case 'PageDown':
      return Math.min(count - 1, currentIndex + step);
    case 'PageUp':
      return Math.max(0, currentIndex - step);
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}
