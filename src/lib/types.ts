import type { ReasoningEffort } from './reasoningEffort';

export type GroupByDial = 'project' | 'agent' | 'updated' | 'status' | 'none';
export type OrderByDial = 'updated' | 'created' | 'status' | 'agent' | 'project' | 'title';
export type OrderDirection = 'asc' | 'desc';
export type SessionDensity = 'compact' | 'comfortable';
/** How project groups are ordered in the sidebar: the saved dragged order, or most recent first. */
export type ProjectOrderMode = 'manual' | 'recent';
/** Width of the chat column inside the chat area (see `chatWidth.ts`). */
export type ChatWidthMode = 'narrow' | 'comfortable' | 'wide' | 'full';
/** How much agent activity the chat transcript lists (see `transcript.ts`). */
export type ActivityDetailMode = 'compact' | 'expanded' | 'hidden';
/** How see-through menus, popovers and dialogs are (see `menuGlass.ts`). */
export type MenuTransparency = 'glass' | 'more-solid' | 'solid';
/** Dark, light, or whichever matches the system (see `theme.svelte.ts`). */
export type ThemeChoice = 'system' | 'dusk' | 'morning';
/** A tab of the right rail beside the chat (see `rightRail.ts`). */
export type RightRailTabId =
  | 'environment'
  | 'artifacts'
  | 'files'
  | 'terminal'
  | 'browser'
  | 'changes'
  | 'agents';
/** Release channel for in-app updates: tagged releases (`stable`) or `main` branch (`main`). */
export type UpdateChannel = 'stable' | 'main';
export type SessionStatus = 'needs_approval' | 'running' | 'idle' | 'error' | 'archived';
/** What a working session is doing right now (see `sessionStatus.ts`). */
export type SessionActivity = 'queued' | 'thinking' | 'tool' | 'writing';
/** Why a session shows as failed: the run failed, or its connection was lost. */
export type SessionFailure = 'failed' | 'interrupted';

export interface HostConfig {
  id: string;
  name: string;
  baseUrl: string;
  secretRef: string;
  hermesHome?: string | null;
  gatewayRestartCommand?: string | null;
  gatewayRestartTimeoutSecs?: number | null;
  /** How conversations of this host's agents are run; absent means `auto`. */
  sessionConnection?: SessionConnectionMode;
}

/**
 * `auto`: native session connection for local loopback gateways, HTTP API (`:8642`) for remote
 * gateways (preserves backward compatibility for existing remote hosts).
 * `native`: native gateway connection (loopback local tickets on local hosts, or HTTPS
 * `/api/webapp/socket-ticket` + `wss:///api/ws` on remote hosts).
 * `api`: always over the older HTTP API (`:8642`).
 */
export type SessionConnectionMode = 'auto' | 'native' | 'api';

/** How one agent's conversations are run right now (backed by its host's shared connection). */
export interface SessionLinkStatus {
  agentId: string;
  hostId?: string;
  /** `session`: over the gateway's shared session connection. `api`: over the HTTP API. */
  mode: 'session' | 'api';
  /** `connected`, `connecting`, `idle` (not opened yet), `refused`, `unavailable`, or `off`. */
  state: 'connected' | 'connecting' | 'idle' | 'refused' | 'unavailable' | 'off';
  detail: string | null;
  /** True when `tickets --probe` succeeded and the gateway refused (never falls back to HTTP API). */
  refused?: boolean;
  /** Named warning when the installed Hermes gateway contract differs from what Iris expects. */
  contractWarning?: string | null;
}

/**
 * A turn Iris did not start, announced by the session connection: the gateway started it
 * (a finished sub-agent or background process) or another client did.
 */
export interface SessionTurnEvent {
  agentId: string;
  sessionId: string;
  runId: string;
  origin: 'automation' | 'external';
  displayKind: string | null;
  displayText: string | null;
  text: string | null;
  /** The turn was already under way when Iris attached. */
  inProgress: boolean;
}

export interface AgentConfig {
  id: string;
  hostId: string;
  profile: string | null;
  name: string;
  color: string;
  defaultProject: string | null;
}

export interface ProjectConfig {
  id: string;
  name: string;
  path: string;
  /** The agent a new session in this project starts on; unset means automatic (`quickSession.ts`). */
  defaultAgentId?: string | null;
}

/** A starred model in the model picker, identified by provider slug plus model id. */
export interface FavoriteModel {
  provider: string;
  model: string;
}

/** A sidebar view. Keep the same id across renames, rule edits and open/close changes. */
export interface SmartFolderRule {
  id: string;
  name: string;
  titlePrefix: string;
  alsoShowInRegular: boolean;
  open: boolean;
}

/** A folder the project-grouped sidebar list leaves out (see `hiddenProjects.ts`). */
export interface HiddenProject {
  /** The heading it had. */
  name: string;
  path: string;
  /** Host of a folder known only from its sessions; absent for a removed project, which had none. */
  hostId?: string | null;
  /** Unix seconds; set by the backend. */
  hiddenAt?: number;
}

/** A request the user saved from a message they sent (see `savedRequests.ts`). Plain text only. */
export interface SavedRequest {
  id: string;
  text: string;
  /** The name the user gave it; absent, its first line stands for it. */
  name?: string | null;
  /** Folder of the one project it is offered in; absent, it is offered in every project. */
  projectPath?: string | null;
}

/** A document pinned to a project (see `projectPins.ts`): a link to the live file, never a copy. */
export interface ProjectPin {
  id: string;
  /** Folder of the project it is pinned in. */
  projectPath: string;
  /** Full path of the file on the agent's host. */
  path: string;
  /** The agent whose host the file is read on. */
  agentId: string;
  /** Its name when the file was pinned, for when the agent is no longer in Iris. */
  agentName: string;
  /** When it was pinned, in seconds. */
  pinnedAt: number;
}

export interface UiPreferences {
  groupBy: GroupByDial;
  orderBy: OrderByDial;
  orderDirection: OrderDirection;
  density: SessionDensity;
  /** Saved manual order of project group keys; used while the project order mode is `manual`. */
  projectOrder: string[];
  /** `manual` or `recent`; missing in config files written before the setting existed (`parseProjectOrderMode`). */
  projectOrderMode?: string | null;
  /**
   * Order of the sidebar's agent chips, as agent ids (see `hostFilter.ts`). Missing or
   * empty means the configured order; agents it does not name follow the ones it does.
   */
  agentOrder?: string[];
  /** Changed only through `hideProjects` and `restoreProject`; never part of a save. */
  hiddenProjects?: HiddenProject[];
  /** Omit to keep the saved rules. Send [] to remove the last folder. */
  smartFolders?: SmartFolderRule[];
  favoriteModels?: FavoriteModel[];
  /** Requests offered under the message box of a new chat, in the user's order. */
  savedRequests?: SavedRequest[];
  /** Documents pinned to a project, for all projects. */
  projectPins?: ProjectPin[];
  /** Whether a new chat shows the ready-made ideas; missing means shown. */
  showNewChatIdeas?: boolean;
  /** Chat column width; missing in config files written before the setting existed. */
  chatWidth?: ChatWidthMode;
  /** Activity detail in the transcript; missing in config files written before the setting existed. */
  activityDetail?: ActivityDetailMode;
  /** Whether chat bubbles show their time; missing means shown (see `messageTime.ts`). */
  showMessageTimestamps?: boolean;
  /** Whether assistant replies show the compact token usage pill; missing means shown. */
  showMessageUsage?: boolean;
  /** Sidebar width in pixels; clamped by the UI when read and when shown. */
  sidebarWidth?: number;
  /** Whether the sidebar is hidden. */
  sidebarCollapsed?: boolean;
  /** Collapsed sidebar groups, each as `<groupBy>:<group key>`. */
  collapsedGroups?: string[];
  /** Text size of the chat area in percent; 100 when missing (see `textZoom.ts`). */
  chatTextSize?: number;
  /** Text size of the session sidebar in percent; 100 when missing. */
  sidebarTextSize?: number;
  /** Text size of the rest of the app (bars, workspace rail, Settings, dialogs, menus) in percent; 100 when missing. */
  appTextSize?: number;
  /** Whether the bottom status bar is shown; missing means shown. */
  statusBarVisible?: boolean;
  /** Ids of the status bar items the user hid; missing means none (see `statusBar.ts`). */
  statusBarHiddenItems?: string[];
  /** Whether the optional right-side provider account usage strip is shown in the status bar. */
  /** Address that reports account usage beside the gateway; empty or missing for none. */
  usageSource?: string;
  /** Dark or light theme; missing means `dusk` (see `theme.svelte.ts`). */
  theme?: ThemeChoice;
  /** How see-through menus and dialogs are; missing means `glass` (see `menuGlass.ts`). */
  menuTransparency?: MenuTransparency;
  /** Update channel (`stable` default, or `main`). */
  updateChannel?: UpdateChannel;
  /** Whether Iris automatically resumes active sessions after app or local gateway restarts (default `true`). */
  autoResumeAfterRestart?: boolean;
  /** Kinds of alert turned off; missing means none (see `alerts.svelte.ts`). */
  mutedAlerts?: string[];
  /** Whether the right rail is open; missing means closed (see `rightRail.ts`). */
  rightRailOpen?: boolean;
  /** Right rail width in pixels; clamped by the UI when read and when shown. */
  rightRailWidth?: number;
  /** The right rail tab last shown; missing or unknown means `artifacts`. */
  rightRailTab?: RightRailTabId;
  /** Whether the right rail is split into two panes (max 2); missing means single pane. */
  rightRailSplit?: boolean;
  /** The second pane's active tab while the right rail is split. */
  rightRailSecondaryTab?: RightRailTabId;
  /** Section IDs hidden in the Environment tab via Customize Sections. */
  environmentHiddenSections?: string[];
  /** The host selected in the header; null or missing means All hosts (see `hostFilter.ts`). */
  hostFilter?: string | null;
  /**
   * The agent whose chip the sidebar opens on (see `hostFilter.ts`). When saving,
   * an empty string clears it; null or a missing key keeps the stored value.
   */
  startupAgentId?: string | null;
  /**
   * What a new session starts with. Saved through its own command; omit it when
   * saving the rest of the preferences and the stored value is kept.
   */
  newSessionDefaults?: NewSessionDefaults | null;
  /**
   * Folder the folder chooser last picked from, per host id. Saved through its own
   * command (`remember_folder_start_dir`); never sent with the rest.
   */
  folderStartDirs?: Record<string, string> | null;
}

