import { describe, expect, it } from 'vitest';
import {
  COLLAPSED_GROUPS_LIMIT,
  MAIN_PANE_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  clampSidebarWidth,
  collapsedGroupId,
  parseCollapsedGroups,
  parseSidebarWidth,
  setCollapsedGroups,
  sidebarMaxWidthFor,
  toggleCollapsedGroup,
} from './sidebarLayout';

describe('sidebar width', () => {
  it('keeps a width that is inside the limits', () => {
    expect(clampSidebarWidth(300)).toBe(300);
    expect(clampSidebarWidth(SIDEBAR_MIN_WIDTH)).toBe(SIDEBAR_MIN_WIDTH);
    expect(clampSidebarWidth(SIDEBAR_MAX_WIDTH)).toBe(SIDEBAR_MAX_WIDTH);
  });

  it('clamps to the minimum and maximum', () => {
    expect(clampSidebarWidth(10)).toBe(SIDEBAR_MIN_WIDTH);
    expect(clampSidebarWidth(-500)).toBe(SIDEBAR_MIN_WIDTH);
    expect(clampSidebarWidth(5000)).toBe(SIDEBAR_MAX_WIDTH);
  });

  it('rounds to whole pixels', () => {
    expect(clampSidebarWidth(300.4)).toBe(300);
    expect(clampSidebarWidth(300.6)).toBe(301);
  });

  it('falls back to the default for values that are not finite numbers', () => {
    for (const bad of [undefined, null, 'wide', Number.NaN, Number.POSITIVE_INFINITY, {}]) {
      expect(clampSidebarWidth(bad)).toBe(SIDEBAR_DEFAULT_WIDTH);
    }
  });

  it('leaves room for the main pane in a narrow window', () => {
    const viewport = 800;
    expect(sidebarMaxWidthFor(viewport)).toBe(viewport - MAIN_PANE_MIN_WIDTH);
    expect(clampSidebarWidth(SIDEBAR_MAX_WIDTH, viewport)).toBe(viewport - MAIN_PANE_MIN_WIDTH);
    expect(clampSidebarWidth(300, viewport)).toBe(300);
  });

  it('leaves more room when the panes beside it need it', () => {
    expect(clampSidebarWidth(560, 1280, 800)).toBe(480);
    expect(clampSidebarWidth(320, 1280, 800)).toBe(320);
    expect(sidebarMaxWidthFor(2560, 800)).toBe(SIDEBAR_MAX_WIDTH);
  });

  it('never goes below the minimum, even in a very narrow window', () => {
    expect(sidebarMaxWidthFor(400)).toBe(SIDEBAR_MIN_WIDTH);
    expect(clampSidebarWidth(500, 400)).toBe(SIDEBAR_MIN_WIDTH);
  });

  it('ignores an unknown window width', () => {
    expect(sidebarMaxWidthFor(undefined)).toBe(SIDEBAR_MAX_WIDTH);
    expect(sidebarMaxWidthFor(0)).toBe(SIDEBAR_MAX_WIDTH);
    expect(sidebarMaxWidthFor(Number.NaN)).toBe(SIDEBAR_MAX_WIDTH);
  });

  it('reads a saved width without depending on the window', () => {
    expect(parseSidebarWidth(412)).toBe(412);
    expect(parseSidebarWidth(undefined)).toBe(SIDEBAR_DEFAULT_WIDTH);
    expect(parseSidebarWidth(99_999)).toBe(SIDEBAR_MAX_WIDTH);
    expect(parseSidebarWidth(1)).toBe(SIDEBAR_MIN_WIDTH);
  });
});

describe('collapsed groups', () => {
  it('scopes a group identifier to its grouping mode', () => {
    expect(collapsedGroupId('project', 'demo-app')).toBe('project:demo-app');
    expect(collapsedGroupId('agent', 'demo-app')).not.toBe(collapsedGroupId('project', 'demo-app'));
  });

  it('toggles a group without changing the input list', () => {
    const start = ['project:demo-app'];
    const collapsed = toggleCollapsedGroup(start, 'project:docs-site');
    expect(collapsed).toEqual(['project:demo-app', 'project:docs-site']);
    expect(toggleCollapsedGroup(collapsed, 'project:demo-app')).toEqual(['project:docs-site']);
    expect(start).toEqual(['project:demo-app']);
  });

  it('collapses or expands several groups in one step', () => {
    const start = ['section:pinned', 'project:demo-app'];
    const all = ['project:demo-app', 'project:docs-site'];

    expect(setCollapsedGroups(start, all, true)).toEqual([
      'section:pinned',
      'project:demo-app',
      'project:docs-site',
    ]);
    expect(setCollapsedGroups(start, all, false)).toEqual(['section:pinned']);
    expect(start).toEqual(['section:pinned', 'project:demo-app']);
  });

  it('reads a saved list, dropping duplicates and malformed entries', () => {
    expect(parseCollapsedGroups(['project:demo-app', 'project:demo-app', '', 7, null])).toEqual([
      'project:demo-app',
    ]);
    expect(parseCollapsedGroups(undefined)).toEqual([]);
    expect(parseCollapsedGroups('project:demo-app')).toEqual([]);
  });

  it('keeps only the most recent entries once the limit is reached', () => {
    let collapsed: string[] = [];
    for (let i = 0; i < COLLAPSED_GROUPS_LIMIT + 5; i += 1) {
      collapsed = toggleCollapsedGroup(collapsed, `project:demo-${i}`);
    }
    expect(collapsed).toHaveLength(COLLAPSED_GROUPS_LIMIT);
    expect(collapsed[0]).toBe('project:demo-5');
    expect(collapsed.at(-1)).toBe(`project:demo-${COLLAPSED_GROUPS_LIMIT + 4}`);
  });
});
