import {
  hasBackendRuntime,
  invokeCommand,
  isTauriRuntime as isNativeTauriRuntime,
  listenEvent,
  type TransportUnlistenFn as UnlistenFn,
} from './transport';
import type {
  AccountPoolSnapshot,
  ProviderUsage,
  AgentModelsBundleItem,
  AgentModelsBundleResponse,
  AgentSettings,
  AllJobsResponse,
  AllSessionsResponse,
  AppBootstrap,
  BackgroundTaskAction,
  BackgroundTaskControlResult,
  BackgroundTaskList,
  BackgroundTaskOutput,
  BackgroundTaskOutputOptions,
  BridgeUpdatePlan,
  BridgeUpdateResponse,
  CompanionGatewayUpdateBatch,
  ConnectionReadiness,
  ComputerUseRouteConfig,
  CreateSessionRequest,
  CustomEndpointRequest,
  CustomEndpointReply,
  DeepLinkTarget,
  DelegationRoutingResponse,
  DeployActionResult,
  DeployStatus,
  DeviceLoginStart,
  DeviceLoginStatus,
  FavoriteModel,
  GatewayDelegationDefaults,
  GatewayFallbackChain,
  GatewayPendingApproval,
  GatewayToolRoutes,
  HostHealthStatus,
  JobRecord,
  JobRuns,
  LocalSessionState,
  LocalStatePatch,
  MessageSearchResult,
  ModelOptionsResponse,
  NewSessionDefaults,
  PatchSessionRequest,
  PendingApprovalsResponse,
  ProjectConfig,
  ProviderAccountPool,
  ProviderAuthSnapshot,
  RespondPendingApprovalRequest,
  RestartResumeState,
  RestartResumeUpdatedEvent,
  RunStreamPayload,
  SeenMarkers,
  SessionLinkStatus,
  SessionListQuery,
  SessionMetrics,
  SessionModelEvents,
  SessionSummary,
  SseFrame,
  SessionTurnEvent,
  SkillInfo,
  SubagentModelConfig,
  TitleCapabilities,
  TitleRequest,
  TitleResult,
  UiPreferences,
  UpdateApplyResult,
  UpdateChannel,
  UpdateCheckResult,
} from './types';

function isTauriRuntime(): boolean {
  return hasBackendRuntime();
}

export async function getAppBootstrap(): Promise<AppBootstrap> {
  if (!isTauriRuntime()) {
    return {
      appVersion: '0.1.0-preview',
      buildSha: 'preview',
      buildDate: '',
      configPath: '(browser preview — run `pnpm run tauri dev` for native Rust backend)',
      config: {
        version: 1,
        hosts: [
          {
            id: 'local',
            name: 'Local Gateway',
            baseUrl: 'http://127.0.0.1:8642',
            secretRef: 'iris:host:local',
          },
        ],
        agents: [
          {
            id: 'local-root',
            hostId: 'local',
            profile: null,
            name: 'Primary',
            color: '#6366f1',
            defaultProject: null,
          },
        ],
        projects: [],
        ui: {
          groupBy: 'updated',
          orderBy: 'updated',
          orderDirection: 'desc',
          density: 'comfortable',
          projectOrder: [],
          chatWidth: 'comfortable',
          activityDetail: 'compact',
          sidebarWidth: 320,
          sidebarCollapsed: false,
          collapsedGroups: [],
          chatTextSize: 100,
          sidebarTextSize: 100,
          appTextSize: 100,
          menuTransparency: 'glass',
          theme: 'dusk',
        },
      },
    };
  }
  return invokeCommand<AppBootstrap>('get_app_bootstrap');
}

/**
 * Save the keys of `ui`; a key left out keeps its saved value. Answers with the whole
 * section as stored. `by` names this page, and comes back in `iris://ui-changed`. Call it
 * through `saveUi` (`uiPreferences.ts`), which decides which keys this client may send.
 */
export async function saveUiPreferences(ui: Partial<UiPreferences>, by: string): Promise<UiPreferences> {
  if (!isTauriRuntime()) return ui as UiPreferences;
  return invokeCommand<UiPreferences>('save_ui_preferences', { ui, by });
}

/** Show the folder that holds the Iris config file in the system file manager. */
export async function openConfigFolder(): Promise<void> {
  if (!isNativeTauriRuntime()) {
    throw new Error('Opening the config folder requires the native Iris desktop app.');
  }
  return invokeCommand<void>('open_config_folder');
}

/** Plain-text, secret-free diagnostics summary for bug reports. */
export async function getDiagnosticsSummary(): Promise<string> {
  return invokeCommand<string>('get_diagnostics_summary');
}

export async function saveNewSessionDefaults(
  defaults: NewSessionDefaults,
): Promise<NewSessionDefaults> {
  if (!isTauriRuntime()) return defaults;
  return invokeCommand<NewSessionDefaults>('save_new_session_defaults', { defaults });
}

/** Save the Agents settings; resolves with what was written (cleaned by the backend). */
export async function saveAgentSettings(settings: AgentSettings): Promise<AgentSettings> {
  if (!isTauriRuntime()) return settings;
  return invokeCommand<AgentSettings>('save_agent_settings', { settings });
}

/** The fallback chain the agent's gateway profile uses now. */
export async function getAgentFallbackChain(agentId: string): Promise<GatewayFallbackChain> {
  return invokeCommand<GatewayFallbackChain>('get_agent_fallback_chain', { agentId });
}

/** Replace the fallback chain of the agent's gateway profile; an empty list means no fallback. */
export async function setAgentFallbackChain(
  agentId: string,
  chain: FavoriteModel[],
): Promise<GatewayFallbackChain> {
  return invokeCommand<GatewayFallbackChain>('set_agent_fallback_chain', { agentId, chain });
}

