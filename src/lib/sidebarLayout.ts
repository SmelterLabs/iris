/**
 * Sidebar pane geometry and remembered collapse state.
 *
 * Plain TypeScript with no Svelte or DOM dependency so it can be unit tested. The values
 * handled here are stored in the `ui` section of the user config file.
 */

export const SIDEBAR_DEFAULT_WIDTH = 320;
export const SIDEBAR_MIN_WIDTH = 240;
export const SIDEBAR_MAX_WIDTH = 560;
/** Width always left for the main pane, whatever the saved sidebar width is. */
export const MAIN_PANE_MIN_WIDTH = 360;
/** Pixels moved by one arrow-key press on the resize handle. */
export const SIDEBAR_KEYBOARD_STEP = 16;
/** Upper bound on remembered collapsed groups, so the config file cannot grow forever. */
export const COLLAPSED_GROUPS_LIMIT = 200;

/**
 * Largest sidebar width a window of `viewportWidth` allows. Never below the minimum
 * width, so a very narrow window still shows a usable sidebar.
 */
export function sidebarMaxWidthFor(viewportWidth?: number | null): number {
  if (typeof viewportWidth !== 'number' || !Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return SIDEBAR_MAX_WIDTH;
  }
  return Math.max(
    SIDEBAR_MIN_WIDTH,
    Math.min(SIDEBAR_MAX_WIDTH, Math.floor(viewportWidth) - MAIN_PANE_MIN_WIDTH),
  );
}

/**
 * Clamp a requested width to whole pixels between the minimum and the maximum allowed
 * for the window. Anything that is not a finite number becomes the default width.
 */
export function clampSidebarWidth(width: unknown, viewportWidth?: number | null): number {
  const requested =
    typeof width === 'number' && Number.isFinite(width) ? Math.round(width) : SIDEBAR_DEFAULT_WIDTH;
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(sidebarMaxWidthFor(viewportWidth), requested));
}

/** Read a saved width: clamped to the fixed limits, independent of the current window. */
export function parseSidebarWidth(raw: unknown): number {
  return clampSidebarWidth(raw);
}

/**
 * Identifier under which a group's collapsed state is remembered. It includes the
 * grouping mode, so collapsing a project does not collapse an agent of the same name.
 */
export function collapsedGroupId(groupBy: string, groupKey: string): string {
  return `${groupBy}:${groupKey}`;
}

/** Read a saved list of collapsed group identifiers, dropping anything malformed. */
export function parseCollapsedGroups(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) seen.add(item);
  }
  return [...seen].slice(-COLLAPSED_GROUPS_LIMIT);
}

/** Collapse or expand several groups in one step ("Collapse all"). Returns a new list. */
export function setCollapsedGroups(
  collapsed: readonly string[],
  ids: readonly string[],
  collapse: boolean,
): string[] {
  const target = new Set(ids);
  const kept = collapsed.filter((item) => !target.has(item));
  return collapse ? [...kept, ...target].slice(-COLLAPSED_GROUPS_LIMIT) : kept;
}

/** Collapse an expanded group or expand a collapsed one. Returns a new list. */
export function toggleCollapsedGroup(collapsed: readonly string[], id: string): string[] {
  if (collapsed.includes(id)) return collapsed.filter((item) => item !== id);
  return [...collapsed, id].slice(-COLLAPSED_GROUPS_LIMIT);
}
