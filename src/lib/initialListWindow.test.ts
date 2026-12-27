import { describe, expect, it } from 'vitest';
import {
  INITIAL_VISIBLE_ROWS,
  VISIBLE_ROWS_STEP,
  requiredGroupWindowLimit,
  requiredWindowLimit,
  sliceInitialGroupWindow,
  sliceInitialListWindow,
} from './initialListWindow';

interface Item {
  id: string;
  active: boolean;
}

const makeItems = (count: number, activeIndices: number[] = []): Item[] => {
  const activeSet = new Set(activeIndices);
  return Array.from({ length: count }, (_, i) => ({ id: `item-${i}`, active: activeSet.has(i) }));
};

describe('initialListWindow', () => {
  it('uses 40 initial rows and +80 step', () => {
    expect(INITIAL_VISIBLE_ROWS).toBe(40);
    expect(VISIBLE_ROWS_STEP).toBe(80);
  });

  it('returns the original array untouched when length <= limit', () => {
    const items = makeItems(40, [0, 39]);
    const win = sliceInitialListWindow(items, INITIAL_VISIBLE_ROWS, (x) => x.active);
    expect(win.visible).toBe(items);
    expect(win.hiddenCount).toBe(0);
  });

  it('caps completed rows while keeping active rows at the tail visible in original order', () => {
    const items = makeItems(150, [145, 146, 147, 148, 149]);
    const win = sliceInitialListWindow(items, INITIAL_VISIBLE_ROWS, (x) => x.active);
    expect(win.visible).toHaveLength(40);
    expect(win.hiddenCount).toBe(110);
    // First 35 completed + all 5 active at tail, preserving relative order.
    expect(win.visible.slice(0, 35).map((x) => x.id)).toEqual(
      items.slice(0, 35).map((x) => x.id),
    );
    expect(win.visible.slice(35).map((x) => x.id)).toEqual([
      'item-145',
      'item-146',
      'item-147',
      'item-148',
      'item-149',
    ]);
  });

  it('never hides active items even when more than limit items are active', () => {
    const active = Array.from({ length: 55 }, (_, i) => i + 20);
    const items = makeItems(120, active);
    const win = sliceInitialListWindow(items, INITIAL_VISIBLE_ROWS, (x) => x.active);
    expect(win.visible).toHaveLength(55);
    expect(win.visible.every((x) => x.active)).toBe(true);
    expect(win.hiddenCount).toBe(65);
  });

  it('computes the exact limit required to include a selected completed item', () => {
    const items = makeItems(150, [145, 146, 147, 148, 149]);
    // Already active -> no expansion needed.
    expect(requiredWindowLimit(items, 'item-148', (x) => x.id, (x) => x.active)).toBe(0);
    // Completed at index 100 -> 5 active + 101 completed = 106.
    const needed = requiredWindowLimit(items, 'item-100', (x) => x.id, (x) => x.active);
    expect(needed).toBe(106);
    const win = sliceInitialListWindow(items, needed, (x) => x.active);
    expect(win.visible.some((x) => x.id === 'item-100')).toBe(true);
    expect(win.visible.some((x) => x.id === 'item-149')).toBe(true);
    expect(win.visible).toHaveLength(106);
  });

  it('windows grouped earlier runs across group boundaries and finds deep selections', () => {
    const groups = Array.from({ length: 30 }, (_, g) => ({
      id: `run-${g}`,
      items: Array.from({ length: 5 }, (_, i) => ({ id: `r${g}-w${i}` })),
    }));
    const win = sliceInitialGroupWindow(groups, (g) => g.items, 150, 40);
    expect(win.visibleCount).toBe(40);
    expect(win.hiddenCount).toBe(110);
    expect(win.groups).toHaveLength(8);

    // Partial group cut: limit = 42 -> 8 full groups + 2 from group 8.
    const partial = sliceInitialGroupWindow(groups, (g) => g.items, 150, 42);
    expect(partial.visibleCount).toBe(42);
    expect(partial.hiddenCount).toBe(108);
    expect(partial.groups).toHaveLength(9);
    expect(partial.groups[8].visibleItems).toHaveLength(2);

    expect(requiredGroupWindowLimit(groups, (g) => g.items, 'r24-w2', (w) => w.id)).toBe(123);
  });
});