/** The sub-agent default model and reasoning effort the agent's gateway profile uses now. */
export async function getAgentDelegationDefaults(
  agentId: string,
): Promise<GatewayDelegationDefaults> {
  return invokeCommand<GatewayDelegationDefaults>('get_agent_delegation_defaults', { agentId });
}

/** Update the sub-agent default model and reasoning effort of the agent's gateway profile. */
export async function setAgentDelegationDefaults(
  agentId: string,
  defaults: SubagentModelConfig,
): Promise<GatewayDelegationDefaults> {
  return invokeCommand<GatewayDelegationDefaults>('set_agent_delegation_defaults', {
    agentId,
    defaults,
  });
}

/** The computer-use tool route and discovered scopes of the agent's gateway profile. */
export async function getAgentToolRoutes(agentId: string): Promise<GatewayToolRoutes> {
  return invokeCommand<GatewayToolRoutes>('get_agent_tool_routes', { agentId });
}

/** Update or clear the computer-use tool route of the agent's gateway profile. */
export async function setAgentToolRoutes(
  agentId: string,
  computerUse: ComputerUseRouteConfig | null,
): Promise<GatewayToolRoutes> {
  return invokeCommand<GatewayToolRoutes>('set_agent_tool_routes', { agentId, computerUse });
}

/** The model switches the gateway recorded for a session. */
export async function getSessionModelEvents(
  agentId: string,
  sessionId: string,
): Promise<SessionModelEvents> {
  return invokeCommand<SessionModelEvents>('get_session_model_events', { agentId, sessionId });
}

/** Raw contents of the local session state file; parse with `parseLocalSessionState`. */
export async function loadLocalSessionState(): Promise<unknown> {
  if (!isTauriRuntime()) return null;
  return invokeCommand<unknown>('load_local_session_state');
}

export async function saveLocalSessionState(state: LocalSessionState): Promise<void> {
  if (!isTauriRuntime()) return;
  return invokeCommand<void>('save_local_session_state', { state });
}

/** Apply a key-level patch to `session-state.json` atomically so concurrent devices do not clobber each other. */
export async function patchLocalSessionState(patch: LocalStatePatch): Promise<number | null> {
  if (!isTauriRuntime()) return null;
  return invokeCommand<number>('patch_local_session_state', { patch });
}

/** Seen markers of the unread state, stored beside the config file on this installation. */
export async function getSessionSeen(): Promise<unknown> {
  if (!isTauriRuntime()) return {};
  return invokeCommand<unknown>('get_session_seen');
}

export async function saveSessionSeen(markers: SeenMarkers): Promise<void> {
  if (!isTauriRuntime()) return;
  return invokeCommand<void>('save_session_seen', { markers });
}

export async function removeProject(projectId: string): Promise<ProjectConfig[]> {
  return invokeCommand<ProjectConfig[]>('remove_project', { projectId });
}

export async function setHostSecret(hostId: string, secretValue: string): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return invokeCommand<boolean>('set_host_secret', { hostId, secretValue });
}

export async function checkHostSecret(hostId: string): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return invokeCommand<boolean>('check_host_secret', { hostId });
}

export async function getHostsHealth(): Promise<HostHealthStatus[]> {
  if (!isTauriRuntime()) return [];
  return invokeCommand<HostHealthStatus[]>('get_hosts_health');
}

export async function getHostHealth(hostId: string): Promise<HostHealthStatus> {
  return invokeCommand<HostHealthStatus>('get_host_health', { hostId });
}

/**
 * Session keys (`<agentId>:<sessionId>`) with a turn in progress on their gateway, whoever
 * started it. From the optional gateway bridge plugin; an agent without it contributes none.
 */
export async function listRunningSessions(): Promise<string[]> {
  if (!isTauriRuntime()) return [];
  return invokeCommand<string[]>('list_running_sessions');
}

/** The sessions of every host, or with `hostId` those of one, with its state and its approvals. */
export async function listAllSessions(query?: SessionListQuery, hostId?: string): Promise<AllSessionsResponse> {
  if (!isTauriRuntime()) return { sessions: [], errors: [] };
  return invokeCommand<AllSessionsResponse>('list_all_sessions', { query: query ?? null, hostId: hostId ?? null });
}

export async function createSession(
  agentId: string,
  request: CreateSessionRequest,
): Promise<SessionSummary> {
  return invokeCommand<SessionSummary>('create_session', { agentId, request });
}

export async function getSession(agentId: string, sessionId: string): Promise<SessionSummary> {
  return invokeCommand<SessionSummary>('get_session', { agentId, sessionId });
}

export async function patchSession(
  agentId: string,
  sessionId: string,
  patch: PatchSessionRequest,
): Promise<SessionSummary> {
  return invokeCommand<SessionSummary>('patch_session', { agentId, sessionId, patch });
}

export async function deleteSession(agentId: string, sessionId: string): Promise<void> {
  return invokeCommand<void>('delete_session', { agentId, sessionId });
}

export async function forkSession(agentId: string, sessionId: string): Promise<SessionSummary> {
  return invokeCommand<SessionSummary>('fork_session', { agentId, sessionId });
}

export function forkThroughMessage(
  agentId: string, sessionId: string, messageId: number, revision: string, requestId: string,
): Promise<SessionSummary> {
  return invokeCommand<SessionSummary>('fork_through_message', {
    agentId, sessionId, messageId, revision, requestId,
  });
}