/** Each field is optional; null keeps the built-in behavior for that field. */
export interface NewSessionDefaults {
  hostId: string | null;
  agentId: string | null;
  /** `projects[].id`; null means automatic (see `resolveNewSessionPrefill`). */
  projectId: string | null;
  /** Name a new session from its first message. Missing in older config files, which means on. */
  autoName: boolean;
  /** The model that writes session names; null means automatic (see `sessionTitles.ts`). */
  namingModel: FavoriteModel | null;
}

/** Default model and reasoning effort used for delegated sub-agents. */
export interface SubagentModelConfig {
  /** null means inherit the parent agent's model. */
  model: FavoriteModel | null;
  /** null means inherit the parent agent's reasoning effort. */
  reasoningEffort: ReasoningEffort | null;
}

/** When the temporary computer-use model activates during a matching tool loop. */
export type ComputerUseActivation = 'second_call' | 'immediate';

/** Temporary per-turn computer-use model routing settings (synced to Hermes `tool_routes`). */
export interface ComputerUseRouteConfig {
  /** Whether temporary computer-use routing is enabled. */
  enabled: boolean;
  /** Target model used during computer-use loops; null means off / no model selected. */
  model: FavoriteModel | null;
  /** Optional reasoning effort for the routed model; null keeps the target model default. */
  reasoningEffort: ReasoningEffort | null;
  /** Include Hermes's built-in `browser` and `computer_use` toolsets (default true). */
  includeBuiltinTools: boolean;
  /** Configured MCP server slugs whose tools trigger this route (`mcp__<slug>__*`). */
  mcpServers: string[];
  /** Optional exact tool names or glob patterns that trigger this route. */
  extraTools: string[];
  /** Optional tool names or globs that immediately restore the primary model. */
  exitTools: string[];
  /** Switch after the 2nd matching tool round (`second_call`) or 1st (`immediate`). */
  activation: ComputerUseActivation;
}

/** Model settings that apply to every agent unless the agent overrides them. */
export interface GlobalAgentSettings {
  /** null means each agent's own default model. */
  defaultModel: FavoriteModel | null;
  /** Tried in this order when the current model is unavailable; empty means no fallback. */
  fallbackModels: FavoriteModel[];
  /** Default model and effort for delegated sub-agents; null/absent means inherit parent agent. */
  subagentModel?: SubagentModelConfig | null;
  /** Temporary computer-use model routing; null/absent means off. */
  computerUse?: ComputerUseRouteConfig | null;
}

/** One agent's own settings, keyed by host id plus agent id. */
export interface AgentOverride {
  hostId: string;
  agentId: string;
  /** null means the global default model is used. */
  defaultModel: FavoriteModel | null;
  /**
   * null means the global chain is used. An empty list means this agent has no fallback.
   * A list replaces the global chain; the two are never merged.
   */
  fallbackModels: FavoriteModel[] | null;
  /**
   * null/absent means the global sub-agent setting is used. An object is this agent's own
   * override, even when `{ model: null, reasoningEffort: null }` (explicitly inherit parent
   * agent model and effort despite a global sub-agent setting).
   */
  subagentModel?: SubagentModelConfig | null;
  /**
   * null/absent means the global computer-use setting is used. An object is this agent's own
   * override, even when disabled (`enabled: false`) despite a global computer-use route.
   */
  computerUse?: ComputerUseRouteConfig | null;
}

/** Settings → Agents (see `agentModels.ts`). Stored as `agentSettings` in the config file. */
export interface AgentSettings {
  global: GlobalAgentSettings;
  agents: AgentOverride[];
}

/** Where a browser sandbox is shown: inside the right rail, or in a window of its own. */
export type SandboxDisplayMode = 'embedded' | 'window';

/** A remote browser the user runs themselves, shown in the Sandbox tab of the right rail. */
export interface SandboxConfig {
  id: string;
  name: string;
  /** An `http://` or `https://` address. */
  url: string;
  description?: string | null;
  displayMode: SandboxDisplayMode;
  /**
   * Names (or parts of names) of the agent tools that work in this sandbox. When an agent
   * starts one, the right rail opens on this sandbox. Missing in older config files.
   */
  agentTools?: string[];
  /**
   * Names (or parts of names) of the agent tools that give this sandbox back. When a call of
   * one succeeds, the Sandbox tab opened for that agent closes. Missing in older config files.
   */
  releaseTools?: string[];
}

export interface IrisConfig {
  version: number;
  hosts: HostConfig[];
  agents: AgentConfig[];
  projects: ProjectConfig[];
  /** Missing in config files written before sandboxes existed. */
  sandboxes?: SandboxConfig[];
  ui: UiPreferences;
  /** Missing in config files written before the setting existed. */
  agentSettings?: AgentSettings | null;
}

export interface AppBootstrap {
  appVersion: string;
  /** Commit the running binary was built from, or `unstamped`. */
  buildSha: string;
  /** Build date stamped into the running binary, or `unstamped`. */
  buildDate: string;
  /** Release tag for this app version if reachable from the build commit. */
  latestTag?: string | null;
  /** Commits this build is ahead of `latestTag` (`0` on an exact tag). */
  commitsAheadOfTag?: number | null;
  configPath: string;
  config: IrisConfig;
}

export type BridgePluginState = 'current' | 'behind' | 'not_installed' | 'unknown';

/** Fast read-only readiness snapshot for the active/default gateway and agent. */
export interface ConnectionReadiness {
  hostId: string | null;
  hostName: string | null;
  agentId: string | null;
  isLocal: boolean;
  transportMode: 'native' | 'http' | 'none';
  /** Whether local `hermes` CLI / Hermes home was found; null when not applicable (remote-only). */
  hermesInstalled: boolean | null;
  gatewayRunning: boolean;
  connected: boolean;
  nativeUnsupported: boolean;
  authFailed: boolean;
  modelReady: boolean;
  bridgeStatus: BridgePluginState;
  bundledBridgeAvailable: boolean;
  canStartLocalGateway: boolean;
  canSwitchToHttp: boolean;
  hermesDetail?: string | null;
  gatewayDetail?: string | null;
  modelDetail?: string | null;
}

