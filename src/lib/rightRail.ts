/**
 * Right rail: the panel on the right of the chat that holds the workspace tabs.
 *
 * This module holds its tabs, its geometry and how its saved state is read. Plain
 * TypeScript with no Svelte or DOM dependency so it can be unit tested. The values handled
 * here are stored in the `ui` section of the user config file (`rightRailOpen`,
 * `rightRailWidth`, `rightRailTab`).
 */
import type { RightRailTabId } from './types';

export type { RightRailTabId };

export interface RightRailTab {
  id: RightRailTabId;
  /** Short name on the tab strip. */
  label: string;
  /** What the tab is for, shown while it has nothing to show. */
  emptyText: string;
}

/** The tabs of the rail, in display order. */
export const RIGHT_RAIL_TABS: readonly RightRailTab[] = [
  {
    id: 'environment',
    label: 'Environment',
    emptyText: 'Gateway status, project docs, context usage, skills, files and tasks for this session.',
  },
  {
    id: 'artifacts',
    label: 'Artifacts',
    emptyText: 'Documents, pages and images from a session will open here.',
  },
  {
    id: 'files',
    label: 'Files',
    emptyText: "The files of the session's project folder will be listed here.",
  },
  {
    id: 'terminal',
    label: 'Terminal',
    emptyText: "A terminal in the session's project folder will run here.",
  },
  {
    // The built-in browser. `browser` is the id of the Sandbox tab, which came first.
    id: 'web',
    label: 'Browser',
    emptyText: 'A web page you open will be shown here, with its own sign-ins.',
  },
  {
    id: 'browser',
    label: 'Sandbox',
    emptyText: 'A browser sandbox you connect will be shown here.',
  },
  {
    id: 'changes',
    label: 'Changes',
    emptyText: "The files a session changed, and the project's notes, will be shown here.",
  },
  {
    id: 'agents',
    label: 'Agents',
    emptyText: 'Inspect this chat’s sub-agents and follow background tasks.',
  },
];

export const RIGHT_RAIL_DEFAULT_TAB: RightRailTabId = 'artifacts';
export const RIGHT_RAIL_MAX_PANES = 2;

/** Default tab for the secondary split pane, chosen to complement the primary tab. */
export function defaultSecondaryRightRailTab(primary: RightRailTabId): RightRailTabId {
  if (primary === 'environment') return 'artifacts';
  return primary === 'files' ? 'artifacts' : 'files';
}

export const RIGHT_RAIL_DEFAULT_WIDTH = 420;
export const RIGHT_RAIL_MIN_WIDTH = 320;
// Keep this much chat visible between the sidebar and rail when both fit.
export const RIGHT_RAIL_CHAT_WIDTH = 288;
// The config stores the preferred width as a Rust u32, independent of the window.
const MAX_SAVED_WIDTH = 0xffff_ffff;
/** Pixels moved by one arrow-key press on the resize handle. */
export const RIGHT_RAIL_KEYBOARD_STEP = 16;
/** Share of the window the Wide preset takes. */
export const RIGHT_RAIL_WIDE_FRACTION = 0.5;
/**
 * Below this rail width the tab strip shows icons only. The seven labels need ~556 pixels
 * beside the rail's own buttons; this leaves a little room to spare. At the default width
 * the strip therefore shows icons.
 */
export const RIGHT_RAIL_LABELS_MIN_WIDTH = 568;

/**
 * Below this window width the rail does not sit beside the chat: it covers the workspace,
 * as the sidebar becomes a drawer there. A rail at its minimum width would leave the chat
 * almost nothing.
 */
export const RIGHT_RAIL_OVERLAY_BELOW = 768;

export type RightRailPreset = 'normal' | 'wide';

function isUsableSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Largest rail width a window of `viewportWidth` allows, after `reservedWidth` pixels for
 * the other fixed panes (the sidebar) and the space reserved for chat. Never below
 * the minimum width, so a very narrow window still shows a usable rail.
 */
export function rightRailMaxWidthFor(
  viewportWidth?: number | null,
  reservedWidth: number = 0,
): number {
  if (!isUsableSize(viewportWidth)) return MAX_SAVED_WIDTH;
  const reserved = isUsableSize(reservedWidth) ? Math.ceil(reservedWidth) : 0;
  const room = Math.floor(viewportWidth) - reserved - RIGHT_RAIL_CHAT_WIDTH;
  return Math.max(RIGHT_RAIL_MIN_WIDTH, room);
}

