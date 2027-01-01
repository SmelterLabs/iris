import { describe, expect, it } from 'vitest';
import {
  APP_TEXT_SIZE_STORAGE_KEY,
  FOLLOW_BOTTOM_GAP_PX,
  TEXT_SCALE_PROPERTY,
  TEXT_ZOOM_DEFAULT,
  TEXT_ZOOM_MAX,
  TEXT_ZOOM_MIN,
  TEXT_ZOOM_STEP,
  WHEEL_IDLE_RESET_MS,
  WHEEL_MIN_STEP_INTERVAL_MS,
  applyAppTextSize,
  applyTextZoomAction,
  clampTextZoom,
  createRegionTracker,
  createWheelZoomAccumulator,
  formatTextZoom,
  isNearScrollEnd,
  parseTextZoom,
  parseTextZoomLevels,
  pickScrollAnchor,
  rememberedAppTextSize,
  resolveTextZoom,
  scrollAnchorDelta,
  stepTextZoom,
  textScaleStyle,
  textZoomIndicatorLabel,
  textZoomKey,
  wheelDeltaPixels,
  zoomRegionOf,
  type RegionLookupTarget,
  type ZoomRegion,
} from './textZoom';

interface NodeFsLike {
  readFileSync: (path: URL, encoding: 'utf8') => string;
}