export async function getSessionMessages(
  agentId: string,
  sessionId: string,
  limit?: number,
  offset?: number,
  beforeCursor?: string | null,
): Promise<unknown> {
  return invokeCommand<unknown>('get_session_messages', {
    agentId,
    sessionId,
    limit: limit ?? null,
    offset: offset ?? null,
    beforeCursor: beforeCursor ?? null,
  });
}

/** The chats of one agent whose messages hold the words, older ones than the list included. */
export async function searchMessages(agentId: string, query: string): Promise<MessageSearchResult> {
  return invokeCommand<MessageSearchResult>('search_messages', { agentId, query });
}

export async function listSkills(agentId: string): Promise<SkillInfo[]> {
  if (!isTauriRuntime()) return [];
  return invokeCommand<SkillInfo[]>('list_skills', { agentId });
}

export async function getModelOptions(agentId: string): Promise<ModelOptionsResponse> {
  const options = await invokeCommand<ModelOptionsResponse>('get_model_options', { agentId });
  return withEndpointProfile(options, agentId);
}

function withEndpointProfile(options: ModelOptionsResponse, agentId: string): ModelOptionsResponse {
  if (!options.providers.some((provider) => provider.isUserDefined)) return options;
  return { ...options, providers: options.providers.map((provider) =>
    provider.isUserDefined ? { ...provider, endpointAgentIds: [agentId] } : provider
  ) };
}

function isUnknownCommandError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /unknown command|command .* not found/i.test(msg);
}

/**
 * Load all read-only Settings -> Agent models state for a batch of agents (typically one host)
 * in a single IPC call. Falls back to the five per-agent commands if an older backend does not
 * recognize `get_agent_models_bundle`.
 */
export async function getAgentModelsBundle(agentIds: string[]): Promise<AgentModelsBundleItem[]> {
  if (agentIds.length === 0) return [];
  try {
    const bundle = await invokeCommand<AgentModelsBundleResponse>('get_agent_models_bundle', {
      agentIds,
    });
    const catalogs = Array.isArray(bundle?.catalogs) ? bundle.catalogs : [];
    const rows = Array.isArray(bundle?.agents) ? bundle.agents : [];
    return rows.map((entry) => {
      const rawOptions =
        entry.modelOptions ??
        (typeof entry.modelOptionsIndex === 'number' ? catalogs[entry.modelOptionsIndex] ?? null : null);
      return {
        agentId: entry.agentId,
        modelOptions: rawOptions ? withEndpointProfile(rawOptions, entry.agentId) : null,
        modelOptionsError: entry.modelOptionsError ?? null,
        fallbackChain: entry.fallbackChain ?? null,
        delegationDefaults: entry.delegationDefaults ?? null,
        toolRoutes: entry.toolRoutes ?? null,
        delegationRouting: entry.delegationRouting ?? null,
      };
    });
  } catch (err) {
    if (!isUnknownCommandError(err)) throw err;
    return Promise.all(
      agentIds.map(async (agentId): Promise<AgentModelsBundleItem> => {
        const [modelRes, chainRes, delegationRes, routesRes, routingRes] = await Promise.all([
          getModelOptions(agentId)
            .then((options) => ({ options, error: null as string | null }))
            .catch((e) => ({ options: null, error: e instanceof Error ? e.message : String(e) })),
          getAgentFallbackChain(agentId).catch(() => null),
          getAgentDelegationDefaults(agentId).catch(() => null),
          getAgentToolRoutes(agentId).catch(() => null),
          getDelegationRouting(agentId).catch(() => null),
        ]);
        return {
          agentId,
          modelOptions: modelRes.options,
          modelOptionsError: modelRes.error,
          fallbackChain: chainRes,
          delegationDefaults: delegationRes,
          toolRoutes: routesRes,
          delegationRouting: routingRes,
        };
      }),
    );
  }
}

export function customEndpoints(agentId: string, request: CustomEndpointRequest): Promise<CustomEndpointReply> {
  return invokeCommand<CustomEndpointReply>('custom_endpoints', { agentId, request });
}

export async function setSessionModel(
  agentId: string,
  sessionId: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  return invokeCommand<unknown>('set_session_model', { agentId, sessionId, body });
}

export async function listAllJobs(): Promise<AllJobsResponse> {
  if (!isTauriRuntime()) return { jobs: [], errors: [] };
  return invokeCommand<AllJobsResponse>('list_all_jobs');
}

/** One agent's scheduled jobs (what a chat reads to find the jobs it created). */
export async function listAgentJobs(agentId: string): Promise<JobRecord[]> {
  if (!isTauriRuntime()) return [];
  return invokeCommand<JobRecord[]>('list_agent_jobs', { agentId });
}

/** The newest runs of one job, where the gateway serves them. */
export async function listJobRuns(agentId: string, jobId: string): Promise<JobRuns> {
  return invokeCommand<JobRuns>('list_job_runs', { agentId, jobId });
}

export async function createJob(
  agentId: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  return invokeCommand<unknown>('create_job', { agentId, body });
}

export async function patchJob(
  agentId: string,
  jobId: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  return invokeCommand<unknown>('patch_job', { agentId, jobId, body });
}

export async function deleteJob(agentId: string, jobId: string): Promise<unknown> {
  return invokeCommand<unknown>('delete_job', { agentId, jobId });
}

export async function pauseJob(agentId: string, jobId: string): Promise<unknown> {
  return invokeCommand<unknown>('pause_job', { agentId, jobId });
}

export async function resumeJob(agentId: string, jobId: string): Promise<unknown> {
  return invokeCommand<unknown>('resume_job', { agentId, jobId });
}