/**
 * Clamp a requested width to whole pixels between the minimum and the maximum allowed for
 * the window. Anything that is not a finite number becomes the default width.
 */
export function clampRightRailWidth(
  width: unknown,
  viewportWidth?: number | null,
  reservedWidth: number = 0,
): number {
  const requested =
    typeof width === 'number' && Number.isFinite(width)
      ? Math.round(width)
      : RIGHT_RAIL_DEFAULT_WIDTH;
  return Math.max(
    RIGHT_RAIL_MIN_WIDTH,
    Math.min(rightRailMaxWidthFor(viewportWidth, reservedWidth), requested),
  );
}

/** Read a saved width: clamped to the fixed limits, independent of the current window. */
export function parseRightRailWidth(raw: unknown): number {
  return clampRightRailWidth(raw);
}

/** Read a saved tab id; anything unknown becomes the default tab. */
export function parseRightRailTab(raw: unknown): RightRailTabId {
  return RIGHT_RAIL_TABS.some((tab) => tab.id === raw)
    ? (raw as RightRailTabId)
    : RIGHT_RAIL_DEFAULT_TAB;
}

/** Read the saved open state; the rail is closed unless the file says `true`. */
export function parseRightRailOpen(raw: unknown): boolean {
  return raw === true;
}

/** Read the saved split state; single pane unless the file says `true`. */
export function parseRightRailSplit(raw: unknown): boolean {
  return raw === true;
}

/** Read the saved secondary pane tab; unknown values fall back to a complementary tab. */
export function parseRightRailSecondaryTab(
  raw: unknown,
  primary: RightRailTabId = RIGHT_RAIL_DEFAULT_TAB,
): RightRailTabId {
  return RIGHT_RAIL_TABS.some((tab) => tab.id === raw)
    ? (raw as RightRailTabId)
    : defaultSecondaryRightRailTab(primary);
}

/** Clamp any requested right-rail pane count to the 1..2 pane contract. */
export function clampRightRailPaneCount(requested: number): 1 | 2 {
  if (!Number.isFinite(requested) || requested <= 1) return 1;
  return Math.min(RIGHT_RAIL_MAX_PANES, Math.floor(requested)) >= 2 ? 2 : 1;
}

export function rightRailTab(id: RightRailTabId): RightRailTab {
  return RIGHT_RAIL_TABS.find((tab) => tab.id === id) ?? RIGHT_RAIL_TABS[0];
}

/** The tab `offset` places after `current` in the strip, wrapping at both ends. */
export function adjacentRightRailTab(current: RightRailTabId, offset: number): RightRailTabId {
  const count = RIGHT_RAIL_TABS.length;
  const index = Math.max(
    0,
    RIGHT_RAIL_TABS.findIndex((tab) => tab.id === current),
  );
  return RIGHT_RAIL_TABS[(((index + offset) % count) + count) % count].id;
}

/**
 * The width a preset asks for, before it is clamped to the window: Normal is the default
 * width, Wide is half the window.
 */
export function rightRailPresetWidth(
  preset: RightRailPreset,
  viewportWidth?: number | null,
): number {
  if (preset === 'normal') return RIGHT_RAIL_DEFAULT_WIDTH;
  return isUsableSize(viewportWidth)
    ? Math.round(viewportWidth * RIGHT_RAIL_WIDE_FRACTION)
    : RIGHT_RAIL_DEFAULT_WIDTH;
}

/**
 * The preset the button switches to from a rail `shownWidth` pixels wide: Wide, unless the
 * rail already is as wide as Wide gets in this window. In a window too small for Wide to
 * differ from Normal the answer is Normal.
 */
export function nextRightRailPreset(
  shownWidth: number,
  viewportWidth?: number | null,
  reservedWidth: number = 0,
): RightRailPreset {
  const wide = clampRightRailWidth(
    rightRailPresetWidth('wide', viewportWidth),
    viewportWidth,
    reservedWidth,
  );
  return shownWidth >= wide ? 'normal' : 'wide';
}

/** Whether the rail covers the workspace instead of sitting beside the chat. */
export function rightRailIsOverlay(viewportWidth?: number | null): boolean {
  return isUsableSize(viewportWidth) && viewportWidth < RIGHT_RAIL_OVERLAY_BELOW;
}

/** Whether a rail of this width shows the tab labels next to the icons. */
export function rightRailShowsLabels(shownWidth: number): boolean {
  return shownWidth >= RIGHT_RAIL_LABELS_MIN_WIDTH;
}
