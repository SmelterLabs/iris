import type { AlertKind } from '../alerts.svelte';
import type {
  ActivityDetailMode,
  AgentConfig,
  AgentSettings,
  ChatWidthMode,
  CompanionGatewayUpdateBatch,
  FavoriteModel,
  GroupByDial,
  HiddenProject,
  HostConfig,
  HostHealthStatus,
  MenuTransparency,
  NewSessionDefaults,
  OrderByDial,
  OrderDirection,
  ProjectConfig,
  ProjectOrderMode,
  SessionDensity,
  SmartFolderRule,
  ThemeChoice,
  UpdateChannel,
  UpdateCheckResult,
} from '../types';

/**
 * The preferences a settings section may read and change. These are fields of the `ui`
 * section of the Iris config file; nothing here is a secret.
 */
export interface SettingsUiState {
  /** Dark or light theme, or the system's. */
  theme: ThemeChoice;
  chatWidth: ChatWidthMode;
  /** Text size of the chat area in percent. */
  chatTextSize: number;
  /** Text size of the session sidebar in percent. */
  sidebarTextSize: number;
  /** Text size of the rest of the app (bars, rail, Settings, dialogs, menus) in percent. */
  appTextSize: number;
  activityDetail: ActivityDetailMode;
  /** Whether each chat bubble shows when it was sent or finished. */
  showMessageTimestamps: boolean;
  /** Whether assistant replies show the compact per-message token usage pill. */
  showMessageUsage: boolean;
  density: SessionDensity;
  groupBy: GroupByDial;
  orderBy: OrderByDial;
  orderDirection: OrderDirection;
  projectOrder: string[];
  projectOrderMode: ProjectOrderMode;
  /** Folders taken out of the project list. Read only here: they have their own commands. */
  hiddenProjects?: HiddenProject[];
  smartFolders: SmartFolderRule[];
  favoriteModels: FavoriteModel[];
  newSessionDefaults: NewSessionDefaults;
  /** Whether a new chat shows the ready-made ideas under its message box. */
  showNewChatIdeas: boolean;
  /** The agent whose chip the sidebar opens on; null is All agents. */
  startupAgentId: string | null;
  /** Default and fallback models for all agents and per agent; saved outside `ui`. */
  agentSettings: AgentSettings;
  statusBarVisible: boolean;
  /** Ids of the hideable status bar items turned off (`HIDEABLE_STATUS_ITEMS`). */
  statusBarHiddenItems?: readonly string[];
  /** Legacy alias for the GPU status bar item; kept for callers that only patch GPU. */
  statusBarGpu?: boolean;
  /** Whether the optional provider account usage strip is shown on the right of the status bar. */
  /** Address that reports account usage beside the gateway; empty or missing for none. */
  usageSource?: string;
  /** How see-through menus, popovers and dialogs are. */
  menuTransparency: MenuTransparency;
  /** Release channel for in-app updates (`stable` default, or `main`). */
  updateChannel: UpdateChannel;
  /** Whether Iris re-attaches and resumes active sessions after app or local gateway restarts. */
  autoResumeAfterRestart: boolean;
  /** The kinds of computer alert that are turned off. */
  mutedAlerts: readonly AlertKind[];
}

/** The configured roster, for sections that offer hosts, agents or projects to choose from. */
export interface SettingsConfigInfo {
  hosts: HostConfig[];
  agents: AgentConfig[];
  projects: ProjectConfig[];
}

/** Read-only facts about the running app, shown by the About section. */
export interface SettingsAppInfo {
  appVersion: string;
  buildSha: string;
  buildDate: string;
  latestTag?: string | null;
  commitsAheadOfTag?: number | null;
  configPath: string;
}

/** Metadata for a nested page inside a Settings section (e.g. one agent under Agents). */
export interface SettingsSubpage {
  /** Parent section label shown in the breadcrumb (clickable to return). */
  crumb: string;
  /** Title shown as the page heading. */
  title: string;
  /** One-line subtitle under the heading. */
  subtitle: string;
  /** Optional accent dot color shown beside the title. */
  color?: string;
  /** Return to the parent section view. */
  onBack: () => void;
}

/** Primary action button placed in the Settings page header (e.g. "Add agent"). */
export interface SettingsHeaderAction {
  label: string;
  disabled?: boolean;
  title?: string;
  onClick: () => void;
}

/** Props every settings section component receives. */
export interface SettingsSectionProps {
  ui: SettingsUiState;
  app: SettingsAppInfo;
  config: SettingsConfigInfo;
  /**
   * Apply a change at once and persist it to the config file. The promise rejects when a
   * Smart Folder, favorites, new-session-defaults or agent-settings save fails.
   */
  onUiChange: (patch: Partial<SettingsUiState>) => void | Promise<void>;
  /** Open the shared UpdateDialog confirmation flow, optionally seeded with a fresh check. */
  onOpenUpdate?: (check?: UpdateCheckResult | null) => void;
  /** Show another section of Settings, by its id in the registry. */
  onOpenSection?: (id: string) => void;
  /** Report a fresh host health snapshot back to the app (e.g. from Hosts & gateways). */
  onHostHealthUpdate?: (status: HostHealthStatus) => void;
  /** Recent companion gateway update batch journal, if any. */
  bridgeUpdateBatch?: CompanionGatewayUpdateBatch | null;
  /** Clear the recent companion gateway update batch summary. */
  onDismissBridgeUpdateBatch?: () => void;
  /** Report an active nested sub-page (breadcrumb + Back/Esc navigation) to SettingsView. */
  onSubpageChange?: (subpage: SettingsSubpage | null) => void;
  /** Report an optional primary action button for the page header. */
  onHeaderActionChange?: (action: SettingsHeaderAction | null) => void;
}
