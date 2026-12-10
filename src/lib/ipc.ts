import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type {
  AccountPoolSnapshot,
  AccountSwitcherConfig,
  AgentSettings,
  AllJobsResponse,
  AllSessionsResponse,
  AppBootstrap,
  CreateSessionRequest,
  DeepLinkTarget,
  DeployActionResult,
  DeployStatus,
  DeviceLoginStart,
  DeviceLoginStatus,
  FavoriteModel,
  GatewayFallbackChain,
  GatewayPendingApproval,
  HostHealthStatus,
  LocalSessionState,
  ModelOptionsResponse,
  NewSessionDefaults,
  PatchSessionRequest,
  ProjectConfig,
  ProviderAccountPool,
  ProviderAuthSnapshot,
  RespondPendingApprovalRequest,
  RunStreamPayload,
  SeenMarkers,
  SessionListQuery,
  SessionMetrics,
  SessionModelEvents,
  SessionSummary,
  SkillInfo,
  SwitchAccepted,
  SwitchAccountsRequest,
  SwitcherConfigIssue,
  SwitcherPreflight,
  SwitcherStatus,
  TitleCapabilities,
  TitleRequest,
  TitleResult,
  UiPreferences,
  UpdateApplyResult,
  UpdateChannel,
  UpdateCheckResult,
} from './types';

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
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
          menuTransparency: 'glass',
        },
      },
    };
  }
  return invoke<AppBootstrap>('get_app_bootstrap');
}

export async function saveUiPreferences(ui: UiPreferences): Promise<UiPreferences> {
  if (!isTauriRuntime()) return ui;
  return invoke<UiPreferences>('save_ui_preferences', { ui });
}

/** Show the folder that holds the Iris config file in the system file manager. */
export async function openConfigFolder(): Promise<void> {
  if (!isTauriRuntime()) {
    throw new Error('Opening the config folder requires the native Iris desktop app.');
  }
  return invoke<void>('open_config_folder');
}

export async function saveNewSessionDefaults(
  defaults: NewSessionDefaults,
): Promise<NewSessionDefaults> {
  if (!isTauriRuntime()) return defaults;
  return invoke<NewSessionDefaults>('save_new_session_defaults', { defaults });
}

/** Save the Agents settings; resolves with what was written (cleaned by the backend). */
export async function saveAgentSettings(settings: AgentSettings): Promise<AgentSettings> {
  if (!isTauriRuntime()) return settings;
  return invoke<AgentSettings>('save_agent_settings', { settings });
}

/** The fallback chain the agent's gateway profile uses now. */
export async function getAgentFallbackChain(agentId: string): Promise<GatewayFallbackChain> {
  return invoke<GatewayFallbackChain>('get_agent_fallback_chain', { agentId });
}

/** Replace the fallback chain of the agent's gateway profile; an empty list means no fallback. */
export async function setAgentFallbackChain(
  agentId: string,
  chain: FavoriteModel[],
): Promise<GatewayFallbackChain> {
  return invoke<GatewayFallbackChain>('set_agent_fallback_chain', { agentId, chain });
}

/** The model switches the gateway recorded for a session. */
export async function getSessionModelEvents(
  agentId: string,
  sessionId: string,
): Promise<SessionModelEvents> {
  return invoke<SessionModelEvents>('get_session_model_events', { agentId, sessionId });
}

/** Raw contents of the local session state file; parse with `parseLocalSessionState`. */
export async function loadLocalSessionState(): Promise<unknown> {
  if (!isTauriRuntime()) return null;
  return invoke<unknown>('load_local_session_state');
}

export async function saveLocalSessionState(state: LocalSessionState): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>('save_local_session_state', { state });
}

/** Seen markers of the unread state, stored beside the config file on this installation. */
export async function getSessionSeen(): Promise<unknown> {
  if (!isTauriRuntime()) return {};
  return invoke<unknown>('get_session_seen');
}

export async function saveSessionSeen(markers: SeenMarkers): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>('save_session_seen', { markers });
}

export async function removeProject(projectId: string): Promise<ProjectConfig[]> {
  return invoke<ProjectConfig[]>('remove_project', { projectId });
}