export type BridgeUpdateJobStatus =
  | 'idle'
  | 'queued'
  | 'downloading'
  | 'staging'
  | 'restarting'
  | 'waiting_for_idle'
  | 'verifying'
  | 'restoring'
  | 'updated'
  | 'cancelled'
  | 'failed_restored'
  | 'failed';

export interface BridgeUpdateJobState {
  status: BridgeUpdateJobStatus | string;
  jobId?: string | null;
  channel?: string | null;
  fromVersion?: string | null;
  toVersion?: string | null;
  message?: string | null;
  liveSessions?: number | null;
  backgroundTasks?: number | null;
  canInterrupt?: boolean;
  canCancel?: boolean;
  updatedAt?: number | null;
}

export interface AgentBridgePluginStatus {
  agentId: string;
  agentName: string;
  profile: string | null;
  state: BridgePluginState;
  version: string | null;
  fingerprint?: string | null;
  fingerprintMismatch?: boolean;
}

export interface HostBridgePluginStatus {
  state: BridgePluginState;
  version: string | null;
  expectedVersion: string;
  fingerprint?: string | null;
  fingerprintMismatch?: boolean;
  behindAgents?: string[];
  agents?: AgentBridgePluginStatus[];
  /** True when the installed bridge plugin advertises verified in-app self-update support. */
  selfUpdateSupported?: boolean;
  /** Plain-English reason when the plugin cannot restart its gateway automatically. */
  selfUpdateReason?: string | null;
  /** Durable state of the most recent bridge self-update job on this host, if any. */
  updateState?: BridgeUpdateJobState | null;
  /** True when this Iris build carries bundled bridge files for one-click local install. */
  bundledAvailable?: boolean;
}

export interface CompanionGatewayUpdateEntry {
  hostId: string;
  hostName: string;
  handoff: 'handed_off' | 'already_current' | 'handoff_failed' | string;
  detail?: string | null;
  jobId?: string | null;
  toVersion?: string | null;
}

export interface CompanionGatewayUpdateBatch {
  channel: string;
  startedAtSecs: number;
  entries: CompanionGatewayUpdateEntry[];
}

export interface BridgeRunningChat {
  agentId: string;
  agentName: string;
  sessionId: string;
  title?: string | null;
}

export interface BridgeRunningTask {
  agentId: string;
  agentName: string;
  taskId: string;
  label: string;
  state: string;
}

export interface BridgeUpdatePlan {
  hostId: string;
  hostName: string;
  channel: string;
  online: boolean;
  bridgeState: BridgePluginState;
  fromVersion: string | null;
  toVersion: string | null;
  bundledVersion?: string;
  fingerprintMismatch?: boolean;
  behindAgents: string[];
  selfUpdateSupported: boolean;
  selfUpdateReason?: string | null;
  updateState?: BridgeUpdateJobState | null;
  runningChats: BridgeRunningChat[];
  runningTasks: BridgeRunningTask[];
  activeRuns: number;
}

export interface BridgeUpdateResponse {
  hostId: string;
  supported: boolean;
  reason?: string | null;
  alreadyUpToDate?: boolean;
  alreadyInProgress?: boolean;
  update?: BridgeUpdateJobState | null;
}

export interface HostHealthStatus {
  hostId: string;
  name: string;
  baseUrl: string;
  online: boolean;
  status: string;
  version: string | null;
  gatewayState: string | null;
  activeRuns: number;
  latencyMs: number;
  hasSecret: boolean;
  error: string | null;
  /** What the gateway reports as wrong while it is serving, one sentence each. */
  issues?: string[];
  /** Installed `iris-gateway-bridge` version and currency across this host's profiles. */
  bridgePlugin?: HostBridgePluginStatus | null;
}

export interface SessionListQuery {
  limit?: number;
  offset?: number;
  source?: string;
  title?: string;
  includeHidden?: boolean;
  includeChildren?: boolean;
}

export interface SessionSummary {
  id: string;
  title: string;
  preview: string;
  hostId: string;
  agentId: string;
  agentName: string;
  agentColor: string;
  projectName: string;
  projectInferred?: boolean;
  cwd: string | null;
  gitBranch: string | null;
  gitRepoRoot?: string | null;
  model: string | null;
  provider: string | null;
  /**
   * The reasoning effort Iris sends with every run of the session, as chosen with its model.
   * Absent or null for a session Iris sends no level for.
   */
  reasoningEffort?: string | null;
  fast?: boolean | null;
  status: SessionStatus;
  pinned: boolean;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  source?: string | null;
  /**
   * Where `title` comes from: `gateway` (the session has a title of its own), `preview` (cut
   * from its first message) or `none`. Missing means `gateway`.
   */
  titleOrigin?: 'gateway' | 'preview' | 'none';
  /** Who named the session on the gateway, when the gateway says (bridge plugin). */
  titleSource?: 'derived' | 'llm' | 'user' | null;
  // The fields below are set by Iris itself and never come from a gateway.
  /** A name is being written: the row shows a placeholder instead of `title`. */
  titlePending?: boolean;
  /** `title` is a stand-in that a model title may still replace. */
  titleProvisional?: boolean;
  /** The session has messages but no name yet; naming it is asked for once it is on screen. */
  titleWanted?: boolean;
  /** Sub-state of a `running` session, from the run Iris is streaming. */
  activity?: SessionActivity;
  /** Name of the tool in use while `activity` is `tool`, when known. */
  activityTool?: string | null;
  /** Which kind of failure an `error` status stands for. */
  failure?: SessionFailure;
  /** What a `needs_approval` session waits for when it is not an approval: the user's answer. */
  awaiting?: 'answer';
  /** The session has activity that has not been seen on this installation. */
  unread?: boolean;
  /** A new session that exists only in Iris: nothing was created on the gateway yet. */
  localOnly?: boolean;
}

/** A session on a gateway, named by its agent and id. */
export interface SessionRef {
  agentId: string;
  sessionId: string;
}

/** A not-yet-created session kept across restarts because it has a draft or is pinned. */
export interface PendingSessionRecord {
  id: string;
  agentId: string;
  request: CreateSessionRequest;
  createdAt: number;
  /** Last modification timestamp in unix ms; used for conflict-safe key merges. */
  updatedAt?: number;
  draft: string;
  pinned: boolean;
  /** Absent when no level was chosen, which reads as the default level (`reasoningEffort.ts`). */
  reasoningEffort?: string;
  fast?: boolean;
  /** Chips of the draft. Files are named by id; their content stays in the staging folder. */
  attachments?: ChatAttachment[];
  /** The folder follows the agent's default folder (see `PendingSession.folderAuto`). */
  folderAuto?: boolean;
  /** The model was decided by the user (see `PendingSession.modelChosen`). */
  modelChosen?: boolean;
}

/** One persisted unsent draft for an existing gateway session (`<agentId>:<sessionId>`). */
export interface SessionDraftRecord {
  text: string;
  updatedAt: number;
}

/** Contents of the local session state file next to the config file. */
export interface LocalSessionState {
  version: number;
  /** Monotonic revision counter bumped by Rust on atomic patch writes. */
  revision?: number;
  pendingSessions: PendingSessionRecord[];
  /** Existing-chat unsent drafts backed up in local state (keyed by `<agentId>:<sessionId>`). */
  sessionDrafts?: Record<string, SessionDraftRecord>;
  /** Empty sessions Iris created but could not delete yet; retried on a later launch. */
  orphanedSessions: SessionRef[];
  /** Agents whose one-time cleanup of old empty sessions has finished. */
  leftoverCleanupAgents: string[];
  /** Pending requests and stable names (see `sessionTitles.ts`), by session key. */
  titleRecords?: TitleRecords;
  /** The reasoning effort level the user last chose; new sessions start on it. */
  usualReasoningEffort?: string;
}

/** Key-level delta merged atomically into `session-state.json` by `patch_local_session_state`. */
export interface LocalStatePatch {
  upsertPendingSessions?: PendingSessionRecord[];
  removePendingSessions?: string[];
  upsertSessionDrafts?: Record<string, SessionDraftRecord>;
  removeSessionDrafts?: string[];
  addOrphanedSessions?: SessionRef[];
  removeOrphanedSessions?: SessionRef[];
  addLeftoverCleanupAgents?: string[];
  upsertTitleRecords?: TitleRecords;
  removeTitleRecords?: string[];
  /** Present only when updated; `null` clears it, omitted leaves it untouched. */
  usualReasoningEffort?: string | null;
}

