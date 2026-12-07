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
}

export interface SessionGroup {
  key: string;
  label: string;
  sessions: SessionSummary[];
}
