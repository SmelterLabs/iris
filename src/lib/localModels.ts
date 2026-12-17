import { invokeCommand } from './transport';
import type { CustomEndpoint, ModelProviderOption } from './types';

export interface ModelBinding { endpointId: string; apiUrl: string; model: string }
export interface LocalProgram { executable: string; args: string[] }
export interface LocalModelSettings {
  start: LocalProgram | null;
  stop: LocalProgram | null;
  group: string;
  conflictPort: number | null;
}
export interface LocalModelEntry { agentId: string; binding: ModelBinding; settings: LocalModelSettings; stale?: boolean; status?: 'Ready' | 'Stopped' | 'Unverified' }
export interface LocalModelList { available: boolean; entries: LocalModelEntry[] }
export interface LocalModelPlan {
  token: string;
  currentModel: string | null;
  requestedModel: string;
  conflictPort: number | null;
  unload: boolean;
  ready: boolean;
}
export interface LocalModelProgress { agentId: string; endpointId: string; phase: 'Unloading' | 'Starting' }

export function bindingFor(endpoint: CustomEndpoint): ModelBinding {
  return { endpointId: endpoint.id, apiUrl: endpoint.apiUrl, model: endpoint.model };
}

export function matchesBinding(a: ModelBinding, b: ModelBinding): boolean {
  return a.endpointId === b.endpointId && a.apiUrl === b.apiUrl && a.model === b.model;
}

export function managedModel(entries: LocalModelEntry[], agentId: string, provider: ModelProviderOption | undefined, model: string): LocalModelEntry | undefined {
  if (!provider?.isUserDefined || !provider.endpointAgentIds?.includes(agentId)) return undefined;
  const matches = entries.filter(({ binding, agentId: agent, stale }) => !stale && agent === agentId &&
    provider.apiUrl === binding.apiUrl && model === binding.model &&
    (provider.slug === binding.endpointId || provider.aliases?.includes(binding.endpointId)));
  return matches.length === 1 ? matches[0] : undefined;
}

type Request = { action: 'list'; probe?: boolean }
  | { action: 'save'; binding: ModelBinding; settings: LocalModelSettings | null }
  | { action: 'plan'; binding: ModelBinding; unload: boolean }
  | { action: 'apply'; binding: ModelBinding; unload: boolean; token: string; allowConflict: boolean };

export function localModelRuntime(agentId: string, request: Extract<Request, { action: 'list' | 'save' }>): Promise<LocalModelList>;
export function localModelRuntime(agentId: string, request: Extract<Request, { action: 'plan' }>): Promise<LocalModelPlan>;
export function localModelRuntime(agentId: string, request: Extract<Request, { action: 'apply' }>): Promise<{ ready: boolean }>;
export function localModelRuntime(agentId: string, request: Request): Promise<unknown> {
  return invokeCommand('local_model_runtime', { agentId, request });
}
