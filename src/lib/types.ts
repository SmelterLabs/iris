export type GroupByDial = 'project' | 'agent' | 'updated' | 'status' | 'none';
export type OrderByDial = 'updated' | 'created' | 'status' | 'agent' | 'project' | 'title';
export type OrderDirection = 'asc' | 'desc';
export type SessionDensity = 'compact' | 'comfortable';
export type SessionStatus = 'needs_approval' | 'running' | 'idle' | 'error' | 'archived';

export interface HostConfig {
  id: string;
  name: string;
  baseUrl: string;
  secretRef: string;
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
}

export interface UiPreferences {
  groupBy: GroupByDial;
  orderBy: OrderByDial;
  orderDirection: OrderDirection;
  density: SessionDensity;
}

export interface IrisConfig {
  version: number;
  hosts: HostConfig[];
  agents: AgentConfig[];
  projects: ProjectConfig[];
  ui: UiPreferences;
}

export interface AppBootstrap {
  appVersion: string;
  configPath: string;
  config: IrisConfig;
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
  cwd: string | null;
  gitBranch: string | null;
  model: string | null;
  provider: string | null;
  status: SessionStatus;
  pinned: boolean;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  source?: string | null;
}

export interface AgentFetchError {
  hostId: string;
  agentId: string;
  agentName: string;
  message: string;
}

export interface AllSessionsResponse {
  sessions: SessionSummary[];
  errors: AgentFetchError[];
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

export interface ModelProviderOption {
  slug: string;
  name: string;
  isCurrent: boolean;
  isUserDefined: boolean;
  authenticated: boolean | null;
  models: string[];
  featuredModels: string[];
}

export interface ModelOptionsResponse {
  model: string | null;
  provider: string | null;
  providers: ModelProviderOption[];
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
  enabled: boolean;
  state: string | null;
  model: string | null;
  provider: string | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  pausedReason: string | null;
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
}