export async function runJobNow(agentId: string, jobId: string): Promise<unknown> {
  return invokeCommand<unknown>('run_job_now', { agentId, jobId });
}

export async function startRun(
  agentId: string,
  body: Record<string, unknown>,
  idempotencyKey?: string,
): Promise<{ run_id: string; status: string; replayed?: boolean }> {
  return invokeCommand<{ run_id: string; status: string; replayed?: boolean }>('start_run', {
    agentId,
    body,
    idempotencyKey: idempotencyKey ?? null,
  });
}

export async function getRun(agentId: string, runId: string): Promise<Record<string, unknown>> {
  return invokeCommand<Record<string, unknown>>('get_run', { agentId, runId });
}

export async function approveRun(
  agentId: string,
  runId: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  return invokeCommand<unknown>('approve_run', { agentId, runId, body });
}

export function normalizePendingApprovalsResponse(
  raw: PendingApprovalsResponse | GatewayPendingApproval[],
): PendingApprovalsResponse {
  if (Array.isArray(raw)) {
    return { approvals: raw, coverage: [] };
  }
  return {
    approvals: Array.isArray(raw?.approvals) ? raw.approvals : [],
    coverage: Array.isArray(raw?.coverage) ? raw.coverage : [],
  };
}

export async function listPendingApprovals(
  agentIds?: readonly string[],
): Promise<PendingApprovalsResponse> {
  if (!isTauriRuntime()) return { approvals: [], coverage: [] };
  const raw = await invokeCommand<PendingApprovalsResponse | GatewayPendingApproval[]>(
    'list_pending_approvals',
    agentIds ? { agentIds: [...agentIds] } : undefined,
  );
  return normalizePendingApprovalsResponse(raw);
}

export async function respondPendingApproval(
  agentId: string,
  body: RespondPendingApprovalRequest,
): Promise<unknown> {
  return invokeCommand<unknown>('respond_pending_approval', { agentId, body });
}

export async function takePendingDeepLink(): Promise<DeepLinkTarget | null> {
  if (!isTauriRuntime()) return null;
  return invokeCommand<DeepLinkTarget | null>('take_pending_deep_link');
}

export async function listenDeepLink(
  handler: (target: DeepLinkTarget) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listenEvent<DeepLinkTarget>('iris://deep-link', (event) => {
    handler(event.payload);
  });
}

export async function steerRun(
  agentId: string,
  runId: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  return invokeCommand<unknown>('steer_run', { agentId, runId, body });
}

export async function stopRun(agentId: string, runId: string): Promise<unknown> {
  return invokeCommand<unknown>('stop_run', { agentId, runId });
}

export async function subscribeRunEvents(
  agentId: string,
  runId: string,
  lastEventId?: string | null,
): Promise<void> {
  return invokeCommand<void>('subscribe_run_events', {
    agentId,
    runId,
    lastEventId: lastEventId ?? null,
  });
}

export interface MissedRunEvents {
  frames: SseFrame[];
  /** False when the gateway no longer has all of them; `frames` is then empty. */
  complete: boolean;
  /** False when Iris does not follow the run now, so it has to be subscribed to again. */
  followed: boolean;
}

/** Events of a run after `lastEventId`, for a web page that missed some. Web server only. */
export async function missedRunEvents(
  agentId: string,
  runId: string,
  lastEventId: string | null,
): Promise<MissedRunEvents> {
  return invokeCommand<MissedRunEvents>('missed_run_events', { agentId, runId, lastEventId });
}

/** Unfinished turns that were announced as started elsewhere. Web server only. */
export async function listAnnouncedTurns(): Promise<SessionTurnEvent[]> {
  return invokeCommand<SessionTurnEvent[]>('list_announced_turns');
}

export async function unsubscribeRunEvents(agentId: string, runId: string): Promise<void> {
  return invokeCommand<void>('unsubscribe_run_events', { agentId, runId });
}

/**
 * Follow a session over its gateway's session connection, so a turn the gateway starts in
 * it (a finished sub-agent, a background process) shows live. Without a session id only the
 * agent's connection is opened. False when the session is not run over that connection.
 */
export async function watchSession(agentId: string, sessionId: string | null): Promise<boolean> {
  if (!hasBackendRuntime()) return false;
  return invokeCommand<boolean>('watch_session', { agentId, sessionId });
}

/** Answer a question the agent asked during a turn. An empty answer skips the question. */
export async function answerRunQuestion(
  agentId: string,
  runId: string,
  requestId: string,
  executionGeneration: number | null,
  answer: string,
): Promise<unknown> {
  return invokeCommand<unknown>('answer_run_question', {
    agentId,
    runId,
    requestId,
    executionGeneration,
    answer,
  });
}

/** How each agent's conversations are run right now. */
export async function getSessionLinks(): Promise<SessionLinkStatus[]> {
  if (!hasBackendRuntime()) return [];
  return invokeCommand<SessionLinkStatus[]>('get_session_links');
}

import type { SessionCompactionEvent } from './compaction.svelte';
import type {
  SubagentEventEnvelope,
  SubagentContinueResponse,
  SubagentListResponse,
  SubagentSteerResponse,
  SubagentStopResponse,
  SubagentTailResponse,
  SubagentTranscriptResponse,
} from './subagents';

/** Turns that were not started from this window. */
export async function listenSessionTurns(
  handler: (turn: SessionTurnEvent) => void,
): Promise<UnlistenFn> {
  if (!hasBackendRuntime()) return () => {};
  return listenEvent<SessionTurnEvent>('iris://session-turn', (event) => {
    handler(event.payload);
  });
}

