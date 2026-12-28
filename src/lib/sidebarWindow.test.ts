import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VIEWPORT_HEIGHT,
  OVERSCAN_ROWS,
  ROW_GAP_PX,
  VIRTUAL_THRESHOLD,
  buildFlatLayout,
  computeFlatWindow,
  computeUniformWindow,
  estimateSidebarHeights,
  flattenSessionGroups,
  scrollTopForFlatIndex,
  scrollTopForUniformIndex,
  shouldUpdateScrollWindow,
} from './sidebarWindow';
import type { SessionGroup, SessionSummary } from './types';

function makeSession(i: number): SessionSummary {
  return {
    id: `s-${i}`,
    title: `Session ${i}`,
    preview: '',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'Demo',
    cwd: '/workspace/demo',
    gitBranch: null,
    model: null,
    provider: null,
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 1_700_000_000 - i * 60,
    updatedAt: 1_700_000_000 - i * 60,
    messageCount: 2,
  };
}

const keyOf = (s: SessionSummary) => `${s.agentId}:${s.id}`;

describe('estimateSidebarHeights', () => {
  it('matches comfortable and compact base heights at 100% text size', () => {
    expect(estimateSidebarHeights({ density: 'comfortable', textSize: 100, touch: false })).toEqual({
      row: 44,
      caption: 30,
      gap: ROW_GAP_PX,
    });
    expect(estimateSidebarHeights({ density: 'compact', textSize: 100, touch: false })).toEqual({
      row: 26,
      caption: 30,
      gap: ROW_GAP_PX,
    });
  });

  it('keeps Smart Folder rows at comfortable height even in compact density', () => {
    expect(
      estimateSidebarHeights({ density: 'compact', textSize: 100, touch: false, inFolder: true }).row,
    ).toBe(44);
  });

  it('scales proportionally with sidebar text zoom and enforces touch minimums', () => {
    const zoomed = estimateSidebarHeights({ density: 'comfortable', textSize: 150, touch: false });
    expect(zoomed.row).toBe(66);
    expect(zoomed.caption).toBe(45);

    const compactTouch = estimateSidebarHeights({ density: 'compact', textSize: 100, touch: true });
    expect(compactTouch.row).toBe(44);
    expect(compactTouch.caption).toBe(44);
  });
});

describe('flattenSessionGroups', () => {
  const groups: SessionGroup[] = [
    { key: 'recent', label: 'Recent', headless: true, sessions: [makeSession(0), makeSession(1)] },
    { key: 'yesterday', label: 'Yesterday', sessions: [makeSession(2), makeSession(3)] },
    { key: 'jan', label: 'January', sessions: [makeSession(4)] },
  ];

  it('omits caption for headless groups and omits sessions for collapsed groups', () => {
    const items = flattenSessionGroups(groups, (k) => k === 'yesterday', keyOf);
    expect(items.map((it) => it.key)).toEqual([
      'session:agent-alpha:s-0',
      'session:agent-alpha:s-1',
      'caption:yesterday',
      'caption:jan',
      'session:agent-alpha:s-4',
    ]);
  });

  it('never collapses a headless group even if its key is in the collapsed set', () => {
    const items = flattenSessionGroups(groups, () => true, keyOf);
    expect(items.map((it) => it.key)).toEqual([
      'session:agent-alpha:s-0',
      'session:agent-alpha:s-1',
      'caption:yesterday',
      'caption:jan',
    ]);
  });
});

