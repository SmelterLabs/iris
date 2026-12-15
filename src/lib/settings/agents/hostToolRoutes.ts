import {
  applicableComputerUse,
  computerUseRoutesEqual,
  DEFAULT_COMPUTER_USE_ROUTE,
  findAgentOverride,
  gatewayComputerUseFor,
  MAX_TOOL_ROUTE_SCOPES,
  type AgentRef,
  type ModelSource,
} from '../../agentModels';
import { modelDisplayName } from '../../modelDisplay';
import { effortText } from '../../reasoningEffort';
import type {
  AgentSettings,
  ComputerUseRouteConfig,
  GatewayComputerUseRoute,
  GatewayToolRoutes,
  ModelOptionsResponse,
  ToolRouteAvailableScopes,
} from '../../types';

const BUILTIN_TOOLSET_NAMES = new Set(['browser', 'computer_use']);

export const EMPTY_AVAILABLE_SCOPES: ToolRouteAvailableScopes = {
  toolsets: [],
  mcpServers: [],
};

/** Only a successful bridge response, including a read-only or unsupported one, establishes host state. */
export interface HostToolRoutesView {
  status: 'loading' | 'ready' | 'absent' | 'unavailable';
  supported: boolean;
  writable: boolean;
  route: ComputerUseRouteConfig | null;
  availableScopes: ToolRouteAvailableScopes;
  pushing: boolean;
  pushError: string | null;
}

export const UNKNOWN_HOST_TOOL_ROUTES: HostToolRoutesView = {
  status: 'loading',
  supported: false,
  writable: false,
  route: null,
  availableScopes: EMPTY_AVAILABLE_SCOPES,
  pushing: false,
  pushError: null,
};

/** Project a gateway profile's `name: computer_use` entry into Iris's normalized config shape. */
export function gatewayRouteToConfig(
  raw: GatewayComputerUseRoute | null | undefined,
): ComputerUseRouteConfig | null {
  if (!raw) return null;
  const model =
    raw.provider && raw.model ? { provider: raw.provider, model: raw.model } : null;
  const enabled = raw.enabled && model !== null;
  if (!enabled) return null;
  return {
    enabled: true,
    model,
    reasoningEffort: raw.reasoningEffort ?? null,
    includeBuiltinTools: raw.toolsets.some((t) => BUILTIN_TOOLSET_NAMES.has(t)),
    mcpServers: [...raw.mcpServers],
    extraTools: [...raw.tools],
    exitTools: [...raw.exitTools],
    activation: raw.minCalls <= 1 ? 'immediate' : 'second_call',
  };
}

export function hostToolRoutesResult(answer: GatewayToolRoutes): HostToolRoutesView {
  if (!answer.bridgeAvailable) {
    return { ...UNKNOWN_HOST_TOOL_ROUTES, status: 'absent' };
  }
  return {
    ...UNKNOWN_HOST_TOOL_ROUTES,
    status: 'ready',
    supported: Boolean(answer.supported),
    writable: Boolean(answer.writable),
    route: gatewayRouteToConfig(answer.computerUse),
    availableScopes: {
      toolsets: [...(answer.availableScopes?.toolsets ?? [])],
      mcpServers: [...(answer.availableScopes?.mcpServers ?? [])],
    },
  };
}

/**
 * Determine whether the host's live computer-use route matches the agent's own Iris override,
 * the global Iris setting, or has drifted directly on the host.
 */
export function computerUseSource(
  settings: AgentSettings,
  agent: AgentRef,
  options: ModelOptionsResponse | null,
  host: HostToolRoutesView,
): ModelSource | null {
  if (host.status !== 'ready') return null;
  const applicable = applicableComputerUse(settings, agent);
  const filtered = gatewayComputerUseFor(settings, agent, options, host.route);
  if (
    computerUseRoutesEqual(host.route, applicable) ||
    (filtered !== undefined && computerUseRoutesEqual(host.route, filtered))
  ) {
    return findAgentOverride(settings, agent)?.computerUse != null ? 'agent' : 'global';
  }
  return 'host';
}

export function computerUseSummary(cfg: ComputerUseRouteConfig | null | undefined): string {
  if (!cfg || !cfg.enabled || !cfg.model) {
    return 'Off — use default model';
  }
  const modelPart = `${modelDisplayName(cfg.model.model, { provider: cfg.model.provider })} (${cfg.model.provider})`;
  const effortPart = cfg.reasoningEffort ? ` · ${effortText(cfg.reasoningEffort).name}` : '';
  return `${modelPart}${effortPart}`;
}

export function parseCommaToolList(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed || trimmed.length > 200 || /[\u0000-\u001f\u007f]/.test(trimmed)) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
    if (out.length >= MAX_TOOL_ROUTE_SCOPES) break;
  }
  return out;
}

export function formatCommaToolList(items: readonly string[]): string {
  return items.join(', ');
}

export function effectiveComputerUseConfig(
  cfg: ComputerUseRouteConfig | null | undefined,
): ComputerUseRouteConfig {
  return cfg ?? DEFAULT_COMPUTER_USE_ROUTE;
}
