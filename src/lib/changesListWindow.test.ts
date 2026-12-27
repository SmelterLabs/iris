import { describe, expect, it } from 'vitest';
import {
  CHANGES_DEFAULT_ROW_HEIGHT,
  CHANGES_DEFAULT_VIEWPORT_HEIGHT,
  CHANGES_OVERSCAN_ROWS,
  CHANGES_VIRTUAL_THRESHOLD,
  computeChangesListWindow,
  nextChangeRowIndex,
  scrollTopForChangeRow,
} from './changesListWindow';

describe('computeChangesListWindow', () => {
  it('bypasses virtualization for empty and small lists up to the threshold', () => {
    for (const count of [0, 1, 25, CHANGES_VIRTUAL_THRESHOLD]) {
      const win = computeChangesListWindow(count, 200, 480, 24);
      expect(win.virtualized).toBe(false);
      expect(win.start).toBe(0);
      expect(win.end).toBe(count);
      expect(win.topPad).toBe(0);
      expect(win.bottomPad).toBe(0);
      expect(win.totalHeight).toBe(count * 24);
    }
  });

  it('activates virtualization right above the threshold and keeps mounted rows bounded', () => {
    const win = computeChangesListWindow(CHANGES_VIRTUAL_THRESHOLD + 1, 0, 480, 24);
    expect(win.virtualized).toBe(true);
    expect(win.start).toBe(0);
    expect(win.end).toBe(Math.ceil(480 / 24) + CHANGES_OVERSCAN_ROWS);
    expect(win.topPad).toBe(0);
    expect(win.bottomPad).toBe((CHANGES_VIRTUAL_THRESHOLD + 1 - win.end) * 24);
  });

  it('computes exact slice and spacer heights for 2,000 files at top, middle, and bottom', () => {
    const top = computeChangesListWindow(2000, 0, 480, 24, { listPaddingTop: 6 });
    expect(top).toEqual({
      virtualized: true,
      start: 0,
      end: 32,
      topPad: 0,
      bottomPad: (2000 - 32) * 24,
      totalHeight: 48000,
    });

    const mid = computeChangesListWindow(2000, 6 + 1000 * 24, 480, 24, { listPaddingTop: 6 });
    expect(mid.virtualized).toBe(true);
    expect(mid.start).toBe(1000 - CHANGES_OVERSCAN_ROWS);
    expect(mid.end).toBe(1000 + 20 + CHANGES_OVERSCAN_ROWS);
    expect(mid.topPad + (mid.end - mid.start) * 24 + mid.bottomPad).toBe(48000);

    const bottom = computeChangesListWindow(2000, 6 + 48000, 480, 24, { listPaddingTop: 6 });
    expect(bottom.virtualized).toBe(true);
    expect(bottom.end).toBe(2000);
    expect(bottom.bottomPad).toBe(0);
    expect(bottom.start).toBe(2000 - 20 - CHANGES_OVERSCAN_ROWS);
    expect(bottom.topPad + (bottom.end - bottom.start) * 24).toBe(48000);
  });

  it('adapts cleanly to 44 px phone touch rows', () => {
    const win = computeChangesListWindow(2000, 6 + 1950 * 44, 700, 44, { listPaddingTop: 6 });
    expect(win.virtualized).toBe(true);
    expect(win.start).toBeLessThanOrEqual(1950);
    expect(win.end).toBeGreaterThan(1950);
    expect(win.end - win.start).toBeLessThanOrEqual(Math.ceil(700 / 44) + CHANGES_OVERSCAN_ROWS * 2 + 1);
    expect(win.topPad + (win.end - win.start) * 44 + win.bottomPad).toBe(2000 * 44);
  });

  it('clamps stale scrollTop when the list shrinks so the window never goes empty', () => {
    const win = computeChangesListWindow(200, 45000, 480, 24);
    expect(win.virtualized).toBe(true);
    expect(win.end).toBe(200);
    expect(win.start).toBeLessThan(200);
    expect(win.bottomPad).toBe(0);
  });

  it('falls back safely when viewportHeight, rowHeight, or scrollTop are zero or invalid', () => {
    const win = computeChangesListWindow(1000, Number.NaN, 0, 0);
    expect(win.virtualized).toBe(true);
    expect(win.start).toBe(0);
    expect(win.end).toBe(
      Math.ceil(CHANGES_DEFAULT_VIEWPORT_HEIGHT / CHANGES_DEFAULT_ROW_HEIGHT) + CHANGES_OVERSCAN_ROWS,
    );
    expect(win.totalHeight).toBe(1000 * CHANGES_DEFAULT_ROW_HEIGHT);
  });
});

describe('scrollTopForChangeRow', () => {
  it('returns null when the row is already fully visible or out of bounds', () => {
    expect(scrollTopForChangeRow(5, 2000, 0, 480, 24, 6)).toBeNull();
    expect(scrollTopForChangeRow(-1, 2000, 0, 480, 24, 6)).toBeNull();
    expect(scrollTopForChangeRow(2000, 2000, 0, 480, 24, 6)).toBeNull();
  });

  it('aligns top when scrolling up and bottom when scrolling down', () => {
    expect(scrollTopForChangeRow(10, 2000, 1000, 480, 24, 6)).toBe(6 + 10 * 24);
    expect(scrollTopForChangeRow(1950, 2000, 0, 480, 24, 6)).toBe(6 + 1951 * 24 - 480);
  });
});

describe('nextChangeRowIndex', () => {
  it('handles vertical navigation keys and clamps at list boundaries', () => {
    expect(nextChangeRowIndex(0, 2000, 'ArrowUp', 20)).toBe(0);
    expect(nextChangeRowIndex(0, 2000, 'ArrowDown', 20)).toBe(1);
    expect(nextChangeRowIndex(1999, 2000, 'ArrowDown', 20)).toBe(1999);
    expect(nextChangeRowIndex(10, 2000, 'PageDown', 20)).toBe(30);
    expect(nextChangeRowIndex(10, 2000, 'PageUp', 20)).toBe(0);
    expect(nextChangeRowIndex(500, 2000, 'Home', 20)).toBe(0);
    expect(nextChangeRowIndex(0, 2000, 'End', 20)).toBe(1999);
    expect(nextChangeRowIndex(5, 2000, 'Enter', 20)).toBeNull();
    expect(nextChangeRowIndex(0, 0, 'ArrowDown', 20)).toBeNull();
  });
});
