/**
 * IPC wrappers for Hermes delegation routing (`GET /api/delegation/routing` and
 * `PUT /api/delegation/backend`).
 */

import { hasBackendRuntime, invokeCommand } from './transport';
import type { DelegationRoutingResponse } from './types';

export const EMPTY_DELEGATION_ROUTING: DelegationRoutingResponse = {
  supported: false,
  configured: 'default',
  blockedReason: null,
  backends: [],
  modelMapOptions: [],
};

/** Read the active delegation routing backend and registered backends for an agent. */
export async function getDelegationRouting(
  agentId: string,
): Promise<DelegationRoutingResponse> {
  if (!hasBackendRuntime()) return { ...EMPTY_DELEGATION_ROUTING };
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