async function readSource(relativePath: string): Promise<string> {
  const fsModuleId = 'node:fs';
  const fs = (await import(/* @vite-ignore */ fsModuleId)) as NodeFsLike;
  return fs.readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

/** A stand-in for an element inside (or outside) a region root. */
function elementIn(region: string | null): RegionLookupTarget {
  return {
    closest: (selector) =>
      region !== null && selector === '[data-zoom-region]' ? { getAttribute: () => region } : null,
  };
}

describe('limits and steps', () => {
  it('uses 10 percent steps between 70 and 200 around a default of 100', () => {
    expect(TEXT_ZOOM_STEP).toBe(10);
    expect(TEXT_ZOOM_MIN).toBe(70);
    expect(TEXT_ZOOM_MAX).toBe(200);
    expect(TEXT_ZOOM_DEFAULT).toBe(100);
  });

  it('steps up and down by one step', () => {
    expect(stepTextZoom(100, 1)).toBe(110);
    expect(stepTextZoom(100, -1)).toBe(90);
    expect(stepTextZoom(100, 3)).toBe(130);
  });

  it('stops at the limits instead of passing them', () => {
    expect(stepTextZoom(200, 1)).toBe(200);
    expect(stepTextZoom(190, 5)).toBe(200);
    expect(stepTextZoom(70, -1)).toBe(70);
    expect(stepTextZoom(80, -4)).toBe(70);
  });

  it('walks the whole range one notch at a time and back', () => {
    let size = TEXT_ZOOM_MIN;
    const seen = [size];
    while (size < TEXT_ZOOM_MAX) {
      size = stepTextZoom(size, 1);
      seen.push(size);
    }
    expect(seen).toEqual([70, 80, 90, 100, 110, 120, 130, 140, 150, 160, 170, 180, 190, 200]);
    for (let i = 0; i < seen.length - 1; i += 1) size = stepTextZoom(size, -1);
    expect(size).toBe(TEXT_ZOOM_MIN);
  });

  it('clamps and snaps arbitrary numbers to a whole step', () => {
    expect(clampTextZoom(104)).toBe(100);
    expect(clampTextZoom(106)).toBe(110);
    expect(clampTextZoom(5)).toBe(70);
    expect(clampTextZoom(999)).toBe(200);
  });
});

describe('stored values', () => {
  it('reads a saved size and repairs one that is out of range', () => {
    expect(parseTextZoom(130)).toBe(130);
    expect(parseTextZoom(40)).toBe(70);
    expect(parseTextZoom(450)).toBe(200);
    expect(parseTextZoom(123)).toBe(120);
  });

  it('falls back to 100 for anything that is not a finite number', () => {
    for (const raw of [undefined, null, '120', Number.NaN, Number.POSITIVE_INFINITY, {}, []]) {
      expect(parseTextZoom(raw)).toBe(TEXT_ZOOM_DEFAULT);
    }
  });

  it('reads all three sizes from the ui section, each with its own fallback', () => {
    expect(parseTextZoomLevels({ chatTextSize: 120, sidebarTextSize: 80, appTextSize: 150 })).toEqual({
      chatTextSize: 120,
      sidebarTextSize: 80,
      appTextSize: 150,
    });
    // A config file written before the setting existed has none of the keys.
    expect(parseTextZoomLevels({})).toEqual({ chatTextSize: 100, sidebarTextSize: 100, appTextSize: 100 });
    expect(parseTextZoomLevels({ sidebarTextSize: 150 })).toEqual({
      chatTextSize: 100,
      sidebarTextSize: 150,
      appTextSize: 100,
    });
  });

  it('survives being written to JSON and read back', () => {
    const saved = applyTextZoomAction(
      applyTextZoomAction(
        applyTextZoomAction(parseTextZoomLevels({}), 'chat', { kind: 'step', steps: 4 }),
        'sidebar',
        { kind: 'step', steps: -2 },
      ),
      'app',
      { kind: 'step', steps: 5 },
    );
    const reloaded = parseTextZoomLevels(JSON.parse(JSON.stringify({ density: 'compact', ...saved })));
    expect(reloaded).toEqual({ chatTextSize: 140, sidebarTextSize: 80, appTextSize: 150 });
  });

  it('names the config field of each region', () => {
    expect(textZoomKey('chat')).toBe('chatTextSize');
    expect(textZoomKey('sidebar')).toBe('sidebarTextSize');
    expect(textZoomKey('app')).toBe('appTextSize');
  });
});

describe('actions', () => {
  it('resolves step, set and reset', () => {
    expect(resolveTextZoom(100, { kind: 'step', steps: 1 })).toBe(110);
    expect(resolveTextZoom(100, { kind: 'set', percent: 160 })).toBe(160);
    expect(resolveTextZoom(100, { kind: 'set', percent: 1000 })).toBe(200);
    expect(resolveTextZoom(170, { kind: 'reset' })).toBe(100);
    expect(resolveTextZoom(70, { kind: 'reset' })).toBe(100);
  });

  it('changes only the region that was asked for', () => {
    const start = { chatTextSize: 100, sidebarTextSize: 100, appTextSize: 100 };
    const chatUp = applyTextZoomAction(start, 'chat', { kind: 'step', steps: 2 });
    expect(chatUp).toEqual({ chatTextSize: 120, sidebarTextSize: 100, appTextSize: 100 });
    const sidebarDown = applyTextZoomAction(chatUp, 'sidebar', { kind: 'step', steps: -1 });
    expect(sidebarDown).toEqual({ chatTextSize: 120, sidebarTextSize: 90, appTextSize: 100 });
    const appUp = applyTextZoomAction(sidebarDown, 'app', { kind: 'step', steps: 5 });
    expect(appUp).toEqual({ chatTextSize: 120, sidebarTextSize: 90, appTextSize: 150 });
    expect(start).toEqual({ chatTextSize: 100, sidebarTextSize: 100, appTextSize: 100 });
  });

  it('resets one region to 100 and leaves the others where they were', () => {
    const levels = { chatTextSize: 180, sidebarTextSize: 70, appTextSize: 150 };
    expect(applyTextZoomAction(levels, 'chat', { kind: 'reset' })).toEqual({
      chatTextSize: 100,
      sidebarTextSize: 70,
      appTextSize: 150,
    });
    expect(applyTextZoomAction(levels, 'sidebar', { kind: 'reset' })).toEqual({
      chatTextSize: 180,
      sidebarTextSize: 100,
      appTextSize: 150,
    });
    expect(applyTextZoomAction(levels, 'app', { kind: 'reset' })).toEqual({
      chatTextSize: 180,
      sidebarTextSize: 70,
      appTextSize: 100,
    });
  });
});

describe('labels and CSS', () => {
  it('formats a size and the indicator text', () => {
    expect(formatTextZoom(110)).toBe('110%');
    expect(textZoomIndicatorLabel('chat', 110)).toBe('Chat 110%');
    expect(textZoomIndicatorLabel('sidebar', 70)).toBe('Sidebar 70%');
    expect(textZoomIndicatorLabel('app', 150)).toBe('App 150%');
  });

  it('hands the scale to CSS as a unitless factor', () => {
    expect(textScaleStyle(100)).toBe('--iris-text-scale: 1;');
    expect(textScaleStyle(110)).toBe('--iris-text-scale: 1.1;');
    expect(textScaleStyle(70)).toBe('--iris-text-scale: 0.7;');
    expect(textScaleStyle(200)).toBe('--iris-text-scale: 2;');
    expect(textScaleStyle(5000)).toBe('--iris-text-scale: 2;');
  });

  it('is consumed by the stylesheet through the same property', async () => {
    const css = await readSource('../app.css');
    const rule = css.slice(css.indexOf('.iris-text-scale {'));
    const body = rule.slice(0, rule.indexOf('}'));
    expect(body).toContain(`--spacing: calc(0.25rem * var(${TEXT_SCALE_PROPERTY}, 1))`);
    expect(body).toContain(`--text-xs: calc(0.75rem * var(${TEXT_SCALE_PROPERTY}, 1))`);
    expect(body).toContain(`font-size: calc(1rem * var(${TEXT_SCALE_PROPERTY}, 1))`);
  });

  it('never zooms the page: the transcript and composer limits and gutters stay outside the scale', async () => {
    const css = await readSource('../app.css');
    expect(css).not.toMatch(/^\s*zoom\s*:/m);
    expect(css).toContain('--iris-chat-gutter: 1.25rem;');
    expect(css).toContain('max-width: var(--iris-chat-max-width, 48rem);');
    expect(/--iris-message-width:[^;]*;/.exec(css)?.[0]).not.toContain('text-scale');
  });
});

describe('region targeting', () => {
  it('finds the region an element lies in', () => {
    expect(zoomRegionOf(elementIn('chat'))).toBe('chat');
    expect(zoomRegionOf(elementIn('sidebar'))).toBe('sidebar');
    expect(zoomRegionOf(elementIn('app'))).toBe('app');
  });

  it('answers null outside every known region', () => {
    expect(zoomRegionOf(elementIn(null))).toBeNull();
    expect(zoomRegionOf(elementIn('settings'))).toBeNull();
    expect(zoomRegionOf(null)).toBeNull();
    expect(zoomRegionOf(undefined)).toBeNull();
    // A wheel event can target the document or the window, which have no `closest`.
    expect(zoomRegionOf({})).toBeNull();
  });

  it('remembers the region last pointed at or focused, including app, and keeps it elsewhere', () => {
    const tracker = createRegionTracker();
    expect(tracker.region).toBe('chat');
    tracker.note(elementIn('sidebar'));
    expect(tracker.region).toBe('sidebar');
    tracker.note(elementIn('app'));
    expect(tracker.region).toBe('app');
    tracker.note(elementIn(null));
    expect(tracker.region).toBe('app');
    tracker.note(elementIn('chat'));
    expect(tracker.region).toBe('chat');
  });
});

describe('startup app text size before first paint', () => {
  it('applies the remembered app text size in index.html before body renders', async () => {
    const html = await readSource('../../index.html');
    expect(html).toContain(APP_TEXT_SIZE_STORAGE_KEY);
    expect(html).toContain(TEXT_SCALE_PROPERTY);
    expect(html).toContain('<body class="iris-text-scale antialiased" data-zoom-region="app">');
    // Applying in <head> sets --iris-text-scale on <html> while <body> scales via .iris-text-scale.
    expect(html.indexOf(APP_TEXT_SIZE_STORAGE_KEY)).toBeLessThan(html.indexOf('<body'));
  });

  it('persists and clears the startup cache without throwing in non-DOM environments', () => {
    const store = new Map<string, string>();
    const prevStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      },
    });
    try {
      expect(rememberedAppTextSize()).toBe(100);
      applyAppTextSize(150);
      expect(store.get(APP_TEXT_SIZE_STORAGE_KEY)).toBe('150');
      expect(rememberedAppTextSize()).toBe(150);
      applyAppTextSize(100);
      expect(store.has(APP_TEXT_SIZE_STORAGE_KEY)).toBe(false);
      expect(rememberedAppTextSize()).toBe(100);
      store.set(APP_TEXT_SIZE_STORAGE_KEY, 'not-a-number');
      expect(rememberedAppTextSize()).toBe(100);
      store.set(APP_TEXT_SIZE_STORAGE_KEY, '240');
      expect(rememberedAppTextSize()).toBe(200);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevStorage });
    }
  });
});