export interface SessionChangeDelta {
  profile: string;
  seq?: number;
  session_ids?: string[] | null;
  deleted_ids?: string[] | null;
  full_refresh?: boolean;
  tree_changed?: boolean;
}

export interface GatewayPushEvent {
  hostId: string;
  type?: string;
  sessionId?: string | null;
  title?: string | null;
  reason?: string;
  kind?: string;
  changes?: SessionChangeDelta[];
  fullRefresh?: boolean;
}

/** Session list or title mutations pushed over a local host's shared gateway socket. */
export async function listenSessionsChanged(
  handler: (event: GatewayPushEvent) => void,
): Promise<UnlistenFn> {
  if (!hasBackendRuntime()) return () => {};
  return listenEvent<GatewayPushEvent>('iris://sessions-changed', (event) => {
    handler(event.payload);
  });
}

/** Scheduled-job mutations pushed over a local host's shared gateway socket. */
export async function listenCronChanged(
  handler: (event: GatewayPushEvent) => void,
): Promise<UnlistenFn> {
  if (!hasBackendRuntime()) return () => {};
  return listenEvent<GatewayPushEvent>('iris://cron-changed', (event) => {
    handler(event.payload);
  });
}

/** Fired when a local host's shared native gateway socket finishes connecting. */
export async function listenHostLinkReady(
  handler: (event: GatewayPushEvent) => void,
): Promise<UnlistenFn> {
  if (!hasBackendRuntime()) return () => {};
  return listenEvent<GatewayPushEvent>('iris://host-link-ready', (event) => {
    handler(event.payload);
  });
}

/** Session-scoped sub-agent lifecycle events pushed over the native gateway socket. */
export async function listenSubagentEvents(
  handler: (event: SubagentEventEnvelope) => void,
): Promise<UnlistenFn> {
  if (!hasBackendRuntime()) return () => {};
  return listenEvent<SubagentEventEnvelope>('iris://subagent-event', (event) => {
    handler(event.payload);
  });
}

/** Steps of a context compaction, pushed over the native gateway socket. */
export async function listenSessionCompactions(
  handler: (event: SessionCompactionEvent) => void,
): Promise<UnlistenFn> {
  if (!hasBackendRuntime()) return () => {};
  return listenEvent<SessionCompactionEvent>('iris://session-compaction', (event) => {
    handler(event.payload);
  });
}

export async function listSessionSubagents(
  agentId: string,
  sessionId: string,
): Promise<SubagentListResponse> {
  if (!hasBackendRuntime()) {
    return { supported: false, sessionId, subagents: [] };
  }
  return invokeCommand<SubagentListResponse>('list_session_subagents', { agentId, sessionId });
}

export async function getSubagentTail(
  agentId: string,
  sessionId: string,
  subagentId: string,
): Promise<SubagentTailResponse> {
  if (!hasBackendRuntime()) {
    return { subagentId, available: false, text: '', truncated: false };
  }
  return invokeCommand<SubagentTailResponse>('get_subagent_tail', {
    agentId,
    sessionId,
    subagentId,
  });
}

export async function getSubagentTranscript(
  agentId: string,
  sessionId: string,
  subagentId: string,
  limit?: number,
  cursor?: string | null,
): Promise<SubagentTranscriptResponse> {
  if (!hasBackendRuntime()) {
    return {
      sessionId,
      subagentId,
      childSessionId: null,
      available: false,
      running: false,
      nextCursor: null,
      messages: [],
    };
  }
  return invokeCommand<SubagentTranscriptResponse>('get_subagent_transcript', {
    agentId,
    sessionId,
    subagentId,
    limit: limit ?? null,
    cursor: cursor ?? null,
  });
}

export async function steerSubagent(
  agentId: string,
  sessionId: string,
  subagentId: string,
  text: string,
): Promise<SubagentSteerResponse> {
  return invokeCommand<SubagentSteerResponse>('steer_subagent', {
    agentId,
    sessionId,
    subagentId,
    text,
  });
}

export async function continueSubagent(
  agentId: string,
  sessionId: string,
  subagentId: string,
  text: string,
): Promise<SubagentContinueResponse> {
  return invokeCommand<SubagentContinueResponse>('continue_subagent', {
    agentId,
    sessionId,
    subagentId,
    text,
  });
}

export async function stopSubagent(
  agentId: string,
  sessionId: string,
  subagentId: string,
): Promise<SubagentStopResponse> {
  return invokeCommand<SubagentStopResponse>('stop_subagent', {
    agentId,
    sessionId,
    subagentId,
  });
}

/** Read the active delegation routing backend and registered backends for an agent. */
export async function getDelegationRouting(
  agentId: string,
): Promise<DelegationRoutingResponse> {
  if (!hasBackendRuntime()) {
    return {
      supported: false,
      configured: 'default',
      blockedReason: null,
      backends: [],
      modelMapOptions: [],
    };
  }
  return invokeCommand<DelegationRoutingResponse>('get_delegation_routing', { agentId });
}

/** Switch the active delegation backend (`default`, `iris_models`, `model_map`, ...) for an agent. */
export async function setDelegationBackend(
  agentId: string,
  backend: string,
): Promise<{ ok: boolean; backend: string }> {
  return invokeCommand<{ ok: boolean; backend: string }>('set_delegation_backend', {
    agentId,
    backend,
  });
}

/** Change the working directory of an existing native gateway session. */
export async function setSessionWorkspace(
  agentId: string,
  sessionId: string,
  cwd: string,
): Promise<void> {
  await invokeCommand<void>('set_session_workspace', { agentId, sessionId, cwd });
}

