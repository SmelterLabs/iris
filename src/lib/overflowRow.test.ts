import { describe, expect, it } from 'vitest';
import {
  arrowScrollTarget,
  overflowEdges,
  revealScrollTarget,
  wheelScrollTarget,
  type RowMetrics,
} from './overflowRow';

const row = (scrollLeft: number, scrollWidth = 600, clientWidth = 200): RowMetrics => ({
  scrollLeft,
  scrollWidth,
  clientWidth,
});
const wheel = (deltaY: number, more: Partial<Parameters<typeof wheelScrollTarget>[0]> = {}) => ({
  deltaX: 0,
  deltaY,
  deltaMode: 0,
  ctrlKey: false,
  ...more,
});

describe('overflowEdges', () => {
  it('reports no hidden side when everything fits', () => {
    expect(overflowEdges(row(0, 200, 200))).toEqual({ left: false, right: false });
    expect(overflowEdges(row(0, 150, 200))).toEqual({ left: false, right: false });
  });

  it('reports only the side that hides items', () => {
    expect(overflowEdges(row(0))).toEqual({ left: false, right: true });
    expect(overflowEdges(row(120))).toEqual({ left: true, right: true });
    expect(overflowEdges(row(400))).toEqual({ left: true, right: false });
  });

  it('ignores sub-pixel remainders at either end', () => {
    expect(overflowEdges(row(0.6))).toEqual({ left: false, right: true });
    expect(overflowEdges(row(399.5))).toEqual({ left: true, right: false });
  });
});

describe('wheelScrollTarget', () => {
  it('turns a vertical wheel movement into a sideways scroll', () => {
    expect(wheelScrollTarget(wheel(100), row(0))).toBe(100);
    expect(wheelScrollTarget(wheel(-60), row(100))).toBe(40);
  });

  it('stops at the ends', () => {
    expect(wheelScrollTarget(wheel(500), row(350))).toBe(400);
    expect(wheelScrollTarget(wheel(-500), row(30))).toBe(0);
  });

  it('releases the wheel at the end it points to', () => {
    expect(wheelScrollTarget(wheel(100), row(400))).toBeNull();
    expect(wheelScrollTarget(wheel(-100), row(0))).toBeNull();
  });

  it('releases the wheel when nothing is hidden', () => {
    expect(wheelScrollTarget(wheel(100), row(0, 200, 200))).toBeNull();
  });

  it('leaves sideways movement and Ctrl+wheel alone', () => {
    expect(wheelScrollTarget(wheel(10, { deltaX: 80 }), row(0))).toBeNull();
    expect(wheelScrollTarget(wheel(100, { ctrlKey: true }), row(0))).toBeNull();
    expect(wheelScrollTarget(wheel(0), row(0))).toBeNull();
  });

  it('scales wheels that report lines or pages', () => {
    expect(wheelScrollTarget(wheel(3, { deltaMode: 1 }), row(0))).toBe(48);
    expect(wheelScrollTarget(wheel(1, { deltaMode: 2 }), row(0))).toBe(200);
  });
});

describe('arrowScrollTarget', () => {
  it('moves by most of the visible width and stops at the ends', () => {
    expect(arrowScrollTarget(1, row(0))).toBe(140);
    expect(arrowScrollTarget(1, row(350))).toBe(400);
    expect(arrowScrollTarget(-1, row(100))).toBe(0);
  });
});

describe('revealScrollTarget', () => {
  it('keeps the position when the item is in view', () => {
    expect(revealScrollTarget(row(100), { start: 150, size: 60 }, 28)).toBe(100);
  });

  it('scrolls back to an item hidden on the left, leaving a margin', () => {
    expect(revealScrollTarget(row(200), { start: 120, size: 60 }, 28)).toBe(92);
    expect(revealScrollTarget(row(200), { start: 0, size: 40 }, 28)).toBe(0);
  });

  it('scrolls on to an item hidden on the right, leaving a margin', () => {
    expect(revealScrollTarget(row(0), { start: 260, size: 60 }, 28)).toBe(148);
    expect(revealScrollTarget(row(0), { start: 560, size: 40 }, 28)).toBe(400);
  });
});