export async function setHostSecret(hostId: string, secretValue: string): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return invoke<boolean>('set_host_secret', { hostId, secretValue });
}

export async function checkHostSecret(hostId: string): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return invoke<boolean>('check_host_secret', { hostId });
}

export async function getHostsHealth(): Promise<HostHealthStatus[]> {
  if (!isTauriRuntime()) return [];
  return invoke<HostHealthStatus[]>('get_hosts_health');
}

export async function listAllSessions(query?: SessionListQuery): Promise<AllSessionsResponse> {
  if (!isTauriRuntime()) return { sessions: [], errors: [] };
  return invoke<AllSessionsResponse>('list_all_sessions', { query: query ?? null });
}

export async function createSession(
  agentId: string,
  request: CreateSessionRequest,
): Promise<SessionSummary> {
  return invoke<SessionSummary>('create_session', { agentId, request });
}

export async function getSession(agentId: string, sessionId: string): Promise<SessionSummary> {
  return invoke<SessionSummary>('get_session', { agentId, sessionId });
}

export async function patchSession(
  agentId: string,
  sessionId: string,
  patch: PatchSessionRequest,
): Promise<SessionSummary> {
  return invoke<SessionSummary>('patch_session', { agentId, sessionId, patch });
}

export async function deleteSession(agentId: string, sessionId: string): Promise<void> {
  return invoke<void>('delete_session', { agentId, sessionId });
}

export async function forkSession(agentId: string, sessionId: string): Promise<SessionSummary> {
  return invoke<SessionSummary>('fork_session', { agentId, sessionId });
}

export async function getSessionMessages(
  agentId: string,
  sessionId: string,
  limit?: number,
  offset?: number,
): Promise<unknown> {
  return invoke<unknown>('get_session_messages', {
    agentId,
    sessionId,
    limit: limit ?? null,
    offset: offset ?? null,
  });
}

export async function listSkills(agentId: string): Promise<SkillInfo[]> {
  if (!isTauriRuntime()) return [];
  return invoke<SkillInfo[]>('list_skills', { agentId });
}

export async function getModelOptions(agentId: string): Promise<ModelOptionsResponse> {
  return invoke<ModelOptionsResponse>('get_model_options', { agentId });
}

export async function setSessionModel(
  agentId: string,
  sessionId: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  return invoke<unknown>('set_session_model', { agentId, sessionId, body });
}

export async function listAllJobs(): Promise<AllJobsResponse> {
  if (!isTauriRuntime()) return { jobs: [], errors: [] };
  return invoke<AllJobsResponse>('list_all_jobs');
}

export async function createJob(
  agentId: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  return invoke<unknown>('create_job', { agentId, body });
}

export async function patchJob(
  agentId: string,
  jobId: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  return invoke<unknown>('patch_job', { agentId, jobId, body });
}

export async function deleteJob(agentId: string, jobId: string): Promise<unknown> {
  return invoke<unknown>('delete_job', { agentId, jobId });
}

export async function pauseJob(agentId: string, jobId: string): Promise<unknown> {
  return invoke<unknown>('pause_job', { agentId, jobId });
}

export async function resumeJob(agentId: string, jobId: string): Promise<unknown> {
  return invoke<unknown>('resume_job', { agentId, jobId });
}

export async function runJobNow(agentId: string, jobId: string): Promise<unknown> {
  return invoke<unknown>('run_job_now', { agentId, jobId });
}

export async function getAccountSwitcherStatus(): Promise<SwitcherStatus> {
  if (!isTauriRuntime()) {
    return {
      configured: false,
      hostId: null,
      setupNeeded: false,
      inProgress: false,
      scope: '',
      codex: { selected: null, state: null, accounts: [], warnings: [] },
      claude: { selected: null, state: null, accounts: [], warnings: [] },
      lastOperation: null,
      blockers: [],
    };
  }
  return invoke<SwitcherStatus>('get_account_switcher_status');
}

export async function runAccountSwitcherPreflight(): Promise<SwitcherPreflight> {
  return invoke<SwitcherPreflight>('run_account_switcher_preflight');
}

