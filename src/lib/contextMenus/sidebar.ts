/**
 * Right-click in the sidebar: a session row, a project header and an agent chip of the
 * filter row.
 * `SessionSidebar.svelte` supplies the actions; these functions only decide which items
 * are shown, in which order and in which state.
 */
import type { MenuEntry } from '../contextMenu.svelte';
import type { AgentConfig, ProjectConfig, SessionSummary } from '../types';

/** The address that opens a session in Iris: `iris://session/<id>?agent=<agent>&host=<host>`. */
export function sessionLink(session: Pick<SessionSummary, 'id' | 'agentId' | 'hostId'>): string {
  const query = new URLSearchParams({ agent: session.agentId, host: session.hostId });
  return `iris://session/${encodeURIComponent(session.id)}?${query}`;
}

export interface SessionMenuActions {
  pinToggle: () => void;
  /** Absent: the session list has no read state to change. */
  unreadToggle?: (() => void) | null;
  rename: () => void;
  /** Present only for the session on screen. */
  reloadTranscript?: (() => void) | null;
  loadingHistory?: boolean;
  regenerateTitle?: (() => void) | null;
  /** Whether the session's gateway can write names. */
  canRegenerateTitle?: boolean;
  fork: () => void;
  copyLink: () => void;
  archiveToggle: () => void;
  /** Asks for confirmation itself. */
  delete: () => void;
}

/** The session actions menu: the same items from a right-click and from the row's button. */
export function sessionMenuItems(session: SessionSummary, actions: SessionMenuActions): MenuEntry[] {
  // A new session without a first message has nothing to read, name, fork, link or archive.
  const saved = !session.localOnly;
  const regenerate = actions.regenerateTitle;
  const canName = actions.canRegenerateTitle ?? true;
  return [
    { id: 'pin', label: session.pinned ? 'Unpin' : 'Pin', icon: 'pin', run: actions.pinToggle },
    saved &&
      actions.unreadToggle && {
        id: 'unread',
        label: session.unread ? 'Mark as read' : 'Mark as unread',
        icon: 'unread',
        run: actions.unreadToggle,
      },
    { id: 'rename', label: 'Rename', icon: 'pencil', run: actions.rename },
    saved &&
      actions.reloadTranscript && {
        id: 'reload-transcript',
        label: 'Reload transcript',
        icon: 'text',
        disabled: Boolean(actions.loadingHistory),
        run: actions.reloadTranscript,
      },
    saved &&
      regenerate && {
        id: 'regenerate-title',
        label: 'Regenerate title',
        icon: 'refresh',
        disabled: !canName || Boolean(session.titlePending),
        title: canName
          ? 'Write a new name from the conversation so far'
          : "This agent's gateway cannot write names. Install the Iris gateway bridge plugin to enable it.",
        run: regenerate,
      },
    saved && { id: 'fork', label: 'Fork session', icon: 'fork', run: actions.fork },
    saved && { id: 'copy-link', label: 'Copy session link', icon: 'link', run: actions.copyLink },
    saved && {
      id: 'archive',
      label: session.archived ? 'Unarchive' : 'Archive',
      icon: 'archive',
      run: actions.archiveToggle,
    },
    { separator: true },
    { id: 'delete', label: 'Delete', icon: 'trash', destructive: true, run: actions.delete },
  ];
}

export interface AgentChipMenuActions {
  newSession: () => void;
  /** Filter the list to this agent, or back to all agents when it already is. */
  toggleFilter: () => void;
  /** Open Settings on a section. Absent: the two settings items are not shown. */
  openSettings?: ((sectionId: string) => void) | null;
  /** The chip's place among the chips it can be moved between. Absent: no order items. */
  order?: AgentChipOrderActions | null;
}

export interface AgentChipOrderActions {
  /** Position of the chip among the chips of its host, from 0. */
  index: number;
  /** How many chips its host shows. */
  count: number;
  /** Whether an order is saved that "Reset agent order" would clear. */
  customized: boolean;
  moveLeft: () => void;
  moveRight: () => void;
  reset: () => void;
  /** Key labels shown beside the two move items. */
  moveLeftKeys?: string;
  moveRightKeys?: string;
}