/** The fallback chain a gateway profile uses now (optional `iris-gateway-bridge` route). */
export interface GatewayFallbackChain {
  /** False when the gateway does not have the bridge plugin's chain route. */
  bridgeAvailable: boolean;
  /** False when the chain can be read but not stored. */
  writable: boolean;
  chain: FavoriteModel[];
}

/** Sub-agent default model and effort stored on a gateway profile (optional bridge route/RPC). */
export interface GatewayDelegationDefaults {
  /** False when the gateway does not have the bridge plugin's delegation defaults route/RPC. */
  bridgeAvailable: boolean;
  /** False when the profile configuration is read-only or managed. */
  writable: boolean;
  /** True when the host defines a custom endpoint (model or base_url with no provider). */
  customEndpoint?: boolean;
  provider: string | null;
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
}

/** One toolset or MCP server discovered on a gateway profile (name and enabled flag only). */
export interface ToolRouteScopeEntry {
  name: string;
  enabled: boolean;
}

/** Read-only inventory of toolsets and MCP servers discovered on a gateway profile. */
export interface ToolRouteAvailableScopes {
  toolsets: ToolRouteScopeEntry[];
  mcpServers: ToolRouteScopeEntry[];
}

/** Client-safe projection of a gateway profile's `name: computer_use` entry in `tool_routes`. */
export interface GatewayComputerUseRoute {
  enabled: boolean;
  provider: string | null;
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  toolsets: string[];
  mcpServers: string[];
  tools: string[];
  exitTools: string[];
  minCalls: number;
  exitAfterNonMatchingRounds: number;
}

/** Tool-route configuration and discovered scopes stored on a gateway profile (optional bridge route/RPC). */
export interface GatewayToolRoutes {
  /** False when the gateway does not have the bridge plugin's tool-routes route/RPC. */
  bridgeAvailable: boolean;
  /** False when the running Hermes core does not support `tool_routes`. */
  supported: boolean;
  /** False when the profile configuration is read-only or managed. */
  writable: boolean;
  /** Current `name: computer_use` entry on the host profile, or null when not configured. */
  computerUse: GatewayComputerUseRoute | null;
  /** Read-only inventory of toolsets and MCP servers discovered on this profile. */
  availableScopes: ToolRouteAvailableScopes;
}

/** Wire entry returned inside `AgentModelsBundleResponse` (model catalog indexed into `catalogs`). */
export interface AgentModelsBundleWireEntry {
  agentId: string;
  modelOptionsIndex?: number | null;
  modelOptions?: ModelOptionsResponse | null;
  modelOptionsError?: string | null;
  fallbackChain?: GatewayFallbackChain | null;
  delegationDefaults?: GatewayDelegationDefaults | null;
  toolRoutes?: GatewayToolRoutes | null;
  delegationRouting?: DelegationRoutingResponse | null;
}

/** Wire payload of `get_agent_models_bundle`. */
export interface AgentModelsBundleResponse {
  catalogs: ModelOptionsResponse[];
  agents: AgentModelsBundleWireEntry[];
}

/** Hydrated per-agent state returned by `getAgentModelsBundle`. */
export interface AgentModelsBundleItem {
  agentId: string;
  modelOptions: ModelOptionsResponse | null;
  modelOptionsError: string | null;
  fallbackChain: GatewayFallbackChain | null;
  delegationDefaults: GatewayDelegationDefaults | null;
  toolRoutes: GatewayToolRoutes | null;
  delegationRouting: DelegationRoutingResponse | null;
}

/** One switch from a model that could not answer to the next model of the chain, or a temporary tool-route switch. */
export interface ModelSwitchEvent {
  seq: number;
  /** Epoch seconds on the gateway's clock. */
  at: number;
  /** `'fallback'` for fallback-chain switches, `'routed'` for temporary tool-route switches. */
  kind?: 'fallback' | 'routed' | string;
  route?: string | null;
  action?: string | null;
  from: FavoriteModel;
  to: FavoriteModel;
  effort?: string | null;
  reason: string | null;
}

export interface SessionModelEvents {
  bridgeAvailable: boolean;
  gatewayNow: number | null;
  events: ModelSwitchEvent[];
}

/** A model named in a chat notice; the provider is unknown when only the id was reported. */
export interface NoticeModel {
  model: string;
  provider: string | null;
}

/**
 * A quiet line in the chat saying that a turn did not run solely on the model it started on.
 * Kept in memory only.
 */
export interface ModelNotice {
  runId: string;
  /** The transcript turn the line belongs to once the run's turn comes from stored messages. */
  turnId: string | null;
  /**
   * `switched`: the last model of `tried` answered after a fallback.
   * `exhausted`: none of the fallback models answered.
   * `routed`: a temporary tool route (such as computer use) ran during the turn.
   */
  kind: 'switched' | 'exhausted' | 'routed';
  /** Every model that was tried in order (for `routed`, the routed model). */
  tried: NoticeModel[];
  /** Why the first model could not answer, or the route reason when `kind` is `routed`. */
  reason: string | null;
  /** Named tool route when `kind` is `routed` (for example `'computer_use'`). */
  route?: string | null;
  /** Reasoning effort used by the temporary route, when reported. */
  effort?: string | null;
}

/** What a gateway can do about session names (`GET /api/iris/titles`). */
export interface TitleCapabilities {
  /** False when the gateway does not have the bridge plugin's title routes. */
  bridgeAvailable: boolean;
  /** The gateway can run a title request. */
  available: boolean;
  /** Hermes names sessions itself; null when the gateway could not tell. */
  nativeEnabled: boolean | null;
  /** Hermes's own naming uses a model, not only a cut of the first message. */
  nativeModel: boolean | null;
}

export interface TitleMessage {
  role: 'user' | 'assistant';
  text: string;
}

export interface TitleRequest {
  messages: TitleMessage[];
  /** File names of attachments sent with the first message. */
  attachments?: string[];
  provider?: string | null;
  model?: string | null;
  /** The current title, when the user asked for a different one. */
  avoid?: string | null;
}

export interface TitleResult {
  outcome: 'ok' | 'no_title' | 'no_bridge' | 'unreachable' | 'failed';
  title: string | null;
  reason: string | null;
  model: string | null;
  provider: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
}

/** Only the displayed name needs to survive once automatic naming has ended. */
export type TitleRecord =
  | { phase: 'settled'; title: string }
  | {
      phase: 'pending';
      kind: 'first' | 'backfill';
      prompt: string;
      attachments: string[];
      startedAt: number;
    };

export type TitleRecords = Record<string, TitleRecord>;

/** The last activity of a session that was seen on this installation (see `unread.ts`). */
export interface SeenMarker {
  updatedAt: number;
  messageCount: number;
  /** The user marked the session as unread; it stays unread until it is opened. */
  manualUnread?: boolean;
  /**
   * The session was marked as unread while it was the one in view: it stays unread until
   * the user leaves it and opens it again. Only meaningful together with `manualUnread`.
   */
  heldInView?: boolean;
}

/** Seen markers keyed by session key (`<agentId>:<sessionId>`). */
export type SeenMarkers = Record<string, SeenMarker>;

export interface AgentFetchError {
  hostId: string;
  agentId: string;
  agentName: string;
  message: string;
}

export interface AllSessionsResponse {
  sessions: SessionSummary[];
  errors: AgentFetchError[];
  /** Per-agent pagination flag (`true` when more sessions exist beyond this response). */
  hasMoreByAgent?: Record<string, boolean>;
  /** Of the one host that was asked for; absent when every host was. */
  health?: HostHealthStatus;
  approvals?: GatewayPendingApproval[];
  approvalCoverage?: AgentApprovalCoverage[];
}

export interface CreateSessionRequest {
  title?: string;
  source?: string;
  model?: string;
  provider?: string;
  cwd?: string;
  systemPrompt?: string;
}

export interface PatchSessionRequest {
  title?: string;
  pinned?: boolean;
  archived?: boolean;
}

export interface SkillInfo {
  name: string;
  description: string | null;
  category: string | null;
}

