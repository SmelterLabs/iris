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
  /** Turns running on the model an unload would stop; 0 for a load or swap, which is refused instead. */
  activeTurns?: number;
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
  | { action: 'apply'; binding: ModelBinding; unload: boolean; token: string; allowConflict: boolean; allowActiveTurns?: boolean };

export function localModelRuntime(agentId: string, request: Extract<Request, { action: 'list' | 'save' }>): Promise<LocalModelList>;
export function localModelRuntime(agentId: string, request: Extract<Request, { action: 'plan' }>): Promise<LocalModelPlan>;
export function localModelRuntime(agentId: string, request: Extract<Request, { action: 'apply' }>): Promise<{ ready: boolean }>;
export function localModelRuntime(agentId: string, request: Request): Promise<unknown> {
  return invokeCommand('local_model_runtime', { agentId, request });
}

/**
 * The one path every surface takes to load, swap or unload a managed model: `planLocalModel`,
 * the confirmation in `LocalModelConfirm.svelte` (worded by `localModelConfirmText`), then
 * `applyLocalModel`. The model picker and the GPU panel both use it, so they cannot drift.
 */
export const LOCAL_MODEL_CHECKING = 'Checking model and conflicts…';

/** A verified running model with a stop command: the only rows that are given an Unload control. */
export function canUnload(entry: LocalModelEntry): boolean {
  return !entry.stale && entry.status === 'Ready' && entry.settings.stop !== null;
}

export function planLocalModel(entry: LocalModelEntry, unload: boolean): Promise<LocalModelPlan> {
  return localModelRuntime(entry.agentId, { action: 'plan', binding: entry.binding, unload });
}

/** Carries out a plan the user confirmed. Confirming is also the consent a plan with a port conflict or with chats mid-turn needs. */
export function applyLocalModel(entry: LocalModelEntry, plan: LocalModelPlan): Promise<{ ready: boolean }> {
  return localModelRuntime(entry.agentId, {
    action: 'apply', binding: entry.binding, unload: plan.unload, token: plan.token,
    allowConflict: plan.conflictPort !== null,
    ...((plan.activeTurns ?? 0) > 0 ? { allowActiveTurns: true } : {}),
  });
}

/** The words of the confirmation step, for every surface that shows one. */
export function localModelConfirmText(plan: LocalModelPlan): { title: string; verb: string; confirm: string; conflict: string | null; activeTurns: string | null } {
  const swapping = plan.currentModel !== null;
  const turns = plan.unload ? (plan.activeTurns ?? 0) : 0;
  return {
    title: plan.unload ? 'Unload model?' : swapping ? 'Swap models?' : 'Load & Switch?',
    verb: plan.unload ? 'Unload' : 'Load and select',
    confirm: plan.conflictPort !== null ? 'Load Anyway' : plan.unload ? 'Unload' : swapping ? 'Swap' : 'Load & Switch',
    conflict: plan.conflictPort !== null
      ? `Another app is listening on TCP port ${plan.conflictPort}. Loading may exceed available GPU memory.` : null,
    activeTurns: turns === 1 ? '1 chat is using this model right now. Unloading will interrupt its turn.'
      : turns > 1 ? `${turns} chats are using this model right now. Unloading will interrupt their turns.` : null,
  };
}

/**
 * The managed models verified as loaded for the profiles of one host. Profiles that save the
 * same server and model name one running model: it is listed once, under `preferredAgentId`'s
 * entry when it has one, else under an entry that can stop it. A profile whose list cannot be
 * read (no desktop runtime, an operation in progress, a gateway that is down) contributes nothing.
 */
export async function listLoadedModels(agentIds: readonly string[], preferredAgentId: string | null = null): Promise<LocalModelEntry[]> {
  const lists = await Promise.all(agentIds.map(async (agentId) => {
    try {
      // The first read touches no server; only profiles with saved commands are probed.
      const saved = await localModelRuntime(agentId, { action: 'list' });
      if (!saved.available || !saved.entries.some((entry) => !entry.stale)) return [];
      const probed = await localModelRuntime(agentId, { action: 'list', probe: true });
      return probed.available ? probed.entries.filter((entry) => !entry.stale && entry.status === 'Ready') : [];
    } catch { return []; }
  }));
  const rank = (entry: LocalModelEntry) => (entry.agentId === preferredAgentId ? 0 : 2) + (entry.settings.stop ? 0 : 1);
  const byServer = new Map<string, LocalModelEntry>();
  for (const entry of lists.flat()) {
    const key = `${entry.binding.apiUrl}\n${entry.binding.model}`;
    const held = byServer.get(key);
    if (!held || rank(entry) < rank(held)) byServer.set(key, entry);
  }
  return [...byServer.values()];
}