/** Rewind a native gateway session to an earlier message boundary. */
export async function rewindSession(
  agentId: string,
  sessionId: string,
  toMessageId?: number | null,
): Promise<void> {
  await invokeCommand<void>('rewind_session', {
    agentId,
    sessionId,
    toMessageId: toMessageId ?? null,
  });
}

/** Ask the native gateway to compress/compact a session's context window. */
export async function compressSession(agentId: string, sessionId: string): Promise<void> {
  await invokeCommand<void>('compress_session', { agentId, sessionId });
}

export async function listenRunEvents(
  handler: (payload: RunStreamPayload) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listenEvent<RunStreamPayload>('iris://run-event', (event) => {
    handler(event.payload);
  });
}

export async function getDeployStatus(): Promise<DeployStatus> {
  if (!isTauriRuntime()) {
    return {
      runningBuildSha: 'preview',
      runningBuildDate: '',
      repoHeadSha: null,
      repoHeadVersion: null,
      commitsBehind: null,
      runningExeModifiedSecs: null,
      isDevMode: true,
      repoAvailable: false,
      bundledPluginAvailable: false,
      appStale: false,
      uiOnlyStale: false,
      rustStale: false,
      binaryNewerOnDisk: false,
      pluginStale: false,
      gatewayNeedsRestart: false,
      localGatewayHostId: null,
      localGatewayOnline: true,
      localGatewayStatus: 'ok',
      buildingApp: false,
      restartingGateway: false,
      gatewayRestartStage: null,
      gatewayRestartElapsedSecs: null,
      buildStage: null,
      lastError: null,
      activeRuns: 0,
    };
  }
  return invokeCommand<DeployStatus>('get_deploy_status');
}

export async function reloadOrRestartApp(): Promise<DeployActionResult> {
  if (!isTauriRuntime()) {
    return { action: 'reload_webview', message: 'Reloading browser preview…' };
  }
  return invokeCommand<DeployActionResult>('reload_or_restart_app');
}

/**
 * Fast read-only readiness probe for the active or default gateway and agent.
 */
export async function getConnectionReadiness(
  hostId?: string | null,
  agentId?: string | null,
): Promise<ConnectionReadiness> {
  return invokeCommand<ConnectionReadiness>('get_connection_readiness', {
    hostId: hostId ?? null,
    agentId: agentId ?? null,
  });
}

export async function restartLocalGateway(
  hostId?: string | null,
): Promise<DeployActionResult> {
  if (!isTauriRuntime()) {
    return { action: 'noop', message: 'Gateway restart requires the native Iris desktop app.' };
  }
  return invokeCommand<DeployActionResult>('restart_local_gateway', {
    hostId: hostId ?? null,
  });
}

/**
 * Install the bundled `iris-gateway-bridge` plugin into a local gateway's Hermes home,
 * enable it in `config.yaml`, and trigger a safe local gateway restart.
 */
export async function installLocalBridgePlugin(
  hostId?: string | null,
): Promise<DeployActionResult> {
  if (!isTauriRuntime()) {
    return {
      action: 'noop',
      message: 'Installing the local bridge plugin requires the Iris app or web server.',
    };
  }
  return invokeCommand<DeployActionResult>('install_local_bridge_plugin', {
    hostId: hostId ?? null,
  });
}

/** While a gateway restart waits for live chats, restart at once and interrupt them. */
export async function interruptGatewayRestart(): Promise<DeployActionResult> {
  if (!isTauriRuntime()) {
    return { action: 'noop', message: 'Gateway restart requires the native Iris desktop app.' };
  }
  return invokeCommand<DeployActionResult>('interrupt_gateway_restart');
}

export async function dismissDeployError(): Promise<void> {
  if (!isTauriRuntime()) return;
  return invokeCommand<void>('dismiss_deploy_error');
}

// --- Gateway bridge plugin self-update ---

/** Pre-flight inspection for updating a host's `iris-gateway-bridge` plugin. */
export async function inspectHostBridgeUpdate(hostId: string): Promise<BridgeUpdatePlan> {
  return invokeCommand<BridgeUpdatePlan>('inspect_host_bridge_update', { hostId });
}

/**
 * Ask a gateway host to download, verify, and apply the official `iris-gateway-bridge` update.
 * Sends only `{ hostId, channel, interrupt }` — Iris never sends code, URLs, or commit IDs.
 */
export async function startHostBridgeUpdate(
  hostId: string,
  options?: { channel?: string | null; interrupt?: boolean },
): Promise<BridgeUpdateResponse> {
  return invokeCommand<BridgeUpdateResponse>('start_host_bridge_update', {
    hostId,
    channel: options?.channel ?? null,
    interrupt: Boolean(options?.interrupt),
  });
}

/** Explicitly interrupt live chats on a host whose bridge update is waiting for idle. */
export async function interruptHostBridgeUpdate(hostId: string): Promise<BridgeUpdateResponse> {
  return invokeCommand<BridgeUpdateResponse>('interrupt_host_bridge_update', { hostId });
}

/** Cancel a queued or waiting bridge update on a host before files are swapped. */
export async function cancelHostBridgeUpdate(hostId: string): Promise<BridgeUpdateResponse> {
  return invokeCommand<BridgeUpdateResponse>('cancel_host_bridge_update', { hostId });
}

/** Read the durable bridge self-update job state from a host. */
export async function getHostBridgeUpdateStatus(hostId: string): Promise<BridgeUpdateResponse> {
  return invokeCommand<BridgeUpdateResponse>('get_host_bridge_update_status', { hostId });
}

