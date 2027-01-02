<script lang="ts">
  import { isReferenceChip, reconcileStoredChips, sendItems, stagedIdsInUse } from './lib/attachments';
  import { discardAttachment, lookupStaged, pruneAttachments, sendTurn } from './lib/attachmentsIpc';
  import { onDestroy, onMount, tick, untrack, type Snippet } from 'svelte';
  import type { UnlistenFn } from '@tauri-apps/api/event';
  import AccountSwitcherPill from './lib/components/AccountSwitcherPill.svelte';
  import HostFilterStrip from './lib/components/HostFilterStrip.svelte';
  import ChatArea from './lib/components/ChatArea.svelte';
  import ChatWorkspace from './lib/components/ChatWorkspace.svelte';
  import TranscriptError from './lib/components/TranscriptError.svelte';
  import { historyFromMessages, VoiceCall } from './lib/voice/call.svelte';
  import { engineChoices, type CallEngine } from './lib/voice/engines';
  import { fetchVoiceLiveStatus, type VoiceLiveStatus } from './lib/voice/types';
  import { voiceModelNews } from './lib/voice/modelNews.svelte';
  import { hermesUpdates } from './lib/hermesUpdates.svelte';
  import ConfirmDialogHost from './lib/components/ConfirmDialogHost.svelte';
  import GatewayRestartGuardHost from './lib/components/GatewayRestartGuardHost.svelte';
  import CronsWorkspace from './lib/components/CronsWorkspace.svelte';
  import DeployBanner from './lib/components/DeployBanner.svelte';
  import InstallBanner from './lib/components/InstallBanner.svelte';
  import RestartResumeToast from './lib/components/RestartResumeToast.svelte';
  import DownloadToast from './lib/components/DownloadToast.svelte';
  import AddProjectDialog from './lib/components/AddProjectDialog.svelte';
  import ChatLinks from './lib/components/ChatLinks.svelte';
  import RightRailFrame from './lib/components/RightRailFrame.svelte';
  import SubagentCompareModal from './lib/components/SubagentCompareModal.svelte';
  import type { RailAttachment, SessionHistoryFiles } from './lib/rightRailTabs';
  import { diffArtifactId, diffTitle, scratchpadProject } from './lib/changes';
  import { changesApi } from './lib/changesIpc';
  import { extractSessionFilesFromMessages } from './lib/sessionChanges';
  import { parseBrowserSessionLink, resolveDeepLinkTarget } from './lib/deepLink';
  import {
    PAIRED_OPEN_WAIT_MS,
    consumePairedFirstOpen,
    pickLatestPairedSession,
  } from './lib/pairedOpen';
  import { artifactSessionKey, openInArtifacts, registerArtifactRail, setArtifactSession } from './lib/artifacts';
  import { publicAssetUrl } from './lib/publicAsset';
  import PreviewModeMenu, { type PreviewDemoAction } from './lib/components/PreviewModeMenu.svelte';
  import { moveComments } from './lib/fileCommentStore.svelte';
  import {
    askReason,
    holdMessage,
    joinTexts,
    loadHeldMessages,
    storeHeldMessage,
    type HeldMessage,
  } from './lib/heldMessages';
  import { ApprovalReplacedError, denyAndSend, type DenyAndSendResult } from './lib/denyAndSend';
  import { showSandbox, type SandboxConfig } from './lib/sandboxes';
  import { listSandboxes, listenSandboxesChanged } from './lib/sandboxesIpc';
  import RailToggleButton from './lib/components/RailToggleButton.svelte';
  import SearchDialog from './lib/components/SearchDialog.svelte';
  import SessionSidebar from './lib/components/SessionSidebar.svelte';
  import SidebarFrame from './lib/components/SidebarFrame.svelte';
  import TextZoomIndicator from './lib/components/TextZoomIndicator.svelte';
  import StatusBar from './lib/components/StatusBar.svelte';
  import UpdateDialog from './lib/components/UpdateDialog.svelte';
  import WaitingList from './lib/components/WaitingList.svelte';
  import WaitingPopover from './lib/components/WaitingPopover.svelte';
  import {
    approveRun,
    checkAppUpdates,
    createSession,
    deleteSession,
    dismissBridgeUpdateBatch,
    forkSession,
    forkThroughMessage,
    generateSessionTitle,
    getAppBootstrap,
    getBridgeUpdateBatch,
    getConnectionReadiness,
    getHostHealth,
    getHostsHealth,
    installLocalBridgePlugin,
    openExternalUrl,
    restartLocalGateway,
    answerRunQuestion,
    getModelOptions,
    getRun,
    getSession,
    getSessionLinks,
    getRestartResumeState,
    getSessionMessages,
    getSessionSeen,
    getSessionMetrics,
    getSessionModelEvents,
    getTitleCapabilities,
    listAllSessions,
    listAnnouncedTurns,
    listRunningSessions,
    listAgentJobs,
    listPendingApprovals,
    listenCronChanged,
    listSkills,
    listenDeepLink,
    listenHostLinkReady,
    listenRestartResumeUpdated,
    listenRunEvents,
    listenSessionsChanged,
    listenSessionTurns,
    listenSubagentEvents,
    listenSessionCompactions,
    listSessionSubagents,
    loadLocalSessionState,
    missedRunEvents,
    normalizePendingApprovalsResponse,
    patchLocalSessionState,
    patchSession,
    respondPendingApproval,
    runRestartResume,
    saveAgentSettings,
    saveNewSessionDefaults,
    saveSessionSeen,
    setActiveSessionHint,
    setSessionModel,
    steerRun,
    stopRun,
    subscribeRunEvents,
    takePendingDeepLink,
    watchSession,
    type GatewayPushEvent,
  } from './lib/ipc';
  import {
    applySubagentEvent,
    reconcileSubagentRoster,
    subagentSessionKey,
    type SessionSubagentRoster,
    type SubagentEventEnvelope,
  } from './lib/subagents';
  import { summarizeActiveSubagents, type SidebarSubagentSummary } from './lib/sidebarActivity';
  import { compareRun, runMembers } from './lib/agentPaneRuns';
  import type { AnchoredSubagentBatches } from './lib/subagentView';
  import { subagentInspection } from './lib/subagentInspection.svelte';
  import {
    appendRunSteer,
    applyApprovalAnswer,
    ApprovalAnswerLog,
    applyPolledRunStatus,
    applyRunStreamPayload,
    noteMissedPart,
    sawWholeRun,
    buildApprovalResponseBody,
    clearAnsweredQuestion,
    couldAllowQueued,
    createInitialRunState,
    dismissExpiredApproval,
    expireRunApproval,
    isAlreadyResolvedResponse,
    isApprovalAlreadySettled,
    chatReadMark,
    isRunTerminal,
    isSameApproval,
  } from './lib/runs';
  import {
    applyCoalescedRunEvents,
    createStreamCoalescer,
    isCoalescableStreamDelta,
  } from './lib/streamCoalescer';
  import {
    keepAlertsAllowed,
    parseMutedAlerts,
    raiseAlert,
    windowInFront,
    withdrawWaitingAlerts,
    workAlert,
    type AlertKind,
  } from './lib/alerts.svelte';
  import { nextChatWidth, parseChatWidth } from './lib/chatWidth';
  import { parseAgentOrder, parseHostFilter, parseStartupAgentId, resolveStartupView } from './lib/hostFilter';
  import { parseActivityDetail } from './lib/transcript';
  import {
    DEFAULT_SHOW_MESSAGE_TIMESTAMPS,
    DEFAULT_SHOW_MESSAGE_USAGE,
    parseShowMessageTimestamps,
    parseShowMessageUsage,
  } from './lib/messageTime';
  import {
    DEFAULT_MENU_TRANSPARENCY,
    applyMenuTransparency,
    parseMenuTransparency,
    type MenuTransparency,
  } from './lib/menuGlass';
  import { applyTheme, parseTheme, rememberedTheme, type ThemeChoice } from './lib/theme.svelte';
  import { DEFAULT_UPDATE_CHANNEL, parseUpdateChannel } from './lib/updater';
  import {
    DEFAULT_AUTO_RESUME_AFTER_RESTART,
    describeRestartResumeNotice,
    parseAutoResumeAfterRestart,
    resolveRestartReopenSession,
    sessionsToReattachFromResume,
    type RestartResumeNotice,
  } from './lib/restartResume';
  import {
    hasColdUnavailableFavorite,
    isPeerDiscoveredModel,
    parseFavorites,
    resolvePickerEffort,
    type ModelPickerSelection,
    toggleFavorite,
    withSameHostPeerDiscovery,
  } from './lib/modelPicker';
  import {
    EMPTY_AGENT_SETTINGS,
    findAgentOverride,
    setAgentDefaultModel,
    parseAgentSettings,
    peerDiscoveredDefaultCandidate,
    resolveSessionStartModel,
  } from './lib/agentModels';
  import {
    anchorModelNotice,
    deriveModelNotice,
    fallbackMarkerFor,
    switchesOfRun,
    claimSwitches,
    type SwitchOwners,
    rememberNoticeAnchor,
    upsertModelNotice,
  } from './lib/modelNotices';
  import {
    agentsDoneAfterCleanup,
    buildPendingSummary,
    cleanupEmptySessions,
    createPendingRecordsSelector,
    hasComposerContent,
    isEmptyPendingSession,
    leaveSession,
    newPendingSessionId,
    parseLocalSessionState,
    rekeyComposerState,
    removePendingSession,
    restorePendingSessions,
    selectLeftoverCandidates,
    type PendingSession,
  } from './lib/pendingSessions';
  import { parseReasoningEffort, type ReasoningEffort } from './lib/reasoningEffort';
  import type { SettingsUiState } from './lib/settings/types';
  import {
    EMPTY_NEW_SESSION_DEFAULTS,
    parseNewSessionDefaults,
  } from './lib/sessionDefaults';
  import {
    planNewSession,
    sessionProjectPath,
    type NewSessionTrigger,
  } from './lib/quickSession';
  import { resolveNewSessionTarget } from './lib/newSessionTarget';
  import {
    recentSessionFolders,
    startPendingSession,
    startingEffort,
    withChosenModel,
    withDefaultModel,
    withPendingAgent,
    withPendingFolder,
  } from './lib/sessionSetup';
  import { matchesShortcut, shortcutLabel } from './lib/shortcuts';
  import type { ChatResult, SearchAction } from './lib/globalSearch';
  import type { MessageTarget } from './lib/messageSearch';
  import type { SettingsSearchResult } from './lib/settings/settingsSearch';
  import { viewport } from './lib/compactViewport.svelte';
  import { Compactions } from './lib/compaction.svelte';
  import { nextWaitingChat } from './lib/waitingChats';
  import {
    failedItems,
    isAwaitingAnswer,
    mergeApprovalSnapshot,
    summarizeApprovalCoverage,
    unseenNotes,
    waitingItems,
    type ChatLabel,
    type ChatTarget,
    type ExternalApprovalRecord,
    type FailedItem,
  } from './lib/waitingList';
  import { pickDroppedFolder } from './lib/projectFolder';
  import { listenFolderDrops, type FolderDropEvent } from './lib/projectFolderIpc';
  import { confirmGatewayRestart } from './lib/gatewayRestartGuard.svelte';
  import { hideProjects, listenConfigChanged, removeProject, updateHost, updateProject } from './lib/settings/workspaceIpc';
  import { parseProjectPins, pinsForProject } from './lib/projectPins';
  import { parseSavedRequests, requestProject } from './lib/savedRequests';
  import { connectUi } from './lib/uiPreferences';
  import { keepUnchanged, listedRun, overlayRunOnSession, type ListedRun } from './lib/sessionStatus';
  import { inlineMediaCache } from './lib/inlineMedia';
  import {
    buildStartupPrunePatch,
    clearSessionDraft,
    createExistingDraftStore,
    createLocalStatePatchQueue,
    diffLocalSessionState,
    isExistingSessionKey,
    isLocalStatePatchEmpty,
    loadExistingSessionDrafts,
    mergeRestoredExistingDrafts,
    pruneExistingSessionDrafts,
    setSessionDraft,
  } from './lib/drafts';
  import { isPreviewRuntime, isTauriRuntime, onEventsMissed } from './lib/transport';
  import { applyRemoteRunning, overlayRemoteRunning, remoteRunningPollDelay } from './lib/remoteRunning';
  import {
    AUTO_MODEL_BACKOFF_MS,
    TITLE_TIMEOUT_MS,
    NATIVE_GRACE_MS,
    TITLE_WATCH_DELAYS_MS,
    buildFirstTurnMessages,
    buildHistoryMessages,
    canRequestTitle,
    chooseTitleMechanism,
    cleanGeneratedTitle,
    createTitleBackfillQueue,
    describeSessionTitle,
    fallbackTitle,
    isBackfillCandidate,
    isChosenNamingModel,
    isDerivedGatewayTitle,
    isTitleConflictError,
    hasGatewayTitle,
    mergeLiveSummary,
    messagesFromResponse,
    newTitleRecord,
    pruneTitleRecords,
    resolveNamingModel,
    visibleTitle,
    titleRecordsToPersist,
    titleVariants,
  } from './lib/sessionTitles';
  import {
    MAX_TARGETED_SESSION_UPDATES,
    TITLE_FIELDS,
    completeAgentsForPruning,
    isEmptyOrphanedSession,
    isSessionNotFoundError,
    matchesInFlightCreate,
    mergeSessionList,
    planSessionPush,
    preserveSessionPlacement,
    sameSessions,
    sameSessionSummary,
    upsertSessionFront,
    withFields,
    type InFlightCreateSpec,
    type TargetedSessionRef,
  } from './lib/sessionList';
  import {
    activeBridgeUpdateHosts,
    BRIDGE_SUCCESS_NOTICE_SECS,
    bridgeUpdateBatchDoneAt,
    describeBridgeAttention,
    evaluateBridgeUpdateBatch,
    mergeSessionMetrics,
    parseHiddenStatusItems,
    updateAvailable as appUpdateAvailable,
    toSessionMetricsView,
    type SessionMetricsView,
  } from './lib/statusBar';
  import { AccountUsageFeed } from './lib/accountUsageFeed.svelte';
  import { railRequests } from './lib/railRequests.svelte';
  import { settingsFocus } from './lib/settings/settingsFocus.svelte';
  import { terminalAvailable } from './lib/terminalIpc';
  import { finalTurnRate, liveTurnRate } from './lib/turnTiming';
  import {
    canSendDirectly,
    formatRelativeTime,
    isInternalSessionSource,
    isOlderApiChat,
    parseProjectOrderMode,
    resolveProjectPathForSession,
    runsOverSessionConnection,
    sessionConnectionAgents,
  } from './lib/sessions';
  import {
    createEphemeralTurn,
    highestMessageId,
    isOwnRun,
    isRunPersistedInHistory,
    liveMatchContext,
    prunePersistedEphemeralTurns,
    type EphemeralTurn,
    type Turn,
  } from './lib/transcript';
  import {
    forgetSeenMarker,
    isSessionUnread,
    markSessionRead,
    markSessionUnread,
    parseSeenMarkers,
    pruneSeenMarkers,
    reconcileSeenMarkers,
  } from './lib/unread';
  import {
    SIDEBAR_DEFAULT_WIDTH,
    clampSidebarWidth,
    parseCollapsedGroups,
    parseSidebarWidth,
  } from './lib/sidebarLayout';
  import { parseHiddenEnvironmentSections } from './lib/environmentTab';
  import {
    RIGHT_RAIL_CHAT_WIDTH,
    RIGHT_RAIL_DEFAULT_TAB,
    RIGHT_RAIL_DEFAULT_WIDTH,
    RIGHT_RAIL_MIN_WIDTH,
    defaultSecondaryRightRailTab,
    parseRightRailOpen,
    parseRightRailSecondaryTab,
    parseRightRailSplit,
    parseRightRailTab,
    parseRightRailWidth,
    sidebarFitsBesideRail,
  } from './lib/rightRail';
  import {
    NO_SESSION_KEY,
    SANDBOX_TAB,
    closeSandboxByHand,
    endReply,
    followAgentCalls,
    forgetSandboxUse,
    initialRailState,
    moveSandboxUse,
    sandboxCallsBetween,
    selectSandbox,
    selectedSandboxId,
    setRail,
    shownRail,
    usesSandbox,
    type RailState,
  } from './lib/sandboxSessions';
  import { appendBlockToDraft, isLocalBaseUrl } from './lib/terminal';
  import {
    TEXT_ZOOM_DEFAULT,
    applyAppTextSize,
    captureReadingPosition,
    installTextZoomInput,
    parseTextZoom,
    rememberedAppTextSize,
    resolveTextZoom,
    type TextZoomAction,
    type TextZoomInput,
    type ZoomRegion,
  } from './lib/textZoom';
  import type {
    ActiveRunState,
    ActiveSessionHint,
    ActivityDetailMode,
    AgentFetchError,
    JobRecord,
    AgentSettings,
    AgentApprovalCoverage,
    AppBootstrap,
    ChatAttachment,
    CompanionGatewayUpdateBatch,
    ConnectionReadiness,
    SentImage,
    ChatWidthMode,
    DeepLinkTarget,
    DeployStatus,
    FavoriteModel,
    GatewayPendingApproval,
    GroupByDial,
    HostHealthStatus,
    IrisConfig,
    LocalSessionState,
    HiddenProject,
    PendingApprovalsResponse,
    ProjectConfig,
    ModelNotice,
    ModelOptionsResponse,
    ModelSwitchEvent,
    NewSessionDefaults,
    RestartResumeUpdatedEvent,
    OrderByDial,
    OrderDirection,
    PersistedMessage,
    RightRailTabId,
    RunApprovalRequest,
    RunQuestion,
    SessionTurnEvent,
    RunStreamPayload,
    RunUsage,
    SeenMarker,
    SeenMarkers,
    ProjectOrderMode,
    SessionDensity,
    SessionRef,
    SessionSummary,
    SkillInfo,
    ProjectPin,
    SavedRequest,
    SmartFolderRule,
    TitleCapabilities,
    TitleMessage,
    TitleRecord,
    TitleRecords,
    TitleRequest,
    TitleResult,
    TurnRate,
    UiPreferences,
    UpdateChannel,
    UpdateCheckResult,
  } from './lib/types';

  let bootstrap = $state<AppBootstrap | null>(null);
  /** The page runs on sample data because no Iris backend is mounted at its origin. */
  let previewMode = $state(false);
  let error = $state<string | null>(null);
  let actionError = $state<string | null>(null);
  let activeView = $state<'sessions' | 'crons'>('sessions');
  /** A job a chat's job chip asked the Schedules view to show; the view takes it once. */
  let cronsFocusJob = $state<{ agentId: string; jobId: string } | null>(null);

  function openJobInCrons(job: { agentId: string; id: string }) {
    setSettingsOpen(false);
    cronsFocusJob = { agentId: job.agentId, jobId: job.id };
    activeView = 'crons';
  }

  let hostHealth = $state<HostHealthStatus[]>([]);
  // Replaced immutably via mergeSessionList/reconcileSessions; raw avoids deep-proxying thousands of rows.
  let sessions = $state.raw<readonly Readonly<SessionSummary>[]>([]);
  let fetchErrors = $state<AgentFetchError[]>([]);
  let loadingSessions = $state(false);

  let selectedSessionKey = $state<string | null>(null);
  /** The saved host selection persisted in `ui.hostFilter`; null is All hosts. */
  let savedHostFilter = $state<string | null>(null);
  /**
   * True while an in-memory reveal (deep link, search jump, restart reopen, paired first open)
   * or startup agent widens the host view to All hosts without overwriting `savedHostFilter`.
   */
  let hostFilterWidened = $state(false);
  /** The host whose agents and sessions are shown right now; null is All hosts. */
  const hostFilter = $derived(hostFilterWidened ? null : savedHostFilter);
  /** The agent chip currently active in the sidebar; null is All agents. */
  let sidebarAgentFilter = $state<string | null>(null);
  /** The agent whose chip the sidebar opens on (Settings); null is All agents. Applied at startup only. */
  let startupAgentId = $state<string | null>(null);
  /** The new session that was just opened; the chat puts the cursor in its composer once. */
  let composerFocusKey = $state<string | null>(null);
  /** The search over the window, while it is open, and what it starts with. */
  let search = $state<{ query: string } | null>(null);
  /** The message a search result opened: the chat view shows it once and lets go of it. */
  let messageReveal = $state<{ sessionKey: string; target: MessageTarget } | null>(null);
  let settingReveal = $state<SettingsSearchResult | null>(null);
  /** Sessions read on their own, because the session list does not reach that far back. */
  const readAloneKeys = new Set<string>();

  let groupBy = $state<GroupByDial>('updated');
  let orderBy = $state<OrderByDial>('updated');
  let orderDirection = $state<OrderDirection>('desc');
  let density = $state<SessionDensity>('comfortable');
  let projectOrder = $state<string[]>([]);
  let projectOrderMode = $state<ProjectOrderMode>('recent');
  /** Folders left out of the project list. Rust is the only writer, so `currentUi` omits them. */
  let hiddenProjects = $state<HiddenProject[]>([]);
  /** The order the user gave the sidebar's agent chips, as agent ids; empty is as configured. */
  let agentOrder = $state<string[]>([]);
  let smartFolders = $state<SmartFolderRule[]>([]);
  let favoriteModels = $state<FavoriteModel[]>([]);
  /** Requests saved from messages, offered under the message box of a new chat. */
  let savedRequests = $state.raw<SavedRequest[]>([]);
  /** Documents pinned in the Artifacts tab, of all projects. */
  let projectPins = $state.raw<ProjectPin[]>([]);
  let showNewChatIdeas = $state(true);
  let chatWidth = $state<ChatWidthMode>('comfortable');
  let activityDetail = $state<ActivityDetailMode>('compact');
  let showMessageTimestamps = $state(DEFAULT_SHOW_MESSAGE_TIMESTAMPS);
  let showMessageUsage = $state(DEFAULT_SHOW_MESSAGE_USAGE);
  let sidebarWidth = $state(SIDEBAR_DEFAULT_WIDTH);
  let sidebarCollapsed = $state(false);
  let collapsedGroups = $state<string[]>([]);
  // The right rail beside the chat. While it is closed nothing of it is mounted.
  // The rail's window-wide open state and tab, plus the chat sessions that have the Sandbox
  // tab open (see `sandboxSessions.ts`). What is on screen is `shownRightRail`.
  let railState = $state.raw<RailState>(initialRailState(false, RIGHT_RAIL_DEFAULT_TAB));
  let rightRailWidth = $state(RIGHT_RAIL_DEFAULT_WIDTH);
  let rightRailSplit = $state(false);
  let rightRailSecondaryTab = $state<RightRailTabId>(defaultSecondaryRightRailTab(RIGHT_RAIL_DEFAULT_TAB));
  let rightRailMaximized = $state(false);
  let environmentHiddenSections = $state<string[]>([]);
  // Text size of the three regions that are sized independently, in percent.
  // App text size starts from what this webview showed last so startup does not jump.
  let chatTextSize = $state(TEXT_ZOOM_DEFAULT);
  let sidebarTextSize = $state(TEXT_ZOOM_DEFAULT);
  let appTextSize = $state(rememberedAppTextSize());
  const topBarZoomed = $derived(appTextSize > 100);
  $effect(() => applyAppTextSize(appTextSize));
  let zoomIndicator = $state<{ region: ZoomRegion; percent: number; serial: number } | null>(null);
  let zoomIndicatorTimer: ReturnType<typeof setTimeout> | null = null;
  let zoomSaveTimer: ReturnType<typeof setTimeout> | null = null;
  let textZoomInput: TextZoomInput | null = null;
  let statusBarVisible = $state(true);
  /** Items taken off the status bar from its right-click menu. */
  let statusBarHiddenItems = $state<string[]>([]);
  let usageSource = $state('');
  const accountUsageFeed = new AccountUsageFeed();
  let menuTransparency = $state<MenuTransparency>(DEFAULT_MENU_TRANSPARENCY);
  let updateChannel = $state<UpdateChannel>(DEFAULT_UPDATE_CHANNEL);
  let autoResumeAfterRestart = $state(DEFAULT_AUTO_RESUME_AFTER_RESTART);
  /** The kinds of computer alert the user turned off. */
  let mutedAlerts = $state<AlertKind[]>([]);
  let restartResumeNotice = $state<RestartResumeNotice | null>(null);
  let dismissedRestartNoticeId: string | null = null;
  let appliedRestartReopenId: string | null = null;
  let startupHasDeepLink = $state(false);
  let startupLinkChecked = $state(false);
  /**
   * True during the first opening of a newly paired browser while Iris waits for the session
   * list so it can open the latest ordinary chat instead of an empty new chat.
   */
  let pairedOpenConsumed = false;
  let pairedOpenPending = $state(false);
  let pairedOpenTimer: ReturnType<typeof setTimeout> | null = null;
  let lastActiveSessionHintKey: string | null = null;
  let updateCheck = $state<UpdateCheckResult | null>(null);
  let updateChecking = $state(false);
  let updateCheckError = $state<string | null>(null);
  let updateDialogOpen = $state(false);
  let updateCheckTimer: ReturnType<typeof setInterval> | null = null;
  let bridgeUpdateBatch = $state<CompanionGatewayUpdateBatch | null>(null);
  let bridgeBatchPollTimer: ReturnType<typeof setInterval> | null = null;

  async function refreshBridgeUpdateBatch() {
    try {
      bridgeUpdateBatch = await getBridgeUpdateBatch();
    } catch {
      // Ignore transient read errors; next refresh retries cleanly.
    }
  }

  async function handleDismissBridgeUpdateBatch() {
    bridgeUpdateBatch = null;
    try {
      await dismissBridgeUpdateBatch();
    } catch {
      // Keep UI dismissed even if backend already cleared it.
    }
  }
  // The stylesheet reads the level from the root element (theme/glass.css).
  $effect(() => applyMenuTransparency(menuTransparency));
  // As it was last seen here until the saved preferences are read, so a start does not flash.
  let theme = $state<ThemeChoice>(rememberedTheme());
  $effect(() => applyTheme(theme));

  const activeHermesHost = $derived.by(() => {
    const selectedHostId = selectedSession?.hostId ?? null;
    if (selectedHostId) {
      const match = hostHealth.find((h) => h.hostId === selectedHostId && h.version);
      if (match) return match;
    }
    const isLocal = (h: HostHealthStatus) =>
      /\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/i.test(`${h.baseUrl}/`);
    return (
      hostHealth.find((h) => isLocal(h) && h.online && h.version) ??
      hostHealth.find((h) => h.online && h.version) ??
      hostHealth.find((h) => h.version) ??
      null
    );
  });

  $effect(() => {
    const hosts = hostHealth;
    untrack(() => hermesUpdates.check(hosts));
  });

  async function refreshAppUpdateCheck(channel: UpdateChannel = updateChannel) {
    if (updateChecking) return;
    updateChecking = true;
    updateCheckError = null;
    try {
      updateCheck = await checkAppUpdates(channel);
    } catch (err) {
      updateCheckError = err instanceof Error ? err.message : String(err);
    } finally {
      updateChecking = false;
    }
  }

  function openUpdateDialog(freshCheck?: UpdateCheckResult | null) {
    if (freshCheck) {
      updateCheck = freshCheck;
      updateCheckError = null;
    }
    updateDialogOpen = true;
    // The last check can be minutes old: ask again rather than open on "up to date".
    if (!freshCheck && !updateCheck?.updateAvailable && !updateChecking) {
      void refreshAppUpdateCheck(updateChannel);
    }
  }

  /**
   * Take over saved interface preferences: all of them at startup, and afterwards the
   * shared ones another device changed. Only the keys present in `ui` are applied, so
   * which keys arrive is decided in `uiPreferences.ts` and nowhere here.
   */
  function applyUi(ui: Partial<UiPreferences>) {
    if (!bootstrap) return;
    const { config } = bootstrap;
    if ('groupBy' in ui && ui.groupBy) groupBy = ui.groupBy;
    if ('orderBy' in ui && ui.orderBy) orderBy = ui.orderBy;
    if ('orderDirection' in ui && ui.orderDirection) orderDirection = ui.orderDirection;
    if ('density' in ui && ui.density) density = ui.density;
    if ('projectOrder' in ui) projectOrder = ui.projectOrder ?? [];
    if ('hiddenProjects' in ui) hiddenProjects = ui.hiddenProjects ?? [];
    if ('smartFolders' in ui) smartFolders = ui.smartFolders ?? [];
    if ('projectOrderMode' in ui) projectOrderMode = parseProjectOrderMode(ui.projectOrderMode, projectOrder);
    if ('agentOrder' in ui) agentOrder = parseAgentOrder(ui.agentOrder);
    if ('favoriteModels' in ui) favoriteModels = parseFavorites(ui.favoriteModels);
    if ('savedRequests' in ui) savedRequests = parseSavedRequests(ui.savedRequests);
    if ('projectPins' in ui) projectPins = parseProjectPins(ui.projectPins);
    if ('showNewChatIdeas' in ui) showNewChatIdeas = ui.showNewChatIdeas !== false;
    if ('chatWidth' in ui) chatWidth = parseChatWidth(ui.chatWidth);
    if ('activityDetail' in ui) activityDetail = parseActivityDetail(ui.activityDetail);
    if ('showMessageTimestamps' in ui) showMessageTimestamps = parseShowMessageTimestamps(ui.showMessageTimestamps);
    if ('showMessageUsage' in ui) showMessageUsage = parseShowMessageUsage(ui.showMessageUsage);
    if ('sidebarWidth' in ui) sidebarWidth = parseSidebarWidth(ui.sidebarWidth);
    if ('sidebarCollapsed' in ui) sidebarCollapsed = ui.sidebarCollapsed === true;
    if ('collapsedGroups' in ui) collapsedGroups = parseCollapsedGroups(ui.collapsedGroups);
    const allowTerminal = terminalAvailable();
    if ('rightRailOpen' in ui) {
      const parsedTab = parseRightRailTab(ui.rightRailTab);
      railState = initialRailState(
        parseRightRailOpen(ui.rightRailOpen),
        !allowTerminal && parsedTab === 'terminal' ? RIGHT_RAIL_DEFAULT_TAB : parsedTab,
      );
    }
    if ('rightRailWidth' in ui) rightRailWidth = parseRightRailWidth(ui.rightRailWidth);
    if ('rightRailSplit' in ui) rightRailSplit = parseRightRailSplit(ui.rightRailSplit);
    if ('rightRailSecondaryTab' in ui) {
      const parsedSecondary = parseRightRailSecondaryTab(ui.rightRailSecondaryTab, railState.tab);
      rightRailSecondaryTab =
        !allowTerminal && parsedSecondary === 'terminal'
          ? defaultSecondaryRightRailTab(railState.tab)
          : parsedSecondary;
    }
    if ('environmentHiddenSections' in ui) {
      environmentHiddenSections = parseHiddenEnvironmentSections(ui.environmentHiddenSections);
    }
    if ('chatTextSize' in ui) chatTextSize = parseTextZoom(ui.chatTextSize);
    if ('sidebarTextSize' in ui) sidebarTextSize = parseTextZoom(ui.sidebarTextSize);
    if ('appTextSize' in ui) appTextSize = parseTextZoom(ui.appTextSize);
    if ('statusBarVisible' in ui) statusBarVisible = ui.statusBarVisible !== false;
    if ('statusBarHiddenItems' in ui) statusBarHiddenItems = parseHiddenStatusItems(ui.statusBarHiddenItems);
    if ('usageSource' in ui) usageSource = typeof ui.usageSource === 'string' ? ui.usageSource : '';
    if ('theme' in ui) theme = parseTheme(ui.theme);
    if ('menuTransparency' in ui) menuTransparency = parseMenuTransparency(ui.menuTransparency);
    if ('updateChannel' in ui) updateChannel = parseUpdateChannel(ui.updateChannel);
    if ('autoResumeAfterRestart' in ui) autoResumeAfterRestart = parseAutoResumeAfterRestart(ui.autoResumeAfterRestart);
    if ('mutedAlerts' in ui) mutedAlerts = parseMutedAlerts(ui.mutedAlerts);
    if ('startupAgentId' in ui) startupAgentId = parseStartupAgentId(ui.startupAgentId);
    if ('hostFilter' in ui) {
      const next = parseHostFilter(ui.hostFilter, config.hosts);
      if (next !== savedHostFilter) hostFilterWidened = false;
      savedHostFilter = next;
    }
    if ('newSessionDefaults' in ui) newSessionDefaults = parseNewSessionDefaults(ui.newSessionDefaults);
  }

  /** Reads, saves and follows the preferences, each key where it lives (device or shared). */
  const uiConnection = connectUi({ apply: applyUi, current: currentUi });

  /** The complete `ui` section as it stands now. */
  function currentUi(): UiPreferences {
    return {
      groupBy,
      orderBy,
      orderDirection,
      density,
      projectOrder,
      projectOrderMode,
      agentOrder,
      smartFolders,
      favoriteModels,
      savedRequests,
      projectPins,
      showNewChatIdeas,
      chatWidth,
      activityDetail,
      showMessageTimestamps,
      showMessageUsage,
      sidebarWidth,
      sidebarCollapsed,
      collapsedGroups,
      chatTextSize,
      sidebarTextSize,
      appTextSize,
      statusBarVisible,
      statusBarHiddenItems,
      usageSource,
      theme,
      menuTransparency,
      updateChannel,
      autoResumeAfterRestart,
      mutedAlerts,
      rightRailOpen: railState.open,
      rightRailWidth,
      rightRailTab: railState.tab,
      rightRailSplit,
      rightRailSecondaryTab,
      environmentHiddenSections,
      hostFilter: savedHostFilter,
      // An empty string clears the saved value; leaving the key out would keep it.
      startupAgentId: startupAgentId ?? '',
    };
  }

  function refreshAccountUsage() {
    if (accountUsageAgentId) accountUsageFeed.refresh(accountUsageAgentId);
  }

  const accountUsageAgentId = $derived.by(
    () => selectedSession?.agentId ?? bootstrap?.config.agents[0]?.id ?? null,
  );
  const accountUsageReadMark = $derived.by(() => chatReadMark(selectedSession, selectedRun));
  $effect(() => {
    void accountUsageReadMark;
    void selectedSessionKey;
    const enabled =
      statusBarVisible &&
      !statusBarHiddenItems.includes('account-usage') &&
      Boolean(bootstrap);
    const agentId = accountUsageAgentId;
    if (!enabled || !agentId) return;
    untrack(() => accountUsageFeed.show(agentId));
  });

  /** Select a host, or All hosts with null, and remember the choice. */
  function setHostFilter(next: string | null) {
    const changedSaved = next !== savedHostFilter;
    const hadOverride = hostFilterWidened;
    if (!changedSaved && !hadOverride) return;
    hostFilterWidened = false;
    savedHostFilter = next;
    if (changedSaved && bootstrap) void persistUiQuietly();
  }

  /** How long the size note stays up; matches the `iris-zoom-indicator` animation. */
  const ZOOM_INDICATOR_MS = 1400;
  /** A turning wheel changes the size many times a second; the file is written once after. */
  const ZOOM_SAVE_DELAY_MS = 400;

  /**
   * Set one region's text size. This is the single path for the wheel, the keyboard and
   * the Settings controls, so all three always agree. The reading position of the region's
   * scrollers is recorded before the change and put back once the new size is laid out.
   * Returns whether the size changed.
   */
  function setTextZoom(region: ZoomRegion, action: TextZoomAction, announce: boolean): boolean {
    const current =
      region === 'chat' ? chatTextSize : region === 'sidebar' ? sidebarTextSize : appTextSize;
    const next = resolveTextZoom(current, action);
    if (announce) {
      // Shown even when the size is already at a limit, so the limit is visible.
      zoomIndicator = { region, percent: next, serial: (zoomIndicator?.serial ?? 0) + 1 };
      if (zoomIndicatorTimer) clearTimeout(zoomIndicatorTimer);
      zoomIndicatorTimer = setTimeout(() => {
        zoomIndicator = null;
        zoomIndicatorTimer = null;
      }, ZOOM_INDICATOR_MS);
    }
    if (next === current) return false;
    const restoreReadingPosition = captureReadingPosition(document, region);
    if (region === 'chat') chatTextSize = next;
    else if (region === 'sidebar') sidebarTextSize = next;
    else appTextSize = next;
    void tick().then(restoreReadingPosition);
    return true;
  }

  /** Change a size from the wheel or the keyboard: note it on screen, save shortly after. */
  function nudgeTextZoom(region: ZoomRegion, action: TextZoomAction) {
    if (!bootstrap || !setTextZoom(region, action, true)) return;
    if (zoomSaveTimer) clearTimeout(zoomSaveTimer);
    zoomSaveTimer = setTimeout(() => {
      zoomSaveTimer = null;
      void persistUiQuietly();
    }, ZOOM_SAVE_DELAY_MS);
  }

  // Every write replaces the whole section. A slow expand/collapse save must not
  // overwrite a later edit or restore a removed folder.
  let uiWrites = Promise.resolve();
  function saveCurrentUi() {
    const write = uiWrites.then(async () => {
      await uiConnection.save();
    });
    uiWrites = write.catch(() => {});
    return write;
  }

  async function persistUiQuietly() {
    try {
      await saveCurrentUi();
    } catch {
      // Non-fatal UI pref write error
    }
  }
  let newSessionDefaults = $state<NewSessionDefaults>({ ...EMPTY_NEW_SESSION_DEFAULTS });
  /** Default and fallback models, for all agents and per agent (Settings, Agents). */
  let agentSettings = $state<AgentSettings>(EMPTY_AGENT_SETTINGS);
  /** Notices that a turn ran on another model than it started on, by session. In memory only. */
  let modelNoticesBySession = $state<Record<string, readonly ModelNotice[]>>({});
  /**
   * The newest run seen for each session, and the run whose fallback marker the user ended by
   * picking a model. The composer's fallback marker follows the latest run only (see
   * `fallbackMarkerFor`). In memory only.
   */
  let latestRunIdBySession = $state<Record<string, string>>({});
  let fallbackDismissedBySession = $state<Record<string, string>>({});

  function noteLatestRun(key: string, runId: string) {
    if (latestRunIdBySession[key] !== runId) {
      latestRunIdBySession = { ...latestRunIdBySession, [key]: runId };
    }
  }

  // The Settings view is mounted only while open; the last section is remembered.
  let settingsOpen = $state(false);
  let settingsSectionId = $state('appearance');
  /** Counts requests for one page since Settings was opened; 0 while nobody asked for one. */
  let settingsPageRequest = $state(0);
  const settingsShortcut = shortcutLabel('app.openSettings');
  let focusBeforeSettings: HTMLElement | null = null;

  /** Open or close Settings. Closing hands focus back to where it was before opening. */
  function setSettingsOpen(open: boolean) {
    if (open === settingsOpen || (open && !bootstrap)) return;
    if (open) {
      settingsPageRequest = 0;
      focusBeforeSettings =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      settingsOpen = true;
      return;
    }
    settingsOpen = false;
    const target = focusBeforeSettings;
    focusBeforeSettings = null;
    // After the update, so the workspace underneath is no longer inert.
    void tick().then(() => {
      if (target?.isConnected) target.focus();
    });
  }

  // Durable M3 state keyed by sessionKey (`${agentId}:${sessionId}`) so switching sessions
  // never drops active streams, tool approvals, drafts, or attachments.
  let activeRuns = $state<Record<string, ActiveRunState>>({});
  /** Completed turns that the gateway did not persist to session storage (e.g. slash command replies), by sessionKey. */
  let ephemeralTurnsBySession = $state<Record<string, EphemeralTurn[]>>({});
  let gatewayApprovalRecords = $state<ExternalApprovalRecord[]>([]);
  /** Per-agent approval verification status from the latest refresh. */
  let approvalCoverage = $state<Record<string, AgentApprovalCoverage>>({});
  /** The last whole-fleet or per-host listing of approvals failed: the one before it is still shown. */
  let allApprovalsUnread = $state(false);
  let unreadApprovalHosts = $state.raw<ReadonlySet<string>>(new Set());
  const approvalsUnread = $derived(allApprovalsUnread || unreadApprovalHosts.size > 0);
  /** Bumped whenever approvals change so a stale full-fleet listing cannot overwrite a newer per-host answer. */
  let approvalsSeq = 0;
  /**
   * Approvals listed by the gateway (outside this window's runs) that stopped waiting, by
   * `agentId:sessionId:requestId`. They are left out of the waiting counts even if a later
   * listing still has them, and keep an expired card until dismissed.
   */
  let closedExternalApprovals = $state<
    Record<string, { sessionKey: string; card: RunApprovalRequest | null }>
  >({});
  /** When each listed approval was first seen here, by `agentId:sessionId:requestId`. */
  const externalApprovalFirstSeen = new Map<string, number>();
  /** Approval requests this window already answered: tells a double click from an expiry. */
  const approvalAnswers = new ApprovalAnswerLog();
  let historyVersions = $state<Record<string, number>>({});
  /** Extracted file mutations from the currently open session's loaded transcript (lightweight summary only). */
  let sessionHistoryFiles = $state.raw<SessionHistoryFiles | null>(null);
  let loadingHistory = $state(false);
  let lastUsageBySession = $state<Record<string, RunUsage>>({});
  let draftsBySession = $state<Record<string, string>>({});
  let attachmentsBySession = $state<Record<string, ChatAttachment[]>>({});
  /** The message each chat holds until its agent has finished ("Send when done"). */
  let heldBySession = $state.raw<Record<string, HeldMessage>>({});

  // Status bar data. Session figures are fetched on events (a session comes into view, a tool
  // finishes, a turn ends, the gateway reconnects), never on a timer. The update check is the
  // one the update banner already runs; the banner reports each answer here.
  let metricsBySession = $state<Record<string, SessionMetricsView>>({});
  let lastRateBySession = $state<Record<string, TurnRate>>({});
  /** `last_turn` `capturedAt` already seen for a session when each run began. */
  const priorMetricsCapturedAtByRunId = new Map<string, number | null>();
  /** Completed turns that reported no stream `usage.output_tokens`, awaiting bridge metrics. */
  const pendingRateFallbackBySession = new Map<
    string,
    {
      runId: string;
      timing: ActiveRunState['timing'];
      startedAt: number;
      priorCapturedAt: number | null;
    }
  >();
  /** Maximum clock/rounding jitter tolerated when matching a bridge snapshot to a run's start. */
  const RATE_FALLBACK_CLOCK_SLACK_MS = 250;
  let deployStatus = $state<DeployStatus | null>(null);
  let deployCheckedAtMs = $state<number | null>(null);
  let deployRevealRequest = $state(0);
  const metricsFetchedAt = new Map<string, number>();
  const metricsInFlight = new Set<string>();
  const metricsQueued = new Set<string>();
  /** Least time between two fetches triggered by tool activity in one session. */
  const METRICS_TOOL_INTERVAL_MS = 5000;

  // Per-agent caches for live `/v1/skills` and `/api/model/options`
  let skillsByAgent = $state<Record<string, SkillInfo[]>>({});
  let loadingSkillsByAgent = $state<Record<string, boolean>>({});
  // Raw per-profile model options cache (never overwritten with merged peer lists).
  let modelOptionsByAgent = $state<Record<string, ModelOptionsResponse>>({});
  /** Tracks one-shot target-profile verification refreshes when a saved default is peer-discovered. */
  const peerDefaultVerifyTried = new Set<string>();
  const modelOptionsGeneration = new Map<string, number>();
  let loadingModelsByAgent = $state<Record<string, boolean>>({});

  let subagentsBySession = $state<Record<string, SessionSubagentRoster>>({});
  const activeSubagentsBySession = $derived.by(() => {
    const out: Record<string, SidebarSubagentSummary> = {};
    for (const [key, roster] of Object.entries(subagentsBySession)) {
      const summary = summarizeActiveSubagents(roster);
      if (summary) out[key] = summary;
    }
    return out;
  });
  /** The compare view is open on the run of these workers, with this one first. */
  let compareSubagents = $state<{ runIds: string[]; subagentId?: string } | null>(null);
  /** The turns the chat on screen anchors its workers to: they decide what is one run. */
  let anchoredSubagents = $state.raw<AnchoredSubagentBatches | null>(null);
  let lastSubagentSessionKey: string | null = null;

  let unlistenRunEvents: UnlistenFn | null = null;
  let unlistenSessionTurns: UnlistenFn | null = null;
  let unlistenSubagentEvents: UnlistenFn | null = null;
  let unlistenSessionCompactions: UnlistenFn | null = null;
  const compactions = new Compactions();
  let unlistenSessionsChanged: UnlistenFn | null = null;
  let unlistenHostLinkReady: UnlistenFn | null = null;
  let unlistenCronChanged: UnlistenFn | null = null;
  let unlistenRestartResumeUpdated: UnlistenFn | null = null;
  let gatewayPushRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingFullGatewayRefresh = false;
  const pendingChangedSessions = new Map<string, TargetedSessionRef>();
  const pendingDeletedSessionKeys = new Set<string>();
  const lastSessionChangeSeq = new Map<string, number>();
  let fullRefreshGeneration = 0;
  const latestTargetedSessionSeq = new Map<string, number>();
  let targetedSessionSeq = 0;
  let approvalFetchSeq = 0;
  let latestFullApprovalSeq = 0;
  const latestTargetedApprovalSeq = new Map<string, number>();
  let unlistenStreamReconnect: (() => void) | null = null;
  /**
   * Agents whose conversations run over their gateway's own session connection (a gateway on
   * this computer). On that connection the gateway starts a turn by itself when a sub-agent
   * or background process finishes, and Iris is told about it.
   */
  let connectionAgents = $state<ReadonlySet<string>>(new Set());
  /** What each agent's gateway says about live voice; null when it offers none. */
  let voiceStatusByAgent = $state<Record<string, VoiceLiveStatus | null>>({});
  /** The chat the voice call talks to, from the call's start until it ends. */
  let voiceSessionKey = $state<string | null>(null);
  const voiceSession = () => sessionsWithLiveStatus.find((s) => sessionKey(s) === voiceSessionKey) ?? null;
  /** The call's chat, for a request it makes; gone only if the chat was removed under the call. */
  function voiceTarget(): SessionSummary {
    const target = voiceSession();
    if (!target) throw new Error('The chat of this voice call is no longer open.');
    return target;
  }
  const voiceCall = new VoiceCall({
    get agentId() {
      return voiceTarget().agentId;
    },
    seedHistory: async () => {
      const target = voiceTarget();
      if (target.localOnly) return [];
      return historyFromMessages(messagesFromResponse(await getSessionMessages(target.agentId, target.id, 30)));
    },
    chat: () => voiceSessionKey,
    submit: (text, context, correction) => handleSendTurn(voiceTarget(), text, [], { context, correction }),
    steer: (text) => handleSteerTurn(voiceTarget(), text, [], true),
    stop: () => handleStopTurn(voiceTarget()),
  });
  // The call follows its chat's turn: a hand-off's reply is read out from it.
  $effect(() => {
    voiceCall.observeRun(voiceSessionKey ? (activeRuns[voiceSessionKey] ?? null) : null);
  });
  // Leaving the chat hangs up: the call belongs to the chat on screen.
  $effect(() => {
    if (voiceSessionKey && selectedSessionKey !== voiceSessionKey) voiceCall.end();
  });
  $effect(() => {
    if (!voiceCall.active) voiceSessionKey = null;
  });
  // Why the last call ended is said in the chat it was in, not in the next one opened.
  $effect(() => {
    void selectedSessionKey;
    untrack(() => {
      if (!voiceCall.active) voiceCall.notice = null;
    });
  });
  /** The agent's Voice settings stored a choice: the voice button follows the new status. */
  function applyVoiceSettings(event: Event) {
    const { agentId, status } = (
      event as CustomEvent<{ agentId: string; status: VoiceLiveStatus | null }>
    ).detail;
    voiceStatusByAgent = { ...voiceStatusByAgent, [agentId]: status };
  }
  function startVoiceCall(s: SessionSummary, engine: CallEngine) {
    voiceSessionKey = sessionKey(s);
    voiceModelNews.dismiss(s.hostId, engine);
    void voiceCall.start(engine);
  }
  /** Agents whose gateway is known to take attachments with a steer. Unknown means no. */
  /** When the transcript of a turn followed from the middle was last reloaded, by session. */
  const joinedReloadAt = new Map<string, number>();
  const JOINED_RELOAD_INTERVAL_MS = 3000;
  // The configured sandboxes, to open the rail when an agent starts working in one and to
  // show their tab. Null until they have been read.
  let agentSandboxes = $state.raw<SandboxConfig[] | null>(null);
  let unlistenSandboxes: (() => void) | null = null;
  const NO_TABS: readonly RightRailTabId[] = [];
  const SANDBOX_ONLY: readonly RightRailTabId[] = [SANDBOX_TAB];
  // Sessions with a turn in progress that this window is not streaming (see remoteRunning.ts).
  let remoteRunning = $state<ReadonlySet<string>>(new Set());
  let remoteRunningTimer: ReturnType<typeof setTimeout> | null = null;
  let remoteRunningStopped = false;
  const remoteRunningRefreshedFor = new Set<string>();
  let unlistenDeepLink: UnlistenFn | null = null;
  let unlistenConfigChanged: UnlistenFn | null = null;
  let unlistenFolderDrops: UnlistenFn | null = null;
  const runIdToSessionKey = new Map<string, string>();
  const reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function sessionKey(s: Pick<SessionSummary, 'agentId' | 'id'>): string {
    return `${s.agentId}:${s.id}`;
  }

  // New sessions that exist only in Iris: nothing is created on the gateway until the first
  // message is sent, so an empty one can be dropped without a trace (see pendingSessions.ts).
  let pendingSessions = $state<PendingSession[]>([]);
  /** Empty gateway sessions Iris created but could not delete yet; retried on launch. */
  let orphanedSessions = $state<SessionRef[]>([]);
  /** Agents whose one-time cleanup of old empty sessions has finished. */
  let leftoverCleanupAgents = $state<string[]>([]);
  let localStateLoaded = $state(false);
  /** In-flight requests and names to keep across refreshes; see "Session names" below. */
  let titleRecords = $state.raw<Readonly<Record<string, Readonly<TitleRecord>>>>({});
  let titleCapsByAgent = $state<Record<string, TitleCapabilities>>({});
  /** Pending sessions whose first message is being sent; never discarded meanwhile. */
  const sendingPendingKeys = new Set<string>();
  /** When the first message of a pending session went out (Unix seconds), while it is sent. */
  let firstTurnSentAt = $state<Record<string, number>>({});
  /** When Iris created a session, so a session list requested before that cannot drop it. */
  const createdHereAtMs = new Map<string, number>();
  /**
   * In-flight `createSession` calls whose gateway session id is not known yet. While any call
   * is in flight for an agent, previously unknown empty sessions for that agent arriving via
   * push or refresh are held out of `sessions` in `heldDuringCreate` until `createSession`
   * settles so the sidebar never shows two "Untitled session" rows during slow creates.
   */
  interface InFlightCreate extends InFlightCreateSpec {
    id: number;
  }
  let nextInFlightCreateId = 0;
  const inFlightCreates: InFlightCreate[] = [];
  const heldDuringCreate = new Map<string, SessionSummary>();
  /**
   * Gateway session keys created by an in-flight `sendFirstTurn` that have not yet replaced
   * their local pending placeholder. Suppressed from targeted pushes and full refreshes so the
   * sidebar never shows both the pending placeholder and the newly created row at once.
   */
  const stagingSessionKeys = new Set<string>();
  /** Unused gateway sessions currently being deleted after a failed first-turn send. */
  const deletingUnusedSessionKeys = new Set<string>();
  /** When an unused gateway session finished deleting, so older refreshes cannot resurrect it. */
  const deletedUnusedAtMs = new Map<string, number>();

  function isHardSuppressedKey(key: string, requestedAtMs?: number): boolean {
    if (stagingSessionKeys.has(key) || deletingUnusedSessionKeys.has(key)) return true;
    const deletedAt = deletedUnusedAtMs.get(key);
    if (deletedAt !== undefined) {
      return requestedAtMs === undefined ? true : deletedAt >= requestedAtMs;
    }
    return false;
  }

  function isOrphanedSessionKey(key: string): boolean {
    return orphanedSessions.some((r) => `${r.agentId}:${r.sessionId}` === key);
  }

  function forgetOrphanedSessionKey(key: string) {
    if (!isOrphanedSessionKey(key)) return;
    orphanedSessions = orphanedSessions.filter((r) => `${r.agentId}:${r.sessionId}` !== key);
  }

  /** Hide a freshly created gateway session until `sendFirstTurn` finishes promoting or rolling it back. */
  function beginStagingCreatedSession(key: string) {
    stagingSessionKeys.add(key);
    heldDuringCreate.delete(key);
    latestTargetedSessionSeq.set(key, ++targetedSessionSeq);
    pendingChangedSessions.delete(key);
    if (rawSession(key)) {
      sessions = sessions.filter((item) => sessionKey(item) !== key);
    }
    setSeenMarkers(forgetSeenMarker(seenMarkers, key));
  }

  /**
   * End an in-flight `createSession` hold: stage the returned key (if creation succeeded) and
   * release any other held sessions for the same agent that turned out not to be ours.
   */
  function finishInFlightCreate(hold: InFlightCreate, createdKey: string | null) {
    const idx = inFlightCreates.indexOf(hold);
    if (idx >= 0) inFlightCreates.splice(idx, 1);
    if (createdKey) {
      beginStagingCreatedSession(createdKey);
    }
    for (const [key, held] of [...heldDuringCreate]) {
      if (held.agentId !== hold.agentId) continue;
      if (isHardSuppressedKey(key)) {
        heldDuringCreate.delete(key);
        continue;
      }
      const live = hasLiveRun(key) || remoteRunning.has(key);
      if (isOrphanedSessionKey(key)) {
        if (isEmptyOrphanedSession(held, live)) {
          heldDuringCreate.delete(key);
          continue;
        }
        forgetOrphanedSessionKey(key);
      }
      const stillHeld = matchesInFlightCreate(held, inFlightCreates, {
        known: Boolean(rawSession(key)),
        hasLiveRun: live,
      });
      if (!stillHeld) {
        heldDuringCreate.delete(key);
        if (!rawSession(key)) replaceSession(held);
      }
    }
  }
  // Order overlapping list, summary and rename answers, including within a single millisecond.
  let titleRevision = 0;
  const renamedAt = new Map<string, number>();

  const pendingSummaries = $derived.by(() => {
    if (!bootstrap) return [] as SessionSummary[];
    const { agents, projects } = bootstrap.config;
    return pendingSessions
      .map((p) => buildPendingSummary(p, agents, projects))
      .filter((s): s is SessionSummary => s !== null)
      .map((s) => {
        // The message is on screen from the moment it is sent, so it is counted from then.
        const sentAt = firstTurnSentAt[sessionKey(s)];
        return sentAt === undefined
          ? s
          : { ...s, messageCount: s.messageCount + 1, updatedAt: Math.max(s.updatedAt, sentAt) };
      });
  });

  function findPending(key: string): PendingSession | undefined {
    return pendingSessions.find((p) => sessionKey(p) === key);
  }

  /**
   * The reasoning effort level the user last chose, in any session. A new session starts on
   * it, and so does a model picked for a session that has no level yet.
   */
  let usualEffort = $state<ReasoningEffort | null>(null);

  function updatePending(key: string, change: (p: PendingSession) => PendingSession) {
    pendingSessions = pendingSessions.map((p) => (sessionKey(p) === key ? change(p) : p));
  }

  /** Change the chips of one session's draft. */
  function patchAttachments(key: string, patch: (items: ChatAttachment[]) => ChatAttachment[]) {
    const current = attachmentsBySession[key] ?? [];
    const next = patch(current);
    if (next === current) return;
    attachmentsBySession = { ...attachmentsBySession, [key]: next };
  }

  function forgetPending(key: string) {
    // The staged files of a discarded draft are of no use to anyone.
    for (const chip of attachmentsBySession[key] ?? []) {
      if (!isReferenceChip(chip)) void discardAttachment(chip.id);
    }
    const next = removePendingSession(
      { pending: pendingSessions, drafts: draftsBySession, attachments: attachmentsBySession },
      key,
    );
    pendingSessions = next.pending;
    draftsBySession = next.drafts;
    attachmentsBySession = next.attachments;
    railState = forgetSandboxUse(railState, key);
    if (selectedSessionKey === key) selectedSessionKey = null;
  }

  // The session the user is looking at. Opening Settings or the Schedules view counts as leaving.
  const sessionInView = $derived(
    activeView === 'sessions' && !settingsOpen ? selectedSessionKey : null,
  );
  let previousSessionInView: string | null = null;

  // Leaving an empty new session removes it, quietly. This one effect covers every way of
  // leaving: another session, another new session, Settings, Crons, an approval jump.
  $effect(() => {
    const current = sessionInView;
    const previous = previousSessionInView;
    previousSessionInView = current;
    if (previous && previous !== current) untrack(() => discardIfEmpty(previous));
  });

  function discardIfEmpty(key: string) {
    const { discarded } = leaveSession(
      {
        pending: pendingSessions,
        drafts: draftsBySession,
        attachments: attachmentsBySession,
        sending: sendingPendingKeys,
      },
      key,
    );
    if (discarded) forgetPending(key);
  }

  // What must survive a restart. An empty pending session is never part of it, which is
  // what makes it disappear when the app closes. Pending drafts and title records are
  // derived separately so typing in an existing chat never rebuilds title records or
  // serializes local session state.
  const pendingRecordsSelector = createPendingRecordsSelector();
  const persistedPendingSessions = $derived.by(() => {
    if (pendingSessions.length === 0) return pendingRecordsSelector.empty();
    return pendingRecordsSelector.select(pendingSessions, draftsBySession, attachmentsBySession);
  });
  const persistedTitleRecords = $derived(titleRecordsToPersist(titleRecords));
  const localSessionState = $derived<LocalSessionState>({
    version: 1,
    pendingSessions: persistedPendingSessions,
    orphanedSessions,
    leftoverCleanupAgents,
    titleRecords: persistedTitleRecords,
    ...(usualEffort ? { usualReasoningEffort: usualEffort } : {}),
  });
  let lastSyncedLocalState: LocalSessionState | null = null;
  let lastFlushedLocalSessionState: LocalSessionState | null = null;
  let localStateSaveTimer: ReturnType<typeof setTimeout> | null = null;
  let localStateSaveError = $state<string | null>(null);
  let draftStorageError = $state<string | null>(null);
  const persistenceSaveError = $derived(localStateSaveError ?? draftStorageError);

  const localStatePatchQueue = createLocalStatePatchQueue({
    send: (patch) => patchLocalSessionState(patch),
    onError: (msg) => {
      localStateSaveError = msg;
    },
  });

  const existingDraftStore = createExistingDraftStore({
    onError: (msg) => {
      draftStorageError = msg;
    },
  });

  function updateDraft(key: string, text: string) {
    draftsBySession = setSessionDraft(draftsBySession, key, text);
    if (isExistingSessionKey(key)) {
      existingDraftStore.set(key, text);
    }
  }

  function clearDraft(key: string) {
    draftsBySession = clearSessionDraft(draftsBySession, key);
    if (isExistingSessionKey(key)) {
      existingDraftStore.clear(key);
    }
  }

  function retryLocalPersistence() {
    existingDraftStore.flush();
    flushLocalSessionState();
    void localStatePatchQueue.retry();
  }

  $effect(() => {
    void localSessionState;
    if (!localStateLoaded) return;
    if (localStateSaveTimer) clearTimeout(localStateSaveTimer);
    localStateSaveTimer = setTimeout(flushLocalSessionState, 250);
  });

  function flushLocalSessionState() {
    existingDraftStore.flush();
    if (localStateSaveTimer) clearTimeout(localStateSaveTimer);
    localStateSaveTimer = null;
    if (!localStateLoaded) return;
    const current = localSessionState;
    if (current === lastFlushedLocalSessionState) {
      if (localStatePatchQueue.hasPending()) void localStatePatchQueue.retry();
      return;
    }
    const snapshot = $state.snapshot(current) as LocalSessionState;
    lastFlushedLocalSessionState = current;
    const baseline = lastSyncedLocalState ?? parseLocalSessionState(null);
    const patch = diffLocalSessionState(baseline, snapshot, Date.now());
    lastSyncedLocalState = snapshot;
    if (isLocalStatePatchEmpty(patch)) {
      if (localStatePatchQueue.hasPending()) void localStatePatchQueue.retry();
      return;
    }
    void localStatePatchQueue.enqueue(patch);
  }

  function handleVisibilityFlush() {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      flushLocalSessionState();
    }
  }

  /** Read the state file and bring back new sessions that still hold a draft or a pin. */
  async function restoreLocalSessionState(config: IrisConfig, preloaded?: Promise<unknown>) {
    let stored = parseLocalSessionState(null);
    try {
      stored = parseLocalSessionState(await (preloaded ?? loadLocalSessionState()));
    } catch {
      // Start from an empty state.
    }
    lastFlushedLocalSessionState = null;
    const agentIds = new Set(config.agents.map((a) => a.id));
    const restored = restorePendingSessions(stored.pendingSessions, config.agents);
    pendingSessions = restored.pending;
    const localExistingDrafts = loadExistingSessionDrafts(agentIds);
    pruneExistingSessionDrafts({ agentIds });
    draftsBySession = mergeRestoredExistingDrafts(
      { ...draftsBySession, ...restored.drafts },
      localExistingDrafts,
    );
    attachmentsBySession = { ...attachmentsBySession, ...(await restoreDraftAttachments(restored.attachments)) };
    const heldMessages = loadHeldMessages(agentIds);
    const heldChips = await restoreDraftAttachments(
      Object.fromEntries(Object.entries(heldMessages).map(([key, held]) => [key, held.attachments])),
    );
    for (const [key, held] of Object.entries(heldMessages)) {
      const chips = heldChips[key] ?? [];
      setHeld(key, held.text || chips.length > 0 ? { ...held, attachments: chips } : null);
    }
    orphanedSessions = stored.orphanedSessions.filter((r) => agentIds.has(r.agentId));
    leftoverCleanupAgents = stored.leftoverCleanupAgents.filter((id) => agentIds.has(id));
    titleRecords = Object.fromEntries(
      Object.entries(stored.titleRecords ?? {}).filter(([key]) =>
        agentIds.has(key.slice(0, key.indexOf(':'))),
      ),
    );
    usualEffort = parseReasoningEffort(stored.usualReasoningEffort) ?? null;
    // Snapshot the restored client view as our patch baseline so startup never rewrites or
    // clobbers unrelated entries saved by another device.
    lastSyncedLocalState = $state.snapshot(localSessionState) as LocalSessionState;
    localStateLoaded = true;
    // Remove stored entries we explicitly filtered out at startup (e.g. removed agents) using
    // a removal-only patch so stale entries do not accumulate in `session-state.json`.
    const startupPrune = buildStartupPrunePatch(stored, lastSyncedLocalState);
    if (!isLocalStatePatchEmpty(startupPrune)) {
      void localStatePatchQueue.enqueue(startupPrune);
    }
    // Staged files no draft refers to any more (a crash, a discarded draft) are cleared.
    void pruneAttachments([
      ...stagedIdsInUse(attachmentsBySession),
      ...Object.values(heldBySession).flatMap((held) => stagedIdsInUse({ held: held.attachments })),
    ]).catch(() => {});
  }

  /** Bring back the chips of saved drafts, without those whose staged file has gone. */
  async function restoreDraftAttachments(
    stored: Record<string, ChatAttachment[]>,
  ): Promise<Record<string, ChatAttachment[]>> {
    const ids = stagedIdsInUse(stored);
    if (ids.length === 0) return stored;
    let staged: Awaited<ReturnType<typeof lookupStaged>> = [];
    try {
      staged = await lookupStaged(ids);
    } catch {
      // Without an answer every staged chip is dropped; the draft text is kept.
    }
    const kept: Record<string, ChatAttachment[]> = {};
    for (const [key, chips] of Object.entries(stored)) {
      const { chips: alive } = reconcileStoredChips(chips, staged);
      if (alive.length > 0) kept[key] = alive;
    }
    return kept;
  }

  /**
   * Runs once per launch, after the first session list arrived. Deletes empty sessions on the
   * gateway that can no longer get content: ones Iris created but could not delete at the
   * time, and (once per agent) untitled sessions without messages left by earlier versions.
   * Each is deleted only after its message history was loaded and found empty; anything that
   * cannot be confirmed is left alone and looked at again on the next launch. Never reports
   * an error.
   */
  async function cleanUpEmptyGatewaySessions() {
    if (!bootstrap || !localStateLoaded) return;
    const agentIds = bootstrap.config.agents.map((a) => a.id);
    const failedAgentIds = new Set(fetchErrors.map((e) => e.agentId));
    const inUse = (key: string) =>
      key === selectedSessionKey ||
      stagingSessionKeys.has(key) ||
      Boolean(activeRuns[key]) ||
      // A session with a naming record has, or had, a message.
      Boolean(titleRecords[key]) ||
      hasComposerContent(draftsBySession[key], attachmentsBySession[key]);

    const candidates = selectLeftoverCandidates(sessions, {
      doneAgents: new Set(leftoverCleanupAgents),
      protectedKeys: new Set(sessions.map(sessionKey).filter(inUse)),
    });
    const orphans = orphanedSessions;
    const refs = new Map<string, SessionRef>();
    for (const ref of orphans) refs.set(`${ref.agentId}:${ref.sessionId}`, ref);
    for (const s of candidates) refs.set(sessionKey(s), { agentId: s.agentId, sessionId: s.id });

    const result = await cleanupEmptySessions([...refs.values()], {
      loadMessages: (agentId, sessionId) => getSessionMessages(agentId, sessionId, 1),
      deleteSession,
      stillEligible: (ref) => !inUse(`${ref.agentId}:${ref.sessionId}`),
    });

    const removed = new Set(result.removed.map((r) => `${r.agentId}:${r.sessionId}`));
    const unresolved = new Set(result.unresolved.map((r) => `${r.agentId}:${r.sessionId}`));
    if (removed.size > 0) {
      sessions = sessions.filter((s) => !removed.has(sessionKey(s)));
    }
    // Orphans queued while this pass ran are kept; the ones it looked at stay only if unresolved.
    const examined = new Set(orphans.map((r) => `${r.agentId}:${r.sessionId}`));
    orphanedSessions = orphanedSessions.filter((r) => {
      const key = `${r.agentId}:${r.sessionId}`;
      return !examined.has(key) || unresolved.has(key);
    });
    leftoverCleanupAgents = agentsDoneAfterCleanup({
      agentIds,
      previouslyDone: leftoverCleanupAgents,
      failedAgentIds,
      unresolved: result.unresolved,
    });
    // If an orphan was hidden on the first list because its summary reported 0 messages, but
    // loading its message history revealed real messages, refresh so the conversation appears.
    const keptMissingOrphan = result.kept.some((r) => {
      const key = `${r.agentId}:${r.sessionId}`;
      return examined.has(key) && !rawSession(key);
    });
    if (keptMissingOrphan) {
      void refreshAll();
    }
  }

  /**
   * Delete a gateway session that was created for a first message which then never started.
   * Immediately drops any prematurely pushed copy from the list and suppresses stale pushes or
   * refreshes while deletion runs; if the gateway cannot be reached the session is remembered
   * and removed on a later launch.
   */
  async function removeUnusedGatewaySession(agentId: string, sessionId: string) {
    const key = `${agentId}:${sessionId}`;
    stagingSessionKeys.delete(key);
    deletingUnusedSessionKeys.add(key);
    latestTargetedSessionSeq.set(key, ++targetedSessionSeq);
    pendingChangedSessions.delete(key);
    if (rawSession(key)) {
      sessions = sessions.filter((item) => sessionKey(item) !== key);
    }
    setSeenMarkers(forgetSeenMarker(seenMarkers, key));
    try {
      await deleteSession(agentId, sessionId);
      deletedUnusedAtMs.set(key, Date.now());
      if (rawSession(key)) {
        sessions = sessions.filter((item) => sessionKey(item) !== key);
      }
    } catch {
      if (!orphanedSessions.some((r) => r.agentId === agentId && r.sessionId === sessionId)) {
        orphanedSessions = [...orphanedSessions, { agentId, sessionId }];
      }
    } finally {
      deletingUnusedSessionKeys.delete(key);
    }
  }

  // Sessions each agent's list request asks for; a shorter answer is that agent's whole list.
  const SESSION_PAGE_LIMIT = 100;

  // Unread state: the last activity seen per session on this installation (`unread.ts`).
  // Nothing is unread until the stored markers have loaded.
  let seenMarkers = $state.raw<Readonly<Record<string, Readonly<SeenMarker>>>>({});
  let seenReady = $state(false);
  let windowFocused = $state(typeof document === 'undefined' ? true : document.hasFocus());
  let seenSaveTimer: ReturnType<typeof setTimeout> | null = null;

  // The session the user is looking at: open in the chat view of a focused window.
  const onScreenSessionKey = $derived(
    windowFocused && activeView === 'sessions' && !settingsOpen ? selectedSessionKey : null,
  );

  function scheduleSeenSave() {
    if (seenSaveTimer) clearTimeout(seenSaveTimer);
    seenSaveTimer = setTimeout(() => {
      seenSaveTimer = null;
      // Non-fatal: the markers are saved again with the next change.
      void saveSessionSeen(seenMarkers).catch(() => {});
    }, 400);
  }

  function setSeenMarkers(next: SeenMarkers) {
    if (next === seenMarkers) return;
    seenMarkers = next;
    scheduleSeenSave();
  }

  // First sight of a session counts as read; the session on screen is read as it changes.
  $effect(() => {
    if (!seenReady) return;
    const list = sessions;
    const onScreen = onScreenSessionKey;
    const selected = selectedSessionKey;
    untrack(() => setSeenMarkers(reconcileSeenMarkers(seenMarkers, list, onScreen, selected)));
  });

  /**
   * "Mark as unread" / "Mark as read" from the session menu. Marking the session in view
   * as unread holds until the user leaves it and opens it again.
   */
  function handleUnreadToggle(s: SessionSummary) {
    if (!seenReady || s.localOnly) return;
    const key = sessionKey(s);
    const raw = sessions.find((candidate) => sessionKey(candidate) === key);
    if (!raw) return;
    setSeenMarkers(
      s.unread
        ? markSessionRead(seenMarkers, raw)
        : markSessionUnread(seenMarkers, raw, key === selectedSessionKey),
    );
  }

  let lastListedRuns: Readonly<Record<string, ListedRun>> = {};
  /**
   * What the session list shows of each run. `activeRuns` is replaced with every event of any
   * chat; this stays the same object until one of the values in it changes. Read this, not
   * `activeRuns`, in anything that is worked out for the whole list.
   */
  const listedRuns = $derived.by(() => {
    const next: Record<string, ListedRun> = {};
    for (const [key, run] of Object.entries(activeRuns)) {
      next[key] = keepUnchanged(lastListedRuns[key], listedRun(run));
    }
    return (lastListedRuns = keepUnchanged(lastListedRuns, next));
  });

  /** The sessions something was laid over, as last shown, with the age their row then said. */
  let lastOverlaid = new Map<string, { session: SessionSummary; age: string }>();

  // Overlay live run state and the unread flag onto sidebar session summaries, so working,
  // waiting and unread sessions surface at once across all hosts. A session that shows what it
  // showed before stays the same object, so its row and the open chat are left alone.
  const sessionsWithLiveStatus = $derived.by(() => {
    const previous = lastOverlaid;
    lastOverlaid = new Map();
    const listed = sessions.map((s) => {
      const key = sessionKey(s);
      const run = listedRuns[key];
      let live = overlayRunOnSession(s, run);
      live = overlayRemoteRunning(live, remoteRunning.has(key), Boolean(run));
      // The name shown: the session's own, a placeholder while one is written, or a stand-in.
      const shown = describeSessionTitle(s, titleRecords[key], { hasLiveRun: Boolean(run) });
      if (shown.title !== live.title || shown.pending || shown.provisional || shown.wanted) {
        live = {
          ...live,
          title: shown.title,
          titlePending: shown.pending || undefined,
          titleProvisional: shown.provisional || undefined,
          titleWanted: (shown.wanted && newSessionDefaults.autoName) || undefined,
        };
      }
      if (isSessionUnread(live, seenMarkers[key], key === onScreenSessionKey)) {
        live = { ...live, unread: true };
      }
      if (live === s) return s;
      const age = formatRelativeTime(live.updatedAt);
      const last = previous.get(key);
      const session = last?.age === age ? keepUnchanged(last.session, live) : live;
      lastOverlaid.set(key, { session, age });
      return session;
    });
    return [...pendingSummaries, ...listed];
  });

  const selectedSession = $derived(
    sessionsWithLiveStatus.find((s) => sessionKey(s) === selectedSessionKey) ?? null,
  );
  // Ask the gateway whether it has live voice each time a chat is opened: a sign-in or a key
  // added on the host since the last look then shows without a restart.
  // Plain values, so the question is asked when the chat changes and not with every update of
  // the session list or of the connections.
  const voiceAgentId = $derived(selectedSession?.agentId ?? null);
  const voiceAgentConnected = $derived(voiceAgentId !== null && connectionAgents.has(voiceAgentId));
  /** The call and the engines the open chat's gateway reports; null when it offers no live voice. */
  const chatVoice = $derived.by(() => {
    const status = voiceAgentId ? voiceStatusByAgent[voiceAgentId] : null;
    return status ? { call: voiceCall, engines: engineChoices(status) } : null;
  });
  $effect(() => {
    void selectedSessionKey;
    const agentId = voiceAgentId;
    if (!agentId || !voiceAgentConnected) return;
    const hostId = untrack(() => selectedSession?.hostId);
    void fetchVoiceLiveStatus(agentId).then((status) => {
      if (hostId) voiceModelNews.record(hostId, agentId, status);
      voiceStatusByAgent = { ...voiceStatusByAgent, [agentId]: status };
    });
  });

  // What the right rail's tabs are told about the chat: the session on screen, and whether
  // its agent runs on this computer (so that the session's folder exists here).
  const railSession = $derived(activeView === 'sessions' ? selectedSession : null);
  /** The key the Sandbox tab's open state is kept under for what is on screen. */
  const railKey = $derived(railSession ? sessionKey(railSession) : NO_SESSION_KEY);
  const shownRightRail = $derived(shownRail(railState, railKey));
  /** The Sandbox is unloaded in a session that does not use it. */
  const railUnloadedTabs = $derived(usesSandbox(railState, railKey) ? NO_TABS : SANDBOX_ONLY);
  const railProject = $derived(scratchpadProject(railSession, bootstrap?.config.projects ?? []));
  const railPins = $derived.by(() => {
    const { projects, agents } = bootstrap?.config ?? { projects: [], agents: [] };
    const project = railSession ? requestProject(railSession, projects, agents) : null;
    if (!project) return null;
    return { project, agents, pins: pinsForProject(projectPins, project, projects), onChange: handleProjectPinsChange };
  });
  const railSessionIsLocal = $derived(
    isLocalBaseUrl(bootstrap?.config.hosts.find((h) => h.id === railSession?.hostId)?.baseUrl),
  );

  // What the chat's agent and folder controls need to know about the session in view.
  const selectedPending = $derived(
    selectedSession?.localOnly ? (findPending(sessionKey(selectedSession)) ?? null) : null,
  );
  const selectedRecentFolders = $derived(
    selectedSession?.localOnly && bootstrap
      ? recentSessionFolders(sessions, bootstrap.config.projects, selectedSession.hostId)
      : [],
  );

  // A new session whose model the user has not decided starts on the default model of the
  // Agents settings, once its agent's gateway is known to offer it. If a saved default is
  // only seen on a peer profile, refresh the target profile first before treating it as verified.
  $effect(() => {
    const pending = selectedPending;
    if (!pending) return;
    const rawOpts = modelOptionsByAgent[pending.agentId] ?? null;
    const displayOpts = displayModelOptionsFor(pending.agentId);
    const agent = bootstrap?.config.agents.find((a) => a.id === pending.agentId) ?? null;
    if (
      !pending.modelChosen &&
      agent &&
      rawOpts &&
      displayOpts &&
      !loadingModelsByAgent[pending.agentId]
    ) {
      const peerCand = peerDiscoveredDefaultCandidate(agentSettings, agent, rawOpts, displayOpts);
      const verifyKey = `${pending.agentId}:${peerCand?.provider ?? ''}:${peerCand?.model ?? ''}`;
      if (peerCand && !peerDefaultVerifyTried.has(verifyKey)) {
        peerDefaultVerifyTried.add(verifyKey);
        untrack(() => void ensureAgentMetadata(pending.agentId, true));
      }
    }
    const next = withDefaultModel(pending, startModelFor(pending.agentId, rawOpts));
    if (next !== pending) untrack(() => updatePending(sessionKey(pending), () => next));
  });

  // --- Session names ----------------------------------------------------------------------
  // A session is named by a model shortly after its first message (see `sessionTitles.ts`).
  const titleCapsInFlight = new Map<string, Promise<TitleCapabilities | null>>();
  /** The current attempt per session; an answer from an older one is dropped. */
  const titleAttempts = new Map<string, number>();
  /** A manual rename must land after any title PATCH that has already left this client. */
  const titleWrites = new Map<string, Promise<SessionSummary>>();
  const titleTimers = new Map<string, ReturnType<typeof setTimeout>[]>();
  const summaryInFlight = new Set<string>();
  const summaryFetchedAt = new Map<string, number>();
  /** Least time between two re-reads of a session triggered by tool activity. */
  const SUMMARY_TOOL_INTERVAL_MS = 5000;

  function rawSession(key: string): Readonly<SessionSummary> | undefined {
    return sessions.find((s) => sessionKey(s) === key);
  }

  /** Whether a turn is running in the session right now. */
  function hasLiveRun(key: string): boolean {
    const run = activeRuns[key];
    return Boolean(run) && !isRunTerminal(run.status);
  }

  function setTitleRecord(key: string, record: TitleRecord | null) {
    if (record) {
      titleRecords = { ...titleRecords, [key]: record };
    } else if (key in titleRecords) {
      const next = { ...titleRecords };
      delete next[key];
      titleRecords = next;
    }
  }

  function beginTitleAttempt(key: string): number {
    const attempt = (titleAttempts.get(key) ?? 0) + 1;
    titleAttempts.set(key, attempt);
    return attempt;
  }

  function isCurrentTitleAttempt(key: string, attempt: number): boolean {
    return titleAttempts.get(key) === attempt && titleRecords[key]?.phase === 'pending';
  }

  function clearTitleTimers(key: string) {
    for (const timer of titleTimers.get(key) ?? []) clearTimeout(timer);
    titleTimers.delete(key);
  }

  function addTitleTimer(key: string, fn: () => void, ms: number) {
    const timer = setTimeout(fn, ms);
    titleTimers.set(key, [...(titleTimers.get(key) ?? []), timer]);
  }

  /** A visible name is local evidence. Keep it even if a later read has a different auto-title. */
  function settleTitle(key: string, title?: string | null) {
    beginTitleAttempt(key);
    clearTitleTimers(key);
    setTitleRecord(key, title ? { phase: 'settled', title } : null);
  }

  function applyTitleFallback(key: string) {
    const record = titleRecords[key];
    if (record?.phase !== 'pending') return;
    const title = fallbackTitle(record.prompt, record.attachments);
    // Keep the scheduled summary reads for message counts, without another naming attempt.
    setTitleRecord(key, title ? { phase: 'settled', title } : null);
  }

  /**
   * Reconcile before replacing the raw row. Only an explicit rename can displace a visible
   * title. A derived cut hidden by Naming… can still give way to the first model result.
   */
  function reviewGatewayTitle(previous: SessionSummary | undefined, fresh: SessionSummary, revision: number) {
    const key = sessionKey(fresh);
    const record = titleRecords[key];
    if (!previous && !record) return fresh;
    if ((renamedAt.get(key) ?? 0) > revision) {
      return previous ? withFields(fresh, previous, TITLE_FIELDS) : fresh;
    }
    const shown = record?.phase === 'settled' ? record.title : previous && visibleTitle(previous, record);
    if (hasGatewayTitle(fresh) && fresh.titleSource === 'user') {
      if (fresh.title !== shown) {
        settleTitle(key, fresh.title);
        renamedAt.set(key, ++titleRevision);
      }
    } else if (record?.phase === 'pending') {
      if (hasGatewayTitle(fresh) && !isDerivedGatewayTitle(fresh, record.prompt)) {
        settleTitle(key, fresh.title);
      }
    } else if (!record && shown && shown !== visibleTitle(fresh)) {
      setTitleRecord(key, { phase: 'settled', title: shown });
    }
    return fresh;
  }

  function applyGatewaySummary(fresh: SessionSummary, revision: number) {
    const previous = rawSession(sessionKey(fresh));
    if (previous) {
      replaceSession(reviewGatewayTitle(previous, preserveSessionPlacement(previous, fresh), revision));
    }
  }

  const titleCapsAskedAt = new Map<string, number>();
  /** A gateway that can name sessions is asked again this often at most. */
  const TITLE_CAPS_MAX_AGE_MS = 10 * 60_000;

  /** What the agent's gateway can do about names. Null when it could not be asked. */
  function ensureTitleCapabilities(agentId: string, force = false): Promise<TitleCapabilities | null> {
    const cached = titleCapsByAgent[agentId];
    if (cached && !force) return Promise.resolve(cached);
    const running = titleCapsInFlight.get(agentId);
    if (running) return running;
    const request = getTitleCapabilities(agentId)
      .then((caps) => {
        titleCapsByAgent = { ...titleCapsByAgent, [agentId]: caps };
        titleCapsAskedAt.set(agentId, Date.now());
        return caps as TitleCapabilities | null;
      })
      .catch(() => null)
      .finally(() => titleCapsInFlight.delete(agentId));
    titleCapsInFlight.set(agentId, request);
    return request;
  }

  /** When a request with an automatically picked model last failed, per agent. */
  const autoNamingModelFailedAt = new Map<string, number>();

  /**
   * The model a title request names: the one chosen in Settings, else a small one on offer.
   * Null leaves the choice to the gateway, also for a while after an automatic pick failed
   * (a model the account cannot use, or one that is slow to start).
   */
  async function namingModelFor(agentId: string): Promise<FavoriteModel | null> {
    let options = modelOptionsByAgent[agentId] ?? null;
    if (!options) {
      try {
        options = await getModelOptions(agentId);
        modelOptionsByAgent = { ...modelOptionsByAgent, [agentId]: options };
      } catch {
        // The gateway then uses its own choice.
      }
    }
    const model = resolveNamingModel(newSessionDefaults.namingModel, options);
    if (isChosenNamingModel(newSessionDefaults.namingModel, model)) return model;
    const failedAt = autoNamingModelFailedAt.get(agentId);
    if (failedAt !== undefined && Date.now() - failedAt < AUTO_MODEL_BACKOFF_MS) return null;
    return model;
  }

  /** One title request with its own time limit. Never rejects; the title is validated again here. */
  async function requestTitle(
    agentId: string,
    request: TitleRequest,
    timeoutMs: number = TITLE_TIMEOUT_MS,
  ): Promise<TitleResult> {
    const failed = (reason: string): TitleResult => ({
      outcome: 'failed',
      title: null,
      reason,
      model: null,
      provider: null,
      inputTokens: null,
      outputTokens: null,
    });
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<TitleResult>((resolve) => {
      timer = setTimeout(() => resolve(failed('timeout')), timeoutMs);
    });
    try {
      const result = await Promise.race([
        generateSessionTitle(agentId, request).catch(() => failed('error')),
        timeout,
      ]);
      if (result.outcome === 'no_bridge') {
        titleCapsByAgent = {
          ...titleCapsByAgent,
          [agentId]: { bridgeAvailable: false, available: false, nativeEnabled: null, nativeModel: null },
        };
      }
      if (result.outcome !== 'ok') return result;
      const cleaned = cleanGeneratedTitle(result.title);
      return cleaned.title
        ? { ...result, title: cleaned.title }
        : { ...result, outcome: 'no_title', title: null, reason: cleaned.reason };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Re-read one session while its turn runs, so the message count, the time of last activity
   * and a title written by the gateway itself show up without waiting for the turn to end.
   */
  async function refreshSessionSummary(agentId: string, sessionId: string, minIntervalMs = 0) {
    const key = `${agentId}:${sessionId}`;
    if (minIntervalMs > 0 && Date.now() - (summaryFetchedAt.get(key) ?? 0) < minIntervalMs) return;
    if (summaryInFlight.has(key)) return;
    summaryInFlight.add(key);
    const revision = titleRevision;
    summaryFetchedAt.set(key, Date.now());
    try {
      const fresh = await getSession(agentId, sessionId);
      const previous = rawSession(key);
      // Deleted meanwhile: do not bring it back.
      if (!previous) return;
      applyGatewaySummary(mergeLiveSummary(previous, fresh), revision);
    } catch {
      // Non-fatal: the gateway may be restarting, and the end of the turn reads it again.
    } finally {
      summaryInFlight.delete(key);
    }
  }

  /** Only the original, still unnamed request (or an explicit regeneration) may write. */
  async function runTitleRequest(
    key: string,
    attempt: number,
    messages: TitleMessage[],
    opts: { regenerate?: boolean; avoid?: string | null; timeoutMs?: number } = {},
  ) {
    const session = rawSession(key);
    const record = titleRecords[key];
    const current = () => opts.regenerate
      ? titleAttempts.get(key) === attempt
      : isCurrentTitleAttempt(key, attempt);
    if (!session) {
      if (current() && !opts.regenerate) applyTitleFallback(key);
      return;
    }
    const allowed = () => {
      if (!current()) return false;
      if (rawSession(key) && (opts.regenerate || newSessionDefaults.autoName)) return true;
      if (!opts.regenerate) applyTitleFallback(key);
      return false;
    };
    const model = await namingModelFor(session.agentId);
    if (!allowed()) return;
    const result = await requestTitle(
      session.agentId,
      {
        messages,
        attachments: record?.phase === 'pending' ? record.attachments : [],
        provider: model?.provider ?? null,
        model: model?.model ?? null,
        avoid: opts.avoid ?? null,
      },
      opts.timeoutMs,
    );
    if (result.outcome === 'failed' && model && !isChosenNamingModel(newSessionDefaults.namingModel, model)) {
      autoNamingModelFailedAt.set(session.agentId, Date.now());
    }
    if (!allowed()) return;
    if (result.outcome === 'ok' && result.title) {
      // The model call can take seconds. Check for a rename or native name before PATCH,
      // including before trying a numbered variant after a conflict.
      for (const title of titleVariants(result.title)) {
        try {
          const revision = titleRevision;
          const fresh = await getSession(session.agentId, session.id);
          if (!allowed()) return;
          applyGatewaySummary(mergeLiveSummary(rawSession(key), fresh), revision);
          if (!allowed()) return;
          const write = patchSession(session.agentId, session.id, { title });
          titleWrites.set(key, write);
          const stored = await write.finally(() => {
            if (titleWrites.get(key) === write) titleWrites.delete(key);
          });
          if (!current()) return;
          renamedAt.set(key, ++titleRevision);
          if (rawSession(key)) applySessionChange(stored, TITLE_FIELDS);
          settleTitle(key, stored.title);
          return;
        } catch (err) {
          if (!allowed()) return;
          if (!isTitleConflictError(err)) break;
        }
      }
    }
    if (!opts.regenerate) applyTitleFallback(key);
  }

  /**
   * Name a session from its first message. Starts as soon as the turn is accepted and runs
   * beside it: nothing here is awaited by the send, and no request touches the turn.
   */
  function startFirstTitle(session: SessionSummary, text: string, attachments: ChatAttachment[]) {
    const key = sessionKey(session);
    if (visibleTitle(session)) return;
    const names = attachments.map((a) => a.name);
    const record = newTitleRecord({ kind: 'first', prompt: text, attachments: names, nowMs: Date.now() });
    const attempt = beginTitleAttempt(key);
    clearTitleTimers(key);
    // Re-read the session a few times: counts, and a title the gateway writes itself.
    for (const delay of TITLE_WATCH_DELAYS_MS) {
      addTitleTimer(key, () => void refreshSessionSummary(session.agentId, session.id), delay);
    }
    if (!newSessionDefaults.autoName) {
      // Keep the first message locally without asking for or writing a name.
      const title = fallbackTitle(text, names);
      if (title) setTitleRecord(key, { phase: 'settled', title });
      return;
    }
    setTitleRecord(key, record);
    void ensureTitleCapabilities(session.agentId).then((caps) => {
      if (!isCurrentTitleAttempt(key, attempt)) return;
      const mechanism = chooseTitleMechanism({
        autoName: true,
        capabilities: caps,
        namingModel: newSessionDefaults.namingModel,
      });
      const ask = () =>
        void runTitleRequest(key, attempt, buildFirstTurnMessages(record.prompt), {
          timeoutMs: Math.max(8000, TITLE_TIMEOUT_MS - (Date.now() - record.startedAt)),
        });
      if (mechanism === 'bridge') {
        ask();
        return;
      }
      // The gateway names the session itself, or nothing is known: the re-reads above pick
      // its title up. If none came in time, ask for one here when that is possible.
      addTitleTimer(
        key,
        () => {
          if (!isCurrentTitleAttempt(key, attempt)) return;
          if (canRequestTitle(caps)) ask();
          else applyTitleFallback(key);
        },
        mechanism === 'native' ? NATIVE_GRACE_MS : TITLE_TIMEOUT_MS,
      );
    });
  }

  /** Keep a name seen on opening or during a turn. Naming… can still receive its first result. */
  function rememberVisibleTitle(key: string) {
    const session = rawSession(key);
    if (!session || titleRecords[key]) return;
    const title = visibleTitle(session);
    if (title) setTitleRecord(key, { phase: 'settled', title });
  }

  /** Sessions whose catch-up failed because the gateway could not be reached. */
  const titleBackfillRetry = new Set<string>();

  /** Only a genuinely unnamed session qualifies, even after waiting for history or capabilities. */
  async function runBackfillTitle(key: string) {
    const session = rawSession(key);
    if (!session || !newSessionDefaults.autoName || hasLiveRun(key) ||
        !isBackfillCandidate(session, titleRecords[key])) return;
    const attempt = beginTitleAttempt(key);
    const caps = await ensureTitleCapabilities(session.agentId);
    if (!canRequestTitle(caps)) {
      if (caps === null) titleBackfillRetry.add(key);
      return;
    }
    let first;
    try {
      const history = messagesFromResponse(await getSessionMessages(session.agentId, session.id, 30));
      first = buildHistoryMessages(history).find((m) => m.role === 'user');
    } catch {
      titleBackfillRetry.add(key);
      return;
    }
    const current = rawSession(key);
    if (!first || !current || titleAttempts.get(key) !== attempt || !newSessionDefaults.autoName ||
        hasLiveRun(key) || !isBackfillCandidate(current, titleRecords[key])) return;
    setTitleRecord(key, newTitleRecord({ kind: 'backfill', prompt: first.text, nowMs: Date.now() }));
    await runTitleRequest(key, attempt, [first]);
  }

  const titleBackfill = createTitleBackfillQueue({ run: runBackfillTitle });

  /** A session without a name came on screen or was opened: queue it for naming. */
  function offerTitleBackfill(target: Pick<SessionSummary, 'agentId' | 'id'>) {
    if (!newSessionDefaults.autoName) return;
    const key = sessionKey(target);
    const session = rawSession(key);
    if (!session || hasLiveRun(key) || !isBackfillCandidate(session, titleRecords[key])) return;
    const caps = titleCapsByAgent[session.agentId];
    if (caps && !canRequestTitle(caps)) return;
    titleBackfill.offer(key);
  }

  /** Prune missing sessions and retry only genuinely unnamed backfill candidates. */
  function reconcileTitleRecords(
    list: SessionSummary[],
    answered: ReadonlySet<string>,
    completeAgentIds: ReadonlySet<string>,
  ) {
    if (!bootstrap || !localStateLoaded) return;
    const agentIds = new Set(bootstrap.config.agents.map((a) => a.id));
    const liveKeys = new Set(list.map(sessionKey));
    titleRecords = pruneTitleRecords(titleRecords, {
      agentIds,
      completeAgentIds,
      liveKeys,
    });
    const prunedDraftKeys = pruneExistingSessionDrafts({
      agentIds,
      completeAgentIds,
      liveKeys,
      excludeKeys: selectedSessionKey ? new Set([selectedSessionKey]) : undefined,
    });
    for (const key of prunedDraftKeys) {
      draftsBySession = clearSessionDraft(draftsBySession, key);
    }
    for (const key of [...titleBackfillRetry]) {
      const agentId = key.slice(0, key.indexOf(':'));
      if (!answered.has(agentId)) continue;
      titleBackfillRetry.delete(key);
      titleBackfill.release(key);
      offerTitleBackfill({ agentId, id: key.slice(agentId.length + 1) });
    }
    // What a gateway can do may have changed (a restart, a plugin installed meanwhile): ask
    // again when nothing usable is known, and otherwise only now and then.
    for (const agentId of answered) {
      const known = titleCapsByAgent[agentId];
      const age = Date.now() - (titleCapsAskedAt.get(agentId) ?? 0);
      if (!canRequestTitle(known) || age > TITLE_CAPS_MAX_AGE_MS) {
        void ensureTitleCapabilities(agentId, true);
      }
    }
  }

  /** Write a new name from the conversation so far. Quiet: on failure the old name stays. */
  async function handleRegenerateTitle(s: SessionSummary) {
    if (s.localOnly) return;
    const key = sessionKey(s);
    const session = rawSession(key);
    // A menu opened before naming began may still offer Regenerate. Keep the first
    // attempt and its fallback timer alive, just as the disabled menu item would.
    if (!session || titleRecords[key]?.phase === 'pending') return;
    const attempt = beginTitleAttempt(key);
    const caps = await ensureTitleCapabilities(session.agentId);
    if (!canRequestTitle(caps)) return;
    const run = activeRuns[key];
    let messages: TitleMessage[];
    try {
      const history = messagesFromResponse(await getSessionMessages(session.agentId, session.id, 30));
      messages = buildHistoryMessages(history, session.preview);
    } catch {
      messages = [];
    }
    if (!messages.some((m) => m.role === 'user')) {
      // The first turn may still be running and not stored yet.
      messages = buildFirstTurnMessages(run?.userText || session.preview);
    }
    if (!messages.some((m) => m.role === 'user')) return;
    if (titleAttempts.get(key) !== attempt) return;
    await runTitleRequest(key, attempt, messages, {
      regenerate: true,
      avoid: visibleTitle(session, titleRecords[key]),
    });
  }

  // Remember the open session across restarts. Only an unnamed session needs backfill.
  $effect(() => {
    const current = selectedSession;
    if (!current || current.localOnly) return;
    untrack(() => {
      if (current.titleWanted) offerTitleBackfill(current);
      else rememberVisibleTitle(sessionKey(current));
    });
  });

  // What the status bar and the composer's context ring show for the session in view.
  const selectedRun = $derived(selectedSessionKey ? (activeRuns[selectedSessionKey] ?? null) : null);
  const selectedRunStreaming = $derived(Boolean(selectedRun && !isRunTerminal(selectedRun.status)));
  const selectedLiveRate = $derived(
    selectedRun && selectedRunStreaming ? liveTurnRate(selectedRun.timing) : null,
  );

  /**
   * Fetch one session's figures from the gateway bridge plugin. A fetch already under way is
   * not doubled; a request that arrives meanwhile runs once it finishes, so the figures of a
   * turn that just ended are never skipped. A failed fetch keeps what is shown: the gateway
   * may be restarting, and the next event fetches again.
   */
  async function refreshSessionMetrics(agentId: string, sessionId: string, minIntervalMs = 0) {
    const key = `${agentId}:${sessionId}`;
    if (minIntervalMs > 0 && Date.now() - (metricsFetchedAt.get(key) ?? 0) < minIntervalMs) return;
    if (metricsInFlight.has(key)) {
      metricsQueued.add(key);
      return;
    }
    metricsInFlight.add(key);
    metricsFetchedAt.set(key, Date.now());
    try {
      const raw = await getSessionMetrics(agentId, sessionId);
      const view = toSessionMetricsView(raw, Date.now());
      metricsBySession = {
        ...metricsBySession,
        [key]: mergeSessionMetrics(metricsBySession[key], view),
      };
      const pendingFallback = pendingRateFallbackBySession.get(key);
      if (
        pendingFallback &&
        view.bridgeAvailable &&
        view.source === 'last_turn' &&
        view.tokenScope === 'turn' &&
        typeof view.tokens.output === 'number' &&
        Number.isFinite(view.tokens.output) &&
        view.tokens.output > 0 &&
        typeof view.capturedAt === 'number' &&
        Number.isFinite(view.capturedAt)
      ) {
        const runStartMs = pendingFallback.timing.sentAt ?? pendingFallback.startedAt;
        const capturedLocalMs =
          typeof view.gatewayNow === 'number' && view.gatewayNow > 0
            ? view.fetchedAtMs - (view.gatewayNow - view.capturedAt) * 1000
            : view.capturedAt * 1000;
        const newerThanPrior =
          pendingFallback.priorCapturedAt === null ||
          view.capturedAt > pendingFallback.priorCapturedAt;
        if (newerThanPrior && capturedLocalMs >= runStartMs - RATE_FALLBACK_CLOCK_SLACK_MS) {
          pendingRateFallbackBySession.delete(key);
          const current = activeRuns[key];
          if (!current || current.runId === pendingFallback.runId) {
            const fallbackRate = finalTurnRate(pendingFallback.timing, view.tokens.output);
            if (fallbackRate) {
              lastRateBySession = { ...lastRateBySession, [key]: fallbackRate };
            }
          }
        }
      }
    } catch {
      // Non-fatal
    } finally {
      metricsInFlight.delete(key);
      if (metricsQueued.delete(key)) void refreshSessionMetrics(agentId, sessionId);
    }
  }

  function refreshSelectedSessionMetrics(minIntervalMs = 0) {
    const current = sessions.find((s) => sessionKey(s) === selectedSessionKey);
    if (current) void refreshSessionMetrics(current.agentId, current.id, minIntervalMs);
  }

  // A session coming into view loads its figures once.
  $effect(() => {
    if (!selectedSessionKey) return;
    untrack(() => refreshSelectedSessionMetrics(3000));
  });

  function externalApprovalKey(item: Pick<GatewayPendingApproval, 'agentId' | 'sessionId' | 'requestId'>): string {
    return `${item.agentId}:${item.sessionId}:${item.requestId}`;
  }

  /** Stores a fresh gateway listing (with per-row stale state), noting when each approval was first seen. */
  function setGatewayApprovalRecords(records: ExternalApprovalRecord[]) {
    const now = Date.now();
    const listed = new Set<string>();
    for (const rec of records) {
      const key = externalApprovalKey(rec.approval);
      listed.add(key);
      if (!externalApprovalFirstSeen.has(key)) externalApprovalFirstSeen.set(key, now);
    }
    for (const key of [...externalApprovalFirstSeen.keys()]) {
      if (!listed.has(key)) externalApprovalFirstSeen.delete(key);
    }
    // A closed approval the gateway no longer lists needs no record, unless its card still shows.
    const stale = Object.keys(closedExternalApprovals).filter(
      (key) => !listed.has(key) && !closedExternalApprovals[key].card,
    );
    if (stale.length > 0) {
      const kept = { ...closedExternalApprovals };
      for (const key of stale) delete kept[key];
      closedExternalApprovals = kept;
    }
    gatewayApprovalRecords = records;
  }

  function applyApprovalMerge(
    scopeAgentIds: readonly string[],
    response: PendingApprovalsResponse | null,
    errorDetail?: string | null,
  ) {
    const agents = bootstrap?.config.agents ?? [];
    const merged = mergeApprovalSnapshot({
      previousRecords: gatewayApprovalRecords,
      previousCoverage: approvalCoverage,
      scopeAgentIds,
      agents,
      incomingApprovals: response ? response.approvals : null,
      incomingCoverage: response ? response.coverage : null,
      errorDetail: errorDetail ?? null,
      isClosed: (item) => Boolean(closedExternalApprovals[externalApprovalKey(item)]),
    });
    setGatewayApprovalRecords(merged.records);
    approvalCoverage = merged.coverage;
  }

  /**
   * The card form of a listed approval. The gateway's listing has no request time, so its
   * deadline counts from when Iris first listed it: it is never early, and the card shows no
   * countdown because the real deadline may come sooner.
   */
  function externalRunApproval(item: GatewayPendingApproval): RunApprovalRequest {
    const seenAt = externalApprovalFirstSeen.get(externalApprovalKey(item)) ?? null;
    const timeout = typeof item.timeoutSeconds === 'number' && item.timeoutSeconds > 0 ? item.timeoutSeconds : null;
    return {
      runId: item.runId ?? '',
      requestId: item.requestId,
      executionGeneration: item.executionGeneration,
      tool: item.tool,
      command: item.command,
      description: item.description,
      reason: item.reason,
      choices: item.choices,
      timeoutSeconds: timeout,
      requestedAt: seenAt,
      expiresAt: timeout !== null && seenAt !== null ? seenAt + timeout * 1000 : null,
      exactStart: false,
      expired: null,
    };
  }

  const externalApprovalRecordsBySession = $derived.by(() => {
    const out: Record<string, ExternalApprovalRecord> = {};
    const seenAt = (item: GatewayPendingApproval) => externalApprovalFirstSeen.get(externalApprovalKey(item)) ?? 0;
    for (const rec of gatewayApprovalRecords) {
      const item = rec.approval;
      const key = `${item.agentId}:${item.sessionId}`;
      if (listedRuns[key]?.approvalOpen) continue;
      if (closedExternalApprovals[externalApprovalKey(item)]) continue;
      // The one seen first stays on the card, whatever order a later listing has.
      if (!out[key] || seenAt(item) < seenAt(out[key].approval)) out[key] = rec;
    }
    return out;
  });

  const externalApprovalsBySession = $derived.by(() => {
    const out: Record<string, GatewayPendingApproval> = {};
    for (const [key, rec] of Object.entries(externalApprovalRecordsBySession)) {
      out[key] = rec.approval;
    }
    return out;
  });

  /** How many listed approvals of each session are open, the one on its card included. */
  const externalApprovalCounts = $derived.by(() => {
    const out: Record<string, number> = {};
    for (const rec of gatewayApprovalRecords) {
      const item = rec.approval;
      if (closedExternalApprovals[externalApprovalKey(item)]) continue;
      const key = `${item.agentId}:${item.sessionId}`;
      out[key] = (out[key] ?? 0) + 1;
    }
    return out;
  });

  /**
   * Records a listed approval as closed, with the expired card to show or none. A session
   * shows at most one such card: an older one is dropped with it.
   */
  function closeExternalApproval(extKey: string, sessionKeyOf: string, card: RunApprovalRequest | null) {
    const next: typeof closedExternalApprovals = {};
    for (const [key, closed] of Object.entries(closedExternalApprovals)) {
      next[key] = closed.sessionKey === sessionKeyOf && closed.card ? { ...closed, card: null } : closed;
    }
    next[extKey] = { sessionKey: sessionKeyOf, card };
    closedExternalApprovals = next;
  }

  /** Closed listed approvals still showing their expired card, by session. */
  const expiredExternalBySession = $derived.by(() => {
    const out: Record<string, RunApprovalRequest> = {};
    for (const closed of Object.values(closedExternalApprovals)) {
      if (closed.card) out[closed.sessionKey] = closed.card;
    }
    return out;
  });

  /** How the waiting list names a chat, also one that is older than the session list reaches. */
  function chatLabelOf(chat: ChatTarget): ChatLabel {
    const known = sessionsWithLiveStatus.find((s) => s.agentId === chat.agentId && s.id === chat.id);
    if (known) return { ...known, hostName: hostNameFor(known.hostId) };
    const agent = bootstrap?.config.agents.find((a) => a.id === chat.agentId);
    const hostId = agent?.hostId ?? '';
    return {
      title: 'Older chat',
      agentName: agent?.name ?? chat.agentId,
      projectName: '',
      hostId,
      hostName: hostId ? hostNameFor(hostId) : '',
      archived: false,
    };
  }

  /** Approvals and questions on every host, the soonest deadline first. */
  const waiting = $derived(
    waitingItems(
      Object.values(activeRuns),
      Object.entries(externalApprovalRecordsBySession).map(([key, rec]) => ({
        chat: { agentId: rec.approval.agentId, id: rec.approval.sessionId },
        approval: externalRunApproval(rec.approval),
        more: externalApprovalCounts[key] - 1,
        stale: rec.stale,
        staleDetail: rec.staleDetail ?? null,
      })),
      chatLabelOf,
    ),
  );
  const pendingQuestionsCount = $derived(waiting.filter((item) => item.kind === 'question').length);
  const pendingApprovalsCount = $derived(waiting.length - pendingQuestionsCount);

  /** The header pill and the window title: approvals alone keep their own wording. */
  const waitingForUserCount = $derived(pendingApprovalsCount + pendingQuestionsCount);
  const waitingForUserLabel = $derived(
    pendingQuestionsCount === 0
      ? `${pendingApprovalsCount} Approval${pendingApprovalsCount === 1 ? '' : 's'} Pending`
      : pendingApprovalsCount === 0
        ? `${pendingQuestionsCount} Question${pendingQuestionsCount === 1 ? '' : 's'} Waiting`
        : `${waitingForUserCount} Waiting for You`,
  );

  const inFlightRunsCount = $derived(
    Object.values(activeRuns).filter((r) => !isRunTerminal(r.status)).length,
  );

  /** Of the in-flight runs, those waiting on an approval or an answer (a subset of the count above). */
  const inFlightWaitingRunsCount = $derived(
    Object.values(activeRuns).filter(
      (r) => !isRunTerminal(r.status) && (r.status === 'waiting_for_approval' || isAwaitingAnswer(r)),
    ).length,
  );

  // Reflect what waits for the user in the window title so the taskbar flags background attention
  $effect(() => {
    if (typeof document === 'undefined') return;
    document.title =
      waitingForUserCount === 0
        ? 'Iris'
        : pendingQuestionsCount === 0
          ? `(${pendingApprovalsCount} Approval${pendingApprovalsCount === 1 ? '' : 's'}) Iris`
          : `(${waitingForUserCount} waiting) Iris`;
  });

  // --- The waiting list ------------------------------------------------------------------------

  /** The list over the current chat, at the amber count or Needs attention entry. */
  let waitingListOpen = $state(false);
  /** True when opened explicitly via Needs attention (stays open even at 0/1 items). */
  let waitingListPinnedOpen = $state(false);
  let waitingCountEl = $state<HTMLButtonElement | null>(null);
  /** The button the list was opened from; null when opened from Ctrl+K. */
  let waitingAnchor = $state.raw<HTMLElement | null>(null);

  /** The new chat Iris opened by itself, by session key: the waiting list stands under its box. */
  let openingKey = $state<string | null>(null);
  const openingInView = $derived(openingKey !== null && sessionInView === openingKey);

  /** The sessions, approvals and host states were read at least once. */
  let firstLoadDone = $state(false);

  // Scheduled jobs are read only while a list that shows them is on screen: when it appears,
  // when a gateway reports a change, when the window gets the focus, and with the sessions.
  let listedJobs = $state.raw<JobRecord[]>([]);
  let jobErrors = $state.raw<AgentFetchError[]>([]);
  let jobsUnread = $state(false);
  let jobsRead = $state(false);
  const JOBS_READ_GAP_MS = 10_000;
  let jobsReadAt = -Infinity;
  let jobsReadGen = 0;
  let jobsTimer: ReturnType<typeof setTimeout> | null = null;
  const listedJobsByAgent = new Map<string, JobRecord[]>();
  const jobErrorsByAgent = new Map<string, AgentFetchError>();
  const waitingListShown = $derived(waitingListOpen || openingInView);

  function syncListedJobs(agents: readonly { id: string }[]) {
    const nextJobs: JobRecord[] = [];
    const nextErrors: AgentFetchError[] = [];
    for (const agent of agents) {
      const list = listedJobsByAgent.get(agent.id);
      if (list) nextJobs.push(...list);
      const err = jobErrorsByAgent.get(agent.id);
      if (err) nextErrors.push(err);
    }
    listedJobs = nextJobs;
    jobErrors = nextErrors;
  }

  async function readJobs() {
    if (jobsTimer) clearTimeout(jobsTimer);
    jobsTimer = null;
    jobsReadAt = Date.now();
    const mine = ++jobsReadGen;
    const agents = [...(bootstrap?.config.agents ?? [])];
    const activeIds = new Set(agents.map((a) => a.id));
    for (const id of [...listedJobsByAgent.keys()]) if (!activeIds.has(id)) listedJobsByAgent.delete(id);
    jobErrorsByAgent.clear();
    if (agents.length === 0) {
      listedJobs = [];
      jobErrors = [];
      jobsUnread = false;
      jobsRead = true;
      return;
    }
    await Promise.all(
      agents.map(async (agent) => {
        try {
          const list = await listAgentJobs(agent.id);
          if (mine !== jobsReadGen) return;
          listedJobsByAgent.set(agent.id, list);
          jobErrorsByAgent.delete(agent.id);
          jobsUnread = false;
        } catch (err) {
          if (mine !== jobsReadGen) return;
          listedJobsByAgent.delete(agent.id);
          jobErrorsByAgent.set(agent.id, {
            hostId: agent.hostId,
            agentId: agent.id,
            agentName: agent.name,
            message: err instanceof Error ? err.message : String(err),
          });
        }
        syncListedJobs(agents);
        jobsRead = true;
      }),
    );
  }

  /** Read the jobs again, soon but not over and over. */
  function readJobsSoon() {
    if (!waitingListShown || !firstLoadDone || jobsTimer) return;
    jobsTimer = setTimeout(readJobs, Math.max(250, jobsReadAt + JOBS_READ_GAP_MS - Date.now()));
  }

  $effect(() => {
    if (waitingListShown && firstLoadDone) untrack(() => void readJobs());
  });

  const failedWork = $derived(
    waitingListShown ? failedItems(Object.values(activeRuns), listedJobs, chatLabelOf, hostNameFor) : [],
  );
  const approvalSummary = $derived(
    summarizeApprovalCoverage({
      hosts: bootstrap?.config.hosts ?? [],
      agents: bootstrap?.config.agents ?? [],
      health: hostHealth,
      coverage: approvalCoverage,
      unread: approvalsUnread,
    }),
  );
  const waitingNotes = $derived(
    unseenNotes({
      hosts: bootstrap?.config.hosts ?? [],
      health: hostHealth,
      errors: [...fetchErrors, ...jobErrors],
      loading: !firstLoadDone || !jobsRead,
      unread: jobsUnread || (approvalsUnread && !approvalSummary.partialWarning),
      unsupportedNotes: approvalSummary.unsupportedNotes,
    }),
  );
  const offlineHosts = $derived(new Set(hostHealth.filter((h) => !h.online).map((h) => h.hostId)));
  const failedRunsCount = $derived(
    Object.values(activeRuns).filter(
      (r) =>
        (r.status === 'failed' || r.status === 'interrupted') &&
        !chatLabelOf({ agentId: r.agentId, id: r.sessionId }).archived,
    ).length,
  );
  const needsAttentionCount = $derived(
    waitingForUserCount + (waitingListShown ? failedWork.length : failedRunsCount),
  );
  const needsAttentionWarning = $derived(
    Boolean(approvalSummary.partialWarning) || hostHealth.some((h) => !h.online),
  );

  function openWaitingList() {
    if (waiting.length === 1) return jumpToNextApproval();
    waitingListPinnedOpen = false;
    waitingAnchor = waitingCountEl;
    waitingListOpen = true;
    // What another device answered since the last look goes from the list.
    void refreshAllApprovals();
  }

  function openNeedsAttention(anchor: HTMLElement | null = null) {
    if (waitingListOpen && waitingListPinnedOpen && anchor && waitingAnchor === anchor) {
      waitingListOpen = false;
      return;
    }
    waitingListPinnedOpen = true;
    waitingAnchor = anchor;
    waitingListOpen = true;
    void refreshAllApprovals();
    if (firstLoadDone) void readJobs();
  }

  function refreshWaitingList() {
    void refreshAllApprovals();
    if (firstLoadDone) void readJobs();
  }

  function openFromWaitingList(target: FailedItem['target']) {
    waitingListOpen = false;
    if ('chat' in target) goToChat(target.chat);
    else {
      setSettingsOpen(false);
      openJobInCrons(target.job);
    }
  }

  /** Bring a chat to the front, also one the session list does not reach. */
  function goToChat(chat: ChatTarget) {
    const key = sessionKey(chat);
    setSettingsOpen(false);
    if (rawSession(key) || findPending(key)) {
      selectedSessionKey = key;
      activeView = 'sessions';
    } else {
      void openDeepLinkTarget({ sessionId: chat.id, agentId: chat.agentId, host: null, profile: null });
    }
  }

  /** Open a chat from an alert. */
  function openFromAlert(key: string) {
    setSettingsOpen(false);
    selectedSessionKey = key;
    activeView = 'sessions';
  }

  /** Whether the person is looking at this chat: nothing covers it and the window is in front. */
  async function chatInFront(key: string): Promise<boolean> {
    return activeView === 'sessions' && !settingsOpen && selectedSessionKey === key && (await windowInFront());
  }

  function agentNameOf(run: ActiveRunState): string {
    return (
      sessions.find((s) => sessionKey(s) === run.sessionKey)?.agentName ??
      bootstrap?.config.agents.find((a) => a.id === run.agentId)?.name ??
      run.agentId
    );
  }

  /** The request a run waits on, or null: an approval comes before a question, as on screen. */
  function waitingRequest(run: ActiveRunState): string | null {
    if (run.status === 'waiting_for_approval') {
      const open = run.pendingApproval;
      return `approval ${open?.requestId ?? open?.command ?? open?.description ?? ''}`;
    }
    return isAwaitingAnswer(run) ? `question ${run.pendingQuestion?.requestId}` : null;
  }

  const waitingAlertTag = (runId: string) => `iris-approval-${runId}`;

  /** The last request of each run an alert was raised for, until it is settled. */
  const waitingAlerts = new Map<string, { request: string | null; shown: Promise<void> }>();

  /** Take a run's alert back, once it is certain to be there. */
  async function dropWaitingAlert(runId: string) {
    const alert = waitingAlerts.get(runId);
    if (!alert) return;
    waitingAlerts.delete(runId);
    await alert.shown;
    await withdrawWaitingAlerts(waitingAlertTag(runId));
  }

  // However a request ends (answered here or elsewhere, expired, stopped), its alert goes.
  $effect(() => {
    const runs = activeRuns;
    if (waitingAlerts.size === 0) return;
    const waiting = new Map(Object.values(runs).map((run) => [run.runId, waitingRequest(run)]));
    for (const [runId, { request }] of waitingAlerts) {
      if (waiting.get(runId) !== request) void dropWaitingAlert(runId);
    }
  });

  /** An alert when a run in the background needs an approval or an answer. */
  function notifyApprovalNeeded(run: ActiveRunState) {
    if (mutedAlerts.includes('waiting')) return;
    const asksQuestion = !run.pendingApproval && Boolean(run.pendingQuestion);
    const raise = () => raiseAlert({
      title: `${asksQuestion ? 'Question' : 'Approval needed'} · ${agentNameOf(run)}`,
      body: asksQuestion
        ? (run.pendingQuestion?.question ?? 'An agent is waiting for your answer.')
        : (run.pendingApproval?.command ??
          run.pendingApproval?.description ??
          'An agent run is waiting for your approval.'),
      tag: waitingAlertTag(run.runId),
      waiting: true,
      inFront: () => chatInFront(run.sessionKey),
      chat: run,
      onOpen: () => openFromAlert(run.sessionKey),
    });
    const shown = dropWaitingAlert(run.runId).then(raise);
    waitingAlerts.set(run.runId, { request: waitingRequest(run), shown });
  }

  /** Ended runs that were looked at, because the stream and a poll can both report the end. */
  const endedRunsSeen = new Set<string>();

  /** An alert when long work finished, or any work failed, in a chat that is not in front. */
  function notifyWorkEnded(run: ActiveRunState) {
    if (endedRunsSeen.has(run.runId)) return;
    endedRunsSeen.add(run.runId);
    const alert = workAlert(run, agentNameOf(run));
    if (!alert || mutedAlerts.includes(alert.kind)) return;
    void raiseAlert({
      title: alert.title,
      body: alert.body,
      tag: `iris-ended-${run.runId}`,
      inFront: () => chatInFront(run.sessionKey),
      chat: run,
      onOpen: () => openFromAlert(run.sessionKey),
    });
  }

  function hostNameFor(hostId: string): string {
    return bootstrap?.config.hosts.find((h) => h.id === hostId)?.name ?? hostId;
  }

  /** Picker view of a profile's models: raw verified list plus non-destructive same-host peer hints. */
  function displayModelOptionsFor(agentId: string): ModelOptionsResponse | null {
    return withSameHostPeerDiscovery(modelOptionsByAgent, bootstrap?.config.agents ?? [], agentId);
  }

  function refreshEndpointModels(event: Event) {
    const { agentId, options } = (event as CustomEvent<{ agentId: string; options: ModelOptionsResponse | null }>).detail;
    modelOptionsGeneration.set(agentId, (modelOptionsGeneration.get(agentId) ?? 0) + 1);
    const next = { ...modelOptionsByAgent };
    if (options) next[agentId] = options;
    else delete next[agentId];
    modelOptionsByAgent = next;
    loadingModelsByAgent = { ...loadingModelsByAgent, [agentId]: false };
  }

  async function ensureAgentMetadata(agentId: string, forceModels = false) {
    if (!skillsByAgent[agentId] && !loadingSkillsByAgent[agentId]) {
      loadingSkillsByAgent = { ...loadingSkillsByAgent, [agentId]: true };
      listSkills(agentId)
        .then((list) => {
          skillsByAgent = { ...skillsByAgent, [agentId]: list };
        })
        .catch(() => {
          // Agent may be offline; retry on next selection
        })
        .finally(() => {
          loadingSkillsByAgent = { ...loadingSkillsByAgent, [agentId]: false };
        });
    }

    if ((forceModels || !modelOptionsByAgent[agentId]) && !loadingModelsByAgent[agentId]) {
      const generation = modelOptionsGeneration.get(agentId) ?? 0;
      loadingModelsByAgent = { ...loadingModelsByAgent, [agentId]: true };
      getModelOptions(agentId)
        .then((opts) => {
          if ((modelOptionsGeneration.get(agentId) ?? 0) !== generation) return;
          // Store only this profile's raw verified catalog; never pollute sibling profile caches.
          modelOptionsByAgent = {
            ...modelOptionsByAgent,
            [agentId]: opts,
          };

          // If a saved favorite is missing (cold gateway catalog or plugin provider still
          // warming its model list), schedule one quiet refresh once the gateway finishes.
          if (
            !forceModels &&
            favoriteModels.length > 0 &&
            hasColdUnavailableFavorite(favoriteModels, opts)
          ) {
            setTimeout(() => {
              void ensureAgentMetadata(agentId, true);
            }, 2500);
          }
        })
        .catch(() => {
          // Non-fatal
        })
        .finally(() => {
          if ((modelOptionsGeneration.get(agentId) ?? 0) === generation) {
            loadingModelsByAgent = { ...loadingModelsByAgent, [agentId]: false };
          }
        });
    }
  }

  // What could not be read is asked for again when another chat is opened, the lists are reset or
  // its host was read again; not because the attempt ended, which would repeat it without end.
  const metadataAgentId = $derived(selectedSession?.agentId ?? null);
  const metadataHost = $derived(hostHealth.find((h) => h.hostId === selectedSession?.hostId));
  $effect(() => {
    void [selectedSessionKey, modelOptionsByAgent, skillsByAgent, metadataHost];
    const agentId = metadataAgentId;
    if (agentId) untrack(() => void ensureAgentMetadata(agentId));
  });

  // Keep the backend informed of the open chat so a pre-restart snapshot can reopen it afterwards.
  $effect(() => {
    if (!bootstrap) return;
    const target =
      selectedSession && !selectedSession.localOnly
        ? { agentId: selectedSession.agentId, sessionId: selectedSession.id }
        : null;
    const key = target ? `${target.agentId}:${target.sessionId}` : '';
    if (key === lastActiveSessionHintKey) return;
    lastActiveSessionHintKey = key;
    void setActiveSessionHint(target?.agentId ?? null, target?.sessionId ?? null).catch(() => {});
  });

  /**
   * Ask the gateways which sessions are working, so a turn started by another client or
   * another agent's message shows in the sidebar. Skipped while the window is hidden.
   */
  async function pollRemoteRunning() {
    remoteRunningTimer = null;
    if (remoteRunningStopped) return;
    if (document.visibilityState !== 'hidden') {
      try {
        const latest = await listRunningSessions();
        const known = new Set(sessions.map((s) => sessionKey(s)));
        const change = applyRemoteRunning(remoteRunning, latest, known, remoteRunningRefreshedFor);
        for (const key of latest) {
          if (!known.has(key)) remoteRunningRefreshedFor.add(key);
          else if (!remoteRunning.has(key)) rememberVisibleTitle(key);
        }
        for (const key of [...remoteRunningRefreshedFor]) {
          if (!latest.includes(key)) remoteRunningRefreshedFor.delete(key);
        }
        remoteRunning = change.running;
        if (change.refresh && !loadingSessions) void refreshAll();
        else if (allApprovalsUnread) {
          void refreshAllApprovals();
        }
      } catch {
        // A hint only: the sidebar keeps what it last knew.
      }
    }
    if (remoteRunningStopped) return;
    remoteRunningTimer = setTimeout(() => void pollRemoteRunning(), remoteRunningPollDelay(remoteRunning));
  }

  /** Ask the backend which agents run over their gateway's session connection. */
  async function refreshSessionLinks() {
    try {
      const links = await getSessionLinks();
      connectionAgents = sessionConnectionAgents(links);
    } catch {
      // Unknown for now: sessions keep the way of sending they had.
    }
  }

  // Follow the session in view over its gateway's session connection, so a turn the gateway
  // starts in it by itself (a finished sub-agent, a background process) shows live, and so
  // mid-flight turns on local sessions rebuild when opened.
  const watchedSession = $derived(
    selectedSession &&
      !selectedSession.localOnly &&
      (runsOverSessionConnection(selectedSession, connectionAgents) ||
        isOlderApiChat(selectedSession, connectionAgents))
      ? { agentId: selectedSession.agentId, id: selectedSession.id }
      : null,
  );
  const watchedSessionKey = $derived(watchedSession ? sessionKey(watchedSession) : null);
  function handleSubagentEvent(envelope: SubagentEventEnvelope) {
    const key = subagentSessionKey(envelope.agentId, envelope.sessionId);
    const next = applySubagentEvent(subagentsBySession[key], envelope.event);
    if (next !== subagentsBySession[key]) {
      subagentsBySession = { ...subagentsBySession, [key]: next };
    }
  }

  async function refreshSessionSubagents(agentId: string, sessionId: string) {
    try {
      const response = await listSessionSubagents(agentId, sessionId);
      const key = subagentSessionKey(agentId, sessionId);
      subagentsBySession = {
        ...subagentsBySession,
        [key]: reconcileSubagentRoster(subagentsBySession[key], response),
      };
    } catch {
      // Sub-agent roster is supplementary; never block chat rendering.
    }
  }

  /** Reconcile sessions that still show active sub-agents after a reconnect or missed-event gap. */
  async function refreshTrackedActiveSubagents(skipKey?: string | null) {
    const targets: Array<{ agentId: string; sessionId: string }> = [];
    for (const key of Object.keys(activeSubagentsBySession)) {
      if (skipKey && key === skipKey) continue;
      const sep = key.indexOf('::');
      if (sep <= 0 || sep + 2 >= key.length) continue;
      targets.push({ agentId: key.slice(0, sep), sessionId: key.slice(sep + 2) });
    }
    if (targets.length === 0) return;
    await Promise.allSettled(
      targets.map(({ agentId, sessionId }) => refreshSessionSubagents(agentId, sessionId)),
    );
  }

  $effect(() => {
    if (watchedSessionKey) void untrack(followWatchedSession);
  });

  async function followWatchedSession() {
    const target = watchedSession;
    if (!target) return;
    await watchSession(target.agentId, target.id)
      .then((followed) => {
        // A gateway that turned out not to offer the connection changes how its sessions are sent to.
        if (!followed) {
          void refreshSessionLinks();
        } else {
          void refreshSessionSubagents(target.agentId, target.id);
        }
      })
      .catch(() => {
        // The session is still shown from its stored transcript.
      });
  }

  // The first use of an agent's session connection runs the gateway's own command for a
  // ticket, which can take many seconds. Opening the connection when one of the agent's
  // sessions comes into view (a new one included) keeps that wait off the first message.
  const MAX_CONCURRENT_SESSION_DIALS = 6;
  const warmedAgents = new Set<string>();
  const warmAttemptByAgent = new Map<string, number>();
  let sessionDialSeq = 0;
  let sessionConnectionsDestroyed = false;
  const agentInView = $derived(
    selectedSession && connectionAgents.has(selectedSession.agentId) ? selectedSession.agentId : null,
  );
  $effect(() => {
    const agentId = agentInView;
    if (!agentId || warmedAgents.has(agentId)) return;
    warmedAgents.add(agentId);
    const attempt = ++sessionDialSeq;
    warmAttemptByAgent.set(agentId, attempt);
    void watchSession(agentId, null)
      .then((opened) => {
        if (warmAttemptByAgent.get(agentId) !== attempt) return;
        if (sessionConnectionsDestroyed || !connectionAgents.has(agentId)) {
          warmedAgents.delete(agentId);
          warmAttemptByAgent.delete(agentId);
          return;
        }
        if (!opened) {
          warmedAgents.delete(agentId);
          warmAttemptByAgent.delete(agentId);
        }
        queueSessionLinksRefresh();
      })
      .catch(() => {
        if (warmAttemptByAgent.get(agentId) !== attempt) return;
        warmedAgents.delete(agentId);
        warmAttemptByAgent.delete(agentId);
      });
  });
  let sessionLinksRefreshInFlight = false;
  let sessionLinksRefreshQueued = false;

  onDestroy(() => {
    sessionConnectionsDestroyed = true;
  });

  function queueSessionLinksRefresh() {
    if (sessionConnectionsDestroyed) return;
    sessionLinksRefreshQueued = true;
    if (sessionLinksRefreshInFlight) return;
    sessionLinksRefreshInFlight = true;
    queueMicrotask(() => {
      if (sessionConnectionsDestroyed) {
        sessionLinksRefreshInFlight = false;
        sessionLinksRefreshQueued = false;
        return;
      }
      sessionLinksRefreshQueued = false;
      void refreshSessionLinks().finally(() => {
        sessionLinksRefreshInFlight = false;
        if (sessionLinksRefreshQueued && !sessionConnectionsDestroyed) {
          queueSessionLinksRefresh();
        }
      });
    });
  }

  /**
   * Open the single shared session connection for each local host that has one. Every agent on
   * that host shares the same socket, so warming one agent per host opens the connection for all
   * of them without running `hermes` per agent. Distinct hosts dial concurrently so one slow or
   * offline host never blocks healthy hosts behind it.
   */
  async function openSessionConnections() {
    if (sessionConnectionsDestroyed) return;
    for (const agentId of [...warmedAgents]) {
      if (!connectionAgents.has(agentId)) {
        warmedAgents.delete(agentId);
        warmAttemptByAgent.delete(agentId);
      }
    }
    const hostOf = new Map((bootstrap?.config.agents ?? []).map((a) => [a.id, a.hostId]));
    const warmedHosts = new Set<string>();
    for (const agentId of connectionAgents) {
      if (warmedAgents.has(agentId)) {
        warmedHosts.add(hostOf.get(agentId) ?? agentId);
      }
    }
    const targets: Array<{ agentId: string; attempt: number }> = [];
    for (const agentId of connectionAgents) {
      const hostId = hostOf.get(agentId) ?? agentId;
      if (warmedHosts.has(hostId) || warmedAgents.has(agentId)) continue;
      warmedHosts.add(hostId);
      warmedAgents.add(agentId);
      const attempt = ++sessionDialSeq;
      warmAttemptByAgent.set(agentId, attempt);
      targets.push({ agentId, attempt });
    }
    if (targets.length === 0) {
      if (hostHealth.some((h) => h.status === 'connecting')) {
        scheduleGatewayRefresh(50);
      }
      return;
    }

    let nextIndex = 0;
    const workerCount = Math.min(targets.length, MAX_CONCURRENT_SESSION_DIALS);
    const dialTarget = async ({ agentId, attempt }: { agentId: string; attempt: number }) => {
      if (
        sessionConnectionsDestroyed ||
        warmAttemptByAgent.get(agentId) !== attempt ||
        !connectionAgents.has(agentId)
      ) {
        return;
      }
      const opened = await watchSession(agentId, null).catch(() => false);
      if (warmAttemptByAgent.get(agentId) !== attempt) return;
      if (sessionConnectionsDestroyed || !connectionAgents.has(agentId)) {
        warmedAgents.delete(agentId);
        warmAttemptByAgent.delete(agentId);
        return;
      }
      if (!opened) {
        warmedAgents.delete(agentId);
        warmAttemptByAgent.delete(agentId);
      }
      queueSessionLinksRefresh();
      if (!opened || hostHealth.some((h) => h.status === 'connecting')) {
        scheduleGatewayRefresh(50);
      }
    };

    await Promise.allSettled(
      Array.from({ length: workerCount }, async () => {
        while (nextIndex < targets.length && !sessionConnectionsDestroyed) {
          const target = targets[nextIndex++];
          if (target) await dialTarget(target);
        }
      }),
    );
  }

  /** The approvals the gateways list; null when they could not be read. */
  const listApprovals = (agentIds?: readonly string[]): Promise<PendingApprovalsResponse | null> =>
    listPendingApprovals(agentIds)
      .then((res) => normalizePendingApprovalsResponse(res))
      .catch(() => null);

  /** Read gateway-wide approvals and apply them unless superseded by a newer listing. */
  async function refreshAllApprovals() {
    const gen = hostAsksGen;
    const seq = ++approvalFetchSeq;
    const hostSeq = ++approvalsSeq;
    latestFullApprovalSeq = seq;
    const response = await listApprovals();
    if (gen !== hostAsksGen || hostSeq !== approvalsSeq) return;
    takeApprovals(response, seq);
  }

  /** Take over a whole-fleet listing. When a profile fails, its previously known rows stay marked stale. */
  function takeApprovals(response: PendingApprovalsResponse | null, seq = ++approvalFetchSeq) {
    if (seq < latestFullApprovalSeq) return;
    latestFullApprovalSeq = seq;
    allApprovalsUnread = response === null;
    const agents = bootstrap?.config.agents ?? [];
    if (!response) {
      applyApprovalMerge(
        agents.map((a) => a.id),
        null,
      );
      return;
    }
    unreadApprovalHosts = new Set();
    const newerAgents = new Set<string>();
    for (const [agentId, agentSeq] of latestTargetedApprovalSeq) {
      if (agentSeq > seq) newerAgents.add(agentId);
    }
    const scopeAgentIds = agents.map((a) => a.id).filter((id) => !newerAgents.has(id));
    applyApprovalMerge(scopeAgentIds, response);
  }

  /** Merge listed approvals and coverage for `agentIds` only, keeping other agents intact. */
  function mergeAgentApprovals(
    agentIds: readonly string[],
    response: PendingApprovalsResponse | null,
  ) {
    if (!response) {
      allApprovalsUnread = true;
    }
    applyApprovalMerge(agentIds, response);
  }

  function clearPendingSessionChanges(resetSeq = false) {
    if (gatewayPushRefreshTimer) {
      clearTimeout(gatewayPushRefreshTimer);
      gatewayPushRefreshTimer = null;
    }
    pendingFullGatewayRefresh = false;
    pendingChangedSessions.clear();
    pendingDeletedSessionKeys.clear();
    if (resetSeq) lastSessionChangeSeq.clear();
  }

  function forgetExternalSession(key: string) {
    latestTargetedSessionSeq.set(key, ++targetedSessionSeq);
    pendingChangedSessions.delete(key);
    heldDuringCreate.delete(key);
    forgetOrphanedSessionKey(key);
    if (rawSession(key)) {
      sessions = sessions.filter((item) => sessionKey(item) !== key);
    }
    readAloneKeys.delete(key);
    createdHereAtMs.delete(key);
    renamedAt.delete(key);
    settleTitle(key);
    setSeenMarkers(forgetSeenMarker(seenMarkers, key));
    if (gatewayApprovalRecords.some((rec) => `${rec.approval.agentId}:${rec.approval.sessionId}` === key)) {
      setGatewayApprovalRecords(
        gatewayApprovalRecords.filter((rec) => `${rec.approval.agentId}:${rec.approval.sessionId}` !== key),
      );
    }
    if (selectedSessionKey === key) selectedSessionKey = null;
  }

  function armGatewayRefreshTimer(delayMs: number) {
    if (gatewayPushRefreshTimer) clearTimeout(gatewayPushRefreshTimer);
    gatewayPushRefreshTimer = setTimeout(() => {
      gatewayPushRefreshTimer = null;
      if (pendingFullGatewayRefresh) {
        clearPendingSessionChanges();
        void refreshAll();
        return;
      }
      if (loadingSessions) {
        armGatewayRefreshTimer(300);
        return;
      }
      void flushTargetedSessionChanges();
    }, delayMs);
  }

  function scheduleGatewayRefresh(delayMs = 250) {
    pendingFullGatewayRefresh = true;
    pendingChangedSessions.clear();
    pendingDeletedSessionKeys.clear();
    armGatewayRefreshTimer(delayMs);
  }

  function handleSessionsChanged(event: GatewayPushEvent) {
    if (event?.type === 'host.reconnected') {
      reconcileActiveRunsAfterReconnect();
    }
    if (!bootstrap || !firstLoadDone || pendingFullGatewayRefresh) {
      scheduleGatewayRefresh(250);
      return;
    }
    const plan = planSessionPush(event, {
      agents: bootstrap.config.agents,
      sessions,
      lastSeqByScope: lastSessionChangeSeq,
    });
    if (plan.kind === 'full') {
      scheduleGatewayRefresh(250);
      return;
    }
    for (const ref of plan.updated) {
      const key = `${ref.agentId}:${ref.sessionId}`;
      pendingDeletedSessionKeys.delete(key);
      pendingChangedSessions.set(key, ref);
    }
    for (const key of plan.deletedKeys) {
      pendingChangedSessions.delete(key);
      pendingDeletedSessionKeys.add(key);
    }
    if (pendingChangedSessions.size > MAX_TARGETED_SESSION_UPDATES) {
      scheduleGatewayRefresh(250);
      return;
    }
    if (pendingChangedSessions.size > 0 || pendingDeletedSessionKeys.size > 0) {
      armGatewayRefreshTimer(250);
    }
  }

  async function flushTargetedSessionChanges() {
    const updated = [...pendingChangedSessions.values()].filter(
      (ref) => !isHardSuppressedKey(`${ref.agentId}:${ref.sessionId}`),
    );
    const deleted = [...pendingDeletedSessionKeys];
    pendingChangedSessions.clear();
    pendingDeletedSessionKeys.clear();
    for (const key of deleted) {
      forgetExternalSession(key);
    }
    if (updated.length === 0) return;

    const generation = fullRefreshGeneration;
    const revision = titleRevision;
    const seq = ++targetedSessionSeq;
    for (const ref of updated) {
      latestTargetedSessionSeq.set(`${ref.agentId}:${ref.sessionId}`, seq);
    }
    const approvalAgents = [...new Set(
      updated
        .filter((ref) => !hasLiveRun(`${ref.agentId}:${ref.sessionId}`))
        .map((ref) => ref.agentId),
    )];

    const approvalChecks = approvalAgents.map((agentId) => {
      const reqSeq = ++approvalFetchSeq;
      latestTargetedApprovalSeq.set(agentId, reqSeq);
      return { agentId, reqSeq, promise: listApprovals([agentId]) };
    });
    const results = await Promise.allSettled(
      updated.map((ref) => getSession(ref.agentId, ref.sessionId)),
    );
    if (generation !== fullRefreshGeneration) return;

    let fallback = false;
    for (let i = 0; i < updated.length; i += 1) {
      const ref = updated[i];
      const key = `${ref.agentId}:${ref.sessionId}`;
      if (latestTargetedSessionSeq.get(key) !== seq || isHardSuppressedKey(key)) continue;
      const outcome = results[i];
      if (outcome.status === 'rejected') {
        if (isSessionNotFoundError(outcome.reason)) {
          forgetExternalSession(key);
        } else {
          fallback = true;
        }
        continue;
      }
      const fresh = outcome.value;
      const previous = rawSession(key);
      if (!previous && isInternalSessionSource(fresh.source)) continue;
      const live = hasLiveRun(key) || remoteRunning.has(key);
      if (isOrphanedSessionKey(key)) {
        if (isEmptyOrphanedSession(fresh, live)) continue;
        forgetOrphanedSessionKey(key);
      }
      const liveMerged = previous && hasLiveRun(key) ? mergeLiveSummary(previous, fresh) : fresh;
      const placed = preserveSessionPlacement(previous, liveMerged);
      const reviewed = reviewGatewayTitle(previous, placed, revision);
      if (matchesInFlightCreate(fresh, inFlightCreates, { known: Boolean(previous), hasLiveRun: live })) {
        heldDuringCreate.set(key, reviewed);
        continue;
      }
      heldDuringCreate.delete(key);
      replaceSession(reviewed);
      if (
        key === selectedSessionKey &&
        !activeRuns[key] &&
        (!previous || placed.updatedAt > previous.updatedAt || placed.messageCount > previous.messageCount)
      ) {
        invalidateHistory(key);
        refreshSelectedSessionMetrics();
      }
    }

    if (approvalChecks.length > 0) {
      const settled = await Promise.all(
        approvalChecks.map(async (check) => ({ ...check, items: await check.promise })),
      );
      if (generation === fullRefreshGeneration) {
        for (const { agentId, reqSeq, items } of settled) {
          if (reqSeq < latestFullApprovalSeq || latestTargetedApprovalSeq.get(agentId) !== reqSeq) {
            continue;
          }
          mergeAgentApprovals([agentId], items);
        }
      }
    }
    if (fallback && generation === fullRefreshGeneration) {
      scheduleGatewayRefresh(250);
    }
  }

  /**
   * A turn started in a session without a message from this window: the gateway started it
   * when a sub-agent or background process finished, or another client sent a message. It is
   * shown and followed like a turn sent from here.
   */
  function handleSessionTurn(turn: SessionTurnEvent) {
    const key = `${turn.agentId}:${turn.sessionId}`;
    const current = activeRuns[key];
    if (current?.runId === turn.runId) return;
    // A message sent from here that has not ended keeps the view; the other turn is read
    // from the stored transcript when this one ends.
    if (current && !isRunTerminal(current.status) && isOwnRun(current)) return;
    if (current) runIdToSessionKey.delete(current.runId);

    const run: ActiveRunState = {
      ...createInitialRunState({
        runId: turn.runId,
        agentId: turn.agentId,
        sessionId: turn.sessionId,
        userText: '',
        origin: turn.origin,
        noticeKind: turn.displayKind,
        noticeTitle: turn.displayText,
        noticeText: turn.text ?? turn.displayText,
        joined: turn.inProgress,
      }),
      status: 'running',
    };
    streamCoalescer.dropKey(key);
    runIdToSessionKey.set(turn.runId, key);
    priorMetricsCapturedAtByRunId.set(turn.runId, lastTurnCapturedAt(key));
    pendingRateFallbackBySession.delete(key);
    activeRuns = { ...activeRuns, [key]: run };
    noteLatestRun(key, turn.runId);
    void subscribeRunEvents(turn.agentId, turn.runId, null).catch(() => {
      // The run is still brought up to date when its state is asked for.
    });

    if (!rawSession(key)) {
      void refreshAll();
    } else if (turn.origin === 'external' || turn.inProgress) {
      // The message that started it, and what it did so far, are in the stored transcript.
      invalidateHistory(key);
    }
  }

  /** The question each host is being asked, and the one that follows it. A host has one at a time. */
  const hostAsks = new Map<string, { answered: Promise<void>; next: Promise<void> | null }>();
  /** Bumped when configuration changes so queued follow-up questions from before do not fire. */
  let hostAsksGen = 0;
  /** Active `refreshAll` calls in the current config generation so overlapping refreshes do not clear `loadingSessions` early. */
  let refreshesInFlight = 0;
  /** Hosts that were offline when last asked. They are still asked, but nothing waits for them. */
  const awayHosts = new Set<string>();

  /**
   * Read the sessions, the state and the approvals of every host. Each host's part shows when that
   * host answers. The promise settles when all have, without those that were already offline unless
   * `waitForAway`.
   */
  async function refreshAll(waitForAway = false, options?: { skipSessionLinks?: boolean }) {
    // Startup reads everything once it knows the hosts.
    if (!bootstrap) return;
    const gen = hostAsksGen;
    refreshesInFlight += 1;
    fullRefreshGeneration += 1;
    latestFullApprovalSeq = ++approvalFetchSeq;
    latestTargetedSessionSeq.clear();
    clearPendingSessionChanges(true);
    loadingSessions = true;
    actionError = null;
    if (!options?.skipSessionLinks) void refreshSessionLinks();
    const { hosts, agents } = bootstrap.config;
    // An agent on a host that is not configured is an error to show, too.
    const hostIds = new Set([...hosts.map((h) => h.id), ...agents.map((a) => a.hostId)]);
    try {
      await Promise.all(
        [...hostIds].map((id) => {
          const wait = waitForAway || !awayHosts.has(id);
          const answered = refreshHost(id, waitForAway);
          return wait ? answered : undefined;
        }),
      );
    } finally {
      if (gen === hostAsksGen) {
        refreshesInFlight = Math.max(0, refreshesInFlight - 1);
        loadingSessions = refreshesInFlight > 0;
      }
    }
    if (gen !== hostAsksGen) return;
    firstLoadDone = true;
    readJobsSoon();
  }

  /**
   * Ask one host. While it is being asked, one more question follows that answer, which may be
   * older than what the caller wants to see. Nobody waits for the second one when the first found
   * the host offline, unless `waitForAway` (explicit Retry).
   */
  function refreshHost(hostId: string, waitForAway = false): Promise<void> {
    const asking = hostAsks.get(hostId);
    if (asking) {
      const gen = hostAsksGen;
      const followUp = (asking.next ??= asking.answered.then(() => {
        if (gen !== hostAsksGen) return;
        return refreshHost(hostId);
      }));
      if (waitForAway) return followUp;
      return asking.answered.then(() =>
        gen !== hostAsksGen || awayHosts.has(hostId) ? undefined : followUp,
      );
    }
    // Replaced or removed when the configuration changes: an answer from before is not taken.
    const isCurrent = () => hostAsks.get(hostId)?.answered === answered;
    const answered: Promise<void> = askHost(hostId, isCurrent)
      .catch((err) => {
        if (!isCurrent()) return;
        const message = err instanceof Error ? err.message : String(err);
        actionError = message;
        if (!unreadApprovalHosts.has(hostId)) {
          unreadApprovalHosts = new Set([...unreadApprovalHosts, hostId]);
        }
        const hostAgentIds = (bootstrap?.config.agents ?? [])
          .filter((a) => a.hostId === hostId)
          .map((a) => a.id);
        if (hostAgentIds.length > 0) {
          applyApprovalMerge(hostAgentIds, null, message);
        }
      })
      .then(() => {
        if (isCurrent()) hostAsks.delete(hostId);
      });
    hostAsks.set(hostId, { answered, next: null });
    return answered;
  }

  async function askHost(hostId: string, isCurrent: () => boolean) {
    const requestedAtMs = Date.now();
    const revision = titleRevision;
    const answer = await listAllSessions({ limit: SESSION_PAGE_LIMIT }, hostId);
    if (!isCurrent() || !bootstrap) return;
    const { hosts, agents } = bootstrap.config;
    const ofHost = new Set(agents.filter((a) => a.hostId === hostId).map((a) => a.id));
    const failed = new Set(answer.errors.map((e) => e.agentId));
    const answered = new Set([...ofHost].filter((id) => !failed.has(id)));
    /** `all` with the part of these agents replaced, in the order the agents are configured. */
    const withPart = <T extends { agentId: string }>(all: readonly T[], ids: ReadonlySet<string>, part: readonly T[]) =>
      agents.flatMap(({ id }) => (ids.has(id) ? part : all).filter((item) => item.agentId === id));

    const prevSelected = selectedSession;
    const prevKey = prevSelected ? sessionKey(prevSelected) : null;
    const { health } = answer;
    if (health) {
      applyHostHealthUpdate(health.hostId === hostId ? health : { ...health, hostId });
    }
    if (unreadApprovalHosts.has(hostId)) {
      const nextUnread = new Set(unreadApprovalHosts);
      nextUnread.delete(hostId);
      unreadApprovalHosts = nextUnread;
    }
    // With the state of the host, which tells an answered request from an unreachable one.
    if (answer.approvals !== undefined) {
      approvalsSeq += 1;
      allApprovalsUnread = false;
      applyApprovalMerge([...ofHost], {
        approvals: answer.approvals,
        coverage: answer.approvalCoverage ?? [],
      });
    }
    // The list was read a moment ago: a session created since, a message counted for a
    // running turn and a name given since are kept (see sessionList.ts). So are the sessions
    // of an agent that did not answer.
    const answeredSessions: SessionSummary[] = [];
    for (const s of answer.sessions) {
      if (!answered.has(s.agentId)) continue;
      const key = sessionKey(s);
      if (isHardSuppressedKey(key, requestedAtMs)) continue;
      const live = hasLiveRun(key) || remoteRunning.has(key);
      if (isOrphanedSessionKey(key)) {
        if (isEmptyOrphanedSession(s, live)) continue;
        forgetOrphanedSessionKey(key);
      }
      if (
        !isInternalSessionSource(s.source) &&
        matchesInFlightCreate(s, inFlightCreates, { known: Boolean(rawSession(key)), hasLiveRun: live })
      ) {
        heldDuringCreate.set(key, s);
        continue;
      }
      heldDuringCreate.delete(key);
      answeredSessions.push(s);
    }
    const before = sessions.filter((s) => answered.has(s.agentId));
    const listed = mergeSessionList(before, answeredSessions, {
      requestedAtMs,
      isLive: hasLiveRun,
      createdAtMs: createdHereAtMs,
      openedKey: prevKey && readAloneKeys.has(prevKey) ? prevKey : null,
      reviewTitle: (previous, fresh) => reviewGatewayTitle(previous, fresh, revision),
    });
    for (const [key, atMs] of createdHereAtMs) {
      if (atMs < requestedAtMs && answered.has(key.slice(0, key.indexOf(':')))) createdHereAtMs.delete(key);
    }
    for (const [key, atMs] of deletedUnusedAtMs) {
      if (atMs < requestedAtMs && answered.has(key.slice(0, key.indexOf(':')))) deletedUnusedAtMs.delete(key);
    }
    if (!sameSessions(before, listed)) sessions = withPart(sessions, answered, listed);
    fetchErrors = withPart(fetchErrors, ofHost, answer.errors);
    const completeAgentIds = completeAgentsForPruning(
      answeredSessions,
      answered,
      answer.hasMoreByAgent,
      SESSION_PAGE_LIMIT,
    );
    pruneSeenFor(listed, completeAgentIds);
    // Also the path taken after a gateway restart or reconnect.
    if (prevSelected && answered.has(prevSelected.agentId)) refreshSelectedSessionMetrics();
    reconcileTitleRecords(listed, answered, completeAgentIds);
    if (prevSelected && prevKey && !activeRuns[prevKey]) {
      const nextSelected = answeredSessions.find((s) => sessionKey(s) === prevKey);
      if (
        nextSelected &&
        (nextSelected.updatedAt > prevSelected.updatedAt ||
          nextSelected.messageCount > prevSelected.messageCount)
      ) {
        invalidateHistory(prevKey);
      }
    }
  }

  /** Forget the seen markers of sessions that no longer exist (see `pruneSeenMarkers`). */
  function pruneSeenFor(list: SessionSummary[], completeAgentIds: ReadonlySet<string>) {
    if (!seenReady || !bootstrap) return;
    const agentIds = new Set(bootstrap.config.agents.map((a) => a.id));
    setSeenMarkers(
      pruneSeenMarkers(seenMarkers, {
        agentIds,
        completeAgentIds,
        liveKeys: new Set(list.map(sessionKey)),
      }),
    );
  }

  async function finalizeCompletedRun(key: string, run: ActiveRunState) {
    compactions.end(key);
    notifyWorkEnded(run);
    if (run.usage) {
      lastUsageBySession = { ...lastUsageBySession, [key]: run.usage };
    }
    const reportedOutput = run.usage?.output_tokens;
    const rate = finalTurnRate(run.timing, reportedOutput);
    if (rate) {
      pendingRateFallbackBySession.delete(key);
      lastRateBySession = { ...lastRateBySession, [key]: rate };
    } else if (typeof reportedOutput === 'number' && reportedOutput > 0) {
      pendingRateFallbackBySession.delete(key);
      if (key in lastRateBySession) {
        const nextRates = { ...lastRateBySession };
        delete nextRates[key];
        lastRateBySession = nextRates;
      }
    } else if (run.status === 'completed') {
      pendingRateFallbackBySession.set(key, {
        runId: run.runId,
        timing: run.timing,
        startedAt: run.startedAt,
        priorCapturedAt: priorMetricsCapturedAtByRunId.get(run.runId) ?? null,
      });
    }
    void refreshSessionMetrics(run.agentId, run.sessionId);
    void refreshModelNotice(key, run);
    invalidateHistory(key);
    settleHeld(key, run);

    rememberVisibleTitle(key);
    const revision = titleRevision;
    // Refresh session metadata without changing the name already on screen.
    try {
      const fresh = await getSession(run.agentId, run.sessionId);
      applyGatewaySummary({
        ...fresh,
        updatedAt: Math.max(fresh.updatedAt, Math.floor(Date.now() / 1000)),
      }, revision);
    } catch {
      // Non-fatal
    }
    // Note: completed activeRun overlay is cleared only after ChatWorkspace finishes
    // reloading persisted messages (handleHistoryLoaded), so a turn can never vanish.
  }

  /**
   * Find out whether a run moved to another model and, if so, put a quiet line under its
   * turn. Asked once output starts and again when the run ends. The gateway's record of
   * switches (bridge plugin) is used when there is one; otherwise the finished run's own
   * report of the model that answered. Never reports an error.
   */
  /** For each session, the run every recorded model switch was counted for. */
  const switchOwnersBySession = new Map<string, SwitchOwners>();

  /** The number of the newest `refreshModelNotice` question of each run. */
  const noticeRequestSeq = new Map<string, number>();

  async function refreshModelNotice(key: string, run: ActiveRunState) {
    // A run is asked about twice; only the newest question may answer, so a slow answer
    // to the first one cannot replace the notice of the finished run.
    const seq = (noticeRequestSeq.get(run.runId) ?? 0) + 1;
    noticeRequestSeq.delete(run.runId);
    noticeRequestSeq.set(run.runId, seq);
    if (noticeRequestSeq.size > 200) {
      const oldest = noticeRequestSeq.keys().next().value;
      if (oldest !== undefined) noticeRequestSeq.delete(oldest);
    }
    let switches: ModelSwitchEvent[] = [];
    try {
      const answer = await getSessionModelEvents(run.agentId, run.sessionId);
      switches = switchesOfRun(answer, run.timing.sentAt ?? run.startedAt, Date.now());
    } catch {
      // Unreachable or without the plugin: the run's own report is used.
    }
    if (noticeRequestSeq.get(run.runId) !== seq) return;
    // A switch counted for an earlier run of the session is not shown again under this one.
    let owners = switchOwnersBySession.get(key);
    if (!owners) switchOwnersBySession.set(key, (owners = new Map()));
    switches = claimSwitches(owners, run.runId, switches);
    const latest = activeRuns[key]?.runId === run.runId ? activeRuns[key] : run;
    const notice = deriveModelNotice(latest, switches);
    if (!notice) return;
    modelNoticesBySession = {
      ...modelNoticesBySession,
      [key]: upsertModelNotice(modelNoticesBySession[key] ?? [], notice, noticeAnchors),
    };
  }

  /**
   * Stored turn of each finished run. The stored history can load before the run's notice
   * is known, so the anchor is kept and applied when the notice arrives.
   */
  const noticeAnchors = new Map<string, string>();

  function handleNoticeAnchored(key: string, runId: string, turnId: string) {
    rememberNoticeAnchor(noticeAnchors, runId, turnId);
    const list = modelNoticesBySession[key];
    if (!list) return;
    const next = anchorModelNotice(list, runId, turnId);
    if (next !== list) modelNoticesBySession = { ...modelNoticesBySession, [key]: next };
  }

  function invalidateHistory(key: string) {
    historyVersions[key] = (historyVersions[key] ?? 0) + 1;
  }

  function reloadTranscript(session: SessionSummary) {
    const key = sessionKey(session);
    // A menu can outlive its selection. Automatic updates may still supersede a manual read.
    if (key !== sessionInView || !selectedSession || selectedSession.localOnly || loadingHistory) return;
    invalidateHistory(key);
  }

  const MAX_EPHEMERAL_TURNS_PER_SESSION = 50;
  /** Lightweight pre-send anchor metadata per session (scalar counts only; never retains message arrays). */
  const lastHistoryAnchorBySession = new Map<
    string,
    { highestId: number | null; turnCount: number }
  >();
  /** Pre-send history anchor recorded per run so post-run reloads never shift a run's own anchor. */
  const runSendAnchorByRunId = new Map<
    string,
    { anchorId: number | null; anchorTurnCount: number | null }
  >();
  /** Runs already verified as persisted in reloaded session history (never promoted to ephemeral). */
  const persistedRunIds = new Set<string>();

  function lastTurnCapturedAt(key: string): number | null {
    const existing = metricsBySession[key];
    return existing?.source === 'last_turn' &&
      typeof existing.capturedAt === 'number' &&
      Number.isFinite(existing.capturedAt)
      ? existing.capturedAt
      : null;
  }

  function forgetRunTracking(runId: string) {
    runIdToSessionKey.delete(runId);
    runSendAnchorByRunId.delete(runId);
    priorMetricsCapturedAtByRunId.delete(runId);
    persistedRunIds.delete(runId);
  }

  function rememberUnpersistedRun(
    key: string,
    run: ActiveRunState,
    info?: {
      messages: PersistedMessage[];
      historyTurns: Turn[];
      anchorId: number | null;
      anchorTurnCount: number | null;
    },
  ) {
    if (!isRunTerminal(run.status)) return;
    if (persistedRunIds.has(run.runId)) return;
    const existing = ephemeralTurnsBySession[key] ?? [];
    if (!info && existing.some((item) => item.runId === run.runId)) return;
    const recordedAnchor = runSendAnchorByRunId.get(run.runId);
    const sessionAnchor = info ? undefined : lastHistoryAnchorBySession.get(key);
    if (!info && !recordedAnchor && !sessionAnchor) return;
    const messages = info ? info.messages : [];
    const historyTurns = info ? info.historyTurns : [];
    const anchorId = info
      ? info.anchorId
      : (recordedAnchor ? recordedAnchor.anchorId : (sessionAnchor?.highestId ?? null));
    const anchorTurnCount = info
      ? info.anchorTurnCount
      : (recordedAnchor ? recordedAnchor.anchorTurnCount : (sessionAnchor?.turnCount ?? null));
    if (info && !recordedAnchor) {
      runSendAnchorByRunId.set(run.runId, {
        anchorId: info.anchorId,
        anchorTurnCount: info.anchorTurnCount,
      });
    }
    const context = liveMatchContext(run, anchorId, messages);
    if (info && isRunPersistedInHistory(run, historyTurns, messages, context)) {
      persistedRunIds.add(run.runId);
      return;
    }
    const afterMessageId = anchorId ?? (info ? highestMessageId(messages) : null);
    const afterTurnCount = anchorTurnCount ?? (info ? historyTurns.length : 0);
    const entry = createEphemeralTurn(run, afterMessageId, afterTurnCount, context);
    if (!entry) return;
    const nextList = [...existing.filter((item) => item.runId !== entry.runId), entry].slice(
      -MAX_EPHEMERAL_TURNS_PER_SESSION,
    );
    ephemeralTurnsBySession = { ...ephemeralTurnsBySession, [key]: nextList };
  }

  function updateSessionHistoryFiles(
    key: string,
    messages: readonly PersistedMessage[],
    hasMore = false,
    nextCursor: string | null = null,
  ) {
    const sess = rawSession(key) ?? (selectedSessionKey === key ? selectedSession : null);
    const baseDir = sess?.cwd?.trim() || sess?.gitRepoRoot?.trim() || null;
    const extracted = extractSessionFilesFromMessages(messages, baseDir);
    sessionHistoryFiles = {
      sessionKey: key,
      files: extracted.files,
      callIds: extracted.callIds,
      commits: extracted.commits,
      hasMore: Boolean(hasMore && nextCursor),
      nextCursor: hasMore ? nextCursor : null,
    };
  }

  function handleHistoryLoaded(
    key: string,
    info?: {
      messages: PersistedMessage[];
      historyTurns: Turn[];
      anchorId: number | null;
      anchorTurnCount: number | null;
      hasMore?: boolean;
      nextCursor?: string | null;
    },
  ) {
    if (info) {
      updateSessionHistoryFiles(key, info.messages, info.hasMore ?? false, info.nextCursor ?? null);
      lastHistoryAnchorBySession.set(key, {
        highestId: highestMessageId(info.messages),
        turnCount: info.historyTurns.length,
      });
    }
    const existing = ephemeralTurnsBySession[key] ?? [];
    if (info && existing.length > 0) {
      const pruned = prunePersistedEphemeralTurns(existing, info.historyTurns, info.messages);
      if (pruned.length !== existing.length) {
        if (pruned.length === 0) {
          const nextEphemeral = { ...ephemeralTurnsBySession };
          delete nextEphemeral[key];
          ephemeralTurnsBySession = nextEphemeral;
        } else {
          ephemeralTurnsBySession = { ...ephemeralTurnsBySession, [key]: pruned };
        }
      }
    }

    const current = activeRuns[key];
    if (current && isRunTerminal(current.status)) {
      rememberUnpersistedRun(key, current, info);
      if (current.status === 'completed' && !current.pendingSteer) {
        const next = { ...activeRuns };
        delete next[key];
        activeRuns = next;
        forgetRunTracking(current.runId);
      }
      heldHistoryWaits.get(key)?.();
    }
  }

  // --- Send when done -----------------------------------------------------------------------

  /** Turns the user asked to stop; one can still finish before the stop reaches it. */
  const stopRequested = new Set<string>();
  /** Lets a held message go once the turn before it is read from the stored transcript. */
  const heldHistoryWaits = new Map<string, () => void>();
  const HELD_HISTORY_WAIT_MS = 3000;

  function setHeld(key: string, held: HeldMessage | null) {
    const next = { ...heldBySession };
    if (held) next[key] = held;
    else delete next[key];
    heldBySession = next;
    storeHeldMessage(key, held);
  }

  /** Forget the held message of a chat, with its staged files. */
  function dropHeld(key: string) {
    const held = heldBySession[key];
    if (!held) return;
    for (const chip of held.attachments) {
      if (!isReferenceChip(chip)) void discardAttachment(chip.id);
    }
    setHeld(key, null);
  }

  function handleHold(key: string, text: string, attachments: ChatAttachment[]) {
    if (!hasLiveRun(key)) throw new Error('The agent has just finished. Send this as a normal message.');
    setHeld(key, holdMessage(heldBySession[key], text, attachments));
  }

  /** The held message goes back to the box, before anything typed there since. */
  function handleEditHeld(key: string) {
    const held = heldBySession[key];
    if (!held || held.state === 'sending') return;
    updateDraft(key, joinTexts(held.text, draftsBySession[key] ?? ''));
    patchAttachments(key, (chips) => [
      ...held.attachments,
      ...chips.filter((chip) => !held.attachments.some((h) => h.id === chip.id)),
    ]);
    setHeld(key, null);
    composerFocusKey = key;
  }

  /** The user's answer when Iris asked: send it, after the turn that runs now if there is one. */
  function handleSendHeld(key: string) {
    const held = heldBySession[key];
    if (held?.state !== 'asking') return;
    if (hasLiveRun(key)) setHeld(key, { ...held, state: 'waiting', reason: undefined });
    else void sendHeld(key);
  }

  /** A turn has ended: send the message that waited for it, or ask. */
  function settleHeld(key: string, run: ActiveRunState) {
    const stopped = stopRequested.delete(run.runId);
    const held = heldBySession[key];
    if (held?.state !== 'waiting') return;
    const reason = askReason(run, stopped);
    if (reason) setHeld(key, { ...held, state: 'asking', reason });
    else void sendHeld(key, true);
  }

  /** `justEnded`: the turn before it has ended this moment, and its transcript is being read. */
  async function sendHeld(key: string, justEnded = false) {
    const held = heldBySession[key];
    if (!held) return;
    const sending: HeldMessage = { ...held, state: 'sending', reason: undefined };
    setHeld(key, sending);
    // On screen, the stored copy of the finished turn takes the live one's place first, so the
    // chat can tell the turn about to start from the one before it.
    if (justEnded && key === selectedSessionKey && activeRuns[key]) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, HELD_HISTORY_WAIT_MS);
        heldHistoryWaits.set(key, () => {
          clearTimeout(timer);
          resolve();
        });
      });
      heldHistoryWaits.delete(key);
    }
    // The chat was deleted, or its agent removed.
    if (heldBySession[key] !== sending) return;
    // The gateway started a turn of its own meanwhile (a background task finished).
    if (hasLiveRun(key)) {
      setHeld(key, { ...sending, state: 'waiting' });
      return;
    }
    const previousRun = activeRuns[key]?.runId;
    let problem: string | null = null;
    try {
      const target = rawSession(key);
      if (!target) throw new Error('The chat is not in the list. Refresh it and try again.');
      // Sending would open a copy of the chat, which only the user should decide.
      if (!canSendDirectly(target, connectionAgents)) throw new Error('The connection to the agent has changed.');
      await handleSendTurn(target, sending.text, sending.attachments);
    } catch (err) {
      // Once its turn is there the message was accepted, whatever failed afterwards.
      const run = activeRuns[key];
      if (!run || run.runId === previousRun || !isOwnRun(run)) {
        problem = err instanceof Error ? err.message : String(err);
      }
    }
    if (heldBySession[key] !== sending) return;
    setHeld(key, problem === null ? null : { ...sending, state: 'asking', reason: `It was not sent: ${problem.replace(/\.?\s*$/, '.')}` });
  }

  /** A gateway came back: ask each unfinished run for its state and follow it again. */
  function reconcileActiveRunsAfterReconnect() {
    streamCoalescer.flush();
    for (const [key, run] of Object.entries(activeRuns)) {
      if (isRunTerminal(run.status)) continue;
      const fresh = { ...run, reconnectAttempts: 0 };
      activeRuns = { ...activeRuns, [key]: fresh };
      void recoverStreamDisconnect(key, fresh);
    }
  }

  /**
   * Runs of which this page missed events. What arrives for one is held until the missed part
   * is there: shown at once, the text would have a hole in it.
   */
  const heldRuns = new Map<string, { events: RunStreamPayload[]; again: boolean; stalled: boolean }>();
  let refreshingMissed = false;
  let missedAgain = false;

  /**
   * This page missed events: the web event stream dropped and came back, or the page was too
   * slow for it. Read again what those events would have changed.
   */
  function handleEventsMissed() {
    streamCoalescer.flush();
    compactions.endAll();
    for (const [key, run] of Object.entries(activeRuns)) {
      if (!isRunTerminal(run.status)) holdAndCatchUp(key, run.runId);
    }
    if (refreshingMissed) missedAgain = true;
    else void refreshMissed();
  }

  /** One round at a time, so a page that keeps falling behind is not given ever more to read. */
  async function refreshMissed() {
    refreshingMissed = true;
    do {
      missedAgain = false;
      inlineMediaCache.clearStreams();
      if (!bootstrap) {
        const inFlight = bootstrapPromise;
        if (inFlight) await inFlight;
        if (!bootstrap) await bootstrapStartup();
        continue;
      }
      await Promise.allSettled([
        refreshAll(),
        getAppBootstrap().then(({ config }) => {
          const parts = (c: IrisConfig | undefined) =>
            JSON.stringify([c?.hosts, c?.agents, c?.projects, c?.agentSettings]);
          if (parts(config) === parts(bootstrap?.config)) uiConnection.refresh(config.ui);
          else handleConfigChanged(config);
        }),
        listSandboxes().then((list) => (agentSandboxes = list)),
        // A server that was started again follows the session in view from here on.
        followWatchedSession().then(listAnnouncedTurns).then(takeAnnouncedTurns),
        refreshTrackedActiveSubagents(
          watchedSession ? subagentSessionKey(watchedSession.agentId, watchedSession.id) : null,
        ),
        reconcileRestartResume({ hasDeepLink: true }),
      ]);
    } while (missedAgain);
    refreshingMissed = false;
  }

  /** Turns started elsewhere whose announcement this page missed. */
  function takeAnnouncedTurns(turns: SessionTurnEvent[]) {
    for (const turn of turns) {
      const key = `${turn.agentId}:${turn.sessionId}`;
      if (activeRuns[key]?.runId === turn.runId) continue;
      handleSessionTurn(turn);
      // It may have asked something, or ended, before this page knew of it.
      if (activeRuns[key]?.runId === turn.runId) holdAndCatchUp(key, turn.runId);
    }
  }

  function holdAndCatchUp(key: string, runId: string) {
    streamCoalescer.flushKey(key);
    const held = heldRuns.get(runId);
    if (held && !held.stalled) {
      held.events = [];
      held.again = true;
      return;
    }
    heldRuns.set(runId, { events: [], again: false, stalled: false });
    void catchUpRun(key, runId);
  }

  /** Ask for the events of a held run after the last one shown, then let the held ones through. */
  async function catchUpRun(key: string, runId: string) {
    const held = heldRuns.get(runId);
    if (!held) return;
    const unfinished = () => {
      const run = activeRuns[key];
      return run?.runId === runId && !isRunTerminal(run.status) ? run : null;
    };
    let followed = true;
    let failures = 0;
    let run = unfinished();
    while (run) {
      held.again = false;
      try {
        const polled = await getRun(run.agentId, runId);
        if (!(run = unfinished())) break;
        const reconciled = applyPolledRunStatus(run, polled);
        if (isRunTerminal(reconciled.status)) {
          heldRuns.delete(runId);
          activeRuns = { ...activeRuns, [key]: reconciled };
          await finalizeCompletedRun(key, reconciled);
          return;
        }
        const missed = await missedRunEvents(
          run.agentId,
          runId,
          run.lastSeq !== null ? String(run.lastSeq) : null,
        );
        if (!(run = unfinished())) break;
        followed = missed.followed;
        if (missed.complete) {
          const { agentId } = run;
          const next = missed.frames.reduce(
            (state, frame) => applyRunStreamPayload(state, { agentId, runId, kind: 'frame', frame, error: null }),
            run,
          );
          advanceRun(key, run, next);
        } else {
          showGap(key, reconciled);
        }
        failures = 0;
        if (!held.again) break;
      } catch {
        failures += 1;
        if (failures > 5) {
          if (!held.events.length) {
            // Nothing came since: the next event shows that asking again is worthwhile.
            held.stalled = true;
            return;
          }
          if ((run = unfinished())) showGap(key, run);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000 * failures));
      }
      run = unfinished();
    }
    heldRuns.delete(runId);
    for (const payload of held.events) handleRunStreamEvent(payload);
    streamCoalescer.flushKey(key);
    run = unfinished();
    if (run && !followed) {
      void subscribeRunEvents(run.agentId, runId, run.lastSeq !== null ? String(run.lastSeq) : null).catch(() => {
        // The run is brought up to date when its state is asked for.
      });
    }
  }

  /**
   * The missed events of a run cannot be had any more: say so where they are missing. What a
   * turn followed from the middle shows is in the stored transcript, which is read again.
   */
  function showGap(key: string, run: ActiveRunState) {
    activeRuns = { ...activeRuns, [key]: noteMissedPart(run) };
    if (run.joined) invalidateHistory(key);
  }

  async function recoverStreamDisconnect(key: string, run: ActiveRunState) {
    if (isRunTerminal(run.status)) return;
    try {
      const polled = await getRun(run.agentId, run.runId);
      const reconciled = applyPolledRunStatus(run, polled);
      activeRuns = { ...activeRuns, [key]: reconciled };
      if (isRunTerminal(reconciled.status)) {
        await finalizeCompletedRun(key, reconciled);
        return;
      }
      if (reconciled.reconnectAttempts < 5) {
        const attempt = reconciled.reconnectAttempts + 1;
        activeRuns = {
          ...activeRuns,
          [key]: { ...reconciled, reconnectAttempts: attempt },
        };
        const delayMs = Math.min(500 * 2 ** (attempt - 1), 4000);
        const existingTimer = reconnectTimers.get(run.runId);
        if (existingTimer) clearTimeout(existingTimer);
        const timer = setTimeout(() => {
          reconnectTimers.delete(run.runId);
          const latest = activeRuns[key];
          if (latest && latest.runId === run.runId && !isRunTerminal(latest.status)) {
            void subscribeRunEvents(
              latest.agentId,
              latest.runId,
              latest.lastSeq !== null ? String(latest.lastSeq) : null,
            );
          }
        }, delayMs);
        reconnectTimers.set(run.runId, timer);
      }
    } catch {
      // Gateway may be restarting; retry after brief backoff if attempts remain
      if (run.reconnectAttempts < 5) {
        const attempt = run.reconnectAttempts + 1;
        activeRuns = {
          ...activeRuns,
          [key]: { ...run, reconnectAttempts: attempt },
        };
        const timer = setTimeout(() => {
          reconnectTimers.delete(run.runId);
          const latest = activeRuns[key];
          if (latest && latest.runId === run.runId && !isRunTerminal(latest.status)) {
            void recoverStreamDisconnect(key, latest);
          }
        }, Math.min(1000 * attempt, 5000));
        reconnectTimers.set(run.runId, timer);
      }
    }
  }

  function finishedToolCount(run: ActiveRunState): number {
    return run.toolCalls.filter((t) => t.status !== 'running').length;
  }

  const streamCoalescer = createStreamCoalescer({
    onFlush(key, events) {
      const prev = activeRuns[key];
      if (!prev) return;
      const next = applyCoalescedRunEvents(prev, events);
      if (next !== prev) advanceRun(key, prev, next);
    },
  });

  // Commit any buffered deltas before rendering a newly selected chat so there is no stale flash.
  $effect.pre(() => {
    void selectedSessionKey;
    untrack(() => streamCoalescer.flush());
  });

  function handleRunStreamEvent(payload: RunStreamPayload) {
    const key = runIdToSessionKey.get(payload.runId);
    if (!key) return;
    const prev = activeRuns[key];
    if (!prev || prev.runId !== payload.runId) return;
    const held = heldRuns.get(payload.runId);
    if (held) {
      held.events.push(payload);
      if (held.stalled) {
        held.stalled = false;
        void catchUpRun(key, payload.runId);
      }
      return;
    }
    if (isCoalescableStreamDelta(payload)) {
      streamCoalescer.enqueue(key, payload);
      return;
    }
    streamCoalescer.flushKey(key);
    const current = activeRuns[key];
    if (!current || current.runId !== payload.runId) return;
    const next = applyRunStreamPayload(current, payload);
    advanceRun(key, current, next);
    if ((payload.kind === 'error' || payload.kind === 'closed') && !isRunTerminal(next.status)) {
      void recoverStreamDisconnect(key, next);
    }
  }

  /** Take over what one or more events made of a run, with everything that follows from it. */
  function advanceRun(key: string, prev: ActiveRunState, next: ActiveRunState) {
    const wasTerminal = isRunTerminal(prev.status);
    activeRuns = { ...activeRuns, [key]: next };

    const request = waitingRequest(next);
    if (request && request !== waitingRequest(prev)) notifyApprovalNeeded(next);

    // The agent started working in a sandbox (shown for the chat on screen), or gave one back.
    const sandboxCalls = sandboxCallsBetween(agentSandboxes ?? [], prev.toolCalls, next.toolCalls);
    if (sandboxCalls.length > 0) {
      const onScreen = Boolean(bootstrap) && key === railKey;
      const followed = followAgentCalls(railState, key, next.runId, onScreen, sandboxCalls);
      applyRailState(followed.state);
      // A mounted tab switches and reconnects now. One that is still loading reads the
      // selection just recorded for this session, so nothing is left waiting for a mount
      // that could happen in another session.
      if (followed.show) showSandbox(followed.show, { onlyIfMounted: true });
    }

    // A finished tool means a model call has completed, so the context size has moved.
    if (key === selectedSessionKey && finishedToolCount(next) > finishedToolCount(prev)) {
      void refreshSessionMetrics(next.agentId, next.sessionId, METRICS_TOOL_INTERVAL_MS);
    }
    // Each finished step is a stored message: keep the count and the last activity current.
    if (
      !isRunTerminal(next.status) &&
      (finishedToolCount(next) > finishedToolCount(prev) || next.parts.length > prev.parts.length)
    ) {
      void refreshSessionSummary(next.agentId, next.sessionId, SUMMARY_TOOL_INTERVAL_MS);
      // A turn followed from the middle is read from the stored transcript as it goes on.
      if (next.joined && key === selectedSessionKey) {
        const now = Date.now();
        if (now - (joinedReloadAt.get(key) ?? 0) >= JOINED_RELOAD_INTERVAL_MS && !loadingHistory) {
          joinedReloadAt.set(key, now);
          invalidateHistory(key);
        }
      }
    }

    if (!wasTerminal && isRunTerminal(next.status)) {
      // Only here, where the events told how the run ended. Of a run whose end had to be asked
      // for, steps may be missing, and one of them may have used the sandbox.
      if (sawWholeRun(next)) applyRailState(endReply(railState, key, next.runId));
      void finalizeCompletedRun(key, next);
      return;
    }

    // Output has started (so any fallback switch has happened), or a temporary tool route activated.
    if (
      (prev.timing.firstTokenSeenAt === null && next.timing.firstTokenSeenAt !== null) ||
      (next.usedRoutes?.length ?? 0) > (prev.usedRoutes?.length ?? 0)
    ) {
      void refreshModelNotice(key, next);
    }
  }

  /**
   * Hosts, agents or projects were changed in Settings. Take over the new configuration at
   * once, drop anything that pointed at a removed host or agent, and reload sessions and
   * host status so the sidebar, the chat's agent and folder controls and the header pills follow.
   */
  function handleConfigChanged(config: IrisConfig) {
    if (!bootstrap) return;
    bootstrap = { ...bootstrap, config };
    uiConnection.refresh(config.ui);
    agentSettings = parseAgentSettings(config.agentSettings);

    const agentIds = new Set(config.agents.map((a) => a.id));
    const validSavedHostFilter = parseHostFilter(savedHostFilter, config.hosts);
    if (validSavedHostFilter !== savedHostFilter) {
      setHostFilter(validSavedHostFilter);
    }
    if (selectedSession && !agentIds.has(selectedSession.agentId)) selectedSessionKey = null;
    sessions = sessions.filter((s) => agentIds.has(s.agentId));
    if (gatewayApprovalRecords.some((rec) => !agentIds.has(rec.approval.agentId))) {
      setGatewayApprovalRecords(gatewayApprovalRecords.filter((rec) => agentIds.has(rec.approval.agentId)));
    }
    approvalCoverage = Object.fromEntries(
      Object.entries(approvalCoverage).filter(([id]) => agentIds.has(id)),
    );
    for (const id of [...latestTargetedApprovalSeq.keys()]) {
      if (!agentIds.has(id)) latestTargetedApprovalSeq.delete(id);
    }
    ephemeralTurnsBySession = Object.fromEntries(
      Object.entries(ephemeralTurnsBySession).filter(([key]) => agentIds.has(key.split(':')[0] ?? '')),
    );
    for (const key of [...lastHistoryAnchorBySession.keys()]) {
      if (!agentIds.has(key.split(':')[0] ?? '')) lastHistoryAnchorBySession.delete(key);
    }
    for (const key of [...deletedUnusedAtMs.keys()]) {
      if (!agentIds.has(key.slice(0, key.indexOf(':')))) deletedUnusedAtMs.delete(key);
    }
    for (const [key, held] of [...heldDuringCreate]) {
      if (!agentIds.has(held.agentId)) heldDuringCreate.delete(key);
    }
    for (const key of Object.keys(heldBySession)) {
      if (!agentIds.has(key.split(':')[0] ?? '')) dropHeld(key);
    }
    titleCapsByAgent = {};
    for (const p of pendingSessions) {
      if (!agentIds.has(p.agentId)) forgetPending(sessionKey(p));
    }
    fetchErrors = fetchErrors.filter((e) => agentIds.has(e.agentId));
    setGatewayApprovalRecords(gatewayApprovalRecords.filter((rec) => agentIds.has(rec.approval.agentId)));
    hostHealth = config.hosts.flatMap((host) => {
      const prev = hostHealth.find((h) => h.hostId === host.id);
      return prev ? { ...prev, name: host.name, baseUrl: host.baseUrl } : [];
    });
    // An agent may now point at another host or profile, so its cached skills and models are stale.
    skillsByAgent = {};
    modelOptionsByAgent = {};
    peerDefaultVerifyTried.clear();
    metricsBySession = {};
    metricsFetchedAt.clear();
    // A host may have another address, or be gone: what it is being asked now no longer counts.
    hostAsksGen += 1;
    refreshesInFlight = 0;
    loadingSessions = false;
    allApprovalsUnread = false;
    unreadApprovalHosts = new Set();
    approvalsSeq += 1;
    hostAsks.clear();
    awayHosts.clear();
    void refreshAll();
    // An agent may have been added, or moved to a gateway on this computer.
    void refreshSessionLinks().then(() => openSessionConnections());
  }

  let appUnmounted = false;
  let sandboxesChanged = false;
  let bootstrapPromise: Promise<void> | null = null;

  function cancelPairedOpen() {
    pairedOpenPending = false;
    if (pairedOpenTimer) {
      clearTimeout(pairedOpenTimer);
      pairedOpenTimer = null;
    }
  }

  function armPairedOpenTimer() {
    if (!pairedOpenPending || pairedOpenTimer) return;
    pairedOpenTimer = setTimeout(() => {
      pairedOpenTimer = null;
      if (!pairedOpenPending || appUnmounted) return;
      const blockedByUser =
        startupHasDeepLink ||
        settingsOpen ||
        activeView !== 'sessions' ||
        waitingListOpen ||
        chosenSessionKey() !== null ||
        (openingKey !== null && (draftsBySession[openingKey]?.length ?? 0) > 0);
      if (!blockedByUser) {
        const latest = pickLatestPairedSession(sessions);
        if (latest) {
          cancelPairedOpen();
          revealAndSelectSession(latest);
          return;
        }
      }
      cancelPairedOpen();
    }, PAIRED_OPEN_WAIT_MS);
  }

  /** Overlap every independent startup read, then apply their results in deterministic order. */
  function bootstrapStartup(): Promise<void> {
    if (appUnmounted) return Promise.resolve();
    if (bootstrapPromise) return bootstrapPromise;
    bootstrapPromise = (async () => {
      error = null;
      try {
        const browserLink =
          !isTauriRuntime() && typeof window !== 'undefined'
            ? parseBrowserSessionLink(window.location)
            : null;
        if (browserLink) startupHasDeepLink = true;
        if (!pairedOpenConsumed) {
          pairedOpenConsumed = true;
          const justPaired = consumePairedFirstOpen({
            isDesktop: isTauriRuntime(),
            local: typeof localStorage !== 'undefined' ? localStorage : null,
            session: typeof sessionStorage !== 'undefined' ? sessionStorage : null,
          });
          if (justPaired && !browserLink && !startupHasDeepLink) {
            pairedOpenPending = true;
          }
        }
        const bootstrapReq = getAppBootstrap();
        const seenReq = getSessionSeen().catch(() => null);
        const localStateReq = loadLocalSessionState().catch(() => null);
        const linksReq = getSessionLinks().catch(() => null);
        const sandboxesReq = listSandboxes().catch(() => null);
        void sandboxesReq.then((list) => {
          if (!appUnmounted && list && !sandboxesChanged) agentSandboxes = list;
        });

        const data = await bootstrapReq;
        if (appUnmounted) return;
        // Known once the first command was answered: sample data, or a real backend.
        previewMode = isPreviewRuntime();
        bootstrap = data;
        // The config file's preferences, with this device's own screen arrangement over
        // them when it keeps one (a browser client). A shared preference changed on another
        // device is taken over while this one is open.
        await uiConnection.start(data.config.ui);
        if (appUnmounted) {
          uiConnection.stop();
          return;
        }
        const startupView = resolveStartupView(
          startupAgentId,
          savedHostFilter,
          data.config.agents,
        );
        hostFilterWidened = startupView.hostFilter === null && savedHostFilter !== null;
        sidebarAgentFilter = startupView.agentFilter;
        void refreshAppUpdateCheck(updateChannel);
        void refreshBridgeUpdateBatch();
        if (updateCheckTimer) clearInterval(updateCheckTimer);
        updateCheckTimer = setInterval(() => {
          void refreshAppUpdateCheck(updateChannel);
          hermesUpdates.check(hostHealth);
        }, 5 * 60 * 1000);
        agentSettings = parseAgentSettings(data.config.agentSettings);
        await restoreLocalSessionState(data.config, localStateReq);
        if (appUnmounted) return;
        armPairedOpenTimer();
        window.addEventListener('beforeunload', flushLocalSessionState);
        window.addEventListener('pagehide', flushLocalSessionState);
        document.addEventListener('visibilitychange', handleVisibilityFlush);
        const rawSeen = await seenReq;
        if (appUnmounted) return;
        if (rawSeen !== null) {
          seenMarkers = parseSeenMarkers(rawSeen);
        }
        seenReady = true;
        const initialLinks = await linksReq;
        if (appUnmounted) return;
        if (initialLinks) {
          connectionAgents = sessionConnectionAgents(initialLinks);
        }
        void openSessionConnections();
        await refreshAll(false, { skipSessionLinks: true });
        if (appUnmounted) return;
        void pollRemoteRunning();
        const initialLink = (await takePendingDeepLink()) ?? browserLink;
        if (appUnmounted) return;
        startupHasDeepLink = startupHasDeepLink || Boolean(initialLink);
        startupLinkChecked = true;
        if (initialLink) {
          cancelPairedOpen();
          void openDeepLinkTarget(initialLink);
        }
        void reconcileRestartResume({ hasDeepLink: startupHasDeepLink });
        void cleanUpEmptyGatewaySessions().catch(() => {
          // Quiet by design; the next launch looks again.
        });
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      } finally {
        bootstrapPromise = null;
      }
    })();
    return bootstrapPromise;
  }

  onMount(keepAlertsAllowed);

  onMount(async () => {
    // Requests of an earlier run may have been settled since; those still open are raised anew.
    void withdrawWaitingAlerts();
    window.addEventListener('iris-endpoints-changed', refreshEndpointModels);
    window.addEventListener('iris-voice-settings-changed', applyVoiceSettings);
    textZoomInput = installTextZoomInput(window, {
      onStep: (region, direction) => nudgeTextZoom(region, { kind: 'step', steps: direction }),
    });
    try {
      // Register all event listeners concurrently before issuing startup reads so no push
      // event between a read and listener registration can be missed, and web clients settle
      // health/sign-in once before fanning out commands.
      unlistenStreamReconnect = onEventsMissed(handleEventsMissed);
      const listeners = await Promise.all([
        listenRunEvents(handleRunStreamEvent),
        listenSessionTurns(handleSessionTurn),
        listenSubagentEvents(handleSubagentEvent),
        listenSessionCompactions((step) =>
          compactions.apply(sessionKey({ agentId: step.agentId, id: step.sessionId }), step),
        ),
        listenSessionsChanged(handleSessionsChanged),
        listenCronChanged(readJobsSoon),
        listenHostLinkReady(() => {
          void refreshSessionLinks();
          reconcileActiveRunsAfterReconnect();
          scheduleGatewayRefresh(50);
          if (watchedSession) {
            void refreshSessionSubagents(watchedSession.agentId, watchedSession.id);
          }
          void refreshTrackedActiveSubagents(
            watchedSession ? subagentSessionKey(watchedSession.agentId, watchedSession.id) : null,
          );
          void reconcileRestartResume({ hasDeepLink: startupHasDeepLink });
        }),
        listenRestartResumeUpdated(handleRestartResumeUpdated),
        listenSandboxesChanged((list) => {
          sandboxesChanged = true;
          agentSandboxes = list;
        }),
        listenDeepLink((target) => {
          startupHasDeepLink = true;
          cancelPairedOpen();
          void openDeepLinkTarget(target);
        }),
        listenConfigChanged(handleConfigChanged),
        listenFolderDrops(handleFolderDrop),
      ]);
      if (appUnmounted) {
        for (const stop of listeners) stop();
        return;
      }
      [
        unlistenRunEvents,
        unlistenSessionTurns,
        unlistenSubagentEvents,
        unlistenSessionCompactions,
        unlistenSessionsChanged,
        unlistenCronChanged,
        unlistenHostLinkReady,
        unlistenRestartResumeUpdated,
        unlistenSandboxes,
        unlistenDeepLink,
        unlistenConfigChanged,
        unlistenFolderDrops,
      ] = listeners;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      return;
    }
    await bootstrapStartup();
  });

  onDestroy(() => {
    appUnmounted = true;
    cancelPairedOpen();
    window.removeEventListener('iris-endpoints-changed', refreshEndpointModels);
    window.removeEventListener('iris-voice-settings-changed', applyVoiceSettings);
    window.removeEventListener('beforeunload', flushLocalSessionState);
    window.removeEventListener('pagehide', flushLocalSessionState);
    document.removeEventListener('visibilitychange', handleVisibilityFlush);
    flushLocalSessionState();
    existingDraftStore.dispose();
    unlistenRunEvents?.();
    streamCoalescer.destroy();
    unlistenSessionTurns?.();
    unlistenSubagentEvents?.();
    unlistenSessionCompactions?.();
    unlistenSessionsChanged?.();
    unlistenHostLinkReady?.();
    unlistenCronChanged?.();
    jobsReadGen += 1;
    if (jobsTimer) clearTimeout(jobsTimer);
    unlistenRestartResumeUpdated?.();
    if (gatewayPushRefreshTimer) clearTimeout(gatewayPushRefreshTimer);
    unlistenStreamReconnect?.();
    unlistenSandboxes?.();
    remoteRunningStopped = true;
    if (remoteRunningTimer) clearTimeout(remoteRunningTimer);
    unlistenDeepLink?.();
    unlistenConfigChanged?.();
    uiConnection.stop();
    textZoomInput?.destroy();
    if (zoomIndicatorTimer) clearTimeout(zoomIndicatorTimer);
    if (zoomSaveTimer) clearTimeout(zoomSaveTimer);
    if (updateCheckTimer) clearInterval(updateCheckTimer);
    if (bridgeBatchPollTimer) {
      clearInterval(bridgeBatchPollTimer);
      bridgeBatchPollTimer = null;
    }
    unlistenFolderDrops?.();
    if (seenSaveTimer) {
      clearTimeout(seenSaveTimer);
      void saveSessionSeen(seenMarkers).catch(() => {});
    }
    for (const timer of reconnectTimers.values()) {
      clearTimeout(timer);
    }
    reconnectTimers.clear();
    for (const key of [...titleTimers.keys()]) clearTitleTimers(key);
    titleAttempts.clear();
    titleBackfill.dispose();
  });

  function handleKeydown(e: KeyboardEvent) {
    if (matchesShortcut(e, 'app.openSettings')) {
      e.preventDefault();
      setSettingsOpen(!settingsOpen);
    } else if (matchesShortcut(e, 'app.cycleChatWidth')) {
      e.preventDefault();
      if (bootstrap) void handleSettingsChange({ chatWidth: nextChatWidth(chatWidth) });
    } else if (matchesShortcut(e, 'app.textSizeIncrease')) {
      // These three are always cancelled, so the webview never zooms the whole window.
      e.preventDefault();
      nudgeTextZoom(textZoomInput?.activeRegion() ?? 'chat', { kind: 'step', steps: 1 });
    } else if (matchesShortcut(e, 'app.textSizeDecrease')) {
      e.preventDefault();
      nudgeTextZoom(textZoomInput?.activeRegion() ?? 'chat', { kind: 'step', steps: -1 });
    } else if (matchesShortcut(e, 'app.textSizeReset')) {
      e.preventDefault();
      nudgeTextZoom(textZoomInput?.activeRegion() ?? 'chat', { kind: 'reset' });
    } else if (matchesShortcut(e, 'app.focusSearch')) {
      e.preventDefault();
      // Not over another dialog, which has to be answered first. Settings may stay underneath.
      if (!document.querySelector('[aria-modal="true"]:not(.iris-settings-surface)')) openSearch();
    } else if (matchesShortcut(e, 'app.toggleSidebar')) {
      e.preventDefault();
      toggleSidebar();
    } else if (matchesShortcut(e, 'app.toggleRightRail')) {
      // Always cancelled, so the webview never reloads the window on this key.
      e.preventDefault();
      toggleRightRail();
    } else if (matchesShortcut(e, 'app.splitRightRail')) {
      e.preventDefault();
      toggleRightRailSplit();
    } else if (matchesShortcut(e, 'app.newSession')) {
      e.preventDefault();
      startNewSession(null);
    } else if (matchesShortcut(e, 'app.nextApproval')) {
      e.preventDefault();
      jumpToNextApproval();
    } else if (matchesShortcut(e, 'app.showSessions')) {
      e.preventDefault();
      setSettingsOpen(false);
      activeView = 'sessions';
    } else if (matchesShortcut(e, 'app.showCrons')) {
      e.preventDefault();
      setSettingsOpen(false);
      activeView = 'crons';
    } else if (matchesShortcut(e, 'app.refresh')) {
      e.preventDefault();
      void refreshAll();
    } else if (matchesShortcut(e, 'settings.close') && settingsOpen && !updateDialogOpen) {
      e.preventDefault();
      setSettingsOpen(false);
    }
  }

  /** Apply a change from the Settings view (or a shortcut) at once and persist it. */
  async function handleSettingsChange(patch: Partial<SettingsUiState>) {
    const previousFolders = smartFolders;
    if (patch.smartFolders !== undefined) {
      actionError = null;
      smartFolders = patch.smartFolders;
    }
    const appliedFolders = smartFolders;
    if (patch.chatWidth !== undefined) chatWidth = patch.chatWidth;
    if (patch.chatTextSize !== undefined) {
      setTextZoom('chat', { kind: 'set', percent: patch.chatTextSize }, false);
    }
    if (patch.sidebarTextSize !== undefined) {
      setTextZoom('sidebar', { kind: 'set', percent: patch.sidebarTextSize }, false);
    }
    if (patch.appTextSize !== undefined) {
      setTextZoom('app', { kind: 'set', percent: patch.appTextSize }, false);
    }
    if (patch.activityDetail !== undefined) activityDetail = patch.activityDetail;
    if (patch.showMessageTimestamps !== undefined) showMessageTimestamps = patch.showMessageTimestamps;
    if (patch.showMessageUsage !== undefined) showMessageUsage = patch.showMessageUsage;
    if (patch.showNewChatIdeas !== undefined) showNewChatIdeas = patch.showNewChatIdeas;
    if (patch.density !== undefined) density = patch.density;
    if (patch.groupBy !== undefined) groupBy = patch.groupBy;
    if (patch.orderBy !== undefined) orderBy = patch.orderBy;
    if (patch.orderDirection !== undefined) orderDirection = patch.orderDirection;
    if (patch.projectOrder !== undefined) projectOrder = patch.projectOrder;
    if (patch.projectOrderMode !== undefined) projectOrderMode = patch.projectOrderMode;
    if (patch.statusBarVisible !== undefined) statusBarVisible = patch.statusBarVisible;
    if (patch.statusBarHiddenItems !== undefined) {
      statusBarHiddenItems = parseHiddenStatusItems(patch.statusBarHiddenItems);
    } else if (patch.statusBarGpu !== undefined) {
      statusBarHiddenItems = patch.statusBarGpu
        ? statusBarHiddenItems.filter((id) => id !== 'gpu')
        : parseHiddenStatusItems([...statusBarHiddenItems, 'gpu']);
    }
    if (patch.usageSource !== undefined) usageSource = patch.usageSource;
    if (patch.theme !== undefined) theme = patch.theme;
    if (patch.menuTransparency !== undefined) menuTransparency = patch.menuTransparency;
    if (patch.startupAgentId !== undefined) startupAgentId = patch.startupAgentId;
    let channelChanged = false;
    if (patch.updateChannel !== undefined && patch.updateChannel !== updateChannel) {
      updateChannel = patch.updateChannel;
      channelChanged = true;
      void refreshAppUpdateCheck(updateChannel);
    }
    if (patch.autoResumeAfterRestart !== undefined) {
      autoResumeAfterRestart = patch.autoResumeAfterRestart;
    }
    if (patch.mutedAlerts !== undefined) mutedAlerts = [...patch.mutedAlerts];
    try {
      // Favorites, new-session defaults and the agent settings have their own save paths,
      // which roll back and rethrow on failure so the section that asked can show the error.
      if (patch.favoriteModels !== undefined) {
        await handleFavoriteModelsChange(patch.favoriteModels);
      } else if (
        Object.keys(patch).some((key) => key !== 'newSessionDefaults' && key !== 'agentSettings')
      ) {
        await saveCurrentUi();
      }
      if (patch.usageSource !== undefined) refreshAccountUsage();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (patch.smartFolders !== undefined) {
        if (smartFolders === appliedFolders) smartFolders = previousFolders;
        if (!settingsOpen) actionError = `Could not save Smart Folders: ${reason}`;
        throw err;
      }
      actionError = `Could not save settings: ${reason}`;
      if (patch.favoriteModels !== undefined) throw err;
    }
    if (channelChanged) {
      void getHostsHealth()
        .then((list) => {
          for (const entry of list) applyHostHealthUpdate(entry);
        })
        .catch(() => {});
    }
    if (patch.newSessionDefaults !== undefined) {
      await handleNewSessionDefaultsChange(patch.newSessionDefaults);
    }
    if (patch.agentSettings !== undefined) {
      await handleAgentSettingsChange(patch.agentSettings);
    }
  }

  async function handleDialsChange(next: {
    groupBy: GroupByDial;
    orderBy: OrderByDial;
    orderDirection: OrderDirection;
    density: SessionDensity;
  }) {
    groupBy = next.groupBy;
    orderBy = next.orderBy;
    orderDirection = next.orderDirection;
    density = next.density;
    await persistUiQuietly();
  }

  async function handleProjectOrderChange(next: string[], mode?: ProjectOrderMode) {
    projectOrder = next;
    if (mode) projectOrderMode = mode;
    await persistUiQuietly();
  }

  async function handleAgentOrderChange(next: string[]) {
    agentOrder = next;
    await persistUiQuietly();
  }

  function handleSidebarWidthChange(next: number) {
    sidebarWidth = next;
    void persistUiQuietly();
  }

  function handleCollapsedGroupsChange(next: string[]) {
    collapsedGroups = next;
    void persistUiQuietly();
  }

  function applyHostHealthUpdate(entry: HostHealthStatus) {
    if (!bootstrap) return;
    if (entry.online) awayHosts.delete(entry.hostId);
    else awayHosts.add(entry.hostId);
    hostHealth = bootstrap.config.hosts.flatMap(({ id }) =>
      id === entry.hostId ? entry : (hostHealth.find((h) => h.hostId === id) ?? []),
    );
  }

  const isMobileViewport = $derived(viewport.compact);
  const bridgeAttention = $derived(describeBridgeAttention(hostHealth, bridgeUpdateBatch));
  const waitingBatchHostIds = $derived.by(() => {
    const ids = new Set<string>();
    for (const o of evaluateBridgeUpdateBatch(bridgeUpdateBatch, hostHealth)) {
      if (o.kind === 'waiting') ids.add(o.hostId);
    }
    for (const h of activeBridgeUpdateHosts(hostHealth)) {
      ids.add(h.hostId);
    }
    return [...ids];
  });

  // While any companion gateway from a combined Iris update is still waiting for idle or
  // restarting, refresh only those hosts gently while visible so the status bar transitions
  // live once they settle, with zero background polling when nothing is waiting.
  $effect(() => {
    const ids = waitingBatchHostIds;
    if (ids.length === 0) {
      if (bridgeBatchPollTimer) {
        clearInterval(bridgeBatchPollTimer);
        bridgeBatchPollTimer = null;
      }
      return;
    }
    const poll = () => {
      if (document.visibilityState !== 'visible') return;
      for (const id of ids) {
        void getHostHealth(id)
          .then((fresh) => applyHostHealthUpdate(fresh))
          .catch(() => {});
      }
    };
    const timer = setInterval(poll, 15_000);
    bridgeBatchPollTimer = timer;
    return () => {
      clearInterval(timer);
      if (bridgeBatchPollTimer === timer) bridgeBatchPollTimer = null;
    };
  });

  // Good news clears by itself; a waiting or failed gateway keeps the notice.
  // Counted from when the update finished, so that restarting Iris does not start it over.
  const bridgeBatchDoneAt = $derived(bridgeUpdateBatchDoneAt(bridgeUpdateBatch, hostHealth));
  $effect(() => {
    if (bridgeBatchDoneAt == null) return;
    // A gateway's clock can run ahead of this one.
    const age = Math.max(0, Date.now() / 1000 - bridgeBatchDoneAt);
    const timer = setTimeout(
      () => void handleDismissBridgeUpdateBatch(),
      Math.max(0, BRIDGE_SUCCESS_NOTICE_SECS - age) * 1000,
    );
    return () => clearTimeout(timer);
  });
  /** A larger window says it in the status bar, which a phone does not have. */
  const updateOnGear = $derived(
    isMobileViewport && (appUpdateAvailable(deployStatus, updateCheck) || bridgeAttention !== null),
  );
  let mobileDrawerOpen = $state(false);
  let windowWidth = $state(0);
  const railBesideChat = $derived(shownRightRail.open && !rightRailMaximized && !isMobileViewport);
  const shownSidebarWidth = $derived(clampSidebarWidth(sidebarWidth, windowWidth));
  /**
   * The sidebar slides over the workspace instead of standing in it: in a compact window, and
   * while the open rail would otherwise squeeze the chat. Nothing is saved for this, so the
   * sidebar is back in its place once the rail closes or the window is wide enough.
   */
  const sidebarIsDrawer = $derived(
    isMobileViewport || (railBesideChat && !sidebarFitsBesideRail(shownSidebarWidth, windowWidth)),
  );
  const sidebarHidden = $derived(sidebarIsDrawer ? !mobileDrawerOpen : sidebarCollapsed);

  // A drawer left out must not come back by itself the next time the sidebar is one.
  $effect(() => {
    if (!sidebarIsDrawer) mobileDrawerOpen = false;
  });

  function toggleSidebar() {
    if (sidebarIsDrawer) {
      mobileDrawerOpen = !mobileDrawerOpen;
      return;
    }
    sidebarCollapsed = !sidebarCollapsed;
    void persistUiQuietly();
  }

  /**
   * Open or close the right rail, optionally on a given tab. This is the one way in for the
   * toggle at the top right of the main pane, the shortcut, the rail's own close button and
   * anything that opens a tab.
   */
  function setRightRailOpen(open: boolean, tab: RightRailTabId | null = null) {
    if (open && !bootstrap) return;
    const shown = shownRightRail;
    const nextTab = tab ?? shown.tab;
    if (!open && rightRailMaximized) rightRailMaximized = false;
    // Choosing the Sandbox tab that an agent opened changes nothing on screen, but makes it the user's.
    if (open === shown.open && nextTab === shown.tab && nextTab !== SANDBOX_TAB) return;
    applyRailState(
      open
        ? setRail(railState, railKey, true, nextTab)
        : closeSandboxByHand(railState, railKey, liveRunId(railKey), true),
    );
  }

  /** Take over a new state of the rail, with everything that follows from it. */
  function applyRailState(next: RailState) {
    const before = railState;
    if (next === before) return;
    railState = next;
    // A rail that closed by itself must not come back maximized.
    if (rightRailMaximized && !shownRail(next, railKey).open) rightRailMaximized = false;
    // Only the window-wide pair is saved; the Sandbox tab's sessions are not.
    if (next.open !== before.open || next.tab !== before.tab) void persistUiQuietly();
  }

  /** The run in progress in a session, or null. */
  function liveRunId(key: string): string | null {
    const run = activeRuns[key];
    return run && !isRunTerminal(run.status) ? run.runId : null;
  }

  /** The user closed the Sandbox tab, but not the rail: its pane, or the tab behind another. */
  function handleCloseRailTab(tab: RightRailTabId) {
    if (tab === SANDBOX_TAB) applyRailState(closeSandboxByHand(railState, railKey, liveRunId(railKey)));
  }

  function handleRightRailSplitChange(next: boolean) {
    if (next === rightRailSplit) return;
    rightRailSplit = next;
    if (bootstrap) void persistUiQuietly();
  }

  function handleRightRailSecondaryTabChange(tab: RightRailTabId) {
    if (tab === rightRailSecondaryTab) return;
    rightRailSecondaryTab = tab;
    if (bootstrap) void persistUiQuietly();
  }

  function handleCloseRightRailPane(pane: 'primary' | 'secondary') {
    if (!rightRailSplit) return;
    if (pane === 'primary') {
      const keptTab = rightRailSecondaryTab;
      const previousPrimary = shownRightRail.tab;
      const before = railState;
      rightRailSplit = false;
      rightRailSecondaryTab =
        previousPrimary !== keptTab ? previousPrimary : defaultSecondaryRightRailTab(keptTab);
      if (keptTab !== previousPrimary) {
        setRightRailOpen(true, keptTab);
        handleCloseRailTab(previousPrimary);
      }
      if (bootstrap && railState.open === before.open && railState.tab === before.tab) {
        void persistUiQuietly();
      }
      return;
    }
    handleRightRailSplitChange(false);
  }

  function handleEnvironmentHiddenSectionsChange(hidden: string[]) {
    environmentHiddenSections = parseHiddenEnvironmentSections(hidden);
    if (bootstrap) void persistUiQuietly();
  }

  function openRailTabSmart(tab: RightRailTabId) {
    if (rightRailSplit && shownRightRail.open && shownRightRail.tab !== tab) {
      handleRightRailSecondaryTabChange(tab);
    } else {
      setRightRailOpen(true, tab);
    }
  }

  function openContextUsageDrilldown() {
    railRequests.openContextUsage();
    setRightRailOpen(true, 'environment');
  }

  function toggleRightRailSplit() {
    if (!bootstrap) return;
    if (!shownRightRail.open) {
      rightRailSplit = true;
      setRightRailOpen(true);
      void persistUiQuietly();
      return;
    }
    handleRightRailSplitChange(!rightRailSplit);
  }

  /** Add text from a rail tab to the message being written in the open session. */
  function insertIntoComposer(text: string) {
    if (!railSession) return;
    const key = sessionKey(railSession);
    updateDraft(key, appendBlockToDraft(draftsBySession[key] ?? '', text));
    composerFocusKey = key;
  }

  /** Bring the message box into view where the rail covers or replaces the chat. */
  function showComposer() {
    rightRailMaximized = false;
    if (isMobileViewport) setRightRailOpen(false);
  }

  /**
   * Files a rail tab attaches to the open session's message. The chat adds them through its
   * own attachment path; `seq` changes with every request.
   */
  let railAttachments = $state<{ key: string; files: RailAttachment[]; seq: number } | null>(null);
  let railAttachSeq = 0;

  function attachFromRail(files: RailAttachment[]) {
    if (!railSession || files.length === 0) return;
    railAttachSeq += 1;
    railAttachments = { key: sessionKey(railSession), files, seq: railAttachSeq };
  }

  /** The folder of the project the open session belongs to, when it has no folder of its own. */
  const railProjectRoot = $derived.by(() => {
    const name = railSession?.projectName?.trim().toLowerCase();
    if (!name) return null;
    const project = bootstrap?.config.projects.find((p) => p.name.trim().toLowerCase() === name);
    return project?.path?.trim() || null;
  });

  function openCompareSubagents(subagentId?: string) {
    compareSubagents = {
      runIds: compareRun(railSubagentRoster?.items ?? [], anchoredSubagents, subagentId),
      subagentId,
    };
  }

  $effect.pre(() => {
    const key = railSession ? subagentSessionKey(railSession.agentId, railSession.id) : null;
    subagentInspection.bindSession(key);
    if (key !== lastSubagentSessionKey) {
      lastSubagentSessionKey = key;
      compareSubagents = null;
    }
  });

  // A selection opens the lazy tab. Only a new selection should change navigation.
  $effect(() => {
    if (subagentInspection.inspectedId) untrack(() => setRightRailOpen(true, 'agents'));
  });

  $effect(() => {
    const request = railRequests.task;
    if (!request) return;
    if (railSession?.id !== request.sessionId || railSession.agentId !== request.agentId ||
        railSession.hostId !== request.hostId) {
      railRequests.clearTask();
      return;
    }
    untrack(() => setRightRailOpen(true, 'agents'));
  });

  // Leaving Agents ends inspection so the same pill can reopen it in one click.
  const agentsVisible = $derived(
    shownRightRail.open &&
      (shownRightRail.tab === 'agents' || (rightRailSplit && rightRailSecondaryTab === 'agents')),
  );
  $effect(() => {
    if (!agentsVisible) {
      subagentInspection.clear();
      railRequests.clearTask();
    }
  });

  const railSubagentRoster = $derived.by((): SessionSubagentRoster | null => {
    if (!railSession || railSession.localOnly) return null;
    const key = subagentSessionKey(railSession.agentId, railSession.id);
    const existing = subagentsBySession[key];
    if (existing) return existing;
    return {
      supported: runsOverSessionConnection(railSession, connectionAgents),
      items: [],
    };
  });

  function handleRightRailWidthChange(next: number) {
    rightRailWidth = next;
    void persistUiQuietly();
  }

  // Artifacts: `openInArtifacts` (the chat, other rail tabs) shows the rail on its tab, and
  // reads a relative path in the project folder of the session on screen. When split, it
  // targets pane 2 automatically unless pane 1 is already Artifacts.
  $effect(() => registerArtifactRail(() => openRailTabSmart('artifacts')));
  $effect(() => {
    const session = activeView === 'sessions' ? selectedSession : null;
    setArtifactSession(
      session
        ? {
            sessionKey: artifactSessionKey(session),
            agentId: session.agentId,
            cwd: session.cwd?.trim() || null,
          }
        : null,
    );
  });

  /** Open Settings on one section; used by rail tabs that have a page there. */
  function openSettingsSection(sectionId: string) {
    settingsSectionId = sectionId;
    setSettingsOpen(true);
    settingsPageRequest += 1;
  }

  function toggleRightRail() {
    setRightRailOpen(!shownRightRail.open);
  }

  /** Close from inside the rail: its button is gone, so focus goes to the rail toggle. */
  function closeRightRail() {
    setRightRailOpen(false);
    document.querySelector<HTMLElement>('[data-rail-toggle]')?.focus();
  }

  // ---- Actions of the right-click menus that reach across panes ----

  /** A code block's "Send to terminal": the Terminal tab takes the text once it is shown. */
  function sendToTerminal(text: string) {
    railRequests.sendToTerminal(text);
    setRightRailOpen(true, 'terminal');
  }

  /** A project's "Open folder in Files": the Files tab of the open session shows the folder. */
  function openProjectInFiles(project: ProjectConfig) {
    if (!railSession) return;
    railRequests.showFolderInFiles(project.path);
    setRightRailOpen(true, 'files');
  }

  /** A project's "Change folder": its editor in Settings, where the folder is chosen. */
  function editProjectInSettings(project: ProjectConfig) {
    settingsFocus.editProject(project.id);
    openSettingsSection('projects');
  }

  /** Open one agent's page directly in Settings → Agents. */
  function openAgentSettings(agentId: string, tab: 'models' | 'voice' | 'details' = 'models') {
    settingsFocus.openAgent(agentId, tab);
    openSettingsSection('agents');
  }

  /** Open Settings → Providers & accounts focused on a specific gateway and agent. */
  function openProvidersSettings(hostId?: string | null, agentId?: string | null) {
    if (hostId) settingsFocus.openProviders(hostId, agentId ?? null);
    openSettingsSection('providers');
  }

  // Conditional first-run connection readiness checklist (shown only on empty new chats when a
  // required check fails; healthy installs render nothing).
  let connectionReadiness = $state<ConnectionReadiness | null>(null);
  let checkingReadiness = $state(false);
  let readinessBusyAction = $state<'start' | 'http' | 'bridge' | null>(null);
  let readinessActionError = $state<string | null>(null);
  let readinessDismissed = $state(false);
  let readinessSeq = 0;

  const emptyNewChatReadinessKey = $derived.by(() => {
    if (!bootstrap || settingsOpen || activeView !== 'sessions') return null;
    const s = selectedSession;
    if (!s || !s.localOnly) return null;
    return `${s.hostId}:${s.agentId}`;
  });

  async function refreshConnectionReadiness(
    hostId: string | null = selectedSession?.hostId ?? null,
    agentId: string | null = selectedSession?.agentId ?? null,
  ) {
    const seq = ++readinessSeq;
    checkingReadiness = true;
    try {
      const next = await getConnectionReadiness(hostId, agentId);
      if (seq !== readinessSeq) return;
      connectionReadiness = next;
      readinessActionError = null;
    } catch {
      // Never block an empty chat if the optional diagnostic probe itself fails.
    } finally {
      if (seq === readinessSeq) checkingReadiness = false;
    }
  }

  $effect(() => {
    const key = emptyNewChatReadinessKey;
    if (!key) return;
    const sep = key.indexOf(':');
    const hostId = sep >= 0 ? key.slice(0, sep) : null;
    const agentId = sep >= 0 ? key.slice(sep + 1) : null;
    untrack(() => {
      void refreshConnectionReadiness(hostId || null, agentId || null);
    });
  });

  async function handleChecklistStartGateway() {
    const targetHostId = connectionReadiness?.hostId ?? selectedSession?.hostId ?? null;
    const host = targetHostId
      ? bootstrap?.config.hosts.find((h) => h.id === targetHostId) ?? null
      : null;
    const hostId = host?.id ?? targetHostId;
    if (!hostId) {
      openSettingsSection('gateways');
      return;
    }
    const proceed = await confirmGatewayRestart({
      hostId,
      hostName: host?.name ?? connectionReadiness?.hostName ?? 'Local Gateway',
      actionLabel: 'Start gateway',
    });
    if (!proceed) return;
    readinessBusyAction = 'start';
    readinessActionError = null;
    try {
      const result = await restartLocalGateway(hostId);
      if (result.action === 'noop') {
        readinessActionError = result.message;
        return;
      }
      deployRevealRequest += 1;
      await refreshAll();
      await refreshConnectionReadiness(hostId, connectionReadiness?.agentId ?? null);
    } catch (err) {
      readinessActionError = err instanceof Error ? err.message : String(err);
    } finally {
      readinessBusyAction = null;
    }
  }

  async function handleChecklistSwitchToHttp() {
    const targetHostId = connectionReadiness?.hostId ?? selectedSession?.hostId ?? null;
    const host = targetHostId
      ? bootstrap?.config.hosts.find((h) => h.id === targetHostId) ?? null
      : null;
    if (!host) {
      openSettingsSection('gateways');
      return;
    }
    readinessBusyAction = 'http';
    readinessActionError = null;
    try {
      await updateHost(host.id, {
        name: host.name,
        baseUrl: host.baseUrl,
        hermesHome: host.hermesHome ?? null,
        gatewayRestartCommand: host.gatewayRestartCommand ?? null,
        gatewayRestartTimeoutSecs: host.gatewayRestartTimeoutSecs ?? null,
        sessionConnection: 'api',
      });
      await refreshAll();
      await refreshConnectionReadiness(host.id, connectionReadiness?.agentId ?? null);
    } catch (err) {
      readinessActionError = err instanceof Error ? err.message : String(err);
    } finally {
      readinessBusyAction = null;
    }
  }

  async function handleChecklistInstallBridge(hostId: string) {
    const host = bootstrap?.config.hosts.find((h) => h.id === hostId) ?? null;
    const proceed = await confirmGatewayRestart({
      hostId,
      hostName: host?.name ?? connectionReadiness?.hostName ?? 'Local Gateway',
      actionLabel: 'Install bridge & restart',
    });
    if (!proceed) return;
    readinessBusyAction = 'bridge';
    readinessActionError = null;
    try {
      const result = await installLocalBridgePlugin(hostId);
      if (result.action === 'noop') {
        readinessActionError = result.message;
        return;
      }
      deployRevealRequest += 1;
      await refreshConnectionReadiness(hostId, connectionReadiness?.agentId ?? null);
    } catch (err) {
      readinessActionError = err instanceof Error ? err.message : String(err);
    } finally {
      readinessBusyAction = null;
    }
  }

  // The rest of the app follows a project change through `iris://config-changed`.
  async function renameProject(project: ProjectConfig, name: string) {
    await updateProject(project.id, {
      name,
      path: project.path,
      defaultAgentId: project.defaultAgentId ?? null,
    });
  }

  async function removeProjectFromSidebar(project: ProjectConfig, others: HiddenProject[]) {
    await removeProject(project.id, null);
    if (others.length > 0) await hideProjects(others);
  }

  async function hideProjectsFromSidebar(folders: HiddenProject[]) {
    await hideProjects(folders);
  }

  /** The model button's "Set as default for this agent" (Settings, Agents holds the same value). */
  async function setAgentDefaultModelFor(session: SessionSummary, model: FavoriteModel) {
    const agent = bootstrap?.config.agents.find((a) => a.id === session.agentId);
    if (!agent) throw new Error('This agent is no longer configured.');
    await handleAgentSettingsChange(setAgentDefaultModel(agentSettings, agent, model));
  }

  /** The default model a session's agent has of its own (not the one for all agents). */
  function agentOwnDefaultModel(session: SessionSummary): FavoriteModel | null {
    const agent = bootstrap?.config.agents.find((a) => a.id === session.agentId);
    return agent ? (findAgentOverride(agentSettings, agent)?.defaultModel ?? null) : null;
  }

  function openSearch(query = '') {
    if (bootstrap) search = { query };
  }

  /** What the search over the window can do besides opening things: the global shortcuts. */
  const searchActions: SearchAction[] = [
    {
      id: 'app.newSession',
      run: () => {
        setSettingsOpen(false);
        startNewSession(null);
      },
    },
    { id: 'app.openSettings', run: () => setSettingsOpen(true) },
    { id: 'app.showSessions', run: () => showView('sessions') },
    { id: 'app.showCrons', run: () => showView('crons') },
    { id: 'app.nextApproval', run: jumpToNextApproval },
    {
      id: 'app.needsAttention',
      label: 'Needs attention',
      keywords: 'waiting approvals failed jobs coverage alerts',
      run: () => openNeedsAttention(null),
    },
    { id: 'app.toggleSidebar', run: toggleSidebar },
    { id: 'app.toggleRightRail', run: toggleRightRail },
    {
      id: 'app.cycleChatWidth',
      run: () => void handleSettingsChange({ chatWidth: nextChatWidth(chatWidth) }),
    },
    { id: 'app.refresh', run: () => void refreshAll() },
  ];

  function showView(view: typeof activeView) {
    setSettingsOpen(false);
    activeView = view;
  }

  let searchOpenSeq = 0;
  /** Open a found chat, at the found message when it was found by one. */
  async function openSearchedChat(chat: ChatResult) {
    const seq = ++searchOpenSeq;
    let found = sessions.find((s) => s.agentId === chat.agentId && s.id === chat.sessionId);
    if (!found) {
      try {
        found = await getSession(chat.agentId, chat.sessionId);
      } catch (err) {
        actionError = `Could not open “${chat.title}”: ${err instanceof Error ? err.message : String(err)}`;
        return;
      }
      if (seq !== searchOpenSeq) return;
      readAloneKeys.add(sessionKey(found));
      replaceSession(found);
    }
    mobileDrawerOpen = false;
    revealAndSelectSession(found);
    // In a compact window an open rail covers the chat.
    if (isMobileViewport && shownRightRail.open) setRightRailOpen(false);
    messageReveal = chat.message ? { sessionKey: sessionKey(found), target: chat.message } : null;
  }

  function openSearchedSetting(result: SettingsSearchResult) {
    settingReveal = result;
    openSettingsSection(result.sectionId);
  }

  /** Star or unstar a model; favorites persist with the other UI preferences. */
  async function handleToggleFavoriteModel(fav: FavoriteModel) {
    const previous = favoriteModels;
    favoriteModels = toggleFavorite(previous, fav);
    try {
      await saveCurrentUi();
    } catch (err) {
      favoriteModels = previous;
      throw err;
    }
  }

  /** Replace the favorites list (remove or reorder from Settings); persists like a star toggle. */
  async function handleFavoriteModelsChange(next: FavoriteModel[]) {
    const previous = favoriteModels;
    favoriteModels = next;
    try {
      await saveCurrentUi();
    } catch (err) {
      favoriteModels = previous;
      throw err;
    }
  }

  /** Change the saved requests as they stand now, and store them. */
  async function handleSavedRequestsChange(update: (all: readonly SavedRequest[]) => SavedRequest[]) {
    const previous = savedRequests;
    const next = update(previous);
    savedRequests = next;
    try {
      await saveCurrentUi();
    } catch (err) {
      if (savedRequests === next) savedRequests = previous;
      throw err;
    }
  }

  /** Change the pinned documents as they stand now, and store them. */
  async function handleProjectPinsChange(update: (all: readonly ProjectPin[]) => ProjectPin[]) {
    const previous = projectPins;
    const next = update(previous);
    projectPins = next;
    try {
      await saveCurrentUi();
    } catch (err) {
      if (projectPins === next) projectPins = previous;
      throw err;
    }
  }

  async function handleNewSessionDefaultsChange(next: NewSessionDefaults) {
    const previous = newSessionDefaults;
    newSessionDefaults = next;
    try {
      newSessionDefaults = parseNewSessionDefaults(await saveNewSessionDefaults(next));
    } catch (err) {
      newSessionDefaults = previous;
      throw err;
    }
  }

  /**
   * Apply the Agents settings at once and save them. New sessions read `agentSettings` when
   * they are started, so a change takes effect without a restart.
   */
  async function handleAgentSettingsChange(next: AgentSettings) {
    const previous = agentSettings;
    agentSettings = next;
    try {
      agentSettings = parseAgentSettings(await saveAgentSettings(next));
      if (bootstrap) bootstrap = { ...bootstrap, config: { ...bootstrap.config, agentSettings } };
    } catch (err) {
      agentSettings = previous;
      throw err;
    }
  }

  function replaceSession(updated: SessionSummary) {
    const key = sessionKey(updated);
    const idx = sessions.findIndex((s) => sessionKey(s) === key);
    if (idx >= 0) {
      if (sameSessionSummary(sessions[idx], updated)) return;
      sessions = [...sessions.slice(0, idx), updated, ...sessions.slice(idx + 1)];
    } else {
      sessions = [updated, ...sessions];
    }
  }

  /**
   * Take the answer to a change of one session. Only the fields that were asked to change
   * come from it, so it cannot take back a message counted or a name given meanwhile.
   */
  function applySessionChange(updated: SessionSummary, fields: readonly (keyof SessionSummary)[]) {
    const current = rawSession(sessionKey(updated));
    replaceSession(current ? withFields(current, updated, fields) : updated);
  }

  async function handlePinToggle(s: SessionSummary) {
    actionError = null;
    if (s.localOnly) {
      // Remembered locally and applied on the gateway once the session exists.
      updatePending(sessionKey(s), (p) => ({ ...p, pinned: !p.pinned }));
      return;
    }
    try {
      const updated = await patchSession(s.agentId, s.id, { pinned: !s.pinned });
      applySessionChange(updated, ['pinned']);
    } catch (err) {
      actionError = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleRename(s: SessionSummary, title: string) {
    actionError = null;
    if (s.localOnly) {
      updatePending(sessionKey(s), (p) => ({
        ...p,
        request: { ...p.request, title: title.trim() || undefined },
      }));
      return;
    }
    // A name the user typed is final: stop any naming in flight so nothing replaces it.
    const key = sessionKey(s);
    beginTitleAttempt(key);
    clearTitleTimers(key);
    applyTitleFallback(key);
    try {
      const writing = titleWrites.get(key);
      if (writing) await writing.catch(() => {});
      if (!rawSession(key)) return;
      const updated = await patchSession(s.agentId, s.id, { title });
      renamedAt.set(key, ++titleRevision);
      settleTitle(key, updated.title);
      applySessionChange(updated, TITLE_FIELDS);
    } catch (err) {
      actionError = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleFork(s: SessionSummary) {
    actionError = null;
    // A session without a first message has nothing to fork.
    if (s.localOnly) return;
    try {
      const forked = await forkSession(s.agentId, s.id);
      const forkKey = sessionKey(forked);
      createdHereAtMs.set(forkKey, Date.now());
      latestTargetedSessionSeq.set(forkKey, ++targetedSessionSeq);
      pendingChangedSessions.delete(forkKey);
      sessions = upsertSessionFront(sessions, forked);
      selectedSessionKey = forkKey;
    } catch (err) {
      actionError = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleMessageFork(source: SessionSummary, messageId: number, revision: string, requestId: string) {
    const key = sessionKey(source);
    if (source.localOnly || selectedSessionKey !== key || hasLiveRun(key) || remoteRunning.has(key)) {
      throw new Error('Choose a saved message in an idle conversation.');
    }
    const child = await forkThroughMessage(source.agentId, source.id, messageId, revision, requestId);
    const childKey = sessionKey(child);
    createdHereAtMs.set(childKey, Date.now());
    latestTargetedSessionSeq.set(childKey, ++targetedSessionSeq);
    pendingChangedSessions.delete(childKey);
    sessions = upsertSessionFront(sessions, child);
    // A slow response must not take the reader away from a different chat.
    if (selectedSessionKey === key) selectedSessionKey = childKey;
  }

  async function handleArchiveToggle(s: SessionSummary) {
    actionError = null;
    if (s.localOnly) return;
    try {
      const updated = await patchSession(s.agentId, s.id, { archived: !s.archived });
      applySessionChange(updated, ['archived']);
    } catch (err) {
      actionError = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleDelete(s: SessionSummary) {
    actionError = null;
    if (s.localOnly) {
      forgetPending(sessionKey(s));
      return;
    }
    try {
      await deleteSession(s.agentId, s.id);
      const key = sessionKey(s);
      latestTargetedSessionSeq.set(key, ++targetedSessionSeq);
      pendingChangedSessions.delete(key);
      sessions = sessions.filter((item) => sessionKey(item) !== key);
      createdHereAtMs.delete(key);
      renamedAt.delete(key);
      settleTitle(key);
      dropHeld(key);
      clearDraft(key);
      streamCoalescer.dropKey(key);
      setSeenMarkers(forgetSeenMarker(seenMarkers, key));
      railState = forgetSandboxUse(railState, key);
      if (ephemeralTurnsBySession[key]) {
        const nextEphemeral = { ...ephemeralTurnsBySession };
        delete nextEphemeral[key];
        ephemeralTurnsBySession = nextEphemeral;
      }
      lastHistoryAnchorBySession.delete(key);
      if (selectedSessionKey === key) {
        selectedSessionKey = null;
      }
    } catch (err) {
      actionError = err instanceof Error ? err.message : String(err);
    }
  }

  // --- New project dialog -------------------------------------------------------------------

  let showAddProject = $state(false);
  /** A folder dropped from the file manager, handed to the dialog. */
  let droppedFolder = $state<{ path: string; seq: number } | null>(null);
  /** The drop target a dragged folder is over right now. */
  let folderDropZone = $state<'projects' | 'dialog' | 'chat' | null>(null);
  /** Files dropped on the chat, handed to the composer of the session in view. */
  let chatDrop = $state<{ paths: string[]; seq: number } | null>(null);
  /** The project group the sidebar should bring into view. */
  let projectReveal = $state<{ key: string; seq: number } | null>(null);
  let folderSeq = 0;

  function folderDropZoneAt(x: number, y: number): 'projects' | 'dialog' | 'chat' | null {
    const zone = document
      .elementFromPoint(x, y)
      ?.closest<HTMLElement>('[data-folder-drop]')?.dataset.folderDrop;
    return zone === 'projects' || zone === 'dialog' || zone === 'chat' ? zone : null;
  }

  /** A folder dragged in from the file manager: dropped on the Projects section or the dialog. */
  function handleFolderDrop(event: FolderDropEvent) {
    if (event.type === 'leave') {
      folderDropZone = null;
      return;
    }
    const zone = folderDropZoneAt(event.x, event.y);
    if (event.type === 'over') {
      folderDropZone = zone;
      return;
    }
    folderDropZone = null;
    if (zone === 'chat') {
      // Anything dropped on the chat becomes an attachment of the message being written.
      if (event.paths.length > 0) {
        folderSeq += 1;
        chatDrop = { paths: event.paths, seq: folderSeq };
      }
      return;
    }
    const folder = zone ? pickDroppedFolder(event.paths) : null;
    if (!folder) return;
    folderSeq += 1;
    droppedFolder = { path: folder, seq: folderSeq };
    showAddProject = true;
  }

  function closeAddProject() {
    showAddProject = false;
    droppedFolder = null;
  }

  /** Explain why an already-configured project may not be visible in the main sidebar list. */
  function duplicateProjectHint(project: ProjectConfig): string | null {
    if (groupBy !== 'project' || !sidebarAgentFilter || !bootstrap) return null;
    const agent = bootstrap.config.agents.find((a) => a.id === sidebarAgentFilter);
    if (!agent) return null;
    const key = project.name.trim().toLowerCase();
    const hasMatchingSession = sessionsWithLiveStatus.some(
      (s) =>
        s.agentId === sidebarAgentFilter &&
        !s.archived &&
        s.status !== 'archived' &&
        !s.pinned &&
        (s.projectName ?? '').trim().toLowerCase() === key,
    );
    return hasMatchingSession ? null : `Hidden by the ${agent.name} filter.`;
  }

  /** Show a project in the sidebar: the one just added, or the one a chosen folder belongs to. */
  function revealProjectGroup(project: ProjectConfig) {
    if (bootstrap && !bootstrap.config.projects.some((p) => p.id === project.id)) {
      // The saved configuration also arrives as an event; do not wait for it to list the project.
      bootstrap = {
        ...bootstrap,
        config: { ...bootstrap.config, projects: [...bootstrap.config.projects, project] },
      };
    }
    closeAddProject();
    activeView = 'sessions';
    folderSeq += 1;
    projectReveal = { key: project.name.trim().toLowerCase(), seq: folderSeq };
  }

  /**
   * Open a blank new session, with the cursor in its composer. `planNewSession` decides what
   * it starts with: the project the action was taken on (`trigger`), else the project of the
   * session on screen, else the saved default project; and that project's agent. Agent,
   * folder and model can be changed beside the composer until the first message is sent.
   * Asking again while sitting in an untouched new session for the same project goes back
   * to that one.
   *
   * Nothing is sent to the gateway here: the session is created there when its first message
   * goes out (`sendFirstTurn`), so one that never gets content leaves nothing behind.
   */
  function startNewSession(trigger: NewSessionTrigger | null) {
    if (!bootstrap) return;
    cancelPairedOpen();
    const { hosts, agents, projects } = bootstrap.config;
    // Only a session on screen lends its project: one left open behind Crons or Settings does not.
    const shown = sessionInView ? selectedSession : null;
    const { plan } = resolveNewSessionTarget({
      trigger,
      sidebarAgentFilter,
      inView: shown
        ? {
            agentId: shown.agentId,
            projectPath: sessionProjectPath(shown, projects, agents),
            projectName: shown.projectName,
            projectInferred: Boolean(shown.projectInferred),
            emptyNew: isEmptyPendingSession(
              {
                pending: pendingSessions,
                drafts: draftsBySession,
                attachments: attachmentsBySession,
                sending: sendingPendingKeys,
              },
              sessionKey(shown),
            ),
          }
        : null,
      defaults: newSessionDefaults,
      roster: { hosts, agents, projects },
      sessions,
    });
    if (plan.kind === 'reuse') {
      if (shown) composerFocusKey = sessionKey(shown);
      // Asked for, it is a new chat like any other: with the saved requests and ideas.
      openingKey = null;
      return;
    }
    const pending = addPendingSession(plan.prefill);
    if (!pending) {
      actionError = 'Add an agent in Settings before starting a session.';
      return;
    }
    actionError = null;
    // The composer takes the focus, not whatever had it before Settings was opened.
    focusBeforeSettings = null;
    setSettingsOpen(false);
    activeView = 'sessions';
    composerFocusKey = sessionKey(pending);
  }

  /** Put a new session on screen; null when there is no agent to start it with. */
  function addPendingSession(prefill: Parameters<typeof startPendingSession>[0]): PendingSession | null {
    const pending = startPendingSession(prefill, bootstrap?.config.agents ?? [], {
      id: newPendingSessionId(),
      createdAt: Math.floor(Date.now() / 1000),
    });
    if (!pending) return null;
    pendingSessions = [pending, ...pendingSessions];
    selectedSessionKey = sessionKey(pending);
    return pending;
  }

  /** Whether the message box took the focus when Iris opened; later it comes without asking. */
  let openingFocused = false;

  /** With no chat to show, Iris opens a new one, with what waits for the user under its box. */
  function showOpeningScreen() {
    if (!bootstrap) return;
    const { hosts, agents, projects } = bootstrap.config;
    const plan = planNewSession({
      trigger: null,
      inView: null,
      defaults: newSessionDefaults,
      roster: { hosts, agents, projects },
      sessions,
    });
    const pending = plan.kind === 'create' ? addPendingSession(plan.prefill) : null;
    if (!pending) return;
    openingKey = sessionKey(pending);
    // Not on a phone, where the keyboard would cover the list.
    if (!openingFocused && !viewport.compact) composerFocusKey = openingKey;
    openingFocused = true;
  }

  $effect(() => {
    if (!pairedOpenPending || !bootstrap || !localStateLoaded) return;
    const blockedByUser =
      startupHasDeepLink ||
      settingsOpen ||
      activeView !== 'sessions' ||
      waitingListOpen ||
      chosenSessionKey() !== null ||
      (openingKey !== null && (draftsBySession[openingKey]?.length ?? 0) > 0);
    if (blockedByUser || bootstrap.config.agents.length === 0) {
      untrack(cancelPairedOpen);
      return;
    }
    if (!firstLoadDone || !startupLinkChecked) return;
    const latest = pickLatestPairedSession(sessions);
    if (latest) {
      untrack(() => {
        cancelPairedOpen();
        revealAndSelectSession(latest);
      });
      return;
    }
    const connecting =
      loadingSessions ||
      fetchErrors.length > 0 ||
      hostHealth.some((h) => !h.online);
    if (!connecting) {
      untrack(cancelPairedOpen);
    }
  });

  $effect(() => {
    if (!localStateLoaded || !bootstrap?.config.agents.length) return;
    if (pairedOpenPending) return;
    if (activeView === 'sessions' && !settingsOpen && !selectedSessionKey) untrack(showOpeningScreen);
  });

  /** The opening screen while nothing was put into it: it is no chat of the user's yet. */
  const untouchedOpeningKey = $derived(
    openingKey !== null &&
      isEmptyPendingSession(
        { pending: pendingSessions, drafts: draftsBySession, attachments: attachmentsBySession, sending: sendingPendingKeys },
        openingKey,
      )
      ? openingKey
      : null,
  );
  const sidebarSessions = $derived(
    untouchedOpeningKey === null
      ? sessionsWithLiveStatus
      : sessionsWithLiveStatus.filter((s) => sessionKey(s) !== untouchedOpeningKey),
  );

  /** The chat the user is in, if any. */
  function chosenSessionKey(): string | null {
    return selectedSessionKey === untouchedOpeningKey ? null : selectedSessionKey;
  }

  /** Move a session that has not sent its first message to another agent. */
  function handleSelectAgent(s: SessionSummary, agentId: string) {
    const oldKey = sessionKey(s);
    const pending = findPending(oldKey);
    const agent = bootstrap?.config.agents.find((a) => a.id === agentId);
    if (!pending || !agent || sendingPendingKeys.has(oldKey)) return;
    const next = withPendingAgent(pending, agent);
    const newKey = sessionKey(next);
    if (newKey === oldKey) return;
    // The key names the agent, so the draft, the attachments and the selection move with it.
    const composer = rekeyComposerState(
      { drafts: draftsBySession, attachments: attachmentsBySession },
      oldKey,
      newKey,
    );
    pendingSessions = pendingSessions.map((p) => (sessionKey(p) === oldKey ? next : p));
    draftsBySession = composer.drafts;
    attachmentsBySession = composer.attachments;
    moveComments(oldKey, newKey);
    railState = moveSandboxUse(railState, oldKey, newKey);
    if (openingKey === oldKey) openingKey = newKey;
    if (selectedSessionKey === oldKey) {
      // Not a leave: the session in view is the same one under its new key.
      previousSessionInView = newKey;
      selectedSessionKey = newKey;
    }
  }

  /** Choose the folder of a session that has not sent its first message. */
  function handleSelectFolder(s: SessionSummary, path: string | null) {
    const key = sessionKey(s);
    if (sendingPendingKeys.has(key)) return;
    const agent = bootstrap?.config.agents.find((a) => a.id === s.agentId);
    updatePending(key, (p) => withPendingFolder(p, path, agent));
  }

  /** Whether the Agents settings name a default model that could apply to this agent. */
  function hasSavedDefaultModel(agentId: string): boolean {
    const agent = bootstrap?.config.agents.find((a) => a.id === agentId);
    if (!agent) return false;
    return Boolean(agentSettings.global.defaultModel || findAgentOverride(agentSettings, agent)?.defaultModel);
  }

  /** The default model of the Agents settings for one agent, given its model list. */
  function startModelFor(agentId: string, options: ModelOptionsResponse | null): FavoriteModel | null {
    const agent = bootstrap?.config.agents.find((a) => a.id === agentId);
    return agent ? resolveSessionStartModel(agentSettings, agent, options) : null;
  }

  /** Ask the gateway to run a turn in an existing session; resolves with the run id. */
  /** What the gateway accepted: the run, and the message exactly as it went out. */
  interface AcceptedRun {
    runId: string;
    sentText: string;
    sentImages: SentImage[];
  }

  /**
   * Ask the gateway to run a turn in an existing session. The message is put together in Rust
   * from the typed text and the chips, so no file content passes through the webview.
   */
  async function requestRun(
    target: Pick<SessionSummary, 'agentId' | 'id' | 'cwd'>,
    text: string,
    attachments: ChatAttachment[],
    /** Set for a request a voice call hands off: the spoken exchange, for the model only, and
     *  whether the words corrected a turn that ended before it could take them. */
    voice?: { context: string; correction: boolean },
  ): Promise<AcceptedRun> {
    const idempotencyKey = `iris-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const res = await sendTurn(target.agentId, {
      body: { session_id: target.id },
      text,
      items: sendItems(attachments),
      cwd: target.cwd?.trim() || null,
      idempotencyKey,
      voiceContext: voice?.context ?? null,
      voiceAside: voice?.correction ?? false,
    });
    if (!res.runId) {
      throw new Error('Gateway did not return a run_id.');
    }
    return { runId: res.runId, sentText: res.inputText, sentImages: res.images };
  }

  /** Show an accepted run as the session's live turn and follow its event stream. */
  async function trackRun(
    target: Pick<SessionSummary, 'agentId' | 'id'>,
    accepted: AcceptedRun,
    text: string,
    attachments: ChatAttachment[],
    /** When the message was sent, so the wait for the first token includes the request. */
    sentAtMs: number,
  ) {
    const key = sessionKey(target);
    const previous = activeRuns[key];
    if (previous && isRunTerminal(previous.status)) {
      rememberUnpersistedRun(key, previous);
      forgetRunTracking(previous.runId);
    }
    const { runId } = accepted;
    const preSendAnchor = lastHistoryAnchorBySession.get(key);
    runSendAnchorByRunId.set(runId, {
      anchorId: preSendAnchor ? preSendAnchor.highestId : null,
      anchorTurnCount: preSendAnchor ? preSendAnchor.turnCount : 0,
    });
    const initial = createInitialRunState({
      runId,
      agentId: target.agentId,
      sessionId: target.id,
      userText: text,
      attachments,
      sentText: accepted.sentText,
      sentImages: accepted.sentImages,
      nowMs: sentAtMs,
    });
    streamCoalescer.dropKey(key);
    runIdToSessionKey.set(runId, key);
    priorMetricsCapturedAtByRunId.set(runId, lastTurnCapturedAt(key));
    pendingRateFallbackBySession.delete(key);
    activeRuns = { ...activeRuns, [key]: initial };
    noteLatestRun(key, runId);
    await subscribeRunEvents(target.agentId, runId, null);
  }

  /**
   * First message of a new session: create the session on the gateway, start the run, and
   * only then swap the local placeholder for the real session. If the run cannot be started
   * the placeholder stays as it was and the session just created is removed again.
   */
  async function sendFirstTurn(
    s: SessionSummary,
    text: string,
    attachments: ChatAttachment[],
    voice?: { context: string; correction: boolean },
  ) {
    const oldKey = sessionKey(s);
    let pending = findPending(oldKey);
    if (!pending) throw new Error('This session is no longer open. Start a new one.');
    // Locked from here on: while the message is on its way the session is neither discarded
    // on leave nor given another agent, folder or model. Every way out below unlocks it.
    sendingPendingKeys.add(oldKey);
    firstTurnSentAt = { ...firstTurnSentAt, [oldKey]: Math.floor(Date.now() / 1000) };
    const endFirstTurnSend = () => {
      sendingPendingKeys.delete(oldKey);
      const next = { ...firstTurnSentAt };
      delete next[oldKey];
      firstTurnSentAt = next;
    };
    /** The level the gateway accepted with the session's model, if one was sent. */
    let effort: string | null = null;
    // Taken before the session is created, so the wait for the first token includes it.
    const sentAtMs = Date.now();
    let created: SessionSummary | null = null;
    let accepted: AcceptedRun;
    try {
      if (!pending.modelChosen && !pending.request.model) {
        // Sent before the agent's models were known (or when a saved default was only seen
        // on a peer profile): verify the target profile's own catalog before applying it.
        let options: ModelOptionsResponse | null = modelOptionsByAgent[pending.agentId] ?? null;
        const pendingAgentId = pending.agentId;
        const targetAgent = bootstrap?.config.agents.find((a) => a.id === pendingAgentId) ?? null;
        const needsPeerVerification = Boolean(
          targetAgent &&
            options &&
            peerDiscoveredDefaultCandidate(
              agentSettings,
              targetAgent,
              options,
              displayModelOptionsFor(pending.agentId),
            ),
        );
        if ((!options && hasSavedDefaultModel(pending.agentId)) || needsPeerVerification) {
          const fresh = await getModelOptions(pending.agentId).catch((): ModelOptionsResponse | null => null);
          if (fresh) {
            options = fresh;
            modelOptionsByAgent = { ...modelOptionsByAgent, [pending.agentId]: fresh };
          }
          // A model or effort picked during the wait is the user's decision and is kept.
          pending = findPending(oldKey) ?? pending;
        }
        const settled = withDefaultModel(pending, startModelFor(pending.agentId, options));
        if (settled !== pending) {
          pending = settled;
          updatePending(oldKey, () => settled);
        }
      }
      const createHold: InFlightCreate = {
        id: ++nextInFlightCreateId,
        agentId: pending.agentId,
        requestedTitle: pending.request.title?.trim() || null,
      };
      inFlightCreates.push(createHold);
      try {
        created = await createSession(pending.agentId, pending.request);
      } finally {
        finishInFlightCreate(createHold, created ? sessionKey(created) : null);
      }
      // A new session with a chosen model starts on an explicit reasoning effort: the level
      // picked for it, else the level last chosen anywhere, else the default level, fitted
      // to the levels that model offers (`startingEffort`). The effort can only be sent
      // together with a model, and sending one pins the session to it, so a session left on
      // the agent's own default model is not touched.
      const { provider, model } = pending.request;
      if (provider && model) {
        const level =
          resolvePickerEffort(
            displayModelOptionsFor(pending.agentId),
            { provider, model },
            startingEffort(pending, usualEffort),
          )?.current ?? null;
        const applied = setSessionModel(created.agentId, created.id, {
          provider,
          model,
          // A model without a reasoning control is sent no level.
          ...(level || pending.fast !== undefined ? { model_options: {
            ...(level ? { reasoning_effort: level } : {}),
            ...(pending.fast !== undefined ? { fast: pending.fast } : {}),
          } } : {}),
        });
        // A level the user picked for this session must take effect before the message goes
        // out. A level nobody picked for it must never be the reason a first message fails.
        if (pending.reasoningEffort || pending.fast !== undefined) await applied;
        const levelAccepted = await applied.then(
          () => true,
          () => false,
        );
        if (levelAccepted) effort = level;
      }
      accepted = await requestRun(created, text, attachments, voice);
    } catch (err) {
      endFirstTurnSend();
      if (created) void removeUnusedGatewaySession(created.agentId, created.id);
      // The composer puts the text back itself while this session is in view. If the user
      // has moved on, keep it as the session's draft so nothing typed is lost.
      if (sessionInView !== oldKey && findPending(oldKey)) {
        draftsBySession = { ...draftsBySession, [oldKey]: text };
        attachmentsBySession = { ...attachmentsBySession, [oldKey]: attachments };
      }
      throw err;
    }
    endFirstTurnSend();

    const real: SessionSummary = {
      ...created,
      reasoningEffort: effort,
      fast: pending.fast,
      pinned: created.pinned || pending.pinned,
      updatedAt: Math.max(created.updatedAt, Math.floor(Date.now() / 1000)),
      // The message just sent counts at once; the gateway's own count follows.
      messageCount: Math.max(created.messageCount, 1),
    };
    const newKey = sessionKey(real);
    stagingSessionKeys.delete(newKey);
    latestTargetedSessionSeq.set(newKey, ++targetedSessionSeq);
    pendingChangedSessions.delete(newKey);
    // Anything typed while the message was on its way moves over with the session.
    const draft = draftsBySession[oldKey];
    const queued = attachmentsBySession[oldKey];
    const wasSelected = selectedSessionKey === oldKey;
    // So does the Sandbox tab, when the draft had it open.
    railState = moveSandboxUse(railState, oldKey, newKey);
    forgetPending(oldKey);
    if (draft) updateDraft(newKey, draft);
    if (queued?.length) attachmentsBySession = { ...attachmentsBySession, [newKey]: queued };
    createdHereAtMs.set(newKey, Date.now());
    sessions = upsertSessionFront(sessions, real);
    // A voice call that sent this first message stays with the session under its new key.
    if (voiceSessionKey === oldKey) voiceSessionKey = newKey;
    voiceCall.chatRenamed(oldKey, newKey);
    moveComments(oldKey, newKey);
    if (wasSelected) selectedSessionKey = newKey;

    if (pending.pinned && !created.pinned) {
      void patchSession(real.agentId, real.id, { pinned: true })
        .then((updated) => applySessionChange(updated, ['pinned']))
        .catch(() => {
          // The pin can be set again from the sidebar.
        });
    }
    // The turn is accepted, so the session has a message: name it, beside the turn.
    if (!pending.request.title?.trim()) startFirstTitle(real, text, attachments);
    await trackRun(real, accepted, text, attachments, sentAtMs);
  }

  /** The session as its gateway reported it, without what Iris overlays for display. */
  function rawOf(s: SessionSummary): SessionSummary {
    return rawSession(sessionKey(s)) ?? s;
  }

  async function handleSendTurn(
    s: SessionSummary,
    text: string,
    attachments: ChatAttachment[],
    voice?: { context: string; correction: boolean },
    options?: { restoreDraftOnFailure?: boolean },
  ) {
    if (s.localOnly) return sendFirstTurn(s, text, attachments, voice);
    const nowSec = Math.floor(Date.now() / 1000);
    let target = s;
    if (!canSendDirectly(target, connectionAgents)) {
      const oldKey = sessionKey(target);
      const forked = await forkSession(target.agentId, target.id);
      const mergedFork: SessionSummary = {
        ...forked,
        projectName: forked.projectName || target.projectName,
        projectInferred: forked.cwd ? false : (forked.projectInferred ?? target.projectInferred),
        cwd: forked.cwd ?? target.cwd,
        pinned: target.pinned || forked.pinned,
        updatedAt: nowSec,
      };
      const forkKey = sessionKey(mergedFork);
      createdHereAtMs.set(forkKey, Date.now());
      latestTargetedSessionSeq.set(forkKey, ++targetedSessionSeq);
      pendingChangedSessions.delete(forkKey);
      // Replace the ended/branched parent row in-place and deduplicate against any
      // gateway-pushed copy of the new fork so no duplicate row appears.
      sessions = upsertSessionFront(sessions, mergedFork, [oldKey]);
      const carriedDraft = draftsBySession[oldKey] ?? '';
      existingDraftStore.rekey(oldKey, forkKey, carriedDraft);
      if (carriedDraft) {
        draftsBySession = setSessionDraft(clearSessionDraft(draftsBySession, oldKey), forkKey, carriedDraft);
      } else {
        draftsBySession = clearSessionDraft(draftsBySession, oldKey);
      }
      // A voice call that asked for this message stays with the chat it became.
      if (voiceSessionKey === oldKey) voiceSessionKey = forkKey;
      voiceCall.chatRenamed(oldKey, forkKey);
      selectedSessionKey = forkKey;
      target = mergedFork;
    } else {
      replaceSession({ ...rawOf(target), updatedAt: nowSec });
    }

    // Taken before the request, so the wait for the first token includes it.
    const sentAtMs = Date.now();
    let accepted: AcceptedRun;
    try {
      accepted = await requestRun(target, text, attachments, voice);
    } catch (err) {
      // The session connection may have gone; the next message is then sent the other way.
      void refreshSessionLinks();
      const targetKey = sessionKey(target);
      // Restore the draft only for composer-originated sends (never for a queued "Send when
      // done" release or voice turn, which manages its own failure state separately).
      if (
        options?.restoreDraftOnFailure &&
        !voice &&
        heldBySession[targetKey]?.state !== 'sending' &&
        selectedSessionKey !== targetKey &&
        !draftsBySession[targetKey]
      ) {
        updateDraft(targetKey, text);
      }
      throw err;
    }
    const targetKey = sessionKey(target);
    const sent = rawSession(targetKey);
    if (sent) {
      // The message just sent counts at once; the gateway's own count follows.
      replaceSession({ ...sent, messageCount: sent.messageCount + 1, updatedAt: nowSec });
      // A session that somehow has no name yet (created elsewhere, never used) gets one now.
      if (
        sent.messageCount === 0 &&
        !visibleTitle(sent) &&
        !titleRecords[targetKey]
      ) {
        startFirstTitle(sent, text, attachments);
      }
    }
    await trackRun(target, accepted, text, attachments, sentAtMs);
  }

  /**
   * Steer the running turn. Chips go by id, as with a message: Rust turns them into the steer's
   * text, puts its pictures on the host and names their paths, or refuses the whole steer, so
   * nothing is dropped on the way.
   */
  async function handleSteerTurn(
    s: SessionSummary,
    text: string,
    attachments: ChatAttachment[] = [],
    /** Said aloud on a voice call, whose voice already answered it. */
    spoken = false,
  ) {
    const key = sessionKey(s);
    const run = activeRuns[key];
    if (!run || isRunTerminal(run.status)) {
      // The turn ended while the message was written: say so instead of losing it.
      throw new Error('The run has ended. Send this as a normal message.');
    }

    await steerRun(
      s.agentId,
      run.runId,
      {
        input: text,
        ...(attachments.length > 0 ? { items: sendItems(attachments), cwd: s.cwd?.trim() || null } : {}),
        ...(spoken ? { spoken: true } : {}),
      },
    );
    if (!spoken && (draftsBySession[key] ?? '').trim() === text.trim()) {
      clearDraft(key);
    }
    // Events of the turn may have arrived while the steer was on its way.
    streamCoalescer.flushKey(key);
    const latest = activeRuns[key];
    const current = latest && latest.runId === run.runId ? latest : run;
    activeRuns = {
      ...activeRuns,
      [key]: appendRunSteer(current, text, Date.now(), attachments),
    };
  }

  /**
   * Send the message and deny `approval`, the request that was on the card. The message leaves the
   * box as soon as the gateway took it, whatever becomes of the refusal and whichever chat is
   * open by then: it is never sent twice.
   */
  async function handleDenyAndSend(
    s: SessionSummary,
    approval: RunApprovalRequest,
    text: string,
    attachments: ChatAttachment[],
  ): Promise<DenyAndSendResult> {
    const key = sessionKey(s);
    const runId = activeRuns[key]?.runId;
    const typed = draftsBySession[key];
    return denyAndSend({
      isOpen: () => {
        streamCoalescer.flushKey(key);
        const run = activeRuns[key];
        return (
          run?.runId === runId &&
          Boolean(run?.pendingApproval && isSameApproval(run.pendingApproval, approval)) &&
          !approvalAnswers.has(s.agentId, approval.runId, approval.requestId)
        );
      },
      send: async () => {
        await handleSteerTurn(s, text, attachments);
        if (draftsBySession[key] === typed) clearDraft(key);
        patchAttachments(key, (later) => later.filter((chip) => !attachments.some((sent) => sent.id === chip.id)));
      },
      deny: () => handleApproveTurn(s, approval, 'deny'),
      remaining: () => {
        const run = activeRuns[key];
        return run?.pendingApproval ? 1 + (run.queuedApprovals?.length ?? 0) : 0;
      },
    });
  }

  async function handleStopTurn(s: SessionSummary) {
    const key = sessionKey(s);
    streamCoalescer.flushKey(key);
    const run = activeRuns[key];
    if (!run || isRunTerminal(run.status)) return;
    stopRequested.add(run.runId);
    try {
      await stopRun(s.agentId, run.runId);
    } catch (err) {
      stopRequested.delete(run.runId);
      throw err;
    }
  }

  /** Answer the question the agent asked in this session's turn; an empty answer skips it. */
  async function handleAnswerQuestion(s: SessionSummary, asked: RunQuestion, answer: string) {
    const key = sessionKey(s);
    const run = activeRuns[key];
    const question = run?.pendingQuestion;
    if (!run || !question) return;
    if (question.requestId !== asked.requestId) {
      throw new Error('The question changed before your answer was sent. Nothing was sent: check the question shown now.');
    }
    await answerRunQuestion(s.agentId, run.runId, question.requestId, question.executionGeneration, answer);
    streamCoalescer.flushKey(key);
    const latest = activeRuns[key];
    if (latest) activeRuns = { ...activeRuns, [key]: clearAnsweredQuestion(latest, question) };
  }

  /**
   * Send the user's choice for `approval`, the request that was on the card they clicked. When
   * that is no longer the open one, nothing is sent: a choice never counts for another request.
   * False when the gateway had already stopped waiting, so the choice did not count.
   */
  async function handleApproveTurn(s: ChatTarget, approval: RunApprovalRequest, choice: string): Promise<boolean> {
    const key = sessionKey(s);
    const run = activeRuns[key];
    const replaced = 'The approval request changed before your answer was sent. Nothing was sent: check the request shown now.';
    if (run?.pendingApproval) {
      if (!isSameApproval(run.pendingApproval, approval)) throw new ApprovalReplacedError(replaced);
      let polled: Record<string, unknown> | null = null;
      if (run.pendingApproval.executionGeneration == null || !run.pendingApproval.requestId) {
        try {
          polled = await getRun(s.agentId, run.runId);
        } catch {
          // Fall back to the fields already present on the SSE approval event
        }
        // Read again: requests may have arrived or ended during the lookup.
        const now = activeRuns[key];
        if (!now?.pendingApproval || !isSameApproval(now.pendingApproval, approval)) throw new ApprovalReplacedError(replaced);
        if (!approval.requestId && !polled && choice !== 'deny') {
          throw new Error(
            'This gateway does not say which request an answer is for, and it could not be asked what is waiting. Nothing was sent: try again.',
          );
        }
        if (couldAllowQueued(now, choice)) {
          throw new Error(
            'Another approval is waiting, and this gateway does not say which one an answer is for. Nothing was sent: deny this request or stop the turn.',
          );
        }
      }
      const answered = run.pendingApproval;
      const body = buildApprovalResponseBody(choice, answered, polled);
      const answeredBefore = approvalAnswers.markSent(s.agentId, run.runId, answered.requestId);
      let refused = false;
      try {
        refused = isAlreadyResolvedResponse(await approveRun(s.agentId, run.runId, body));
      } catch (err) {
        if (!isApprovalAlreadySettled(err)) {
          if (!answeredBefore) approvalAnswers.forget(s.agentId, run.runId, answered.requestId);
          throw err;
        }
        refused = true;
      }
      streamCoalescer.flushKey(key);
      const latest = activeRuns[key];
      if (latest) {
        activeRuns = { ...activeRuns, [key]: applyApprovalAnswer(latest, answered, { refused, answeredBefore }) };
      }
      return !refused || answeredBefore;
    }

    const extRec = externalApprovalRecordsBySession[key];
    if (!extRec) return false;
    if (extRec.stale) {
      throw new Error("This approval couldn't be verified on its host. Refresh to check whether it is still waiting.");
    }
    const ext = extRec.approval;
    if (ext.requestId !== approval.requestId) throw new ApprovalReplacedError(replaced);
    if (ext.executionGeneration === null) {
      throw new Error('Pending approval is missing execution_generation; refresh and try again.');
    }
    const extKey = externalApprovalKey(ext);
    const answeredBefore = approvalAnswers.markSent(ext.agentId, ext.sessionId, ext.requestId);
    let refused = false;
    try {
      refused = isAlreadyResolvedResponse(
        await respondPendingApproval(s.agentId, {
          sessionId: ext.sessionId,
          requestId: ext.requestId,
          executionGeneration: ext.executionGeneration,
          choice,
        }),
      );
    } catch (err) {
      if (!isApprovalAlreadySettled(err)) {
        if (!answeredBefore) approvalAnswers.forget(ext.agentId, ext.sessionId, ext.requestId);
        throw err;
      }
      refused = true;
    }
    closeExternalApproval(
      extKey,
      key,
      refused && !answeredBefore
        ? { ...externalRunApproval(ext), expired: { reason: 'not_pending', at: Date.now() } }
        : null,
    );
    invalidateHistory(key);
    return !refused || answeredBefore;
  }

  /** The deadline of an open approval passed while its card was on screen. */
  function handleApprovalExpired(s: ChatTarget, approval: RunApprovalRequest) {
    const key = sessionKey(s);
    streamCoalescer.flushKey(key);
    const run = activeRuns[key];
    if (run?.pendingApproval) {
      activeRuns = { ...activeRuns, [key]: expireRunApproval(run, approval, 'timeout') };
      return;
    }
    const ext = externalApprovalsBySession[key];
    if (!ext || ext.requestId !== approval.requestId) return;
    closeExternalApproval(externalApprovalKey(ext), key, {
      ...approval,
      expired: { reason: 'timeout', at: Date.now() },
    });
  }

  /** The user dismissed an approval card that no longer takes an answer. */
  function handleDismissApproval(s: SessionSummary, approval: RunApprovalRequest) {
    const key = sessionKey(s);
    streamCoalescer.flushKey(key);
    const run = activeRuns[key];
    if (run) {
      let next = run.pendingApproval ? expireRunApproval(run, approval, 'timeout') : run;
      if (next.expiredApproval && next.expiredApproval.requestId === approval.requestId) {
        next = dismissExpiredApproval(next);
      }
      if (next !== run) {
        activeRuns = { ...activeRuns, [key]: next };
        return;
      }
    }
    if (!approval.requestId) return;
    closeExternalApproval(externalApprovalKey({ agentId: s.agentId, sessionId: s.id, requestId: approval.requestId }), key, null);
  }

  async function handleSelectModel(s: SessionSummary, selection: ModelPickerSelection | null) {
    // A level the user clicked is the one new sessions start on from now on. One that only
    // came along with a model, fitted to it, says nothing about what they want elsewhere.
    if (selection?.effortChosen) {
      usualEffort = parseReasoningEffort(selection.reasoningEffort) ?? usualEffort;
    }
    // Effort changes keep speed. A different route never inherits a paid speed choice.
    if (selection && selection.fast === undefined && s.fast != null) {
      const same = selection.provider === s.provider && selection.model === s.model;
      selection = { ...selection, fast: same && s.fast };
    }
    if (
      selection &&
      isPeerDiscoveredModel(displayModelOptionsFor(s.agentId), selection.provider, selection.model)
    ) {
      // Refresh the target profile so Iris verifies whether it actually offers this peer-discovered model.
      void ensureAgentMetadata(s.agentId, true);
    }
    if (s.localOnly) {
      // Choosing a model is not content: it is kept with the new session and sent on creation.
      // No selection means the agent's own default, which is a decision too.
      updatePending(sessionKey(s), (p) => withChosenModel(p, selection));
      return;
    }
    if (!selection) return;
    const body: Record<string, unknown> = {
      provider: selection.provider,
      model: selection.model,
    };
    // The session picker reports a level for every model that has one.
    if (selection.reasoningEffort || selection.fast !== undefined) {
      body.model_options = {
        ...(selection.reasoningEffort ? { reasoning_effort: selection.reasoningEffort } : {}),
        ...(selection.fast !== undefined ? { fast: selection.fast } : {}),
      };
    }
    await setSessionModel(s.agentId, s.id, body);
    // A model picked by hand ends the fallback marker of the latest turn.
    const pickedKey = sessionKey(s);
    const latestRun = latestRunIdBySession[pickedKey];
    if (latestRun) fallbackDismissedBySession = { ...fallbackDismissedBySession, [pickedKey]: latestRun };
    replaceSession({
      ...rawOf(s),
      model: selection.model,
      provider: selection.provider,
      reasoningEffort: selection.reasoningEffort ?? null,
      fast: selection.fast,
    });
  }

  let sessionReveal = $state<{ seq: number; agentId: string; archived?: boolean } | null>(null);
  let sessionRevealSeq = 0;

  function revealAndSelectSession(found: SessionSummary) {
    actionError = null;
    setSettingsOpen(false);
    activeView = 'sessions';
    selectedSessionKey = sessionKey(found);
    // Only widen the in-memory host view when the target lives on a different host;
    // never overwrite the user's saved hostFilter preference in config.json.
    if (hostFilter !== null && hostFilter !== found.hostId) {
      hostFilterWidened = true;
    }
    sessionReveal = {
      seq: ++sessionRevealSeq,
      agentId: found.agentId,
      archived: found.archived,
    };
  }

  function watchReattachedSessions(targets: ActiveSessionHint[]) {
    for (const target of targets) {
      void watchSession(target.agentId, target.sessionId).catch(() => {});
    }
  }

  async function reconcileRestartResume(options: { hasDeepLink: boolean }) {
    let state;
    try {
      state = await getRestartResumeState();
    } catch {
      return;
    }
    if (!state) return;

    let reopen = resolveRestartReopenSession(state, sessions, {
      hasDeepLink: options.hasDeepLink,
      currentSelectedKey: chosenSessionKey(),
      appliedRestartId: appliedRestartReopenId,
    });
    if (
      !reopen &&
      state.activeSession &&
      !options.hasDeepLink &&
      !chosenSessionKey() &&
      appliedRestartReopenId !== state.restartId
    ) {
      try {
        const fetched = await getSession(state.activeSession.agentId, state.activeSession.sessionId);
        // Re-check after awaiting in case a deep link or user click arrived meanwhile.
        if (!startupHasDeepLink && !chosenSessionKey() && appliedRestartReopenId !== state.restartId) {
          readAloneKeys.add(sessionKey(fetched));
          replaceSession(fetched);
          reopen = fetched;
        }
      } catch {
        // Session may no longer exist or its host may still be connecting.
      }
    }
    if (reopen) {
      appliedRestartReopenId = state.restartId;
      revealAndSelectSession(reopen);
    }

    const targets = sessionsToReattachFromResume(state);
    if (reopen && !targets.some((t) => t.agentId === reopen.agentId && t.sessionId === reopen.id)) {
      targets.push({ agentId: reopen.agentId, sessionId: reopen.id });
    }
    watchReattachedSessions(targets);

    if (state.settled) {
      const notice = describeRestartResumeNotice(state);
      if (notice && notice.restartId !== dismissedRestartNoticeId) {
        restartResumeNotice = notice;
      }
      return;
    }

    // Also with auto-resume off: the backend then sends nothing but settles the entries, so the
    // restart notice (including background tasks the restart stopped) still appears.
    if (state.counts.pending > 0) {
      void runRestartResume()
        .then((updated) => {
          if (!updated) return;
          const notice = describeRestartResumeNotice(updated);
          if (notice && notice.restartId !== dismissedRestartNoticeId) {
            restartResumeNotice = notice;
          }
        })
        .catch(() => {});
    }
  }

  function handleRestartResumeUpdated(event: RestartResumeUpdatedEvent) {
    const notice = describeRestartResumeNotice(event);
    if (notice && notice.restartId !== dismissedRestartNoticeId) {
      restartResumeNotice = notice;
    }
    watchReattachedSessions(sessionsToReattachFromResume(event));
    if (
      selectedSession &&
      !selectedSession.localOnly &&
      event.sessionIds.includes(selectedSession.id)
    ) {
      invalidateHistory(sessionKey(selectedSession));
    }
    void pollRemoteRunning();
    void refreshAll();
  }

  async function openDeepLinkTarget(target: DeepLinkTarget) {
    const agents = bootstrap?.config.agents ?? [];
    const { session: found, fetchedDirectly } = await resolveDeepLinkTarget(target, {
      getSessions: () => sessions,
      agents,
      refreshAll,
      fetchSession: getSession,
    });
    if (!found) {
      actionError = `Could not open session "${target.sessionId}": it was not found on any configured agent.`;
      return;
    }
    if (fetchedDirectly) {
      readAloneKeys.add(sessionKey(found));
      replaceSession(found);
    }
    revealAndSelectSession(found);
  }

  /** Go to the next chat that waits for the user, soonest deadline first. */
  function jumpToNextApproval() {
    const chats = waiting.map(({ chat, deadline }) => ({ key: sessionKey(chat), deadline, chat }));
    // Behind Settings or another view the open chat is not the one being looked at.
    const next = nextWaitingChat(chats, sessionInView);
    waitingListOpen = false;
    if (next) goToChat(chats.find(({ key }) => key === next)!.chat);
  }

  /** Run one of the guided interactive demos offered from the top-bar Preview mode pill. */
  async function handlePreviewDemo(action: PreviewDemoAction) {
    if (!previewMode) return;
    const target =
      sessions.find((s) => s.agentId === 'agent-alpha' && s.id === 'session-dark-mode') ??
      sessions.find((s) => !s.archived && Boolean(s.cwd)) ??
      sessions.find((s) => !s.archived) ??
      null;
    setSettingsOpen(false);
    activeView = 'sessions';

    if (action === 'waiting-list') {
      if (target) {
        const key = sessionKey(target);
        selectedSessionKey = key;
        if (!hasLiveRun(key)) {
          void handleSendTurn(target, 'Run a build cleanup that needs approval', []).catch(() => {});
        }
      }
      openNeedsAttention(waitingCountEl);
      return;
    }

    if (!target) return;
    const key = sessionKey(target);
    selectedSessionKey = key;
    waitingListOpen = false;
    await tick();

    if (action === 'diff-artifact') {
      const cwd = target.cwd?.trim() || '/workspace/demo-app';
      const changes = await changesApi.loadChanges(target.agentId, cwd);
      const root = changes.root ?? cwd;
      const file =
        changes.files.find((f) => f.path === 'src/theme.ts') ??
        changes.files[0] ??
        null;
      if (file) {
        const answer = await changesApi.loadDiff(target.agentId, root, file);
        if (answer.status === 'ok' && answer.diff) {
          openInArtifacts({
            title: diffTitle(file),
            text: answer.diff,
            formatHint: 'diff',
            id: diffArtifactId(root, file),
            sessionKey: artifactSessionKey(target),
            change: {
              path: file.path,
              reread: async () => {
                const now = await changesApi.loadDiff(target.agentId, root, file);
                return now.status === 'ok' ? now.diff : now.status === 'empty' ? '' : null;
              },
            },
          });
          return;
        }
      }
      setRightRailOpen(true, 'changes');
      return;
    }

    if (hasLiveRun(key)) {
      await handleStopTurn(target).catch(() => {});
    }
    const prompt =
      action === 'trigger-approval'
        ? 'Run a build cleanup that needs approval'
        : action === 'trigger-fallback'
          ? 'Show me a model fallback reply'
          : 'Compact this conversation context before answering';
    void handleSendTurn(target, prompt, []).catch(() => {});
  }
</script>

<svelte:window
  bind:innerWidth={windowWidth}
  onkeydown={handleKeydown}
  onfocus={() => {
    windowFocused = true;
    readJobsSoon();
  }}
  onblur={() => (windowFocused = false)}
/>

{#snippet hostStrip()}
  <HostFilterStrip
    hosts={hostHealth}
    {hostFilter}
    configuredCount={bootstrap ? bootstrap.config.hosts.length : null}
    onHostFilterChange={setHostFilter}
  />
{/snippet}

{#snippet waitingList(surface: string, empty?: Snippet)}
  <WaitingList
    {waiting}
    failed={failedWork}
    notes={waitingNotes}
    coverageWarning={approvalSummary.partialWarning}
    {offlineHosts}
    onAnswer={handleApproveTurn}
    onExpire={handleApprovalExpired}
    onOpen={openFromWaitingList}
    onRefresh={refreshWaitingList}
    showHeader={waitingListPinnedOpen && !empty}
    {surface}
    {empty}
    onEmpty={empty || waitingListPinnedOpen ? undefined : () => (waitingListOpen = false)}
  />
{/snippet}

{#snippet openingList(empty: Snippet)}
  {@render waitingList('iris-card mx-auto max-w-[560px]', empty)}
{/snippet}

{#snippet accountSwitcher()}
  <AccountSwitcherPill
    agentId={selectedSession?.agentId ?? null}
    onReconnected={refreshAll}
  />
{/snippet}

<div class="flex h-full w-full flex-col overflow-clip bg-transparent pb-[env(safe-area-inset-bottom)] iris-text">
  <!-- Top Header Bar: stays single-row at 100% text size; wraps only above 100% when larger text needs room. -->
  <header
    class="iris-topbar flex shrink-0 items-center justify-between px-2.5 compact:pl-[max(0.625rem,env(safe-area-inset-left))] compact:pr-[max(0.625rem,env(safe-area-inset-right))] sm:px-3 {topBarZoomed
      ? 'min-h-11 flex-wrap gap-x-2 gap-y-1 py-1 compact:min-h-12 compact:gap-x-1'
      : 'h-11 gap-2 compact:h-12 compact:gap-1'}"
    data-topbar-wrap={topBarZoomed ? 'true' : undefined}
  >
    <!-- In a compact window at 100% this side gives way (and clips) before the actions on the right
         do, so New session and Settings are always in reach. Above 100% it wraps so labels stay readable. -->
    <div
      class="flex min-w-0 items-center {topBarZoomed
        ? 'shrink flex-wrap gap-x-2 gap-y-1 compact:gap-x-[5px] sm:gap-x-3'
        : 'shrink-0 gap-2 compact:shrink compact:gap-[5px] sm:gap-3'}"
    >
      <div class="flex shrink-0 items-center gap-2">
        <button
          type="button"
          class="iris-wash-hover iris-tap -ml-1 flex h-7 w-7 items-center justify-center rounded-md iris-dim compact:ml-0 compact:h-9 compact:w-9"
          onclick={toggleSidebar}
          aria-label={sidebarHidden ? 'Show sidebar' : 'Hide sidebar'}
          aria-expanded={!sidebarHidden}
          aria-keyshortcuts="Control+B"
          title="{sidebarHidden ? 'Show' : 'Hide'} sidebar (Ctrl+B)"
        >
          <svg
            viewBox="0 0 16 16"
            class="h-4 w-4"
            fill="none"
            stroke="currentColor"
            stroke-width="1.3"
            aria-hidden="true"
          >
            <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" />
            <path d="M6 2.75v10.5" />
            {#if !sidebarHidden}
              <path d="M3.4 5.5h1M3.4 7.5h1" stroke-linecap="round" />
            {/if}
          </svg>
        </button>
        <img
          src={publicAssetUrl('iris-icon.png')}
          alt="Iris"
          class="h-5 w-5 rounded-[5px] object-cover compact:hidden"
        />
        <span class="hidden text-sm font-semibold tracking-tight iris-ink sm:inline">Iris</span>
        {#if previewMode}
          <PreviewModeMenu onDemo={(action) => void handlePreviewDemo(action)} />
        {/if}
      </div>

      <nav
        class="flex shrink-0 items-center gap-1 text-xs sm:ml-2 {topBarZoomed
          ? ''
          : 'compact:min-w-0 compact:shrink'}"
      >
        <button
          class="iris-tab rounded-md px-2.5 py-1 compact:min-h-11 compact:min-w-11 compact:px-2 compact:text-scaled-[13px] {topBarZoomed
            ? 'whitespace-nowrap'
            : 'compact:truncate'} {activeView === 'sessions' ? 'iris-tab-active' : ''}"
          onclick={() => {
            setSettingsOpen(false);
            activeView = 'sessions';
          }}
        >
          Sessions
        </button>
        <button
          class="iris-tab rounded-md px-2.5 py-1 compact:min-h-11 compact:min-w-11 compact:px-2 compact:text-scaled-[13px] {topBarZoomed
            ? 'whitespace-nowrap'
            : 'compact:truncate'} {activeView === 'crons' ? 'iris-tab-active' : ''}"
          onclick={() => {
            setSettingsOpen(false);
            activeView = 'crons';
          }}
        >
          Schedules
        </button>
      </nav>

      {#if waitingForUserCount > 0}
        <button
          type="button"
          bind:this={waitingCountEl}
          class="iris-tint-warn inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-scaled-[11px] font-medium transition hover:opacity-90 iris-tap compact:h-9 compact:min-w-9 compact:justify-center compact:px-2.5 compact:text-xs"
          aria-label={waitingForUserLabel}
          aria-haspopup={waitingForUserCount > 1 ? 'dialog' : undefined}
          aria-expanded={waitingForUserCount > 1 ? waitingListOpen : undefined}
          onclick={() => (waitingListOpen ? (waitingListOpen = false) : openWaitingList())}
        >
          <span class="iris-dot-warn-glow h-1.5 w-1.5 animate-pulse rounded-full" data-step-motion></span>
          {isMobileViewport ? waitingForUserCount : waitingForUserLabel}
        </button>
      {/if}
    </div>

    <!-- Live Host Health Strip, on the left after the view tabs. The host pills scroll inside
         their own slot when the window is narrow; All, Accounts and Settings keep their place,
         and the actions on the right always stand clear of the hosts. -->
    <div
      class="flex flex-1 items-center pl-1 text-scaled-[11px] sm:pl-3 {topBarZoomed
        ? 'min-w-[min(100%,14rem)] compact:hidden'
        : 'min-w-0 compact:pl-0'}"
      data-topbar-hosts
    >
      {#if !isMobileViewport}
        {@render hostStrip()}
      {/if}
    </div>

    <div
      class="ml-2 flex shrink-0 items-center gap-1.5 text-scaled-[11px] compact:gap-[9px] sm:ml-5 {topBarZoomed
        ? 'compact:ml-auto'
        : 'compact:ml-1'}"
      data-topbar-actions
    >
      {#if isMobileViewport}
        <!-- A phone has no room for the hosts and accounts here; they are in the drawer. -->
        <button
          type="button"
          class="iris-pill iris-tap inline-flex h-9 w-9 shrink-0 items-center justify-center"
          disabled={!bootstrap}
          aria-label="New session"
          data-topbar-new-session
          onclick={() => {
            setSettingsOpen(false);
            startNewSession(null);
          }}
        >
          <svg viewBox="0 0 16 16" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
            <path d="M8 3v10M3 8h10" />
          </svg>
        </button>
      {:else}
        {@render accountSwitcher()}
      {/if}

      <button
        type="button"
        class="iris-tap relative inline-flex h-6 w-6 shrink-0 items-center justify-center compact:h-9 compact:w-9 {settingsOpen
          ? 'iris-pill-active'
          : 'iris-pill'}"
        disabled={!bootstrap}
        aria-label={updateOnGear ? 'Settings, update available' : 'Settings'}
        aria-pressed={settingsOpen}
        title="Settings ({settingsShortcut})"
        onclick={() => setSettingsOpen(!settingsOpen)}
      >
        <svg
          viewBox="0 0 24 24"
          class="h-3.5 w-3.5 compact:h-[18px] compact:w-[18px]"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="3" />
          <path
            d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1.08-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1.08 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"
          />
        </svg>
        {#if updateOnGear}
          <span
            class="pointer-events-none absolute right-0 top-0 h-2.5 w-2.5 rounded-full"
            style="background: var(--accent);"
            data-topbar-update
          ></span>
        {/if}
      </button>
    </div>
  </header>

  <!-- For a browser tab of the web app; the banner itself shows nothing in the desktop app. -->
  {#if bootstrap && !previewMode}
    <InstallBanner />
  {/if}

  <DeployBanner
    activeRunsCount={inFlightRunsCount}
    onGatewayRestarted={() => {
      void refreshAll();
      if (emptyNewChatReadinessKey) void refreshConnectionReadiness();
    }}
    revealRequest={deployRevealRequest}
    onStatus={(status, checkedAtMs) => {
      deployStatus = status;
      deployCheckedAtMs = checkedAtMs;
    }}
  />

  <RestartResumeToast
    notice={restartResumeNotice}
    {sessions}
    agents={bootstrap?.config.agents ?? []}
    onDismiss={() => {
      if (restartResumeNotice) dismissedRestartNoticeId = restartResumeNotice.restartId;
      restartResumeNotice = null;
    }}
    onOpenSession={(target) => {
      void openDeepLinkTarget({
        sessionId: target.sessionId,
        agentId: target.agentId,
        host: null,
        profile: null,
      });
    }}
  />

  {#if persistenceSaveError}
    <div
      role="status"
      aria-live="polite"
      data-local-state-save-error
      data-phone-ui
      class="iris-tint-warn flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b px-3 py-1.5 text-xs"
    >
      <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
        <span class="inline-block h-2 w-2 shrink-0 rounded-full bg-amber-400" aria-hidden="true"></span>
        <span class="font-medium tracking-tight">Couldn't save drafts locally</span>
        <span class="min-w-0 text-scaled-[11px] opacity-85 [overflow-wrap:anywhere]">{persistenceSaveError}</span>
      </div>
      <div class="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          class="iris-control px-2 py-0.5 text-scaled-[11px] font-medium"
          onclick={retryLocalPersistence}
        >
          Retry
        </button>
        <button
          type="button"
          class="rounded px-1.5 py-0.5 text-scaled-[11px] opacity-75 transition-opacity hover:opacity-100"
          aria-label="Dismiss save warning"
          title="Dismiss"
          onclick={() => {
            localStateSaveError = null;
            draftStorageError = null;
          }}
        >
          ×
        </button>
      </div>
    </div>
  {/if}

  {#if actionError}
    <div class="iris-tint-err flex items-center justify-between px-3 py-1.5 text-xs" data-phone-ui>
      <span class="min-w-0 [overflow-wrap:anywhere]">{actionError}</span>
      <button class="iris-wash-hover shrink-0 rounded px-1.5" aria-label="Dismiss" onclick={() => (actionError = null)}>×</button>
    </div>
  {/if}

  <!-- Main Workspace. The Settings view covers this row while open; the workspace stays
       mounted (and inert) underneath so the open session keeps its scroll position. -->
  <div class="relative flex min-h-0 flex-1 overflow-hidden">
   <div class="flex min-h-0 min-w-0 flex-1" inert={settingsOpen}>
    <SidebarFrame
      width={sidebarWidth}
      collapsed={sidebarCollapsed}
      drawer={sidebarIsDrawer}
      {mobileDrawerOpen}
      mainWidth={railBesideChat && !sidebarIsDrawer
        ? RIGHT_RAIL_CHAT_WIDTH + RIGHT_RAIL_MIN_WIDTH
        : undefined}
      onCloseMobileDrawer={() => (mobileDrawerOpen = false)}
      onWidthChange={handleSidebarWidthChange}
    >
    {#snippet drawerFooter()}
      <div class="iris-hairline-t flex min-w-0 flex-wrap items-center gap-x-2 gap-y-[5px] px-2.5 py-2 text-scaled-[11px]" data-drawer-footer>
        <!-- A line of their own: beside the accounts there is room for one host. -->
        <div class="flex min-w-0 basis-full items-center">
          {@render hostStrip()}
        </div>
        {@render accountSwitcher()}
      </div>
    {/snippet}
    {#if bootstrap}
      <SessionSidebar
        hosts={bootstrap.config.hosts}
        agents={bootstrap.config.agents}
        projects={bootstrap.config.projects}
        sessions={sidebarSessions}
        errors={fetchErrors}
        loading={loadingSessions}
        {selectedSessionKey}
        {hostFilter}
        {groupBy}
        {orderBy}
        {orderDirection}
        {density}
        textSize={sidebarTextSize}
        {projectOrder}
        {projectOrderMode}
        {smartFolders}
        hasExternalApproval={(s) => Boolean(externalApprovalsBySession[sessionKey(s)])}
        isOlderApiChat={(s) => isOlderApiChat(s, connectionAgents)}
        subagentSummary={(s) => activeSubagentsBySession[subagentSessionKey(s.agentId, s.id)] ?? null}
        onToggleSmartFolder={(id) => {
          const next = smartFolders.map((f) => f.id === id ? { ...f, open: !f.open } : f);
          // handleSettingsChange reports the failure and restores the previous state.
          void handleSettingsChange({ smartFolders: next }).catch(() => {});
        }}
        {collapsedGroups}
        onCollapsedGroupsChange={handleCollapsedGroupsChange}
        onSearchMessages={openSearch}
        onSelectSession={(s) => {
          selectedSessionKey = sessionKey(s);
          activeView = 'sessions';
          mobileDrawerOpen = false;
        }}
        onNewSession={(preset) => {
          startNewSession(preset ?? null);
          mobileDrawerOpen = false;
        }}
        onAddProject={() => (showAddProject = true)}
        revealProject={projectReveal}
        revealSession={sessionReveal}
        folderDropHover={folderDropZone === 'projects'}
        onRefresh={refreshAll}
        onReloadTranscript={sessionInView ? reloadTranscript : undefined}
        {loadingHistory}
        onHostFilterChange={setHostFilter}
        initialAgentFilter={sidebarAgentFilter}
        onAgentFilterChange={(id) => (sidebarAgentFilter = id)}
        onDialsChange={handleDialsChange}
        onProjectOrderChange={handleProjectOrderChange}
        {agentOrder}
        onAgentOrderChange={handleAgentOrderChange}
        onPinToggle={handlePinToggle}
        onUnreadToggle={handleUnreadToggle}
        onRename={handleRename}
        onRegenerateTitle={handleRegenerateTitle}
        canRegenerateTitle={(s) => {
          const caps = titleCapsByAgent[s.agentId];
          return !caps || canRequestTitle(caps);
        }}
        onTitleWanted={offerTitleBackfill}
        onFork={handleFork}
        onArchiveToggle={handleArchiveToggle}
        onDelete={handleDelete}
        onOpenSettings={openSettingsSection}
        onOpenAgentSettings={openAgentSettings}
        onRenameProject={renameProject}
        onChangeProjectFolder={editProjectInSettings}
        onOpenProjectInFiles={openProjectInFiles}
        projectFilesBlocked={railSession ? null : 'Open a session to browse files in the Files tab'}
        onRemoveProject={removeProjectFromSidebar}
        {hiddenProjects}
        onHideProjects={hideProjectsFromSidebar}
        onOpenNeedsAttention={openNeedsAttention}
        {needsAttentionCount}
        {needsAttentionWarning}
        needsAttentionOpen={waitingListOpen && waitingListPinnedOpen}
      />
    {:else}
      <aside class="iris-sidebar flex w-full min-w-0 items-center justify-center p-4 text-xs iris-dim">
        {#if error}
          <div class="iris-tint-err rounded-lg p-3">
            Bootstrap error: {error}
          </div>
        {:else}
          Loading workspace…
        {/if}
      </aside>
    {/if}
    </SidebarFrame>

    <!-- Main Content Surface -->
    <!-- In a compact window an open rail covers this pane whole; hidden, nothing that floats
         in the chat shows through it or takes the focus behind it. -->
    <main class="relative min-h-0 min-w-0 flex-1 flex-col bg-transparent {rightRailMaximized && shownRightRail.open && !isMobileViewport ? 'hidden' : 'flex'} {isMobileViewport && shownRightRail.open ? 'invisible' : ''}">
      {#if activeView === 'crons'}
        {#if bootstrap}
          <CronsWorkspace
            hosts={bootstrap.config.hosts}
            agents={bootstrap.config.agents}
            railOpen={shownRightRail.open}
            onToggleRail={toggleRightRail}
            focusJob={cronsFocusJob}
            onFocusJobTaken={() => (cronsFocusJob = null)}
            onOpenRun={({ agentId, sessionId }) =>
              void openDeepLinkTarget({ agentId, sessionId, host: null, profile: null })}
          />
        {/if}
      {:else if selectedSession}
        {@const selKey = sessionKey(selectedSession)}
        <!-- ChatArea is the box the chat width is measured in. A side panel belongs next
             to it, as a sibling; nothing inside the chat needs to know about it. -->
        <ChatArea {chatWidth} textSize={chatTextSize}>
        <!-- A chat that cannot be drawn must not stop the others: opening one tries again. -->
        <svelte:boundary onerror={(error) => console.error('The chat could not be drawn', error)}>
        {#snippet failed(_error, reset)}
          <TranscriptError watch={selKey} onRetry={reset} />
        {/snippet}
        <ChatWorkspace
          session={selectedSession}
          hostName={hostNameFor(selectedSession.hostId)}
          activeRun={activeRuns[selKey] ?? null}
          ephemeralTurns={ephemeralTurnsBySession[selKey] ?? []}
          externalApproval={externalApprovalsBySession[selKey]
            ? externalRunApproval(externalApprovalsBySession[selKey])
            : null}
          externalApprovalStale={Boolean(externalApprovalRecordsBySession[selKey]?.stale)}
          externalApprovalStaleDetail={externalApprovalRecordsBySession[selKey]?.staleDetail ?? null}
          onRefreshApprovals={refreshWaitingList}
          expiredExternalApproval={expiredExternalBySession[selKey] ?? null}
          onApprovalExpired={(approval) => handleApprovalExpired(selectedSession, approval)}
          onDismissApproval={(approval) => handleDismissApproval(selectedSession, approval)}
          historyVersion={historyVersions[selKey] ?? 0}
          bind:loadingHistory
          onReloadTranscript={reloadTranscript}
          revealMessage={messageReveal?.sessionKey === selKey ? messageReveal.target : null}
          onMessageRevealed={() => (messageReveal = null)}
          modelNotices={modelNoticesBySession[selKey] ?? []}
          fallbackMarker={fallbackMarkerFor(
            modelNoticesBySession[selKey] ?? [],
            latestRunIdBySession[selKey],
            fallbackDismissedBySession[selKey],
          )}
          onNoticeAnchored={(runId, turnId) => handleNoticeAnchored(selKey, runId, turnId)}
          {activityDetail}
          showTimestamps={showMessageTimestamps}
          showUsage={showMessageUsage}
          onOpenUsage={openContextUsageDrilldown}
          draft={draftsBySession[selKey] ?? ''}
          attachments={attachmentsBySession[selKey] ?? []}
          skills={skillsByAgent[selectedSession.agentId] ?? []}
          loadingSkills={Boolean(loadingSkillsByAgent[selectedSession.agentId])}
          modelOptions={displayModelOptionsFor(selectedSession.agentId)}
          loadingModelOptions={Boolean(loadingModelsByAgent[selectedSession.agentId])}
          reasoningEffort={selectedSession.localOnly
            ? startingEffort(findPending(selKey), usualEffort)
            : (selectedSession.reasoningEffort ?? null)}
          {usualEffort}
          hosts={bootstrap?.config.hosts ?? []}
          agents={bootstrap?.config.agents ?? []}
          projects={bootstrap?.config.projects ?? []}
          recentFolders={selectedRecentFolders}
          folderAuto={Boolean(selectedPending?.folderAuto)}
          focusComposer={composerFocusKey === selKey}
          onComposerFocused={() => (composerFocusKey = null)}
          onSelectAgent={(agentId) => handleSelectAgent(selectedSession, agentId)}
          onSelectFolder={(path) => handleSelectFolder(selectedSession, path)}
          onDraftChange={(text) => {
            updateDraft(selKey, text);
          }}
          onAttachmentsPatch={patchAttachments}
          dropActive={folderDropZone === 'chat'}
          droppedFiles={chatDrop}
          {railAttachments}
          onSend={(text, atts) =>
            handleSendTurn(selectedSession, text, atts, undefined, { restoreDraftOnFailure: true })}
          onSteer={(text, atts) => handleSteerTurn(selectedSession, text, atts)}
          onDenyAndSend={(approval, text, atts) => handleDenyAndSend(selectedSession, approval, text, atts)}
          onStop={() => handleStopTurn(selectedSession)}
          held={heldBySession[selKey] ?? null}
          compaction={compactions.of(selKey)}
          onHold={(text, atts) => handleHold(selKey, text, atts)}
          onSendHeld={() => handleSendHeld(selKey)}
          onEditHeld={() => handleEditHeld(selKey)}
          onRemoveHeld={() => dropHeld(selKey)}
          voice={chatVoice}
          spokenLines={voiceCall.spokenLines.filter((line) => line.chat === selKey)}
          onVoiceStart={(engine) => startVoiceCall(selectedSession, engine)}
          onApprove={async (approval, choice) => void (await handleApproveTurn(selectedSession, approval, choice))}
          onAnswerQuestion={(question, answer) => handleAnswerQuestion(selectedSession, question, answer)}
          directSend={canSendDirectly(selectedSession, connectionAgents)}
          olderApiChat={isOlderApiChat(selectedSession, connectionAgents)}
          onDismissRun={() => {
            streamCoalescer.dropKey(selKey);
            const current = activeRuns[selKey];
            if (current && isRunTerminal(current.status)) {
              rememberUnpersistedRun(selKey, current);
              forgetRunTracking(current.runId);
            }
            const next = { ...activeRuns };
            delete next[selKey];
            activeRuns = next;
          }}
          onSelectModel={(sel) => handleSelectModel(selectedSession, sel)}
          onRefreshModels={() => void ensureAgentMetadata(selectedSession.agentId, true)}
          {favoriteModels}
          onToggleFavoriteModel={handleToggleFavoriteModel}
          onNewSession={() =>
            startNewSession({
              agentId: selectedSession.agentId,
              projectPath: resolveProjectPathForSession(
                selectedSession,
                bootstrap?.config.projects ?? [],
                bootstrap?.config.agents ?? [],
              ),
              projectName: selectedSession.projectName,
              projectInferred: Boolean(selectedSession.projectInferred),
            })}
          onAskInNewSession={(text) => {
            const from = selectedSessionKey;
            startNewSession({
              agentId: selectedSession.agentId,
              projectPath: resolveProjectPathForSession(
                selectedSession,
                bootstrap?.config.projects ?? [],
                bootstrap?.config.agents ?? [],
              ),
              projectName: selectedSession.projectName,
              projectInferred: Boolean(selectedSession.projectInferred),
            });
            // The new session is the one in view now; its message starts with the quote.
            if (selectedSessionKey && selectedSessionKey !== from) {
              updateDraft(selectedSessionKey, text);
            }
          }}
          onForkSession={() => handleFork(selectedSession)}
          onForkMessage={handleMessageFork}
          onRenameSession={(title) => handleRename(selectedSession, title)}
          onHistoryLoaded={(info) => handleHistoryLoaded(info.sessionKey, info)}
          onOlderHistoryLoaded={(info) =>
            updateSessionHistoryFiles(info.sessionKey, info.messages, info.hasMore, info.nextCursor)}
          subagentRoster={subagentsBySession[
            subagentSessionKey(selectedSession.agentId, selectedSession.id)
          ] ?? null}
          onCompareSubagents={openCompareSubagents}
          onSubagentsAnchored={(anchored) => (anchoredSubagents = anchored)}
          onSendToTerminal={terminalAvailable() ? sendToTerminal : null}
          agentDefaultModel={agentOwnDefaultModel(selectedSession)}
          onSetAgentDefaultModel={(model) => setAgentDefaultModelFor(selectedSession, model)}
          sessionMetrics={metricsBySession[selKey] ?? null}
          lastUsage={lastUsageBySession[selKey] ?? null}
          railOpen={shownRightRail.open}
          onToggleRail={toggleRightRail}
          sessionHistoryFiles={sessionHistoryFiles?.sessionKey === selKey ? sessionHistoryFiles : null}
          onOpenSessionChanges={(path) => {
            railRequests.showSessionChanges(path);
            openRailTabSmart('changes');
          }}
          onOpenJobInCrons={openJobInCrons}
          {savedRequests}
          onSavedRequestsChange={handleSavedRequestsChange}
          showIdeas={showNewChatIdeas}
          onHideIdeas={() => void handleSettingsChange({ showNewChatIdeas: false })}
          onOpenProviders={openProvidersSettings}
          {connectionReadiness}
          {checkingReadiness}
          {readinessBusyAction}
          {readinessActionError}
          {readinessDismissed}
          onRetryReadiness={() => void refreshConnectionReadiness()}
          onStartLocalGateway={handleChecklistStartGateway}
          onSwitchHostToHttp={handleChecklistSwitchToHttp}
          onOpenGateways={() => openSettingsSection('gateways')}
          onInstallLocalBridge={handleChecklistInstallBridge}
          onOpenHermesDocs={(url) => void openExternalUrl(url)}
          onDismissReadiness={() => (readinessDismissed = true)}
          underNewChat={openingKey === selKey ? openingList : null}
        />
        </svelte:boundary>
        </ChatArea>
      {:else}
        <!-- No chat header here: the rail toggle keeps its corner of the main pane. -->
        <RailToggleButton
          open={shownRightRail.open}
          onToggle={toggleRightRail}
          disabled={!bootstrap}
          class="absolute right-4 top-2 z-10"
        />
        <!-- Iris opens on a new chat; this is what is left when it cannot show one. -->
        {#if localStateLoaded && bootstrap}
          {@const noAgents = bootstrap.config.agents.length === 0}
          {#if pairedOpenPending && !noAgents}
            <div
              class="flex flex-1 flex-col items-center justify-center p-8 text-center"
              role="status"
              data-paired-opening
            >
              <div class="flex flex-col items-center gap-3">
                <p class="text-sm iris-muted">Opening your latest chat…</p>
                <button
                  type="button"
                  class="iris-btn-quiet px-3.5 py-1.5 text-xs compact:py-2.5"
                  onclick={() => startNewSession(null)}
                >
                  Start a new chat
                </button>
              </div>
            </div>
          {:else}
            <div class="flex flex-1 flex-col items-center justify-center p-8 text-center">
              <div class="iris-card max-w-md space-y-3 p-6" data-no-chat>
                <h1 class="text-xl font-semibold tracking-tight iris-ink">
                  {noAgents ? 'No agent yet' : 'This chat cannot be shown right now'}
                </h1>
                <p class="text-scaled-[13px] leading-relaxed iris-muted">
                  {noAgents
                    ? 'Add an agent in Settings to start a chat.'
                    : 'Its host may be offline. It opens by itself when the host lists it again.'}
                </p>
                <button
                  type="button"
                  class="iris-btn-primary px-4 py-2 text-sm compact:py-3"
                  onclick={() => (noAgents ? openSettingsSection('agents') : startNewSession(null))}
                >
                  {noAgents ? 'Open Settings' : 'New session'}
                </button>
              </div>
            </div>
          {/if}
        {/if}
      {/if}
    </main>

    <!-- Right rail: a sibling of the main pane, so the chat area re-measures itself when the
         rail opens, resizes or closes. Closed, it renders nothing. -->
    <ChatLinks onError={(message) => (actionError = message)} />
    <RightRailFrame
      open={shownRightRail.open}
      width={rightRailWidth}
      tab={shownRightRail.tab}
      split={rightRailSplit}
      secondaryTab={rightRailSecondaryTab}
      maximized={rightRailMaximized}
      showTerminalTab={terminalAvailable()}
      showSandboxTab={agentSandboxes?.length !== 0}
      unloadedTabs={railUnloadedTabs}
      reservedWidth={sidebarCollapsed || sidebarIsDrawer ? 0 : shownSidebarWidth}
      {appTextSize}
      context={{
        session: railSession,
        sessionIsLocal: railSessionIsLocal,
        project: railProject,
        insertIntoComposer: railSession ? insertIntoComposer : undefined,
        showComposer,
        projectRoot: railProjectRoot,
        projectPins: railPins,
        attachToChat: railSession ? attachFromRail : undefined,
        openSettings: openSettingsSection,
        sandboxSelection: {
          selectedId: selectedSandboxId(railState, railKey),
          onSelect: (id) => (railState = selectSandbox(railState, railKey, id)),
        },
        offerSandbox: agentSandboxes?.length === 0,
        subagents: railSubagentRoster,
        onRefreshSubagents: railSession
          ? () => void refreshSessionSubagents(railSession.agentId, railSession.id)
          : undefined,
        onCompareSubagents: openCompareSubagents,
        openSession: (agentId, sessionId) =>
          void openDeepLinkTarget({ sessionId, agentId, host: null, profile: null }),
        sessionTitle: (agentId, sessionId) =>
          sessions.find((s) => s.agentId === agentId && s.id === sessionId)?.title || null,
        host: railSession
          ? (bootstrap?.config.hosts.find((h) => h.id === railSession.hostId) ?? null)
          : null,
        hostHealth: railSession
          ? (hostHealth.find((h) => h.hostId === railSession.hostId) ?? null)
          : null,
        sessionLink: railSession
          ? {
              agentId: railSession.agentId,
              hostId: railSession.hostId,
              mode: connectionAgents.has(railSession.agentId) ? 'session' : 'api',
              state: connectionAgents.has(railSession.agentId) ? 'connected' : 'idle',
              detail: null,
            }
          : null,
        metrics: metricsBySession[railKey] ?? null,
        lastUsage: lastUsageBySession[railKey] ?? null,
        skills: railSession ? (skillsByAgent[railSession.agentId] ?? []) : [],
        environmentHiddenSections,
        onEnvironmentHiddenSectionsChange: handleEnvironmentHiddenSectionsChange,
        openRailTab: openRailTabSmart,
        activeRun: railSession ? (activeRuns[railKey] ?? null) : null,
        sessionHistoryFiles:
          railSession && sessionHistoryFiles?.sessionKey === railKey ? sessionHistoryFiles : null,
      }}
      onWidthChange={handleRightRailWidthChange}
      onTabChange={(tab) => setRightRailOpen(true, tab)}
      onTabReselect={(tab) => setRightRailOpen(true, tab)}
      onSplitChange={handleRightRailSplitChange}
      onSecondaryTabChange={handleRightRailSecondaryTabChange}
      onClosePane={handleCloseRightRailPane}
      onCloseTab={handleCloseRailTab}
      onMaximizedChange={(next) => (rightRailMaximized = next)}
      onClose={closeRightRail}
    />
   </div>

    {#if settingsOpen && bootstrap}
      {@const about = bootstrap}
      {#await import('./lib/settings/SettingsView.svelte') then { default: SettingsView }}
        <SettingsView
          sectionId={settingsSectionId}
          ui={{
            chatWidth,
            chatTextSize,
            sidebarTextSize,
            appTextSize,
            activityDetail,
            showMessageTimestamps,
      showMessageUsage,
            density,
            groupBy,
            orderBy,
            orderDirection,
            projectOrder,
            projectOrderMode,
            hiddenProjects,
            smartFolders,
            favoriteModels,
            newSessionDefaults,
            showNewChatIdeas,
            startupAgentId,
            agentSettings,
            statusBarVisible,
            statusBarHiddenItems,
            statusBarGpu: !statusBarHiddenItems.includes('gpu'),
            usageSource,
            theme,
            menuTransparency,
            updateChannel,
            autoResumeAfterRestart,
            mutedAlerts,
          }}
          config={{
            hosts: about.config.hosts,
            agents: about.config.agents,
            projects: about.config.projects,
          }}
          app={{
            appVersion: about.appVersion,
            buildSha: about.buildSha,
            buildDate: about.buildDate,
            latestTag: about.latestTag ?? null,
            commitsAheadOfTag: about.commitsAheadOfTag ?? null,
            configPath: about.configPath,
          }}
          shortcutLabel={settingsShortcut}
          onSectionChange={(id) => (settingsSectionId = id)}
          onUiChange={handleSettingsChange}
          onOpenUpdate={openUpdateDialog}
          onClose={() => setSettingsOpen(false)}
          reveal={settingReveal}
          onRevealed={() => (settingReveal = null)}
          pageRequest={settingsPageRequest}
          updateAvailable={appUpdateAvailable(deployStatus, updateCheck)}
          {bridgeAttention}
          {bridgeUpdateBatch}
          onDismissBridgeUpdateBatch={handleDismissBridgeUpdateBatch}
          onHostHealthUpdate={applyHostHealthUpdate}
          status={isMobileViewport ? phoneStatus : undefined}
        />
      {/await}
    {/if}
  </div>

  {#if search && bootstrap}
    <SearchDialog
      initialQuery={search.query}
      hosts={bootstrap.config.hosts}
      agents={bootstrap.config.agents}
      sessions={sessionsWithLiveStatus}
      actions={searchActions}
      onOpenChat={(chat) => void openSearchedChat(chat)}
      onOpenSetting={openSearchedSetting}
      onClose={() => (search = null)}
    />
  {/if}

  <!-- Status bar: below the sidebar, the chat and any side panel, across the whole window.
       A phone has no room for it: what it shows is a page of Settings there. -->
  {#if statusBarVisible && !isMobileViewport}
    {@render statusBar(!settingsOpen && activeView === 'sessions' ? selectedSession : null, false)}
  {/if}
</div>

{#snippet phoneStatus()}
  {@render statusBar(selectedSession, true)}
{/snippet}

{#snippet statusBar(barSession: SessionSummary | null, asPage: boolean)}
  {#if bootstrap}
    {@const barKey = barSession ? sessionKey(barSession) : null}
    <StatusBar
      {density}
      {asPage}
      sessionActive={barSession !== null}
      metrics={barKey ? (metricsBySession[barKey] ?? null) : null}
      runUsage={barKey ? (activeRuns[barKey]?.usage ?? null) : null}
      lastUsage={barKey ? (lastUsageBySession[barKey] ?? null) : null}
      sessionModel={barSession?.model ?? null}
      liveRate={selectedLiveRate}
      lastRate={barKey ? (lastRateBySession[barKey] ?? null) : null}
      streaming={selectedRunStreaming}
      messageCount={barSession?.messageCount ?? null}
      appVersion={bootstrap.appVersion}
      buildSha={bootstrap.buildSha}
      buildDate={bootstrap.buildDate}
      latestTag={bootstrap.latestTag ?? null}
      commitsAheadOfTag={bootstrap.commitsAheadOfTag ?? null}
      {deployStatus}
      {deployCheckedAtMs}
      {updateCheck}
      hermesVersion={activeHermesHost?.version ?? null}
      hermesHostName={activeHermesHost?.name ?? null}
      hermesHostId={activeHermesHost?.hostId ?? null}
      onOpenUpdate={() => openUpdateDialog()}
      hiddenItems={statusBarHiddenItems}
      onHiddenItemsChange={(next) => {
        statusBarHiddenItems = next;
        void persistUiQuietly();
      }}
      accountUsage={accountUsageFeed.items}
      refreshingAccountUsage={accountUsageFeed.refreshing}
      onRefreshAccountUsage={refreshAccountUsage}
      gpuHostId={barSession?.hostId ?? null}
      gpuHosts={hostHealth.filter((host) => host.online)}
      gpuFocused={windowFocused}
      gpuAgents={bootstrap.config.agents}
      gpuAgentId={barSession?.agentId ?? null}
      hostStates={hostHealth}
      {bridgeUpdateBatch}
      {appTextSize}
      onOpenSection={openSettingsSection}
    />
  {/if}
{/snippet}

<UpdateDialog
  open={updateDialogOpen}
  channel={updateChannel}
  check={updateCheck}
  checking={updateChecking}
  checkError={updateCheckError}
  {deployStatus}
  hermesVersion={activeHermesHost?.version ?? null}
  hermesHostName={activeHermesHost?.name ?? null}
  activeRuns={inFlightRunsCount}
  waitingRuns={inFlightWaitingRunsCount}
  {autoResumeAfterRestart}
  hostStates={hostHealth}
  onClose={() => (updateDialogOpen = false)}
  onRecheck={() => refreshAppUpdateCheck(updateChannel)}
  onUpdateStarted={() => {
    deployRevealRequest += 1;
  }}
  onBatchStarted={() => {
    void refreshBridgeUpdateBatch();
  }}
  onOpenSettingsAbout={() => openSettingsSection('about')}
  onOpenSettingsChat={() => openSettingsSection('chat')}
  onOpenSettingsHosts={() => openSettingsSection('hosts')}
/>

<DownloadToast />

{#if waitingListOpen}
  <WaitingPopover anchor={waitingAnchor} onClose={() => (waitingListOpen = false)}>
    {@render waitingList('')}
  </WaitingPopover>
{/if}

{#if zoomIndicator}
  <TextZoomIndicator
    region={zoomIndicator.region}
    percent={zoomIndicator.percent}
    serial={zoomIndicator.serial}
  />
{/if}

{#if bootstrap}
  <AddProjectDialog
    open={showAddProject}
    hosts={bootstrap.config.hosts}
    projects={bootstrap.config.projects}
    preferredHostId={hostFilter}
    dropped={droppedFolder}
    dropHover={folderDropZone === 'dialog'}
    onClose={closeAddProject}
    onAdded={revealProjectGroup}
    onJump={revealProjectGroup}
    duplicateHint={duplicateProjectHint}
  />
{/if}

{#if compareSubagents && railSession && railSubagentRoster && railSubagentRoster.items.length >= 2}
  <SubagentCompareModal
    agentId={railSession.agentId}
    sessionId={railSession.id}
    cwd={railSession.cwd}
    workers={railSubagentRoster.items}
    runIds={runMembers(railSubagentRoster.items, anchoredSubagents, compareSubagents.runIds)}
    firstId={compareSubagents.subagentId}
    nativeSupported={railSubagentRoster.supported}
    onClose={() => (compareSubagents = null)}
  />
{/if}

<!-- Every confirmation in the app is shown here; see lib/confirmDialog.svelte.ts. -->
<ConfirmDialogHost />
<!-- Asked before a gateway restart that would interrupt background tasks. -->
<GatewayRestartGuardHost />