export interface DelegationBackendInfo {
  name: string;
  description?: string;
  available?: boolean;
  builtin?: boolean;
}

export interface DelegationModelMapOption {
  name: string;
  model: string;
  provider?: string;
  description?: string;
}

export interface DelegationRoutingResponse {
  supported: boolean;
  configured: string;
  blockedReason: string | null;
  backends: DelegationBackendInfo[];
  modelMapOptions: DelegationModelMapOption[];
}

export interface ModelProviderOption {
  slug: string;
  name: string;
  apiUrl?: string | null;
  aliases?: string[];
  /** Profiles that supplied this endpoint, for on-demand availability checks. */
  endpointAgentIds?: string[];
  isCurrent: boolean;
  isUserDefined: boolean;
  authenticated: boolean | null;
  models: string[];
  featuredModels: string[];
  /** Model IDs present only as same-host peer-profile discovery hints (not yet verified on this profile). */
  peerDiscoveredModels?: string[];
  capabilities?: Record<string, unknown> | null;
  /** How the provider signs in (`api_key`, `oauth_device_code`, ...), when the gateway says. */
  authType?: string | null;
  /** Name of the environment variable that holds the API key. A name, never a value. */
  keyEnv?: string | null;
  /** The gateway's own setup hint for a provider that is not connected. */
  warning?: string | null;
  /** Model count reported by the gateway; may exceed `models.length`. */
  totalModels?: number | null;
}

export interface ModelOptionsResponse {
  model: string | null;
  provider: string | null;
  providers: ModelProviderOption[];
}

export interface CustomEndpoint {
  id: string;
  name: string;
  apiUrl: string;
  model: string;
  models?: string[] | null;
  /** Declared in the profile's named `providers` mapping; Iris can manage its local commands but not edit it. */
  readOnly?: boolean;
}

export type CustomEndpointRequest =
  | { action: 'list' }
  | { action: 'save'; id: string | null; name: string; api_url: string; model: string }
  | { action: 'delete'; id: string }
  | { action: 'discover'; api_url: string }
  | { action: 'status'; ids: string[] };

export interface CustomEndpointReply {
  bridgeAvailable: boolean;
  writable: boolean;
  endpoints: CustomEndpoint[];
  models: string[];
}

export interface JobRecord {
  id: string;
  hostId: string;
  agentId: string;
  agentName: string;
  name: string | null;
  prompt: string | null;
  scheduleDisplay: string | null;
  schedule: unknown;
  timezone?: string | null;
  enabled: boolean;
  state: string | null;
  model: string | null;
  provider: string | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  pausedReason: string | null;
  /** Outcome of the last finished run as the gateway records it (`ok`, `error`, …). */
  lastStatus?: string | null;
  lastError?: string | null;
  /** The gateway lists a claimed or running execution of the job. Never inferred from the schedule. */
  running?: boolean;
  /**
   * The conversation the job was created from (the gateway's `origin.chat_id`). For a chat on
   * the gateway's own surfaces, Iris included, this is the creating session's id.
   */
  originChatId?: string | null;
  originPlatform?: string | null;
}

/** One past or present run of a job, as the gateway's run history lists it. */
export interface JobRun {
  /** The chat the run left behind; null for a run without one (a script, or one that never began). */
  sessionId: string | null;
  /** Epoch seconds. */
  startedAt: number | null;
  endedAt: number | null;
  running: boolean;
}

export interface JobRuns {
  /** False on a connection that serves no run history (the older HTTP API). */
  supported: boolean;
  /** Newest first. */
  runs: JobRun[];
}

/** One chat a gateway found by its messages, its name or its id. */
export interface MessageSearchHit {
  sessionId: string;
  title: string | null;
  /** The matching line, with each matching word between `>>>` and `<<<`. */
  snippet: string;
  /** Who wrote the matching message; null when the name or the id matched instead. */
  role: string | null;
  /** Last activity of the chat, in epoch seconds. */
  lastActive: number | null;
  archived: boolean;
  /** The words stand next to each other, in the order they were typed. */
  exact: boolean;
}

export interface MessageSearchResult {
  /** False where messages cannot be searched (the older HTTP API, an older Hermes). */
  supported: boolean;
  hits: MessageSearchHit[];
}

export interface AllJobsResponse {
  jobs: JobRecord[];
  errors: AgentFetchError[];
}

export interface SseFrame {
  event: string | null;
  id: string | null;
  data: string;
  json: unknown;
}

export interface RunStreamPayload {
  agentId: string;
  runId: string;
  kind: 'frame' | 'closed' | 'error';
  frame: SseFrame | null;
  error: string | null;
}

export interface SessionGroup {
  key: string;
  label: string;
  sessions: SessionSummary[];
  /** The group is listed without a header and cannot be collapsed. */
  headless?: boolean;
}

/** A file Rust has staged for sending. The webview never sees its content. */
export interface StagedAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  /** `image`: shown to the model. `text`: written into the message. `file`: opened by the agent on its host. */
  kind: 'image' | 'text' | 'file';
  source: string;
  /** Where the file is on this computer. */
  path: string;
  /** Iris made the file (clipboard, screenshot, pasted text). */
  owned: boolean;
  width: number | null;
  height: number | null;
  thumbnail: string | null;
  uploaded: { agentId: string; hostId: string; path: string } | null;
}

/** What the host of an agent can do with attachments. */
export interface HostCapabilities {
  /** The gateway runs on this computer, so files are opened where they are. */
  local: boolean;
  reachable: boolean;
  /** The Iris bridge plugin serves the attachment routes. */
  bridge: boolean;
  uploads: boolean;
  maxUploadBytes: number | null;
  projectFiles: boolean;
  visionLookup: boolean;
  /**
   * Attachments can go with a steer of a running turn: each picture is put on the host first and
   * the steer names its path. True over the session connection, and over the HTTP API where the
   * bridge plugin takes uploads.
   */
  steerAttachments: boolean;
}

/** One chip above the composer input. */
export interface ChatAttachment {
  /** Id of the staged file, or `path:<host path>` for a project file or folder. */
  id: string;
  /** `path`: a file or folder of the project, named by where it is on the agent's host. */
  kind: 'image' | 'text' | 'file' | 'path' | 'url';
  name: string;
  mimeType: string;
  size: number | null;
  /** `upload`, `photos`, `project`, `clipboard`, `paste`, `screenshot`, `drop` or `recent`. */
  source: string;
  /** Small `data:` picture; images only. */
  thumbnail: string | null;
  /** The user's own file on this computer; null for files Iris made and for path references. */
  localPath: string | null;
  hostPath: string | null;
  isDir: boolean;
  status: 'ready' | 'uploading' | 'error';
  /** Upload progress from 0 to 1 while uploading. */
  progress: number | null;
  error: string | null;
  /** The agent whose host holds an uploaded copy. */
  uploadedFor: string | null;
}

/** A picture of a message that was sent, as Rust reports it. */
export interface SentImage {
  /** First 32 hex characters of the SHA-256 of the bytes sent; the gateway names the file after it. */
  hash: string;
  name: string;
  thumbnail: string | null;
}

export interface PersistedMessage {
  id?: string | number;
  session_id?: string;
  role: string;
  content: unknown;
  /** Reader-facing content projected by the gateway (e.g. without compaction or steer wrappers). */
  display_content?: unknown;
  tool_call_id?: string | null;
  tool_calls?: Array<{
    id?: string;
    type?: string;
    function?: { name?: string; arguments?: string };
    name?: string;
    arguments?: unknown;
  }> | null;
  tool_name?: string | null;
  timestamp?: number | string | null;
  token_count?: number | null;
  finish_reason?: string | null;
  reasoning?: string | null;
  reasoning_content?: string | null;
  display_kind?: string | null;
  /** Display-only details of a row; `display_text` is the gateway's own wording of a notice. */
  display_metadata?: { display_text?: unknown } | null;
}

export interface RunUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
}

/**
 * When a run generated output (see `turnTiming.ts`). All times are milliseconds since the
 * epoch. Streamed generation time and active model time are measured on the gateway's event
 * clock when available (otherwise on the local arrival clock); the wait for the first token
 * is always measured on this computer's clock, from the moment the message was sent.
 */
