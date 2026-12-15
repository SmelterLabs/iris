import {
  applicableSubagentModel,
  EMPTY_SUBAGENT_MODEL,
  findAgentOverride,
  gatewaySubagentModelFor,
  subagentModelsEqual,
  type AgentRef,
  type ModelSource,
} from '../../agentModels';
import { modelDisplayName } from '../../modelDisplay';
import { effortText } from '../../reasoningEffort';
import type {
  AgentSettings,
  GatewayDelegationDefaults,
  ModelOptionsResponse,
  SubagentModelConfig,
} from '../../types';

/** Only a successful bridge response, including a read-only one, establishes host defaults. */
export interface HostDelegationView {
  status: 'loading' | 'ready' | 'absent' | 'unavailable';
  defaults: SubagentModelConfig;
  writable: boolean;
  /** True when the host configures a custom endpoint (model or base_url without a provider). */
  customEndpoint: boolean;
  pushing: boolean;
  pushError: string | null;
}

export const UNKNOWN_HOST_DELEGATION: HostDelegationView = {
  status: 'loading',
  defaults: EMPTY_SUBAGENT_MODEL,
  writable: false,
  customEndpoint: false,
  pushing: false,
  pushError: null,
};

export function hostDelegationResult(answer: GatewayDelegationDefaults): HostDelegationView {
  if (!answer.bridgeAvailable) {
    return { ...UNKNOWN_HOST_DELEGATION, status: 'absent' };
  }
  const model =
    answer.provider && answer.model
      ? { provider: answer.provider, model: answer.model }
      : null;
  return {
    ...UNKNOWN_HOST_DELEGATION,
    status: 'ready',
    defaults: {
      model,
      reasoningEffort: answer.reasoningEffort ?? null,
    },
    writable: answer.writable,
    customEndpoint: Boolean(answer.customEndpoint),
  };
}

/**
 * Determine whether the host's live delegation defaults match the agent's own Iris override,
 * the global Iris setting, or have drifted directly on the host.
 */
export function delegationSource(
  settings: AgentSettings,
  agent: AgentRef,
  options: ModelOptionsResponse | null,
  host: HostDelegationView,
): ModelSource | null {
  if (host.status !== 'ready') return null;
  if (host.customEndpoint) return 'host';
  const applicable = applicableSubagentModel(settings, agent);
  const filtered = gatewaySubagentModelFor(settings, agent, options, host.defaults);
  if (
    subagentModelsEqual(host.defaults, applicable) ||
    (filtered !== null && subagentModelsEqual(host.defaults, filtered))
  ) {
    return findAgentOverride(settings, agent)?.subagentModel != null ? 'agent' : 'global';
  }
  return 'host';
}

export function subagentSummary(cfg: SubagentModelConfig): string {
  const modelPart = cfg.model
    ? `${modelDisplayName(cfg.model.model, { provider: cfg.model.provider })} (${cfg.model.provider})`
    : 'Same as agent';
  const effortPart = cfg.reasoningEffort
    ? effortText(cfg.reasoningEffort).name
    : 'Inherit effort';
  return `${modelPart} · ${effortPart}`;
}