/** Read the journal of companion gateways handed off during the most recent Iris update. */
export async function getBridgeUpdateBatch(): Promise<CompanionGatewayUpdateBatch | null> {
  if (!hasBackendRuntime()) return null;
  return invokeCommand<CompanionGatewayUpdateBatch | null>('get_bridge_update_batch');
}

/** Dismiss the post-update companion gateway summary journal. */
export async function dismissBridgeUpdateBatch(): Promise<void> {
  if (!hasBackendRuntime()) return;
  return invokeCommand<void>('dismiss_bridge_update_batch');
}

// --- Provider sign-in (Settings: Models & providers) ---

/** Sign-in status per provider. `bridgeAvailable: false` when the gateway lacks the bridge plugin. */
export async function getProviderAuth(agentId: string): Promise<ProviderAuthSnapshot> {
  return invokeCommand<ProviderAuthSnapshot>('get_provider_auth', { agentId });
}

/**
 * Context, token and prompt-cache figures for one session, from the optional gateway bridge
 * plugin. `bridgeAvailable: false` when the gateway lacks it.
 */
export async function getSessionMetrics(
  agentId: string,
  sessionId: string,
): Promise<SessionMetrics> {
  return invokeCommand<SessionMetrics>('get_session_metrics', { agentId, sessionId });
}

/** What the agent's gateway can do about session names; rejects when it cannot be reached. */
export async function getTitleCapabilities(agentId: string): Promise<TitleCapabilities> {
  return invokeCommand<TitleCapabilities>('get_title_capabilities', { agentId });
}

/**
 * Ask the agent's gateway to name a conversation excerpt. A gateway problem is an `outcome`,
 * not a rejection; nothing is written to any session.
 */
export async function generateSessionTitle(
  agentId: string,
  request: TitleRequest,
): Promise<TitleResult> {
  return invokeCommand<TitleResult>('generate_session_title', { agentId, request });
}

/** Model catalog with every provider re-probed by the gateway; slower than `getModelOptions`. */
export async function refreshModelOptions(agentId: string): Promise<ModelOptionsResponse> {
  const options = await invokeCommand<ModelOptionsResponse>('refresh_model_options', { agentId });
  return withEndpointProfile(options, agentId);
}

export async function startProviderLogin(
  agentId: string,
  providerId: string,
): Promise<DeviceLoginStart> {
  return invokeCommand<DeviceLoginStart>('start_provider_login', { agentId, providerId });
}

export async function pollProviderLogin(
  agentId: string,
  providerId: string,
  sessionId: string,
): Promise<DeviceLoginStatus> {
  return invokeCommand<DeviceLoginStatus>('poll_provider_login', { agentId, providerId, sessionId });
}

export async function cancelProviderLogin(
  agentId: string,
  providerId: string,
  sessionId: string,
): Promise<void> {
  return invokeCommand<void>('cancel_provider_login', { agentId, providerId, sessionId });
}

/**
 * Hand an API key to the Rust backend, which sends it to the gateway. Returns the name of the
 * environment variable the gateway stored it in. The caller must not keep the key afterwards.
 */
export async function setProviderApiKey(
  agentId: string,
  providerId: string,
  apiKey: string,
): Promise<string> {
  return invokeCommand<string>('set_provider_api_key', { agentId, providerId, apiKey });
}