export interface RunTiming {
  /** Local time the message was sent; null when unknown (such as a joined mid-flight run). */
  sentAt: number | null;
  /** Local time the first streamed token of the run arrived. */
  firstTokenSeenAt: number | null;
  /** First token of the stretch being generated now; null while waiting or running tools. */
  phaseTokenAt: number | null;
  /** Generating time of the stretches that have ended (streamed token spans). */
  generationMs: number;
  /** Start of the current active model stretch; null while paused on tools/waits or ended. */
  modelPhaseAt: number | null;
  /** Accumulated active model time (excluding tool, sub-agent, approval, and question waits). */
  modelActiveMs: number;
  /** True while the model is paused waiting on a tool, sub-agent, approval, or clarify prompt. */
  paused: boolean;
  /** Characters of answer and reasoning text streamed so far. */
  streamedChars: number;
  /** Count of distinct streamed token delta events received. */
  tokenEvents: number;
  /** True once streamed `reasoning.delta` chunks have been seen in this run. */
  sawReasoningDelta: boolean;
  /**
   * True when the turn included output whose generation time was not streamed token-by-token
   * (such as tool calls or a non-streamed `reasoning.available` summary).
   */
  hadUnstreamedOutput: boolean;
  /** True when Iris joined a turn that was already under way. */
  joined: boolean;
  /** True when at least one event carried a gateway-supplied timestamp. */
  sawGatewayTimestamp: boolean;
  /** True when a `run.started` or `message.start` event arrived with a gateway timestamp. */
  sawStartWithGatewayTimestamp: boolean;
  lastEventAt: number | null;
  /** The timings are incomplete (the end of the run was not seen on the stream). */
  approximate: boolean;
}

/** How a turn's tokens-per-second rate was measured. */
export type TurnRateBasis = 'stream' | 'model_time' | 'live_estimate';

/** Tokens per second for one turn, measured from its stream. */
export interface TurnRate {
  tokensPerSecond: number;
  /**
   * True when the rate is an estimate or effective rate rather than an exact streamed-delta
   * measurement (while streaming, when measured over active model time, or when the end of
   * the turn was learned by polling).
   */
  approximate: boolean;
  /** What duration `generationMs` measures; absent on older fixtures (treated as `stream`). */
  basis?: TurnRateBasis;
  /** Milliseconds from sending the message to its first token arriving; null when none was seen. */
  timeToFirstTokenMs: number | null;
  /** Output tokens the rate is based on (estimated while streaming). */
  outputTokens: number;
  /** Duration in milliseconds used as the denominator (streamed generation or active model time). */
  generationMs: number;
}

export interface SessionTokenCounts {
  /** Prompt tokens that were not served from the cache. */
  input: number | null;
  /** The whole prompt, cached tokens included. */
  prompt: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  reasoning: number | null;
  total: number | null;
  apiCalls: number | null;
}

/** Per-session figures from the optional gateway bridge plugin. */
export interface SessionMetrics {
  /** False when the gateway does not have the bridge plugin's metrics route. */
  bridgeAvailable: boolean;
  source: 'live' | 'last_turn' | 'stored' | 'none';
  capturedAt: number | null;
  /** The gateway's clock (epoch seconds) when it answered. */
  gatewayNow: number | null;
  model: string | null;
  provider: string | null;
  /** `turn`: one turn's counters. `session`: the session's running totals. */
  tokenScope: 'turn' | 'session';
  tokens: SessionTokenCounts;
  context: {
    /** The provider's token count for the session's most recent model request. */
    used: number;
    max: number;
    /** `used` is the gateway's estimate: the provider reported no usage. */
    estimated: boolean;
    /** `max` is the gateway's default, not a window declared for the model. */
    maxDefaulted: boolean;
    compressions: number;
  } | null;
  cache: {
    /** Epoch seconds on the gateway's clock; 0 means certainly cold; null means unknown. */
    warmUntil: number | null;
    tier: string | null;
    confidence: string | null;
    reason: string | null;
  };
}

export interface RunToolCall {
  /** Unique within the run. The gateway's call id, unless an earlier call of the run has it. */
  id: string;
  /** The gateway's call id, when `id` could not be it. */
  callId?: string;
  tool: string;
  preview: string;
  resultPreview?: string;
  status: 'running' | 'completed' | 'error';
  duration?: number;
  startedAt: number;
}

/**
 * The last things the agent wrote in the turn before the tool call that waits for approval. Its
 * own claim, never a fact about the request. Both null: it wrote nothing.
 */
export interface ApprovalAgentWords {
  reply: string | null;
  reasoning: string | null;
}

export interface RunApprovalRequest {
  runId: string;
  requestId: string | null;
  executionGeneration?: number | null;
  tool: string | null;
  command: string | null;
  description: string | null;
  reason: string | null;
  /** Which rule of the gateway asked, and saved approvals that nearly covered it. */
  why?: string | null;
  choices: string[];
  /** Seconds the gateway waits for an answer before it refuses the action; null when unknown. */
  timeoutSeconds?: number | null;
  /** Local time in milliseconds the request was first seen; null when unknown. */
  requestedAt?: number | null;
  /**
   * Local time in milliseconds after which the gateway no longer waits. Never earlier than the
   * gateway's own deadline: it is counted from when Iris saw the request, not when it was made.
   */
  expiresAt?: number | null;
  /**
   * Whether `requestedAt` is when the request was made (`true`) or only when this client first
   * listed it (`false`). Only an exact start shows a countdown.
   */
  exactStart?: boolean;
  /**
   * Tool calls that may be the one waiting on this approval: the call the gateway named, or
   * else every call still running when the request arrived. Once all of them have ended, the
   * wait is over.
   */
  gatedToolCallIds?: string[];
  /** What the agent wrote before the call that waits. Absent or null: not known. */
  agentSaid?: ApprovalAgentWords | null;
  /** Set once the gateway stopped waiting for an answer to this request. */
  expired?: RunApprovalExpiry | null;
}

/**
 * Why an approval request no longer takes an answer:
 * - `timeout`: the gateway's wait ran out, so the action was refused.
 * - `moved_on`: the agent carried on before the wait ran out (answered elsewhere or cancelled).
 * - `not_pending`: the gateway refused an answer from this client because nothing was waiting.
 */
export interface RunApprovalExpiry {
  reason: 'timeout' | 'moved_on' | 'not_pending';
  /** Local time in milliseconds Iris noticed. */
  at: number;
}

/** A question the agent asks the user in the middle of a turn. */
export interface RunQuestion {
  runId: string;
  requestId: string;
  executionGeneration: number | null;
  question: string;
  /** Offered answers; empty when the agent wants free text only. */
  choices: string[];
  multiSelect: boolean;
  /** Seconds the agent waits before going on without an answer; null when unknown. */
  timeoutSec: number | null;
  /** Local time in milliseconds the question arrived. */
  askedAt: number;
}

export type ApprovalCoverageStatus = 'current' | 'stale' | 'unsupported' | 'unavailable';

export interface AgentApprovalCoverage {
  agentId: string;
  hostId: string;
  status: ApprovalCoverageStatus;
  detail?: string | null;
}

export interface PendingApprovalsResponse {
  approvals: GatewayPendingApproval[];
  coverage: AgentApprovalCoverage[];
}

export interface GatewayPendingApproval {
  agentId: string;
  hostId: string;
  sessionId: string;
  runId: string | null;
  requestId: string;
  executionGeneration: number | null;
  tool: string | null;
  command: string | null;
  description: string | null;
  reason: string | null;
  choices: string[];
  /** Seconds the gateway waits for an answer, when the gateway reports it. */
  timeoutSeconds?: number | null;
}

export interface RespondPendingApprovalRequest {
  sessionId: string;
  requestId: string;
  executionGeneration: number;
  choice: string;
}

export interface DeepLinkTarget {
  sessionId: string;
  agentId: string | null;
  host: string | null;
  profile: string | null;
}

/**
 * One entry of a live run's ordered timeline. Text, reasoning and tool activity are
 * recorded in arrival order so a turn can be rendered as one continuous flow.
 * A `tool` part refers to the entry of `toolCalls` with the same id. `at` is the local
 * time in milliseconds the part began; a text part also records when it last grew.
 */