export async function startAccountSwitch(
  request: SwitchAccountsRequest,
): Promise<SwitchAccepted> {
  return invoke<SwitchAccepted>('start_account_switch', { request });
}

export async function startRun(
  agentId: string,
  body: Record<string, unknown>,
  idempotencyKey?: string,
): Promise<{ run_id: string; status: string; replayed?: boolean }> {
  return invoke<{ run_id: string; status: string; replayed?: boolean }>('start_run', {
    agentId,
    body,
    idempotencyKey: idempotencyKey ?? null,
  });
}

export async function getRun(agentId: string, runId: string): Promise<Record<string, unknown>> {
  return invoke<Record<string, unknown>>('get_run', { agentId, runId });
}

export async function approveRun(
  agentId: string,
  runId: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  return invoke<unknown>('approve_run', { agentId, runId, body });
}

export async function listPendingApprovals(): Promise<GatewayPendingApproval[]> {
  if (!isTauriRuntime()) return [];
  return invoke<GatewayPendingApproval[]>('list_pending_approvals');
}

export async function respondPendingApproval(
  agentId: string,
  body: RespondPendingApprovalRequest,
): Promise<unknown> {
  return invoke<unknown>('respond_pending_approval', { agentId, body });
}

export async function takePendingDeepLink(): Promise<DeepLinkTarget | null> {
  if (!isTauriRuntime()) return null;
  return invoke<DeepLinkTarget | null>('take_pending_deep_link');
}

export async function listenDeepLink(
  handler: (target: DeepLinkTarget) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<DeepLinkTarget>('iris://deep-link', (event) => {
    handler(event.payload);
  });
}

export async function steerRun(
  agentId: string,
  runId: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  return invoke<unknown>('steer_run', { agentId, runId, body });
}

export async function stopRun(agentId: string, runId: string): Promise<unknown> {
  return invoke<unknown>('stop_run', { agentId, runId });
}

export async function subscribeRunEvents(
  agentId: string,
  runId: string,
  lastEventId?: string | null,
): Promise<void> {
  return invoke<void>('subscribe_run_events', {
    agentId,
    runId,
    lastEventId: lastEventId ?? null,
  });
}

export async function unsubscribeRunEvents(agentId: string, runId: string): Promise<void> {
  return invoke<void>('unsubscribe_run_events', { agentId, runId });
}

