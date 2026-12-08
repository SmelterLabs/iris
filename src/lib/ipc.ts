import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type {
  AllJobsResponse,
  AllSessionsResponse,
  AppBootstrap,
  CreateSessionRequest,
  DeployActionResult,
  DeployStatus,
  HostHealthStatus,
  ModelOptionsResponse,
  NewSessionDefaults,
  PatchSessionRequest,
  ProjectConfig,
  RunStreamPayload,
  SessionListQuery,
  SessionSummary,
  SkillInfo,
  SwitchAccepted,
  SwitchAccountsRequest,
  SwitcherPreflight,
  SwitcherStatus,
  UiPreferences,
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
          sidebarWidth: 320,
          sidebarCollapsed: false,
          collapsedGroups: [],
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

export async function addProject(name: string, path: string): Promise<ProjectConfig[]> {
  return invoke<ProjectConfig[]>('add_project', { name, path });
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
