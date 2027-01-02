/**
 * The backend of standalone Preview mode: every command the app sends is answered here from
 * sample data kept in memory (`fixtures.ts`). `transport.ts` routes to it only when the page
 * is open in a browser and no `iris-web` API is mounted at its origin.
 *
 * Changes made in the UI (a renamed or pinned session, a new session, a sent message, an
 * edited job or setting) are applied to the in-memory copy and are gone on reload. Nothing
 * here reads or writes a config file, a credential or a gateway. A command with no sample
 * answer is rejected with a message that names Preview mode, so a part of the UI that cannot
 * work here says so instead of looking broken.
 */
import type { FilePreview } from '../artifacts';
import { applyLocalStatePatch } from '../drafts';
import { parseLocalSessionState } from '../pendingSessions';
import type { SessionCompactionEvent } from '../compaction.svelte';
import type { SubagentEventEnvelope, SubagentRosterRow } from '../subagents';
import type {
  AgentConfig,
  AgentSettings,
  BackgroundTask,
  BackgroundTaskControlResult,
  BackgroundTaskList,
  BackgroundTaskOutput,
  BackgroundTaskSource,
  BackgroundTaskStatus,
  ComputerUseRouteConfig,
  CustomEndpoint,
  FavoriteModel,
  GatewayToolRoutes,
  GatewayPendingApproval,
  HiddenProject,
  HostConfig,
  IrisConfig,
  JobRecord,
  JobRuns,
  MessageSearchHit,
  MessageSearchResult,
  ModelSwitchEvent,
  NewSessionDefaults,
  PersistedMessage,
  ProjectConfig,
  RunStreamPayload,
  SandboxConfig,
  SessionSummary,
  SubagentModelConfig,
  UiPreferences,
} from '../types';
import { isSameAddress } from '../settings/workspace';
import { hiddenProjectKey, hiddenSessionTest } from '../hiddenProjects';
import { parseCron } from '../jobSchedule';
import { parseReasoningEffort } from '../reasoningEffort';
import { bindingFor, matchesBinding, type LocalModelEntry, type LocalModelPlan, type LocalModelSettings, type ModelBinding } from '../localModels';
import {
  PREVIEW_CONFIG_PATH,
  PREVIEW_SKILLS,
  PREVIEW_VERSION,
  SAMPLE_BACKGROUND_TASKS,
  SAMPLE_CHANGES,
  SAMPLE_FILES,
  SAMPLE_APPROVALS,
  SAMPLE_JOBS,
  SAMPLE_REPLIES,
  SAMPLE_REPLY_TOOL,
  SAMPLE_SESSIONS,
  SAMPLE_TASKS_UNSUPPORTED_HOST,
  SAMPLE_TASK_TICK_SECS,
  type SampleBackgroundTask,
  hoursTo,
  previewAccountPool,
  previewAccountUsage,
  previewConfig,
  previewModelOptions,
  previewProviderAuth,
  sampleMessages,
} from './fixtures';

type Args = Record<string, unknown>;
type Emit = (eventName: string, payload: unknown) => void;

let emit: Emit = () => {};

/** Called by the transport once, so events made here reach the app's listeners. */
export function connectPreviewEvents(emitter: Emit): void {
  emit = emitter;
}

/** A session as the sample gateway stores it; agent and project names are added when listed. */
interface StoredSession {
  id: string;
  agentId: string;
  title: string;
  titleSource: 'derived' | 'llm' | 'user' | null;
  cwd: string | null;
  gitBranch: string | null;
  provider: string | null;
  model: string | null;
  reasoningEffort: string | null;
  fast?: boolean;
  pinned: boolean;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  source: string | null;
  messages: PersistedMessage[];
  nextMessageId: number;
}

interface PreviewRun {
  runId: string;
  agentId: string;
  sessionId: string;
  status: 'running' | 'completed' | 'cancelled';
  output: string;
  seq: number;
  timers: Array<ReturnType<typeof setTimeout>>;
  /** The approval a scripted turn waits on, while it waits. */
  approval?: { requestId: string; callId: string; answer: (choice: string) => void } | null;
}

/** A sample background task and what happened to it since the page was loaded. */
interface PreviewTask {
  sample: SampleBackgroundTask;
  status: BackgroundTaskStatus;
  startedAt: number;
  exitedAt: number | null;
  exitCode: number | null;
  /** The output still kept, every line ending in a line break. */
  text: string;
  /** Characters of older output that were dropped from `text`. */
  dropped: number;
  /** When the last line of a running task was printed (seconds). */
  lastTickAt: number;
  tickIndex: number;
}

interface PreviewSubagent {
  subagentId: string;
  agentId: string;
  sessionId: string;
  childSessionId: string;
  delegationId: string;
  goal: string;
  model: string;
  provider: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'interrupted';
  live: boolean;
  acceptingSteer: boolean;
  toolCount: number;
  lastTool?: string;
  summary?: string;
  durationSeconds?: number;
  startedAt: number;
  endedAt?: number;
  messages: PersistedMessage[];
  nextMessageId: number;
  tailLines: string[];
  timers: Array<ReturnType<typeof setTimeout>>;
}

interface PreviewState {
  config: IrisConfig;
  sessions: StoredSession[];
  jobs: JobRecord[];
  tasks: PreviewTask[];
  subagents: Map<string, PreviewSubagent[]>;
  /** Approvals of turns another client started. */
  approvals: GatewayPendingApproval[];
  runs: Map<string, PreviewRun>;
  localSessionState: unknown;
  seen: Record<string, unknown>;
  notes: Map<string, string>;
  fallbackChains: Map<string, FavoriteModel[]>;
  delegationDefaults: Map<string, SubagentModelConfig>;
  /** The `voice` keys Settings → Voice stored, per agent. */
  voiceSettings: Map<string, Record<string, string>>;
  toolRoutes: Map<string, GatewayToolRoutes>;
  customEndpoints: Map<string, CustomEndpoint[]>;
  localModels: LocalModelEntry[];
  servedLocalModels: Map<string, string>;
  localModelBusy: boolean;
  modelEvents: Map<string, ModelSwitchEvent[]>;
  tokensCleared: Set<string>;
  accountPools: Map<string, ReturnType<typeof previewAccountPool>>;
  activeSessionHint: { agentId: string; sessionId: string } | null;
  serial: number;
  replies: number;
}

function nowSecs(): number {
  return Math.floor(Date.now() / 1000);
}

/** A typed schedule as a gateway stores it: an interval, one moment or cron code. */
function parsedSchedule(text: string): Record<string, unknown> {
  const interval = /^(?:every\s+)?(\d+)\s*(m|h)$/.exec(text.trim());
  if (interval) return { kind: 'interval', minutes: Number(interval[1]) * (interval[2] === 'h' ? 60 : 1) };
  if (/^(?:once|in)\s|^\d{4}-\d{2}-\d{2}/.test(text.trim())) return { kind: 'once' };
  return { kind: 'cron', expr: text };
}

function freshSubagents(now: number): Map<string, PreviewSubagent[]> {
  const startedAt = now - 360;
  const endedAt = now - 342;
  const worker: PreviewSubagent = {
    subagentId: 'sub-preview-theme',
    agentId: 'agent-alpha',
    sessionId: 'session-dark-mode',
    childSessionId: 'child-preview-theme',
    delegationId: 'del-preview-1',
    goal: 'Audit the theme tokens for contrast regressions',
    model: 'claude-fable-5-2',
    provider: 'anthropic',
    status: 'completed',
    live: false,
    acceptingSteer: false,
    toolCount: 2,
    lastTool: 'read_file',
    summary: 'Checked dark tokens; asked whether to include high-contrast surfaces.',
    durationSeconds: 18,
    startedAt,
    endedAt,
    messages: [
      {
        id: 1,
        role: 'user',
        content: 'Audit the theme tokens for contrast regressions',
        timestamp: startedAt,
      },
      {
        id: 2,
        role: 'assistant',
        content: '',
        timestamp: startedAt + 3,
        tool_calls: [
          {
            id: 'call-preview-1',
            function: { name: 'read_file', arguments: '{"path":"/workspace/demo-app/src/theme.css"}' },
          },
        ],
      },
      {
        id: 3,
        role: 'tool',
        tool_call_id: 'call-preview-1',
        content: '{"output":"Read 84 lines"}',
        timestamp: startedAt + 5,
      },
      {
        id: 4,
        role: 'assistant',
        content:
          'All primary text pairs pass AA contrast in dusk mode. Should I also audit the high-contrast theme overrides?',
        timestamp: endedAt,
      },
    ],
    nextMessageId: 5,
    tailLines: [
      '$ read_file /workspace/demo-app/src/theme.css',
      'Checked 14 foreground/background token pairs.',
      'Returned with follow-up question.',
    ],
    timers: [],
  };
  const paintWorker: PreviewSubagent = {
    subagentId: 'sub-preview-paint',
    agentId: 'agent-alpha',
    sessionId: 'session-dark-mode',
    childSessionId: 'child-preview-paint',
    delegationId: 'del-preview-1',
    goal: 'Check the inline theme script for first-paint flash',
    model: 'gpt-6.2-sol',
    provider: 'openai',
    status: 'completed',
    live: false,
    acceptingSteer: false,
    toolCount: 2,
    lastTool: 'read_file',
    summary: 'Confirmed inline script sets data-theme before stylesheets paint.',
    durationSeconds: 11,
    startedAt: startedAt + 2,
    endedAt: startedAt + 13,
    messages: [
      {
        id: 1,
        role: 'user',
        content: 'Check the inline theme script for first-paint flash',
        timestamp: startedAt + 2,
      },
      {
        id: 2,
        role: 'assistant',
        content: '',
        timestamp: startedAt + 4,
        tool_calls: [
          {
            id: 'call-preview-paint-1',
            function: { name: 'read_file', arguments: '{"path":"/workspace/demo-app/index.html"}' },
          },
        ],
      },
      {
        id: 3,
        role: 'tool',
        tool_call_id: 'call-preview-paint-1',
        content: '{"output":"Read 38 lines"}',
        timestamp: startedAt + 6,
      },
      {
        id: 4,
        role: 'assistant',
        content:
          'The inline `<script>` runs synchronously in `<head>` before any CSS paints, so stored dark choices render without a white flash.',
        timestamp: startedAt + 13,
      },
    ],
    nextMessageId: 5,
    tailLines: [
      '$ read_file /workspace/demo-app/index.html',
      'Verified inline script executes before first paint.',
      'Completed with zero flash regressions.',
    ],
    timers: [],
  };
  return new Map([[`${worker.agentId}::${worker.sessionId}`, [worker, paintWorker]]]);
}