/** Open an https link in the system browser. */
export async function openExternalUrl(url: string): Promise<void> {
  if (!isNativeTauriRuntime()) {
    if (typeof window !== 'undefined') {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
    return;
  }
  return invokeCommand<void>('open_external_url', { url });
}

/** Open a link of a reply (`http` or `https`) in the system browser. Desktop app only. */
export async function openWebLink(url: string): Promise<void> {
  return invokeCommand<void>('open_web_link', { url });
}

/** Data the Browser tab of earlier versions left on this computer. */
export interface BrowserLeftovers {
  path: string;
  bytes: number;
}

/** That data, or null when there is none. The desktop app alone ever wrote any. */
export async function getBrowserLeftovers(): Promise<BrowserLeftovers | null> {
  if (!isNativeTauriRuntime()) return null;
  return invokeCommand<BrowserLeftovers | null>('browser_leftovers');
}

export async function deleteBrowserLeftovers(): Promise<void> {
  return invokeCommand<void>('browser_leftovers_delete');
}

// --- In-app updater (Stable / Main channels) ---

export async function checkAppUpdates(channel?: UpdateChannel): Promise<UpdateCheckResult> {
  if (!isTauriRuntime()) {
    return {
      channel: channel ?? 'stable',
      currentVersion: '0.1.0-preview',
      currentSha: 'preview',
      latestVersion: 'v0.1.0',
      latestSha: null,
      latestDate: null,
      commitsBehind: null,
      updateAvailable: false,
      canApplyInApp: false,
      mode: 'up_to_date',
      releaseUrl: null,
      assetName: null,
      assetUrl: null,
      repoAvailable: false,
      gatewayRestartNeeded: false,
      pluginChanged: false,
      summary: 'Update checks require the native Iris desktop app.',
      checkedAtSecs: Math.floor(Date.now() / 1000),
    };
  }
  return invokeCommand<UpdateCheckResult>('check_app_updates', { channel: channel ?? null });
}

export async function applyAppUpdate(
  channel?: UpdateChannel,
  gatewayHostIds?: readonly string[],
): Promise<UpdateApplyResult> {
  if (!hasBackendRuntime()) {
    throw new Error('Applying updates requires an Iris backend.');
  }
  const payload: Record<string, unknown> = { channel: channel ?? null };
  if (gatewayHostIds && gatewayHostIds.length > 0) {
    payload.gatewayHostIds = [...gatewayHostIds];
  }
  return invokeCommand<UpdateApplyResult>('apply_app_update', payload);
}

// --- Stock Hermes account pool (iris-gateway-bridge) ---

/** How much of each signed-in subscription is used, for the providers that report it. */
export async function getAccountUsage(agentId: string): Promise<ProviderUsage[]> {
  if (!hasBackendRuntime()) return [];
  return invokeCommand<ProviderUsage[]>('get_account_usage', { agentId });
}

/** How many accounts a usage source reports; rejects with what is wrong with it. */
export async function checkUsageSource(url: string): Promise<number> {
  return invokeCommand<number>('check_usage_source', { url });
}

export async function getAccountPool(agentId?: string | null): Promise<AccountPoolSnapshot> {
  if (!hasBackendRuntime()) {
    return {
      bridgeAvailable: false,
      agentId: agentId ?? 'local-root',
      hostName: 'Local',
      providers: [],
    };
  }
  return invokeCommand<AccountPoolSnapshot>('get_account_pool', { agentId: agentId ?? null });
}

export async function setAccountPoolPriority(
  provider: string,
  credentialId: string,
  agentId?: string | null,
): Promise<ProviderAccountPool> {
  return invokeCommand<ProviderAccountPool>('set_account_pool_priority', {
    agentId: agentId ?? null,
    provider,
    credentialId,
  });
}

export async function resetAccountPoolCooldowns(
  provider: string,
  agentId?: string | null,
): Promise<ProviderAccountPool> {
  return invokeCommand<ProviderAccountPool>('reset_account_pool_cooldowns', {
    agentId: agentId ?? null,
    provider,
  });
}

export async function renameAccountPoolCredential(
  provider: string,
  credentialId: string,
  label: string,
  agentId?: string | null,
): Promise<ProviderAccountPool> {
  return invokeCommand<ProviderAccountPool>('rename_account_pool_credential', {
    agentId: agentId ?? null,
    provider,
    credentialId,
    label,
  });
}

export async function reorderAccountPoolCredentials(
  provider: string,
  order: string[],
  agentId?: string | null,
): Promise<ProviderAccountPool> {
  return invokeCommand<ProviderAccountPool>('reorder_account_pool_credentials', {
    agentId: agentId ?? null,
    provider,
    order,
  });
}

// --- Background tasks -------------------------------------------------------------------------

const NO_BACKGROUND_TASKS: BackgroundTaskList = {
  supported: false,
  tasks: [],
  truncated: false,
  sources: [],
};

/** Background tasks of one agent, or of one of its sessions when `sessionId` is given. */
export async function listBackgroundTasks(
  agentId: string,
  options: { sessionId?: string | null; includeExited?: boolean } = {},
): Promise<BackgroundTaskList> {
  if (!hasBackendRuntime()) return { ...NO_BACKGROUND_TASKS };
  return invokeCommand<BackgroundTaskList>('list_background_tasks', {
    agentId,
    sessionId: options.sessionId ?? null,
    includeExited: options.includeExited ?? null,
  });
}

/**
 * Background tasks of every configured agent. Never rejects for a gateway that cannot list
 * them: that gateway is a `sources` entry with `supported: false` and a `reason`.
 */
export async function listAllBackgroundTasks(
  options: { includeExited?: boolean } = {},
): Promise<BackgroundTaskList> {
  if (!hasBackendRuntime()) return { ...NO_BACKGROUND_TASKS };
  return invokeCommand<BackgroundTaskList>('list_all_background_tasks', {
    includeExited: options.includeExited ?? null,
  });
}

/** The recent output of a task; with `since`, only what was written after that cursor. */
export async function getBackgroundTaskOutput(
  agentId: string,
  taskId: string,
  options: BackgroundTaskOutputOptions = {},
): Promise<BackgroundTaskOutput> {
  return invokeCommand<BackgroundTaskOutput>('get_background_task_output', {
    agentId,
    taskId,
    tailLines: options.tailLines ?? null,
    maxBytes: options.maxBytes ?? null,
    since: options.since ?? null,
  });
}

/** Stop, pause or resume a task. Resolves with `ok: false` and a `code` when it could not. */
export async function controlBackgroundTask(
  agentId: string,
  taskId: string,
  action: BackgroundTaskAction,
): Promise<BackgroundTaskControlResult> {
  return invokeCommand<BackgroundTaskControlResult>('control_background_task', {
    agentId,
    taskId,
    action,
  });
}

// --- Post-restart session resume --------------------------------------------------------------

/** Record the currently open session so a pre-restart snapshot can reopen it afterwards. */
export async function setActiveSessionHint(
  agentId: string | null,
  sessionId: string | null,
): Promise<void> {
  if (!isTauriRuntime()) return;
  await invokeCommand('set_active_session_hint', { agentId, sessionId });
}

/** Return pending or recently reconciled restart-resume state, including any session to reopen. */
export async function getRestartResumeState(): Promise<RestartResumeState | null> {
  if (!isTauriRuntime()) return null;
  return invokeCommand<RestartResumeState | null>('get_restart_resume_state');
}

/** Idempotently reconcile and resume any pending sessions captured before a recent restart. */
export async function runRestartResume(): Promise<RestartResumeState | null> {
  if (!isTauriRuntime()) return null;
  return invokeCommand<RestartResumeState | null>('run_restart_resume');
}

/** Subscribe to post-restart session resume updates emitted by the backend. */
export async function listenRestartResumeUpdated(
  handler: (event: RestartResumeUpdatedEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listenEvent<RestartResumeUpdatedEvent>('iris://restart-resume-updated', (event) =>
    handler(event.payload),
  );
}
