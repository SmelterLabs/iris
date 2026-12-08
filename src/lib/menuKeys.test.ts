import { describe, expect, it } from 'vitest';
import { clampPopupPosition } from './menuKeys';

describe('clampPopupPosition', () => {
  const viewport = { width: 800, height: 600 };
  const size = { width: 200, height: 150 };

  it('keeps the preferred point when the popup fits', () => {
    expect(clampPopupPosition({ x: 100, y: 120 }, size, viewport)).toEqual({ x: 100, y: 120 });
  });

  it('shifts left and up when the popup would overflow', () => {
    expect(clampPopupPosition({ x: 790, y: 590 }, size, viewport)).toEqual({ x: 592, y: 442 });
  });

  it('never goes past the margin, even when the window is smaller than the popup', () => {
    expect(clampPopupPosition({ x: -40, y: -40 }, size, viewport)).toEqual({ x: 8, y: 8 });
    expect(clampPopupPosition({ x: 50, y: 50 }, size, { width: 120, height: 100 })).toEqual({
      x: 8,
      y: 8,
    });
  });
});