describe('wheel accumulation', () => {
  /** Feed events to one accumulator; returns the steps each one produced. */
  function feed(
    events: Array<{ deltaY: number; at: number; region?: ZoomRegion; deltaMode?: number }>,
  ): number[] {
    const acc = createWheelZoomAccumulator();
    return events.map((e) =>
      acc.push(e.region ?? 'chat', { deltaY: e.deltaY, deltaMode: e.deltaMode, timeStamp: e.at }),
    );
  }

  it('makes one step per notch of a stepped wheel: up enlarges, down shrinks', () => {
    expect(feed([{ deltaY: -100, at: 0 }])).toEqual([1]);
    expect(feed([{ deltaY: 100, at: 0 }])).toEqual([-1]);
    expect(
      feed([
        { deltaY: -100, at: 0 },
        { deltaY: -100, at: 120 },
        { deltaY: -100, at: 240 },
      ]),
    ).toEqual([1, 1, 1]);
  });

  it('counts a notch that reports fewer pixels on a scaled display as one step', () => {
    expect(feed([{ deltaY: -80, at: 0 }])).toEqual([1]);
    expect(feed([{ deltaY: 66.67, at: 0 }])).toEqual([-1]);
    expect(feed([{ deltaY: -50, at: 0 }])).toEqual([1]);
  });

  it('never makes more than one step for a single event, however large', () => {
    expect(feed([{ deltaY: -720, at: 0 }])).toEqual([1]);
  });

  it('adds up the small events of a pinch or high-resolution wheel', () => {
    const pinch = Array.from({ length: 30 }, (_, i) => ({ deltaY: -5, at: i * 16 }));
    const steps = feed(pinch);
    // 150 pixels in all: one step, made when the total first reaches a notch.
    expect(steps.reduce((a, b) => a + b, 0)).toBe(1);
    expect(steps.indexOf(1)).toBe(19);
  });

  it('does not let one long gesture jump many steps at once', () => {
    // 60 events of 12 pixels, one per frame: 720 pixels within a second.
    const steps = feed(Array.from({ length: 60 }, (_, i) => ({ deltaY: 12, at: i * 16 })));
    expect(steps.every((s) => s === 0 || s === -1)).toBe(true);
    expect(steps.reduce((a, b) => a + b, 0)).toBe(-6);
  });

  it('spaces steps out when large events arrive faster than a hand can turn a wheel', () => {
    const steps = feed(Array.from({ length: 10 }, (_, i) => ({ deltaY: -100, at: i * 10 })));
    const stepTimes = steps.flatMap((s, i) => (s ? [i * 10] : []));
    expect(stepTimes.length).toBeGreaterThan(0);
    for (let i = 1; i < stepTimes.length; i += 1) {
      expect(stepTimes[i] - stepTimes[i - 1]).toBeGreaterThanOrEqual(WHEEL_MIN_STEP_INTERVAL_MS);
    }
    expect(stepTimes.length).toBeLessThanOrEqual(2);
  });

  it('drops what was accumulated when the direction reverses', () => {
    expect(
      feed([
        { deltaY: -45, at: 0 },
        { deltaY: -45, at: 16 },
        { deltaY: 30, at: 32 },
        { deltaY: 30, at: 48 },
        { deltaY: 30, at: 64 },
      ]),
    ).toEqual([0, 0, 0, 0, 0]);
  });

  it('drops what was accumulated after a pause', () => {
    expect(
      feed([
        { deltaY: -45, at: 0 },
        { deltaY: -45, at: 16 },
        { deltaY: -45, at: 16 + WHEEL_IDLE_RESET_MS + 1 },
      ]),
    ).toEqual([0, 0, 0]);
  });

  it('drops what was accumulated when the pointer moves to the other region', () => {
    expect(
      feed([
        { deltaY: -45, at: 0, region: 'chat' },
        { deltaY: -45, at: 16, region: 'chat' },
        { deltaY: -45, at: 32, region: 'sidebar' },
      ]),
    ).toEqual([0, 0, 0]);
  });

  it('ignores events with no vertical movement', () => {
    expect(feed([{ deltaY: 0, at: 0 }, { deltaY: Number.NaN, at: 16 }])).toEqual([0, 0]);
  });

  it('converts line and page deltas to pixels', () => {
    expect(wheelDeltaPixels({ deltaY: -3, deltaMode: 1 })).toBe(-120);
    expect(wheelDeltaPixels({ deltaY: 1, deltaMode: 2 })).toBe(800);
    expect(wheelDeltaPixels({ deltaY: 42, deltaMode: 0 })).toBe(42);
    expect(feed([{ deltaY: -3, deltaMode: 1, at: 0 }])).toEqual([1]);
  });

  it('starts over after reset()', () => {
    const acc = createWheelZoomAccumulator();
    expect(acc.push('chat', { deltaY: -45, timeStamp: 0 })).toBe(0);
    expect(acc.push('chat', { deltaY: -45, timeStamp: 16 })).toBe(0);
    acc.reset();
    expect(acc.push('chat', { deltaY: -45, timeStamp: 32 })).toBe(0);
  });
});

