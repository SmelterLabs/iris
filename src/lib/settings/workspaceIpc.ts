/**
 * IPC for the "Hosts & gateways" and "Agents & projects" settings sections.
 *
 * Every change is saved by Rust at once and answered with the new workspace snapshot. Access
 * tokens only travel from the webview to Rust; nothing here ever returns one.
 */
import {
  hasBackendRuntime,
  invokeCommand,
  listenEvent,
  readCommandError,
  type TransportUnlistenFn as UnlistenFn,
} from '../transport';
import type { HiddenProject, IrisConfig, SessionConnectionMode } from '../types';
import type {
  AgentInput,
  ConnectionTestResult,
  HostInput,
  ProfileSuggestions,
  ProjectInput,
  WorkspaceSnapshot,
} from './workspace';

const NEEDS_APP = 'Changing hosts, agents and projects needs the Iris desktop app.';

function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!hasBackendRuntime()) return Promise.reject({ message: NEEDS_APP, fields: [] });
  return invokeCommand<T>(command, args).catch((err: unknown) => {
    throw readCommandError(err);
  });
}

export function getWorkspace(): Promise<WorkspaceSnapshot> {
  if (!hasBackendRuntime()) return Promise.resolve({ hosts: [], agents: [], projects: [] });
  return call('settings_get_workspace');
}

export function createHost(input: HostInput, token: string | null): Promise<WorkspaceSnapshot> {
  return call('settings_create_host', { input, token });
}

export function updateHost(hostId: string, input: HostInput): Promise<WorkspaceSnapshot> {
  return call('settings_update_host', { hostId, input });
}

export function removeHost(
  hostId: string,
  agents: 'remove' | 'reassign' | null,
  reassignTo: string | null,
): Promise<WorkspaceSnapshot> {
  return call('settings_remove_host', { hostId, agents, reassignTo });
}

/** `baseUrl` is the address the token was typed for; Rust refuses it when the host has moved. */
export function setHostToken(
  hostId: string,
  token: string,
  baseUrl: string,
): Promise<WorkspaceSnapshot> {
  return call('settings_set_host_token', { hostId, token, baseUrl });
}

export function clearHostToken(hostId: string): Promise<WorkspaceSnapshot> {
  return call('settings_clear_host_token', { hostId });
}

/**
 * Check a gateway connection before saving, honoring the selected transport mode (`auto` ->
 * Native on loopback addresses, `api` or remote -> HTTP API). With no token entered in HTTP
 * mode, Rust uses the token stored for `hostId`, but only at the address that host is saved with.
 */
export function testHostConnection(
  baseUrl: string,
  token: string | null,
  hostId: string | null,
  options?: {
    sessionConnection?: SessionConnectionMode | null;
    hermesHome?: string | null;
  },
): Promise<ConnectionTestResult> {
  return call('settings_test_host_connection', {
    baseUrl,
    token,
    hostId,
    sessionConnection: options?.sessionConnection ?? null,
    hermesHome: options?.hermesHome ?? null,
  });
}

export function listHostProfiles(hostId: string): Promise<ProfileSuggestions> {
  if (!hasBackendRuntime()) return Promise.resolve({ profiles: [], source: 'none' });
  return call('settings_list_host_profiles', { hostId });
}

export function createAgent(input: AgentInput): Promise<WorkspaceSnapshot> {
  return call('settings_create_agent', { input });
}

export function updateAgent(agentId: string, input: AgentInput): Promise<WorkspaceSnapshot> {
  return call('settings_update_agent', { agentId, input });
}

export function removeAgent(agentId: string): Promise<WorkspaceSnapshot> {
  return call('settings_remove_agent', { agentId });
}

export function createProject(input: ProjectInput): Promise<WorkspaceSnapshot> {
  return call('settings_create_project', { input });
}

export function updateProject(projectId: string, input: ProjectInput): Promise<WorkspaceSnapshot> {
  return call('settings_update_project', { projectId, input });
}

/** `reassignTo` is the project agents should use as their default instead; null clears it. */
export function removeProject(
  projectId: string,
  reassignTo: string | null,
): Promise<WorkspaceSnapshot> {
  return call('settings_remove_project', { projectId, reassignTo });
}

/** Take folders known only from their sessions out of the project-grouped sidebar list. */
export function hideProjects(folders: HiddenProject[]): Promise<WorkspaceSnapshot> {
  return call('settings_hide_projects', { folders });
}

/** Bring a hidden folder back; a removed project is configured again. */
export function restoreProject(entry: HiddenProject): Promise<WorkspaceSnapshot> {
  return call('settings_restore_project', { path: entry.path, hostId: entry.hostId ?? null });
}

/**
 * Called with the complete new configuration after every hosts, agents or projects change, so
 * the rest of the app (sidebar, the chat's agent and folder controls, header status pills) can follow at once.
 */
export async function listenConfigChanged(
  handler: (config: IrisConfig) => void,
): Promise<UnlistenFn> {
  if (!hasBackendRuntime()) return () => {};
  return listenEvent<IrisConfig>('iris://config-changed', (event) => handler(event.payload));
}