export async function listenRunEvents(
  handler: (payload: RunStreamPayload) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<RunStreamPayload>('iris://run-event', (event) => {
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
  return invoke<DeployStatus>('get_deploy_status');
}

export async function reloadOrRestartApp(): Promise<DeployActionResult> {
  if (!isTauriRuntime()) {
    return { action: 'reload_webview', message: 'Reloading browser preview…' };
  }
  return invoke<DeployActionResult>('reload_or_restart_app');
}

export async function restartLocalGateway(): Promise<DeployActionResult> {
  if (!isTauriRuntime()) {
    return { action: 'noop', message: 'Gateway restart requires the native Iris desktop app.' };
  }
  return invoke<DeployActionResult>('restart_local_gateway');
}

export async function dismissDeployError(): Promise<void> {
  if (!isTauriRuntime()) return;
  return invoke<void>('dismiss_deploy_error');
}

// --- Provider sign-in (Settings: Models & providers) ---

/** Sign-in status per provider. `bridgeAvailable: false` when the gateway lacks the bridge plugin. */
export async function getProviderAuth(agentId: string): Promise<ProviderAuthSnapshot> {
  return invoke<ProviderAuthSnapshot>('get_provider_auth', { agentId });
}

/**
 * Context, token and prompt-cache figures for one session, from the optional gateway bridge
 * plugin. `bridgeAvailable: false` when the gateway lacks it.
 */
export async function getSessionMetrics(
  agentId: string,
  sessionId: string,
): Promise<SessionMetrics> {
  return invoke<SessionMetrics>('get_session_metrics', { agentId, sessionId });
}

/** What the agent's gateway can do about session names; rejects when it cannot be reached. */
export async function getTitleCapabilities(agentId: string): Promise<TitleCapabilities> {
  return invoke<TitleCapabilities>('get_title_capabilities', { agentId });
}

/**
 * Ask the agent's gateway to name a conversation excerpt. A gateway problem is an `outcome`,
 * not a rejection; nothing is written to any session.
 */
export async function generateSessionTitle(
  agentId: string,
  request: TitleRequest,
): Promise<TitleResult> {
  return invoke<TitleResult>('generate_session_title', { agentId, request });
}

/** Model catalog with every provider re-probed by the gateway; slower than `getModelOptions`. */
export async function refreshModelOptions(agentId: string): Promise<ModelOptionsResponse> {
  return invoke<ModelOptionsResponse>('refresh_model_options', { agentId });
}

export async function startProviderLogin(
  agentId: string,
  providerId: string,
): Promise<DeviceLoginStart> {
  return invoke<DeviceLoginStart>('start_provider_login', { agentId, providerId });
}

export async function pollProviderLogin(
  agentId: string,
  providerId: string,
  sessionId: string,
): Promise<DeviceLoginStatus> {
  return invoke<DeviceLoginStatus>('poll_provider_login', { agentId, providerId, sessionId });
}

export async function cancelProviderLogin(
  agentId: string,
  providerId: string,
  sessionId: string,
): Promise<void> {
  return invoke<void>('cancel_provider_login', { agentId, providerId, sessionId });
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
  return invoke<string>('set_provider_api_key', { agentId, providerId, apiKey });
}

/** Open an https link in the system browser. */
export async function openExternalUrl(url: string): Promise<void> {
  return invoke<void>('open_external_url', { url });
}

// --- Account switcher configuration (Settings: Accounts) ---

export async function getAccountSwitcherConfig(): Promise<AccountSwitcherConfig | null> {
  if (!isTauriRuntime()) return null;
  return invoke<AccountSwitcherConfig | null>('get_account_switcher_config');
}

export async function validateAccountSwitcherConfig(
  config: AccountSwitcherConfig,
): Promise<SwitcherConfigIssue[]> {
  return invoke<SwitcherConfigIssue[]>('validate_account_switcher_config', { config });
}

export async function saveAccountSwitcherConfig(
  config: AccountSwitcherConfig,
): Promise<AccountSwitcherConfig> {
  return invoke<AccountSwitcherConfig>('save_account_switcher_config', { config });
}

export async function removeAccountSwitcherConfig(): Promise<void> {
  return invoke<void>('remove_account_switcher_config');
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
  return invoke<UpdateCheckResult>('check_app_updates', { channel: channel ?? null });
}

export async function applyAppUpdate(channel?: UpdateChannel): Promise<UpdateApplyResult> {
  if (!isTauriRuntime()) {
    throw new Error('Applying updates requires the native Iris desktop app.');
  }
  return invoke<UpdateApplyResult>('apply_app_update', { channel: channel ?? null });
}

// --- Stock Hermes account pool (iris-gateway-bridge) ---

export async function getAccountPool(agentId?: string | null): Promise<AccountPoolSnapshot> {
  if (!isTauriRuntime()) {
    return {
      bridgeAvailable: false,
      agentId: agentId ?? 'local-root',
      hostName: 'Local',
      providers: [],
    };
  }
  return invoke<AccountPoolSnapshot>('get_account_pool', { agentId: agentId ?? null });
}

export async function setAccountPoolPriority(
  provider: string,
  credentialId: string,
  agentId?: string | null,
): Promise<ProviderAccountPool> {
  return invoke<ProviderAccountPool>('set_account_pool_priority', {
    agentId: agentId ?? null,
    provider,
    credentialId,
  });
}

export async function resetAccountPoolCooldowns(
  provider: string,
  agentId?: string | null,
): Promise<ProviderAccountPool> {
  return invoke<ProviderAccountPool>('reset_account_pool_cooldowns', {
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
  return invoke<ProviderAccountPool>('rename_account_pool_credential', {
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
  return invoke<ProviderAccountPool>('reorder_account_pool_credentials', {
    agentId: agentId ?? null,
    provider,
    order,
  });
}
