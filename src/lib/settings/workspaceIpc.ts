/**
 * IPC for the "Hosts & gateways" and "Agents & projects" settings sections.
 *
 * Every change is saved by Rust at once and answered with the new workspace snapshot. Access
 * tokens only travel from the webview to Rust; nothing here ever returns one.
 */
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { IrisConfig } from '../types';
import type {
  AgentInput,
  ConnectionTestResult,
  HostInput,
  ProfileSuggestions,
  ProjectInput,
  WorkspaceSnapshot,
} from './workspace';

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

const NEEDS_APP = 'Changing hosts, agents and projects needs the Iris desktop app.';

function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauriRuntime()) return Promise.reject({ message: NEEDS_APP, fields: [] });
  return invoke<T>(command, args);
}

export function getWorkspace(): Promise<WorkspaceSnapshot> {
  if (!isTauriRuntime()) return Promise.resolve({ hosts: [], agents: [], projects: [] });
  return invoke<WorkspaceSnapshot>('settings_get_workspace');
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

export function setHostToken(hostId: string, token: string): Promise<WorkspaceSnapshot> {
  return call('settings_set_host_token', { hostId, token });
}

export function clearHostToken(hostId: string): Promise<WorkspaceSnapshot> {
  return call('settings_clear_host_token', { hostId });
}

/**
 * Check an address before saving. With no token entered, the token already stored for
 * `hostId` is used by Rust.
 */
export function testHostConnection(
  baseUrl: string,
  token: string | null,
  hostId: string | null,
): Promise<ConnectionTestResult> {
  return call('settings_test_host_connection', { baseUrl, token, hostId });
}

export function listHostProfiles(hostId: string): Promise<ProfileSuggestions> {
  if (!isTauriRuntime()) return Promise.resolve({ profiles: [], source: 'none' });
  return invoke<ProfileSuggestions>('settings_list_host_profiles', { hostId });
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

/**
 * Called with the complete new configuration after every hosts, agents or projects change, so
 * the rest of the app (sidebar, the chat's agent and folder controls, header status pills) can follow at once.
 */
export async function listenConfigChanged(
  handler: (config: IrisConfig) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<IrisConfig>('iris://config-changed', (event) => handler(event.payload));
}
