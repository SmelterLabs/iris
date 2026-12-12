import {
  applicableChain,
  chainsEqual,
  findAgentOverride,
  gatewayChainFor,
  type AgentRef,
  type ModelSource,
} from '../../agentModels';
import { modelDisplayName } from '../../modelDisplay';
import type { AgentSettings, FavoriteModel, GatewayFallbackChain, ModelOptionsResponse } from '../../types';

/** Only a successful bridge response, including a read-only one, establishes a list. */
export interface HostChainView {
  status: 'loading' | 'ready' | 'absent' | 'unavailable';
  chain: FavoriteModel[];
  writable: boolean;
  pushing: boolean;
  pushError: string | null;
}

export const UNKNOWN_HOST_CHAIN: HostChainView = {
  status: 'loading',
  chain: [],
  writable: false,
  pushing: false,
  pushError: null,
};

export function hostResult(answer: GatewayFallbackChain): HostChainView {
  return answer.bridgeAvailable
    ? { ...UNKNOWN_HOST_CHAIN, status: 'ready', chain: answer.chain, writable: answer.writable }
    : { ...UNKNOWN_HOST_CHAIN, status: 'absent' };
}

/** Compare in order. A matching prefix of a longer host list is never a match. */
export function chainSource(
  settings: AgentSettings,
  agent: AgentRef,
  options: ModelOptionsResponse | null,
  host: HostChainView,
): ModelSource | null {
  if (host.status !== 'ready') return null;
  const filtered = gatewayChainFor(settings, agent, options, host.chain);
  if (chainsEqual(host.chain, applicableChain(settings, agent)) ||
      (filtered && chainsEqual(host.chain, filtered))) {
    return findAgentOverride(settings, agent)?.fallbackModels ? 'agent' : 'global';
  }
  return 'host';
}

export function chainNames(chain: FavoriteModel[]): string {
  return chain.map(({ model, provider }) =>
    `${modelDisplayName(model, { provider })} (${provider})`,
  ).join(' → ');
}
