import { describe, expect, it } from 'vitest';
import {
  RIGHT_RAIL_DEFAULT_TAB,
  RIGHT_RAIL_DEFAULT_WIDTH,
  RIGHT_RAIL_LABELS_MIN_WIDTH,
  RIGHT_RAIL_MAX_WIDTH,
  RIGHT_RAIL_MIN_WIDTH,
  RIGHT_RAIL_TABS,
  adjacentRightRailTab,
  clampRightRailWidth,
  nextRightRailPreset,
  parseRightRailOpen,
  parseRightRailTab,
  parseRightRailWidth,
  rightRailIsOverlay,
  rightRailMaxWidthFor,
  rightRailPresetWidth,
  rightRailShowsLabels,
  rightRailTab,
} from './rightRail';
import { RIGHT_RAIL_TAB_BODIES } from './rightRailTabs';
import { MAIN_PANE_MIN_WIDTH } from './sidebarLayout';

describe('right rail tabs', () => {
  it('lists the seven tabs in display order', () => {
    expect(RIGHT_RAIL_TABS.map((tab) => tab.id)).toEqual([
      'artifacts',
      'files',
      'terminal',
      'web',
      'browser',
      'changes',
      'agents',
    ]);
    for (const tab of RIGHT_RAIL_TABS) {
      expect(tab.label.trim()).not.toBe('');
      expect(tab.emptyText.trim()).not.toBe('');
    }
  });

  it('reads a saved tab and falls back to the default for anything unknown', () => {
    expect(RIGHT_RAIL_DEFAULT_TAB).toBe('artifacts');
    for (const tab of RIGHT_RAIL_TABS) expect(parseRightRailTab(tab.id)).toBe(tab.id);
    for (const bad of [undefined, null, '', 'inspector', 'Files', 3, {}]) {
      expect(parseRightRailTab(bad)).toBe('artifacts');
    }
  });

  it('finds a tab by id', () => {
    expect(rightRailTab('terminal').label).toBe('Terminal');
    expect(rightRailTab('agents').label).toBe('Agents');
  });

  it('steps to the neighbouring tab and wraps at both ends', () => {
    expect(adjacentRightRailTab('artifacts', 1)).toBe('files');
    expect(adjacentRightRailTab('files', -1)).toBe('artifacts');
    expect(adjacentRightRailTab('changes', 1)).toBe('agents');
    expect(adjacentRightRailTab('agents', 1)).toBe('artifacts');
    expect(adjacentRightRailTab('artifacts', -1)).toBe('agents');
  });

  it('keeps the Browser tab and the Sandbox tab apart', () => {
    // The Sandbox tab came first and keeps the id `browser`; the built-in browser is `web`.
    expect(rightRailTab('web').label).toBe('Browser');
    expect(rightRailTab('browser').label).toBe('Sandbox');
    expect(parseRightRailTab('web')).toBe('web');
    expect(adjacentRightRailTab('terminal', 1)).toBe('web');
    expect(adjacentRightRailTab('web', 1)).toBe('browser');
    expect(Object.keys(RIGHT_RAIL_TAB_BODIES)).toContain('web');
    expect(RIGHT_RAIL_TAB_BODIES.web).not.toBe(RIGHT_RAIL_TAB_BODIES.browser);
  });

  it('registers bodies only for known tabs', () => {
    const ids = new Set<string>(RIGHT_RAIL_TABS.map((tab) => tab.id));
    for (const id of Object.keys(RIGHT_RAIL_TAB_BODIES)) expect(ids.has(id)).toBe(true);
  });
});

describe('right rail open state', () => {
  it('is closed unless the saved value is exactly true', () => {
    expect(parseRightRailOpen(true)).toBe(true);
    for (const closed of [false, undefined, null, 'true', 1, {}]) {
      expect(parseRightRailOpen(closed)).toBe(false);
    }
  });
});