export type RunPart =
  | { kind: 'text'; id: string; text: string; at?: number; endAt?: number }
  | { kind: 'reasoning'; id: string; text: string; at?: number }
  | { kind: 'note'; id: string; text: string; at?: number }
  | {
      kind: 'steer';
      id: string;
      text: string;
      at?: number;
      attachments?: ChatAttachment[];
      /**
       * Sent while an approval was open, and not read yet: the tool calls it waits for. Removed
       * once they have ended and no approval is open.
       */
      heldBy?: string[];
    }
  | { kind: 'tool'; id: string; at?: number };

export type ActiveRunStatus =
  | 'queued'
  | 'running'
  | 'waiting_for_approval'
  | 'completed'
  | 'cancelled'
  | 'failed'
  | 'interrupted';

/** A temporary per-turn tool-route transition reported on the live run stream (`model.route`). */
export interface RunModelRoute {
  route: string | null;
  action: string | null;
  model: string;
  provider: string | null;
  effort: string | null;
  reason: string | null;
}

export interface ActiveRunState {
  runId: string;
  agentId: string;
  sessionId: string;
  sessionKey: string;
  userText: string;
  attachments: ChatAttachment[];
  /** The message text exactly as it was sent, once the gateway accepted it. */
  sentText?: string | null;
  /** The message's pictures as they were sent. */
  sentImages?: SentImage[];
  status: ActiveRunStatus;
  content: string;
  interim: string[];
  reasoning: string;
  toolCalls: RunToolCall[];
  /** Ordered timeline of everything streamed so far (see `RunPart`). */
  parts: RunPart[];
  pendingApproval: RunApprovalRequest | null;
  /**
   * Requests that arrived while `pendingApproval` was open, oldest first. Each is shown only once
   * the one before it is settled, so a request never replaces the one the user is reading.
   */
  queuedApprovals?: RunApprovalRequest[];
  /**
   * This window's answer already closed a request whose `approval.responded` has not arrived.
   * That event may name no request, and must then not close the one shown next.
   */
  answerUnconfirmed?: boolean;
  /**
   * An approval request the gateway stopped waiting on, kept so its card can say so until the
   * user dismisses it. It never counts as waiting on the user.
   */
  expiredApproval?: RunApprovalRequest | null;
  /** A question of the agent that waits for the user's answer. */
  pendingQuestion?: RunQuestion | null;
  /**
   * Who started the turn. Absent or `user`: a message sent from this window. `automation`:
   * the gateway, when a sub-agent or background process finished. `external`: another client.
   */
  origin?: 'user' | 'automation' | 'external';
  /**
   * For an `automation` turn: the stored kind of the notice that started it, the gateway's own
   * wording of it for a reader (`noticeTitle`) and the text the model was given (`noticeText`).
   */
  noticeKind?: string | null;
  noticeTitle?: string | null;
  noticeText?: string | null;
  /**
   * The turn was already under way when Iris began to follow it. What it did before is in
   * the stored transcript, so only its state is shown live, not its stream.
   */
  joined?: boolean;
  steers: string[];
  pendingSteer: string | null;
  usage: RunUsage | null;
  servedModel: string | null;
  servedProvider: string | null;
  /** The model Iris asked for, as the gateway echoes it back; null when none was sent. */
  requestedModel?: string | null;
  requestedProvider?: string | null;
  /** Currently active temporary tool route during this turn, if any. */
  activeRoute?: RunModelRoute | null;
  /** Temporary tool routes activated during this turn, in order. */
  usedRoutes?: RunModelRoute[];
  error: string | null;
  /** True when the terminal event reported that the gateway persisted this turn in session history. */
  persisted?: boolean;
  lastSeq: number | null;
  /** Size of what the run's events added to this state (see `limitLiveRun`). */
  liveSize?: number;
  reconnectAttempts: number;
  startedAt: number;
  updatedAt: number;
  /** Local time in milliseconds the run reached a terminal status; null while it runs. */
  endedAt?: number | null;
  timing: RunTiming;
}

export type GatewayRestartStage =
  | 'preparing'
  | 'waiting_for_idle'
  | 'stopping'
  | 'starting'
  | 'still_starting';

export interface DeployStatus {
  runningBuildSha: string;
  runningBuildDate: string;
  repoHeadSha: string | null;
  /** App version declared by the checkout the update check reads. */
  repoHeadVersion: string | null;
  /** Commits in that checkout the running build does not contain; null when unknown. */
  commitsBehind: number | null;
  /**
   * Set by the web server when this browser is not a paired device (`iris-web --no-pairing`):
   * it may neither apply an update nor restart the gateway.
   */
  needsPairing?: boolean;
  /** Modification time of the running executable, epoch seconds. */
  runningExeModifiedSecs: number | null;
  isDevMode: boolean;
  repoAvailable: boolean;
  /** True when bundled `iris-gateway-bridge` files are available (checkout or packaged resources). */
  bundledPluginAvailable?: boolean;
  appStale: boolean;
  uiOnlyStale: boolean;
  rustStale: boolean;
  binaryNewerOnDisk: boolean;
  pluginStale: boolean;
  gatewayNeedsRestart: boolean;
  localGatewayHostId: string | null;
  /** The name the user gave that host. Absent from older backends. */
  localGatewayHostName?: string | null;
  localGatewayOnline: boolean;
  localGatewayStatus: string | null;
  buildingApp: boolean;
  /** True while a restart started from Iris is inside its time budget. */
  restartingGateway: boolean;
  /** Stage of a restart started from Iris; `still_starting` once its budget ran out. */
  gatewayRestartStage: GatewayRestartStage | null;
  /** While waiting for idle: live chats Hermes named when it last declined to restart. */
  gatewayRestartLiveSessions?: number | null;
  /** While waiting for idle: Iris can restart at once by interrupting those chats. */
  gatewayRestartCanInterrupt?: boolean;
  gatewayRestartElapsedSecs: number | null;
  buildStage: string | null;
  lastError: string | null;
  activeRuns: number;
}

export interface DeployActionResult {
  action:
    | 'reload_webview'
    | 'building_and_restarting'
    | 'restarting_app'
    | 'restarting_gateway'
    | 'already_in_progress'
    | 'noop'
    | string;
  message: string;
}

// --- Provider sign-in (Settings: Models & providers) ---

/** One provider's sign-in facts from the optional gateway bridge plugin. Never holds a secret. */
export interface ProviderAuthRow {
  id: string;
  name: string;
  authType: string | null;
  /** `external` means sign-in is only possible from a terminal on the gateway host. */
  flow: 'device_code' | 'pkce' | 'api_key' | 'external';
  accountCard: boolean;
  keyEnv: string | null;
  cliCommand: string | null;
  docsUrl: string | null;
  canDeviceLogin: boolean;
  canSetApiKey: boolean;
  loggedIn: boolean | null;
  sourceLabel: string | null;
  expiresAt: string | number | null;
  hasRefreshToken: boolean | null;
  error: string | null;
}

export interface ProviderAuthSnapshot {
  /** False when the gateway does not have the bridge plugin's provider routes. */
  bridgeAvailable: boolean;
  deviceLogin: boolean;
  apiKeyWrite: boolean;
  providers: ProviderAuthRow[];
}

export interface DeviceLoginStart {
  sessionId: string;
  userCode: string;
  verificationUrl: string;
  expiresIn: number;
  pollInterval: number;
}

export interface DeviceLoginStatus {
  status: 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled' | 'error';
  errorMessage: string | null;
  accountEmail: string | null;
}

export interface UpdateCheckResult {
  channel: UpdateChannel;
  currentVersion: string;
  currentSha: string;
  latestVersion: string | null;
  latestSha: string | null;
  latestDate: string | null;
  commitsBehind: number | null;
  updateAvailable: boolean;
  canApplyInApp: boolean;
  mode: 'up_to_date' | 'installer' | 'git_rebuild' | 'external_link';
  releaseUrl: string | null;
  assetName: string | null;
  assetUrl: string | null;
  assetSha256?: string | null;
  repoAvailable: boolean;
  gatewayRestartNeeded: boolean;
  pluginChanged: boolean;
  /** Bridge plugin version carried by the update target, when known beforehand. */
  targetPluginVersion?: string | null;
  /** Bridge plugin code fingerprint carried by the update target, when known beforehand. */
  targetPluginFingerprint?: string | null;
  summary: string;
  checkedAtSecs: number;
}