describe('computeFlatWindow', () => {
  const heights = { row: 44, caption: 30, gap: 1 };

  it('returns the full list unvirtualized when at or below the threshold', () => {
    const sessions = Array.from({ length: VIRTUAL_THRESHOLD }, (_, i) => makeSession(i));
    const items = flattenSessionGroups(
      [{ key: 'recent', label: 'Recent', headless: true, sessions }],
      () => false,
      keyOf,
    );
    const layout = buildFlatLayout(items, heights);
    const win = computeFlatWindow(layout, { scrollTop: 0, viewportHeight: 600, listOffsetTop: 0 });
    expect(win.virtualized).toBe(false);
    expect(win.start).toBe(0);
    expect(win.end).toBe(VIRTUAL_THRESHOLD);
    expect(win.topPad).toBe(0);
    expect(win.bottomPad).toBe(0);
  });

  it('preserves exact total height across top, middle, and bottom scroll positions', () => {
    const groups: SessionGroup[] = [
      { key: 'recent', label: 'Recent', headless: true, sessions: Array.from({ length: 40 }, (_, i) => makeSession(i)) },
      { key: 'earlier', label: 'Earlier', sessions: Array.from({ length: 4960 }, (_, i) => makeSession(40 + i)) },
    ];
    const items = flattenSessionGroups(groups, () => false, keyOf);
    const layout = buildFlatLayout(items, heights);
    // 5000 rows * 44 + 1 caption * 30 + 5000 gaps * 1
    expect(layout.totalHeight).toBe(5000 * 44 + 30 + 5000);

    for (const scrollTop of [0, 500, 50_000, layout.totalHeight - 800, layout.totalHeight]) {
      const win = computeFlatWindow(layout, { scrollTop, viewportHeight: 800, listOffsetTop: 0 });
      expect(win.virtualized).toBe(true);
      expect(win.end - win.start).toBeLessThan(80);
      const sliceHeight = layout.offsets[win.end] - layout.offsets[win.start] - heights.gap;
      const topTotal = win.topPad > 0 ? win.topPad + heights.gap : 0;
      const bottomTotal = win.bottomPad > 0 ? win.bottomPad + heights.gap : 0;
      expect(topTotal + sliceHeight + bottomTotal).toBe(layout.totalHeight);
    }
  });

  it('uses fallback viewport height when clientHeight is 0 (hidden drawer / jsdom)', () => {
    const items = flattenSessionGroups(
      [{ key: 'all', label: 'All', headless: true, sessions: Array.from({ length: 500 }, (_, i) => makeSession(i)) }],
      () => false,
      keyOf,
    );
    const layout = buildFlatLayout(items, heights);
    const win = computeFlatWindow(layout, { scrollTop: 0, viewportHeight: 0, listOffsetTop: 0 });
    expect(win.virtualized).toBe(true);
    expect(win.start).toBe(0);
    const expectedEnd = Math.min(500, Math.floor((DEFAULT_VIEWPORT_HEIGHT + OVERSCAN_ROWS * 45) / 45) + 1);
    expect(win.end).toBe(expectedEnd);
    expect(win.end).toBeLessThan(60);
  });

  it('mounts zero items when an entire list is scrolled completely off-screen', () => {
    const items = flattenSessionGroups(
      [{ key: 'all', label: 'All', headless: true, sessions: Array.from({ length: 300 }, (_, i) => makeSession(i)) }],
      () => false,
      keyOf,
    );
    const layout = buildFlatLayout(items, heights);
    const below = computeFlatWindow(layout, { scrollTop: 0, viewportHeight: 600, listOffsetTop: 5000 });
    expect(below.start).toBe(0);
    expect(below.end).toBe(0);
    expect(below.topPad).toBe(layout.totalHeight);
    expect(below.bottomPad).toBe(0);
  });
});

describe('computeUniformWindow', () => {
  it('preserves exact total height across scroll positions and accounts for listOffsetTop', () => {
    const count = 2000;
    const row = 26;
    const gap = 1;
    const total = count * (row + gap) - gap;

    for (const scrollTop of [0, 100, 12000, total]) {
      const win = computeUniformWindow(count, row, gap, {
        scrollTop,
        viewportHeight: 600,
        listOffsetTop: 120,
      });
      expect(win.virtualized).toBe(true);
      expect(win.totalHeight).toBe(total);
      expect(win.end - win.start).toBeLessThan(80);
      const sliceHeight = (win.end - win.start) * (row + gap) - gap;
      const topTotal = win.topPad > 0 ? win.topPad + gap : 0;
      const bottomTotal = win.bottomPad > 0 ? win.bottomPad + gap : 0;
      expect(topTotal + sliceHeight + bottomTotal).toBe(total);
    }
  });
});

describe('scrollTopForFlatIndex & scrollTopForUniformIndex', () => {
  it('returns null when the target item is already inside the viewport', () => {
    const items = flattenSessionGroups(
      [{ key: 'all', label: 'All', headless: true, sessions: Array.from({ length: 200 }, (_, i) => makeSession(i)) }],
      () => false,
      keyOf,
    );
    const layout = buildFlatLayout(items, { row: 44, caption: 30, gap: 1 });
    expect(
      scrollTopForFlatIndex(layout, 3, { listOffsetTop: 80, scrollTop: 0, viewportHeight: 600 }),
    ).toBeNull();
    expect(
      scrollTopForUniformIndex(200, 3, 44, 1, { listOffsetTop: 80, scrollTop: 0, viewportHeight: 600 }),
    ).toBeNull();
  });

  it('centers an off-screen item so it lands inside the mounted window', () => {
    const items = flattenSessionGroups(
      [{ key: 'all', label: 'All', headless: true, sessions: Array.from({ length: 1000 }, (_, i) => makeSession(i)) }],
      () => false,
      keyOf,
    );
    const layout = buildFlatLayout(items, { row: 44, caption: 30, gap: 1 });
    const target = scrollTopForFlatIndex(layout, 750, {
      listOffsetTop: 100,
      scrollTop: 0,
      viewportHeight: 600,
    });
    expect(target).not.toBeNull();
    const win = computeFlatWindow(layout, { scrollTop: target!, viewportHeight: 600, listOffsetTop: 100 });
    expect(win.start).toBeLessThanOrEqual(750);
    expect(win.end).toBeGreaterThan(750);
  });
});

describe('shouldUpdateScrollWindow', () => {
  it('skips small mid-list ticks and always updates at edges or large jumps', () => {
    expect(shouldUpdateScrollWindow(1000, 1020, 44, 50_000)).toBe(false);
    expect(shouldUpdateScrollWindow(1000, 1088, 44, 50_000)).toBe(true);
    expect(shouldUpdateScrollWindow(30, 0, 44, 50_000)).toBe(true);
    expect(shouldUpdateScrollWindow(49_980, 50_000, 44, 50_000)).toBe(true);
    expect(shouldUpdateScrollWindow(500, 500, 44, 50_000)).toBe(false);
  });
});