describe('right rail width', () => {
  it('has the documented limits', () => {
    expect(RIGHT_RAIL_DEFAULT_WIDTH).toBe(420);
    expect(RIGHT_RAIL_MIN_WIDTH).toBe(320);
    expect(RIGHT_RAIL_MAX_WIDTH).toBe(900);
  });

  it('keeps a width that is inside the limits', () => {
    expect(clampRightRailWidth(500)).toBe(500);
    expect(clampRightRailWidth(RIGHT_RAIL_MIN_WIDTH)).toBe(RIGHT_RAIL_MIN_WIDTH);
    expect(clampRightRailWidth(RIGHT_RAIL_MAX_WIDTH)).toBe(RIGHT_RAIL_MAX_WIDTH);
  });

  it('clamps to the minimum and maximum', () => {
    expect(clampRightRailWidth(10)).toBe(RIGHT_RAIL_MIN_WIDTH);
    expect(clampRightRailWidth(-500)).toBe(RIGHT_RAIL_MIN_WIDTH);
    expect(clampRightRailWidth(5000)).toBe(RIGHT_RAIL_MAX_WIDTH);
  });

  it('rounds to whole pixels', () => {
    expect(clampRightRailWidth(500.4)).toBe(500);
    expect(clampRightRailWidth(500.6)).toBe(501);
  });

  it('falls back to the default for values that are not finite numbers', () => {
    for (const bad of [undefined, null, 'wide', Number.NaN, Number.POSITIVE_INFINITY, {}]) {
      expect(clampRightRailWidth(bad)).toBe(RIGHT_RAIL_DEFAULT_WIDTH);
      expect(parseRightRailWidth(bad)).toBe(RIGHT_RAIL_DEFAULT_WIDTH);
    }
  });

  it('reads a saved width against the fixed limits only', () => {
    expect(parseRightRailWidth(640)).toBe(640);
    expect(parseRightRailWidth(100)).toBe(RIGHT_RAIL_MIN_WIDTH);
    expect(parseRightRailWidth(4000)).toBe(RIGHT_RAIL_MAX_WIDTH);
  });

  it('leaves room for the main pane and the reserved panes in the window', () => {
    expect(rightRailMaxWidthFor(1600)).toBe(RIGHT_RAIL_MAX_WIDTH);
    expect(rightRailMaxWidthFor(1200)).toBe(1200 - MAIN_PANE_MIN_WIDTH);
    expect(rightRailMaxWidthFor(1200, 320)).toBe(1200 - 320 - MAIN_PANE_MIN_WIDTH);
    expect(clampRightRailWidth(800, 1200, 320)).toBe(520);
  });

  it('never goes below the minimum, even in a window that is too small', () => {
    expect(rightRailMaxWidthFor(700, 320)).toBe(RIGHT_RAIL_MIN_WIDTH);
    expect(clampRightRailWidth(800, 700, 320)).toBe(RIGHT_RAIL_MIN_WIDTH);
  });

  it('ignores a window or reserved width that is not usable', () => {
    for (const bad of [undefined, null, 0, -1, Number.NaN]) {
      expect(rightRailMaxWidthFor(bad)).toBe(RIGHT_RAIL_MAX_WIDTH);
    }
    expect(rightRailMaxWidthFor(1200, Number.NaN)).toBe(1200 - MAIN_PANE_MIN_WIDTH);
    expect(rightRailMaxWidthFor(1200, -50)).toBe(1200 - MAIN_PANE_MIN_WIDTH);
  });
});

describe('right rail width presets', () => {
  it('gives Normal the default width and Wide half the window', () => {
    expect(rightRailPresetWidth('normal', 1600)).toBe(RIGHT_RAIL_DEFAULT_WIDTH);
    expect(rightRailPresetWidth('wide', 1600)).toBe(800);
    expect(rightRailPresetWidth('wide', 1601)).toBe(801);
  });

  it('asks for the widest rail when the window size is unknown', () => {
    expect(rightRailPresetWidth('wide')).toBe(RIGHT_RAIL_MAX_WIDTH);
    expect(rightRailPresetWidth('wide', 0)).toBe(RIGHT_RAIL_MAX_WIDTH);
  });

  it('offers Wide from a narrower rail and Normal once the rail is that wide', () => {
    expect(nextRightRailPreset(420, 1600)).toBe('wide');
    expect(nextRightRailPreset(640, 1600)).toBe('wide');
    expect(nextRightRailPreset(800, 1600)).toBe('normal');
    expect(nextRightRailPreset(900, 1600)).toBe('normal');
  });

  it('measures Wide after clamping, so the button still switches back in a tight window', () => {
    // Half of 2400 is 1200, which the fixed maximum cuts to 900.
    expect(nextRightRailPreset(900, 2400)).toBe('normal');
    // Half of 1400 is 700, but a 320px sidebar leaves 720: Wide is 700 here.
    expect(nextRightRailPreset(700, 1400, 320)).toBe('normal');
    // Half of 1200 is 600, but only 520 are free: Wide is 520 here.
    expect(nextRightRailPreset(520, 1200, 320)).toBe('normal');
    expect(nextRightRailPreset(420, 1200, 320)).toBe('wide');
  });
});

describe('right rail in a narrow window', () => {
  it('covers the workspace below 768 pixels and docks from there up', () => {
    expect(rightRailIsOverlay(390)).toBe(true);
    expect(rightRailIsOverlay(767)).toBe(true);
    expect(rightRailIsOverlay(768)).toBe(false);
    expect(rightRailIsOverlay(1600)).toBe(false);
  });

  it('docks while the window size is unknown', () => {
    for (const unknown of [undefined, null, 0, Number.NaN]) {
      expect(rightRailIsOverlay(unknown)).toBe(false);
    }
  });
});

describe('right rail tab labels', () => {
  it('shows labels from the threshold up and icons only below it', () => {
    expect(rightRailShowsLabels(RIGHT_RAIL_LABELS_MIN_WIDTH)).toBe(true);
    expect(rightRailShowsLabels(RIGHT_RAIL_MAX_WIDTH)).toBe(true);
    expect(rightRailShowsLabels(RIGHT_RAIL_LABELS_MIN_WIDTH - 1)).toBe(false);
    expect(rightRailShowsLabels(RIGHT_RAIL_MIN_WIDTH)).toBe(false);
    // Six labels do not fit at the default width.
    expect(RIGHT_RAIL_LABELS_MIN_WIDTH).toBeGreaterThan(RIGHT_RAIL_DEFAULT_WIDTH);
    expect(rightRailShowsLabels(RIGHT_RAIL_DEFAULT_WIDTH)).toBe(false);
  });
});