export interface UpdateApplyResult {
  action: 'up_to_date' | 'rebuilding_app' | 'installer_launched' | 'gateway_restarted' | 'open_url' | 'already_in_progress';
  message: string;
  url: string | null;
}

export interface ActiveSessionHint {
  agentId: string;
  sessionId: string;
}

/** `idle`: the turn had finished, but the session owned background tasks the restart stopped. */
export type RestartSessionStatus = 'running' | 'needs_approval' | 'needs_input' | 'idle';

/** A background task a gateway restart started from Iris stopped (secrets masked, no environment). */
export interface StoppedBackgroundTask {
  taskId: string;
  command: string;
  cwd?: string | null;
  label?: string | null;
  startedAtSecs?: number | null;
  persistOnRelease?: boolean | null;
  /** The command looked like it held a secret; `command` is the masked form. */
  commandWithheld?: boolean;
}

export type RestartSessionState = 'pending' | 'resuming' | 'resumed' | 'reattached' | 'skipped';

export interface RestartSessionEntry {
  agentId: string;
  hostId: string;
  sessionId: string;
  runId?: string | null;
  status: RestartSessionStatus;
  state: RestartSessionState;
  skipReason?: string | null;
  backgroundTasks?: StoppedBackgroundTask[];
  /** Stopped tasks beyond the per-session list limit. */
  backgroundTasksOmitted?: number;
}

export interface RestartResumeCounts {
  pending: number;
  resuming: number;
  resumed: number;
  reattached: number;
  skipped: number;
  failed: number;
}

export interface RestartResumeState {
  restartId: string;
  capturedAtSecs: number;
  ttlSecs: number;
  gatewayRestarted: boolean;
  restartedHostId?: string | null;
  activeSession?: ActiveSessionHint | null;
  sessions: RestartSessionEntry[];
  counts: RestartResumeCounts;
  settled: boolean;
}

export interface RestartResumeSummary {
  restartId: string;
  gatewayRestarted: boolean;
  restartedHostId?: string | null;
  activeSession?: ActiveSessionHint | null;
  pending: number;
  resuming: number;
  resumed: number;
  reattached: number;
  skipped: number;
  failed: number;
  sessionIds: string[];
  resumedSessionIds: string[];
  reattachedSessionIds: string[];
  skippedSessionIds: string[];
  failedSessionIds: string[];
  settled: boolean;
  sessions: RestartSessionEntry[];
}

export type RestartResumeUpdatedEvent = RestartResumeSummary;

export interface PooledAccount {
  id: string;
  label: string;
  authType: string;
  priority: number;
  active: boolean;
  status: 'ready' | 'cooldown' | 'exhausted' | 'error';
  statusDetail: string | null;
  requestCount: number;
}

export interface ProviderAccountPool {
  provider: string;
  name: string;
  accounts: PooledAccount[];
}

/** One plan limit, such as the 5-hour or weekly one. */
export interface UsageWindow {
  label: string;
  /** 0..100. */
  usedPercent: number;
  resetsAt: string | null;
  /** `model` caps one model family only; anything else caps the whole account. */
  scope: string;
}

export interface AccountUsage {
  /** Non-secret id of the login; empty for a provider's only login. */
  id: string;
  label: string;
  /** `ready`, `limited`, `unknown` or `unavailable`. */
  state: string;
  resetsAt: string | null;
  windows: UsageWindow[];
  /** Set when the gateway sent an earlier reading. */
  asOf: string | null;
}

export interface ProviderUsage {
  provider: string;
  name: string;
  /** In the order Hermes tries them. */
  accounts: AccountUsage[];
}

export interface AccountPoolSnapshot {
  bridgeAvailable: boolean;
  agentId: string;
  hostName: string;
  providers: ProviderAccountPool[];
}

// --- Background tasks -------------------------------------------------------------------------

/** `paused` is a task Iris suspended; `killed` one that was stopped rather than ending itself. */
export type BackgroundTaskStatus = 'running' | 'paused' | 'exited' | 'killed';

/**
 * Why background tasks cannot be read from a gateway. `legacy_http_api`: the host is on the
 * HTTP API. `bridge_missing`: the gateway has no (or an older) Iris bridge plugin.
 * `process_registry_unavailable` / `process_registry_failed`: its Hermes version does not
 * expose background processes. `connecting`: Iris is not connected to it yet.
 * `gateway_unavailable`: it did not answer. Other values come from newer gateways.
 */
export type BackgroundTaskUnsupportedReason =
  | 'legacy_http_api'
  | 'bridge_missing'
  | 'process_registry_unavailable'
  | 'process_registry_failed'
  | 'connecting'
  | 'gateway_unavailable'
  | (string & {});

export interface BackgroundTaskCapabilities {
  stop: boolean;
  pause: boolean;
  log: boolean;
}

/** A long-running command an agent started in the background, with the agent it belongs to. */
export interface BackgroundTask {
  /** Unique per gateway (`hostId`), not across gateways. */
  id: string;
  agentId: string;
  agentName: string;
  agentColor: string;
  hostId: string;
  hostName: string;
  profile: string | null;
  /** The session that started the task; null when the gateway does not know it. */
  sessionId: string | null;
  sessionKey: string | null;
  command: string;
  /** The first line of the command, shortened. */
  label: string;
  cwd: string | null;
  status: BackgroundTaskStatus;
  /** Seconds since the epoch. */
  startedAt: number | null;
  exitedAt: number | null;
  /** Run time so far, or the whole run time of a finished task. */
  elapsedSecs: number | null;
  pid: number | null;
  exitCode: number | null;
  /** `exited`, `killed` or `lost` for a finished task. */
  completionReason: string | null;
  /** Found again after a gateway restart: its earlier output is not available. */
  detached: boolean;
  lastOutputLine: string;
  canStop: boolean;
  canPause: boolean;
  canResume: boolean;
}

/** What one agent's gateway answered when asked for its background tasks. */
export interface BackgroundTaskSource {
  agentId: string;
  agentName: string;
  agentColor: string;
  hostId: string;
  hostName: string;
  profile: string | null;
  supported: boolean;
  reason: BackgroundTaskUnsupportedReason | null;
  message: string | null;
  capabilities: BackgroundTaskCapabilities;
  /** The gateway had more tasks than it lists. */
  truncated: boolean;
}

export interface BackgroundTaskList {
  /** True when at least one source can list tasks. */
  supported: boolean;
  /** Running and paused tasks first (newest first), then finished ones. */
  tasks: BackgroundTask[];
  truncated: boolean;
  /** One entry per agent asked, also for those that cannot list tasks. */
  sources: BackgroundTaskSource[];
}

export interface BackgroundTaskOutputOptions {
  /** Lines of the tail to return (the gateway's default is 200, its limit 2000). */
  tailLines?: number;
  maxBytes?: number;
  /** The `cursor` of an earlier answer: return only what was written after it. */
  since?: number;
}

export interface BackgroundTaskOutput {
  supported: boolean;
  reason: BackgroundTaskUnsupportedReason | null;
  message: string | null;
  /** False when the gateway no longer knows the task. */
  found: boolean;
  id: string;
  status: BackgroundTaskStatus | 'not_found' | null;
  exitCode: number | null;
  /** Combined stdout and stderr, without terminal colour codes. */
  output: string;
  /** Pass as `since` to read on from here. */
  cursor: number;
  /** `since` was too old: `output` is the tail again and replaces what was shown. */
  reset: boolean;
  /** Earlier output exists that is not in `output`. */
  truncated: boolean;
  task: BackgroundTask | null;
}

export type BackgroundTaskAction = 'stop' | 'pause' | 'resume';

export interface BackgroundTaskControlResult {
  supported: boolean;
  reason: BackgroundTaskUnsupportedReason | null;
  found: boolean;
  /** The task is now in the state the action asks for. */
  ok: boolean;
  id: string;
  action: BackgroundTaskAction;
  status: BackgroundTaskStatus | 'not_found' | null;
  /**
   * `stopped`, `already_exited`, `paused`, `already_paused`, `resumed`, `not_paused` when `ok`;
   * otherwise `not_found`, `unsupported`, `stop_failed`, `pause_failed`, `resume_failed` or an
   * unsupported reason.
   */
  code: string;
  message: string;
  /** The task after the action; null when it is not known any more. */
  task: BackgroundTask | null;
}
