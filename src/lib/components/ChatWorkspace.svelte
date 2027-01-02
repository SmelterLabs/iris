<script lang="ts">
  import { agentColorStyle } from '../agentColor';
  import { artifactSessionKey, openInArtifacts } from '../artifacts';
  import type { SessionHistoryFiles } from '../rightRailTabs';
  import {
    extractSessionFilesFromRun,
    isPathInSessionChanges,
    mergeSessionTouchedFiles,
    sessionChangedFileKeys,
  } from '../sessionChanges';
  import { flushSync, onDestroy, tick, untrack, type Snippet } from 'svelte';
  import {
    addChips,
    applyUploadProgress,
    buildAttachMenu,
    chipFromHostPath,
    chipFromUrl,
    isReferenceChip,
    chipFromStaged,
    clipboardImageName,
    formatBytes,
    formatMention,
    insertMention,
    isLongPaste,
    markFailed,
    markUploaded,
    markUploading,
    mentionQueryAt,
    needsUpload,
    uploadBlockReason,
    parseRecentFiles,
    pastedTextName,
    rejectionSummary,
    rememberRecentFiles,
    removeChip,
    screenshotName,
    sendBlocker,
    visionWarning,
    MAX_PASTE_BYTES,
    type AttachActionId,
    type RecentFile,
    type Rejection,
    type SentFile,
    type SentPicture,
  } from '../attachments';
  import {
    captureTarget,
    discardAttachment,
    getHostCapabilities,
    getModelVision,
    getSentImagePreview,
    getSentImageThumbnails,
    attachesFromBrowser,
    listenUploadProgress,
    pickFiles,
    uploadDeviceFiles,
    previewAttachment,
    readClipboard,
    searchProjectFiles,
    stagePaths,
    stageText,
    uploadAttachment,
    type CaptureTarget,
    type ProjectEntry,
    type StageOutcome,
  } from '../attachmentsIpc';
  import { assistantBubbleWidth, bubbleClass } from '../chatBubbles';
  import { menuTarget } from '../contextMenu.svelte';
  import {
    messageMenu,
    modelMenuItems,
    quoteMarkdown,
    registerChatMenus,
    type ChatMenuActions,
  } from '../contextMenus/chat';
  import { sameModel } from '../agentModels';
  import { isFavorite, resolvePickerEffort, supportsFast } from '../modelPicker';
  import { canSaveFiles, codeFileName, saveTextAsFile } from '../saveFile';
  import { fileExplorerBackend } from '../fileExplorerIpc';
  import { appendBlockToDraft, isLocalBaseUrl } from '../terminal';
  import { getDelegationRouting, setDelegationBackend } from '../delegationIpc';
  import { highlightRanges, rangesOf } from '../findInPage';
  import { getSessionMessages, type GatewayPushEvent } from '../ipc';
  import { TranscriptCache, type TranscriptFingerprint } from '../transcriptCache';
  import { hasBackendRuntime, listenEvent, onEventsMissed } from '../transport';
  import { findSearchHit, markedPhrase, placeOfMessage, type MessageTarget } from '../messageSearch';
  import {
    extractModelMentions,
    filterModelMentionCandidates,
    knownMentionTargets,
    hasIrisModelsBackend,
    mentionScopeAt,
    removeModelMention,
    splitModelMentions,
    type ModelMentionCandidate,
  } from '../modelMentions';
  import { codeBlockText } from '../codeBlock';
  import { allowRemote, heldAddress, remoteLoadLabel } from '../remoteMedia.svelte';
  import { usageTotalTokens, watchDayChange } from '../messageTime';
  import { isRunTerminal } from '../runs';
  import { matchesShortcut, shortcutLabel } from '../shortcuts';
  import { viewport } from '../compactViewport.svelte';
  import { draftRenderer, draftSelection, draftText, placeDraftCaret, revealDraftCaret } from '../composerMentions';
  import {
    COMPOSER_DEFAULT_HEIGHT_PX,
    COMPOSER_KEY_STEP_PX,
    COMPOSER_LINES,
    COMPOSER_ONE_LINE,
    COMPOSER_MAX_HEIGHT_PX,
    COMPOSER_NEW_CHAT_LINES,
    computeComposerHeight,
    computeDragFloorHeight,
    computeMaxComposerHeight,
    computePaletteMaxHeight,
    computePaletteMaxHeightBelow,
    measureComposerRestingHeight,
    measureWorkspaceOverhead,
    type ComposerHeightResult,
  } from '../composerHeight';
  import {
    addRequest,
    filledDraft,
    type Fill,
    hasRequest,
    requestProject,
    requestsForProject,
  } from '../savedRequests';
  import { continueList, continueListInTextarea } from '../composerLists';
  import { revealComposerLine } from '../composerScroll';
  import { modelAccessibleName, modelDisplayName } from '../modelDisplay';
  import {
    getProjectBadgeInfo,
    isWritableApiSession,
  } from '../sessions';
  import {
    extractSlashQuery,
    filterSlashItems,
    parseBuiltinCommand,
    type SlashItem,
  } from '../slashCommands';
  import {
    buildHistoryTurns,
    buildLiveTurn,
    buildPendingTurn,
    carryFoldChoices,
    describeLiveStatus,
    describeTurnAnnouncement,
    findLiveTurnInHistory,
    highestMessageId,
    historyTurnTimes,
    isOwnRun,
    liveMatchContext,
    liveTurnId,
    mergeTurns,
    type ActivityBlock,
    type EphemeralTurn,
    type LiveMatchContext,
    type LiveStatus,
    type SavedBoundary,
    type Turn,
  } from '../transcript';
  import {
    EARLY_MOUNT_THRESHOLD_PX,
    INTERACTION_DEFER_MS,
    anchoredScrollTop,
    findWindowStartIndex,
    initialWindowStart,
    nextWindowStart,
    transcriptKeyFlushAction,
  } from '../turnWindow';
  import { describeSessionFolder, isHttpHost, type FolderChoice } from '../sessionSetup';
  import type {
    ActiveRunState,
    ActivityDetailMode,
    AgentConfig,
    ChatAttachment,
    ConnectionReadiness,
    DelegationRoutingResponse,
    FavoriteModel,
    HostCapabilities,
    ModelNotice,
    HostConfig,
    JobRecord,
    ModelOptionsResponse,
    ProjectConfig,
    PersistedMessage,
    RunApprovalRequest,
    RunQuestion,
    RunUsage,
    SavedRequest,
    SessionSummary,
    SkillInfo,
  } from '../types';
  import type { HeldMessage } from '../heldMessages';
  import type { DenyAndSendResult } from '../denyAndSend';
  import { CARD_GUARD_MS } from '../approvalExpiry';
  import type { SessionMetricsView } from '../statusBar';
  import ActivityStream from './ActivityStream.svelte';
  import ContextRing from './ContextRing.svelte';
  import HeldMessageRow from './HeldMessageRow.svelte';
  import VoiceCallLine from './VoiceCallLine.svelte';
  import VoiceControl from './VoiceControl.svelte';
  import VoiceModelNote from './VoiceModelNote.svelte';
  import { spokenLinesByTurn, type VoiceCall, type VoiceSpokenLine } from '../voice/call.svelte';
  import type { CallEngine, EngineChoice } from '../voice/engines';
  import { isNearScrollEnd } from '../textZoom';
  import ApprovalCard from './ApprovalCard.svelte';
  import AttachMenu from './AttachMenu.svelte';
  import AttachmentChips from './AttachmentChips.svelte';
  import AttachmentPreviewDialog, { type PreviewSubject } from './AttachmentPreviewDialog.svelte';
  import MentionPalette from './MentionPalette.svelte';
  import ModelLabel from './ModelLabel.svelte';
  import ModelMentionPill from './ModelMentionPill.svelte';
  import MessageTime from './MessageTime.svelte';
  import MessageUsage from './MessageUsage.svelte';
  import ConnectionChecklist from './ConnectionChecklist.svelte';
  import NewChatExtras from './NewChatExtras.svelte';
  import ProjectFilePicker from './ProjectFilePicker.svelte';
  import AttachUrlDialog from './AttachUrlDialog.svelte';
  import ScreenshotPicker from './ScreenshotPicker.svelte';
  import RailToggleButton from './RailToggleButton.svelte';
  import ChatJobsChip from './ChatJobsChip.svelte';
  import CompactionMeter from './CompactionMeter.svelte';
  import type { Compaction } from '../compaction.svelte';
  import { isJobTool } from '../chatJobs';
  import SidebarIcon from './SidebarIcon.svelte';
  import type { ModelPickerSelection } from '../modelPicker';
  import ModelNoticeLine from './ModelNoticeLine.svelte';
  import ModelPicker from './ModelPicker.svelte';
  import ReplyMarkdown from './ReplyMarkdown.svelte';
  import { noticesForTurn, type FallbackMarker } from '../modelNotices';
  import SessionAgentControl from './SessionAgentControl.svelte';
  import SessionFolderControl from './SessionFolderControl.svelte';
  import SlashPalette from './SlashPalette.svelte';
  import QuestionCard from './QuestionCard.svelte';
  import SubagentStage from './SubagentStage.svelte';
  import TranscriptError from './TranscriptError.svelte';
  import type { WorkPaneHandle } from './ChatWorkPane.svelte';
  import { effortText } from '../reasoningEffort';
  import SubagentActivityGroup from './SubagentActivityGroup.svelte';
  import { isSubagentActive, type SessionSubagentRoster } from '../subagents';
  import {
    anchorSubagentBatchesToTurns,
    groupSubagentBatches,
    type AnchoredSubagentBatches,
  } from '../subagentView';
  import { formatNewChatTarget } from '../newSessionTarget';
  import { formatHostAgent } from '../waitingList';

  interface Props {
    session: SessionSummary;
    hostName: string;
    activeRun: ActiveRunState | null;
    /** Completed turns not persisted in gateway storage (e.g. slash command replies) for this session. */
    ephemeralTurns?: readonly EphemeralTurn[];
    externalApproval?: RunApprovalRequest | null;
    /** True when the external approval's profile failed verification on the last refresh. */
    externalApprovalStale?: boolean;
    /** Optional error detail explaining why the external approval could not be verified. */
    externalApprovalStaleDetail?: string | null;
    /** Re-check pending approvals across hosts. */
    onRefreshApprovals?: () => void;
    /** An approval from outside this window's runs that no longer takes an answer. */
    expiredExternalApproval?: RunApprovalRequest | null;
    /** The open approval's deadline passed while its card was on screen. */
    onApprovalExpired?: (approval: RunApprovalRequest) => void;
    /** The user dismissed an approval card that no longer takes an answer. */
    onDismissApproval?: (approval: RunApprovalRequest) => void;
    historyVersion: number;
    loadingHistory?: boolean;
    onReloadTranscript?: (session: SessionSummary) => void;
    /** The message a search result stands for: found, shown and marked once. */
    revealMessage?: MessageTarget | null;
    onMessageRevealed?: () => void;
    /** Turns of this session that ran on another model than they started on. */
    modelNotices?: readonly ModelNotice[];
    /**
     * The session's latest turn is answered by a fallback model: the composer's model button
     * shows that model with a `fallback` marker. The session's chosen model is unchanged.
     */
    fallbackMarker?: FallbackMarker | null;
    /** A run's live turn was replaced by its stored turn; the notice moves with it. */
    onNoticeAnchored?: (runId: string, turnId: string) => void;
    /** How much agent activity the transcript lists (Settings, Appearance). */
    activityDetail?: ActivityDetailMode;
    /** Whether each bubble shows when it was sent or finished (Settings, Appearance). */
    showTimestamps?: boolean;
    /** Whether assistant replies show the compact token usage pill (Settings, Appearance). */
    showUsage?: boolean;
    /** Open the Context & Usage drill-down when a message's Usage pill is clicked. */
    onOpenUsage?: (() => void) | null;
    draft: string;
    attachments: ChatAttachment[];
    skills: SkillInfo[];
    loadingSkills: boolean;
    modelOptions: ModelOptionsResponse | null;
    loadingModelOptions: boolean;
    /** The reasoning effort sent for this session; null when Iris sent none. */
    reasoningEffort?: string | null;
    /** The reasoning effort level the user last chose, in any session. */
    usualEffort?: string | null;
    /** The roster the agent and folder controls beside the composer choose from. */
    hosts: HostConfig[];
    agents: AgentConfig[];
    projects: ProjectConfig[];
    /** Folders of recent sessions on this session's host, offered by the folder control. */
    recentFolders?: FolderChoice[];
    /** A new session whose folder was not chosen and follows its agent's default. */
    folderAuto?: boolean;
    /** True when this session was just opened as a new one: the cursor goes to the composer. */
    focusComposer?: boolean;
    /** Called once the composer took the cursor, so the request is not repeated. */
    onComposerFocused?: () => void;
    /** Change the agent of a session that has not sent its first message. */
    onSelectAgent: (agentId: string) => void;
    /** Change the folder of such a session; `null` hands it back to the agent's default. */
    onSelectFolder: (path: string | null) => void;
    onDraftChange: (text: string) => void;
    /**
     * Change the chips of a session, named by its key. Staging and uploads finish later, maybe
     * after the user moved to another session, so a change always says which session it is for.
     */
    onAttachmentsPatch: (
      sessionKey: string,
      patch: (items: ChatAttachment[]) => ChatAttachment[],
    ) => void;
    /** Files are being dragged over the chat from the file manager. */
    dropActive?: boolean;
    /** Files dropped on the chat; `seq` changes with every drop. */
    droppedFiles?: { paths: string[]; seq: number } | null;
    /**
     * Files of the session's host that the workspace rail attaches; `key` names the session
     * they are for and `seq` changes with every request.
     */
    railAttachments?: { key: string; files: ProjectEntry[]; seq: number } | null;
    onSend: (text: string, attachments: ChatAttachment[]) => Promise<void>;
    /** Steer the running turn; chips are passed only when the host takes them with a steer. */
    onSteer: (text: string, attachments?: ChatAttachment[]) => Promise<void>;
    /**
     * Send the message to the running turn, then deny `approval`, the request on the card. Rejects
     * when the message was not sent. Whoever holds the draft clears it. Without it, not offered.
     */
    onDenyAndSend?:
      | ((approval: RunApprovalRequest, text: string, attachments: ChatAttachment[]) => Promise<DenyAndSendResult>)
      | null;
    onStop: () => Promise<void>;
    /** The message this chat holds until the agent has finished. */
    held?: HeldMessage | null;
    /** The compaction of this session's context that is under way or has just finished. */
    compaction?: Compaction | null;
    /** Hold a message until the running turn has finished; throws when it cannot be held. */
    onHold?: ((text: string, attachments: ChatAttachment[]) => void) | null;
    /** Send the held message, or let it wait for the turn that is running. */
    onSendHeld?: () => void;
    /** Put the held message back in the message box. */
    onEditHeld?: () => void;
    onRemoveHeld?: () => void;
    /**
     * The live voice call of this chat and the engines its host reports; null when the host
     * offers no live voice. `onVoiceStart` starts a call on an engine.
     */
    voice?: { call: VoiceCall; engines: { choices: EngineChoice[]; chosen: EngineChoice | null } } | null;
    onVoiceStart?: (engine: CallEngine) => void;
    /**
     * What was said on voice calls in this chat beside its messages: the voice's own words and
     * the words of the user that it answered itself. Shown only, and gone when the app closes.
     */
    spokenLines?: readonly VoiceSpokenLine[];
    /** Answer `approval`, the request that was on the card when the user clicked. */
    onApprove: (approval: RunApprovalRequest, choice: string) => Promise<void>;
    /** Answer `question`, the one that was on the card; empty skips it. */
    onAnswerQuestion?: (question: RunQuestion, answer: string) => Promise<void>;
    /**
     * A message can be sent into this session as it is. When false it is forked first; when
     * not given, only a session the HTTP API owns counts.
     */
    directSend?: boolean;
    /** True for older HTTP-API chats on an agent that now uses native gateway sessions. */
    olderApiChat?: boolean;
    onDismissRun: () => void;
    /** `null` (a new session only) means the agent's own default model. */
    onSelectModel: (selection: ModelPickerSelection | null) => Promise<void>;
    onRefreshModels: () => void;
    favoriteModels: FavoriteModel[];
    onToggleFavoriteModel: (fav: FavoriteModel) => Promise<void>;
    onNewSession: () => void;
    onForkSession: () => Promise<void>;
    onForkMessage?: (source: SessionSummary, messageId: number, revision: string, requestId: string) => Promise<void>;
    onRenameSession: (title: string) => Promise<void>;
    /** Start a new session whose message begins with `text`; the selection menu offers it when given. */
    onAskInNewSession?: (text: string) => void;
    onHistoryLoaded?: (info: {
      sessionKey: string;
      messages: PersistedMessage[];
      historyTurns: Turn[];
      anchorId: number | null;
      anchorTurnCount: number | null;
      hasMore: boolean;
      nextCursor: string | null;
    }) => void;
    /** Called when older history pages are prepended into the open session's transcript. */
    onOlderHistoryLoaded?: (info: {
      sessionKey: string;
      messages: PersistedMessage[];
      hasMore: boolean;
      nextCursor: string | null;
    }) => void;
    /** Session-scoped delegated sub-agents for this chat. */
    subagentRoster?: SessionSubagentRoster | null;
    /** Open the compare view on a worker's run, that one first; without one, on the current run. */
    onCompareSubagents?: (subagentId?: string) => void;
    /** Reports which turn each worker belongs to, so the host groups them into the same runs. */
    onSubagentsAnchored?: (anchored: AnchoredSubagentBatches | null) => void;
    /** Put text on the command line of the Terminal tab; a code block's menu offers it when given. */
    onSendToTerminal?: ((text: string) => void) | null;
    /** The default model this session's agent has of its own, if it has one. */
    agentDefaultModel?: FavoriteModel | null;
    /** Make a model the one new sessions of this session's agent start on. */
    onSetAgentDefaultModel?: ((model: FavoriteModel) => Promise<void>) | null;
    /** This session's figures from the gateway, for the context ring beside Send. */
    sessionMetrics?: SessionMetricsView | null;
    /** Token totals of this session's last turn, for the same ring. */
    lastUsage?: RunUsage | null;
    /** Whether the workspace rail is open, for the toggle at the right end of the header. */
    railOpen?: boolean;
    /** Open or close the workspace rail. Without it the header has no toggle. */
    onToggleRail?: (() => void) | null;
    /** Extracted file mutations from the open session's loaded transcript. */
    sessionHistoryFiles?: SessionHistoryFiles | null;
    /** Open the Changes tab in "This session" mode, optionally focusing `path`. */
    onOpenSessionChanges?: ((path?: string) => void) | null;
    /** Show one of the chat's scheduled jobs in the Schedules view. Without it the popover has no link. */
    onOpenJobInCrons?: ((job: JobRecord) => void) | null;
    /** What stands under the box of an empty new chat instead; it is given the usual content. */
    underNewChat?: Snippet<[Snippet]> | null;
    /** The requests the user saved, for every project; a new chat offers those of its own. */
    savedRequests?: readonly SavedRequest[];
    /** Change and store the saved requests. Without it a message has no **Save request**. */
    onSavedRequestsChange?: ((update: (all: readonly SavedRequest[]) => SavedRequest[]) => Promise<void>) | null;
    /** Whether a new chat shows the ready-made ideas. */
    showIdeas?: boolean;
    onHideIdeas?: () => void;
    /** Open Settings → Providers & accounts for a host/agent (used by empty model picker & checklist). */
    onOpenProviders?: ((hostId: string | null, agentId: string | null) => void) | null;
    /** Optional readiness snapshot shown only on an empty new chat when required checks fail. */
    connectionReadiness?: ConnectionReadiness | null;
    checkingReadiness?: boolean;
    readinessBusyAction?: 'start' | 'http' | 'bridge' | null;
    readinessActionError?: string | null;
    readinessDismissed?: boolean;
    onRetryReadiness?: (() => void) | null;
    onStartLocalGateway?: (() => void) | null;
    onSwitchHostToHttp?: (() => void) | null;
    onOpenGateways?: (() => void) | null;
    onInstallLocalBridge?: ((hostId: string) => void) | null;
    onOpenHermesDocs?: ((url: string) => void) | null;
    onDismissReadiness?: (() => void) | null;
  }

  let {
    session,
    hostName,
    activeRun,
    ephemeralTurns = [],
    externalApproval = null,
    externalApprovalStale = false,
    externalApprovalStaleDetail = null,
    onRefreshApprovals,
    expiredExternalApproval = null,
    onApprovalExpired,
    onDismissApproval,
    historyVersion,
    loadingHistory = $bindable(false),
    onReloadTranscript,
    revealMessage = null,
    onMessageRevealed,
    modelNotices = [],
    fallbackMarker = null,
    onNoticeAnchored,
    activityDetail = 'compact',
    showTimestamps = true,
    showUsage = true,
    onOpenUsage = null,
    draft,
    attachments,
    skills,
    loadingSkills,
    modelOptions,
    loadingModelOptions,
    reasoningEffort = null,
    usualEffort = null,
    hosts,
    agents,
    projects,
    recentFolders = [],
    folderAuto = false,
    focusComposer = false,
    onComposerFocused,
    onSelectAgent,
    onSelectFolder,
    onDraftChange,
    onAttachmentsPatch,
    dropActive = false,
    droppedFiles = null,
    railAttachments = null,
    onSend,
    onSteer,
    onDenyAndSend = null,
    onStop,
    held = null,
    compaction = null,
    onHold = null,
    onSendHeld = () => {},
    onEditHeld = () => {},
    onRemoveHeld = () => {},
    voice = null,
    onVoiceStart = () => {},
    spokenLines = [],
    onApprove,
    onAnswerQuestion,
    directSend,
    olderApiChat = false,
    onDismissRun,
    onSelectModel,
    onRefreshModels,
    favoriteModels,
    onToggleFavoriteModel,
    onNewSession,
    onForkSession,
    onForkMessage,
    onRenameSession,
    onAskInNewSession,
    onHistoryLoaded,
    onOlderHistoryLoaded,
    subagentRoster = null,
    onCompareSubagents,
    onSubagentsAnchored,
    onSendToTerminal = null,
    agentDefaultModel = null,
    onSetAgentDefaultModel = null,
    sessionMetrics = null,
    lastUsage = null,
    railOpen = false,
    onToggleRail = null,
    sessionHistoryFiles = null,
    onOpenSessionChanges = null,
    onOpenJobInCrons = null,
    underNewChat = null,
    savedRequests = [],
    onSavedRequestsChange = null,
    showIdeas = false,
    onHideIdeas = () => {},
    onOpenProviders = null,
    connectionReadiness = null,
    checkingReadiness = false,
    readinessBusyAction = null,
    readinessActionError = null,
    readinessDismissed = false,
    onRetryReadiness = null,
    onStartLocalGateway = null,
    onSwitchHostToHttp = null,
    onOpenGateways = null,
    onInstallLocalBridge = null,
    onOpenHermesDocs = null,
    onDismissReadiness = null,
  }: Props = $props();

  /** Finished job tool calls of the live turn: each one may have created or changed a job. */
  const jobToolsDone = $derived(
    activeRun?.toolCalls.filter((call) => isJobTool(call.tool) && call.status !== 'running').length ?? 0,
  );

  const stepSessionKey = $derived(artifactSessionKey(session));
  const stepBaseDir = $derived(session.cwd?.trim() || session.gitRepoRoot?.trim() || null);
  const stepChangedKeys = $derived.by(() => {
    const history =
      sessionHistoryFiles && sessionHistoryFiles.sessionKey === stepSessionKey
        ? sessionHistoryFiles
        : null;
    const live = extractSessionFilesFromRun(activeRun, stepBaseDir, history?.callIds);
    const merged = mergeSessionTouchedFiles(history?.files ?? [], live, stepBaseDir);
    return sessionChangedFileKeys(merged, stepBaseDir);
  });

  function openStepFile(path: string) {
    openInArtifacts({
      path,
      agentId: session.agentId,
      base: stepBaseDir,
      sessionKey: stepSessionKey,
    });
  }

  function isStepFileInChanges(path: string): boolean {
    return isPathInSessionChanges(path, stepBaseDir, stepChangedKeys);
  }

  let messages = $state<PersistedMessage[]>([]);
  let historyError = $state<string | null>(null);

  let modelPickerOpen = $state(false);
  let savingModel = $state(false);
  let modelError = $state<string | null>(null);

  let sending = $state(false);
  let pendingSend = $state<{
    sessionKey: string;
    text: string;
    attachments: ChatAttachment[];
    startedAtMs: number;
  } | null>(null);
  let steering = $state(false);
  let stopping = $state(false);
  /** Session whose gateway refused a steer with attachments; they are not tried again there. */
  let steerRefusedFor = $state<string | null>(null);
  /** Session whose chips the user chose to keep for the next message while its turn runs. */
  let keptChipsFor = $state<string | null>(null);
  /** "Stop & send" under way: the message goes out as soon as this session's turn has ended. */
  let stopSend = $state<{ sessionKey: string } | null>(null);
  let approving = $state(false);
  let answering = $state(false);
  /** The agent's question in the running turn; an approval, when both wait, is shown first. */
  const openQuestion = $derived(
    activeRun && !isRunTerminal(activeRun.status) && !activeRun.pendingApproval
      ? (activeRun.pendingQuestion ?? null)
      : null,
  );
  /** The approval card that waits for an answer, if any. */
  const liveApprovalCard = $derived(activeRun?.pendingApproval ?? externalApproval ?? null);
  /** Names the request on the card: a different one gets a new card, with buttons of its own. */
  const liveApprovalKey = $derived(
    liveApprovalCard?.requestId
      ? `${session.agentId}:${session.id}:${liveApprovalCard.requestId}`
      : liveApprovalCard,
  );
  /** An approval that stopped waiting, shown until dismissed when nothing live takes its place. */
  const expiredApprovalCard = $derived(
    liveApprovalCard || openQuestion ? null : (activeRun?.expiredApproval ?? expiredExternalApproval ?? null),
  );
  let composerError = $state<string | null>(null);

  /** The running turn waits for this approval: a message reaches the agent only after an answer. */
  const blockingApproval = $derived(
    activeRun && !isRunTerminal(activeRun.status) ? (activeRun.pendingApproval ?? null) : null,
  );
  /**
   * The request a message can deny. Without an id the gateway decides which request an answer is
   * for, so with others waiting it could be another one.
   */
  const deniableApproval = $derived(
    onDenyAndSend &&
      blockingApproval?.choices.includes('deny') &&
      (blockingApproval.requestId || !activeRun?.queuedApprovals?.length)
      ? blockingApproval
      : null,
  );
  /** What became of the message, or why Enter did nothing. */
  let approvalNote = $state<{ kind: 'choose' | 'waiting' | 'settled'; text: string } | null>(null);
  /** The request that was on the card while the message box was still empty. */
  let messageBegunFor: unknown = null;
  let approvalShownAt = 0;
  $effect(() => {
    void liveApprovalKey;
    approvalShownAt = Date.now();
  });
  $effect(() => {
    const key = liveApprovalKey;
    if (draft === '' && attachments.length === 0) messageBegunFor = key;
  });
  $effect(() => {
    void session.id;
    void session.agentId;
    untrack(() => (approvalNote = null));
  });
  $effect(() => {
    const empty = draft === '' && attachments.length === 0;
    if (approvalNote?.kind === 'choose' && (empty || !blockingApproval)) approvalNote = null;
    if (approvalNote?.kind === 'waiting' && !blockingApproval) approvalNote = null;
    if (approvalNote?.kind === 'settled' && (blockingApproval || !isRunning)) approvalNote = null;
  });

  let slashIndex = $state(0);
  let workspaceEl = $state<HTMLDivElement | null>(null);
  let stageEl = $state<HTMLDivElement | null>(null);
  let composerColumnEl = $state<HTMLDivElement | null>(null);

  // The strip the transcript keeps at each side for its scrollbar differs per platform and is
  // zero on a phone. The message box, outside the scroller, adds it to line up with replies.
  $effect(() => {
    if (!workspaceEl || !transcriptEl) return;
    const edge = (transcriptEl.offsetWidth - transcriptEl.clientWidth) / 2;
    workspaceEl.style.setProperty('--iris-chat-scroll-edge', `${edge}px`);
  });
  /** The background tasks' count, which a phone shows beside the title. */
  let workHandle = $state.raw<WorkPaneHandle | null>(null);
  let composerEl = $state<HTMLDivElement | null>(null);
  let transcriptEl = $state<HTMLDivElement | null>(null);
  let textareaEl = $state<HTMLTextAreaElement | null>(null);
  let mentionEl = $state<HTMLDivElement | null>(null);
  let inline = $state(false);
  let composing = $state(false);
  const composerField = $derived(inline ? mentionEl : textareaEl);
  const renderer = draftRenderer();
  onDestroy(renderer.clear);

  /** Manual drag floor in pixels; null means automatic sizing from content height. */
  let composerManualFloor = $state<number | null>(null);
  let composerMinHeight = $state(COMPOSER_DEFAULT_HEIGHT_PX);
  let composerMaxHeight = $state(COMPOSER_MAX_HEIGHT_PX);
  let composerCurrentHeight = $state(COMPOSER_DEFAULT_HEIGHT_PX);
  let composerDragging = $state(false);
  let paletteMaxHeight = $state<number | null>(null);
  let composerDrag: {
    startY: number;
    startHeight: number;
    pointerId: number;
    handle: HTMLElement;
  } | null = null;

  function activeComposerEditor(): HTMLElement | null {
    if (mentionEl && !mentionEl.hidden) return mentionEl;
    if (textareaEl && !textareaEl.hidden) return textareaEl;
    return inline ? mentionEl : textareaEl;
  }

  let cachedComposerGeom: {
    minHeight: number;
    maxHeight: number;
    containerHeight: number;
    zoomScale: string;
    editor: HTMLElement;
    lines: number;
  } | null = null;
  let lastAppliedHeight: string | null = null;
  let lastAppliedOverflowY: string | null = null;
  let lastSyncedEditor: HTMLElement | null = null;
  let lastSyncedDraft: string | null = null;
  let lastSyncedLen = 0;
  let lastSyncedLines = 0;

  function invalidateComposerGeom() {
    cachedComposerGeom = null;
  }

  function countLineBreaks(text: string): number {
    let count = 0;
    for (let i = 0; i < text.length; i += 1) {
      if (text.charCodeAt(i) === 10) count += 1;
    }
    return count;
  }

  function chatZoomScale(): string {
    return workspaceEl?.closest<HTMLElement>('[data-zoom-region]')?.style.getPropertyValue('--iris-text-scale') ?? '';
  }

  function syncPaletteMaxHeight() {
    paletteMaxHeight = newChat
      ? computePaletteMaxHeightBelow(workspaceEl, composerColumnEl)
      : computePaletteMaxHeight(stageEl, composerColumnEl);
  }

  function resolveComposerBounds(target: HTMLElement, forceGeom: boolean): { minHeight: number; maxHeight: number } {
    const containerHeight = workspaceEl?.clientHeight ?? 0;
    const zoomScale = chatZoomScale();
    if (
      !forceGeom &&
      cachedComposerGeom &&
      cachedComposerGeom.editor === target &&
      cachedComposerGeom.lines === composerLines &&
      cachedComposerGeom.containerHeight === containerHeight &&
      cachedComposerGeom.zoomScale === zoomScale
    ) {
      return cachedComposerGeom;
    }
    const minHeight = measureComposerRestingHeight(target, composerLines);
    const overheadHeight = measureWorkspaceOverhead(workspaceEl, target);
    const maxHeight = computeMaxComposerHeight({
      containerHeight,
      overheadHeight,
      minHeight,
    });
    cachedComposerGeom = { minHeight, maxHeight, containerHeight, zoomScale, editor: target, lines: composerLines };
    return cachedComposerGeom;
  }

  function applyResolvedComposerHeight(
    editor: HTMLElement,
    result: ComposerHeightResult,
    minHeight: number,
    maxHeight: number,
    prevScrollTop: number,
    probed = false,
    updatePalette = false,
  ) {
    // Leave inline height unset when resting at the default CSS height so
    // regional text zoom scales the empty composer immediately.
    const nextHeight = result.resting ? '' : `${result.height}px`;
    const nextOverflowY = result.overflow ? 'auto' : 'hidden';
    if (nextHeight !== lastAppliedHeight || editor.style.height !== nextHeight) {
      editor.style.height = nextHeight;
      lastAppliedHeight = nextHeight;
    }
    if (nextOverflowY !== lastAppliedOverflowY || editor.style.overflowY !== nextOverflowY) {
      editor.style.overflowY = nextOverflowY;
      lastAppliedOverflowY = nextOverflowY;
    }
    if (!result.overflow) {
      if (prevScrollTop !== 0) {
        if (editor.scrollHeight <= editor.clientHeight) {
          editor.scrollTop = 0;
        } else if (probed && editor.scrollTop !== prevScrollTop) {
          editor.scrollTop = prevScrollTop;
        }
      } else if (probed && editor.scrollTop !== 0) {
        editor.scrollTop = 0;
      }
    } else if (probed && editor.scrollTop !== prevScrollTop) {
      editor.scrollTop = prevScrollTop;
    }
    const other = editor === textareaEl ? mentionEl : textareaEl;
    if (other && (other.style.height !== nextHeight || other.style.overflowY !== nextOverflowY)) {
      other.style.height = nextHeight;
      other.style.overflowY = nextOverflowY;
    }
    if (composerMinHeight !== minHeight) composerMinHeight = minHeight;
    if (composerMaxHeight !== maxHeight) composerMaxHeight = maxHeight;
    const grew = result.height > composerCurrentHeight;
    if (composerCurrentHeight !== result.height) composerCurrentHeight = result.height;
    if (updatePalette || showMentionPalette || showSlashPalette) {
      syncPaletteMaxHeight();
    }
    if (grew && pinnedToBottom && transcriptEl) {
      transcriptEl.scrollTop = transcriptEl.scrollHeight;
    }
  }

  function syncComposerHeight(
    target: HTMLElement | null = activeComposerEditor(),
    opts: { forceMeasure?: boolean; mayShrink?: boolean; updatePalette?: boolean } = {},
  ) {
    // Never measure a hidden editor (its scrollHeight is 0 and would clobber the active editor).
    if (!target || target.hidden) return;
    const forceMeasure = Boolean(opts.forceMeasure);
    const updatePalette = Boolean(opts.updatePalette);
    const { minHeight, maxHeight } = resolveComposerBounds(target, forceMeasure);
    const textNow = target instanceof HTMLTextAreaElement ? target.value : (target.textContent ?? '');
    const lenNow = textNow.length;
    const linesNow = countLineBreaks(textNow);
    const editorChanged = target !== lastSyncedEditor;
    const manualFloorHeight = oneLine ? null : composerManualFloor;
    const effectiveFloor = manualFloorHeight !== null ? Math.max(minHeight, Math.round(manualFloorHeight)) : minHeight;
    const strictlyGrowing = !editorChanged && !opts.mayShrink && lenNow > lastSyncedLen && linesNow >= lastSyncedLines;
    lastSyncedEditor = target;
    lastSyncedDraft = textNow;
    lastSyncedLen = lenNow;
    lastSyncedLines = linesNow;

    // Already capped at maxHeight with overflow scroll and strictly adding text: height cannot change.
    if (!forceMeasure && strictlyGrowing && composerCurrentHeight >= maxHeight && lastAppliedOverflowY === 'auto') {
      if (updatePalette) syncPaletteMaxHeight();
      return;
    }

    const prevScrollTop = target.scrollTop;
    // Empty drafts always fit at or below minHeight; no 0px collapse probe needed.
    if (lenNow === 0) {
      const result = computeComposerHeight({
        contentHeight: 0,
        minHeight,
        maxHeight,
        manualFloorHeight,
      });
      applyResolvedComposerHeight(target, result, minHeight, maxHeight, prevScrollTop, false, updatePalette);
      return;
    }

    const needsShrinkProbe =
      forceMeasure || editorChanged || (!strictlyGrowing && composerCurrentHeight > effectiveFloor);
    if (!needsShrinkProbe) {
      // Growing or already at the floor: read scrollHeight directly without collapsing to 0px.
      const contentHeight = target.scrollHeight;
      const result = computeComposerHeight({
        contentHeight,
        minHeight,
        maxHeight,
        manualFloorHeight,
      });
      applyResolvedComposerHeight(target, result, minHeight, maxHeight, prevScrollTop, false, updatePalette);
      return;
    }

    // Lock the outer composer box height around the 0px shrink probe so the flex column
    // and transcript above it never resize or relayout mid-measurement.
    const box = composerEl;
    const lockHeight = box ? box.offsetHeight : 0;
    const prevMinHeight = box ? box.style.minHeight : '';
    if (box && lockHeight > 0) box.style.minHeight = `${lockHeight}px`;
    target.style.height = '0px';
    target.style.overflowY = 'hidden';
    const contentHeight = target.scrollHeight;
    lastAppliedHeight = '0px';
    lastAppliedOverflowY = 'hidden';
    const result = computeComposerHeight({
      contentHeight,
      minHeight,
      maxHeight,
      manualFloorHeight,
    });
    applyResolvedComposerHeight(target, result, minHeight, maxHeight, prevScrollTop, true, updatePalette);
    if (box && lockHeight > 0) box.style.minHeight = prevMinHeight;
  }

  function startComposerResize(e: PointerEvent) {
    if (e.button !== 0) return;
    const editor = activeComposerEditor();
    if (!editor) return;
    e.preventDefault();
    cancelReveal();
    const handle = e.currentTarget as HTMLElement;
    handle.setPointerCapture?.(e.pointerId);
    const measured = Math.round(editor.getBoundingClientRect().height);
    const startHeight = measured > 0 ? measured : composerCurrentHeight;
    composerDrag = {
      startY: e.clientY,
      startHeight,
      pointerId: e.pointerId,
      handle,
    };
    composerDragging = true;
  }

  function moveComposerResize(e: PointerEvent) {
    if (!composerDrag) return;
    const editor = activeComposerEditor();
    if (!editor) return;
    const { minHeight, maxHeight } = resolveComposerBounds(editor, false);
    const prevScrollTop = editor.scrollTop;
    const box = composerEl;
    const lockHeight = box ? box.offsetHeight : 0;
    const prevMinHeight = box ? box.style.minHeight : '';
    if (box && lockHeight > 0) box.style.minHeight = `${lockHeight}px`;
    editor.style.height = '0px';
    editor.style.overflowY = 'hidden';
    const contentHeight = editor.scrollHeight;
    lastAppliedHeight = '0px';
    lastAppliedOverflowY = 'hidden';
    const nextFloor = computeDragFloorHeight({
      startHeight: composerDrag.startHeight,
      startY: composerDrag.startY,
      clientY: e.clientY,
      minHeight,
      maxHeight,
      contentHeight,
      currentFloorHeight: composerManualFloor,
    });
    composerManualFloor = nextFloor;
    const result = computeComposerHeight({
      contentHeight,
      minHeight,
      maxHeight,
      manualFloorHeight: nextFloor,
    });
    applyResolvedComposerHeight(editor, result, minHeight, maxHeight, prevScrollTop, true, true);
    if (box && lockHeight > 0) box.style.minHeight = prevMinHeight;
  }

  function endComposerResize(e: PointerEvent) {
    if (!composerDrag) return;
    if (composerDrag.handle.hasPointerCapture?.(composerDrag.pointerId)) {
      composerDrag.handle.releasePointerCapture?.(composerDrag.pointerId);
    } else if (e.pointerId !== undefined) {
      try {
        composerDrag.handle.releasePointerCapture?.(e.pointerId);
      } catch {
        // Capture was already released by the browser.
      }
    }
    composerDrag = null;
    composerDragging = false;
  }

  function resetComposerHeight() {
    composerDrag = null;
    composerDragging = false;
    composerManualFloor = null;
    syncComposerHeight(activeComposerEditor(), { forceMeasure: true, updatePalette: true });
  }

  function handleComposerResizeKeydown(e: KeyboardEvent) {
    const editor = activeComposerEditor();
    if (!editor) return;
    const { minHeight, maxHeight } = resolveComposerBounds(editor, true);
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      const base = Math.max(composerCurrentHeight, composerManualFloor ?? minHeight);
      composerManualFloor = Math.min(maxHeight, base + COMPOSER_KEY_STEP_PX);
      syncComposerHeight(editor, { forceMeasure: true, updatePalette: true });
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      const base = composerManualFloor ?? composerCurrentHeight;
      const next = base - COMPOSER_KEY_STEP_PX;
      composerManualFloor = next <= minHeight ? null : Math.min(maxHeight, next);
      syncComposerHeight(editor, { forceMeasure: true, updatePalette: true });
    } else if (e.key === 'Home' || e.key === 'Enter') {
      e.preventDefault();
      resetComposerHeight();
    } else if (e.key === 'End') {
      e.preventDefault();
      composerManualFloor = maxHeight;
      syncComposerHeight(editor, { forceMeasure: true, updatePalette: true });
    }
  }

  function composerSelection() {
    if (inline && mentionEl) return draftSelection(mentionEl);
    return { start: textareaEl?.selectionStart ?? draft.length, end: textareaEl?.selectionEnd ?? draft.length };
  }

  let pinnedToBottom = $state(true);
  let nextHistoryCursor = $state<string | null>(null);
  let hasMoreHistory = $state(false);
  let loadingOlderHistory = $state(false);
  let olderHistoryError = $state<string | null>(null);
  let olderPagesLoaded = false;
  let olderLoadSeq = 0;

  const isRunning = $derived(activeRun !== null && !isRunTerminal(activeRun.status));
  /** The session's model as assistive technology reads it on the composer's model button. */
  const composerModelName = $derived.by(() => {
    // While a fallback answers, this names the chosen model; the button says which answers.
    const served = fallbackMarker ? null : activeRun;
    const model = served?.servedModel ?? session.model;
    if (model) return modelAccessibleName(model, { provider: served?.servedProvider ?? session.provider });
    if (!session.localOnly) return 'default';
    return modelOptions?.model
      ? `${modelAccessibleName(modelOptions.model, { provider: modelOptions.provider })} (agent default)`
      : 'agent default';
  });
  /**
   * While a fallback answers, the model button shows the model answering with a marker, and
   * its list keeps the chosen model marked (the choice is unchanged).
   */
  const pickerModel = $derived(fallbackMarker ? session.model : (activeRun?.servedModel ?? session.model));
  const pickerProvider = $derived(
    fallbackMarker ? session.provider : (activeRun?.servedProvider ?? session.provider),
  );
  const speedModel = $derived(pickerModel ?? (session.localOnly ? modelOptions?.model : null));
  const speedProvider = $derived(pickerProvider ?? (session.localOnly ? modelOptions?.provider : null));
  const canChooseSpeed = $derived(speedModel && speedProvider && !fallbackMarker &&
    supportsFast(modelOptions?.providers.find((p) => p.slug === speedProvider), speedModel));
  const fallbackSentence = $derived.by(() => {
    if (!fallbackMarker) return null;
    const primary = modelAccessibleName(fallbackMarker.primary.model, {
      provider: fallbackMarker.primary.provider,
    });
    const serving = modelAccessibleName(fallbackMarker.serving.model, {
      provider: fallbackMarker.serving.provider,
    });
    return `${primary} couldn't respond; this turn is using ${serving}`;
  });
  const needsAutoFork = $derived(!(directSend ?? isWritableApiSession(session)));

  // Agent and folder can be chosen until the session exists on a gateway.
  const setupEditable = $derived(Boolean(session.localOnly) && !sending);
  const sessionAgent = $derived(agents.find((a) => a.id === session.agentId) ?? null);
  const sessionHost = $derived(hosts.find((h) => h.id === session.hostId) ?? null);
  /** Show `host › agent` on approval cards and compact headers whenever multiple hosts exist. */
  const decisionOrigin = $derived(
    hosts.length > 1 ? formatHostAgent(hostName, session.agentName) : null,
  );
  const liveApprovalIsStale = $derived(
    !activeRun?.pendingApproval && Boolean(externalApproval) && externalApprovalStale,
  );
  const folderView = $derived(
    describeSessionFolder(session, {
      folderAuto,
      httpHost: isHttpHost(sessionHost) || olderApiChat,
    }),
  );
  const newChatTargetLabel = $derived(
    formatNewChatTarget(session.agentName, hostName, hosts.length),
  );

  // Opening a new session puts the cursor in the composer.
  $effect(() => {
    if (!focusComposer) return;
    void tick().then(() => {
      composerField?.focus();
      onComposerFocused?.();
    });
  });
  const projectBadge = $derived(getProjectBadgeInfo(session));
  /** The title in full and every pill by name, for when the header row has cut them. */
  const headerTooltip = $derived(
    `${session.title}\n${[session.agentName, hostName, projectBadge.label, session.gitBranch]
      .filter(Boolean)
      .join(' · ')}`,
  );

  /** On a phone: the title in full and what the pills say, under the header. */
  let detailsOpen = $state(false);
  $effect(() => {
    void viewKey;
    detailsOpen = false;
  });

  const slashQuery = $derived(extractSlashQuery(draft));
  const slashItems = $derived(
    slashQuery !== null ? filterSlashItems(slashQuery, skills) : ([] as SlashItem[]),
  );
  const showSlashPalette = $derived(slashQuery !== null && !isRunning);

  // --- Attachments ---------------------------------------------------------------------------

  const RECENTS_KEY = 'iris.recentAttachments';
  const MENU_RECENTS = 5;

  let attachMenuOpen = $state(false);
  let projectPickerOpen = $state(false);
  let screenshotPickerOpen = $state(false);
  let urlDialogOpen = $state(false);
  let previewSubject = $state<PreviewSubject | null>(null);
  let attachBusy = $state(0);
  let caps = $state<HostCapabilities | null>(null);
  let recents = $state<RecentFile[]>(loadRecents());
  /** Whether the session's model accepts pictures; null when that is not known. */
  let modelVision = $state<boolean | null>(null);
  /** Thumbnails of pictures stored messages name by path; null when Iris has no copy. */
  let storedThumbs = $state<Record<string, string | null>>({});

  // Which chat is shown, as plain values. The summary object is replaced on every stream event of
  // a running turn (status, activity, time), so an effect, or a child with one, that asks the
  // backend must read these: `session.agentId` or `session.id` would ask again for each piece.
  const shownAgentId = $derived(session.agentId);
  const shownSessionId = $derived(session.id);
  /** The summary object while no turn runs: what the host said is asked again as it is read again. */
  const settledSession = $derived(isRunning ? null : session);
  const sessionFolder = $derived(session.cwd?.trim() || null);
  // In a browser, files come from the browser's own device (see `attachDeviceFiles`).
  const inBrowser = attachesFromBrowser();
  let deviceFileInput = $state<HTMLInputElement | null>(null);
  let deviceDropDepth = $state(0);
  const attachMenuEntries = $derived(
    buildAttachMenu({
      caps,
      projectFolder: sessionFolder,
      inBrowser,
      hints: {
        clipboard: shortcutLabel('composer.pasteAttachment'),
        screenshot: shortcutLabel('composer.screenshot'),
        mention: '@',
      },
    }),
  );
  const visionNote = $derived(visionWarning(attachments, modelVision));
  const attachedHostPaths = $derived(
    attachments.filter((c) => c.kind === 'path' && c.hostPath).map((c) => c.hostPath as string),
  );

  function loadRecents(): RecentFile[] {
    try {
      return parseRecentFiles(JSON.parse(localStorage.getItem(RECENTS_KEY) ?? '[]'));
    } catch {
      return [];
    }
  }

  function saveRecents(next: RecentFile[]) {
    recents = next;
    try {
      localStorage.setItem(RECENTS_KEY, JSON.stringify(next));
    } catch {
      // The list is a convenience; attaching works without it.
    }
  }

  const currentHostId = $derived(session.hostId);
  const currentAgentId = $derived(session.agentId);
  /** Bumped on reconnect or host/agent config change so agent-scoped caches reload. */
  let agentMetaRevision = $state(0);

  function agentCacheKey(hostId: string, agentId: string): string {
    return `${hostId}\0${agentId}`;
  }

  // What the agent's host can do. Keyed by agent + host so same-agent chat switches reuse it;
  // asked again whenever the menu opens so installing the bridge plugin shows up without a restart.
  const capsByAgent = new Map<string, { hostId: string; caps: HostCapabilities }>();
  const routingByAgent = new Map<string, DelegationRoutingResponse>();

  function invalidateAgentCaches(targetHostId?: string) {
    if (targetHostId) {
      const prefix = `${targetHostId}\0`;
      for (const [agentId, entry] of [...capsByAgent.entries()]) {
        if (entry.hostId === targetHostId) capsByAgent.delete(agentId);
      }
      for (const key of [...routingByAgent.keys()]) {
        if (key.startsWith(prefix)) routingByAgent.delete(key);
      }
    } else {
      capsByAgent.clear();
      routingByAgent.clear();
    }
    if (!targetHostId || untrack(() => currentHostId) === targetHostId) {
      agentMetaRevision += 1;
    }
  }

  function refreshCaps(hostId: string, agentId: string) {
    const rev = untrack(() => agentMetaRevision);
    getHostCapabilities(agentId)
      .then((found) => {
        if (untrack(() => agentMetaRevision) === rev) capsByAgent.set(agentId, { hostId, caps: found });
        if (currentHostId === hostId && currentAgentId === agentId) caps = found;
      })
      .catch(() => {
        // Unknown capabilities leave the host-dependent entries out.
      });
  }
  $effect(() => {
    const hostId = currentHostId;
    const agentId = currentAgentId;
    void agentMetaRevision;
    const entry = capsByAgent.get(agentId);
    const hit = entry && entry.hostId === hostId ? entry.caps : null;
    caps = hit;
    if (!hit) {
      // Retry missed capabilities when a refreshed session arrives after an outage.
      void session;
      untrack(() => refreshCaps(hostId, agentId));
    }
  });
  $effect(() => {
    if (attachMenuOpen) untrack(() => refreshCaps(currentHostId, currentAgentId));
  });

  // Whether the model accepts pictures, asked only while pictures are attached.
  const visionByModel = new Map<string, boolean | null>();
  const servingProvider = $derived(activeRun?.servedProvider ?? session.provider);
  const servingModel = $derived(activeRun?.servedModel ?? session.model);
  $effect(() => {
    const hasImages = attachments.some((c) => c.kind === 'image');
    const provider = servingProvider;
    const model = servingModel;
    const agentId = shownAgentId;
    if (!hasImages || !provider || !model || !caps?.visionLookup) {
      modelVision = null;
      return;
    }
    const key = `${agentId}|${provider}|${model}`;
    if (visionByModel.has(key)) {
      modelVision = visionByModel.get(key) ?? null;
      return;
    }
    modelVision = null;
    let cancelled = false;
    getModelVision(agentId, provider, model)
      .then((answer) => {
        visionByModel.set(key, answer);
        if (!cancelled) modelVision = answer;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  });

  $effect(() => {
    let unlisten: (() => void) | null = null;
    let closed = false;
    void listenUploadProgress(({ id, sent, total }) => {
      // Progress belongs to the session the upload started in, whichever one is on screen now.
      const key = uploadKeys.get(id);
      if (key) onAttachmentsPatch(key, (chips) => applyUploadProgress(chips, id, sent, total));
    }).then((fn) => {
      if (closed) fn();
      else unlisten = fn;
    });
    return () => {
      closed = true;
      unlisten?.();
    };
  });

  function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  /** Show a problem in the composer, unless the user has moved to another session meanwhile. */
  function reportFor(key: string, message: string | null) {
    if (message && key === viewKey) composerError = message;
  }

  /** The session each running upload belongs to, by chip id. */
  const uploadKeys = new Map<string, string>();

  async function startUpload(key: string, agentId: string, chip: ChatAttachment) {
    if (uploadKeys.has(chip.id)) return;
    uploadKeys.set(chip.id, key);
    onAttachmentsPatch(key, (chips) => markUploading(chips, chip.id));
    try {
      await uploadAttachment(agentId, chip.id);
      onAttachmentsPatch(key, (chips) => markUploaded(chips, chip.id, agentId));
    } catch (err) {
      onAttachmentsPatch(key, (chips) => markFailed(chips, chip.id, errorText(err)));
    } finally {
      uploadKeys.delete(chip.id);
    }
  }

  // Files that still have to reach a remote host: attached before the host's capabilities were
  // known, or restored with a draft. Started here, or marked with the reason they cannot be sent.
  $effect(() => {
    const agentId = session.agentId;
    const chips = attachments;
    // `caps` is the signal; the per-agent map is read so a stale value never applies to a new agent.
    if (!caps) return;
    const hostCaps = capsByAgent.get(agentId)?.caps;
    if (!hostCaps) return;
    const waiting = chips.filter((chip) => chip.status === 'ready' && needsUpload(chip, agentId, hostCaps));
    if (waiting.length === 0) return;
    untrack(() => {
      const key = viewKey;
      for (const chip of waiting) {
        const blocked = uploadBlockReason(chip, hostCaps);
        if (blocked) onAttachmentsPatch(key, (current) => markFailed(current, chip.id, blocked));
        else void startUpload(key, agentId, chip);
      }
    });
  });

  /** Add chips to a session, apply the rules, and start the uploads a remote host needs. */
  function addToSession(key: string, agentId: string, incoming: ChatAttachment[], problems: Rejection[] = []) {
    const hostCaps = capsByAgent.get(agentId)?.caps ?? null;
    let added: ChatAttachment[] = [];
    let rejected: Rejection[] = [];
    onAttachmentsPatch(key, (chips) => {
      const result = addChips(chips, incoming, hostCaps);
      added = result.added;
      rejected = result.rejected;
      return result.chips;
    });
    const kept = new Set(added.map((c) => c.id));
    for (const chip of incoming) {
      if (!isReferenceChip(chip) && !kept.has(chip.id)) void discardAttachment(chip.id);
    }
    if (hostCaps) {
      for (const chip of added) {
        if (needsUpload(chip, agentId, hostCaps)) void startUpload(key, agentId, chip);
      }
    }
    reportFor(key, rejectionSummary([...problems, ...rejected]));
  }

  /** Turn what Rust staged into chips of the session. */
  function addStaged(
    key: string,
    agentId: string,
    outcome: Pick<StageOutcome, 'attachments' | 'folders' | 'errors'>,
    source: string,
  ) {
    const incoming = outcome.attachments.map((staged) => ({ ...chipFromStaged(staged), source }));
    const problems: Rejection[] = outcome.errors.map((e) => ({ name: e.name, message: e.message }));
    const local = capsByAgent.get(agentId)?.caps.local ?? false;
    for (const folder of outcome.folders) {
      // A folder is never copied: the agent is pointed at it, which needs it on the same computer.
      if (local) incoming.push(chipFromHostPath(folder, true, source));
      else {
        const name = folder.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? folder;
        problems.push({
          name,
          message: `"${name}" is a folder. Folders can be added from the session's project, not uploaded.`,
        });
      }
    }
    addToSession(key, agentId, incoming, problems);
  }

  async function attachPaths(paths: string[], source: string) {
    if (paths.length === 0) return;
    const key = viewKey;
    const agentId = session.agentId;
    attachBusy += 1;
    try {
      addStaged(key, agentId, await stagePaths(paths, source), source);
    } catch (err) {
      reportFor(key, errorText(err));
    } finally {
      attachBusy -= 1;
    }
  }

  /** Attach files of the browser's device: picked, pasted or dropped on the page. */
  async function attachDeviceFiles(files: File[], source: string) {
    if (files.length === 0) return;
    const key = viewKey;
    const agentId = session.agentId;
    attachBusy += 1;
    try {
      addStaged(key, agentId, await uploadDeviceFiles(files, source), source);
    } catch (err) {
      reportFor(key, errorText(err));
    } finally {
      attachBusy -= 1;
    }
  }

  function handleDeviceFilesPicked(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    const source = input.accept ? 'photos' : 'upload';
    // Cleared so picking the same file again is a change.
    input.value = '';
    composerError = null;
    void attachDeviceFiles(files, source);
  }

  const dragHasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');

  function handleDeviceDrop(e: DragEvent) {
    if (!inBrowser || !dragHasFiles(e)) return;
    e.preventDefault();
    deviceDropDepth = 0;
    composerError = null;
    void attachDeviceFiles(Array.from(e.dataTransfer?.files ?? []), 'drop');
  }

  async function attachFromDialog(imagesOnly: boolean) {
    if (inBrowser) {
      // The browser's own picker: on a phone it offers the camera, the gallery and files.
      if (!deviceFileInput) return;
      deviceFileInput.accept = imagesOnly ? 'image/*' : '';
      deviceFileInput.click();
      return;
    }
    const key = viewKey;
    try {
      const paths = await pickFiles(imagesOnly);
      if (key !== viewKey) return;
      await attachPaths(paths, imagesOnly ? 'photos' : 'upload');
    } catch (err) {
      reportFor(key, errorText(err));
    } finally {
      composerField?.focus();
    }
  }

  async function attachText(text: string, source: string) {
    const key = viewKey;
    const agentId = session.agentId;
    if (new Blob([text]).size > MAX_PASTE_BYTES) {
      composerError = `The text is too large to attach (over ${formatBytes(MAX_PASTE_BYTES)}). Save it as a file and attach the file.`;
      return;
    }
    attachBusy += 1;
    try {
      const staged = await stageText(pastedTextName(), text, source);
      addStaged(key, agentId, { attachments: [staged], folders: [], errors: [] }, source);
    } catch (err) {
      reportFor(key, errorText(err));
    } finally {
      attachBusy -= 1;
    }
  }

  // A list command can fire several input events before restoring the intended caret.
  // Coalesce native input events and let the list handler finish its own edit.
  let revealFrame: number | undefined;
  function cancelReveal() {
    if (revealFrame !== undefined) cancelAnimationFrame(revealFrame);
    revealFrame = undefined;
  }
  onDestroy(cancelReveal);

  function requestReveal() {
    if (revealFrame !== undefined) return;
    const key = viewKey;
    revealFrame = requestAnimationFrame(() => {
      revealFrame = undefined;
      if (key === viewKey && document.activeElement === composerField) {
        if (inline && mentionEl) revealDraftCaret(mentionEl);
        else if (textareaEl) revealComposerLine(textareaEl);
      }
    });
  }

  async function restoreCaret(pos: number) {
    const key = viewKey;
    await tick();
    if (!composerField || key !== viewKey) return;
    composerField.focus({ preventScroll: true });
    if (inline && mentionEl) placeDraftCaret(mentionEl, pos);
    else textareaEl?.setSelectionRange(pos, pos);
    requestReveal();
  }

  function insertAtCaret(text: string) {
    const { start, end } = composerSelection();
    onDraftChange(`${draft.slice(0, start)}${text}${draft.slice(end)}`);
    caret = start + text.length;
    void restoreCaret(caret);
  }

  /** Attach what the system clipboard holds: copied files, a picture, or text. */
  async function attachFromClipboard() {
    if (inBrowser) {
      // The clipboard Rust could read is the server's, not this device's.
      reportFor(viewKey, 'Paste into the message box to attach from this device.');
      return;
    }
    const key = viewKey;
    const agentId = session.agentId;
    attachBusy += 1;
    try {
      const found = await readClipboard(clipboardImageName());
      if (found.kind === 'files' || found.kind === 'image') {
        addStaged(key, agentId, found, 'clipboard');
      } else if (found.kind === 'text' && found.text) {
        if (isLongPaste(found.text)) await attachText(found.text, 'paste');
        else if (key === viewKey) insertAtCaret(found.text);
      } else {
        reportFor(key, 'The clipboard holds nothing that can be attached.');
      }
    } catch (err) {
      reportFor(key, errorText(err));
    } finally {
      attachBusy -= 1;
      composerField?.focus();
    }
  }

  async function takeScreenshot(target: CaptureTarget) {
    const key = viewKey;
    const agentId = session.agentId;
    attachBusy += 1;
    try {
      const staged = await captureTarget(target, screenshotName());
      addStaged(key, agentId, { attachments: [staged], folders: [], errors: [] }, 'screenshot');
    } catch (err) {
      reportFor(key, errorText(err));
    } finally {
      attachBusy -= 1;
      composerField?.focus();
    }
  }

  function attachProjectEntries(entries: ProjectEntry[]) {
    addToSession(
      viewKey,
      session.agentId,
      entries.map((entry) => chipFromHostPath(entry.hostPath, entry.kind === 'folder', 'project', entry.size)),
    );
    composerField?.focus();
  }

  /** Start an `@` mention at the caret; the file list opens as for a typed `@`. */
  function startMention() {
    const { start } = composerSelection();
    const needsSpace = start > 0 && !/[\s([{]/.test(draft[start - 1]);
    mentionDismissedAt = null;
    insertAtCaret(needsSpace ? ' @' : '@');
  }

  function handleAttachAction(id: AttachActionId) {
    composerError = null;
    switch (id) {
      case 'files':
        void attachFromDialog(false);
        return;
      case 'images':
        void attachFromDialog(true);
        return;
      case 'project':
        projectPickerOpen = true;
        return;
      case 'clipboard':
        void attachFromClipboard();
        return;
      case 'screenshot':
        screenshotPickerOpen = true;
        return;
      case 'mention':
        startMention();
        return;
      case 'url':
        urlDialogOpen = true;
        return;
    }
  }

  // Right-click menus of the transcript and the composer (`contextMenus/chat.ts`).
  const revealBase = $derived.by(() => {
    if (sessionFolder) return sessionFolder;
    const name = session.projectName?.trim().toLowerCase();
    if (!name) return null;
    const matches = projects.filter((project) => project.name.trim().toLowerCase() === name);
    return matches.length === 1 ? matches[0].path.trim() || null : null;
  });
  const chatMenuActions = (): ChatMenuActions => ({
    files: {
      agentId: session.agentId,
      hostId: session.hostId,
      local: sessionAgent?.hostId === session.hostId && isLocalBaseUrl(sessionHost?.baseUrl),
      base: revealBase,
      openFolder: fileExplorerBackend.openFolder,
    },
    quote: (text) => {
      composerError = null;
      const next = appendBlockToDraft(draft, quoteMarkdown(text));
      onDraftChange(next);
      caret = next.length;
      void restoreCaret(next.length);
    },
    askInNewSession: onAskInNewSession ? (text) => onAskInNewSession(`${quoteMarkdown(text)}\n\n`) : null,
    report: (message) => (composerError = message),
    paste: () => {
      composerError = null;
      return attachFromClipboard();
    },
    attach: () =>
      attachMenuEntries
        .filter((entry) => entry.id === 'files' || entry.id === 'screenshot')
        .map((entry) => ({
          id: `attach-${entry.id}`,
          label: entry.label,
          icon: entry.icon,
          shortcut: entry.hint ?? undefined,
          disabled: entry.disabled,
          title: entry.reason ?? undefined,
          run: () => handleAttachAction(entry.id),
        })),
    sendToTerminal: onSendToTerminal,
    saveRequest: onSavedRequestsChange
      ? { projectName: chatProject?.name ?? null, save: saveRequest }
      : null,
    saveAsFile: canSaveFiles()
      ? async (code, language) => {
          composerError = null;
          await saveTextAsFile(codeFileName(language), code);
        }
      : null,
    model: modelButtonMenu,
  });

  // --- Saved requests and ideas ----------------------------------------------------------------

  /** The project a request of this chat is saved for, and whose requests a new chat offers. */
  const chatProject = $derived(requestProject(session, projects, agents));
  const offeredRequests = $derived(requestsForProject(savedRequests, chatProject, projects));
  /** Says where a request went: nothing in the chat it was saved from shows it. */
  let requestNotice = $state<string | null>(null);
  let requestNoticeTimer: ReturnType<typeof setTimeout> | undefined;
  onDestroy(() => clearTimeout(requestNoticeTimer));
  /** The last text a click put in the box; still there unedited, the next one replaces it. */
  let lastFill: Fill | null = null;

  async function changeRequests(update: (all: readonly SavedRequest[]) => SavedRequest[]): Promise<boolean> {
    const key = viewKey;
    try {
      await onSavedRequestsChange?.(update);
      return true;
    } catch (err) {
      reportFor(key, `Could not save the request: ${errorText(err)}`);
      return false;
    }
  }

  async function saveRequest(text: string, scope: 'project' | 'every') {
    composerError = null;
    const key = viewKey;
    const target = scope === 'project' ? chatProject : null;
    const where = target ? target.name : 'every project';
    const known = hasRequest(savedRequests, text, target?.path ?? null);
    if (!known && !(await changeRequests((all) => addRequest(all, text, target?.path ?? null)))) return;
    if (key !== viewKey) return;
    requestNotice = `${known ? 'Already saved' : 'Saved'} for ${where}. A new chat ${target ? 'there ' : ''}shows it under the message box.`;
    clearTimeout(requestNoticeTimer);
    requestNoticeTimer = setTimeout(() => (requestNotice = null), 6000);
  }

  /** Put a saved request or an idea in the message box. It is never sent from here. */
  function fillComposer(text: string) {
    composerError = null;
    lastFill = filledDraft(draft, lastFill, text);
    const next = lastFill.draft;
    onDraftChange(next);
    caret = next.length;
    void restoreCaret(next.length);
  }

  /** What a right-click on the model button offers; the same handlers as the picker's rows. */
  function modelButtonMenu() {
    const model = activeRun?.servedModel ?? session.model ?? null;
    const provider =
      activeRun?.servedProvider ??
      session.provider ??
      (model && model === modelOptions?.model ? (modelOptions.provider ?? null) : null);
    const current = model && provider ? { provider, model } : null;
    const setDefault = onSetAgentDefaultModel;
    return modelMenuItems(
      {
        current,
        modelName: composerModelName,
        agentName: session.agentName,
        isFavorite: current ? isFavorite(favoriteModels, current.provider, current.model) : false,
        isAgentDefault: sameModel(current, agentDefaultModel),
        busy: savingModel,
      },
      {
        switchModel: () => (modelPickerOpen = true),
        setAgentDefault: setDefault
          ? async (picked) => {
              modelError = null;
              try {
                await setDefault(picked);
              } catch (err) {
                composerError = `Could not save the default model: ${err instanceof Error ? err.message : String(err)}`;
              }
            }
          : null,
        toggleFavorite: (picked) => handleToggleFavorite(picked),
      },
    );
  }
  $effect(() => untrack(() => registerChatMenus(chatMenuActions)));

  function attachPage(url: string) {
    addToSession(viewKey, session.agentId, [chipFromUrl(url)]);
    composerField?.focus();
  }

  function removeAttachment(chip: ChatAttachment) {
    onAttachmentsPatch(viewKey, (chips) => removeChip(chips, chip.id));
    if (!isReferenceChip(chip)) void discardAttachment(chip.id);
    composerField?.focus();
  }

  function previewChip(chip: ChatAttachment) {
    const where = chip.hostPath ?? chip.localPath;
    previewSubject = {
      title: chip.name,
      details: [
        [
          chip.kind === 'url' ? 'Web page' : chip.kind === 'path' ? (chip.isDir ? 'Folder' : 'Project file') : chip.mimeType,
          formatBytes(chip.size),
        ]
          .filter(Boolean)
          .join(' · '),
        ...(where ? [where] : []),
        ...(chip.error ? [chip.error] : []),
      ].filter(Boolean),
      load: async () => {
        if (isReferenceChip(chip)) return { kind: 'none' };
        const found = await previewAttachment(chip.id);
        if (found.kind === 'image') return { kind: 'image', url: found.data_url };
        return found;
      },
    };
  }

  function previewSentFile(file: SentFile) {
    previewSubject = {
      title: file.name,
      details: [file.detail, file.path].filter((line): line is string => Boolean(line)),
      load: async () =>
        file.content !== null ? { kind: 'text', text: file.content, truncated: false } : { kind: 'none' },
    };
  }

  function pictureSource(picture: SentPicture): string | null {
    return picture.thumbnail ?? (picture.path ? (storedThumbs[picture.path] ?? null) : null);
  }

  function previewSentPicture(picture: SentPicture) {
    const shown = pictureSource(picture);
    previewSubject = {
      fullscreen: true,
      title: picture.name ?? 'Picture',
      details: picture.path ? [picture.path] : [],
      load: async () => {
        const larger = picture.hash ? await getSentImagePreview(picture.hash).catch(() => null) : null;
        const url = larger ?? shown;
        return url ? { kind: 'image', url } : { kind: 'none' };
      },
    };
  }

  // Files dropped on the chat arrive from the app shell with their paths.
  let lastDropSeq = 0;
  $effect(() => {
    const drop = droppedFiles;
    if (!drop || drop.seq === lastDropSeq) return;
    lastDropSeq = drop.seq;
    untrack(() => {
      composerError = null;
      void attachPaths(drop.paths, 'drop');
    });
  });

  // A request made before this chat was on screen is not replayed into it.
  let lastRailAttachSeq = untrack(() => railAttachments?.seq ?? 0);
  $effect(() => {
    const request = railAttachments;
    if (!request || request.seq === lastRailAttachSeq) return;
    lastRailAttachSeq = request.seq;
    untrack(() => {
      if (request.key !== viewKey) return;
      composerError = null;
      attachProjectEntries(request.files);
    });
  });

  // --- @ mentions of project files -----------------------------------------------------------

  const MENTION_LIMIT = 30;
  let caret = $state(0);
  let mentionItems = $state<ProjectEntry[]>([]);
  let mentionLoading = $state(false);
  let mentionMessage = $state<string | null>(null);
  let mentionIndex = $state(0);
  /** Position of the `@` whose list was closed with Esc; it stays closed until another is typed. */
  let mentionDismissedAt = $state<number | null>(null);
  let delegationRouting = $state<DelegationRoutingResponse | null>(null);
  let enablingModelRouting = $state(false);
  let routingEnabledMidSession = $state(false);
  let applyingModelRoutingNow = $state(false);

  $effect(() => {
    const _sid = session.id;
    routingEnabledMidSession = false;
  });

  $effect(() => {
    const hostId = currentHostId;
    const agentId = currentAgentId;
    const rev = agentMetaRevision;
    const key = agentCacheKey(hostId, agentId);
    const cached = routingByAgent.get(key);
    if (cached) {
      delegationRouting = cached;
      return;
    }
    let cancelled = false;
    getDelegationRouting(agentId)
      .then((res) => {
        if (untrack(() => agentMetaRevision) === rev) routingByAgent.set(key, res);
        if (!cancelled) delegationRouting = res;
      })
      .catch(() => {
        if (!cancelled) delegationRouting = null;
      });
    return () => {
      cancelled = true;
    };
  });

  /** What a sent `@model:` token may name here: the tokens the composer offers. */
  const sentMentionTargets = $derived(knownMentionTargets(modelOptions, delegationRouting));

  async function enableIrisModelRouting() {
    if (enablingModelRouting) return;
    enablingModelRouting = true;
    composerError = null;
    try {
      await setDelegationBackend(session.agentId, 'iris_models');
      const refreshed = await getDelegationRouting(session.agentId);
      routingByAgent.set(agentCacheKey(session.hostId, session.agentId), refreshed);
      delegationRouting = refreshed;
      if (turns.length > 0) {
        routingEnabledMidSession = true;
      }
    } catch (err) {
      composerError = err instanceof Error ? err.message : String(err);
    } finally {
      enablingModelRouting = false;
    }
  }

  async function applyModelRoutingToCurrentChat() {
    if (applyingModelRoutingNow || isRunning) return;
    applyingModelRoutingNow = true;
    composerError = null;
    transcriptCache.deleteSession(session.hostId, session.agentId, session.id);
    try {
      await onSend('/delegation iris_models --now', []);
      routingEnabledMidSession = false;
    } catch (err) {
      composerError = err instanceof Error ? err.message : String(err);
    } finally {
      applyingModelRoutingNow = false;
    }
  }

  const draftParts = $derived(splitModelMentions(draft, sentMentionTargets));
  const mentionQuery = $derived.by(() => {
    const query = !showSlashPalette ? mentionQueryAt(draft, caret) : null;
    // A pasted pill or a pill whose trailing space was deleted is already complete.
    // Enter beside it must still send the message.
    if (query) {
      let offset = 0;
      for (const part of draftParts) {
        offset += part.text.length;
        if (offset === caret && part.kind === 'mention') return null;
        if (offset >= caret) break;
      }
    }
    return query;
  });
  const mentionScope = $derived(mentionQuery ? mentionScopeAt(draft, caret) : 'any');
  const mentionModels = $derived<ModelMentionCandidate[]>(
    mentionQuery && mentionScope !== 'file'
      ? filterModelMentionCandidates(modelOptions, mentionQuery.query, delegationRouting, 8)
      : [],
  );
  const canSearchProjectFiles = $derived(Boolean(caps?.projectFiles && sessionFolder && mentionScope !== 'model'));
  const showMentionPalette = $derived(
    mentionQuery !== null &&
      mentionQuery.start !== mentionDismissedAt &&
      (mentionModels.length > 0 || canSearchProjectFiles || mentionScope === 'model'),
  );
  const mentionTotalCount = $derived(mentionModels.length + mentionItems.length);
  // Read with the targets the sent message is read with, so a route known by its name alone
  // is a chip in the draft exactly when it will be a pill once sent.
  const draftModelMentions = $derived(extractModelMentions(draft, sentMentionTargets));
  const draftModelMentionCount = $derived(draftModelMentions.length);

  // A textarea cannot host inline elements. Keep it for ordinary drafts and
  // transfer focus and the user's resize when a recognised mention appears.
  $effect(() => {
    const plain = textareaEl;
    const rich = mentionEl;
    if (!plain || !rich || composing) return;
    const parts = draftParts;
    const show = parts.some((part) => part.kind === 'mention');
    untrack(() => {
      const previous = inline ? rich : plain;
      const focused = document.activeElement === previous;
      const pos = focused ? composerSelection().start : 0;
      const changed = show && renderer.sync(rich, draft, parts);
      if (inline !== show) {
        const next = show ? rich : plain;
        next.hidden = false;
        previous.hidden = true;
        inline = show;
        if (!show) {
          renderer.clear();
          rich.replaceChildren();
        }
        syncComposerHeight(next, { forceMeasure: true });
      } else if (!changed) return;
      else {
        syncComposerHeight(show ? rich : plain);
      }
      if (focused) {
        // An explicit insertion restores its own new offset after this render.
        const offset = Math.min(pos, draft.length);
        (show ? rich : plain).focus({ preventScroll: true });
        if (show) placeDraftCaret(rich, offset);
        else plain.setSelectionRange(offset, offset);
        requestReveal();
      }
    });
  });

  // Recompute composer bounds whenever the session, editor mode, manual drag floor,
  // or cards stacked above the composer change (never runs on ordinary keystrokes).
  $effect(() => {
    void viewKey;
    void inline;
    void composerManualFloor;
    void attachments.length;
    void draftModelMentionCount;
    void activeRun?.pendingApproval;
    void externalApproval;
    void expiredApprovalCard;
    void openQuestion;
    void composerError;
    void requestNotice;
    void newChat;
    void oneLine;
    void visionNote;
    void steerChipsNotice;
    void held;
    void needsAutoFork;
    untrack(() => {
      invalidateComposerGeom();
      syncComposerHeight(activeComposerEditor(), { forceMeasure: true });
    });
  });

  // Sync height on programmatic draft changes (session switch, send clear, autocomplete),
  // skipping the duplicate pass when oninput already synced the same draft.
  $effect(() => {
    const nextDraft = draft;
    untrack(() => {
      const editor = activeComposerEditor();
      if (editor && editor === lastSyncedEditor && nextDraft === lastSyncedDraft) return;
      syncComposerHeight(editor);
    });
  });

  // Measure floating palette max-height only while a palette is actually open.
  $effect(() => {
    const open = showMentionPalette || showSlashPalette;
    void newChat;
    if (!open) return;
    untrack(() => {
      syncPaletteMaxHeight();
    });
  });

  // Re-clamp and re-measure when the workspace height or composer width changes (window
  // resize, sidebar/rail toggle, or line reflow).
  $effect(() => {
    const workspace = workspaceEl;
    const composer = composerEl;
    if (!workspace || !composer) return;
    let lastWorkspaceHeight = workspace.clientHeight;
    let lastComposerWidth = composer.clientWidth;
    const handleResize = () => {
      const nextWorkspaceHeight = workspace.clientHeight;
      const nextComposerWidth = composer.clientWidth;
      if (nextWorkspaceHeight === lastWorkspaceHeight && nextComposerWidth === lastComposerWidth) return;
      lastWorkspaceHeight = nextWorkspaceHeight;
      lastComposerWidth = nextComposerWidth;
      invalidateComposerGeom();
      syncComposerHeight(activeComposerEditor(), { forceMeasure: true });
    };
    const handleWindowResize = () => {
      invalidateComposerGeom();
      syncComposerHeight(activeComposerEditor(), { forceMeasure: true });
    };
    window.addEventListener('resize', handleWindowResize);
    if (typeof ResizeObserver === 'undefined') {
      return () => window.removeEventListener('resize', handleWindowResize);
    }
    const observer = new ResizeObserver(handleResize);
    observer.observe(workspace);
    observer.observe(composer);
    return () => {
      window.removeEventListener('resize', handleWindowResize);
      observer.disconnect();
    };
  });

  $effect(() => {
    const query = mentionQuery?.query ?? null;
    const folder = sessionFolder;
    const agentId = shownAgentId;
    if (query === null || !folder || !showMentionPalette || !canSearchProjectFiles) {
      mentionItems = [];
      mentionLoading = false;
      mentionMessage = null;
      return;
    }
    let cancelled = false;
    mentionLoading = true;
    const timer = setTimeout(() => {
      searchProjectFiles(agentId, folder, query, MENTION_LIMIT)
        .then((outcome) => {
          if (cancelled) return;
          mentionItems = outcome.status === 'ok' ? outcome.entries : [];
          mentionMessage =
            outcome.status === 'ok' ? null : (outcome.message ?? 'The project folder could not be searched.');
          mentionIndex = 0;
        })
        .catch((err) => {
          if (cancelled) return;
          mentionItems = [];
          mentionMessage = errorText(err);
        })
        .finally(() => {
          if (!cancelled) mentionLoading = false;
        });
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  });

  function trackCaret() {
    caret = composerSelection().start;
  }

  function applyMention(item: ProjectEntry) {
    if (!mentionQuery) return;
    const mention = formatMention(item.kind === 'folder' ? 'folder' : 'file', item.path);
    const next = insertMention(draft, mentionQuery, caret, mention);
    onDraftChange(next.text);
    caret = next.caret;
    void restoreCaret(caret);
  }

  function applyModelMention(candidate: ModelMentionCandidate) {
    if (!mentionQuery) return;
    const next = insertMention(draft, mentionQuery, caret, candidate.token);
    onDraftChange(next.text);
    caret = next.caret;
    void restoreCaret(caret);
  }

  function acceptMentionAt(index: number) {
    if (index < mentionModels.length) {
      const picked = mentionModels[index];
      if (picked) applyModelMention(picked);
      return;
    }
    const fileItem = mentionItems[index - mentionModels.length];
    if (fileItem) applyMention(fileItem);
  }

  function handleWindowKeydown(e: KeyboardEvent) {
    if (e.defaultPrevented) return;
    if (hiddenTurnCount > 0) {
      const target = e.target;
      const inEditable =
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      const inTranscript = target instanceof Node && Boolean(transcriptEl?.contains(target));
      const hasModal = Boolean(document.querySelector('[aria-modal="true"]'));
      const action = transcriptKeyFlushAction(e, { inEditable, inTranscript, hasModal });
      if (action === 'flush') {
        flushTurnWindow();
      } else if (
        action === 'chunk' &&
        transcriptEl &&
        transcriptEl.scrollTop <= Math.max(EARLY_MOUNT_THRESHOLD_PX, transcriptEl.clientHeight * 2)
      ) {
        mountOlderTurnChunk();
      }
    }
    const openMenu = matchesShortcut(e, 'composer.openAttachMenu');
    // In a browser the screen Iris could capture is the server's.
    const screenshot = !openMenu && !inBrowser && matchesShortcut(e, 'composer.screenshot');
    if (!openMenu && !screenshot) return;
    // A dialog owns the keyboard while it is open.
    if (document.querySelector('[aria-modal="true"]')) return;
    e.preventDefault();
    if (openMenu) attachMenuOpen = !attachMenuOpen;
    else {
      attachMenuOpen = false;
      screenshotPickerOpen = true;
    }
  }

  $effect(() => {
    if (slashIndex >= slashItems.length) {
      slashIndex = 0;
    }
  });

  // Clear transient composer/model UI errors whenever switching to another session
  let lastSessionKey = $state<string | null>(null);
  $effect(() => {
    const key = `${session.agentId}:${session.id}`;
    if (lastSessionKey !== null && lastSessionKey !== key) {
      composerError = null;
      requestNotice = null;
      modelError = null;
      modelPickerOpen = false;
      attachMenuOpen = false;
      projectPickerOpen = false;
      screenshotPickerOpen = false;
      urlDialogOpen = false;
      previewSubject = null;
      mentionDismissedAt = null;
      foldChoices = {};
      expandedItems = {};
    }
    lastSessionKey = key;
  });

  // Plain like `shownAgentId`: the history is fetched for a chat, not for each stream event.
  const historyLocalOnly = $derived(Boolean(session.localOnly));
  let forkRevision = $state<string | null>(null);
  let forkError = $state<string | null>(null);
  let forking = $state(false);
  let retryFork: { key: string; requestId: string } | null = null;

  function forkReason(boundary: SavedBoundary): string | null {
    if (loadingHistory || historyError) return 'Wait for the transcript to load or reload it from the session menu.';
    if (sending || isRunning || externalApproval || session.status === 'running' || session.status === 'needs_approval') {
      return 'Wait for this turn to finish before forking from a message.';
    }
    if (forkRevision === 'lineage' || (boundary.sessionId && boundary.sessionId !== session.id)) {
      return 'Fork from here is unavailable across continued transcripts. Use /fork for the entire chat.';
    }
    if (!boundary.messageId) return 'This message has no stable saved ID. Reload the transcript and try again.';
    // `gateway`: over the session connection the gateway checks the message itself.
    if (!forkRevision || !/^(gateway|[0-9a-f]{64})$/.test(forkRevision)) {
      return 'Fork from here needs a compatible Iris gateway bridge. Use /fork for the entire chat.';
    }
    return null;
  }

  async function forkHere(boundary: SavedBoundary) {
    if (!onForkMessage || forking || session.localOnly) return;
    forkError = forkReason(boundary);
    if (forkError || !boundary.messageId || !forkRevision) return;
    const origin = viewKey;
    const key = JSON.stringify([origin, forkRevision, boundary.messageId]);
    forking = true;
    try {
      // Retrying an ambiguous network failure asks for the same child.
      if (retryFork?.key !== key) {
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        retryFork = { key, requestId: Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('') };
      }
      await onForkMessage(session, boundary.messageId, forkRevision, retryFork.requestId);
      retryFork = null;
    } catch (err) {
      if (origin === viewKey) forkError = err instanceof Error ? err.message : String(err);
    } finally {
      forking = false;
    }
  }

  const HISTORY_PAGE_SIZE = 200;
  /** The largest page a gateway serves, for reading back to a found message. */
  const SEEK_PAGE_SIZE = 500;
  const TOP_LOAD_THRESHOLD_PX = 160;
  const MAX_INITIAL_AUTO_FILL_PAGES = 2;

  interface HistoryPageResponse {
    data?: PersistedMessage[];
    messages?: PersistedMessage[];
    session_id?: string;
    forkRevision?: string;
    next_cursor?: string | null;
    pagination?: { has_more?: boolean; next_cursor?: string | null };
  }

  function parseHistoryPage(res: unknown): {
    items: PersistedMessage[];
    nextCursor: string | null;
    hasMore: boolean;
    sessionId?: string;
    forkRevision?: string;
  } {
    if (Array.isArray(res)) {
      return { items: res as PersistedMessage[], nextCursor: null, hasMore: false };
    }
    const raw = (res ?? {}) as HistoryPageResponse;
    const items = raw.data ?? raw.messages ?? [];
    const rawCursor = raw.pagination?.next_cursor ?? raw.next_cursor ?? null;
    const nextCursor =
      typeof rawCursor === 'string' && rawCursor.trim().length > 0 ? rawCursor : null;
    const hasMore = nextCursor !== null && (raw.pagination?.has_more ?? true);
    return {
      items,
      nextCursor,
      hasMore,
      sessionId: raw.session_id,
      forkRevision: raw.forkRevision,
    };
  }

  function firstNumericId(list: PersistedMessage[]): number | null {
    for (const m of list) {
      if (typeof m.id === 'number') return m.id;
    }
    return null;
  }

  function lastNumericId(list: PersistedMessage[]): number | null {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (typeof list[i].id === 'number') return list[i].id as number;
    }
    return null;
  }

  /** `until`: read on, page after page, to the one it accepts, and show them all at once. */
  async function loadOlderHistory(
    options: { keepBottom?: boolean; until?: (page: PersistedMessage[]) => boolean } = {},
  ): Promise<boolean> {
    const cursor = nextHistoryCursor;
    const aid = shownAgentId;
    const sid = shownSessionId;
    const loadKey = `${aid}:${sid}`;
    if (
      !cursor ||
      !hasMoreHistory ||
      loadingOlderHistory ||
      loadingHistory ||
      historyLocalOnly ||
      (!options.until && hiddenTurnCount > 0)
    ) {
      return false;
    }
    const seq = ++olderLoadSeq;
    const fetchEpoch = transcriptCache.epoch;
    loadingOlderHistory = true;
    olderHistoryError = null;
    try {
      const size = options.until ? SEEK_PAGE_SIZE : HISTORY_PAGE_SIZE;
      const read = async (from: string) =>
        parseHistoryPage(await getSessionMessages(aid, sid, size, undefined, from));
      let page = await read(cursor);
      if (seq !== olderLoadSeq || loadedSessionKey !== loadKey) return false;
      const passed = new Set([cursor]);
      let latest = page.items;
      while (
        options.until &&
        !options.until(latest) &&
        page.hasMore &&
        page.nextCursor &&
        !passed.has(page.nextCursor)
      ) {
        passed.add(page.nextCursor);
        const older = await read(page.nextCursor);
        if (seq !== olderLoadSeq || loadedSessionKey !== loadKey) return false;
        latest = older.items;
        page = { ...older, items: [...latest, ...page.items] };
      }
      const existingIds = new Set(
        messages.map((m) => m.id).filter((id): id is number => typeof id === 'number'),
      );
      const older = page.items.filter(
        (m) => typeof m.id !== 'number' || !existingIds.has(m.id),
      );
      const prevScrollHeight = transcriptEl?.scrollHeight ?? 0;
      const prevScrollTop = transcriptEl?.scrollTop ?? 0;
      if (older.length > 0) {
        if (!options.keepBottom) pinnedToBottom = false;
        messages = [...older, ...messages];
        olderPagesLoaded = true;
      }
      const nextCursor = page.nextCursor && !passed.has(page.nextCursor) ? page.nextCursor : null;
      nextHistoryCursor = nextCursor;
      hasMoreHistory = nextCursor !== null && page.hasMore && older.length > 0;
      if (older.length > 0) {
        if (!isSessionLiveForCache()) {
          const fp = currentFingerprint(untrack(() => currentHostId), aid, sid, untrack(() => historyVersion));
          const existing = transcriptCache.get(fp);
          if (existing) {
            transcriptCache.set(
              existing.fingerprint,
              {
                items: messages,
                nextCursor: nextHistoryCursor,
                hasMore: hasMoreHistory,
                olderPagesLoaded,
                forkRevision,
                loadedAtMs: historyLoadedAtMs ?? existing.loadedAtMs,
              },
              fetchEpoch,
            );
          }
        }
        onOlderHistoryLoaded?.({
          sessionKey: loadKey,
          messages,
          hasMore: hasMoreHistory,
          nextCursor: nextHistoryCursor,
        });
      }
      await tick();
      if (seq !== olderLoadSeq || loadedSessionKey !== loadKey) return false;
      if (transcriptEl) {
        if (options.keepBottom) {
          transcriptEl.scrollTop = transcriptEl.scrollHeight;
        } else {
          const delta = transcriptEl.scrollHeight - prevScrollHeight;
          if (delta > 0) {
            transcriptEl.scrollTop = prevScrollTop + delta;
          }
        }
      }
      return older.length > 0;
    } catch (err) {
      if (seq === olderLoadSeq && loadedSessionKey === loadKey) {
        olderHistoryError = err instanceof Error ? err.message : String(err);
      }
      return false;
    } finally {
      if (seq === olderLoadSeq) {
        loadingOlderHistory = false;
      }
    }
  }

  async function fillViewportWithOlderHistory(loadKey: string, maxPages: number) {
    for (let i = 0; i < maxPages; i += 1) {
      if (
        loadedSessionKey !== loadKey ||
        hiddenTurnCount > 0 ||
        !hasMoreHistory ||
        !transcriptEl ||
        transcriptEl.clientHeight <= 0 ||
        transcriptEl.scrollHeight > transcriptEl.clientHeight + 40
      ) {
        break;
      }
      const loaded = await loadOlderHistory({ keepBottom: pinnedToBottom });
      if (!loaded) break;
    }
  }

  const transcriptCache = new TranscriptCache();

  function currentFingerprint(
    hostId: string,
    agentId: string,
    sessionId: string,
    version: number,
  ): TranscriptFingerprint {
    return untrack(() => ({
      hostId,
      agentId,
      sessionId,
      updatedAt: session.updatedAt,
      messageCount: session.messageCount,
      preview: session.preview,
      historyVersion: version,
    }));
  }

  function isSessionLiveForCache(): boolean {
    return untrack(
      () =>
        sending ||
        isRunning ||
        activeRun !== null ||
        externalApproval !== null ||
        session.status === 'running' ||
        session.status === 'needs_approval',
    );
  }

  // Invalidate cached transcripts and agent metadata on reconnects, push mutations, config changes,
  // or returning to a backgrounded tab so stale history is never served.
  $effect(() => {
    let disposed = false;
    const unlisteners: Array<() => void> = [];
    const stopMissed = onEventsMissed(() => {
      transcriptCache.clear();
      invalidateAgentCaches();
    });
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        transcriptCache.clear();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    const register = (promise: Promise<() => void>) => {
      void promise
        .then((stop) => {
          if (disposed) stop();
          else unlisteners.push(stop);
        })
        .catch(() => {});
    };
    if (hasBackendRuntime()) {
      register(
        listenEvent<GatewayPushEvent>('iris://sessions-changed', ({ payload }) => {
          if (payload?.type === 'host.reconnected') {
            if (payload.hostId) {
              transcriptCache.deleteByHost(payload.hostId);
              invalidateAgentCaches(payload.hostId);
            } else {
              transcriptCache.clear();
              invalidateAgentCaches();
            }
            return;
          }
          if (payload?.sessionId && payload?.hostId) {
            transcriptCache.deleteBySessionId(payload.hostId, payload.sessionId);
          } else if (payload?.hostId) {
            transcriptCache.deleteByHost(payload.hostId);
          } else {
            transcriptCache.clear();
          }
        }),
      );
      register(
        listenEvent<GatewayPushEvent>('iris://host-link-ready', ({ payload }) => {
          if (payload?.hostId) {
            transcriptCache.deleteByHost(payload.hostId);
            invalidateAgentCaches(payload.hostId);
          } else {
            transcriptCache.clear();
            invalidateAgentCaches();
          }
        }),
      );
      register(
        listenEvent('iris://config-changed', () => {
          transcriptCache.clear();
          invalidateAgentCaches();
        }),
      );
    }
    return () => {
      disposed = true;
      stopMissed();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      for (const stop of unlisteners) stop();
    };
  });

  // Purge any cached snapshot immediately if the open session starts running or needs approval.
  $effect(() => {
    if (
      sending ||
      isRunning ||
      activeRun !== null ||
      externalApproval !== null ||
      session.status === 'running' ||
      session.status === 'needs_approval'
    ) {
      transcriptCache.deleteSession(session.hostId, session.agentId, session.id);
    }
  });

  // Load persisted messages whenever session or historyVersion changes
  $effect(() => {
    const hid = currentHostId;
    const aid = shownAgentId;
    const sid = shownSessionId;
    const _ver = historyVersion;
    const loadKey = `${aid}:${sid}`;
    const isSameSessionReload = loadedSessionKey === loadKey;
    forkError = null;
    forkRevision = null;
    // A fork asked for after a reload is a new one, not a retry.
    retryFork = null;
    // A new session that has not been created on the gateway yet has no history to load.
    if (historyLocalOnly) {
      messages = [];
      loadedSessionKey = null;
      nextHistoryCursor = null;
      hasMoreHistory = false;
      loadingOlderHistory = false;
      olderHistoryError = null;
      olderPagesLoaded = false;
      olderLoadSeq += 1;
      loadingHistory = false;
      historyError = null;
      return;
    }
    const fp = currentFingerprint(hid, aid, sid, _ver);
    const sessionLive = isSessionLiveForCache();
    if (!isSameSessionReload && !sessionLive) {
      const cached = transcriptCache.get(fp);
      if (cached) {
        messages = cached.items;
        nextHistoryCursor = cached.nextCursor;
        hasMoreHistory = cached.hasMore;
        loadingOlderHistory = false;
        olderHistoryError = null;
        olderPagesLoaded = cached.olderPagesLoaded;
        olderLoadSeq += 1;
        forkRevision = cached.forkRevision;
        loadedSessionKey = loadKey;
        historyLoadedAtMs = cached.loadedAtMs;
        loadingHistory = false;
        historyError = null;
        pinnedToBottom = true;
        const loadedMessages = cached.items;
        const loadedTurns = untrack(() => historyTurns);
        onHistoryLoaded?.({
          sessionKey: loadKey,
          messages: loadedMessages,
          historyTurns: loadedTurns,
          anchorId: null,
          anchorTurnCount: null,
          hasMore: cached.hasMore,
          nextCursor: cached.nextCursor,
        });
        let cancelled = false;
        tick().then(() => {
          if (cancelled) return;
          scrollToBottom(false);
          if (hasMoreHistory) {
            void fillViewportWithOlderHistory(loadKey, MAX_INITIAL_AUTO_FILL_PAGES);
          }
        });
        return () => {
          cancelled = true;
        };
      }
    } else {
      transcriptCache.deleteSession(hid, aid, sid);
    }
    // Keep the last good transcript during a reload, never across sessions.
    if (!isSameSessionReload) {
      messages = [];
      loadedSessionKey = null;
      nextHistoryCursor = null;
      hasMoreHistory = false;
      loadingOlderHistory = false;
      olderHistoryError = null;
      olderPagesLoaded = false;
      olderLoadSeq += 1;
    }
    let cancelled = false;
    const fetchEpoch = transcriptCache.epoch;
    loadingHistory = true;
    historyError = null;

    getSessionMessages(aid, sid, HISTORY_PAGE_SIZE)
      .then((res) => {
        if (cancelled) return;
        const page = parseHistoryPage(res);
        const firstLoad = loadedSessionKey !== loadKey;
        if (!firstLoad && olderPagesLoaded && page.items.length > 0) {
          const firstNewId = firstNumericId(page.items);
          const lastNewId = lastNumericId(page.items);
          const lastOldId = lastNumericId(messages);
          if (
            firstNewId !== null &&
            lastNewId !== null &&
            (lastOldId === null || lastNewId >= lastOldId)
          ) {
            const olderPrefix = messages.filter(
              (m) => typeof m.id === 'number' && m.id < firstNewId,
            );
            if (olderPrefix.length > 0) {
              messages = [...olderPrefix, ...page.items];
            } else {
              messages = page.items;
              nextHistoryCursor = page.nextCursor;
              hasMoreHistory = page.hasMore;
            }
          } else {
            messages = page.items;
            nextHistoryCursor = page.nextCursor;
            hasMoreHistory = page.hasMore;
            olderPagesLoaded = false;
          }
        } else {
          messages = page.items;
          nextHistoryCursor = page.nextCursor;
          hasMoreHistory = page.hasMore;
          if (firstLoad) olderPagesLoaded = false;
        }
        forkRevision =
          page.sessionId === sid
            ? page.forkRevision ?? null
            : page.sessionId
              ? 'lineage'
              : null;
        // Opening a session starts at its end. Reloading the session in view (after a
        // turn, or from the session menu) keeps the reading position.
        loadedSessionKey = loadKey;
        const loadedAt = Date.now();
        historyLoadedAtMs = loadedAt;
        if (firstLoad) pinnedToBottom = true;
        const loadedMessages = messages;
        if (!sessionLive && !isSessionLiveForCache()) {
          transcriptCache.set(
            fp,
            {
              items: loadedMessages,
              nextCursor: nextHistoryCursor,
              hasMore: hasMoreHistory,
              olderPagesLoaded,
              forkRevision,
              loadedAtMs: loadedAt,
            },
            fetchEpoch,
          );
        }
        const loadedTurns = buildHistoryTurns(loadedMessages);
        const currentRun = untrack(() => activeRun);
        let runAnchor: SendAnchor | null = null;
        if (currentRun && currentRun.sessionKey === loadKey) {
          runAnchor = anchorByRun.get(currentRun.runId) ?? null;
          if (!runAnchor) {
            runAnchor = anchorFor(currentRun);
            rememberRunAnchor(currentRun.runId, runAnchor);
          }
        }
        onHistoryLoaded?.({
          sessionKey: loadKey,
          messages: loadedMessages,
          historyTurns: loadedTurns,
          anchorId: runAnchor ? runAnchor.id : null,
          anchorTurnCount: runAnchor ? runAnchor.turnCount : null,
          hasMore: hasMoreHistory,
          nextCursor: nextHistoryCursor,
        });
        tick().then(() => {
          if (cancelled) return;
          // `pinnedToBottom` says so on a first load, unless a found message is shown instead.
          scrollToBottom(false);
          if (firstLoad && hasMoreHistory) {
            void fillViewportWithOlderHistory(loadKey, MAX_INITIAL_AUTO_FILL_PAGES);
          }
        });
      })
      .catch((err) => {
        if (cancelled) return;
        historyError = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        if (!cancelled) loadingHistory = false;
      });

    return () => {
      cancelled = true;
    };
  });

  // --- A message found by the search ---

  /** Why the message of a search result is not shown. */
  let revealProblem = $state<string | null>(null);
  let unmarkFound = () => {};
  const FOUND_MARK_MS = 4000;

  $effect(() => {
    void viewKey;
    return () => {
      revealProblem = null;
      unmarkFound();
    };
  });

  // Runs again after each read of the history until the message is there or cannot be.
  $effect(() => {
    const target = revealMessage;
    if (!target || loadingHistory || loadingOlderHistory) return;
    untrack(() => void seekMessage(target));
  });

  async function seekMessage(target: MessageTarget) {
    if (loadedSessionKey !== `${shownAgentId}:${shownSessionId}`) {
      // The notice above the chat already says that its messages could not be read.
      if (historyError !== null) onMessageRevealed?.();
      return;
    }
    revealProblem = null;
    cancelTurnBackfill();
    turnWindowSession = viewKey;
    turnWindowStartId = null;
    let index = findSearchHit(messages, target);
    if (index === -1 && hasMoreHistory && !olderHistoryError) {
      await loadOlderHistory({ until: (page) => findSearchHit(page, target) !== -1 });
      return;
    }
    if (index === -1) index = findSearchHit(messages, target, true);
    const place = index === -1 ? null : placeOfMessage(messages, index, target);
    onMessageRevealed?.();
    if (!place) {
      revealProblem = olderHistoryError
        ? 'The message you searched for is further back, and the earlier messages could not be read.'
        : 'The message you searched for could not be found in this chat. It may have been edited or removed.';
      return;
    }
    pinnedToBottom = false;
    if (place.itemId !== null) {
      foldChoices = { ...foldChoices, [place.blockId]: true };
      expandedItems = { ...expandedItems, [place.itemId]: true };
    }
    await tick();
    showFoundMessage(place.blockId, markedPhrase(target.snippet));
  }

  /** Bring the words into view, a third down the chat, and mark them and their message. */
  function showFoundMessage(blockId: string, phrase: string) {
    const scroller = transcriptEl;
    const block = Array.from(
      scroller?.querySelectorAll<HTMLElement>('[data-block-id], [data-activity-block]') ?? [],
    ).find((el) => (el.dataset.blockId ?? el.dataset.activityBlock) === blockId);
    if (!scroller || !block) return;
    // Un-skip an off-screen content-visibility turn before measuring its exact box.
    block.scrollIntoView?.({ block: 'center' });
    const ranges = rangesOf(block, phrase);
    const words = ranges[0];
    // First inside a box with a scroll of its own (code, activity), then in the chat.
    words?.startContainer.parentElement?.scrollIntoView?.({ block: 'nearest' });
    const top = (words?.getBoundingClientRect?.() ?? block.getBoundingClientRect()).top;
    scroller.scrollTop += top - scroller.getBoundingClientRect().top - scroller.clientHeight / 3;
    unmarkFound();
    const removeHighlight = highlightRanges(ranges);
    block.dataset.messageFound = '';
    const timer = setTimeout(() => unmarkFound(), FOUND_MARK_MS);
    unmarkFound = () => {
      clearTimeout(timer);
      removeHighlight();
      delete block.dataset.messageFound;
      unmarkFound = () => {};
    };
  }

  // --- Transcript model: stored turns plus the turn in progress, in one structure ---

  /** The user's own open or closed choice per activity block; it always wins. */
  let foldChoices = $state<Record<string, boolean>>({});
  /** Activity lines whose details are shown, by line id. */
  let expandedItems = $state<Record<string, boolean>>({});
  let loadedSessionKey: string | null = null;

  interface SendAnchor {
    id: number | null;
    turnCount: number;
  }

  // One-shot handoff of the highest stored message id (and turn count) from `handleSubmit`
  // until the resulting `activeRun` claims it into `anchorByRun` by run id.
  const sendAnchorBySession = new Map<string, SendAnchor>();
  /** When the stored messages in `messages` were read. */
  let historyLoadedAtMs: number | null = null;

  /**
   * Highest stored message id that is certainly older than the run, or null. For a message
   * sent from here that is the id noted at the send (consumed once into `anchorByRun`). A turn
   * that was not sent from this composer has one only when the transcript on screen was read
   * before the turn began.
   */
  function anchorFor(run: ActiveRunState): SendAnchor {
    if (isOwnRun(run)) {
      const recorded = sendAnchorBySession.get(run.sessionKey);
      if (recorded) {
        sendAnchorBySession.delete(run.sessionKey);
        return recorded;
      }
    }
    const readBefore =
      loadedSessionKey === run.sessionKey && historyLoadedAtMs !== null && historyLoadedAtMs < run.startedAt;
    return readBefore
      ? {
          id: highestMessageId(untrack(() => messages)),
          turnCount: untrack(() => historyTurns.length),
        }
      : { id: null, turnCount: 0 };
  }
  const MAX_RUN_ANCHORS = 50;
  const anchorByRun = new Map<string, SendAnchor>();
  function rememberRunAnchor(runId: string, anchor: SendAnchor) {
    anchorByRun.set(runId, anchor);
    if (anchorByRun.size > MAX_RUN_ANCHORS) {
      const oldest = anchorByRun.keys().next().value;
      if (oldest !== undefined) anchorByRun.delete(oldest);
    }
  }

  const viewKey = $derived(`${session.agentId}:${session.id}`);
  /**
   * Chips can go with a steer: the host is known to take them (`caps.steerAttachments`; unknown is
   * no) and has not refused them in this chat.
   */
  const canSteerAttachments = $derived(caps?.steerAttachments === true && steerRefusedFor !== viewKey);
  /**
   * What to say above the chips while a turn runs and they cannot go with a steer. Pictures and
   * every other kind of attachment are treated the same.
   */
  const steerChipsNotice = $derived.by(() => {
    if (stopSend?.sessionKey === viewKey) {
      return 'Stopping the run. Your message and its attachments are sent as soon as it has stopped.';
    }
    if (!isRunning || attachments.length === 0 || canSteerAttachments || keptChipsFor === viewKey) return null;
    return steerRefusedFor === viewKey
      ? 'The gateway did not take the attachments with the steer. Stop the run to send your message with them now, or keep them for your next message.'
      : 'Attachments cannot be added to a running turn. Stop the run to send your message with them now, or keep them for your next message.';
  });
  const historyTurns = $derived(buildHistoryTurns(messages));
  const pendingTurn = $derived(
    !activeRun && pendingSend && pendingSend.sessionKey === viewKey
      ? buildPendingTurn(pendingSend.text, pendingSend.attachments, pendingSend.startedAtMs)
      : null,
  );
  const liveTurn = $derived(activeRun ? buildLiveTurn(activeRun) : pendingTurn);

  // Pictures of stored messages are named by path; ask once per path for a thumbnail.
  const askedThumbs = new Set<string>();
  $effect(() => {
    const agentId = session.agentId;
    const wanted: string[] = [];
    for (const turn of historyTurns) {
      for (const block of turn.blocks) {
        if (block.kind !== 'user') continue;
        for (const picture of block.pictures) {
          if (picture.thumbnail || !picture.path) continue;
          const key = `${agentId}|${picture.path}`;
          if (askedThumbs.has(key)) continue;
          askedThumbs.add(key);
          wanted.push(picture.path);
        }
      }
    }
    if (wanted.length === 0) return;
    getSentImageThumbnails(agentId, wanted)
      .then((found) => {
        const next = { ...untrack(() => storedThumbs) };
        for (const image of found) next[image.path] = image.thumbnail;
        storedThumbs = next;
      })
      .catch(() => {
        // The pictures stay shown as named placeholders.
      });
  });
  const historyTurnStarts = $derived(historyTurnTimes(messages));
  const liveContext = $derived.by((): LiveMatchContext | null => {
    if (!activeRun) return null;
    if (!anchorByRun.has(activeRun.runId)) rememberRunAnchor(activeRun.runId, anchorFor(activeRun));
    return liveMatchContext(activeRun, anchorByRun.get(activeRun.runId)?.id ?? null, messages, historyTurnStarts);
  });
  const turns = $derived(mergeTurns(historyTurns, liveTurn, liveContext, ephemeralTurns));
  const hasTurns = $derived(turns.length > 0);

  // Progressive turn mounting: render the newest turns for frame 1 on dense chats, then
  // backfill older turns in idle/frame chunks while keeping the viewport anchored.
  let turnWindowSession = $state<string | null>(null);
  let turnWindowStartId = $state<string | null>(null);
  let holdOverflowAnchor = $state(false);
  let cancelBackfillHandle: (() => void) | null = null;
  let cancelOverflowAnchorRelease: (() => void) | null = null;
  let cancelAnchoredScrollClear: (() => void) | null = null;
  let anchoredScrollExpected: number | null = null;
  let backfillGen = 0;
  let adjustingTurnWindow = false;
  let transcriptTouchActive = false;
  let transcriptPointerActive = false;
  let interactUntilMs = 0;

  function clearAnchoredScrollExpectation() {
    anchoredScrollExpected = null;
    cancelAnchoredScrollClear?.();
    cancelAnchoredScrollClear = null;
  }

  function cancelTurnBackfill() {
    backfillGen += 1;
    cancelBackfillHandle?.();
    cancelBackfillHandle = null;
  }

  function scheduleOverflowAnchorRelease() {
    cancelOverflowAnchorRelease?.();
    if (typeof window.requestAnimationFrame === 'function') {
      let id: number | null = window.requestAnimationFrame(() => {
        id = null;
        cancelOverflowAnchorRelease = null;
        holdOverflowAnchor = false;
      });
      cancelOverflowAnchorRelease = () => {
        if (id !== null) window.cancelAnimationFrame(id);
        id = null;
      };
    } else {
      let id: ReturnType<typeof setTimeout> | null = setTimeout(() => {
        id = null;
        cancelOverflowAnchorRelease = null;
        holdOverflowAnchor = false;
      }, 0);
      cancelOverflowAnchorRelease = () => {
        if (id !== null) clearTimeout(id);
        id = null;
      };
    }
  }

  function interactionDeferMs(): number {
    if (transcriptTouchActive || transcriptPointerActive) return INTERACTION_DEFER_MS;
    const remaining = interactUntilMs - Date.now();
    return remaining > 0 ? Math.max(16, remaining) : 0;
  }

  const renderedStartIndex = $derived.by(() => {
    if (revealMessage !== null) return 0;
    if (turnWindowSession === viewKey) {
      return findWindowStartIndex(turns, turnWindowStartId);
    }
    return initialWindowStart(turns);
  });
  const renderedTurns = $derived(renderedStartIndex === 0 ? turns : turns.slice(renderedStartIndex));
  const hiddenTurnCount = $derived(renderedStartIndex);

  function scheduleBackfillStep(isFirstStep: boolean, run: () => void): () => void {
    let raf1: number | null = null;
    let raf2: number | null = null;
    let idleId: number | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const scheduleIdle = () => {
      if (typeof window.requestIdleCallback === 'function') {
        idleId = window.requestIdleCallback(
          () => {
            idleId = null;
            run();
          },
          { timeout: 120 },
        );
      } else {
        timerId = setTimeout(() => {
          timerId = null;
          run();
        }, 16);
      }
    };
    if (typeof window.requestAnimationFrame === 'function') {
      raf1 = window.requestAnimationFrame(() => {
        raf1 = null;
        if (isFirstStep) {
          // Wait one extra frame so the first-paint slice commits before backfill begins.
          raf2 = window.requestAnimationFrame(() => {
            raf2 = null;
            scheduleIdle();
          });
        } else {
          scheduleIdle();
        }
      });
    } else {
      timerId = setTimeout(() => {
        timerId = null;
        run();
      }, 16);
    }
    return () => {
      if (raf1 !== null) window.cancelAnimationFrame(raf1);
      if (raf2 !== null) window.cancelAnimationFrame(raf2);
      if (idleId !== null && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId);
      }
      if (timerId !== null) clearTimeout(timerId);
    };
  }

  function applyTurnWindowStart(nextStartId: string | null): number {
    const scroller = transcriptEl;
    const before = scroller
      ? {
          scrollHeight: scroller.scrollHeight,
          scrollTop: scroller.scrollTop,
          clientHeight: scroller.clientHeight,
        }
      : null;
    const pinned = pinnedToBottom;
    cancelOverflowAnchorRelease?.();
    cancelOverflowAnchorRelease = null;
    adjustingTurnWindow = true;
    try {
      flushSync(() => {
        if (scroller) holdOverflowAnchor = true;
        turnWindowSession = viewKey;
        turnWindowStartId = nextStartId;
      });
      if (!scroller || !before) return 0;
      const afterHeight = scroller.scrollHeight;
      const nextTop = anchoredScrollTop(before, afterHeight, pinned);
      if (nextTop !== null) {
        const prevActual = scroller.scrollTop;
        scroller.scrollTop = nextTop;
        const applied = scroller.scrollTop;
        if (Math.abs(applied - prevActual) > 0.5) {
          clearAnchoredScrollExpectation();
          anchoredScrollExpected = applied;
          if (typeof window.requestAnimationFrame === 'function') {
            let id: number | null = window.requestAnimationFrame(() => {
              id = null;
              anchoredScrollExpected = null;
              cancelAnchoredScrollClear = null;
            });
            cancelAnchoredScrollClear = () => {
              if (id !== null) window.cancelAnimationFrame(id);
              id = null;
            };
          } else {
            let id: ReturnType<typeof setTimeout> | null = setTimeout(() => {
              id = null;
              anchoredScrollExpected = null;
              cancelAnchoredScrollClear = null;
            }, 32);
            cancelAnchoredScrollClear = () => {
              if (id !== null) clearTimeout(id);
              id = null;
            };
          }
        }
      }
      return afterHeight - before.scrollHeight;
    } finally {
      adjustingTurnWindow = false;
      if (nextStartId === null && holdOverflowAnchor) {
        scheduleOverflowAnchorRelease();
      }
    }
  }

  function mountOlderTurnChunk(): number {
    const currentStart = renderedStartIndex;
    if (currentStart <= 0) return 0;
    const nextStart = nextWindowStart(turns, currentStart);
    const nextId = nextStart === 0 ? null : turns[nextStart].id;
    if (nextId === null) cancelTurnBackfill();
    return applyTurnWindowStart(nextId);
  }

  function flushTurnWindow() {
    cancelTurnBackfill();
    if (renderedStartIndex > 0) {
      applyTurnWindowStart(null);
    } else {
      turnWindowSession = viewKey;
      turnWindowStartId = null;
    }
  }

  // While older turns are still unmounted, watch passive touch/pointer/wheel/selection
  // activity so idle backfill waits until an active drag or momentum gesture settles.
  $effect(() => {
    const scroller = transcriptEl;
    if (!scroller || hiddenTurnCount === 0) {
      transcriptTouchActive = false;
      transcriptPointerActive = false;
      interactUntilMs = 0;
      return;
    }
    const onTouchStart = () => {
      transcriptTouchActive = true;
      clearAnchoredScrollExpectation();
    };
    const onTouchEnd = (e: Event) => {
      const remaining = (e as TouchEvent).touches?.length ?? 0;
      if (remaining > 0) return;
      if (transcriptTouchActive) {
        transcriptTouchActive = false;
        interactUntilMs = Math.max(interactUntilMs, Date.now() + INTERACTION_DEFER_MS);
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      transcriptPointerActive = true;
      clearAnchoredScrollExpectation();
    };
    const onPointerEnd = () => {
      transcriptPointerActive = false;
    };
    const onWheel = () => {
      clearAnchoredScrollExpectation();
      interactUntilMs = Math.max(interactUntilMs, Date.now() + INTERACTION_DEFER_MS);
    };
    const onSelectionChange = () => {
      const sel = window.getSelection?.();
      if (!sel) return;
      if (
        (sel.anchorNode && scroller.contains(sel.anchorNode)) ||
        (sel.focusNode && scroller.contains(sel.focusNode))
      ) {
        interactUntilMs = Math.max(interactUntilMs, Date.now() + INTERACTION_DEFER_MS);
      }
    };
    const passive: AddEventListenerOptions = { passive: true };
    scroller.addEventListener('touchstart', onTouchStart, passive);
    scroller.addEventListener('pointerdown', onPointerDown, passive);
    scroller.addEventListener('wheel', onWheel, passive);
    window.addEventListener('touchend', onTouchEnd, passive);
    window.addEventListener('touchcancel', onTouchEnd, passive);
    window.addEventListener('pointerup', onPointerEnd, passive);
    window.addEventListener('pointercancel', onPointerEnd, passive);
    window.addEventListener('blur', onPointerEnd);
    document.addEventListener('selectionchange', onSelectionChange);
    return () => {
      scroller.removeEventListener('touchstart', onTouchStart);
      scroller.removeEventListener('pointerdown', onPointerDown);
      scroller.removeEventListener('wheel', onWheel);
      window.removeEventListener('touchend', onTouchEnd);
      window.removeEventListener('touchcancel', onTouchEnd);
      window.removeEventListener('pointerup', onPointerEnd);
      window.removeEventListener('pointercancel', onPointerEnd);
      window.removeEventListener('blur', onPointerEnd);
      document.removeEventListener('selectionchange', onSelectionChange);
      transcriptTouchActive = false;
      transcriptPointerActive = false;
      interactUntilMs = 0;
    };
  });

  $effect(() => {
    const key = viewKey;
    untrack(() => {
      if (turnWindowSession !== key) {
        cancelTurnBackfill();
        clearAnchoredScrollExpectation();
        cancelOverflowAnchorRelease?.();
        cancelOverflowAnchorRelease = null;
        holdOverflowAnchor = false;
        turnWindowSession = null;
        turnWindowStartId = null;
      }
    });
    return () => {
      cancelTurnBackfill();
      clearAnchoredScrollExpectation();
      cancelOverflowAnchorRelease?.();
      cancelOverflowAnchorRelease = null;
    };
  });

  $effect(() => {
    const key = viewKey;
    const loading = loadingHistory;
    const reveal = revealMessage;
    const currentStart = renderedStartIndex;
    const ready = hasTurns;
    if (reveal !== null) {
      untrack(() => {
        cancelTurnBackfill();
        turnWindowSession = key;
        turnWindowStartId = null;
      });
      return;
    }
    if (loading || !ready) return;
    if (currentStart === 0) {
      untrack(() => {
        cancelTurnBackfill();
        turnWindowSession = key;
        turnWindowStartId = null;
      });
      return;
    }
    const startId = untrack(() => turns[currentStart].id);
    const isFirstStep = untrack(() => turnWindowSession !== key);
    untrack(() => {
      turnWindowSession = key;
      turnWindowStartId = startId;
    });
    const gen = ++backfillGen;
    cancelBackfillHandle?.();
    const attemptBackfill = () => {
      cancelBackfillHandle = null;
      if (gen !== backfillGen || viewKey !== key) return;
      const deferMs = interactionDeferMs();
      if (deferMs > 0) {
        const timerId = setTimeout(attemptBackfill, deferMs);
        cancelBackfillHandle = () => clearTimeout(timerId);
        return;
      }
      mountOlderTurnChunk();
    };
    cancelBackfillHandle = scheduleBackfillStep(isFirstStep, attemptBackfill);
    return () => {
      cancelTurnBackfill();
    };
  });
  /**
   * Nothing has been said in this chat: the message box is larger and stands in the middle,
   * with the saved requests and ideas under it. The first message, shown at once, ends that.
   */
  const newChat = $derived(
    turns.length === 0 && !loadingHistory && historyError === null && spokenLines.length === 0,
  );
  /** The message box of a phone was tapped, and nothing outside it has been since. */
  let composerOpen = $state(false);
  /**
   * On a phone the message box rests as one line until it is tapped. It keeps its full size
   * while it holds something or while an agent works, when Steer and Stop belong in reach; on
   * its side a phone has no height for that, and the one line offers Stop.
   */
  const oneLine = $derived(
    viewport.compact &&
      !newChat &&
      (!isRunning || viewport.short) &&
      !composerOpen &&
      draft === '' &&
      attachments.length === 0 &&
      attachBusy === 0 &&
      !modelPickerOpen &&
      !voice?.call.active &&
      !voice?.call.notice,
  );
  /**
   * Send when done and Steer, beside Stop. On a phone they appear once there is something to
   * send: disabled, they would only take the room from the buttons that work.
   */
  const showRunSend = $derived(
    isRunning && (!viewport.compact || draft.trim() !== '' || attachments.length > 0),
  );
  /** Folder and model, as the one-line message box names them. */
  const composerSummary = $derived.by(() => {
    if (!oneLine) return '';
    const shown = fallbackMarker?.serving ?? { model: pickerModel, provider: pickerProvider };
    const effort = fallbackMarker
      ? null
      : resolvePickerEffort(modelOptions, { model: pickerModel, provider: pickerProvider }, reasoningEffort);
    const model = shown.model
      ? [
          modelDisplayName(shown.model, { provider: shown.provider }),
          effort?.current ? effortText(effort.current, effort.levels).label : '',
        ]
      : [];
    return [folderView.label, model.filter(Boolean).join(' ')].filter(Boolean).join(' · ');
  });

  /** After sending: back to one line, unless the keyboard is still up for the next message. */
  function restComposer() {
    composerOpen = document.activeElement === composerField;
  }

  function handleWindowClick(event: MouseEvent) {
    const target = event.target;
    // Menus and dialogs stand outside the workspace: using one is not leaving the message.
    if (!composerOpen || !(target instanceof Node) || !workspaceEl?.contains(target)) return;
    if (composerColumnEl?.contains(target)) return;
    if (viewport.compact) composerField?.blur();
    composerOpen = false;
  }

  $effect(() => {
    void viewKey;
    untrack(restComposer);
  });

  // The box grows and shrinks at the bottom: the end of the chat stays in view above it.
  $effect(() => {
    void oneLine;
    untrack(() => {
      if (pinnedToBottom && transcriptEl) transcriptEl.scrollTop = transcriptEl.scrollHeight;
    });
  });

  // A phone's keyboard lies over the page, and the browser brings only the text into view.
  // This brings up the rest of the box, so that Send stands above the keyboard too.
  $effect(() => {
    const visible = window.visualViewport;
    if (!visible || !viewport.compact) return;
    const reveal = () => {
      if (document.activeElement === composerField) composerEl?.scrollIntoView({ block: 'nearest' });
    };
    visible.addEventListener('resize', reveal);
    return () => visible.removeEventListener('resize', reveal);
  });
  const composerLines = $derived(
    newChat ? COMPOSER_NEW_CHAT_LINES : oneLine ? COMPOSER_ONE_LINE : COMPOSER_LINES,
  );
  const spokenByTurn = $derived(spokenLinesByTurn(spokenLines, turns));
  const anchoredSubagents = $derived(
    subagentRoster && subagentRoster.items.length > 0
      ? anchorSubagentBatchesToTurns(groupSubagentBatches(subagentRoster.items), turns)
      : null,
  );
  $effect(() => onSubagentsAnchored?.(anchoredSubagents));
  const liveRunning = $derived(liveTurn !== null && liveTurn.outcome === 'running');
  const liveStatus = $derived.by((): LiveStatus | null => {
    if (!liveRunning) return null;
    if (activeRun) return describeLiveStatus(activeRun);
    return {
      label: 'Sending',
      detail: 'waiting for Hermes; the first message after it starts can take a minute',
      needsInput: false,
    };
  });
  /** Read out by screen readers when the state of the turn in progress changes. */
  const announcement = $derived(describeTurnAnnouncement(activeRun ? liveTurn : null));

  // Once a run has ended and its turn comes from stored messages, the user's fold choices
  // for the live turn move over to the stored turn, so nothing folds or unfolds by itself.
  let lastLive: { runId: string; turnId: string; context: LiveMatchContext } | null = null;
  $effect(() => {
    const context = liveContext;
    const stored = historyTurns;
    if (activeRun && context) {
      lastLive = { runId: activeRun.runId, turnId: liveTurnId(activeRun.runId), context };
      return;
    }
    if (!lastLive) return;
    const index = findLiveTurnInHistory(stored, lastLive.context);
    if (index === -1) return;
    const from = lastLive.turnId;
    const runId = lastLive.runId;
    lastLive = null;
    foldChoices = carryFoldChoices(untrack(() => foldChoices), from, stored[index].id);
    const storedTurnId = stored[index].id;
    untrack(() => onNoticeAnchored?.(runId, storedTurnId));
  });

  // The moment timestamp labels are relative to. Labels depend on the calendar day only,
  // so this changes once a day: one timer for the whole chat, none per message.
  let clockMs = $state(Date.now());
  $effect(() => {
    if (!showTimestamps) return;
    clockMs = Date.now();
    return watchDayChange((nowMs) => {
      clockMs = nowMs;
    });
  });

  function isCurrentLiveTurn(turn: Turn): boolean {
    return liveTurn !== null && turn.id === liveTurn.id;
  }

  /** Whether a block is the place for the running turn's status line. */
  function isLiveTail(turn: Turn, blockIndex: number): boolean {
    return isCurrentLiveTurn(turn) && liveRunning && blockIndex === turn.blocks.length - 1;
  }

  /** A running turn whose last block is not activity gets the status line on its own. */
  function tailBlock(turn: Turn): ActivityBlock | null {
    if (!isCurrentLiveTurn(turn) || !liveRunning) return null;
    const last = turn.blocks[turn.blocks.length - 1];
    if (last && last.kind === 'activity') return null;
    return { kind: 'activity', id: `${turn.id}/tail`, items: [], state: 'running', durationSec: null };
  }

  function setFoldChoice(blockId: string, open: boolean) {
    foldChoices = { ...foldChoices, [blockId]: open };
    // The click changed the height below the clicked line; see where that leaves us.
    void tick().then(handleTranscriptScroll);
  }

  /**
   * Show or hide the details of an activity line. A closed choice is kept as well: the
   * reasoning step that is still arriving is open unless the user closed it.
   */
  function toggleItem(id: string, open: boolean = !expandedItems[id]) {
    expandedItems = { ...expandedItems, [id]: open };
    void tick().then(handleTranscriptScroll);
  }

  // Keep the end in view while the turn grows, unless the user has scrolled up.
  $effect(() => {
    const _turns = turns;
    const _approval = activeRun?.pendingApproval?.requestId ?? '';
    const _held = held;
    // The workers of a chat are read after its messages, and their pills stand at its end.
    const _workers = subagentRoster?.items.length;
    if (pinnedToBottom) {
      tick().then(() => scrollToBottom(false));
    }
  });

  function scrollToBottom(force: boolean) {
    if (!transcriptEl) return;
    if (force || pinnedToBottom) {
      transcriptEl.scrollTop = transcriptEl.scrollHeight;
    }
  }

  function handleTranscriptScroll() {
    if (!transcriptEl || adjustingTurnWindow) return;
    if (
      anchoredScrollExpected !== null &&
      Math.abs(transcriptEl.scrollTop - anchoredScrollExpected) <= 1.5
    ) {
      clearAnchoredScrollExpectation();
      return;
    }
    clearAnchoredScrollExpectation();
    pinnedToBottom = isNearScrollEnd(
      transcriptEl.scrollHeight,
      transcriptEl.scrollTop,
      transcriptEl.clientHeight,
    );
    if (hiddenTurnCount > 0) {
      let mounted = 0;
      if (!pinnedToBottom || transcriptEl.scrollTop <= TOP_LOAD_THRESHOLD_PX) {
        const earlyThreshold = Math.max(EARLY_MOUNT_THRESHOLD_PX, transcriptEl.clientHeight);
        while (hiddenTurnCount > 0 && transcriptEl.scrollTop <= earlyThreshold && mounted < 4) {
          const grew = mountOlderTurnChunk();
          mounted += 1;
          if (grew <= 0) break;
        }
      }
      if (hiddenTurnCount > 0 || mounted > 0) return;
    }
    if (
      hasMoreHistory &&
      !loadingOlderHistory &&
      !loadingHistory &&
      !olderHistoryError &&
      transcriptEl.scrollTop <= TOP_LOAD_THRESHOLD_PX
    ) {
      void loadOlderHistory();
    }
  }

  async function handleTranscriptClick(e: MouseEvent) {
    const target = e.target as HTMLElement | null;
    const btn = target?.closest('button.iris-code-copy') as HTMLButtonElement | null;
    if (!btn) return;
    const code = codeBlockText(btn.closest('.iris-code-block'));
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      const prev = btn.textContent;
      btn.textContent = 'Copied!';
      setTimeout(() => {
        btn.textContent = prev ?? 'Copy';
      }, 1400);
    } catch {
      // Clipboard denied
    }
  }

  /**
   * Ctrl+V in the message: copied files and pictures become attachments, and so does long text.
   * Short text is pasted into the message as usual.
   */
  function handlePaste(e: ClipboardEvent) {
    const data = e.clipboardData;
    if (!data) return;
    const hasFiles =
      data.files.length > 0 ||
      Array.from(data.items).some((item) => item.kind === 'file') ||
      // Of files copied in a Linux file manager the webview says only that there are addresses,
      // and withholds them. A copied web link has its text too.
      (!inBrowser && data.types.includes('text/uri-list') && !data.getData('text/plain') && !data.getData('text/uri-list'));
    if (hasFiles) {
      e.preventDefault();
      composerError = null;
      if (inBrowser) {
        // A copied picture arrives as "image.png" every time; give it a name of its own.
        const files = Array.from(data.files).map((file) =>
          file.name === 'image.png' ? new File([file], clipboardImageName(), { type: file.type }) : file,
        );
        void attachDeviceFiles(files, 'clipboard');
        return;
      }
      // The webview only gets a copy of the bytes; Rust reads the clipboard itself, with paths.
      void attachFromClipboard();
      return;
    }
    const text = data.getData('text/plain');
    if (isLongPaste(text)) {
      e.preventDefault();
      composerError = null;
      void attachText(text, 'paste');
    }
  }

  function applySlashItem(item: SlashItem) {
    if (item.kind === 'command') {
      if (item.name === 'title') {
        onDraftChange('/title ');
      } else {
        onDraftChange(`/${item.name}`);
        // Execute parameterless commands immediately when picked
        void executeBuiltin(`/${item.name}`);
      }
    } else {
      onDraftChange(`/${item.name} `);
    }
    composerField?.focus();
  }

  async function executeBuiltin(text: string): Promise<boolean> {
    const parsed = parseBuiltinCommand(text);
    if (!parsed) return false;

    onDraftChange('');
    composerError = null;
    switch (parsed.command) {
      case 'new':
        onNewSession();
        return true;
      case 'model':
        modelPickerOpen = true;
        return true;
      case 'fork':
        await onForkSession();
        return true;
      case 'stop':
        if (isRunning) {
          await handleStop();
        } else {
          composerError = 'No active run to stop.';
        }
        return true;
      case 'title':
        await onRenameSession(parsed.title);
        return true;
    }
  }

  /**
   * "Deny & send". The message goes first; the request on the card is denied once the gateway took
   * it, so the agent finds the message as soon as its tool call returns.
   */
  async function handleDenyAndSend() {
    const approval = deniableApproval;
    if (!approval || !onDenyAndSend || steering || approving || stopSend) return;
    // The button stands where another one was a moment ago.
    if (Date.now() - approvalShownAt < CARD_GUARD_MS) return;
    const trimmed = draft.trim();
    const carried = canSteerAttachments ? [...attachments] : [];
    if (!trimmed && carried.length === 0) return;
    composerError = sendBlocker(carried);
    approvalNote = null;
    if (composerError) return;
    const key = viewKey;
    steering = true;
    approving = true;
    try {
      const result = await onDenyAndSend(approval, trimmed, carried);
      if (carried.length > 0) saveRecents(rememberRecentFiles(recents, carried, Date.now()));
      if (viewKey !== key) return;
      if (viewport.compact) restComposer();
      if (result.outcome === 'deny-failed') {
        composerError = `Your message was sent, but the request was not denied, so the agent is still waiting. Answer it on the card. ${result.reason}`;
      } else if (result.outcome === 'settled') {
        approvalNote = { kind: 'settled', text: 'Your message was sent. The request had already stopped waiting, so it was not denied.' };
      } else if (result.remaining > 0) {
        approvalNote = {
          kind: 'waiting',
          text: `Denied, and your message was sent. The agent reads it once you have answered the ${result.remaining === 1 ? 'other request' : `${result.remaining} other requests`}.`,
        };
      }
    } catch (err) {
      if (viewKey === key) composerError = err instanceof Error ? err.message : String(err);
    } finally {
      steering = false;
      approving = false;
    }
  }

  /**
   * Enter while an approval waits. It takes the labelled main action, but only for a message begun
   * with this request in view: one begun before it was meant as something else.
   */
  function handleApprovalEnter(repeated: boolean) {
    if (repeated || steering || (!draft.trim() && attachments.length === 0)) return;
    if (!draft.trim() && !canSteerAttachments) {
      // Only chips, and they cannot go to a running turn: the notice above them says what can be done.
      keptChipsFor = null;
      return;
    }
    if (messageBegunFor !== liveApprovalKey || Date.now() - approvalShownAt < CARD_GUARD_MS) {
      approvalNote = {
        kind: 'choose',
        text: 'The agent asked for your approval while you were writing. Nothing was sent: choose Deny & send or Send after I answer.',
      };
      return;
    }
    void handleDenyAndSend();
  }

  async function handleSubmit() {
    composerError = null;
    approvalNote = null;
    const trimmed = draft.trim();
    if (!trimmed && attachments.length === 0) return;

    // Built-in Iris commands work even while idle or running (/stop)
    if (attachments.length === 0 && parseBuiltinCommand(trimmed)) {
      try {
        await executeBuiltin(trimmed);
      } catch (err) {
        composerError = err instanceof Error ? err.message : String(err);
      }
      return;
    }

    if (isRunning) {
      // "Stop & send" is on its way: the message goes out whole once the turn has ended.
      if (stopSend) return;
      const steerKey = viewKey;
      if (!canSteerAttachments || attachments.length === 0) {
        if (!trimmed) {
          // Only chips, and they cannot go with a steer: the notice says what can be done.
          keptChipsFor = null;
          return;
        }
        // Text only; the chips stay, and the notice above them says why.
        steering = true;
        try {
          await onSteer(trimmed);
          // Another chat may be open by now, with a draft of its own.
          if (viewKey === steerKey) {
            onDraftChange('');
            if (viewport.compact) restComposer();
          }
        } catch (err) {
          if (viewKey === steerKey) composerError = err instanceof Error ? err.message : String(err);
        } finally {
          steering = false;
        }
        return;
      }

      const waiting = sendBlocker(attachments);
      if (waiting) {
        composerError = waiting;
        return;
      }
      const carried = [...attachments];
      steering = true;
      try {
        await onSteer(trimmed, carried);
        if (viewKey === steerKey) {
          onDraftChange('');
          if (viewport.compact) restComposer();
        }
        // Anything attached while the steer was on its way stays.
        onAttachmentsPatch(steerKey, (later) => later.filter((chip) => !carried.some((c) => c.id === chip.id)));
        saveRecents(rememberRecentFiles(recents, carried, Date.now()));
      } catch (err) {
        // Refused: text and chips stay, and the notice offers to stop the run and send them.
        steerRefusedFor = steerKey;
        keptChipsFor = null;
        if (viewKey === steerKey) composerError = err instanceof Error ? err.message : String(err);
      } finally {
        steering = false;
      }
      return;
    }

    // The held message goes first; what was typed since stays in the box until it is out.
    if (held?.state === 'sending') return;

    const blocker = sendBlocker(attachments);
    if (blocker) {
      composerError = blocker;
      return;
    }

    const originKey = `${session.agentId}:${session.id}`;
    transcriptCache.deleteSession(session.hostId, session.agentId, session.id);
    sending = true;
    const currentAttachments = [...attachments];
    pendingSend = {
      sessionKey: originKey,
      text: trimmed,
      attachments: currentAttachments,
      startedAtMs: Date.now(),
    };
    // Stored messages with a higher id than this were written after the send.
    sendAnchorBySession.set(originKey, {
      id: highestMessageId(messages),
      turnCount: historyTurns.length,
    });
    try {
      onDraftChange('');
      onAttachmentsPatch(originKey, () => []);
      restComposer();
      pinnedToBottom = true;
      void tick().then(() => scrollToBottom(true));
      await onSend(trimmed, currentAttachments);
      saveRecents(rememberRecentFiles(recents, currentAttachments, Date.now()));
    } catch (err) {
      sendAnchorBySession.delete(originKey);
      // Only restore draft/error if the user is still viewing the same session
      if (`${session.agentId}:${session.id}` === originKey) {
        onDraftChange(trimmed);
        // Anything attached while the message was on its way stays, after the restored chips.
        onAttachmentsPatch(originKey, (later) => [
          ...currentAttachments,
          ...later.filter((chip) => !currentAttachments.some((c) => c.id === chip.id)),
        ]);
        composerError = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (pendingSend?.sessionKey === originKey) {
        pendingSend = null;
      }
      sending = false;
    }
  }

  /** "Send when done": hand the message over to be held until the running turn has finished. */
  function handleHold() {
    const trimmed = draft.trim();
    if (!onHold || !isRunning || stopSend || (!trimmed && attachments.length === 0)) return;
    // Iris's own commands act at once, as they do with Steer.
    if (attachments.length === 0 && parseBuiltinCommand(trimmed)) {
      void handleSubmit();
      return;
    }
    composerError = sendBlocker(attachments);
    if (composerError) return;
    const carried = [...attachments];
    try {
      onHold(trimmed, carried);
    } catch (err) {
      composerError = err instanceof Error ? err.message : String(err);
      return;
    }
    onDraftChange('');
    onAttachmentsPatch(viewKey, () => []);
    saveRecents(rememberRecentFiles(recents, carried, Date.now()));
    // The button is disabled now; keep the cursor in the box, but do not call up a phone's keyboard.
    if (viewport.compact) restComposer();
    else composerField?.focus();
  }

  /**
   * Stop the running turn, then send the message with its chips as a normal message. The send
   * itself waits for the turn to end (see the effect below), so it also goes out when the turn
   * finishes on its own first.
   */
  async function handleStopAndSend() {
    if (stopSend) return;
    const key = viewKey;
    // An attachment that failed or is still uploading would block the send after the turn
    // had been stopped for it: say so first, and leave the turn running.
    const waiting = sendBlocker(attachments);
    if (waiting) {
      composerError = waiting;
      return;
    }
    composerError = null;
    stopSend = { sessionKey: key };
    if (!isRunning) return;
    stopping = true;
    try {
      await onStop();
    } catch (err) {
      // Still running, so nothing can be sent: the text and the chips stay as they are.
      if (stopSend?.sessionKey === key && viewKey === key && isRunning) {
        stopSend = null;
        const reason = err instanceof Error ? err.message : String(err);
        composerError = `The run could not be stopped, so nothing was sent. ${reason}`;
      }
    } finally {
      stopping = false;
    }
  }

  $effect(() => {
    const waiting = stopSend;
    if (!waiting) return;
    if (waiting.sessionKey !== viewKey) {
      // The user moved to another session; its draft and chips are kept there.
      stopSend = null;
      return;
    }
    if (isRunning) return;
    stopSend = null;
    untrack(() => void handleSubmit());
  });

  // Chips kept for the next message: the choice lasts while that turn runs.
  $effect(() => {
    if (keptChipsFor !== null && (keptChipsFor !== viewKey || !isRunning || attachments.length === 0)) {
      keptChipsFor = null;
    }
  });

  // A refused steer with attachments counts for that turn only: the next turn tries again.
  $effect(() => {
    if (steerRefusedFor !== null && (steerRefusedFor !== viewKey || !isRunning)) {
      steerRefusedFor = null;
    }
  });

  async function handleStop() {
    stopping = true;
    composerError = null;
    try {
      await onStop();
    } catch (err) {
      composerError = err instanceof Error ? err.message : String(err);
    } finally {
      stopping = false;
    }
  }

  async function handleQuestionAnswer(question: RunQuestion, answer: string) {
    if (!onAnswerQuestion) return;
    answering = true;
    composerError = null;
    try {
      await onAnswerQuestion(question, answer);
    } catch (err) {
      composerError = err instanceof Error ? err.message : String(err);
    } finally {
      answering = false;
    }
  }

  async function handleApprovalResponse(approval: RunApprovalRequest, choice: string) {
    approving = true;
    composerError = null;
    try {
      await onApprove(approval, choice);
    } catch (err) {
      composerError = err instanceof Error ? err.message : String(err);
    } finally {
      approving = false;
    }
  }

  async function handleModelSelection(selection: ModelPickerSelection | null) {
    // Only a new session offers the "agent default" row; an existing one always has a model.
    if (!selection && !session.localOnly) return;
    savingModel = true;
    modelError = null;
    try {
      await onSelectModel(selection);
    } catch (err) {
      modelError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      savingModel = false;
    }
  }

  async function handleToggleFavorite(fav: FavoriteModel) {
    modelError = null;
    try {
      await onToggleFavoriteModel(fav);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      modelError = `Could not save favorites: ${reason}`;
    }
  }

  /** Height and text size of the message box, larger in an empty new chat. */
  const editorSize = $derived(
    newChat
      ? 'h-[calc(3lh+2*var(--spacing))] min-h-[calc(3lh+2*var(--spacing))] text-scaled-[14px]'
      : oneLine
        ? 'h-[calc(1lh+6*var(--spacing))] min-h-[calc(1lh+6*var(--spacing))] text-scaled-[15px]'
        : 'h-[calc(2lh+2*var(--spacing))] min-h-[calc(2lh+2*var(--spacing))] text-scaled-[13.5px]',
  );

  // The agent and folder controls take the look of the model picker's trigger beside them.
  const SETUP_TRIGGER_CLASS =
    'iris-control inline-flex min-w-0 max-w-40 shrink items-center gap-1 px-2 py-1 text-scaled-[11px] compact:px-2.5 compact:py-2 compact:text-scaled-[12.5px]';
  const SETUP_TRIGGER_OPEN_CLASS =
    'iris-control-active inline-flex min-w-0 max-w-40 shrink items-center gap-1 px-2 py-1 text-scaled-[11px] compact:px-2.5 compact:py-2 compact:text-scaled-[12.5px]';
  const SETUP_FIXED_CLASS =
    'inline-flex min-w-0 max-w-40 shrink cursor-default items-center gap-1 px-1.5 py-1 text-scaled-[11px] iris-muted compact:py-2 compact:text-scaled-[12.5px]';

  function handleComposerKeydown(e: KeyboardEvent) {
    if (e.isComposing) return;
    if (showMentionPalette) {
      if (mentionTotalCount > 0) {
        if (matchesShortcut(e, 'mention.next')) {
          e.preventDefault();
          mentionIndex = (mentionIndex + 1) % mentionTotalCount;
          return;
        }
        if (matchesShortcut(e, 'mention.previous')) {
          e.preventDefault();
          mentionIndex = (mentionIndex - 1 + mentionTotalCount) % mentionTotalCount;
          return;
        }
        if (matchesShortcut(e, 'mention.complete') || matchesShortcut(e, 'mention.accept')) {
          e.preventDefault();
          acceptMentionAt(mentionIndex);
          return;
        }
      }
      if (matchesShortcut(e, 'mention.dismiss')) {
        e.preventDefault();
        mentionDismissedAt = mentionQuery?.start ?? null;
        return;
      }
    }

    if (showSlashPalette && slashItems.length > 0) {
      if (matchesShortcut(e, 'slash.next')) {
        e.preventDefault();
        slashIndex = (slashIndex + 1) % slashItems.length;
        return;
      }
      if (matchesShortcut(e, 'slash.previous')) {
        e.preventDefault();
        slashIndex = (slashIndex - 1 + slashItems.length) % slashItems.length;
        return;
      }
      if (matchesShortcut(e, 'slash.complete')) {
        e.preventDefault();
        applySlashItem(slashItems[slashIndex]);
        return;
      }
      if (matchesShortcut(e, 'slash.accept')) {
        // If user typed an exact built-in command like `/model`, let submit run it; otherwise pick highlighted item
        if (!parseBuiltinCommand(draft)) {
          e.preventDefault();
          applySlashItem(slashItems[slashIndex]);
          return;
        }
      }
      if (matchesShortcut(e, 'slash.dismiss')) {
        e.preventDefault();
        onDraftChange('');
        return;
      }
    }

    if (inline && matchesShortcut(e, 'composer.newline')) {
      const { start, end } = composerSelection();
      const result = continueList(draft, start, end);
      if (result) {
        e.preventDefault();
        onDraftChange(result.text);
        caret = result.caret;
        void restoreCaret(caret);
      }
      return;
    }

    // In a list item the new line gets the next marker; any other new line stays the text
    // box's own. Never during IME composition.
    if (
      matchesShortcut(e, 'composer.newline') &&
      textareaEl &&
      continueListInTextarea(textareaEl)
    ) {
      e.preventDefault();
      caret = textareaEl.selectionStart;
      // The list command has restored both the selection and the pre-edit viewport.
      // Grow first if needed, then reveal the line, replacing any queued input frame.
      cancelReveal();
      syncComposerHeight(textareaEl);
      revealComposerLine(textareaEl);
      return;
    }

    if (matchesShortcut(e, 'composer.send')) {
      e.preventDefault();
      const command = attachments.length === 0 && parseBuiltinCommand(draft.trim());
      if (deniableApproval && !command) handleApprovalEnter(e.repeat);
      else void handleSubmit();
    }
  }
</script>

<!-- A picture of a message that a server on the web would be asked for: it waits for a click. -->
{#snippet webPicture(url: string)}
  <button
    type="button"
    class="iris-pill iris-focus-ring inline-flex max-w-full items-center gap-1.5 px-2 py-1 text-scaled-[10.5px]"
    title={url}
    data-held-picture
    onclick={() => allowRemote(url)}
  >
    <SidebarIcon name="image" size={12} class="iris-dim" />
    <span class="truncate">{remoteLoadLabel(url)}</span>
  </button>
{/snippet}

{#snippet stopButton()}
  <button
    type="button"
    disabled={stopping}
    class="iris-btn-danger px-3 py-1 text-xs font-medium disabled:opacity-50 {viewport.compact ? 'iris-composer-icon-button' : ''}"
    onclick={() => void handleStop()}
    title="Stop active run (/stop)"
    aria-label={viewport.compact ? (stopping ? 'Stopping…' : 'Stop') : undefined}
    data-stop-button
  >
    {#if viewport.compact}
      <svg viewBox="0 0 16 16" class="h-4 w-4" fill="currentColor" aria-hidden="true">
        <rect x="3" y="3" width="10" height="10" rx="2" />
      </svg>
    {:else}
      {stopping ? 'Stopping…' : 'Stop'}
    {/if}
  </button>
{/snippet}

<svelte:window
  onkeydown={handleWindowKeydown}
  onclick={handleWindowClick}
  onbeforeprint={() => {
    if (hiddenTurnCount > 0) flushTurnWindow();
  }}
/>

<!-- Files dragged in from the file manager are followed by the app shell, which finds this
     area by its `data-folder-drop` mark and hands the dropped paths over. In a browser there
     is no app shell and no path: the page takes the dropped files itself and sends them. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  bind:this={workspaceEl}
  class="relative flex min-h-0 flex-1 flex-col"
  data-folder-drop="chat"
  ondragenter={(e) => {
    if (inBrowser && dragHasFiles(e)) deviceDropDepth += 1;
  }}
  ondragleave={(e) => {
    if (inBrowser && dragHasFiles(e)) deviceDropDepth = Math.max(0, deviceDropDepth - 1);
  }}
  ondragover={(e) => {
    if (inBrowser && dragHasFiles(e)) e.preventDefault();
  }}
  ondrop={handleDeviceDrop}
>
  {#if inBrowser}
    <input
      bind:this={deviceFileInput}
      type="file"
      multiple
      hidden
      tabindex="-1"
      aria-hidden="true"
      data-device-file-input
      onchange={handleDeviceFilesPicked}
    />
  {/if}
  {#if dropActive || deviceDropDepth > 0}
    <div
      class="iris-drag-overlay pointer-events-none absolute inset-3 z-40 flex flex-col items-center justify-center gap-1 rounded-xl text-sm font-medium"
      data-chat-drop-overlay
    >
      <SidebarIcon name="upload" size={22} />
      <span>Drop to attach to this message</span>
      <span class="text-xs font-normal iris-muted">Pictures, text and code, or any other file</span>
    </div>
  {/if}

  <!-- Session header: one row. The title, then the session's pills, then the workspace rail
       toggle at the edge the rail opens from. The title has priority: when the row is too
       narrow the pills give way from the last one back (older-chat mark, branch, project,
       host, agent) and only then is the title cut short. A pill that does not fit wraps to
       a second line the pill strip clips, so no pill is ever drawn in part; the tooltip of
       the title names the full set. -->
  <div class="iris-chat-header flex shrink-0 items-center gap-2 px-4 py-1.5 compact:gap-[9px] compact:px-3 compact:py-[2px]" data-chat-header>
    <div class="flex min-w-0 flex-1 items-center gap-2" data-chat-header-row>
      {#if session.titlePending}
        <!-- The name is being written: a quiet placeholder, never a truncated prompt. -->
        <h1
          class="iris-title-naming min-w-0 truncate text-sm italic iris-dim"
          data-title-state="naming"
          data-step-motion
          title={headerTooltip}
        >
          <span class="sr-only">Naming this session</span>
          <span aria-hidden="true">{session.title}</span>
        </h1>
      {:else}
        <h1 class="min-w-0 truncate text-sm font-semibold iris-ink" title={headerTooltip}>
          {#if viewport.compact}
            <!-- A phone has no tooltip and no room for the pills: a tap shows them all. -->
            <button
              type="button"
              class="iris-focus-ring flex min-h-[44px] w-full flex-col justify-center rounded text-left"
              aria-expanded={detailsOpen}
              aria-controls="chat-header-details"
              data-header-title
              onclick={() => (detailsOpen = !detailsOpen)}
            >
              <span class="block w-full truncate">{session.title}</span>
              {#if decisionOrigin}
                <span
                  class="block w-full truncate text-scaled-[11px] font-normal leading-tight iris-muted"
                  data-header-compact-origin
                >
                  {decisionOrigin}
                </span>
              {/if}
            </button>
          {:else}{session.title}{/if}
        </h1>
      {/if}
      {#if session.pinned}
        <span class="shrink-0 text-xs" style="color: var(--warn);" title="Pinned">★</span>
      {/if}
      {#if workHandle}
        <!-- On a phone the work beside the chat is counted here instead of at its edge. -->
        <button
          type="button"
          class="{workHandle.open ? 'iris-pill-active' : 'iris-pill'} iris-focus-ring iris-tap inline-flex h-[36px] min-w-[36px] shrink-0 items-center justify-center gap-1.5 px-2 font-mono text-scaled-[11px] tabular-nums {workHandle.active > 0 ? 'iris-ink' : 'iris-muted'}"
          aria-label={workHandle.label}
          aria-expanded={workHandle.open}
          title={workHandle.label}
          data-header-work
          onclick={workHandle.toggle}
        >
          {#if workHandle.active > 0}
            <span class="iris-activity-spinner" data-step-motion aria-hidden="true"></span>
          {:else}
            <SidebarIcon name="terminal" size={12} />
          {/if}
          {workHandle.active || workHandle.total}
        </button>
      {/if}
      {#if isRunning && viewport.compact}
        <!-- The status line of the turn says the same in words; the title needs the room. -->
        <span
          class="h-2 w-2 shrink-0 animate-pulse rounded-full {activeRun?.status === 'waiting_for_approval'
            ? 'iris-dot-warn-glow'
            : 'iris-dot-accent'}"
          role="img"
          aria-label={activeRun?.status === 'waiting_for_approval' ? 'Needs Approval' : 'Streaming'}
          data-header-running
          data-step-motion
        ></span>
      {:else if isRunning}
        <span
          class="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-scaled-[10px] font-medium {activeRun?.status === 'waiting_for_approval'
            ? 'iris-tint-warn'
            : 'iris-tint-accent'}"
        >
          <span
            class="h-1.5 w-1.5 animate-pulse rounded-full {activeRun?.status === 'waiting_for_approval'
              ? 'iris-dot-warn-glow'
              : 'iris-dot-accent'}"
            data-step-motion
          ></span>
          {activeRun?.status === 'waiting_for_approval' ? 'Needs Approval' : 'Streaming'}
        </span>
      {/if}
      <div class="iris-chat-header-pills text-scaled-[11px] iris-muted" data-chat-header-pills>
        <!-- Keeps the first line occupied, so a pill wider than the strip wraps out of sight. -->
        <span class="iris-chat-header-pills-stop" aria-hidden="true"></span>
        <span
          class="iris-agent-name inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 font-medium"
          style="{agentColorStyle(session.agentColor)}; background-color: {session.agentColor}24; box-shadow: inset 0 0 0 1px {session.agentColor}44;"
          data-header-pill="agent"
        >
          {session.agentName}
        </span>
        <span
          class="iris-pill shrink-0 whitespace-nowrap px-2 py-0.5 text-scaled-[10.5px] iris-muted"
          data-header-pill="host"
        >{hostName}</span>
        <span
          class="iris-pill inline-flex shrink-0 items-center gap-1 whitespace-nowrap px-2 py-0.5 text-scaled-[10.5px] {projectBadge.inferred
            ? 'iris-muted opacity-85'
            : 'iris-text'}"
          style={projectBadge.inferred ? 'border: 1px dashed var(--glass-hairline-strong);' : ''}
          title={projectBadge.tooltip}
          data-header-pill="project"
        >
          <span>{projectBadge.name}</span>
          {#if projectBadge.inferred}
            <span class="text-scaled-[9.5px] italic iris-dim">inferred</span>
          {/if}
        </span>
        {#if session.gitBranch}
          <span
            class="iris-pill shrink-0 whitespace-nowrap px-2 py-0.5 font-mono text-scaled-[10.5px] iris-muted"
            data-header-pill="branch"
          >
            {session.gitBranch}
          </span>
        {/if}
        {#if olderApiChat}
          <span
            class="iris-pill inline-flex shrink-0 items-center whitespace-nowrap px-2 py-0.5 text-scaled-[10px] italic iris-dim"
            style="border: 1px dashed var(--glass-hairline-strong);"
            title="Older HTTP-API chat. Still opens and accepts messages; background sub-agents wait for your next message."
            data-older-api-chat
          >
            Older chat
          </span>
        {/if}
      </div>
    </div>

    {#if !session.localOnly}
      <ChatJobsChip
        agentId={shownAgentId}
        hostId={currentHostId}
        sessionId={shownSessionId}
        turnActive={isRunning || session.status === 'running' || session.status === 'needs_approval'}
        {jobToolsDone}
        onOpenInCrons={onOpenJobInCrons}
      />
    {/if}

    {#if onToggleRail}
      <RailToggleButton open={railOpen} onToggle={onToggleRail} />
    {/if}
  </div>

  {#if detailsOpen && viewport.compact}
    <div
      id="chat-header-details"
      class="iris-hairline-b max-h-[45%] shrink-0 select-text [@media(max-height:499.98px)]:max-h-[35%] overflow-y-auto px-3 pb-3 pt-1 text-xs"
      data-header-details
    >
      <p class="text-sm font-semibold leading-snug iris-ink [overflow-wrap:anywhere]">{session.title}</p>
      <dl class="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 iris-text [overflow-wrap:anywhere]">
        <dt class="iris-dim">Agent</dt>
        <dd>{session.agentName}</dd>
        <dt class="iris-dim">Host</dt>
        <dd>{hostName}</dd>
        <dt class="iris-dim">Project</dt>
        <dd>{projectBadge.label}</dd>
        {#if session.cwd}
          <dt class="iris-dim">Folder</dt>
          <dd class="font-mono">{session.cwd}</dd>
        {/if}
        {#if session.gitBranch}
          <dt class="iris-dim">Branch</dt>
          <dd class="font-mono">{session.gitBranch}</dd>
        {/if}
      </dl>
      {#if olderApiChat}
        <p class="mt-2 iris-dim">
          Older HTTP-API chat. Still opens and accepts messages; background sub-agents wait for your next message.
        </p>
      {/if}
    </div>
  {/if}

  {#if historyError !== null}
    <div class="iris-tint-err mx-4 mt-2 flex items-center justify-between gap-2 rounded-xl p-3 text-xs" role="alert">
      <span class="min-w-0 break-words">Failed to load messages: {historyError}</span>
      {#if onReloadTranscript}
        <button type="button" class="iris-control shrink-0 px-2.5 py-1" onclick={() => onReloadTranscript(session)}>
          Retry
        </button>
      {/if}
    </div>
  {/if}

  {#if forkError}
    <div class="iris-tint-err mx-4 mt-2 flex items-center justify-between gap-2 rounded-xl p-3 text-xs" role="alert">
      <span class="min-w-0 break-words">{forkError}</span>
      <button type="button" class="iris-control px-2 py-1" onclick={() => (forkError = null)}>Dismiss</button>
    </div>
  {/if}

  {#if revealProblem}
    <div class="iris-tint-info mx-4 mt-2 flex items-center justify-between gap-2 rounded-xl p-3 text-xs" role="status">
      <span class="min-w-0 break-words">{revealProblem}</span>
      <button type="button" class="iris-control px-2 py-1" onclick={() => (revealProblem = null)}>Dismiss</button>
    </div>
  {/if}

  {#snippet spokenRows(rows: VoiceSpokenLine[] | undefined)}
    {#if rows}
      <div class="space-y-0.5 px-1" data-spoken-lines>
        {#each rows as row (row.id)}
          <p class="text-scaled-[11px] leading-relaxed iris-dim" data-spoken-line={row.speaker}>
            <span class="font-medium">{row.speaker === 'user' ? 'You said' : 'Voice'}:</span>
            {row.text}
          </p>
        {/each}
      </div>
    {/if}
  {/snippet}

  <!-- The floating worker and task lists share the transcript stage. -->
  <!-- In an empty new chat it is only the space above the heading. -->
  <div
    bind:this={stageEl}
    class="relative flex min-h-0 flex-col compact:overflow-hidden {newChat
      ? 'flex-[35_1_0px]'
      : liveApprovalCard || openQuestion || expiredApprovalCard
        ? 'flex-1'
        : 'flex-1 compact:min-h-14'}"
    data-chat-stage
  >
  <!-- Transcript Scroll Container -->
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    bind:this={transcriptEl}
    class="iris-chat-scroll-gutter relative flex-1 overflow-y-auto bg-transparent py-4"
    style:overflow-anchor={hiddenTurnCount > 0 || holdOverflowAnchor ? 'none' : undefined}
    data-zoom-scroll="follow"
    data-transcript-scroll
    onscroll={handleTranscriptScroll}
    onclick={handleTranscriptClick}
  >
    {#if loadingHistory && turns.length === 0}
      <div class="iris-chat-column space-y-3">
        {#each [1, 2, 3] as _}
          <div class="iris-skeleton h-16 animate-pulse rounded-xl"></div>
        {/each}
      </div>
    {:else if !newChat}
      <!-- A turn is: the user's bubble, an unboxed activity stream, the reply bubble. Stored
           turns and the turn in progress are the same structure and render the same way. -->
      <!-- One turn that cannot be drawn must not take the message box, or other chats, with it. -->
      <svelte:boundary onerror={(error) => console.error('The transcript could not be drawn', error)}>
      {#snippet failed(_error, reset)}
        <TranscriptError watch={historyTurns} onRetry={reset} />
      {/snippet}
      <div class="iris-chat-column space-y-4" data-zoom-anchors>
        {#if hiddenTurnCount === 0 && (hasMoreHistory || loadingOlderHistory || olderHistoryError)}
          <div class="flex items-center justify-center py-1" data-older-history-bar>
            {#if loadingOlderHistory}
              <span class="text-scaled-[11px] iris-muted">Loading earlier messages…</span>
            {:else if olderHistoryError}
              <div class="flex items-center gap-2 text-scaled-[11px] iris-muted">
                <span>Could not load earlier messages: {olderHistoryError}</span>
                <button
                  type="button"
                  class="iris-pill iris-focus-ring px-2.5 py-0.5 text-scaled-[11px] iris-ink"
                  onclick={() => void loadOlderHistory()}
                >
                  Retry
                </button>
              </div>
            {:else}
              <button
                type="button"
                class="iris-pill iris-focus-ring px-3 py-1 text-scaled-[11px] iris-muted hover:iris-ink"
                onclick={() => void loadOlderHistory()}
              >
                Load earlier messages
              </button>
            {/if}
          </div>
        {/if}
        {@render spokenRows(spokenByTurn.get(null))}
        {#each renderedTurns as turn, turnIndex (turn.id)}
          {@const tail = tailBlock(turn)}
          <div class="space-y-2.5" data-turn={turn.id} data-turn-outcome={turn.outcome}>
            {#each turn.blocks as block, blockIndex (block.id)}
              {@const boundary = block.kind !== 'activity' && onForkMessage && !session.localOnly ? block.boundary : undefined}
              {#if block.kind === 'user'}
                {@const userTimeMs = showTimestamps ? block.atMs : null}
                {@const hasUserCopy = block.text.trim().length > 0}
                {@const hasUserMenu = hasUserCopy || !!boundary}
                <div
                  class="iris-card-user {bubbleClass('user')} px-4 py-3 text-scaled-[13px] iris-ink"
                  class:iris-bubble-meta={userTimeMs !== null || hasUserCopy || (hasUserMenu && viewport.touch)}
                  data-block="user"
                  data-block-id={block.id}
                  use:menuTarget={messageMenu(
                    () => ({
                      kind: 'user',
                      text: block.text,
                      fork: boundary && { reason: forkReason(boundary), busy: forking, run: () => void forkHere(boundary) },
                    }),
                    chatMenuActions,
                  )}
                >
                  <span class="sr-only select-none">You</span>
                  {#if block.steer}
                    <div class="mb-1 select-none text-right text-scaled-[10px] font-semibold uppercase tracking-wider iris-accent-ink" data-steer-label>
                      {block.waitsFor === 'approval'
                        ? 'Steer · waiting for your approval'
                        : block.waitsFor === 'step'
                          ? 'Steer · waiting for this step'
                          : 'Steer'}
                    </div>
                  {/if}
                  {#if block.images.length > 0 || block.pictures.length > 0}
                    <div class="mb-2 flex flex-wrap justify-end gap-2" data-sent-pictures>
                      {#each block.images as imgUrl}
                        {@const held = heldAddress(imgUrl)}
                        {#if held}
                          {@render webPicture(held)}
                        {:else}
                          <button
                            type="button"
                            class="iris-focus-ring rounded-lg"
                            aria-label="Open picture"
                            onclick={() =>
                              previewSentPicture({ key: imgUrl, name: null, hash: null, path: null, thumbnail: imgUrl })}
                          >
                            <img
                              src={imgUrl}
                              alt="Attached to the message"
                              class="max-h-48 rounded-lg object-contain"
                              style="border: 1px solid var(--glass-hairline-strong);"
                            />
                          </button>
                        {/if}
                      {/each}
                      {#each block.pictures as picture, pictureIndex (pictureIndex)}
                        {@const src = pictureSource(picture)}
                        {@const held = src && heldAddress(src)}
                        {#if held}
                          {@render webPicture(held)}
                        {:else if src}
                          <button
                            type="button"
                            class="iris-focus-ring rounded-lg"
                            aria-label="Open {picture.name ?? 'picture'}"
                            title={picture.name ?? picture.path ?? undefined}
                            data-sent-picture={picture.hash ?? ''}
                            onclick={() => previewSentPicture(picture)}
                          >
                            <img
                              {src}
                              alt={picture.name ?? 'Attached to the message'}
                              class="max-h-48 rounded-lg object-contain"
                              style="border: 1px solid var(--glass-hairline-strong);"
                            />
                          </button>
                        {:else}
                          <span
                            class="iris-pill inline-flex items-center gap-1.5 px-2 py-1 text-scaled-[10.5px]"
                            title={picture.path ?? undefined}
                            data-sent-picture={picture.hash ?? ''}
                          >
                            <SidebarIcon name="image" size={12} class="iris-dim" />
                            {picture.name ?? 'Picture'}
                          </span>
                        {/if}
                      {/each}
                    </div>
                  {/if}
                  {#if block.files.length > 0}
                    <div class="mb-2 flex flex-wrap justify-end gap-1.5" data-sent-files>
                      {#each block.files as file, fileIndex (fileIndex)}
                        <button
                          type="button"
                          class="iris-pill iris-focus-ring inline-flex max-w-full items-center gap-1.5 px-2 py-1 text-scaled-[10.5px]"
                          title={[file.detail, file.path].filter(Boolean).join('\n') || file.name}
                          data-sent-file={file.kind}
                          data-sent-path={file.kind === 'file' && file.path ? encodeURIComponent(file.path) : undefined}
                          onclick={() => previewSentFile(file)}
                        >
                          <SidebarIcon
                            name={file.kind === 'folder' ? 'folder' : file.kind === 'url' ? 'link' : file.kind === 'text' ? 'text' : 'file'}
                            size={12}
                            class="iris-dim"
                          />
                          <span class="truncate">{file.name}</span>
                        </button>
                      {/each}
                    </div>
                  {/if}
                  {#if block.text}
                    <!-- One line on purpose: this text keeps its white space, so the markup adds none. -->
                    <div class="whitespace-pre-wrap break-words leading-relaxed" data-sent-text>{#each splitModelMentions(block.text, sentMentionTargets) as segment, segmentIndex (segmentIndex)}{#if segment.kind === 'mention'}<ModelMentionPill token={segment.text} target={segment.target} provider={segment.provider} routeName={segment.routeName} routeModel={segment.routeName ? segment.model : null} />{:else}{segment.text}{/if}{/each}</div>
                  {/if}
                  <MessageTime atMs={userTimeMs} nowMs={clockMs} side="user" copyText={block.text} menu={hasUserMenu} />
                </div>
              {:else if block.kind === 'reply'}
                {@const bubbleWidth = assistantBubbleWidth({
                  text: block.text,
                  hasImages: block.images.length > 0,
                  streaming: turn.live && turn.outcome === 'running',
                })}
                {@const replyTimeMs = showTimestamps ? block.atMs : null}
                {@const isLastReplyInTurn = !turn.blocks.slice(blockIndex + 1).some((b) => b.kind === 'reply')}
                {@const replyTokens =
                  block.tokenCount && block.tokenCount > 0
                    ? block.tokenCount
                    : isLastReplyInTurn && isCurrentLiveTurn(turn)
                      ? usageTotalTokens(activeRun?.usage)
                      : !turn.ephemeral && isLastReplyInTurn && turnIndex === renderedTurns.length - 1
                        ? (usageTotalTokens(lastUsage) ??
                          (sessionMetrics?.bridgeAvailable &&
                          sessionMetrics.source !== 'none' &&
                          sessionMetrics.tokenScope === 'turn'
                            ? (sessionMetrics.tokens.total ??
                              ((sessionMetrics.tokens.prompt ?? 0) + (sessionMetrics.tokens.output ?? 0) || null))
                            : null))
                        : null}
                <div
                  class="iris-card {bubbleClass('assistant', bubbleWidth)} px-4 py-3 text-scaled-[13px] iris-text"
                  data-block="reply"
                  data-block-id={block.id}
                  use:menuTarget={messageMenu(
                    () => ({
                      kind: 'reply',
                      text: block.text,
                      fork: boundary && { reason: forkReason(boundary), busy: forking, run: () => void forkHere(boundary) },
                    }),
                    chatMenuActions,
                  )}
                >
                  <MessageTime
                    atMs={replyTimeMs}
                    nowMs={clockMs}
                    side="assistant"
                    name={block.roleLabel ?? session.agentName}
                    copyText={block.text}
                    menu
                  />
                  {#if block.text}
                    <ReplyMarkdown
                      text={block.text}
                      agentId={session.agentId}
                      cwd={session.cwd}
                      streaming={turn.live && turn.outcome === 'running'}
                      onPreview={(subject) => {
                        previewSubject = subject;
                      }}
                    />
                  {/if}
                  {#if block.images.length > 0}
                    <div class="mt-2 flex flex-wrap gap-2">
                      {#each block.images as imgUrl}
                        {@const held = heldAddress(imgUrl)}
                        {#if held}
                          {@render webPicture(held)}
                        {:else}
                          <button
                            type="button"
                            class="iris-focus-ring rounded-lg"
                            aria-label="Open picture"
                            onclick={() =>
                              (previewSubject = {
                                fullscreen: true,
                                title: 'Assistant image',
                                details: imgUrl.startsWith('data:') ? [] : [imgUrl],
                                load: async () => ({ kind: 'image', url: imgUrl }),
                              })}
                          >
                            <img
                              src={imgUrl}
                              alt="Assistant attachment"
                              class="max-h-72 rounded-lg object-contain"
                              style="border: 1px solid var(--glass-hairline-strong);"
                            />
                          </button>
                        {/if}
                      {/each}
                    </div>
                  {/if}
                  {#if showUsage}
                    <MessageUsage tokens={replyTokens} onOpen={onOpenUsage} />
                  {/if}
                </div>
              {:else}
                <ActivityStream
                  {block}
                  mode={activityDetail}
                  choice={foldChoices[block.id]}
                  {expandedItems}
                  live={isLiveTail(turn, blockIndex) && liveStatus && turn.startedAtMs !== null
                    ? { status: liveStatus, startedAtMs: turn.startedAtMs }
                    : null}
                  onToggle={(open) => setFoldChoice(block.id, open)}
                  onToggleItem={toggleItem}
                  onOpenFile={openStepFile}
                  onSeeInChanges={onOpenSessionChanges}
                  isFileInChanges={isStepFileInChanges}
                />
              {/if}
            {/each}

            {#if tail && liveStatus && turn.startedAtMs !== null}
              <ActivityStream
                block={tail}
                mode={activityDetail}
                choice={undefined}
                {expandedItems}
                live={{ status: liveStatus, startedAtMs: turn.startedAtMs }}
                onToggle={() => {}}
                onToggleItem={toggleItem}
                onOpenFile={openStepFile}
                onSeeInChanges={onOpenSessionChanges}
                isFileInChanges={isStepFileInChanges}
              />
            {/if}

            {#each noticesForTurn(modelNotices, turn.id, liveTurnId) as notice (notice.runId)}
              <ModelNoticeLine {notice} />
            {/each}
            {@render spokenRows(spokenByTurn.get(turn.id))}

            {#if activeRun && isCurrentLiveTurn(turn)}
              {#if activeRun.pendingSteer}
                <div class="iris-tint-warn flex items-center justify-between gap-2 rounded-lg px-3 py-1.5 text-xs">
                  <span class="truncate">Undelivered steer: "{activeRun.pendingSteer}"</span>
                  <button
                    type="button"
                    class="iris-btn-warn shrink-0 px-2 py-0.5 text-scaled-[11px]"
                    onclick={() => {
                      onDraftChange(activeRun.pendingSteer ?? '');
                      composerField?.focus();
                    }}
                  >
                    Restore to composer
                  </button>
                </div>
              {/if}
              {#if isRunTerminal(activeRun.status) && (activeRun.status === 'failed' || activeRun.status === 'interrupted' || activeRun.pendingSteer)}
                <div class="flex justify-end">
                  <button
                    type="button"
                    class="iris-wash-hover rounded px-1.5 py-0.5 text-scaled-[10.5px] iris-dim pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
                    title="Clear this notice; the turn stays in the transcript"
                    onclick={onDismissRun}
                  >
                    Dismiss
                  </button>
                </div>
              {/if}
            {/if}
            {#if subagentRoster}
              {@const turnBatches = anchoredSubagents?.byTurnId.get(turn.id) ?? []}
              {#if turnBatches.length > 0}
                <SubagentActivityGroup
                  roster={{
                    supported: subagentRoster.supported,
                    items: turnBatches.flatMap((batch) => batch.items),
                  }}
                  onCompare={onCompareSubagents}
                />
              {/if}
            {/if}
          </div>
        {/each}
        {#if subagentRoster && anchoredSubagents && anchoredSubagents.unanchored.length > 0}
          <SubagentActivityGroup
            roster={{
              supported: subagentRoster.supported,
              items: anchoredSubagents.unanchored.flatMap((batch) => batch.items),
            }}
            onCompare={onCompareSubagents}
          />
        {/if}
      </div>
      </svelte:boundary>
    {/if}

    <!-- State changes of the turn in progress, for screen readers. Lines and the timer
         are not announced. -->
    <div class="sr-only" role="status" aria-live="polite">{announcement}</div>

    {#if !pinnedToBottom}
      <button
        type="button"
        class="iris-pill iris-jump-latest sticky bottom-3 left-1/2 -translate-x-1/2 px-3 py-1 text-scaled-[11px]"
        onclick={() => {
          pinnedToBottom = true;
          scrollToBottom(true);
        }}
      >
        ↓ Jump to latest
      </button>
    {/if}
  </div>
  {#key JSON.stringify([session.hostId, viewKey])}
    <SubagentStage
      roster={subagentRoster}
      anchored={anchoredSubagents}
      agentId={session.agentId}
      sessionId={session.id}
      turnActive={isRunning || session.status === 'running' || session.status === 'needs_approval'}
      updatedAt={session.updatedAt}
      onCompare={onCompareSubagents}
      onWorkHandle={(handle) => (workHandle = handle)}
    />
  {/key}
  </div>

  {#if newChat}
    <h2
      class="iris-chat-static-gutter shrink-0 break-words pb-3 text-center text-scaled-[24px] font-semibold leading-tight tracking-tight iris-ink compact:pt-3 compact:text-scaled-[20px]"
      data-new-chat-heading
    >
      What should {session.agentName} work on?
    </h2>
  {/if}

  <!-- Composer Area: at the bottom, or in the middle of an empty new chat. The elements stay
       the same when the first message moves it, so the box keeps its cursor. -->
  <!-- What stands over the box (an approval, a waiting message) can be taller than a phone,
       more so on its side. Then this area ends at the bottom of the window, where Stop is, and
       scrolls up to the rest; in a new chat it starts at the text. It cannot scroll with a palette open, which stands outside it. -->
  <div
    class="iris-chat-static-gutter bg-transparent pb-3.5 pt-2 {viewport.compact
      ? `flex min-h-0 shrink ${newChat ? 'flex-col' : 'flex-col-reverse'}`
      : 'shrink-0'}"
    class:iris-composer-dock-scroll={viewport.compact && !showMentionPalette && !showSlashPalette}
    data-composer-dock
  >
    <!-- The message box takes the same share of the same column as a long message. -->
    <div class="iris-chat-column shrink-0">
    <div
      bind:this={composerColumnEl}
      class="iris-composer-column relative"
      class:iris-composer-new-chat={newChat}
      data-palette-side={newChat ? 'below' : 'above'}
      style={paletteMaxHeight !== null ? `--iris-palette-max-h: ${paletteMaxHeight}px;` : undefined}
    >
      {#if liveApprovalCard}
        {@const card = liveApprovalCard}
        {#key liveApprovalKey}
          <ApprovalCard
            approval={card}
            submitting={approving}
            waiting={activeRun?.pendingApproval ? (activeRun.queuedApprovals?.length ?? 0) : 0}
            reasoningShown={activityDetail !== 'hidden'}
            mayBeSubagent={subagentRoster?.items.some((item) => isSubagentActive(item.status)) ?? false}
            room={() => (transcriptEl?.clientHeight ?? 0) - 56}
            origin={decisionOrigin}
            stale={liveApprovalIsStale}
            staleDetail={liveApprovalIsStale ? externalApprovalStaleDetail : null}
            onRefresh={onRefreshApprovals}
            onRespond={handleApprovalResponse}
            onExpire={() => onApprovalExpired?.(card)}
            onDismiss={() => onDismissApproval?.(card)}
          />
        {/key}
      {:else if openQuestion}
        {#key openQuestion.requestId}
          <QuestionCard question={openQuestion} submitting={answering} onAnswer={handleQuestionAnswer} />
        {/key}
      {:else if expiredApprovalCard}
        {@const card = expiredApprovalCard}
        <ApprovalCard
          approval={card}
          submitting={false}
          origin={decisionOrigin}
          onRespond={async () => {}}
          onDismiss={() => onDismissApproval?.(card)}
        />
      {/if}
      {#if showMentionPalette}
        <MentionPalette
          models={mentionModels}
          items={mentionItems}
          selectedIndex={mentionIndex}
          loading={mentionLoading}
          message={mentionMessage}
          onSelectModel={applyModelMention}
          onSelect={applyMention}
          onHover={(i) => (mentionIndex = i)}
        />
      {/if}
      {#if showSlashPalette}
        <SlashPalette
          items={slashItems}
          selectedIndex={slashIndex}
          {loadingSkills}
          onSelect={applySlashItem}
          onHover={(i) => (slashIndex = i)}
        />
      {/if}

      {#if needsAutoFork && !isRunning}
        <div class="iris-card-subtle mb-2 flex items-center justify-between gap-2 px-3 py-1.5 text-scaled-[11px] iris-muted">
          <span>
            Originated in <code class="iris-ink">{session.source}</code> (read-only over :8642) — sending a message will automatically fork it into an Iris session with full history.
          </span>
        </div>
      {/if}

      {#if composerError}
        <div class="iris-tint-err mb-2 flex items-center justify-between rounded-lg px-3 py-1.5 text-xs">
          <span>{composerError}</span>
          <button
            type="button"
            class="iris-wash-hover rounded px-1.5"
            onclick={() => (composerError = null)}
          >
            ×
          </button>
        </div>
      {/if}

      {#if approvalNote}
        <div class="iris-tint-info mb-2 rounded-lg px-3 py-1.5 text-xs" role="status" data-approval-note>
          {approvalNote.text}
        </div>
      {/if}

      {#if requestNotice}
        <div class="iris-tint-info mb-2 flex items-center gap-2 rounded-lg px-3 py-1.5 text-xs" role="status" data-request-notice>
          <SidebarIcon name="bookmark" size={13} />
          <span>{requestNotice}</span>
        </div>
      {/if}

      {#if visionNote}
        <div class="iris-tint-warn mb-2 flex items-center gap-2 rounded-lg px-3 py-1.5 text-xs" role="status" data-vision-note>
          <SidebarIcon name="warning" size={13} />
          <span>{visionNote}</span>
        </div>
      {/if}

      {#if held}
        <HeldMessageRow
          {held}
          agentName={session.agentName}
          running={isRunning}
          busy={sending}
          onSend={onSendHeld}
          onEdit={onEditHeld}
          onRemove={onRemoveHeld}
        />
      {/if}

      {#if draftModelMentions.length > 0}
        <div
          class="mb-2 flex flex-wrap items-center gap-1.5 text-scaled-[11px]"
          data-model-mention-chips
        >
          <span class="iris-dim">Sub-agent models:</span>
          {#each draftModelMentions as mention (mention.token)}
            <span class="iris-pill inline-flex items-center gap-1 px-2 py-0.5 iris-ink">
              <ModelLabel model={mention.model} provider={mention.provider} size="dense" />
              <button
                type="button"
                class="iris-dim hover:iris-ink"
                aria-label={`Remove ${mention.token}`}
                onclick={() => onDraftChange(removeModelMention(draft, mention.token))}
              >
                ×
              </button>
            </span>
          {/each}
          {#if delegationRouting?.supported && delegationRouting.configured === 'default'}
            <span class="iris-tint-warn rounded px-1.5 py-0.5 text-scaled-[10.5px]" data-model-routing-warn>
              @model routing is off — workers will use the default model
            </span>
            {#if hasIrisModelsBackend(delegationRouting)}
              <button
                type="button"
                class="iris-control px-2 py-0.5 text-scaled-[10.5px]"
                disabled={enablingModelRouting}
                onclick={() => void enableIrisModelRouting()}
              >
                {enablingModelRouting ? 'Enabling…' : 'Enable @model routing'}
              </button>
            {/if}
          {:else if delegationRouting?.blockedReason}
            <span class="iris-tint-warn rounded px-1.5 py-0.5 text-scaled-[10.5px]">
              {delegationRouting.blockedReason}
            </span>
          {:else if routingEnabledMidSession}
            <span class="iris-tint-warn rounded px-1.5 py-0.5 text-scaled-[10.5px]" data-model-routing-mid-session>
              Enabled for new chats — apply to this chat before sending
            </span>
            <button
              type="button"
              class="iris-control px-2 py-0.5 text-scaled-[10.5px]"
              disabled={applyingModelRoutingNow || isRunning}
              onclick={() => void applyModelRoutingToCurrentChat()}
            >
              {applyingModelRoutingNow ? 'Applying…' : 'Apply to this chat'}
            </button>
          {/if}
        </div>
      {/if}

      {#if steerChipsNotice}
        <div
          class="iris-tint-warn mb-2 flex flex-wrap items-center gap-2 rounded-lg px-3 py-1.5 text-xs"
          role="status"
          data-steer-attachments-note
        >
          <SidebarIcon name="warning" size={13} />
          <span class="min-w-0 flex-1 max-sm:basis-4/5">{steerChipsNotice}</span>
          <button
            type="button"
            class="iris-control shrink-0 px-2 py-0.5 text-scaled-[11px]"
            disabled={stopSend !== null || sending}
            title="Stop the run, then send the message with its attachments"
            data-steer-stop-send
            onclick={() => void handleStopAndSend()}
          >
            {stopSend ? 'Stopping…' : 'Stop & send'}
          </button>
          {#if stopSend}
            <button
              type="button"
              class="iris-wash-hover shrink-0 rounded px-2 py-0.5 text-scaled-[11px]"
              title="Do not send when the run stops"
              data-steer-stop-send-cancel
              onclick={() => (stopSend = null)}
            >
              Cancel
            </button>
          {:else}
            <button
              type="button"
              class="iris-wash-hover shrink-0 rounded px-2 py-0.5 text-scaled-[11px]"
              title="Leave the attachments here and send them with your next message"
              data-steer-keep
              onclick={() => (keptChipsFor = viewKey)}
            >
              Keep for next message
            </button>
          {/if}
        </div>
      {/if}

      {#if attachments.length > 0}
        <AttachmentChips
          chips={attachments}
          onRemove={removeAttachment}
          onPreview={previewChip}
          onRetry={(chip) => void startUpload(viewKey, session.agentId, chip)}
        />
      {/if}

      {#if compaction}
        <CompactionMeter {compaction} />
      {/if}

      <div
        bind:this={composerEl}
        class="iris-composer relative {newChat ? 'p-3 compact:p-2' : 'p-2'}"
        class:iris-composer-resizing={composerDragging}
        class:iris-composer-one-line={oneLine}
        data-composer
      >
        <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
        <div
          class="iris-composer-resize"
          hidden={oneLine}
          class:iris-composer-resize-active={composerDragging}
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize message composer"
          aria-valuemin={composerMinHeight}
          aria-valuemax={composerMaxHeight}
          aria-valuenow={composerCurrentHeight}
          aria-valuetext={composerManualFloor === null ? 'Automatic height' : `${composerCurrentHeight} pixels tall`}
          tabindex="0"
          title="Drag to resize composer. Double-click to reset to automatic height."
          data-composer-resize
          onpointerdown={startComposerResize}
          onpointermove={moveComposerResize}
          onpointerup={endComposerResize}
          onpointercancel={endComposerResize}
          ondblclick={resetComposerHeight}
          onkeydown={handleComposerResizeKeydown}
        >
          <span class="iris-composer-resize-grip" aria-hidden="true"></span>
        </div>
        <textarea
          bind:this={textareaEl}
          value={draft}
          oninput={(e) => {
            const el = e.currentTarget as HTMLTextAreaElement;
            caret = el.selectionStart;
            onDraftChange(el.value);
            syncComposerHeight(el, {
              mayShrink: e instanceof InputEvent && e.inputType === 'insertFromPaste',
            });
            if (!(e instanceof InputEvent && e.isComposing)) requestReveal();
          }}
          onfocus={() => (composerOpen = true)}
          oncompositionstart={() => { composing = true; cancelReveal(); }}
          oncompositionend={() => { composing = false; syncComposerHeight(textareaEl); requestReveal(); }}
          onblur={cancelReveal}
          onpointerdown={cancelReveal}
          onwheel={cancelReveal}
          onkeydown={handleComposerKeydown}
          onkeyup={trackCaret}
          onclick={trackCaret}
          onselect={trackCaret}
          onpaste={handlePaste}
          rows="2"
          placeholder={deniableApproval
            ? viewport.compact
              ? 'Reply to deny and say why…'
              : 'The agent is waiting for your approval. Reply to deny and tell it why…'
            : isRunning
            ? viewport.compact
              ? 'Send a correction…'
              : 'Steer this run…'
            : `Message ${session.agentName}…`}
          class="{editorSize} max-h-[672px] w-full resize-none overflow-y-hidden bg-transparent px-2 py-1 leading-relaxed iris-ink focus:outline-none compact:text-base"
        ></textarea>
        <div
          bind:this={mentionEl}
          hidden
          contenteditable="plaintext-only"
          role="textbox"
          aria-multiline="true"
          aria-label={deniableApproval ? 'The agent is waiting for your approval. Reply to deny and tell it why' : isRunning ? 'Steer this run' : `Message ${session.agentName}`}
          tabindex="0"
          oninput={(e) => {
            const el = e.currentTarget;
            caret = draftSelection(el).start;
            onDraftChange(draftText(el));
            syncComposerHeight(el, {
              mayShrink: e instanceof InputEvent && e.inputType === 'insertFromPaste',
            });
            if (!composing) requestReveal();
          }}
          onfocus={() => (composerOpen = true)}
          oncompositionstart={() => { composing = true; cancelReveal(); }}
          oncompositionend={() => { composing = false; syncComposerHeight(mentionEl); requestReveal(); }}
          onblur={cancelReveal}
          onpointerdown={cancelReveal}
          onwheel={cancelReveal}
          onkeydown={handleComposerKeydown}
          onkeyup={trackCaret}
          onclick={trackCaret}
          onpaste={handlePaste}
          class="{editorSize} max-h-[672px] w-full resize-none overflow-x-hidden overflow-y-hidden whitespace-pre-wrap break-words bg-transparent px-2 py-1 leading-relaxed iris-ink focus:outline-none compact:text-base"
        ></div>

        {#if oneLine}
          <span class="truncate px-2 pb-1 text-scaled-[11px] iris-muted" data-composer-summary>{composerSummary}</span>
        {/if}

        {#if voice}
          <VoiceCallLine call={voice.call} onRetry={onVoiceStart} />
          <VoiceModelNote hostId={session.hostId} engine={voice.engines.chosen?.engine} />
        {/if}
        <!-- On a phone held upright the setup controls take a line of their own, where names
             shorten and scrolling sideways is only the last resort; the send actions follow
             on the next line (app.css, "The two rows of the message box"). Elsewhere the
             send actions move to a second line when the strip has no room to be read beside
             them (glass.css). -->
        <div class="flex flex-wrap items-center justify-between gap-2" data-composer-bar>
          <div class="flex min-w-0 max-w-full items-center overflow-x-auto [scrollbar-width:none] max-sm:w-full" data-composer-setup>
            <AttachMenu
              bind:open={attachMenuOpen}
              entries={attachMenuEntries}
              recents={recents.slice(0, MENU_RECENTS)}
              shortcutLabel={shortcutLabel('composer.openAttachMenu')}
              focusOnClose={() => composerField}
              onAction={handleAttachAction}
              onRecent={(file) => {
                composerError = null;
                void attachPaths([file.path], 'recent');
              }}
            />
            {#if attachBusy > 0}
              <span class="shrink-0 text-scaled-[10px] iris-dim" role="status">Attaching…</span>
            {/if}
            {#if !oneLine}
            <!-- Agent, folder and model read as one set. Agent and folder can be changed
                 until the first message is sent; after that they are shown as fixed. -->
            <SessionAgentControl
              {hosts}
              {agents}
              agentId={session.agentId}
              agentName={session.agentName}
              agentColor={session.agentColor}
              editable={setupEditable}
              triggerClass={SETUP_TRIGGER_CLASS}
              triggerOpenClass={SETUP_TRIGGER_OPEN_CLASS}
              fixedClass={SETUP_FIXED_CLASS}
              focusOnClose={() => composerField}
              onSelect={onSelectAgent}
            />
            <SessionFolderControl
              view={folderView}
              cwd={session.cwd}
              {folderAuto}
              editable={setupEditable}
              host={sessionHost}
              agentName={session.agentName}
              agentDefault={sessionAgent?.defaultProject?.trim() || null}
              {projects}
              {recentFolders}
              triggerClass={SETUP_TRIGGER_CLASS}
              triggerOpenClass={SETUP_TRIGGER_OPEN_CLASS}
              fixedClass={SETUP_FIXED_CLASS}
              focusOnClose={() => composerField}
              onSelect={onSelectFolder}
            />
            <!-- Per-session model picker; the popover opens upward from its trigger -->
            <ModelPicker
              bind:open={modelPickerOpen}
              title="Session Model & Provider"
              activeLabel="active"
              showReasoning
              {reasoningEffort}
              {usualEffort}
              prefer="above"
              defaultOption={session.localOnly
                ? {
                    label: 'Agent default',
                    triggerOrder: 'model-only',
                    hint: 'Start on the model the agent is configured to use.',
                    model: modelOptions?.model ?? null,
                    provider: modelOptions?.provider ?? null,
                  }
                : null}
              currentModel={pickerModel}
              currentProvider={pickerProvider}
              serving={fallbackMarker?.serving ?? null}
              options={modelOptions}
              localModelContext={{ agentId: session.agentId, sessionKey: viewKey }}
              favorites={favoriteModels}
              loading={loadingModelOptions}
              saving={savingModel}
              error={modelError}
              placeholder="Model"
              triggerSize="dense"
              showProvider={false}
              triggerClass="iris-control inline-flex min-w-0 max-w-55 items-center gap-1 px-2 py-1 text-scaled-[11px] compact:px-2.5 compact:py-2 compact:text-scaled-[12.5px]"
              triggerOpenClass="iris-control-active inline-flex min-w-0 max-w-55 items-center gap-1 px-2 py-1 text-scaled-[11px] compact:px-2.5 compact:py-2 compact:text-scaled-[12.5px]"
              triggerAriaLabel={fallbackSentence
                ? `Session model: ${composerModelName}. ${fallbackSentence}. Change model`
                : `Session model: ${composerModelName}. Change model`}
              triggerTitle={fallbackSentence
                ? fallbackSentence
                : 'Change model or reasoning effort for this session (/model)'}
              focusOnClose={() => composerField}
              onClose={() => (modelError = null)}
              onRefresh={onRefreshModels}
              onOpenProviders={onOpenProviders ? () => onOpenProviders(session.hostId, session.agentId) : null}
              onToggleFavorite={(fav) => void handleToggleFavorite(fav)}
              onSelect={handleModelSelection}
            />
            {#if canChooseSpeed}
              <button
                type="button"
                class="iris-control inline-flex shrink-0 items-center gap-1 px-2 py-1 text-scaled-[11px] compact:py-2"
                class:iris-control-active={session.fast === true}
                aria-label="Fast mode"
                data-fast-toggle
                aria-pressed={session.fast === true}
                title="Fast mode for this session. May cost more or use your limits faster."
                disabled={savingModel || isRunning}
                onclick={() => {
                  if (!speedProvider || !speedModel) return;
                  void handleModelSelection({ provider: speedProvider, model: speedModel,
                    reasoningEffort: reasoningEffort ?? undefined, fast: !session.fast,
                  }).catch((err) => { composerError = err instanceof Error ? err.message : String(err); });
                }}
              >
                <svg viewBox="0 0 16 16" class="h-3 w-3 shrink-0" fill={session.fast ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true">
                  <path d="M9 1.8 3.8 9h4l-1 5.2L12.2 7h-4z" />
                </svg>
                Fast
              </button>
            {/if}
            {/if}
          </div>

          <div class="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1.5" data-composer-actions>
            {#if oneLine && isRunning}
              {@render stopButton()}
            {:else if oneLine}
              <!-- Nothing is written yet, so there is nothing to send: this opens the box. -->
              <button
                type="button"
                class="iris-btn-primary iris-composer-icon-button"
                aria-label="Write a message"
                data-composer-open
                onclick={() => composerField?.focus()}
              >
                <svg viewBox="0 0 16 16" class="h-5 w-5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M8 13V3M3.75 7.25 8 3l4.25 4.25" />
                </svg>
              </button>
            {:else}
            <ContextRing metrics={sessionMetrics} {lastUsage} sessionModel={session.model} {onOpenUsage} />
            {#if voice}
              <VoiceControl call={voice.call} engines={voice.engines} onStart={onVoiceStart} />
            {/if}
            {#if showRunSend}
              {#if onHold}
                <button
                  type="button"
                  disabled={steering || stopSend !== null || attachBusy > 0 || held?.state === 'sending' || (!draft.trim() && attachments.length === 0)}
                  class="iris-btn-info whitespace-nowrap px-3 py-1 text-xs font-medium disabled:opacity-40"
                  onclick={handleHold}
                  title={held
                    ? 'Add this to the message that waits until the agent has finished'
                    : 'Hold this message and send it when the agent has finished'}
                  aria-label={viewport.compact ? 'Send when done' : undefined}
                  data-hold-button
                >
                  {viewport.compact ? 'When done' : 'Send when done'}
                </button>
              {/if}
              <button
                type="button"
                disabled={steering || stopSend !== null || (!draft.trim() && !(canSteerAttachments && attachments.length > 0))}
                class="iris-btn-info px-3 py-1 text-xs font-medium disabled:opacity-40"
                onclick={() => void handleSubmit()}
                title={attachments.length > 0 && !canSteerAttachments
                  ? 'Steer with the text only; attachments stay for a normal message'
                  : blockingApproval
                    ? 'The agent reads this after you have answered the approval request'
                    : 'Inject steering guidance mid-turn'}
                aria-label={viewport.compact && steering
                  ? 'Steering…'
                  : viewport.compact && blockingApproval
                    ? 'Send after I answer'
                    : undefined}
                data-steer-button
              >
                {#if blockingApproval}
                  {viewport.compact ? 'After I answer' : 'Send after I answer'}
                {:else}
                  {steering && !viewport.compact ? 'Steering…' : 'Steer'}
                {/if}
              </button>
              {#if deniableApproval}
                <button
                  type="button"
                  disabled={steering || approving || stopSend !== null || attachBusy > 0 || (!draft.trim() && !(canSteerAttachments && attachments.length > 0))}
                  class="iris-btn-primary whitespace-nowrap px-3 py-1 text-xs font-medium disabled:opacity-40"
                  onclick={() => void handleDenyAndSend()}
                  title={activeRun?.queuedApprovals?.length
                    ? `Deny this request and send your message. ${activeRun.queuedApprovals.length} more ${activeRun.queuedApprovals.length === 1 ? 'request waits' : 'requests wait'} for an answer`
                    : 'Deny this request, so that the agent reads your message now'}
                  data-deny-send-button
                >
                  {steering && approving ? 'Sending…' : 'Deny & send'}
                </button>
              {/if}
            {/if}
            {#if isRunning}
              {@render stopButton()}
            {:else}
              {#if session.localOnly && newChatTargetLabel}
                <span
                  class="inline-flex max-w-48 items-center gap-1.5 truncate text-scaled-[11px] iris-muted"
                  title="Starts a new chat on {newChatTargetLabel}"
                  data-composer-target
                >
                  <span
                    class="h-1.5 w-1.5 shrink-0 rounded-full"
                    style="background-color: {session.agentColor};"
                    aria-hidden="true"
                  ></span>
                  <span class="truncate">{newChatTargetLabel}</span>
                </span>
              {/if}
              {@const sendLabel = sending ? 'Sending…' : needsAutoFork ? 'Fork & Send' : 'Send'}
              <!-- An arrow says "send" on its own; that sending also forks has to be said. -->
              {@const sendCircle = !viewport.compact && !needsAutoFork}
              <button
                type="button"
                disabled={sending || held?.state === 'sending' || attachBusy > 0 || (!draft.trim() && attachments.length === 0)}
                class="iris-btn-primary shrink-0 whitespace-nowrap px-3.5 py-1 text-xs disabled:opacity-40"
                title={sendCircle ? `${sendLabel} (Enter)` : undefined}
                data-send-circle={sendCircle ? '' : undefined}
                onclick={() => void handleSubmit()}
              >
                {#if sendCircle}
                  <span class="sr-only">{sendLabel}</span>
                  <svg viewBox="0 0 16 16" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M8 13V3M3.75 7.25 8 3l4.25 4.25" />
                  </svg>
                {:else}
                  {sendLabel}
                {/if}
              </button>
            {/if}
            {/if}
          </div>
        </div>
      </div>
    </div>
    </div>
  </div>

  {#if newChat}
    <!-- Takes the space left below; in a short window it scrolls and the box stays in view. -->
    <div class="iris-chat-static-gutter min-h-0 flex-[65_1_auto] overflow-y-auto compact:shrink-[9999]" data-new-chat-extras>
      <div class="iris-chat-column pb-4 pt-1">
        {#if connectionReadiness}
          <ConnectionChecklist
            readiness={connectionReadiness}
            checking={checkingReadiness}
            busyAction={readinessBusyAction}
            actionError={readinessActionError}
            dismissed={readinessDismissed}
            onRetry={() => onRetryReadiness?.()}
            onStartGateway={onStartLocalGateway}
            onSwitchToHttp={onSwitchHostToHttp}
            onOpenGateways={() => onOpenGateways?.()}
            onOpenProviders={(hostId, agentId) => onOpenProviders?.(hostId, agentId)}
            onInstallBridge={onInstallLocalBridge}
            onOpenHermesDocs={onOpenHermesDocs}
            onDismiss={() => onDismissReadiness?.()}
          />
        {/if}
        {#snippet extras()}
          <NewChatExtras
            requests={offeredRequests}
            {showIdeas}
            hasFolder={sessionFolder !== null}
            onFill={fillComposer}
            onChange={async (update) => void (await changeRequests(update))}
            {onHideIdeas}
          />
        {/snippet}
        {#if underNewChat}{@render underNewChat(extras)}{:else}{@render extras()}{/if}
      </div>
    </div>
  {/if}
</div>

<ProjectFilePicker
  open={projectPickerOpen && sessionFolder !== null}
  agentId={shownAgentId}
  root={sessionFolder ?? ''}
  {hostName}
  attached={attachedHostPaths}
  onClose={() => (projectPickerOpen = false)}
  onAttach={attachProjectEntries}
/>
<ScreenshotPicker
  open={screenshotPickerOpen}
  onClose={() => (screenshotPickerOpen = false)}
  onCapture={(target) => void takeScreenshot(target)}
/>
<AttachUrlDialog
  open={urlDialogOpen}
  focusOnClose={() => composerField}
  onClose={() => (urlDialogOpen = false)}
  onAttach={attachPage}
/>
<AttachmentPreviewDialog subject={previewSubject} onClose={() => (previewSubject = null)} />
