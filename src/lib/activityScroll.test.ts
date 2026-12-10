import { describe, expect, it } from 'vitest';
import {
  ACTIVITY_FOLLOW_GAP_PX,
  canScrollBy,
  hiddenErrorsLabel,
  hiddenLines,
  isAtActivityEnd,
  nextFollowing,
  scrollEdges,
  wheelDeltaPx,
} from './activityScroll';
import { ACTIVITY_WINDOW_ROWS } from './transcript';

interface NodeFsLike {
  readFileSync: (path: URL, encoding: 'utf8') => string;
}

async function readSource(relativePath: string): Promise<string> {
  const fsModuleId = 'node:fs';
  const fs = (await import(/* @vite-ignore */ fsModuleId)) as NodeFsLike;
  return fs.readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

/** A window 200 pixels tall over 500 pixels of lines. */
const at = (scrollTop: number) => ({ scrollTop, scrollHeight: 500, clientHeight: 200 });
const END = 300;

describe('scrollEdges', () => {
  it('reports no scrolling and no hidden side while the lines fit', () => {
    expect(scrollEdges({ scrollTop: 0, scrollHeight: 180, clientHeight: 180 })).toEqual({
      scrollable: false,
      above: false,
      below: false,
    });
    // Sub-pixel rounding of a fitting list is not overflow.
    expect(scrollEdges({ scrollTop: 0, scrollHeight: 181, clientHeight: 180 }).scrollable).toBe(false);
  });

  it('reports which sides have lines out of view', () => {
    expect(scrollEdges(at(0))).toEqual({ scrollable: true, above: false, below: true });
    expect(scrollEdges(at(120))).toEqual({ scrollable: true, above: true, below: true });
    expect(scrollEdges(at(END))).toEqual({ scrollable: true, above: true, below: false });
  });
});

describe('following the newest line', () => {
  it('counts a position within the gap of the end as the end', () => {
    expect(isAtActivityEnd(at(END))).toBe(true);
    expect(isAtActivityEnd(at(END - ACTIVITY_FOLLOW_GAP_PX + 1))).toBe(true);
    expect(isAtActivityEnd(at(END - ACTIVITY_FOLLOW_GAP_PX))).toBe(false);
  });

  it('stops following when the user scrolls up, away from the end', () => {
    expect(nextFollowing(true, at(220), END)).toBe(false);
  });

  it('keeps following when a new line grew the list before it was scrolled to', () => {
    // Same position as before, but the end moved away: nothing was scrolled up.
    expect(nextFollowing(true, { scrollTop: END, scrollHeight: 560, clientHeight: 200 }, END)).toBe(true);
  });

  it('stays paused while the user moves around above the end', () => {
    expect(nextFollowing(false, at(100), 220)).toBe(false);
    expect(nextFollowing(false, at(180), 100)).toBe(false);
  });

  it('resumes once the user is back at the end', () => {
    expect(nextFollowing(false, at(END), 180)).toBe(true);
    expect(nextFollowing(false, at(END - 5), 180)).toBe(true);
  });

  it('always follows while the list does not scroll', () => {
    expect(nextFollowing(false, { scrollTop: 0, scrollHeight: 120, clientHeight: 120 }, 40)).toBe(true);
  });
});

describe('wheel', () => {
  it('scrolls the window while it can still move in that direction', () => {
    expect(canScrollBy(at(120), -100)).toBe(true);
    expect(canScrollBy(at(120), 100)).toBe(true);
    expect(canScrollBy(at(0), 100)).toBe(true);
    expect(canScrollBy(at(END), -100)).toBe(true);
  });

  it('cannot scroll past either end, so the wheel goes on to the transcript', () => {
    expect(canScrollBy(at(0), -100)).toBe(false);
    expect(canScrollBy(at(END), 100)).toBe(false);
    expect(canScrollBy(at(120), 0)).toBe(false);
    expect(canScrollBy({ scrollTop: 0, scrollHeight: 120, clientHeight: 120 }, 100)).toBe(false);
  });

  it('turns line and page distances into pixels', () => {
    expect(wheelDeltaPx(100, 0, 600)).toBe(100);
    expect(wheelDeltaPx(-3, 1, 600)).toBe(-60);
    expect(wheelDeltaPx(1, 2, 600)).toBe(600);
  });
});

describe('failed lines out of view', () => {
  it('sorts lines into above, visible and below', () => {
    const boxes = [
      { top: -120, height: 20 },
      { top: -18, height: 20 }, // 2px showing: counts as hidden
      { top: 40, height: 20 },
      { top: 190, height: 20 }, // 10px showing: visible
      { top: 198, height: 20 },
      { top: 260, height: 20 },
    ];
    expect(hiddenLines(boxes, 200)).toEqual({ above: [0, 1], below: [4, 5] });
  });

  it('labels the count', () => {
    expect(hiddenErrorsLabel(1, 'above')).toBe('1 error above');
    expect(hiddenErrorsLabel(3, 'below')).toBe('3 errors below');
  });
});

describe('activity window stylesheet contract', () => {
  it('caps the window in rows of the current text size, never in fixed pixels', async () => {
    const css = await readSource('../app.css');
    const rule = /\.iris-activity-window\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toContain(`max-height: calc(var(--iris-activity-rows, ${ACTIVITY_WINDOW_ROWS}) * (1.55em + 2px))`);
    expect(rule).toContain('overflow-y: auto');
    // A row of the cap is exactly one line.
    const line = /\.iris-activity-line\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(line).toContain('min-height: calc(1.55em + 2px)');
    const stream = /\.iris-activity\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(stream).toContain('line-height: 1.55');
    expect(stream).toContain('var(--iris-text-scale, 1)');
  });

  it('keeps the cap between nine and ten rows', () => {
    expect(ACTIVITY_WINDOW_ROWS).toBeGreaterThanOrEqual(9);
    expect(ACTIVITY_WINDOW_ROWS).toBeLessThanOrEqual(10);
  });

  it('reserves nothing and fades nothing until the window scrolls', async () => {
    const css = await readSource('../app.css');
    const base = /\.iris-activity-window\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(base).not.toContain('scrollbar-gutter');
    expect(base).not.toContain('mask-image');
    expect(base).not.toContain('margin');
    expect(css).toMatch(/\.iris-activity-window\[data-scrollable='true'\]\s*\{[^}]*mask-image/);
  });

  it('gives expanded details no scroller of their own inside the window', async () => {
    const css = await readSource('../app.css');
    const rule = /\.iris-activity-window \.iris-activity-pre\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toContain('max-height: none');
    expect(rule).toContain('overflow: visible');
  });
});
