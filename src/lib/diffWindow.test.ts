import { describe, expect, it } from 'vitest';
import type { DiffRow } from './diffLines';
import {
  DIFF_DEFAULT_COMMENT_HEIGHT,
  DIFF_DEFAULT_GAP_HEIGHT,
  DIFF_DEFAULT_ROW_HEIGHT,
  DIFF_LINE_DISPLAY_LIMIT,
  DIFF_OVERSCAN_ROWS,
  DIFF_VIRTUAL_THRESHOLD,
  buildDiffLayout,
  computeDiffWindow,
  formatDiffLineDisplay,
  formatLineSize,
  scrollTopForDiffRow,
  shouldUpdateDiffScroll,
} from './diffWindow';

function makeRows(count: number, withGaps = false): DiffRow[] {
  const rows: DiffRow[] = [];
  for (let i = 0; i < count; i += 1) {
    if (withGaps && i > 0 && i % 500 === 0) {
      rows.push({ kind: 'gap', oldLine: null, newLine: null, text: `hunk ${i}` });
    } else {
      rows.push({ kind: i % 2 === 0 ? 'added' : 'same', oldLine: i % 2 === 0 ? null : i + 1, newLine: i + 1, text: `line ${i}` });
    }
  }
  return rows;
}

describe('diffWindow', () => {
  it('bypasses virtualization for empty and small diffs (<= threshold)', () => {
    const emptyLayout = buildDiffLayout([], new Map(), new Map());
    expect(computeDiffWindow(emptyLayout, { scrollTop: 0, viewportHeight: 800, listOffsetTop: 0 })).toEqual({
      start: 0,
      end: 0,
      topPad: 0,
      bottomPad: 0,
      totalHeight: 0,
      virtualized: false,
    });

    const smallRows = makeRows(DIFF_VIRTUAL_THRESHOLD);
    const smallLayout = buildDiffLayout(smallRows, new Map(), new Map());
    const win = computeDiffWindow(smallLayout, { scrollTop: 0, viewportHeight: 800, listOffsetTop: 0 });
    expect(win.virtualized).toBe(false);
    expect(win.start).toBe(0);
    expect(win.end).toBe(DIFF_VIRTUAL_THRESHOLD);
    expect(win.topPad).toBe(0);
    expect(win.bottomPad).toBe(0);
  });

  it('windows a 10,000-row diff with exact spacer sums and comment heights', () => {
    const rows = makeRows(10_000, true);
    const commentCounts = new Map([[9_990, 2], [50, 1]]);
    const measured = new Map([[50, 140]]);
    const layout = buildDiffLayout(rows, commentCounts, measured);

    // Row 50 uses measured height (140), row 9990 uses estimated height (2 * default).
    expect(layout.offsets[51] - layout.offsets[50]).toBeCloseTo(DIFF_DEFAULT_ROW_HEIGHT + 140, 5);
    expect(layout.offsets[9_991] - layout.offsets[9_990]).toBeCloseTo(
      DIFF_DEFAULT_ROW_HEIGHT + 2 * DIFF_DEFAULT_COMMENT_HEIGHT,
      5,
    );
    // Gap row uses gap height.
    expect(layout.offsets[501] - layout.offsets[500]).toBeCloseTo(DIFF_DEFAULT_GAP_HEIGHT, 5);

    const topWin = computeDiffWindow(layout, { scrollTop: 0, viewportHeight: 900, listOffsetTop: 0 });
    expect(topWin.virtualized).toBe(true);
    expect(topWin.start).toBe(0);
    expect(topWin.end).toBeLessThanOrEqual(100);
    expect(topWin.topPad).toBe(0);
    expect(topWin.bottomPad).toBeGreaterThan(150_000);
    const mountedHeight = layout.offsets[topWin.end] - layout.offsets[topWin.start];
    expect(topWin.topPad + mountedHeight + topWin.bottomPad).toBeCloseTo(layout.totalHeight, 3);

    // Scroll to row 9,990.
    const jumpTop = scrollTopForDiffRow(layout, 9_990, {
      listOffsetTop: 0,
      scrollTop: 0,
      viewportHeight: 900,
      align: 'center',
    });
    expect(jumpTop).not.toBeNull();
    const bottomWin = computeDiffWindow(layout, { scrollTop: jumpTop!, viewportHeight: 900, listOffsetTop: 0 });
    expect(bottomWin.start).toBeLessThanOrEqual(9_990 - DIFF_OVERSCAN_ROWS);
    expect(bottomWin.end).toBe(10_000);
    expect(bottomWin.bottomPad).toBe(0);
    expect(bottomWin.end - bottomWin.start).toBeLessThanOrEqual(110);
  });

  it('clamps out-of-bounds scrollTop safely when diff shrinks or missing comments sit above', () => {
    const rows = makeRows(500);
    const layout = buildDiffLayout(rows, new Map(), new Map());

    const overshot = computeDiffWindow(layout, { scrollTop: 999_999, viewportHeight: 700, listOffsetTop: 0 });
    expect(overshot.end).toBe(500);
    expect(overshot.start).toBeLessThan(500);
    expect(overshot.bottomPad).toBe(0);

    const belowMissing = computeDiffWindow(layout, { scrollTop: 0, viewportHeight: 700, listOffsetTop: 2_000 });
    expect(belowMissing.start).toBe(0);
    expect(belowMissing.topPad).toBe(0);
    expect(belowMissing.end).toBeGreaterThan(0);
  });

  it('computes scrollTopForDiffRow for nearest, center, visible, and invalid indices', () => {
    const rows = makeRows(300);
    const layout = buildDiffLayout(rows, new Map(), new Map());
    expect(scrollTopForDiffRow(layout, -1, { listOffsetTop: 0, scrollTop: 0, viewportHeight: 500 })).toBeNull();
    expect(scrollTopForDiffRow(layout, 300, { listOffsetTop: 0, scrollTop: 0, viewportHeight: 500 })).toBeNull();
    // Row 5 is already visible inside [0, 500].
    expect(scrollTopForDiffRow(layout, 5, { listOffsetTop: 0, scrollTop: 0, viewportHeight: 500 })).toBeNull();
    // Row 200 is below viewport.
    const nearest = scrollTopForDiffRow(layout, 200, {
      listOffsetTop: 0,
      scrollTop: 0,
      viewportHeight: 500,
      align: 'nearest',
    });
    expect(nearest).toBe(Math.round(layout.offsets[201] - 500));
    // Row 10 is above viewport when scrolled to 2000.
    const up = scrollTopForDiffRow(layout, 10, {
      listOffsetTop: 0,
      scrollTop: 2000,
      viewportHeight: 500,
      align: 'nearest',
    });
    expect(up).toBe(Math.round(layout.offsets[10]));
  });

  it('throttles sub-threshold scroll deltas while honoring edges', () => {
    expect(shouldUpdateDiffScroll(100, 100, 18.6, 5000)).toBe(false);
    expect(shouldUpdateDiffScroll(100, 115, 18.6, 5000)).toBe(false);
    expect(shouldUpdateDiffScroll(100, 140, 18.6, 5000)).toBe(true);
    expect(shouldUpdateDiffScroll(10, 0, 18.6, 5000)).toBe(true);
    expect(shouldUpdateDiffScroll(4990, 5000, 18.6, 5000)).toBe(true);
  });

  it('truncates lines over 4,096 chars cleanly and expands on demand', () => {
    const normal = 'x'.repeat(DIFF_LINE_DISPLAY_LIMIT);
    expect(formatDiffLineDisplay(normal, false)).toEqual({ text: normal, truncated: false, sizeLabel: '' });

    const longLine = 'a'.repeat(100_000);
    const collapsed = formatDiffLineDisplay(longLine, false);
    expect(collapsed.truncated).toBe(true);
    expect(collapsed.text.length).toBe(DIFF_LINE_DISPLAY_LIMIT + 1);
    expect(collapsed.text.endsWith('…')).toBe(true);
    expect(collapsed.sizeLabel).toBe('98 KB');

    const expanded = formatDiffLineDisplay(longLine, true);
    expect(expanded.truncated).toBe(false);
    expect(expanded.text).toBe(longLine);
    expect(expanded.sizeLabel).toBe('98 KB');

    expect(formatLineSize(4_097)).toBe('4 KB');
    expect(formatLineSize(1_000_000)).toBe('977 KB');
    expect(formatLineSize(1_572_864)).toBe('1.5 MB');
  });
});