/** What a right-click on an agent chip of the filter row offers. */
export function agentChipMenuItems(
  agent: Pick<AgentConfig, 'id' | 'name'>,
  filtered: boolean,
  actions: AgentChipMenuActions,
): MenuEntry[] {
  const openSettings = actions.openSettings;
  const order = actions.order;
  return [
    { id: 'new-session', label: `New session with ${agent.name}`, icon: 'plus', run: actions.newSession },
    {
      id: 'filter',
      label: filtered ? 'Show all agents' : `Show only ${agent.name}`,
      icon: 'filter',
      run: actions.toggleFilter,
    },
    { separator: true },
    order && {
      id: 'move-left',
      label: 'Move left',
      shortcut: order.moveLeftKeys,
      disabled: order.index <= 0,
      run: order.moveLeft,
    },
    order && {
      id: 'move-right',
      label: 'Move right',
      shortcut: order.moveRightKeys,
      disabled: order.index >= order.count - 1,
      run: order.moveRight,
    },
    order && {
      id: 'reset-order',
      label: 'Reset agent order',
      disabled: !order.customized,
      title: order.customized ? 'Show the agents in their configured order again' : 'The agents are in their configured order',
      run: order.reset,
    },
    { separator: true },
    openSettings && {
      id: 'default-model',
      label: 'Set default model…',
      icon: 'star',
      run: () => openSettings('agent-settings'),
    },
    openSettings && {
      id: 'agent-settings',
      label: 'Agent settings…',
      icon: 'sliders',
      run: () => openSettings('agents'),
    },
  ];
}

export interface ProjectMenuInput {
  /** The name on the group header. */
  label: string;
  /**
   * The configured project behind the header. Null for a group Iris only inferred from its
   * sessions' folders, and for the sessions without a project: there is nothing to rename or
   * move then.
   */
  project: Pick<ProjectConfig, 'id' | 'name' | 'path'> | null;
  /** Another group is open that "Collapse others" would close. */
  canCollapseOthers: boolean;
  /** Why the folder cannot be shown in the Files tab right now; null when it can. */
  filesBlocked?: string | null;
}

export interface ProjectMenuActions {
  newSession: () => void;
  /** Rename in place. Absent: the project list cannot be changed here. */
  rename?: (() => void) | null;
  /** Open the project's editor in Settings, where its folder is chosen. */
  changeFolder?: (() => void) | null;
  /** Show the project's folder in the Files tab of the right rail. */
  openInFiles?: (() => void) | null;
  collapseOthers: () => void;
  /** The group's place among the groups it can be moved between. Absent: no order items. */
  order?: { index: number; count: number; moveUp: () => void; moveDown: () => void } | null;
  /** Asks for confirmation itself. */
  remove?: (() => void) | null;
  /**
   * Take a group that is no configured project out of the list. Asks for confirmation itself.
   * Absent for the sessions without a project and for groups that are not projects.
   */
  hide?: (() => void) | null;
}

/** What a right-click on a project header of the session list offers. */
export function projectMenuItems(input: ProjectMenuInput, actions: ProjectMenuActions): MenuEntry[] {
  const project = input.project;
  const blocked = input.filesBlocked ?? null;
  const order = actions.order;
  return [
    { id: 'new-session', label: 'New session here', icon: 'plus', run: actions.newSession },
    { separator: true },
    project && actions.rename && { id: 'rename', label: 'Rename', icon: 'pencil', run: actions.rename },
    project &&
      actions.changeFolder && {
        id: 'change-folder',
        label: 'Change folder…',
        icon: 'folder',
        title: project.path,
        run: actions.changeFolder,
      },
    project &&
      actions.openInFiles && {
        id: 'open-in-files',
        label: 'Open folder in Files',
        icon: 'eye',
        disabled: blocked !== null,
        title: blocked ?? project.path,
        run: actions.openInFiles,
      },
    { separator: true },
    order && { id: 'move-up', label: 'Move up', disabled: order.index <= 0, run: order.moveUp },
    order && { id: 'move-down', label: 'Move down', disabled: order.index >= order.count - 1, run: order.moveDown },
    input.canCollapseOthers && { id: 'collapse-others', label: 'Collapse others', run: actions.collapseOthers },
    { separator: true },
    project &&
      actions.remove && {
        id: 'remove',
        label: 'Remove project',
        icon: 'trash',
        destructive: true,
        run: actions.remove,
      },
    !project &&
      actions.hide && {
        id: 'hide',
        label: 'Remove from sidebar',
        icon: 'trash',
        destructive: true,
        run: actions.hide,
      },
  ];
}
