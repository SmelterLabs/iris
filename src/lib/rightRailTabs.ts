/**
 * The bodies of the right rail's tabs.
 *
 * A tab without an entry here shows its empty state. To give a tab a body, add one line
 * that imports its component on demand:
 *
 *   files: () => import('./components/FileExplorerTab.svelte'),
 *
 * The component receives `RightRailTabProps`. `RightRailFrame.svelte` calls the loader the
 * first time the tab is shown while the rail is open, so a body and everything it imports
 * stay out of memory until then. Nothing in the frame has to change.
 */
import type { Component } from 'svelte';
import type { RightRailTabId } from './rightRail';
import type { SessionSummary } from './types';

/** What the app tells every tab body about where the user is. */
export interface RightRailContext {
  /** The session open in the chat, or null when none is. */
  session: SessionSummary | null;
}

export interface RightRailTabProps {
  /**
   * Whether this tab is the one on screen. A body stays mounted while the rail is open and
   * another tab is shown, and is unmounted when the rail closes.
   */
  active: boolean;
  context: RightRailContext;
}

export type RightRailTabLoader = () => Promise<{ default: Component<RightRailTabProps> }>;

export type RightRailTabBodies = Partial<Record<RightRailTabId, RightRailTabLoader>>;

export const RIGHT_RAIL_TAB_BODIES: RightRailTabBodies = {
  artifacts: () => import('./components/ArtifactViewerTab.svelte'),
};
