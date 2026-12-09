/**
 * Bring a gateway's own fallback setting in line with what Iris resolved for an agent.
 *
 * The decision is `planFallbackSync` in `agentSettings.ts`; this module only talks to the
 * gateway. It is the one place that writes a fallback model, used by the Agent settings
 * section and by the first message of a new session.
 */
import { planFallbackSync, resolveAgentFallback, type FallbackLeaveReason } from './agentSettings';
import { getAgentFallback, setAgentFallback } from './ipc';
import type {
  AgentConfig,
  AgentFallbackState,
  AgentSettings,
  ModelOptionsResponse,
} from './types';

/** `applied`: the gateway was just changed. `failed`: it could not be read or written. */
export type FallbackSyncStatus = FallbackLeaveReason | 'applied' | 'failed';

export interface FallbackSyncResult {
  status: FallbackSyncStatus;
  /** The gateway's chain after the sync; null when it could not be read. */
  gateway: AgentFallbackState | null;
  error: string | null;
}

/** True when the gateway is known to hold the fallback Iris resolved. */
export function gatewayHoldsFallback(status: FallbackSyncStatus | undefined): boolean {
  return status === 'applied' || status === 'in-sync';
}

export async function syncAgentFallback(input: {
  settings: AgentSettings;
  agent: Pick<AgentConfig, 'id' | 'hostId'>;
  options: ModelOptionsResponse | null;
  /** The gateway's chain when the caller has just read it; read here otherwise. */
  gateway?: AgentFallbackState | null;
}): Promise<FallbackSyncResult> {
  const { settings, agent, options } = input;
  let gateway = input.gateway ?? null;
  try {
    gateway ??= await getAgentFallback(agent.id);
    const plan = planFallbackSync(resolveAgentFallback(settings, agent, options, gateway), gateway);
    if (plan.action === 'leave') return { status: plan.reason, gateway, error: null };
    gateway = await setAgentFallback(agent.id, plan.choice);
    return { status: 'applied', gateway, error: null };
  } catch (err) {
    return { status: 'failed', gateway, error: err instanceof Error ? err.message : String(err) };
  }
}
