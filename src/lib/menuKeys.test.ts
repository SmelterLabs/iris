import { describe, expect, it } from 'vitest';
import { clampPopupPosition, pointerPopupPosition } from './menuKeys';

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

describe('pointerPopupPosition', () => {
  const viewport = { width: 800, height: 600 };
  const size = { width: 200, height: 150 };

  it('opens below and to the right of the pointer when there is room', () => {
    expect(pointerPopupPosition({ x: 100, y: 120 }, size, viewport)).toEqual({ x: 100, y: 120 });
  });

  it('flips to the other side of the pointer near the right and bottom edges', () => {
    expect(pointerPopupPosition({ x: 700, y: 120 }, size, viewport)).toEqual({ x: 500, y: 120 });
    expect(pointerPopupPosition({ x: 100, y: 550 }, size, viewport)).toEqual({ x: 100, y: 400 });
  });

  it('stays inside the margin when neither side has room', () => {
    expect(pointerPopupPosition({ x: 100, y: 60 }, size, { width: 220, height: 170 })).toEqual({ x: 8, y: 8 });
  });
});
