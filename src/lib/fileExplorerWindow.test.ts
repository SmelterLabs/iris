import { describe, expect, it } from 'vitest';
import {
  FILE_EXPLORER_COMPACT_ROW_HEIGHT,
  FILE_EXPLORER_DEFAULT_VIEWPORT_HEIGHT,
  FILE_EXPLORER_DESKTOP_ROW_HEIGHT,
  FILE_EXPLORER_OVERSCAN,
  FILE_EXPLORER_TREE_PADDING_TOP,
  FILE_EXPLORER_VIRTUAL_THRESHOLD,
  computeFileExplorerWindow,
  scrollOffsetForFileRow,
  shouldUpdateFileExplorerScroll,
} from './fileExplorerWindow';

describe('computeFileExplorerWindow', () => {
  it('bypasses virtualization at or below the threshold with zero spacers', () => {
    for (const count of [0, 1, 50, FILE_EXPLORER_VIRTUAL_THRESHOLD]) {
      expect(computeFileExplorerWindow(count, 400, 600, 24)).toEqual({
        virtualized: false,
        start: 0,
        end: count,
        topPad: 0,
        bottomPad: 0,
      });
    }
  });

  it('activates virtualization one row past the threshold', () => {
    const count = FILE_EXPLORER_VIRTUAL_THRESHOLD + 1;
    const win = computeFileExplorerWindow(count, 0, 240, 24, { overscan: 5 });
    expect(win.virtualized).toBe(true);
    expect(win.start).toBe(0);
    expect(win.end).toBe(15);
    expect(win.topPad).toBe(0);
    expect(win.bottomPad).toBe((count - 15) * 24);
  });

  it('windows large trees with bounded row count and exact spacer totals', () => {
    const count = 5_000;
    const win = computeFileExplorerWindow(count, 24_004, 720, 24);
    expect(win.virtualized).toBe(true);
    expect(win.start).toBe(1000 - FILE_EXPLORER_OVERSCAN);
    expect(win.end).toBe(1030 + FILE_EXPLORER_OVERSCAN);
    expect(win.topPad).toBe(win.start * 24);
    expect(win.bottomPad).toBe((count - win.end) * 24);
    expect(win.topPad + (win.end - win.start) * 24 + win.bottomPad).toBe(count * 24);
  });

  it('clamps stale scrollTop when the tree shrinks after a collapse', () => {
    const win = computeFileExplorerWindow(200, 90_000, 480, 24, { overscan: 6 });
    expect(win.virtualized).toBe(true);
    expect(win.end).toBe(200);
    expect(win.start).toBe(200 - 20 - 6);
    expect(win.bottomPad).toBe(0);
  });

  it('re-anchors around pinnedIndex outside the scroll slice without growing the window', () => {
    const count = 5_000;
    const win = computeFileExplorerWindow(count, 0, 480, 24, { overscan: 10, pinnedIndex: 4_999 });
    expect(win.virtualized).toBe(true);
    expect(win.start).toBeLessThanOrEqual(4_999);
    expect(win.end).toBe(5_000);
    expect(win.end - win.start).toBe(40); // 20 visible + 2*10 overscan
    expect(win.bottomPad).toBe(0);

    const mid = computeFileExplorerWindow(count, 0, 480, 24, { overscan: 10, pinnedIndex: 2_500 });
    expect(mid.start).toBe(2_490);
    expect(mid.end).toBe(2_530);
  });

  it('handles compact phone row heights and zero/invalid geometry safely', () => {
    const phone = computeFileExplorerWindow(1_000, 0, 780, FILE_EXPLORER_COMPACT_ROW_HEIGHT, { overscan: 8 });
    expect(phone.virtualized).toBe(true);
    expect(phone.start).toBe(0);
    expect(phone.end).toBe(Math.ceil(780 / 44) + 8);

    const fallback = computeFileExplorerWindow(1_000, -100, 0, 0);
    expect(fallback.virtualized).toBe(true);
    expect(fallback.start).toBe(0);
    expect(fallback.end).toBe(
      Math.ceil(FILE_EXPLORER_DEFAULT_VIEWPORT_HEIGHT / FILE_EXPLORER_DESKTOP_ROW_HEIGHT) +
        FILE_EXPLORER_OVERSCAN,
    );
  });
});

describe('scrollOffsetForFileRow', () => {
  it('keeps scrollTop unchanged when the row is already fully visible', () => {
    expect(scrollOffsetForFileRow(200, 480, 15, 24)).toBe(200);
  });

  it('scrolls up to index 0 cleanly without leaving top padding behind', () => {
    expect(scrollOffsetForFileRow(500, 480, 0, 24)).toBe(0);
  });

  it('scrolls up to an off-screen row above the viewport', () => {
    expect(scrollOffsetForFileRow(500, 480, 10, 24)).toBe(FILE_EXPLORER_TREE_PADDING_TOP + 10 * 24);
  });

  it('scrolls down just enough to reveal a row below the viewport', () => {
    expect(scrollOffsetForFileRow(0, 480, 99, 24)).toBe(FILE_EXPLORER_TREE_PADDING_TOP + 100 * 24 - 480);
  });
});

describe('shouldUpdateFileExplorerScroll', () => {
  it('skips tiny sub-row scroll ticks in the middle of the list', () => {
    expect(shouldUpdateFileExplorerScroll(400, 400, 24, 5_000)).toBe(false);
    expect(shouldUpdateFileExplorerScroll(400, 420, 24, 5_000)).toBe(false);
    expect(shouldUpdateFileExplorerScroll(400, 448, 24, 5_000)).toBe(true);
  });

  it('updates immediately at the top and bottom edges', () => {
    expect(shouldUpdateFileExplorerScroll(16, 0, 24, 5_000)).toBe(true);
    expect(shouldUpdateFileExplorerScroll(4_990, 5_000, 24, 5_000)).toBe(true);
  });
});
