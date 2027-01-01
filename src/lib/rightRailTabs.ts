/**
 * The bodies of the right rail's tabs.
 *
 * Every tab has an entry here; a tab id without one shows an empty state. A body is one
 * line that imports its component on demand:
 *
 *   files: () => import('./components/FileExplorerTab.svelte'),
 *
 * The component receives `RightRailTabProps`. `RightRailFrame.svelte` calls the loader the
 * first time the tab is shown while the rail is open, so a body and everything it imports
 * stay out of memory until then. Nothing in the frame has to change.
 */
import type { Component } from 'svelte';
import type { ScratchpadProject } from './changes';
import type { ProjectPins } from './projectPins';
import type { RightRailTabId } from './rightRail';
import type { SessionTouchedFile } from './sessionChanges';
import type { SessionCommits } from './sessionCommits';
import type { SessionMetricsView } from './statusBar';
import type { SessionSubagentRoster } from './subagents';
import type {
  ActiveRunState,
  HostConfig,
  HostHealthStatus,
  RunUsage,
  SessionLinkStatus,
  SessionSummary,
  SkillInfo,
} from './types';

/** Persisted session file mutations extracted from the open chat's loaded transcript. */
export interface SessionHistoryFiles {
  sessionKey: string;
  files: readonly SessionTouchedFile[];
  callIds: ReadonlySet<string>;
  /** Commits the loaded messages prove. */
  commits?: SessionCommits;
  /** True when older message pages exist beyond what the chat transcript has loaded so far. */
  hasMore?: boolean;
  /** Cursor (`beforeCursor`) to read the next older page of messages when `hasMore` is true. */
  nextCursor?: string | null;
}

/** What the app tells every tab body about where the user is. */
export interface RightRailContext {
  /** The session open in the chat, or null when none is. */
  session: SessionSummary | null;
  /**
   * Whether that session's agent runs on this computer, so that its folder exists here.
   * Missing means it does.
   */
  sessionIsLocal?: boolean;
  /**
   * Adds text to the end of the message being written in the open session's chat and puts
   * the cursor there. Missing while no chat is on screen.
   */
  insertIntoComposer?: (text: string) => void;
  /** Uncovers the chat where the rail hides it: on a phone, or while the rail is maximized. */
  showComposer?: () => void;
  /**
   * The project of that session, for what Iris keeps per project (the scratchpad note). Null
   * or missing when the session belongs to no project.
   */
  project?: ScratchpadProject | null;
  /** Open the Settings view on the section with this id. Absent where there is no Settings. */
  openSettings?: (sectionId: string) => void;
  /**
   * The folder of the project the session belongs to, for a session that has no working
   * folder of its own. Null when it has neither.
   */
  projectRoot?: string | null;
  /** The documents pinned to that session's project. Null when it belongs to none. */
  projectPins?: ProjectPins | null;
  /**
   * Adds files and folders of the session's host to the attachments of the message being
   * written in the open session's chat, the same way its project file picker does. Missing
   * while no chat is on screen.
   */
  attachToChat?: (files: RailAttachment[]) => void;
  /**
   * The sandbox the open session has selected in the Sandbox tab, and how the tab reports a
   * new choice. Missing where the tab keeps the choice itself.
   */
  sandboxSelection?: SandboxSelection;
  /** True once it is known that no sandbox is set up, so that the tabs can offer one. */
  offerSandbox?: boolean;
  /** Live and historical delegated sub-agents for the active session. */
  subagents?: SessionSubagentRoster | null;
  /** Trigger a fresh roster reconciliation for the active session. */
  onRefreshSubagents?: () => void;
  /** Open the compare view on a sub-agent's run, that one first; without one, on the current run. */
  onCompareSubagents?: (subagentId?: string) => void;
  /** Open another chat session in the chat view. Missing where sessions cannot be opened. */
  openSession?: (agentId: string, sessionId: string) => void;
  /** The title of a session Iris has listed, for a link to it; null when it is not known. */
  sessionTitle?: (agentId: string, sessionId: string) => string | null;
  /** Host configuration for the active session, when known. */
  host?: HostConfig | null;
  /** Latest health status for the active session's host, when known. */
  hostHealth?: HostHealthStatus | null;
  /** Transport connection status for the active session's agent, when known. */
  sessionLink?: SessionLinkStatus | null;
  /** Per-session gateway metrics for Context & Usage. */
  metrics?: SessionMetricsView | null;
  /** Last reported turn usage for the active session. */
  lastUsage?: RunUsage | null;
  /** Skills available on the active session's agent. */
  skills?: readonly SkillInfo[];
  /** Hidden section IDs in the Environment tab (persisted in UI preferences). */
  environmentHiddenSections?: readonly string[];
  /** Save updated hidden section IDs for the Environment tab. */
  onEnvironmentHiddenSectionsChange?: (hidden: string[]) => void;
  /** Open a specific rail tab (automatically targeting pane 2 when split). */
  openRailTab?: (tab: RightRailTabId) => void;
  /** Active live run for the open session, when one is in flight or awaiting cleanup. */
  activeRun?: ActiveRunState | null;
  /** Extracted file mutations from the open session's loaded transcript (null while loading). */
  sessionHistoryFiles?: SessionHistoryFiles | null;
}

/** The Sandbox tab's selection, kept by the app for each chat session. */
export interface SandboxSelection {
  /** Null shows the first configured sandbox. */
  selectedId: string | null;
  onSelect: (sandboxId: string) => void;
}

/** A file or folder on the session's host that a rail tab attaches to the chat. */
export interface RailAttachment {
  /** Path below the session's folder, with forward slashes. */
  path: string;
  name: string;
  kind: 'file' | 'folder';
  size: number | null;
  /** Full path on the host. */
  hostPath: string;
}

/** The rail's own width preset, for a tab that offers it next to its other controls. */
export interface RightRailWidthControl {
  /** Whether the rail is at its Wide width now. */
  wide: boolean;
  /** Switch between Normal and Wide, exactly as the rail's own preset button does. */
  toggleWide: () => void;
}

export interface RightRailTabProps {
  /**
   * Whether this tab is the one on screen. A body stays mounted while the rail is open and
   * another tab is shown, and is unmounted when the rail closes (the Sandbox tab's body also
   * when the session on screen does not use the Sandbox).
   */
  active: boolean;
  context: RightRailContext;
  /** Null while the rail covers the window and has no width of its own. */
  rail?: RightRailWidthControl | null;
}

export type RightRailTabLoader = () => Promise<{ default: Component<RightRailTabProps> }>;

export type RightRailTabBodies = Partial<Record<RightRailTabId, RightRailTabLoader>>;

export const RIGHT_RAIL_TAB_BODIES: RightRailTabBodies = {
  environment: () => import('./components/EnvironmentTab.svelte'),
  artifacts: () => import('./components/ArtifactViewerTab.svelte'),
  files: () => import('./components/FileExplorerTab.svelte'),
  terminal: () => import('./components/TerminalTab.svelte'),
  browser: () => import('./components/SandboxBrowserTab.svelte'),
  changes: () => import('./components/ChangesTab.svelte'),
  agents: () => import('./components/AgentsTab.svelte'),
};