describe('reading position', () => {
  it('anchors on the block the top edge cuts through', () => {
    // Three blocks of 200px; the scroller is scrolled 250px down.
    const anchor = pickScrollAnchor([
      { top: -250, height: 200 },
      { top: -50, height: 200 },
      { top: 150, height: 200 },
    ]);
    expect(anchor).toEqual({ index: 1, ratio: 0.25, offset: 0 });
  });

  it('keeps that point in place when every block grows', () => {
    const anchor = pickScrollAnchor([
      { top: -250, height: 200 },
      { top: -50, height: 200 },
    ]);
    // At 150 percent each block is 300px tall; nothing has been scrolled yet.
    const delta = scrollAnchorDelta(anchor!, { top: 300 - 250, height: 300 });
    // The same quarter of block 1 is back on the top edge: 300 + 75 = 375 scrolled.
    expect(250 + delta).toBe(375);
  });

  it('keeps that point in place when every block shrinks', () => {
    const anchor = pickScrollAnchor([
      { top: -250, height: 200 },
      { top: -50, height: 200 },
    ]);
    const delta = scrollAnchorDelta(anchor!, { top: 100 - 250, height: 100 });
    expect(250 + delta).toBe(125);
  });

  it('does not move a scroller that is at its start', () => {
    const anchor = pickScrollAnchor([
      { top: 16, height: 200 },
      { top: 216, height: 200 },
    ]);
    expect(anchor).toEqual({ index: 0, ratio: 0, offset: 16 });
    expect(scrollAnchorDelta(anchor!, { top: 16, height: 300 })).toBe(0);
  });

  it('skips empty blocks and answers null when there is nothing to anchor on', () => {
    expect(pickScrollAnchor([])).toBeNull();
    expect(pickScrollAnchor([{ top: -300, height: 200 }])).toBeNull();
    expect(
      pickScrollAnchor([
        { top: 0, height: 0 },
        { top: 0, height: 120 },
      ]),
    ).toEqual({ index: 1, ratio: 0, offset: 0 });
  });

  it('treats a transcript near its end as following new content', () => {
    expect(isNearScrollEnd(2000, 1400, 600)).toBe(true);
    expect(isNearScrollEnd(2000, 1400 - FOLLOW_BOTTOM_GAP_PX + 1, 600)).toBe(true);
    expect(isNearScrollEnd(2000, 1400 - FOLLOW_BOTTOM_GAP_PX, 600)).toBe(false);
    expect(isNearScrollEnd(2000, 0, 600)).toBe(false);
  });
});