function agentHasSubagentFixture(agentId: string): boolean {
  const prefix = `${agentId}::`;
  for (const key of state.subagents.keys()) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

function agentUsesNativeSession(agentId: string): boolean {
  const agent = state.config.agents.find((a) => a.id === agentId);
  const host = agent ? state.config.hosts.find((h) => h.id === agent.hostId) : null;
  if (!host) return false;
  if (host.sessionConnection === 'native') return true;
  if (!agentHasSubagentFixture(agentId)) return false;
  return host.sessionConnection !== 'api';
}

function freshState(): PreviewState {
  const now = nowSecs();
  const config = previewConfig();
  const subagents = freshSubagents(now);
  const nativeAgents = new Set(
    [...subagents.keys()].map((key) => key.slice(0, key.indexOf('::'))).filter(Boolean),
  );
  const seen: Record<string, unknown> = {};
  const sessions = SAMPLE_SESSIONS.map((sample): StoredSession => {
    const updatedAt = now - sample.minutesAgo * 60;
    const messages = sampleMessages(sample, updatedAt);
    if (sample.unread) {
      // Seen before its last reply arrived, so the session opens as unread.
      seen[`${sample.agentId}:${sample.id}`] = {
        updatedAt: updatedAt - 600,
        messageCount: Math.max(0, messages.length - 1),
      };
    }
    return {
      id: sample.id,
      agentId: sample.agentId,
      title: sample.title,
      titleSource: 'llm',
      cwd: sample.cwd,
      gitBranch: sample.gitBranch,
      provider: sample.provider,
      model: sample.model,
      reasoningEffort: sample.reasoningEffort,
      pinned: sample.pinned === true,
      archived: sample.archived === true,
      createdAt: updatedAt - messages.length * 40 - 120,
      updatedAt,
      source: sample.source ?? (nativeAgents.has(sample.agentId) ? 'local' : 'api_server'),
      messages,
      nextMessageId: messages.length + 1,
    };
  });
  const hour = 3_600_000;
  const jobs = SAMPLE_JOBS.map((job): JobRecord => {
    const agent = config.agents.find((a) => a.id === job.agentId);
    return {
      id: job.id,
      hostId: agent?.hostId ?? '',
      agentId: job.agentId,
      agentName: agent?.name ?? job.agentId,
      name: job.name,
      prompt: job.prompt,
      scheduleDisplay: job.expr,
      schedule: parsedSchedule(job.expr),
      timezone: null,
      enabled: job.enabled,
      state: job.enabled ? 'scheduled' : 'paused',
      model: null,
      provider: null,
      nextRunAt: job.nextInHours === null ? null : new Date(now * 1000 + job.nextInHours * hour).toISOString(),
      lastRunAt: job.lastHoursAgo === null ? null : new Date(now * 1000 - job.lastHoursAgo * hour).toISOString(),
      pausedReason: job.enabled ? null : 'Paused by the user.',
      lastStatus: job.lastStatus ?? null,
      lastError: job.lastError ?? null,
      running: Boolean(job.running),
      originChatId: job.originSessionId ?? null,
      originPlatform: job.originSessionId ? 'local' : null,
    };
  });
  const toolRoutes = new Map<string, GatewayToolRoutes>([
    [
      'agent-alpha',
      {
        bridgeAvailable: true,
        supported: true,
        writable: true,
        computerUse: {
          enabled: true,
          provider: 'openai',
          model: 'gpt-6.1-terra',
          reasoningEffort: 'low',
          toolsets: ['browser', 'computer_use'],
          mcpServers: ['browser-tools', 'desktop-control'],
          tools: ['capture_viewport'],
          exitTools: ['release_desktop'],
          minCalls: 2,
          exitAfterNonMatchingRounds: 3,
        },
        availableScopes: {
          toolsets: [
            { name: 'browser', enabled: true },
            { name: 'computer_use', enabled: true },
            { name: 'terminal', enabled: true },
          ],
          mcpServers: [
            { name: 'browser-tools', enabled: true },
            { name: 'desktop-control', enabled: true },
            { name: 'docs-search', enabled: false },
          ],
        },
      },
    ],
    [
      'agent-beta',
      {
        bridgeAvailable: true,
        supported: true,
        writable: true,
        computerUse: {
          enabled: true,
          provider: 'openai',
          model: 'gpt-6.1-terra',
          reasoningEffort: 'medium',
          toolsets: ['browser', 'computer_use'],
          mcpServers: [],
          tools: [],
          exitTools: [],
          minCalls: 2,
          exitAfterNonMatchingRounds: 3,
        },
        availableScopes: {
          toolsets: [
            { name: 'browser', enabled: true },
            { name: 'computer_use', enabled: true },
          ],
          mcpServers: [{ name: 'browser-tools', enabled: true }],
        },
      },
    ],
    [
      'agent-gamma',
      {
        bridgeAvailable: true,
        supported: false,
        writable: true,
        computerUse: null,
        availableScopes: {
          toolsets: [{ name: 'browser', enabled: true }],
          mcpServers: [{ name: 'remote-browser', enabled: true }],
        },
      },
    ],
  ]);
  return {
    config,
    sessions,
    jobs,
    tasks: freshTasks(now),
    subagents,
    approvals: SAMPLE_APPROVALS.map((approval) => ({ ...approval })),
    runs: new Map(),
    localSessionState: null,
    seen,
    notes: new Map([['demo-app', 'Ship dark mode behind the settings toggle first.\n- [x] theme storage\n- [ ] first paint']]),
    fallbackChains: new Map(),
    delegationDefaults: new Map(),
    voiceSettings: new Map(),
    toolRoutes,
    customEndpoints: new Map(config.agents.map((agent) => [agent.id, [
      { id: 'custom:local-demo', name: 'Local demo', apiUrl: 'http://127.0.0.1:8080/v1', model: 'demo/loaded' },
      { id: 'custom:offline-demo', name: 'Offline demo', apiUrl: 'http://127.0.0.1:8081/v1', model: 'demo/offline' },
    ]])),
    localModels: [
      { agentId: 'agent-alpha', binding: { endpointId: 'custom:local-demo', apiUrl: 'http://127.0.0.1:8080/v1', model: 'demo/loaded' },
        settings: { start: { executable: '/preview/model-server', args: ['loaded'] }, stop: { executable: '/preview/model-stop', args: ['loaded'] }, group: 'demo-gpu', conflictPort: null } },
      { agentId: 'agent-alpha', binding: { endpointId: 'custom:offline-demo', apiUrl: 'http://127.0.0.1:8081/v1', model: 'demo/offline' },
        settings: { start: { executable: '/preview/model-server', args: ['offline'] }, stop: { executable: '/preview/model-stop', args: ['offline'] }, group: 'demo-gpu', conflictPort: 9000 } },
    ],
    servedLocalModels: new Map([['http://127.0.0.1:8080/v1', 'demo/loaded']]),
    localModelBusy: false,
    modelEvents: new Map(),
    tokensCleared: new Set(),
    accountPools: new Map(),
    activeSessionHint: null,
    serial: 0,
    replies: 0,
  };
}

let state: PreviewState = freshState();

/** Test-only: forget every change and stop scripted replies that are still streaming. */
export function _resetPreviewBackendForTest(): void {
  for (const run of state.runs.values()) run.timers.forEach(clearTimeout);
  for (const list of state.subagents.values()) {
    for (const worker of list) worker.timers.forEach(clearTimeout);
  }
  state = freshState();
  emit = () => {};
}

// --- Helpers ---------------------------------------------------------------------------

function unavailable(cmd: string): never {
  throw new Error(
    `Preview mode: '${cmd}' has no sample data. Run the Iris app or an Iris web server to use it.`,
  );
}

const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const record = (value: unknown): Args =>
  value && typeof value === 'object' ? (value as Args) : {};
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function nextId(prefix: string): string {
  state.serial += 1;
  return `${prefix}-${state.serial}`;
}

function agentOf(agentId: unknown): AgentConfig {
  const agent = state.config.agents.find((a) => a.id === agentId);
  if (!agent) throw new Error(`Preview mode: unknown agent '${String(agentId)}'.`);
  return agent;
}

function normalizePath(path: string): string {
  const trimmed = path.trim().replace(/\\/g, '/');
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;
}

/** The configured project a folder belongs to: the one with the longest matching path. */
function projectForPath(path: string | null): ProjectConfig | null {
  if (!path) return null;
  const target = normalizePath(path);
  let best: ProjectConfig | null = null;
  for (const project of state.config.projects) {
    const root = normalizePath(project.path);
    if (target !== root && !target.startsWith(`${root}/`)) continue;
    if (!best || root.length > normalizePath(best.path).length) best = project;
  }
  return best;
}

function baseName(path: string): string {
  const parts = normalizePath(path).split('/').filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function messageText(message: PersistedMessage): string {
  return typeof message.content === 'string' ? message.content : '';
}

function summarize(stored: StoredSession): SessionSummary {
  const agent = state.config.agents.find((a) => a.id === stored.agentId);
  const firstUser = stored.messages.find((m) => m.role === 'user');
  const preview = firstUser ? messageText(firstUser).slice(0, 200) : '';
  const cwd = stored.cwd ?? null;
  const folder = cwd ?? agent?.defaultProject ?? null;
  const project = projectForPath(folder);
  const title = stored.title.trim();
  return {
    id: stored.id,
    title: title || preview.slice(0, 64) || 'Untitled session',
    preview,
    hostId: agent?.hostId ?? '',
    agentId: stored.agentId,
    agentName: agent?.name ?? stored.agentId,
    agentColor: agent?.color ?? '#7c8cff',
    projectName: project?.name ?? (folder ? baseName(folder) : 'Unassigned'),
    projectInferred: !cwd && Boolean(folder),
    cwd,
    gitBranch: stored.gitBranch,
    gitRepoRoot: cwd,
    model: stored.model,
    provider: stored.provider,
    reasoningEffort: stored.reasoningEffort,
    fast: stored.fast,
    status: stored.archived ? 'archived' : 'idle',
    pinned: stored.pinned,
    archived: stored.archived,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
    messageCount: stored.messages.length,
    source: stored.source,
    titleOrigin: title ? 'gateway' : preview ? 'preview' : 'none',
    titleSource: title ? stored.titleSource : null,
  };
}

function findSession(agentId: unknown, sessionId: unknown): StoredSession {
  const found = state.sessions.find((s) => s.agentId === agentId && s.id === sessionId);
  if (!found) throw new Error('Preview mode: this session no longer exists.');
  return found;
}

function appendMessage(session: StoredSession, message: PersistedMessage): void {
  session.messages = [
    ...session.messages,
    { ...message, id: session.nextMessageId, session_id: session.id, timestamp: Date.now() / 1000 },
  ];
  session.nextMessageId += 1;
  session.updatedAt = nowSecs();
}

function copySession(source: StoredSession, messages: PersistedMessage[]): StoredSession {
  const id = nextId('preview-session');
  const now = nowSecs();
  const copy: StoredSession = {
    ...source,
    id,
    title: source.title ? `${source.title} (fork)` : '',
    titleSource: source.title ? 'derived' : null,
    pinned: false,
    archived: false,
    source: agentUsesNativeSession(source.agentId) ? 'local' : 'api_server',
    createdAt: now,
    updatedAt: now,
    messages: messages.map((m) => ({ ...m, session_id: id })),
  };
  state.sessions = [copy, ...state.sessions];
  return copy;
}

/** A title made from the first message, as a stand-in for a model-written one. */
function titleFromText(text: string): string | null {
  const words = text
    .replace(/[`*_#>]/g, '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6);
  if (words.length === 0) return null;
  const title = words.join(' ').replace(/[.,;:!?]+$/, '');
  return title.charAt(0).toUpperCase() + title.slice(1);
}

// --- Configuration -----------------------------------------------------------------------

function hostViews() {
  return state.config.hosts.map((host) => ({
    id: host.id,
    name: host.name,
    baseUrl: host.baseUrl,
    hermesHome: host.hermesHome ?? null,
    gatewayRestartCommand: host.gatewayRestartCommand ?? null,
    gatewayRestartTimeoutSecs: host.gatewayRestartTimeoutSecs ?? null,
    sessionConnection: host.sessionConnection ?? 'auto',
    isLocal: /\/\/(127\.0\.0\.1|localhost)[:/]/.test(`${host.baseUrl}/`),
    tokenSet: !state.tokensCleared.has(host.id),
    tokenEnvVar: null,
    tokenError: null,
  }));
}

/** The answer of every workspace change; the rest of the app is told as the backend would. */
function workspaceChanged() {
  emit('iris://config-changed', clone(state.config));
  return workspaceSnapshot();
}

function workspaceSnapshot() {
  return {
    hosts: hostViews(),
    agents: clone(state.config.agents),
    projects: clone(state.config.projects),
  };
}

function slugId(name: string, taken: string[]): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'item';
  let id = base;
  for (let n = 2; taken.includes(id); n += 1) id = `${base}-${n}`;
  return id;
}

function hostFromInput(input: Args, base: HostConfig): HostConfig {
  return {
    ...base,
    name: str(input.name)?.trim() || base.name,
    baseUrl: str(input.baseUrl)?.trim() || base.baseUrl,
    hermesHome: str(input.hermesHome),
    gatewayRestartCommand: str(input.gatewayRestartCommand),
    gatewayRestartTimeoutSecs:
      typeof input.gatewayRestartTimeoutSecs === 'number' ? input.gatewayRestartTimeoutSecs : null,
    sessionConnection:
      input.sessionConnection === 'api'
        ? 'api'
        : input.sessionConnection === 'native'
          ? 'native'
          : 'auto',
  };
}

function agentFromInput(input: Args, base: AgentConfig): AgentConfig {
  return {
    ...base,
    name: str(input.name)?.trim() || base.name,
    color: str(input.color) || base.color,
    hostId: str(input.hostId) || base.hostId,
    profile: str(input.profile)?.trim() || null,
    defaultProject: str(input.defaultProject)?.trim() || null,
  };
}

function projectFromInput(input: Args, base: ProjectConfig): ProjectConfig {
  return {
    ...base,
    name: str(input.name)?.trim() || base.name,
    path: str(input.path)?.trim() || base.path,
    defaultAgentId: str(input.defaultAgentId),
  };
}

function removeProjectById(projectId: unknown, reassignTo: unknown): void {
  const removed = state.config.projects.find((p) => p.id === projectId);
  if (!removed) return;
  const replacement = state.config.projects.find((p) => p.id === reassignTo) ?? null;
  state.config.projects = state.config.projects.filter((p) => p.id !== projectId);
  state.config.agents = state.config.agents.map((agent) =>
    agent.defaultProject === removed.path
      ? { ...agent, defaultProject: replacement?.path ?? null }
      : agent,
  );
  pushHidden({ name: removed.name, path: removed.path });
}

function hiddenList(): HiddenProject[] {
  return state.config.ui.hiddenProjects ?? [];
}

function pushHidden(entry: HiddenProject): void {
  const key = hiddenProjectKey(entry);
  state.config.ui.hiddenProjects = [
    ...hiddenList().filter((e) => hiddenProjectKey(e) !== key),
    { ...entry, hiddenAt: nowSecs() },
  ];
}

/** The folder is a project now, so nothing about it stays hidden. */
function unhideFolder(path: string): void {
  state.config.ui.hiddenProjects = hiddenList().filter((e) => normalizePath(e.path) !== normalizePath(path));
}

// --- Sample folders ------------------------------------------------------------------------

/** Where a path lies inside a sample project: its project root and the path below it. */
function locate(path: string): { root: string; relative: string } | null {
  const project = projectForPath(path);
  if (!project) return null;
  const root = normalizePath(project.path);
  return { root, relative: normalizePath(path).slice(root.length).replace(/^\//, '') };
}

function listDir(path: string) {
  const at = locate(path);
  if (!at) return null;
  const prefix = at.relative ? `${at.relative}/` : '';
  const folders = new Set<string>();
  const files: Array<{ name: string; size: number }> = [];
  for (const [file, content] of Object.entries(SAMPLE_FILES)) {
    if (!file.startsWith(prefix)) continue;
    const rest = file.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash === -1) files.push({ name: rest, size: content.length });
    else folders.add(rest.slice(0, slash));
  }
  if (at.relative && folders.size === 0 && files.length === 0) return null;
  const full = (name: string) => `${at.root}/${prefix}${name}`;
  return {
    root: at.root,
    folders: [...folders].sort().map((name) => ({ name, path: full(name) })),
    files: files.sort((a, b) => a.name.localeCompare(b.name)).map((f) => ({ ...f, path: full(f.name) })),
  };
}

const NO_GIT = { isRepo: false, isRoot: false, branch: null };

function folderListing(path: string) {
  const target = normalizePath(path || '/workspace');
  const roots = ['/workspace'];
  if (target === '/workspace' || target === '/' || target === '') {
    return {
      path: '/workspace',
      name: 'workspace',
      parent: null,
      separator: '/',
      home: '/workspace',
      roots,
      entries: state.config.projects
        .filter((p) => normalizePath(p.path).startsWith('/workspace/'))
        .map((p) => ({ name: baseName(p.path), path: normalizePath(p.path) })),
      truncated: false,
      git: NO_GIT,
    };
  }
  const listed = listDir(target);
  if (!listed) return null;
  return {
    path: target,
    name: baseName(target),
    parent: target.slice(0, target.lastIndexOf('/')) || '/',
    separator: '/',
    home: '/workspace',
    roots,
    entries: listed.folders,
    truncated: false,
    git: { isRepo: true, isRoot: target === listed.root, branch: 'main' },
  };
}

// --- Scripted replies ------------------------------------------------------------------------

function emitRunFrame(run: PreviewRun, body: Args): void {
  const json = { ...body, seq: run.seq };
  const payload: RunStreamPayload = {
    agentId: run.agentId,
    runId: run.runId,
    kind: 'frame',
    frame: { event: null, id: String(run.seq), data: JSON.stringify(json), json },
    error: null,
  };
  run.seq += 1;
  emit('iris://run-event', payload);
}

/** Seconds a scripted approval waits before the turn goes on without it. */
export const PREVIEW_APPROVAL_TIMEOUT_S = 20;
/** How long the scripted turn keeps working after its approval timed out. */
const PREVIEW_APPROVAL_CONTINUE_MS = 8000;

/**
 * A scripted turn that asks to approve a command and waits `PREVIEW_APPROVAL_TIMEOUT_S`, as a
 * gateway does: answered in time, the command runs; otherwise it is refused and the turn goes on.
 * The gateway sends no event when the wait runs out, and neither does this.
 */
function startApprovalReply(session: StoredSession, run: PreviewRun): PreviewRun {
  const callId = `${run.runId}-call`;
  const requestId = `${run.runId}-approval`;
  const command = 'rm -rf build/';
  const timers = run.timers;
  const at = (ms: number, step: () => void) => {
    timers.push(
      setTimeout(() => {
        if (run.status === 'running') step();
      }, ms),
    );
  };
  const finish = (text: string, afterMs: number) => {
    let delay = afterMs;
    for (const chunk of text.match(/[\s\S]{1,18}/g) ?? []) {
      delay += 35;
      at(delay, () => {
        run.output += chunk;
        emitRunFrame(run, { event: 'message.delta', delta: chunk });
      });
    }
    at(delay + 150, () => {
      run.status = 'completed';
      appendMessage(session, { role: 'assistant', content: run.output, finish_reason: 'stop' });
      emitRunFrame(run, { event: 'run.completed', output: run.output });
    });
  };

  at(250, () => emitRunFrame(run, { event: 'run.started' }));
  at(500, () => {
    const lead = 'Clearing the old build output first. ';
    run.output += lead;
    emitRunFrame(run, { event: 'message.delta', delta: lead });
  });
  at(700, () => {
    emitRunFrame(run, { event: 'tool.started', tool: 'terminal', preview: command, tool_call_id: callId });
    emitRunFrame(run, {
      event: 'approval.request',
      request_id: requestId,
      command,
      description: 'Recursive delete of a folder',
      why: 'Your approval rules ask before a folder is deleted. Close to the saved rule `rm -rf dist`.',
      choices: ['once', 'session', 'always', 'deny'],
      timeout_s: PREVIEW_APPROVAL_TIMEOUT_S,
    });
    const timeout = setTimeout(() => {
      if (run.status !== 'running' || run.approval?.requestId !== requestId) return;
      run.approval = null;
      emitRunFrame(run, {
        event: 'tool.failed',
        tool: 'terminal',
        tool_call_id: callId,
        error: true,
        preview: 'BLOCKED: approval timed out',
      });
      // The turn goes on with other work, as a long turn does after a refused action.
      const nextCall = `${run.runId}-call-2`;
      at(400, () =>
        emitRunFrame(run, { event: 'tool.started', tool: 'terminal', preview: 'du -sh build/', tool_call_id: nextCall }),
      );
      at(PREVIEW_APPROVAL_CONTINUE_MS, () =>
        emitRunFrame(run, {
          event: 'tool.completed',
          tool: 'terminal',
          tool_call_id: nextCall,
          duration: 1.2,
          preview: '412M\tbuild/',
        }),
      );
      finish(
        'The delete was not approved in time, so the build folder (412 MB) was left in place.',
        PREVIEW_APPROVAL_CONTINUE_MS + 200,
      );
    }, 700 + PREVIEW_APPROVAL_TIMEOUT_S * 1000);
    timers.push(timeout);
    run.approval = {
      requestId,
      callId,
      answer: (choice) => {
        clearTimeout(timeout);
        run.approval = null;
        emitRunFrame(run, { event: 'approval.responded', choice, request_id: requestId, resolved: 1 });
        const denied = choice === 'deny';
        emitRunFrame(run, {
          event: denied ? 'tool.failed' : 'tool.completed',
          tool: 'terminal',
          tool_call_id: callId,
          error: denied,
          preview: denied ? 'BLOCKED: denied by the user' : '',
        });
        finish(denied ? 'Understood, the build folder stays.' : 'Done: the build folder is gone.', 0);
      },
    };
  });
  return run;
}

/** The backup that answers a scripted fallback turn (another one when it is the chosen model). */
const PREVIEW_FALLBACK_MODEL = { provider: 'anthropic', model: 'claude-opus-5-5' };
const PREVIEW_FALLBACK_ALT_MODEL = { provider: 'openrouter', model: 'google/gemini-4-neon' };

/** How long the scripted compaction takes. */
export const PREVIEW_COMPACTION_MS = 20_000;

/** Store the user's message and stream a scripted reply to it, as a gateway run would. */
function startReply(agentId: string, sessionId: string, prompt: string) {
  const session = findSession(agentId, sessionId);
  appendMessage(session, { role: 'user', content: prompt });

  if (/\bapproval\b/i.test(prompt)) {
    const run: PreviewRun = {
      runId: nextId('preview-run'),
      agentId,
      sessionId,
      status: 'running',
      output: '',
      seq: 0,
      timers: [],
      approval: null,
    };
    state.runs.set(run.runId, run);
    return startApprovalReply(session, run);
  }

  const reply = SAMPLE_REPLIES[state.replies % SAMPLE_REPLIES.length].replace(
    '{prompt}',
    prompt.trim().split('\n').join('\n> ') || '(an empty message)',
  );
  const withTool = state.replies % SAMPLE_REPLIES.length === 0;
  state.replies += 1;

  const run: PreviewRun = {
    runId: nextId('preview-run'),
    agentId,
    sessionId,
    status: 'running',
    output: '',
    seq: 0,
    timers: [],
  };
  state.runs.set(run.runId, run);

  let at = 250;
  const later = (gap: number, step: () => void) => {
    at += gap;
    run.timers.push(
      setTimeout(() => {
        if (run.status === 'running') step();
      }, at),
    );
  };

  later(0, () => emitRunFrame(run, { event: 'run.started' }));
  // "compact" in the message: the gateway compacts the context before it answers.
  if (/\bcompact\b/i.test(prompt)) {
    const step = (state: SessionCompactionEvent['state'], elapsedMs: number) => () =>
      emit('iris://session-compaction', { agentId, sessionId, state, elapsedMs } satisfies SessionCompactionEvent);
    later(300, step('running', 0));
    later(PREVIEW_COMPACTION_MS, step('completed', PREVIEW_COMPACTION_MS));
  }
  // "fallback" in the message: the chosen model cannot respond and a backup answers, as a
  // gateway reports it (a recorded switch whose reason is the gateway's whole notice).
  const chosen = { provider: session.provider ?? 'anthropic', model: session.model ?? 'claude-fable-5-2' };
  const fellBackTo = /\bfallback\b/i.test(prompt)
    ? chosen.model === PREVIEW_FALLBACK_MODEL.model
      ? PREVIEW_FALLBACK_ALT_MODEL
      : PREVIEW_FALLBACK_MODEL
    : null;
  if (fellBackTo) {
    later(900, () => {
      const key = `${agentId}:${sessionId}`;
      const existing = state.modelEvents.get(key) ?? [];
      state.modelEvents.set(key, [
        ...existing,
        {
          seq: existing.length + 1,
          at: nowSecs(),
          kind: 'fallback',
          from: chosen,
          to: { ...fellBackTo },
          reason:
            `⚠️ Model fallback: ${chosen.model} via ${chosen.provider} could not respond ` +
            `(request timeout: Connection error.); using ${fellBackTo.model} via ${fellBackTo.provider}.`,
        },
      ]);
    });
  }
  if (withTool) {
    const callId = `${run.runId}-call`;
    const lead = 'Looking through the sample files first.';
    later(300, () => emitRunFrame(run, { event: 'message.delta', delta: lead }));
    later(200, () => {
      appendMessage(session, {
        role: 'assistant',
        content: lead,
        tool_calls: [
          {
            id: callId,
            type: 'function',
            function: { name: SAMPLE_REPLY_TOOL.name, arguments: JSON.stringify(SAMPLE_REPLY_TOOL.args) },
          },
        ],
        finish_reason: 'tool_calls',
      });
      emitRunFrame(run, {
        event: 'tool.started',
        tool: SAMPLE_REPLY_TOOL.name,
        preview: JSON.stringify(SAMPLE_REPLY_TOOL.args),
        tool_call_id: callId,
      });
    });
    later(700, () => {
      appendMessage(session, {
        role: 'tool',
        tool_call_id: callId,
        tool_name: SAMPLE_REPLY_TOOL.name,
        content: SAMPLE_REPLY_TOOL.result,
      });
      emitRunFrame(run, {
        event: 'tool.completed',
        tool: SAMPLE_REPLY_TOOL.name,
        tool_call_id: callId,
        duration: 0.7,
        error: false,
        preview: SAMPLE_REPLY_TOOL.result,
      });
      const cu = state.toolRoutes.get(agentId);
      if (cu?.supported && cu.computerUse?.enabled && cu.computerUse.provider && cu.computerUse.model) {
        const key = `${agentId}:${sessionId}`;
        const existing = state.modelEvents.get(key) ?? [];
        const seq = existing.length + 1;
        const fromModel = {
          provider: session.provider ?? 'anthropic',
          model: session.model ?? 'claude-fable-5-2',
        };
        const toModel = {
          provider: cu.computerUse.provider,
          model: cu.computerUse.model,
        };
        state.modelEvents.set(key, [
          ...existing,
          {
            seq,
            at: nowSecs(),
            kind: 'routed',
            route: 'computer_use',
            action: 'activated',
            from: fromModel,
            to: toModel,
            effort: cu.computerUse.reasoningEffort ?? null,
            reason: 'computer_use',
          },
        ]);
        emitRunFrame(run, {
          event: 'model.route',
          route: 'computer_use',
          action: 'activated',
          from: fromModel,
          to: {
            ...toModel,
            reasoning_effort: cu.computerUse.reasoningEffort ?? null,
          },
          active_model: toModel.model,
          active_provider: toModel.provider,
          active_effort: cu.computerUse.reasoningEffort ?? null,
          temporary: true,
          reason: 'computer_use',
        });
      }
    });
  }
  for (const chunk of reply.match(/[\s\S]{1,18}/g) ?? []) {
    later(35, () => {
      run.output += chunk;
      emitRunFrame(run, { event: 'message.delta', delta: chunk });
    });
  }
  later(150, () => {
    run.status = 'completed';
    appendMessage(session, { role: 'assistant', content: reply, finish_reason: 'stop' });
    emitRunFrame(run, {
      event: 'run.completed',
      output: reply,
      usage: {
        input_tokens: 1200 + session.messages.length * 180,
        output_tokens: Math.ceil(reply.length / 4),
        total_tokens: 1200 + session.messages.length * 180 + Math.ceil(reply.length / 4),
      },
      runtime: fellBackTo
        ? { ...fellBackTo, requested: chosen }
        : { model: session.model, provider: session.provider },
    });
  });
  return run;
}

/** End the scripted replies of agents that were just removed; nobody is left to listen. */
function dropRunsOfRemovedAgents(): void {
  const agentIds = new Set(state.config.agents.map((a) => a.id));
  for (const [runId, run] of state.runs) {
    if (agentIds.has(run.agentId)) continue;
    run.status = 'cancelled';
    run.timers.forEach(clearTimeout);
    state.runs.delete(runId);
  }
}

function stopReply(runId: unknown): void {
  const run = state.runs.get(String(runId));
  if (!run || run.status !== 'running') return;
  run.status = 'cancelled';
  run.timers.forEach(clearTimeout);
  const session = state.sessions.find((s) => s.agentId === run.agentId && s.id === run.sessionId);
  if (session) {
    if (run.output) appendMessage(session, { role: 'assistant', content: run.output, finish_reason: 'interrupted' });
    else appendMessage(session, { role: 'assistant', content: '', display_kind: 'hidden', finish_reason: 'interrupted' });
  }
  emitRunFrame(run, { event: 'run.cancelled' });
}

// --- Scheduled jobs --------------------------------------------------------------------------

function findJob(agentId: unknown, jobId: unknown): JobRecord {
  const job = state.jobs.find((j) => j.agentId === agentId && j.id === jobId);
  if (!job) throw new Error('Preview mode: this job no longer exists.');
  return job;
}

/** When a job made or changed in Preview would run; null for a schedule Preview does not work out. */
function nextRunOf(text: string): string | null {
  const schedule = parsedSchedule(text);
  const times = parseCron(text);
  let hours: number | null = null;
  if (typeof schedule.minutes === 'number') hours = schedule.minutes / 60;
  else if (times?.kind === 'daily') hours = hoursTo(1, times.hour, times.minute, times.days);
  else if (times?.kind === 'hours') {
    const { minute, hours: step } = times;
    hours = Math.min(...Array.from({ length: 24 / step }, (_, i) => hoursTo(1, i * step, minute)));
  }
  return hours === null ? null : new Date(Date.now() + hours * 3_600_000).toISOString();
}

function applyJobBody(job: JobRecord, body: Args): JobRecord {
  const next = { ...job };
  if (typeof body.name === 'string') next.name = body.name;
  if (typeof body.prompt === 'string') next.prompt = body.prompt;
  if (typeof body.schedule === 'string') {
    next.schedule = parsedSchedule(body.schedule);
    next.scheduleDisplay = body.schedule;
    if (next.enabled) next.nextRunAt = nextRunOf(body.schedule);
  }
  if (typeof body.timezone === 'string') next.timezone = body.timezone || null;
  return next;
}

function replaceJob(job: JobRecord): JobRecord {
  state.jobs = state.jobs.map((j) => (j.id === job.id && j.agentId === job.agentId ? job : j));
  return job;
}

// --- Commands ----------------------------------------------------------------------------------

type Handler = (args: Args) => unknown;

const PREVIEW_BRIDGE_VERSION = '0.14.0';

const previewHostBridge = (hostId: string) => {
  const agents = state.config.agents
    .filter((a) => a.hostId === hostId)
    .map((a) => ({
      agentId: a.id,
      agentName: a.name,
      profile: a.profile,
      state: 'current' as const,
      version: PREVIEW_BRIDGE_VERSION,
      fingerprintMismatch: false,
    }));
  return {
    state: 'current' as const,
    version: PREVIEW_BRIDGE_VERSION,
    expectedVersion: PREVIEW_BRIDGE_VERSION,
    fingerprintMismatch: false,
    behindAgents: [] as string[],
    agents,
    bundledAvailable: true,
  };
};

const hostsHealth = () =>
  state.config.hosts.map((host, index) => ({
    hostId: host.id,
    name: host.name,
    baseUrl: host.baseUrl,
    online: true,
    status: 'ok',
    version: PREVIEW_VERSION,
    gatewayState: 'running',
    activeRuns: [...state.runs.values()].filter(
      (run) =>
        run.status === 'running' &&
        state.config.agents.find((a) => a.id === run.agentId)?.hostId === host.id,
    ).length,
    latencyMs: 9 + index * 23,
    hasSecret: !state.tokensCleared.has(host.id),
    error: null,
    issues: [],
    bridgePlugin: previewHostBridge(host.id),
  }));

const NO_UPDATE = (channel: unknown) => ({
  channel: channel === 'main' ? 'main' : 'stable',
  currentVersion: PREVIEW_VERSION,
  currentSha: 'preview',
  latestVersion: null,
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
  summary: 'Preview mode runs on sample data and does not check for updates.',
  checkedAtSecs: nowSecs(),
});

// --- Background tasks --------------------------------------------------------------------------

/** Output kept per sample task; older text is dropped, as a gateway's rolling buffer does. */
const TASK_OUTPUT_KEEP_CHARS = 12_000;
const TASK_TAIL_LINES = 200;
const TASKS_UNSUPPORTED_MESSAGE =
  'Background tasks need the session connection. This host is set to the HTTP API.';

function freshTasks(now: number): PreviewTask[] {
  return SAMPLE_BACKGROUND_TASKS.map((sample): PreviewTask => {
    const startedAt = now - sample.startedMinutesAgo * 60;
    return {
      sample,
      status: sample.status,
      startedAt,
      exitedAt: sample.status === 'running' ? null : startedAt + (sample.ranForSecs ?? 0),
      exitCode: sample.status === 'running' ? null : (sample.exitCode ?? 0),
      text: sample.output.map((line) => `${line}\n`).join(''),
      dropped: 0,
      lastTickAt: now,
      tickIndex: 0,
    };
  });
}

/** Let a running sample task print the lines that were due since it was last looked at. */
function advanceTask(task: PreviewTask): void {
  const ticker = task.sample.ticker ?? [];
  if (task.status !== 'running' || ticker.length === 0) return;
  const due = Math.floor((nowSecs() - task.lastTickAt) / SAMPLE_TASK_TICK_SECS);
  if (due <= 0) return;
  // After a long pause between two looks, only the lines that would still be kept are made.
  for (let i = Math.max(0, due - 400); i < due; i += 1) {
    task.text += `${ticker[(task.tickIndex + i) % ticker.length]}\n`;
  }
  task.tickIndex = (task.tickIndex + due) % ticker.length;
  task.lastTickAt += due * SAMPLE_TASK_TICK_SECS;
  if (task.text.length > TASK_OUTPUT_KEEP_CHARS) {
    const cut = task.text.indexOf('\n', task.text.length - TASK_OUTPUT_KEEP_CHARS) + 1;
    task.dropped += cut;
    task.text = task.text.slice(cut);
  }
}

function tasksSupported(agent: AgentConfig): boolean {
  return agent.hostId !== SAMPLE_TASKS_UNSUPPORTED_HOST;
}

function describeTask(task: PreviewTask): BackgroundTask {
  advanceTask(task);
  const agent = state.config.agents.find((a) => a.id === task.sample.agentId);
  const host = state.config.hosts.find((h) => h.id === agent?.hostId);
  const active = task.status === 'running' || task.status === 'paused';
  const lines = task.text.split('\n').filter((line) => line.trim());
  return {
    id: task.sample.id,
    agentId: task.sample.agentId,
    agentName: agent?.name ?? task.sample.agentId,
    agentColor: agent?.color ?? '#7c8cff',
    hostId: agent?.hostId ?? '',
    hostName: host?.name ?? '',
    profile: agent?.profile ?? null,
    sessionId: task.sample.sessionId,
    sessionKey: task.sample.sessionId,
    command: task.sample.command,
    label: task.sample.command,
    cwd: task.sample.cwd,
    status: task.status,
    startedAt: task.startedAt,
    exitedAt: task.exitedAt,
    elapsedSecs: Math.max(0, (task.exitedAt ?? nowSecs()) - task.startedAt),
    pid: task.sample.pid,
    exitCode: task.exitCode,
    completionReason: active ? null : task.status === 'killed' ? 'killed' : 'exited',
    detached: false,
    lastOutputLine: lines[lines.length - 1]?.trim() ?? '',
    canStop: active,
    canPause: task.status === 'running' && task.sample.canPause,
    canResume: task.status === 'paused',
  };
}

function taskSource(agent: AgentConfig): BackgroundTaskSource {
  const supported = tasksSupported(agent);
  return {
    agentId: agent.id,
    agentName: agent.name,
    agentColor: agent.color,
    hostId: agent.hostId,
    hostName: state.config.hosts.find((h) => h.id === agent.hostId)?.name ?? '',
    profile: agent.profile ?? null,
    supported,
    reason: supported ? null : 'legacy_http_api',
    message: supported ? null : TASKS_UNSUPPORTED_MESSAGE,
    capabilities: { stop: supported, pause: supported, log: supported },
    truncated: false,
  };
}

function listTasks(agents: AgentConfig[], sessionId: unknown, includeExited: unknown): BackgroundTaskList {
  const finished = (task: BackgroundTask) => task.status === 'exited' || task.status === 'killed';
  const tasks = state.tasks
    .filter((task) => agents.some((a) => a.id === task.sample.agentId && tasksSupported(a)))
    .filter((task) => typeof sessionId !== 'string' || !sessionId || task.sample.sessionId === sessionId)
    .map(describeTask)
    .filter((task) => includeExited !== false || !finished(task))
    .sort((a, b) => {
      if (finished(a) !== finished(b)) return finished(a) ? 1 : -1;
      const moment = (t: BackgroundTask) => (finished(t) ? t.exitedAt : t.startedAt) ?? 0;
      return moment(b) - moment(a) || a.id.localeCompare(b.id);
    });
  const sources = agents.map(taskSource);
  return { supported: sources.some((s) => s.supported), tasks, truncated: false, sources };
}

/** The sample task, `'unsupported'` for an agent whose host cannot list tasks, or null. */
function findTask(agentId: unknown, taskId: unknown): PreviewTask | 'unsupported' | null {
  if (!tasksSupported(agentOf(agentId))) return 'unsupported';
  return state.tasks.find((t) => t.sample.agentId === agentId && t.sample.id === taskId) ?? null;
}

function taskOutput(args: Args): BackgroundTaskOutput {
  const id = String(args.taskId ?? '');
  const base: BackgroundTaskOutput = {
    supported: true,
    reason: null,
    message: null,
    found: false,
    id,
    status: 'not_found',
    exitCode: null,
    output: '',
    cursor: 0,
    reset: false,
    truncated: false,
    task: null,
  };
  const task = findTask(args.agentId, args.taskId);
  if (task === 'unsupported') {
    return { ...base, supported: false, reason: 'legacy_http_api', message: TASKS_UNSUPPORTED_MESSAGE, status: null };
  }
  if (!task) return { ...base, message: 'No such background task. It may have ended and been forgotten.' };

  const described = describeTask(task);
  const cursor = task.dropped + task.text.length;
  const since = typeof args.since === 'number' && args.since >= 0 ? args.since : null;
  let output: string;
  let reset = false;
  let truncated = false;
  if (since !== null && since >= task.dropped && since <= cursor) {
    output = task.text.slice(since - task.dropped);
  } else {
    reset = since !== null;
    const wanted = typeof args.tailLines === 'number' && args.tailLines > 0 ? args.tailLines : TASK_TAIL_LINES;
    const lines = task.text.split('\n').slice(0, -1);
    output = lines.slice(-wanted).map((line) => `${line}\n`).join('');
    truncated = lines.length > wanted || task.dropped > 0;
  }
  return {
    ...base,
    found: true,
    status: described.status,
    exitCode: described.exitCode,
    output,
    cursor,
    reset,
    truncated,
    task: described,
  };
}

function controlTask(args: Args): BackgroundTaskControlResult {
  const id = String(args.taskId ?? '');
  const action = args.action;
  if (action !== 'stop' && action !== 'pause' && action !== 'resume') {
    throw new Error('A background task can be stopped, paused or resumed.');
  }
  const answer = (
    task: PreviewTask | null,
    ok: boolean,
    code: string,
    message = '',
  ): BackgroundTaskControlResult => {
    const described = task ? describeTask(task) : null;
    return {
      supported: true,
      reason: null,
      found: Boolean(task),
      ok,
      id,
      action,
      status: described?.status ?? 'not_found',
      code,
      message,
      task: described,
    };
  };
  const task = findTask(args.agentId, args.taskId);
  if (task === 'unsupported') {
    return {
      ...answer(null, false, 'legacy_http_api', TASKS_UNSUPPORTED_MESSAGE),
      supported: false,
      reason: 'legacy_http_api',
      status: null,
    };
  }
  if (!task) return answer(null, false, 'not_found', 'No such background task. It may have ended and been forgotten.');

  advanceTask(task);
  const active = task.status === 'running' || task.status === 'paused';
  if (!active) {
    return action === 'stop'
      ? answer(task, true, 'already_exited', 'The process had already exited.')
      : answer(task, false, 'already_exited', 'The process has already exited.');
  }
  if (action === 'stop') {
    task.status = 'killed';
    task.exitedAt = nowSecs();
    task.exitCode = -15;
    return answer(task, true, 'stopped');
  }
  if (action === 'pause') {
    if (task.status === 'paused') return answer(task, true, 'already_paused');
    if (!task.sample.canPause) {
      return answer(task, false, 'unsupported', 'This process cannot be paused on the sample gateway.');
    }
    task.status = 'paused';
    return answer(task, true, 'paused');
  }
  if (task.status !== 'paused') return answer(task, true, 'not_paused');
  task.status = 'running';
  // Nothing was printed while the task was suspended.
  task.lastTickAt = nowSecs();
  return answer(task, true, 'resumed');
}

function previewOptionsFor(agentId: unknown) {
  const options = previewModelOptions();
  for (const endpoint of state.customEndpoints.get(String(agentId)) ?? []) {
    options.providers.push({
      slug: endpoint.id, name: endpoint.name, apiUrl: endpoint.apiUrl,
      aliases: [endpoint.id], isCurrent: false, isUserDefined: true,
      endpointAgentIds: [String(agentId)],
      authenticated: null, models: [endpoint.model], featuredModels: [endpoint.model],
      totalModels: 1,
    });
  }
  return options;
}

const handlers: Record<string, Handler> = {
  // Startup and configuration
  get_app_bootstrap: () => ({
    appVersion: PREVIEW_VERSION,
    buildSha: 'preview',
    buildDate: '',
    latestTag: null,
    commitsAheadOfTag: null,
    configPath: PREVIEW_CONFIG_PATH,
    config: clone(state.config),
  }),
  save_ui_preferences: ({ ui }) => {
    const incoming = record(ui) as unknown as UiPreferences;
    const kept = state.config.ui.newSessionDefaults;
    state.config.ui = {
      // As the real backend: a key that is not sent keeps its value.
      ...state.config.ui,
      ...incoming,
      smartFolders: incoming.smartFolders ?? state.config.ui.smartFolders,
      startupAgentId:
        incoming.startupAgentId === '' ? null : (incoming.startupAgentId ?? state.config.ui.startupAgentId),
      newSessionDefaults: kept,
    };
    return clone(state.config.ui);
  },
  save_new_session_defaults: ({ defaults }) => {
    state.config.ui.newSessionDefaults = clone(defaults) as NewSessionDefaults;
    return clone(defaults);
  },
  save_agent_settings: ({ settings }) => {
    state.config.agentSettings = clone(settings) as AgentSettings;
    return clone(settings);
  },
  load_local_session_state: () => clone(state.localSessionState),
  save_local_session_state: (args) => {
    state.localSessionState = clone(args.state ?? null);
    return null;
  },
  patch_local_session_state: (args) => {
    const current = parseLocalSessionState(state.localSessionState);
    const prevRev =
      state.localSessionState &&
      typeof state.localSessionState === 'object' &&
      typeof (state.localSessionState as { revision?: unknown }).revision === 'number'
        ? ((state.localSessionState as { revision: number }).revision)
        : 0;
    const next = applyLocalStatePatch(
      { ...current, revision: prevRev },
      clone(record(args.patch)) as unknown as Parameters<typeof applyLocalStatePatch>[1],
    );
    state.localSessionState = next;
    return next.revision ?? 1;
  },
  get_session_seen: () => clone(state.seen),
  save_session_seen: ({ markers }) => {
    state.seen = clone(record(markers));
    return null;
  },
  take_pending_deep_link: () => null,
  check_host_secret: () => true,
  open_external_url: ({ url }) => {
    if (typeof window !== 'undefined' && typeof url === 'string') {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
    return null;
  },
  remove_project: ({ projectId }) => {
    removeProjectById(projectId, null);
    emit('iris://config-changed', clone(state.config));
    return clone(state.config.projects);
  },

  // Hosts and connections
  get_hosts_health: () => hostsHealth(),
  get_host_health: ({ hostId }) => {
    const id = String(hostId ?? '');
    const index = state.config.hosts.findIndex((host) => host.id === id);
    if (index < 0) throw new Error(`unknown host id '${id}'`);
    const host = state.config.hosts[index];
    return {
      hostId: host.id,
      name: host.name,
      baseUrl: host.baseUrl,
      online: true,
      status: 'ok',
      version: PREVIEW_VERSION,
      gatewayState: 'running',
      activeRuns: [...state.runs.values()].filter(
        (run) =>
          run.status === 'running' &&
          state.config.agents.find((a) => a.id === run.agentId)?.hostId === host.id,
      ).length,
      latencyMs: 9 + index * 23,
      hasSecret: !state.tokensCleared.has(host.id),
      error: null,
      issues: [],
      bridgePlugin: previewHostBridge(host.id),
    };
  },
  get_session_links: () =>
    state.config.agents.map((agent) => {
      const native = agentUsesNativeSession(agent.id);
      return {
        agentId: agent.id,
        hostId: agent.hostId,
        mode: native ? 'session' : 'api',
        state: native ? 'connected' : 'off',
        detail: null,
      };
    }),
  watch_session: ({ agentId, sessionId }) => {
    const id = String(agentId ?? '');
    if (!agentUsesNativeSession(id)) return false;
    if (sessionId == null || sessionId === '') return true;
    return state.subagents.has(`${id}::${String(sessionId)}`);
  },
  list_running_sessions: () =>
    [...state.runs.values()]
      .filter((run) => run.status === 'running')
      .map((run) => `${run.agentId}:${run.sessionId}`),
  list_pending_approvals: (args) => {
    const ids = Array.isArray(args.agentIds)
      ? new Set(args.agentIds.filter((v): v is string => typeof v === 'string'))
      : null;
    const scopedAgents = ids
      ? state.config.agents.filter((a) => ids.has(a.id))
      : state.config.agents;
    return {
      approvals: clone(ids ? state.approvals.filter((a) => ids.has(a.agentId)) : state.approvals),
      coverage: scopedAgents.map((a) => ({
        agentId: a.id,
        hostId: a.hostId,
        status: 'current' as const,
      })),
    };
  },
  respond_pending_approval: ({ agentId, body }) => {
    const { sessionId, requestId, choice } = record(body);
    const at = state.approvals.findIndex(
      (a) => a.agentId === agentId && a.sessionId === sessionId && a.requestId === requestId,
    );
    if (at < 0) throw new Error(`HTTP 409: approval_not_pending: ${String(requestId)}`);
    state.approvals.splice(at, 1);
    return { choice, resolved: 1 };
  },
  get_deploy_status: () => ({
    runningBuildSha: 'preview',
    runningBuildDate: '',
    repoHeadSha: null,
    repoHeadVersion: null,
    commitsBehind: null,
    runningExeModifiedSecs: null,
    isDevMode: true,
    repoAvailable: false,
    bundledPluginAvailable: true,
    appStale: false,
    uiOnlyStale: false,
    rustStale: false,
    binaryNewerOnDisk: false,
    pluginStale: false,
    gatewayNeedsRestart: false,
    localGatewayHostId: null,
    localGatewayHostName: null,
    localGatewayOnline: true,
    localGatewayStatus: 'ok',
    buildingApp: false,
    restartingGateway: false,
    gatewayRestartStage: null,
    gatewayRestartElapsedSecs: null,
    buildStage: null,
    lastError: null,
    activeRuns: 0,
  }),
  reload_or_restart_app: () => ({ action: 'noop', message: 'Preview mode has no app to restart.' }),
  restart_local_gateway: () => ({ action: 'noop', message: 'Preview mode has no gateway to restart.' }),
  interrupt_gateway_restart: () => ({ action: 'noop', message: 'Preview mode has no gateway restart in progress.' }),
  browser_leftovers: () => null,
  browser_leftovers_delete: () => null,
  list_announced_turns: () => [],
  answer_run_question: () => ({ ok: true }),
  get_connection_readiness: ({ hostId, agentId }) => {
    const pickedAgent =
      (agentId ? state.config.agents.find((a) => a.id === str(agentId)) : null) ??
      (hostId ? state.config.agents.find((a) => a.hostId === str(hostId)) : null) ??
      state.config.agents[0] ??
      null;
    const host =
      (pickedAgent ? state.config.hosts.find((h) => h.id === pickedAgent.hostId) : null) ??
      (hostId ? state.config.hosts.find((h) => h.id === str(hostId)) : null) ??
      state.config.hosts[0] ??
      null;
    const isLocal = Boolean(host && /\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(`${host.baseUrl}/`));
    const isNative = isLocal ? host?.sessionConnection !== 'api' : host?.sessionConnection === 'native';
    return {
      hostId: host?.id ?? null,
      hostName: host?.name ?? null,
      agentId: pickedAgent?.id ?? null,
      isLocal,
      transportMode: !host ? 'none' : isNative ? 'native' : 'http',
      hermesInstalled: isLocal ? true : null,
      gatewayRunning: Boolean(host),
      connected: Boolean(host),
      nativeUnsupported: false,
      authFailed: false,
      modelReady: Boolean(host),
      bridgeStatus: 'current',
      bundledBridgeAvailable: true,
      canStartLocalGateway: false,
      canSwitchToHttp: false,
    };
  },
  install_local_bridge_plugin: ({ hostId }) => {
    const id = str(hostId);
    const host = id
      ? state.config.hosts.find((h) => h.id === id)
      : state.config.hosts.find((h) => /\/\/(127\.0\.0\.1|localhost)[:/]/.test(`${h.baseUrl}/`));
    if (!host) throw new Error('No local Hermes gateway host is configured.');
    if (!/\/\/(127\.0\.0\.1|localhost)[:/]/.test(`${host.baseUrl}/`)) {
      throw new Error('One-click bridge installation is only available for gateways on this computer.');
    }
    return {
      action: 'noop',
      message: `Preview mode: no local gateway to install iris-gateway-bridge onto for ${host.name}.`,
    };
  },
  dismiss_deploy_error: () => null,
  get_diagnostics_summary: () =>
    'Iris: v0.7.0 (preview)\nPlatform: web / preview\nUpdate channel: stable\nHosts: 2 total (1 local native, 0 local HTTP, 0 remote native, 1 remote HTTP)\nRecent log entries: none\n',
  check_app_updates: ({ channel }) => NO_UPDATE(channel),
  inspect_host_bridge_update: ({ hostId }) => {
    const id = str(hostId) ?? '';
    const host = state.config.hosts.find((h) => h.id === id);
    if (!host) throw new Error(`unknown host id '${id}'`);
    return {
      hostId: host.id,
      hostName: host.name,
      channel: state.config.ui.updateChannel === 'main' ? 'main' : 'stable',
      online: true,
      bridgeState: 'current',
      fromVersion: '0.15.0',
      toVersion: '0.15.0',
      bundledVersion: '0.15.0',
      fingerprintMismatch: false,
      behindAgents: [],
      selfUpdateSupported: true,
      selfUpdateReason: null,
      updateState: null,
      runningChats: [],
      runningTasks: [],
      activeRuns: 0,
    };
  },
  start_host_bridge_update: ({ hostId }) => ({
    hostId: str(hostId) ?? '',
    supported: true,
    reason: null,
    alreadyUpToDate: true,
    alreadyInProgress: false,
    update: {
      status: 'updated',
      message: 'Preview mode has no live gateway to update.',
      canInterrupt: false,
      canCancel: false,
    },
  }),
  interrupt_host_bridge_update: ({ hostId }) => ({
    hostId: str(hostId) ?? '',
    supported: true,
    reason: null,
    alreadyUpToDate: false,
    alreadyInProgress: false,
    update: null,
  }),
  cancel_host_bridge_update: ({ hostId }) => ({
    hostId: str(hostId) ?? '',
    supported: true,
    reason: null,
    alreadyUpToDate: false,
    alreadyInProgress: false,
    update: {
      status: 'cancelled',
      message: 'Bridge plugin update cancelled.',
      canInterrupt: false,
      canCancel: false,
    },
  }),
  get_host_bridge_update_status: ({ hostId }) => ({
    hostId: str(hostId) ?? '',
    supported: true,
    reason: null,
    alreadyUpToDate: false,
    alreadyInProgress: false,
    update: null,
  }),
  get_bridge_update_batch: () => null,
  dismiss_bridge_update_batch: () => null,
  apply_app_update: () => ({
    action: 'up_to_date',
    message: 'Preview mode has no installation to update.',
    url: null,
  }),

  // Sessions
  list_all_sessions: ({ query, hostId }) => {
    const limit = record(query).limit;
    const byAgent = new Map<string, number>();
    const hasMoreByAgent: Record<string, boolean> = {};
    for (const agent of state.config.agents) {
      if (!hostId || agent.hostId === hostId) hasMoreByAgent[agent.id] = false;
    }
    const sessions = [...state.sessions]
      .filter((s) => !hostId || agentOf(s.agentId).hostId === hostId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .filter((s) => {
        const count = byAgent.get(s.agentId) ?? 0;
        byAgent.set(s.agentId, count + 1);
        if (typeof limit === 'number' && count >= limit) {
          hasMoreByAgent[s.agentId] = true;
          return false;
        }
        return true;
      })
      .map(summarize);
    if (!hostId) return { sessions, errors: [], hasMoreByAgent };
    return {
      sessions,
      errors: [],
      hasMoreByAgent,
      health: hostsHealth().find((h) => h.hostId === hostId),
      approvals: clone(state.approvals.filter((a) => a.hostId === hostId)),
      approvalCoverage: state.config.agents
        .filter((a) => a.hostId === hostId)
        .map((a) => ({ agentId: a.id, hostId: a.hostId, status: 'current' as const })),
    };
  },
  create_session: ({ agentId, request }) => {
    const agent = agentOf(agentId);
    const req = record(request);
    const now = nowSecs();
    const title = str(req.title)?.trim() ?? '';
    const created: StoredSession = {
      id: nextId('preview-session'),
      agentId: agent.id,
      title,
      titleSource: title ? 'user' : null,
      cwd: str(req.cwd)?.trim() || null,
      gitBranch: null,
      // Like a gateway, a session created without a model runs on the agent's default one.
      provider: str(req.provider) ?? previewModelOptions().provider,
      model: str(req.model) ?? previewModelOptions().model,
      reasoningEffort: null,
      pinned: false,
      archived: false,
      createdAt: now,
      updatedAt: now,
      source: str(req.source) ?? (agentUsesNativeSession(agent.id) ? 'local' : 'api_server'),
      messages: [],
      nextMessageId: 1,
    };
    if (created.cwd && projectForPath(created.cwd)) created.gitBranch = 'main';
    state.sessions = [created, ...state.sessions];
    const summary = summarize(created);
    // As the real backend: a session started in a hidden folder brings the folder back.
    const kept = hiddenList().filter(
      (entry) => !hiddenSessionTest([entry], state.config.projects, state.config.agents)(summary),
    );
    if (kept.length !== hiddenList().length) {
      state.config.ui.hiddenProjects = kept;
      emit('iris://ui-changed', { ui: clone(state.config.ui), by: null });
    }
    return summary;
  },
  get_session: ({ agentId, sessionId }) => summarize(findSession(agentId, sessionId)),
  patch_session: ({ agentId, sessionId, patch }) => {
    const session = findSession(agentId, sessionId);
    const changes = record(patch);
    if (typeof changes.title === 'string') {
      session.title = changes.title.trim();
      session.titleSource = session.title ? 'user' : null;
    }
    if (typeof changes.pinned === 'boolean') session.pinned = changes.pinned;
    if (typeof changes.archived === 'boolean') session.archived = changes.archived;
    return summarize(session);
  },
  delete_session: ({ agentId, sessionId }) => {
    findSession(agentId, sessionId);
    state.sessions = state.sessions.filter((s) => !(s.agentId === agentId && s.id === sessionId));
    return null;
  },
  fork_session: ({ agentId, sessionId }) => {
    const source = findSession(agentId, sessionId);
    return summarize(copySession(source, source.messages));
  },
  fork_through_message: ({ agentId, sessionId, messageId }) => {
    const source = findSession(agentId, sessionId);
    const end = source.messages.findIndex((m) => m.id === messageId);
    if (end === -1) throw new Error('Preview mode: that message is no longer in the session.');
    return summarize(copySession(source, source.messages.slice(0, end + 1)));
  },
  get_session_messages: ({ agentId, sessionId, limit, offset, beforeCursor }) => {
    const session = findSession(agentId, sessionId);
    const total = session.messages.length;
    const pageLimit = typeof limit === 'number' && limit > 0 ? limit : total;
    let end = total;
    if (typeof beforeCursor === 'string' && beforeCursor.trim().length > 0) {
      const parsed = Number.parseInt(beforeCursor, 10);
      if (Number.isFinite(parsed) && parsed >= 0) end = Math.min(total, parsed);
    } else if (typeof offset === 'number' && offset > 0) {
      end = Math.max(0, total - offset);
    }
    const start = Math.max(0, end - pageLimit);
    const hasMore = start > 0;
    return {
      data: clone(session.messages.slice(start, end)),
      session_id: session.id,
      forkRevision: `preview-${total}`,
      pagination: {
        limit: pageLimit,
        offset: typeof offset === 'number' ? offset : 0,
        order: 'latest',
        returned: end - start,
        has_more: hasMore,
        next_cursor: hasMore ? String(start) : null,
      },
    };
  },
  search_messages: ({ agentId, query }): MessageSearchResult => {
    // One host stands for a machine without message search.
    if (agentOf(agentId).hostId === SAMPLE_TASKS_UNSUPPORTED_HOST) return { supported: false, hits: [] };
    const words = String(query ?? '').trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) return { supported: true, hits: [] };
    const escaped = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const phrase = new RegExp(escaped.join('\\s+'), 'i');
    const anyWord = new RegExp(escaped.join('|'), 'gi');
    const hits: MessageSearchHit[] = [];
    for (const session of state.sessions) {
      if (session.agentId !== agentId) continue;
      const found = session.messages.filter((m) =>
        words.every((word) => messageText(m).toLowerCase().includes(word.toLowerCase())),
      );
      const exact = found.find((m) => phrase.test(messageText(m)));
      const message = exact ?? found[0];
      if (!message) continue;
      const text = messageText(message);
      const at = Math.max(0, text.search(exact ? phrase : new RegExp(escaped[0], 'i')));
      const from = Math.max(0, at - 60);
      const to = Math.min(text.length, at + 160);
      hits.push({
        sessionId: session.id,
        title: session.title.trim() || null,
        snippet:
          (from > 0 ? '...' : '') +
          text.slice(from, to).replace(anyWord, '>>>$&<<<') +
          (to < text.length ? '...' : ''),
        role: message.role,
        lastActive: session.updatedAt,
        archived: session.archived,
        exact: Boolean(exact),
      });
    }
    return { supported: true, hits };
  },
  set_session_model: ({ agentId, sessionId, body }) => {
    const session = findSession(agentId, sessionId);
    const choice = record(body);
    if (typeof choice.provider === 'string') session.provider = choice.provider;
    if (typeof choice.model === 'string') session.model = choice.model;
    session.reasoningEffort = str(record(choice.model_options).reasoning_effort);
    const fast = record(choice.model_options).fast;
    session.fast = typeof fast === 'boolean' ? fast : undefined;
    return { ok: true, model: session.model, provider: session.provider };
  },
  set_session_workspace: ({ agentId, sessionId, cwd }) => {
    findSession(agentId, sessionId).cwd = str(cwd)?.trim() || null;
    return null;
  },
  rewind_session: ({ agentId, sessionId, toMessageId }) => {
    const session = findSession(agentId, sessionId);
    const end = session.messages.findIndex((m) => m.id === toMessageId);
    if (end !== -1) session.messages = session.messages.slice(0, end + 1);
    return null;
  },
  compress_session: () => null,
  get_session_metrics: ({ agentId, sessionId }) => {
    const session = findSession(agentId, sessionId);
    const chars = session.messages.reduce((sum, m) => sum + messageText(m).length, 0);
    const output = Math.ceil(chars / 5);
    const prompt = 18_400 + Math.ceil(chars / 3);
    return {
      bridgeAvailable: true,
      source: 'stored',
      capturedAt: session.updatedAt,
      gatewayNow: nowSecs(),
      model: session.model,
      provider: session.provider,
      tokenScope: 'session',
      tokens: {
        input: Math.ceil(prompt * 0.2),
        prompt,
        output,
        cacheRead: Math.ceil(prompt * 0.8),
        cacheWrite: 0,
        reasoning: Math.ceil(output / 4),
        total: prompt + output,
        apiCalls: session.messages.filter((m) => m.role === 'assistant').length,
      },
      context: { used: prompt, max: 200_000, estimated: false, maxDefaulted: false, compressions: 0 },
      cache: { warmUntil: null, tier: null, confidence: null, reason: null },
    };
  },
  get_session_model_events: ({ agentId, sessionId }) => ({
    bridgeAvailable: true,
    gatewayNow: nowSecs(),
    events: clone(state.modelEvents.get(`${String(agentId)}:${String(sessionId)}`) ?? []),
  }),
  get_title_capabilities: () => ({
    bridgeAvailable: true,
    available: true,
    nativeEnabled: false,
    nativeModel: false,
  }),
  generate_session_title: ({ request }) => {
    const messages = record(request).messages;
    const first = Array.isArray(messages) ? record(messages[0]) : {};
    const title = titleFromText(str(first.text) ?? '');
    return {
      outcome: title ? 'ok' : 'no_title',
      title,
      reason: null,
      model: 'sample-titles',
      provider: null,
      inputTokens: null,
      outputTokens: null,
    };
  },
  list_session_subagents: ({ agentId, sessionId }) => {
    const key = `${String(agentId ?? '')}::${String(sessionId ?? '')}`;
    const list = state.subagents.get(key) ?? [];
    const subagents: SubagentRosterRow[] = list.map((w) => ({
      subagentId: w.subagentId,
      childSessionId: w.childSessionId,
      delegationId: w.delegationId,
      depth: 0,
      goal: w.goal,
      model: w.model,
      provider: w.provider,
      status: w.status,
      live: w.live,
      acceptingSteer: w.acceptingSteer,
      toolCount: w.toolCount,
      lastTool: w.lastTool,
      summary: w.summary,
      durationSeconds: w.durationSeconds,
      startedAt: w.startedAt,
      endedAt: w.endedAt,
    }));
    return { supported: true, sessionId: String(sessionId ?? ''), subagents };
  },
  get_subagent_tail: ({ agentId, sessionId, subagentId }) => {
    const key = `${String(agentId ?? '')}::${String(sessionId ?? '')}`;
    const worker = (state.subagents.get(key) ?? []).find((w) => w.subagentId === subagentId);
    if (!worker) {
      return { subagentId: String(subagentId ?? ''), available: false, text: '', truncated: false };
    }
    return {
      subagentId: worker.subagentId,
      available: true,
      text: worker.tailLines.join('\n'),
      truncated: false,
    };
  },
  get_subagent_transcript: ({ agentId, sessionId, subagentId }) => {
    const key = `${String(agentId ?? '')}::${String(sessionId ?? '')}`;
    const worker = (state.subagents.get(key) ?? []).find((w) => w.subagentId === subagentId);
    if (!worker) {
      return {
        sessionId: String(sessionId ?? ''),
        subagentId: String(subagentId ?? ''),
        childSessionId: null,
        available: false,
        running: false,
        nextCursor: null,
        messages: [],
      };
    }
    return {
      sessionId: worker.sessionId,
      subagentId: worker.subagentId,
      childSessionId: worker.childSessionId,
      available: true,
      running: worker.live,
      nextCursor: null,
      messages: clone(worker.messages),
    };
  },
  steer_subagent: ({ agentId, sessionId, subagentId, text }) => {
    const key = `${String(agentId ?? '')}::${String(sessionId ?? '')}`;
    const worker = (state.subagents.get(key) ?? []).find((w) => w.subagentId === subagentId);
    const body = String(text ?? '').trim();
    if (!worker || !worker.live || !worker.acceptingSteer || !body) {
      return { status: 'rejected', subagentId: String(subagentId ?? ''), text: body };
    }
    worker.tailLines.push(`[steer] ${body}`);
    return { status: 'queued', subagentId: worker.subagentId, text: body };
  },
  stop_subagent: ({ agentId, sessionId, subagentId }) => {
    const key = `${String(agentId ?? '')}::${String(sessionId ?? '')}`;
    const worker = (state.subagents.get(key) ?? []).find((w) => w.subagentId === subagentId);
    if (!worker || !worker.live) {
      return { found: false, subagentId: String(subagentId ?? '') };
    }
    worker.timers.forEach(clearTimeout);
    worker.timers = [];
    worker.status = 'interrupted';
    worker.live = false;
    worker.acceptingSteer = false;
    worker.endedAt = nowSecs();
    worker.summary = 'Stopped by user.';
    const env: SubagentEventEnvelope = {
      agentId: worker.agentId,
      sessionId: worker.sessionId,
      event: {
        event: 'subagent.complete',
        subagent_id: worker.subagentId,
        delegation_id: worker.delegationId,
        status: 'interrupted',
        summary: worker.summary,
      },
    };
    emit('iris://subagent-event', env);
    return { found: true, subagentId: worker.subagentId };
  },
  continue_subagent: ({ agentId, sessionId, subagentId, text }) => {
    const key = `${String(agentId ?? '')}::${String(sessionId ?? '')}`;
    const sid = String(subagentId ?? '');
    const body = String(text ?? '').trim();
    if (!body) {
      return {
        status: 'rejected',
        subagentId: sid,
        text: body,
        reason: 'Reply text cannot be empty.',
      };
    }
    const worker = (state.subagents.get(key) ?? []).find((w) => w.subagentId === sid);
    if (!worker) {
      return {
        status: 'rejected',
        subagentId: sid,
        text: body,
        reason: `No finished subagent '${sid}' can be continued in this session.`,
      };
    }
    if (worker.live) {
      return {
        status: 'rejected',
        subagentId: worker.subagentId,
        text: body,
        reason: `Subagent '${worker.subagentId}' is still running: steer it instead.`,
      };
    }
    worker.timers.forEach(clearTimeout);
    worker.timers = [];
    const delegationId = nextId('del-preview');
    const started = nowSecs();
    worker.delegationId = delegationId;
    worker.status = 'queued';
    worker.live = true;
    worker.acceptingSteer = false;
    worker.endedAt = undefined;
    worker.durationSeconds = undefined;
    worker.summary = undefined;
    worker.messages.push({
      id: worker.nextMessageId++,
      role: 'user',
      content: body,
      timestamp: started,
    });
    worker.tailLines.push(`> Follow-up: ${body}`);

    const push = (event: Record<string, unknown>) => {
      const env: SubagentEventEnvelope = {
        agentId: worker.agentId,
        sessionId: worker.sessionId,
        event,
      };
      emit('iris://subagent-event', env);
    };

    push({
      event: 'subagent.spawn_requested',
      subagent_id: worker.subagentId,
      delegation_id: delegationId,
      goal: worker.goal,
      model: worker.model,
      provider: worker.provider,
    });

    const at = (ms: number, fn: () => void) => {
      worker.timers.push(
        setTimeout(() => {
          if (worker.live) fn();
        }, ms),
      );
    };

    at(120, () => {
      worker.status = 'running';
      worker.acceptingSteer = true;
      push({
        event: 'subagent.start',
        subagent_id: worker.subagentId,
        child_session_id: worker.childSessionId,
        delegation_id: delegationId,
        model: worker.model,
        provider: worker.provider,
      });
    });
    at(360, () => {
      const toolAt = nowSecs();
      const callId = `${delegationId}-call-1`;
      worker.toolCount += 1;
      worker.lastTool = 'read_file';
      worker.messages.push(
        {
          id: worker.nextMessageId++,
          role: 'assistant',
          content: '',
          timestamp: toolAt,
          tool_calls: [
            {
              id: callId,
              function: {
                name: 'read_file',
                arguments: '{"path":"/workspace/demo-app/src/theme-high-contrast.css"}',
              },
            },
          ],
        },
        {
          id: worker.nextMessageId++,
          role: 'tool',
          tool_call_id: callId,
          content: '{"output":"Read 48 lines — all contrast pairs >= 7:1"}',
          timestamp: toolAt + 1,
        },
      );
      worker.tailLines.push('$ read_file /workspace/demo-app/src/theme-high-contrast.css');
      push({
        event: 'subagent.tool',
        subagent_id: worker.subagentId,
        delegation_id: delegationId,
        tool_name: 'read_file',
        tool_preview: '/workspace/demo-app/src/theme-high-contrast.css',
        tool_count: worker.toolCount,
      });
    });
    at(720, () => {
      const reply = `Followed up on "${body}": verified the remaining overrides and confirmed no contrast regressions.`;
      const ended = nowSecs();
      worker.status = 'completed';
      worker.live = false;
      worker.acceptingSteer = false;
      worker.endedAt = ended;
      worker.durationSeconds = Math.max(1, ended - started);
      worker.summary = reply;
      worker.messages.push({
        id: worker.nextMessageId++,
        role: 'assistant',
        content: reply,
        timestamp: ended,
      });
      worker.tailLines.push('Continued run completed.');
      push({
        event: 'subagent.complete',
        subagent_id: worker.subagentId,
        delegation_id: delegationId,
        status: 'completed',
        summary: reply,
        duration_seconds: worker.durationSeconds,
      });
    });

    return {
      status: 'dispatched',
      subagentId: worker.subagentId,
      delegationId,
      text: body,
    };
  },

  // Background tasks
  list_background_tasks: ({ agentId, sessionId, includeExited }) =>
    listTasks([agentOf(agentId)], sessionId, includeExited),
  list_all_background_tasks: ({ includeExited }) => listTasks(state.config.agents, null, includeExited),
  get_background_task_output: (args) => taskOutput(args),
  control_background_task: (args) => controlTask(args),

  // Models and providers
  list_skills: () => clone(PREVIEW_SKILLS),
  get_model_options: ({ agentId }) => previewOptionsFor(agentId),
  refresh_model_options: ({ agentId }) => previewOptionsFor(agentId),
  custom_endpoints: ({ agentId, request }) => {
    const agent = String(agentId);
    if (!state.config.agents.some((row) => row.id === agent)) throw new Error('Unknown agent profile.');
    const req = record(request);
    if (state.localModelBusy && (req.action === 'save' || req.action === 'delete')) throw new Error('A local model operation is in progress. Try again shortly.');
    const rows = state.customEndpoints.get(agent) ?? [];
    const reply = { bridgeAvailable: true, writable: true, endpoints: clone(rows), models: [] as string[] };
    const discovered = (url: string) => {
      const normalized = url.endsWith('/') ? url.slice(0, -1) : url;
      const model = agentOf(agentId).hostId === 'host-local'
        ? state.servedLocalModels.get(normalized)
        : normalized === 'http://127.0.0.1:8080/v1' ? 'demo/loaded' : undefined;
      return model ? [model] : [];
    };
    if (req.action === 'discover') {
      reply.models = discovered(String(req.api_url));
    } else if (req.action === 'status') {
      const ids = Array.isArray(req.ids) ? req.ids : [];
      reply.endpoints = rows.filter((row) => ids.includes(row.id)).map((row) => ({ ...row, models: discovered(row.apiUrl) }));
    } else if (req.action === 'save') {
      const name = String(req.name ?? '').trim();
      const model = String(req.model ?? '').trim();
      let apiUrl = String(req.api_url ?? '').trim().replace(/\/$/, '');
      const url = new URL(apiUrl);
      if (!name || !model || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
        throw new Error('Enter a name, model ID and HTTP(S) URL without credentials.');
      if (url.pathname === '/') apiUrl += '/v1';
      const id = 'custom:' + name.toLowerCase().replaceAll(' ', '-');
      if (req.id != null && !rows.some((row) => row.id === req.id)) throw new Error('Endpoint no longer exists.');
      if (rows.some((row) => row.id === id && row.id !== req.id)) throw new Error('An endpoint with that name already exists.');
      const endpoint = { id, name, apiUrl, model };
      reply.endpoints = req.id == null ? [...rows, endpoint] : rows.map((row) => row.id === req.id ? endpoint : row);
      state.customEndpoints.set(agent, reply.endpoints);
    } else if (req.action === 'delete') {
      if (!rows.some((row) => row.id === req.id)) throw new Error('Endpoint no longer exists.');
      reply.endpoints = rows.filter((row) => row.id !== req.id);
      state.customEndpoints.set(agent, reply.endpoints);
    } else if (req.action !== 'list') {
      throw new Error('Unknown endpoint action.');
    }
    return clone(reply);
  },
  local_model_runtime: async ({ agentId, request }) => {
    const agent = agentOf(agentId);
    const req = record(request);
    const available = agent.hostId === 'host-local';
    const list = () => ({ available, entries: available ? state.localModels.filter((entry) => entry.agentId === agent.id).map((entry) => ({
      ...clone(entry), status: state.servedLocalModels.get(entry.binding.apiUrl) === entry.binding.model ? 'Ready' : state.servedLocalModels.has(entry.binding.apiUrl) ? 'Unverified' : 'Stopped',
    })) : [] });
    if (state.localModelBusy) throw new Error('A local model operation is in progress. Try again shortly.');
    if (req.action === 'list') return list();
    if (!available) throw new Error('Local model commands require a loopback desktop host.');
    const binding = req.binding as ModelBinding;
    const verify = (entry: LocalModelEntry) => {
      if (!state.customEndpoints.get(entry.agentId)?.some((endpoint) => matchesBinding(bindingFor(endpoint), entry.binding))) throw new Error('Local model settings no longer match the saved endpoint and model.');
    };
    if (req.action === 'save') {
      const settings = req.settings as LocalModelSettings | null;
      const entry = settings ? { agentId: agent.id, binding, settings } : null;
      if (entry) {
        verify(entry);
        const url = new URL(binding.apiUrl);
        if (!['localhost', '[::1]'].includes(url.hostname) && !/^127\.\d+\.\d+\.\d+$/.test(url.hostname)) throw new Error('Use a loopback endpoint.');
        const { group, start, stop, conflictPort } = entry.settings;
        if (!group.trim() || (!start && !stop) ||
          (conflictPort !== null && (!Number.isInteger(conflictPort) || conflictPort < 1 || conflictPort > 65535))) {
          throw new Error('Enter a GPU group and at least one command. The conflict port must be 1–65535.');
        }
        for (const program of [start, stop]) {
          if (program && !program.executable.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(program.executable)) throw new Error('Use an absolute executable path and individual arguments.');
        }
      }
      state.localModels = state.localModels.filter((row) => row.agentId !== agent.id || row.binding.endpointId !== binding.endpointId);
      if (entry) state.localModels.push(clone(entry));
      return list();
    }
    if (req.action !== 'plan' && req.action !== 'apply') throw new Error('Unknown local model action.');
    const target = state.localModels.find((row) => row.agentId === agent.id && matchesBinding(row.binding, binding));
    if (!target) throw new Error('No current local model configuration for this endpoint.');
    const group = state.localModels.filter((row) => row.settings.group === target.settings.group);
    group.forEach(verify);
    const running = group.filter((row) => state.servedLocalModels.get(row.binding.apiUrl) === row.binding.model);
    if (running.length > 1 || group.some((row) => state.servedLocalModels.has(row.binding.apiUrl) && !running.some((current) => current.binding.apiUrl === row.binding.apiUrl))) throw new Error('The endpoint is serving an unverified or ambiguous model.');
    const current = running[0];
    const ready = current === target;
    const unload = req.unload === true;
    // Running turns on one of `rows`' models. A load or swap is refused under them; an unload
    // reports how many it would interrupt and needs the user's consent.
    const turnsOn = (rows: LocalModelEntry[]) => [...state.runs.values()].filter((run) => run.status === 'running' && state.config.agents.some((agent) => agent.id === run.agentId && agent.hostId === 'host-local')
      && rows.some((row) => row.binding.model === state.sessions.find((s) => s.agentId === run.agentId && s.id === run.sessionId)?.model)).length;
    if (!unload && !ready && turnsOn(group) > 0) throw new Error('A turn is active on a local model. Wait until that chat is idle.');
    const activeTurns = unload ? turnsOn([target]) : 0;
    if (unload && !ready) throw new Error('The requested model is not verified as running.');
    if (!unload && !ready && !target.settings.start) throw new Error('No start command is configured for this model.');
    if ((unload || !ready) && current && !current.settings.stop) throw new Error('The running model has no stop command.');
    const conflictPort = !unload && !ready && target.settings.conflictPort === 9000 ? 9000 : null;
    const plan: LocalModelPlan = { token: JSON.stringify([group, current, target.binding, unload, conflictPort]), currentModel: current?.binding.model ?? null, requestedModel: target.binding.model, conflictPort, unload, ready, activeTurns };
    if (req.action === 'plan') return plan;
    if (req.token !== plan.token || (conflictPort !== null && !req.allowConflict)) throw new Error('Local model state changed. Review the action again.');
    if (ready && !unload) return { ready: true };
    if (activeTurns > 0 && !req.allowActiveTurns) throw new Error('A chat started a turn on this model. Review the action again.');
    state.localModelBusy = true;
    const delay = () => new Promise<void>((resolve) => setTimeout(resolve, 900));
    const progress = (phase: string) => emit('iris://local-model-progress', { agentId, endpointId: binding.endpointId, phase });
    try {
      if (current) {
        progress('Unloading');
        await delay();
        if (current.settings.stop?.args.includes('fail')) throw new Error('The configured command failed.');
        state.servedLocalModels.delete(current.binding.apiUrl);
      }
      if (!unload) {
        progress('Starting');
        await delay();
        if (target.settings.start?.args.includes('fail')) throw new Error('Timed out waiting for the exact model ID.');
        state.servedLocalModels.set(binding.apiUrl, binding.model);
      }
      return { ready: !unload };
    } finally { state.localModelBusy = false; }
  },
  get_provider_auth: () => previewProviderAuth(),
  // A browser keeps its own answer to the microphone prompt: nothing to reset.
  reset_microphone_permission: () => null,
  // Live voice as Settings → Voice and the voice button read it: a profile with a ChatGPT
  // sign-in and a Gemini API key. The stored choices are kept; a call cannot be placed.
  voice_live: ({ agentId, action, body }) => {
    const stored = state.voiceSettings.get(String(agentId)) ?? {};
    if (action === 'configure') {
      const { key, value } = body as { key: string; value: string };
      state.voiceSettings.set(String(agentId), { ...stored, [key]: value });
      return { ok: true };
    }
    if (action === 'gemini-models') {
      return {
        ok: true,
        default: 'gemini-3.8-live',
        models: [{ id: 'gemini-3.8-live', label: 'Gemini 3.8 Live' }, { id: 'gemini-3.9-live', label: 'Gemini 3.9 Live' }],
      };
    }
    if (action !== 'status') unavailable('voice_live');
    const selected = stored['voice.voice_chat_mode'] ?? 'auto';
    const gptAuth = stored['voice.gpt_live.auth'] ?? 'auto';
    const engines = {
      'gpt-live': {
        available: gptAuth !== 'api_key',
        reason: gptAuth === 'api_key' ? 'no OpenAI API key' : null,
        source: gptAuth === 'api_key' ? null : 'ChatGPT subscription',
        model: 'gpt-live-1.1',
        voice: stored['voice.gpt_live.voice'] ?? 'cedar',
        auth: gptAuth,
        credentials: { subscription: true, api_key: false },
      },
      'grok-live': {
        available: false,
        reason: 'no xAI sign-in or API key',
        source: null,
        model: 'grok-voice-latest',
        voice: stored['voice.grok_live.voice'] ?? 'ara',
        auth: stored['voice.grok_live.auth'] ?? 'auto',
        credentials: { subscription: false, api_key: false },
      },
      'gemini-live': {
        available: true,
        reason: null,
        source: 'Gemini API key',
        model: stored['voice.gemini_live.model'] || 'gemini-3.8-live',
        voice: stored['voice.gemini_live.voice'] ?? 'Kore',
        auth: 'api_key',
        credentials: { subscription: false, api_key: true },
      },
    };
    const mode = selected === 'auto' ? (engines['gpt-live'].available ? 'gpt-live' : 'chained') : selected;
    return { ok: true, selected, mode, greeting: true, ...engines[mode as keyof typeof engines], engines };
  },
  get_agent_models_bundle: ({ agentIds }) => {
    const ids = Array.isArray(agentIds) ? agentIds.map(String) : [];
    const catalogs: unknown[] = [];
    const catalogKeys: string[] = [];
    const agents = ids.map((id) => {
      let modelOptionsIndex: number | null = null;
      let modelOptionsError: string | null = null;
      try {
        const opts = previewOptionsFor(id);
        const key = JSON.stringify(opts);
        const existing = catalogKeys.indexOf(key);
        if (existing >= 0) {
          modelOptionsIndex = existing;
        } else {
          catalogs.push(opts);
          catalogKeys.push(key);
          modelOptionsIndex = catalogs.length - 1;
        }
      } catch (err) {
        modelOptionsError = err instanceof Error ? err.message : String(err);
      }
      return {
        agentId: id,
        modelOptionsIndex,
        modelOptionsError,
        fallbackChain: handlers.get_agent_fallback_chain({ agentId: id }),
        delegationDefaults: handlers.get_agent_delegation_defaults({ agentId: id }),
        toolRoutes: handlers.get_agent_tool_routes({ agentId: id }),
        delegationRouting: handlers.get_delegation_routing({ agentId: id }),
      };
    });
    return { catalogs, agents };
  },
  get_agent_fallback_chain: ({ agentId }) => ({
    bridgeAvailable: true,
    writable: true,
    chain: clone(state.fallbackChains.get(String(agentId)) ?? []),
  }),
  set_agent_fallback_chain: ({ agentId, chain }) => {
    const next = clone(Array.isArray(chain) ? chain : []) as FavoriteModel[];
    state.fallbackChains.set(String(agentId), next);
    return { bridgeAvailable: true, writable: true, chain: clone(next) };
  },
  get_agent_delegation_defaults: ({ agentId }) => {
    const cur = state.delegationDefaults.get(String(agentId)) ?? {
      model: null,
      reasoningEffort: null,
    };
    return {
      bridgeAvailable: true,
      writable: true,
      customEndpoint: false,
      provider: cur.model?.provider ?? null,
      model: cur.model?.model ?? null,
      reasoningEffort: cur.reasoningEffort ?? null,
    };
  },
  set_agent_delegation_defaults: ({ agentId, defaults }) => {
    const raw = (defaults && typeof defaults === 'object' ? defaults : {}) as {
      model?: FavoriteModel | null;
      reasoningEffort?: unknown;
    };
    const model =
      raw.model && typeof raw.model.provider === 'string' && typeof raw.model.model === 'string'
        ? { provider: raw.model.provider, model: raw.model.model }
        : null;
    const reasoningEffort = parseReasoningEffort(raw.reasoningEffort) ?? null;
    const next: SubagentModelConfig = { model, reasoningEffort };
    state.delegationDefaults.set(String(agentId), next);
    return {
      bridgeAvailable: true,
      writable: true,
      customEndpoint: false,
      provider: next.model?.provider ?? null,
      model: next.model?.model ?? null,
      reasoningEffort: next.reasoningEffort,
    };
  },
  get_agent_tool_routes: ({ agentId }) => {
    const id = String(agentId);
    const existing = state.toolRoutes.get(id);
    if (existing) return clone(existing);
    return {
      bridgeAvailable: true,
      supported: true,
      writable: true,
      computerUse: null,
      availableScopes: {
        toolsets: [
          { name: 'browser', enabled: true },
          { name: 'computer_use', enabled: true },
        ],
        mcpServers: [{ name: 'browser-tools', enabled: true }],
      },
    };
  },
  set_agent_tool_routes: ({ agentId, computerUse }) => {
    const id = String(agentId);
    const prev = state.toolRoutes.get(id) ?? {
      bridgeAvailable: true,
      supported: true,
      writable: true,
      computerUse: null,
      availableScopes: {
        toolsets: [
          { name: 'browser', enabled: true },
          { name: 'computer_use', enabled: true },
        ],
        mcpServers: [{ name: 'browser-tools', enabled: true }],
      },
    };
    const raw =
      computerUse && typeof computerUse === 'object'
        ? (computerUse as Partial<ComputerUseRouteConfig>)
        : null;
    const nextRoute =
      raw && raw.enabled && raw.model?.provider && raw.model?.model
        ? {
            enabled: true,
            provider: raw.model.provider,
            model: raw.model.model,
            reasoningEffort: parseReasoningEffort(raw.reasoningEffort) ?? null,
            toolsets: raw.includeBuiltinTools === false ? [] : ['browser', 'computer_use'],
            mcpServers: Array.isArray(raw.mcpServers) ? raw.mcpServers.map(String) : [],
            tools: Array.isArray(raw.extraTools) ? raw.extraTools.map(String) : [],
            exitTools: Array.isArray(raw.exitTools) ? raw.exitTools.map(String) : [],
            minCalls: raw.activation === 'immediate' ? 1 : 2,
            exitAfterNonMatchingRounds: 3,
          }
        : null;
    const updated: GatewayToolRoutes = { ...prev, computerUse: nextRoute };
    state.toolRoutes.set(id, updated);
    return clone(updated);
  },
  get_delegation_routing: () => ({
    supported: false,
    configured: 'default',
    blockedReason: null,
    backends: [],
    modelMapOptions: [],
  }),
  get_account_pool: ({ agentId }) => clone(accountPool(agentId)),
  get_account_usage: () => previewAccountUsage(),
  check_usage_source: () => 3,
  // Sample hosts demonstrate dual-channel update states: local current on stable & behind on main,
  // remote behind on both stable and main.
  get_hermes_update: ({ hostId }) => {
    if (hostId === 'host-local') {
      return {
        stable: { state: 'current', behind: 0, version: '2026.12.1' },
        main: { state: 'behind', behind: 6, version: null },
        activeChannel: 'stable',
        command: 'hermes update',
        behind: null,
        version: null,
      };
    }
    if (hostId === 'host-studio') {
      return {
        stable: { state: 'behind', behind: 2, version: '2026.12.1' },
        main: { state: 'behind', behind: 14, version: null },
        activeChannel: 'main',
        command: 'hermes update',
        behind: 14,
        version: null,
      };
    }
    return null;
  },
  get_host_gpus: ({ hostId }) => {
    if (!state.config.hosts.some((host) => host.id === hostId)) return [];
    const gb = 1024 ** 3;
    const working = [...state.runs.values()].some((run) => run.status === 'running' &&
      state.config.agents.some((agent) => agent.id === run.agentId && agent.hostId === hostId));
    // A loaded sample model holds video memory; unloading it shows the memory coming back.
    const held = state.servedLocalModels.size > 0 ? 0 : 4.4;
    if (hostId === 'host-local') return [
      { index: 0, name: 'NVIDIA Preview GPU', utilization: working ? 73 : 13, memoryUsedBytes: Math.round(((working ? 19.4 : 5.6) - held) * gb), memoryTotalBytes: 32 * gb, temperature: working ? 68 : 49 },
    ];
    if (hostId === 'host-studio') return [
      { index: 0, name: 'NVIDIA Preview Compute', utilization: 83, memoryUsedBytes: 22 * gb, memoryTotalBytes: 24 * gb, temperature: 72 },
      { index: 1, name: 'NVIDIA Preview Compute', utilization: 98, memoryUsedBytes: 23 * gb, memoryTotalBytes: 24 * gb, temperature: 79 },
    ];
    return [];
  },
  set_account_pool_priority: ({ agentId, provider, credentialId }) => {
    const pool = poolProvider(agentId, provider);
    const chosen = pool.accounts.find((a) => a.id === credentialId);
    if (chosen) {
      pool.accounts = [chosen, ...pool.accounts.filter((a) => a !== chosen)].map((a, i) => ({
        ...a,
        priority: i,
        active: i === 0,
      }));
    }
    return clone(pool);
  },
  reset_account_pool_cooldowns: ({ agentId, provider }) => {
    const pool = poolProvider(agentId, provider);
    pool.accounts = pool.accounts.map((a) => ({ ...a, status: 'ready', statusDetail: null }));
    return clone(pool);
  },
  rename_account_pool_credential: ({ agentId, provider, credentialId, label }) => {
    const pool = poolProvider(agentId, provider);
    pool.accounts = pool.accounts.map((a) =>
      a.id === credentialId && typeof label === 'string' ? { ...a, label } : a,
    );
    return clone(pool);
  },
  reorder_account_pool_credentials: ({ agentId, provider, order }) => {
    const pool = poolProvider(agentId, provider);
    const ids = Array.isArray(order) ? order.map(String) : [];
    const rank = (id: string) => (ids.includes(id) ? ids.indexOf(id) : ids.length);
    pool.accounts = [...pool.accounts]
      .sort((a, b) => rank(a.id) - rank(b.id))
      .map((a, i) => ({ ...a, priority: i }));
    return clone(pool);
  },

  // Turns
  send_turn: ({ agentId, request }) => {
    if (state.localModelBusy) throw new Error('A local model operation is in progress. Try again shortly.');
    const req = record(request);
    const text = str(req.text) ?? '';
    const run = startReply(agentOf(agentId).id, String(record(req.body).session_id), text);
    return { runId: run.runId, status: 'started', inputText: text, images: [] };
  },
  start_run: ({ agentId, body }) => {
    if (state.localModelBusy) throw new Error('A local model operation is in progress. Try again shortly.');
    const req = record(body);
    const run = startReply(agentOf(agentId).id, String(req.session_id), str(req.input) ?? '');
    return { run_id: run.runId, status: 'started' };
  },
  subscribe_run_events: () => null,
  unsubscribe_run_events: () => null,
  get_run: ({ runId }) => {
    const run = state.runs.get(String(runId));
    if (!run) throw new Error('Preview mode: this run is no longer known.');
    return { run_id: run.runId, status: run.status, output: run.output };
  },
  stop_run: ({ runId }) => {
    stopReply(runId);
    return { ok: true };
  },
  approve_run: ({ runId, body }) => {
    const run = state.runs.get(String(runId));
    const choice = str(record(body).choice) ?? 'once';
    const requestId = str(record(body).request_id);
    const waiting = run?.status === 'running' ? run.approval : null;
    if (!waiting || (requestId && requestId !== waiting.requestId)) {
      // What a gateway answers once its wait has run out.
      throw new Error(`HTTP 409: approval_not_pending: Run has no pending approval: ${String(runId)}`);
    }
    waiting.answer(choice);
    return { run_id: String(runId), choice, resolved: 1 };
  },
  steer_run: () => ({ ok: true }),

  // Scheduled jobs
  list_all_jobs: () => ({
    jobs: clone(state.jobs).map((job) => ({
      ...job,
      agentName: state.config.agents.find((a) => a.id === job.agentId)?.name ?? job.agentName,
    })),
    errors: [],
  }),
  list_agent_jobs: ({ agentId }) =>
    clone(state.jobs)
      .filter((job) => job.agentId === agentId)
      .map((job) => ({ ...job, agentName: agentOf(job.agentId).name })),
  list_job_runs: ({ agentId, jobId }): JobRuns => {
    findJob(agentId, jobId);
    const sessionId = SAMPLE_JOBS.find((j) => j.id === jobId)?.runSessionId;
    const session = state.sessions.find((s) => s.agentId === agentId && s.id === sessionId);
    return {
      supported: true,
      runs: session
        ? [{ sessionId: session.id, startedAt: session.createdAt, endedAt: session.updatedAt, running: false }]
        : [],
    };
  },
  create_job: ({ agentId, body }) => {
    const agent = agentOf(agentId);
    const job = applyJobBody(
      {
        id: nextId('preview-job'),
        hostId: agent.hostId,
        agentId: agent.id,
        agentName: agent.name,
        name: null,
        prompt: null,
        scheduleDisplay: null,
        schedule: null,
        timezone: null,
        enabled: true,
        state: 'scheduled',
        model: null,
        provider: null,
        nextRunAt: null,
        lastRunAt: null,
        pausedReason: null,
      },
      record(body),
    );
    state.jobs = [...state.jobs, job];
    return clone(job);
  },
  patch_job: ({ agentId, jobId, body }) =>
    clone(replaceJob(applyJobBody(findJob(agentId, jobId), record(body)))),
  delete_job: ({ agentId, jobId }) => {
    const job = findJob(agentId, jobId);
    state.jobs = state.jobs.filter((j) => j !== job);
    return { ok: true };
  },
  pause_job: ({ agentId, jobId }) =>
    clone(
      replaceJob({
        ...findJob(agentId, jobId),
        enabled: false,
        state: 'paused',
        nextRunAt: null,
        pausedReason: 'Paused by the user.',
      }),
    ),
  resume_job: ({ agentId, jobId }) => {
    const job = findJob(agentId, jobId);
    return clone(
      replaceJob({
        ...job,
        enabled: true,
        state: 'scheduled',
        nextRunAt: nextRunOf(job.scheduleDisplay ?? ''),
        pausedReason: null,
      }),
    );
  },
  run_job_now: ({ agentId, jobId }) =>
    clone(replaceJob({ ...findJob(agentId, jobId), lastRunAt: new Date().toISOString() })),

  // Settings: hosts, agents, projects
  settings_get_workspace: () => workspaceSnapshot(),
  settings_create_host: ({ input }) => {
    const id = slugId(str(record(input).name) ?? 'host', state.config.hosts.map((h) => h.id));
    const base: HostConfig = { id, name: 'New host', baseUrl: 'http://127.0.0.1:8642', secretRef: `iris:host:${id}` };
    state.config.hosts = [...state.config.hosts, hostFromInput(record(input), base)];
    return workspaceChanged();
  },
  settings_update_host: ({ hostId, input }) => {
    state.config.hosts = state.config.hosts.map((h) => {
      if (h.id !== hostId) return h;
      const next = hostFromInput(record(input), h);
      // A token stays with the address it was entered for.
      if (!isSameAddress(next.baseUrl, h.baseUrl)) state.tokensCleared.add(h.id);
      return next;
    });
    return workspaceChanged();
  },
  settings_remove_host: ({ hostId, agents, reassignTo }) => {
    state.config.hosts = state.config.hosts.filter((h) => h.id !== hostId);
    state.config.agents =
      agents === 'reassign' && typeof reassignTo === 'string'
        ? state.config.agents.map((a) => (a.hostId === hostId ? { ...a, hostId: reassignTo } : a))
        : state.config.agents.filter((a) => a.hostId !== hostId);
    const agentIds = new Set(state.config.agents.map((a) => a.id));
    state.sessions = state.sessions.filter((s) => agentIds.has(s.agentId));
    state.jobs = state.jobs.filter((j) => agentIds.has(j.agentId));
    dropRunsOfRemovedAgents();
    return workspaceChanged();
  },
  settings_set_host_token: ({ hostId }) => {
    state.tokensCleared.delete(String(hostId));
    return workspaceSnapshot();
  },
  settings_clear_host_token: ({ hostId }) => {
    state.tokensCleared.add(String(hostId));
    return workspaceSnapshot();
  },
  settings_test_host_connection: ({ baseUrl, sessionConnection }) => {
    const url = str(baseUrl) ?? '';
    const isLocal = /\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(`${url}/`);
    const isRemoteNative = !isLocal && sessionConnection === 'native';
    if (isRemoteNative && !url.trim().toLowerCase().startsWith('https://')) {
      return {
        outcome: 'invalid_url',
        message:
          'Remote native gateway connections require an https:// address. Use HTTPS or switch this host to HTTP API — older mode (:8642).',
        latencyMs: null,
        version: null,
        status: null,
        tokenChecked: false,
        transportMode: 'native',
      };
    }
    const isNative = isLocal ? sessionConnection !== 'api' : isRemoteNative;
    return isNative
      ? {
          outcome: 'native_ready',
          message: isRemoteNative
            ? 'Preview mode: remote HTTPS native gateway handshake simulated. Profiles: research, writing. Bridge v0.15.1.'
            : 'Preview mode: native gateway connection simulated. No gateway key is required.',
          latencyMs: isRemoteNative ? 18 : 5,
          version: PREVIEW_VERSION,
          status: 'ok',
          tokenChecked: isRemoteNative,
          transportMode: 'native',
          ...(isRemoteNative
            ? { profiles: ['research', 'writing'], bridgeInstalled: true, bridgeVersion: '0.15.1' }
            : {}),
        }
      : {
          outcome: 'healthy',
          message: 'Preview mode: HTTP API check simulated. A real gateway is tested from the Iris app.',
          latencyMs: 14,
          version: PREVIEW_VERSION,
          status: 'ok',
          tokenChecked: false,
          transportMode: 'http',
        };
  },
  settings_list_host_profiles: () => ({ profiles: ['research', 'writing'], source: 'local' }),
  settings_create_agent: ({ input }) => {
    const id = slugId(str(record(input).name) ?? 'agent', state.config.agents.map((a) => a.id));
    const base: AgentConfig = {
      id,
      hostId: state.config.hosts[0]?.id ?? '',
      profile: null,
      name: 'New agent',
      color: '#7c8cff',
      defaultProject: null,
    };
    state.config.agents = [...state.config.agents, agentFromInput(record(input), base)];
    return workspaceChanged();
  },
  settings_update_agent: ({ agentId, input }) => {
    state.config.agents = state.config.agents.map((a) =>
      a.id === agentId ? agentFromInput(record(input), a) : a,
    );
    return workspaceChanged();
  },
  settings_remove_agent: ({ agentId }) => {
    state.config.agents = state.config.agents.filter((a) => a.id !== agentId);
    state.sessions = state.sessions.filter((s) => s.agentId !== agentId);
    state.jobs = state.jobs.filter((j) => j.agentId !== agentId);
    dropRunsOfRemovedAgents();
    return workspaceChanged();
  },
  settings_create_project: ({ input }) => {
    const id = slugId(str(record(input).name) ?? 'project', state.config.projects.map((p) => p.id));
    const base: ProjectConfig = { id, name: 'New project', path: `/workspace/${id}`, defaultAgentId: null };
    const created = projectFromInput(record(input), base);
    state.config.projects = [...state.config.projects, created];
    unhideFolder(created.path);
    return workspaceChanged();
  },
  settings_update_project: ({ projectId, input }) => {
    const before = state.config.projects.find((p) => p.id === projectId);
    state.config.projects = state.config.projects.map((p) =>
      p.id === projectId ? projectFromInput(record(input), p) : p,
    );
    const after = state.config.projects.find((p) => p.id === projectId);
    if (before && after && before.path !== after.path) {
      state.config.agents = state.config.agents.map((a) =>
        a.defaultProject === before.path ? { ...a, defaultProject: after.path } : a,
      );
      state.config.ui.savedRequests = (state.config.ui.savedRequests ?? []).map((r) =>
        r.projectPath === before.path ? { ...r, projectPath: after.path } : r,
      );
      state.config.ui.projectPins = (state.config.ui.projectPins ?? []).map((p) =>
        p.projectPath === before.path
          ? { ...p, projectPath: after.path, path: p.path.replace(`${before.path}/`, `${after.path}/`) }
          : p,
      );
      unhideFolder(after.path);
    }
    return workspaceChanged();
  },
  settings_remove_project: ({ projectId, reassignTo }) => {
    removeProjectById(projectId, reassignTo);
    return workspaceChanged();
  },
  settings_hide_projects: ({ folders }) => {
    for (const folder of folders as HiddenProject[]) pushHidden(folder);
    return workspaceChanged();
  },
  settings_restore_project: ({ path, hostId }) => {
    const key = hiddenProjectKey({ path: String(path), hostId: str(hostId) });
    const entry = hiddenList().find((e) => hiddenProjectKey(e) === key);
    if (!entry) throw new Error('This project is no longer hidden.');
    state.config.ui.hiddenProjects = hiddenList().filter((e) => e !== entry);
    const name = entry.name.trim().toLowerCase();
    if (!entry.hostId && !state.config.projects.some((p) => p.name.trim().toLowerCase() === name)) {
      const id = slugId(entry.name, state.config.projects.map((p) => p.id));
      state.config.projects = [
        ...state.config.projects,
        { id, name: entry.name, path: entry.path, defaultAgentId: null },
      ];
    }
    return workspaceChanged();
  },

  // Sandboxes
  sandboxes_list: () => clone(state.config.sandboxes ?? []),
  sandboxes_create: ({ input }) => {
    const req = record(input);
    const list = state.config.sandboxes ?? [];
    const created: SandboxConfig = {
      id: slugId(str(req.name) ?? 'sandbox', list.map((s) => s.id)),
      name: str(req.name)?.trim() || 'Sandbox',
      url: str(req.url)?.trim() ?? '',
      description: str(req.description),
      displayMode: req.displayMode === 'window' ? 'window' : 'embedded',
      agentTools: Array.isArray(req.agentTools) ? req.agentTools.map(String) : [],
      releaseTools: Array.isArray(req.releaseTools) ? req.releaseTools.map(String) : [],
    };
    return sandboxesChanged([...list, created]);
  },
  sandboxes_update: ({ sandboxId, input }) => {
    const req = record(input);
    return sandboxesChanged(
      (state.config.sandboxes ?? []).map((s) =>
        s.id === sandboxId
          ? {
              ...s,
              name: str(req.name)?.trim() || s.name,
              url: str(req.url)?.trim() || s.url,
              description: str(req.description),
              displayMode:
                req.displayMode === 'window' || req.displayMode === 'embedded' ? req.displayMode : s.displayMode,
              agentTools: Array.isArray(req.agentTools) ? req.agentTools.map(String) : s.agentTools,
              releaseTools: Array.isArray(req.releaseTools) ? req.releaseTools.map(String) : s.releaseTools,
            }
          : s,
      ),
    );
  },
  sandboxes_rename: ({ sandboxId, name }) =>
    sandboxesChanged(
      (state.config.sandboxes ?? []).map((s) =>
        s.id === sandboxId && typeof name === 'string' && name.trim() ? { ...s, name: name.trim() } : s,
      ),
    ),
  sandboxes_remove: ({ sandboxId }) =>
    sandboxesChanged((state.config.sandboxes ?? []).filter((s) => s.id !== sandboxId)),

  // Folders, files and changes of the sample projects
  get_folder_start_dir: () => '/workspace',
  remember_folder_start_dir: () => null,
  inspect_folder: ({ path }) => {
    const target = normalizePath(str(path) ?? '');
    const at = locate(target);
    const known = at ? listDir(target) !== null : target === '/workspace';
    return {
      status: known ? 'ok' : 'missing',
      message: known ? null : 'Preview mode only knows the sample folders under /workspace.',
      path: target,
      git: at && known ? { isRepo: true, isRoot: at.relative === '', branch: 'main' } : NO_GIT,
    };
  },
  list_host_folders: ({ path }) => {
    const listing = folderListing(str(path) ?? '');
    return listing
      ? { status: 'ok', message: null, listing }
      : {
          status: 'missing',
          message: 'Preview mode only knows the sample folders under /workspace.',
          listing: null,
        };
  },
  list_workspace_dir: ({ path }) => {
    const target = normalizePath(str(path) ?? '');
    const listed = listDir(target);
    if (!listed) {
      return {
        status: 'missing',
        path: target,
        name: baseName(target),
        entries: [],
        truncated: false,
        local: false,
        reason: 'Preview mode only knows the sample folders under /workspace.',
      };
    }
    return {
      status: 'ok',
      path: target,
      name: baseName(target),
      entries: [
        ...listed.folders.map((f) => ({ ...f, kind: 'folder', size: null, hidden: false })),
        ...listed.files.map((f) => ({ ...f, kind: 'file', hidden: false })),
      ],
      truncated: false,
      local: false,
      reason: null,
    };
  },
  workspace_git_status: ({ path }) => {
    const at = locate(str(path) ?? '');
    if (!at) return { status: 'not_a_repo', entries: [], truncated: false };
    const prefix = at.relative ? `${at.relative}/` : '';
    return {
      status: 'ok',
      entries: SAMPLE_CHANGES.filter((c) => c.path.startsWith(prefix)).map((c) => ({
        path: c.path.slice(prefix.length),
        status: c.kind,
        dir: false,
      })),
      truncated: false,
    };
  },
  search_project_files: ({ root, query }) => {
    const base = normalizePath(str(root) ?? '');
    const needle = (str(query) ?? '').trim().toLowerCase();
    if (!locate(base)) {
      return { status: 'missing', message: 'This folder is not part of the sample data.', root: base, entries: [], truncated: false };
    }
    const at = locate(base)!;
    const prefix = at.relative ? `${at.relative}/` : '';
    const entries = Object.entries(SAMPLE_FILES)
      .filter(([file]) => file.startsWith(prefix) && file.toLowerCase().includes(needle))
      .map(([file, content]) => ({
        path: file.slice(prefix.length),
        name: baseName(file),
        kind: 'file',
        size: content.length,
        hostPath: `${at.root}/${file}`,
      }));
    return { status: 'ok', message: null, root: base, entries, truncated: false };
  },
  check_workspace_files: ({ root, paths }) => {
    const base = normalizePath(str(root) ?? '');
    const list = Array.isArray(paths) ? paths : [];
    const atBase = base ? locate(base) : null;
    const prefix = atBase?.relative ? `${atBase.relative}/` : '';
    const sampleKeys = Object.keys(SAMPLE_FILES);
    return list.map((raw) => {
      const text = typeof raw === 'string' ? raw.trim() : '';
      if (!text) return { status: 'missing' };
      const full = text.startsWith('/') || !base ? text : `${base}/${text}`;
      const direct = locate(full);
      if (direct && SAMPLE_FILES[direct.relative] !== undefined) {
        return { status: 'found', path: text };
      }
      if (!text.includes('/') && !text.includes('\\') && atBase) {
        const lower = text.toLowerCase();
        const matches = sampleKeys
          .filter((file) => file.startsWith(prefix) && baseName(file).toLowerCase() === lower)
          .map((file) => file.slice(prefix.length))
          .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
        if (matches.length > 0) {
          const minDepth = matches[0].split('/').length;
          const tied = matches.filter((m) => m.split('/').length === minDepth);
          return tied.length === 1
            ? { status: 'found', path: tied[0] }
            : { status: 'ambiguous', paths: matches.slice(0, 8) };
        }
      }
      return { status: 'missing' };
    });
  },
  preview_workspace_file: ({ path, base }) => {
    const raw = str(path) ?? '';
    const full = raw.startsWith('/') || !str(base) ? raw : `${normalizePath(str(base)!)}/${raw}`;
    const at = locate(full);
    const content = at ? SAMPLE_FILES[at.relative] : undefined;
    if (content === undefined) {
      return {
        status: 'missing',
        name: baseName(full),
        path: full,
        size: null,
        limit: null,
        encoding: null,
        content: null,
        mime: null,
        local: false,
        reason: 'This file is not part of the Preview mode sample data.',
      };
    }
    return {
      status: 'ok',
      name: baseName(full),
      path: normalizePath(full),
      size: content.length,
      limit: null,
      encoding: 'text',
      content,
      mime: full.endsWith('.md') ? 'text/markdown' : full.endsWith('.json') ? 'application/json' : 'text/plain',
      local: false,
      reason: null,
    };
  },
  download_workspace_file: ({ path, base }) => {
    const file = handlers.preview_workspace_file({ path, base }) as FilePreview;
    if (file.content === null) throw new Error(`Preview mode: ${file.reason}`);
    const blob = new Blob([file.content], { type: 'application/octet-stream' });
    return { url: URL.createObjectURL(blob), name: file.name };
  },
  get_session_changes: ({ cwd }) => {
    const at = typeof cwd === 'string' ? locate(cwd) : null;
    if (!at) {
      return {
        status: typeof cwd === 'string' && cwd.trim() ? 'not_repo' : 'no_folder',
        root: null,
        branch: null,
        files: [],
        truncated: false,
        local: false,
        reason: null,
      };
    }
    return {
      status: 'ok',
      root: at.root,
      branch: 'main',
      files: SAMPLE_CHANGES.map((c) => ({
        path: c.path,
        oldPath: null,
        kind: c.kind,
        staged: false,
        added: c.added,
        deleted: c.deleted,
        binary: false,
      })),
      truncated: false,
      local: false,
      reason: null,
    };
  },
  get_session_change_diff: ({ path }) => {
    const change = SAMPLE_CHANGES.find((c) => c.path === path);
    return change
      ? { status: 'ok', path: change.path, diff: change.diff, reason: null }
      : { status: 'missing', path: String(path), diff: null, reason: 'This file is not part of the sample changes.' };
  },
  get_project_note: ({ projectId }) => state.notes.get(String(projectId)) ?? '',
  save_project_note: ({ projectId, text }) => {
    state.notes.set(String(projectId), str(text) ?? '');
    return null;
  },

  // Post-restart session resume: remember the open session in memory; nothing restarts in Preview.
  set_active_session_hint: ({ agentId, sessionId }) => {
    const a = str(agentId)?.trim() ?? '';
    const s = str(sessionId)?.trim() ?? '';
    state.activeSessionHint = a && s ? { agentId: a, sessionId: s } : null;
    return null;
  },
  get_restart_resume_state: () => null,
  run_restart_resume: () => null,

  // Attachments: sending files needs a real host, so only the questions are answered.
  attachments_capabilities: () => ({
    local: false,
    reachable: true,
    bridge: false,
    uploads: false,
    maxUploadBytes: null,
    projectFiles: true,
    visionLookup: false,
    steerAttachments: false,
  }),
  attachments_model_vision: () => null,
  attachments_lookup: () => [],
  attachments_prune: () => null,
  attachments_discard: () => null,
  attachments_cancel_upload: () => null,
  sent_image_thumbnails: () => [],
  sent_image_preview: () => null,
  resolve_inline_media: ({ path }) => ({
    status: 'unavailable',
    kind: 'file',
    name: baseName(str(path) ?? ''),
    mime: null,
    size: null,
    width: null,
    height: null,
    dataUrl: null,
    local: false,
    openable: false,
    reason: 'Preview mode has no files to show.',
  }),
};

function accountPool(agentId: unknown) {
  const agent = state.config.agents.find((a) => a.id === agentId) ?? state.config.agents[0];
  const id = agent?.id ?? 'agent-alpha';
  let pool = state.accountPools.get(id);
  if (!pool) {
    const host = state.config.hosts.find((h) => h.id === agent?.hostId);
    pool = previewAccountPool(id, host?.name ?? 'Local Gateway');
    state.accountPools.set(id, pool);
  }
  return pool;
}

function poolProvider(agentId: unknown, provider: unknown) {
  const found = accountPool(agentId).providers.find((p) => p.provider === provider);
  if (!found) throw new Error('Preview mode: this provider has no sample accounts.');
  return found;
}

function sandboxesChanged(list: SandboxConfig[]): SandboxConfig[] {
  state.config.sandboxes = list;
  emit('iris://sandboxes-changed', clone(list));
  return clone(list);
}

const reportedMissing = new Set<string>();

/** Commands that have a sample answer. */
export function previewCommandNames(): string[] {
  return Object.keys(handlers);
}

/**
 * Answer one command from the sample data. Rejects like a backend would: with a readable
 * message, for an unknown session as well as for a command Preview mode cannot stand in for.
 */
export async function handlePreviewCommand(cmd: string, args: Args): Promise<unknown> {
  const handler = handlers[cmd];
  if (!handler) {
    if (!reportedMissing.has(cmd)) {
      reportedMissing.add(cmd);
      // For whoever is working on the UI: this part of it has nothing to show in Preview mode.
      console.info(`[Iris preview] no sample data for '${cmd}'`);
    }
    unavailable(cmd);
  }
  return handler(args);
}
