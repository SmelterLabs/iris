/**
 * Entry of the settings sections check (`/dev-checks/settings-sections.html` under
 * `pnpm run dev`). Not imported by the app, so it is not part of the production bundle.
 *
 * It mounts the real "New session defaults", "Agents" and "Keyboard shortcuts" sections over
 * an invented roster, and answers their backend calls from fixtures. One agent's gateway is
 * unreachable, to show how the sections degrade.
 */
import { mount } from 'svelte';
import '../app.css';
import type { ComputerUseRouteConfig, GatewayToolRoutes, SubagentModelConfig } from '../lib/types';
import { parseReasoningEffort } from '../lib/reasoningEffort';
import SettingsSectionsCheck from './SettingsSectionsCheck.svelte';
import { CHECK_MODEL_OPTIONS, CHECK_TOOL_ROUTES } from './settingsSectionsFixtures';

let hostChain = [{ provider: 'provider-beta', model: 'beta-two' }];
const hostDelegations: Record<string, SubagentModelConfig> = {
  'agent-alpha': { model: { provider: 'provider-alpha', model: 'alpha-small' }, reasoningEffort: 'low' },
};
const hostToolRoutes: Record<string, GatewayToolRoutes> = JSON.parse(
  JSON.stringify(CHECK_TOOL_ROUTES),
);
// `?routes=0`: no host supports the computer-use model, as with a released Hermes version.
if (new URLSearchParams(window.location.search).get('routes') === '0') {
  for (const routes of Object.values(hostToolRoutes)) {
    routes.supported = false;
    routes.computerUse = null;
  }
}

const fakeBackend = {
  invoke: async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (command === 'get_agent_models_bundle') {
      const ids = Array.isArray(args?.agentIds) ? args.agentIds.map(String) : [];
      const catalogs: unknown[] = [];
      const agents = await Promise.all(
        ids.map(async (agentId) => {
          let modelOptionsIndex: number | null = null;
          let modelOptionsError: string | null = null;
          try {
            const opts = await fakeBackend.invoke('get_model_options', { agentId });
            catalogs.push(opts);
            modelOptionsIndex = catalogs.length - 1;
          } catch (err) {
            modelOptionsError = err instanceof Error ? err.message : String(err);
          }
          const [fallbackChain, delegationDefaults, toolRoutes, delegationRouting] = await Promise.all([
            fakeBackend.invoke('get_agent_fallback_chain', { agentId }).catch(() => null),
            fakeBackend.invoke('get_agent_delegation_defaults', { agentId }).catch(() => null),
            fakeBackend.invoke('get_agent_tool_routes', { agentId }).catch(() => null),
            fakeBackend.invoke('get_delegation_routing', { agentId }).catch(() => null),
          ]);
          return {
            agentId,
            modelOptionsIndex,
            modelOptionsError,
            fallbackChain,
            delegationDefaults,
            toolRoutes,
            delegationRouting,
          };
        }),
      );
      return { catalogs, agents };
    }
    if (command === 'get_model_options') {
      const options = CHECK_MODEL_OPTIONS[String(args?.agentId)];
      if (!options) throw new Error('Gateway is offline.');
      return options;
    }
    if (command === 'save_new_session_defaults') return args?.defaults;
    if (command === 'save_agent_settings') return args?.settings;
    if (command === 'get_hosts_health') return [];
    // `agent-alpha` has the bridge plugin and a chain set up on the host; `agent-beta` has
    // no plugin and keeps its own configuration.
    if (command === 'get_agent_fallback_chain' || command === 'set_agent_fallback_chain') {
      const agentId = String(args?.agentId);
      if (agentId === 'agent-beta') return { bridgeAvailable: false, writable: false, chain: [] };
      if (!CHECK_MODEL_OPTIONS[agentId]) throw new Error('Gateway is offline.');
      if (command === 'set_agent_fallback_chain') hostChain = args?.chain as typeof hostChain;
      return { bridgeAvailable: true, writable: true, chain: hostChain };
    }
    if (command === 'get_agent_delegation_defaults' || command === 'set_agent_delegation_defaults') {
      const agentId = String(args?.agentId);
      if (!CHECK_MODEL_OPTIONS[agentId]) throw new Error('Gateway is offline.');
      if (agentId === 'agent-beta') {
        return {
          bridgeAvailable: false,
          writable: false,
          customEndpoint: false,
          provider: null,
          model: null,
          reasoningEffort: null,
        };
      }
      if (command === 'set_agent_delegation_defaults') {
        hostDelegations[agentId] = args?.defaults as SubagentModelConfig;
      }
      const cur = hostDelegations[agentId] ?? { model: null, reasoningEffort: null };
      return {
        bridgeAvailable: true,
        writable: true,
        customEndpoint: false,
        provider: cur.model?.provider ?? null,
        model: cur.model?.model ?? null,
        reasoningEffort: cur.reasoningEffort ?? null,
      };
    }
    if (command === 'get_agent_tool_routes' || command === 'set_agent_tool_routes') {
      const agentId = String(args?.agentId);
      if (!CHECK_MODEL_OPTIONS[agentId]) throw new Error('Gateway is offline.');
      const cur = hostToolRoutes[agentId] ?? {
        bridgeAvailable: false,
        supported: false,
        writable: false,
        computerUse: null,
        availableScopes: { toolsets: [], mcpServers: [] },
      };
      if (command === 'set_agent_tool_routes') {
        const raw = args?.computerUse as ComputerUseRouteConfig | null | undefined;
        cur.computerUse =
          raw && raw.enabled && raw.model
            ? {
                enabled: true,
                provider: raw.model.provider,
                model: raw.model.model,
                reasoningEffort: parseReasoningEffort(raw.reasoningEffort) ?? null,
                toolsets: raw.includeBuiltinTools ? ['browser', 'computer_use'] : [],
                mcpServers: [...raw.mcpServers],
                tools: [...raw.extraTools],
                exitTools: [...raw.exitTools],
                minCalls: raw.activation === 'immediate' ? 1 : 2,
                exitAfterNonMatchingRounds: 3,
              }
            : null;
        hostToolRoutes[agentId] = cur;
      }
      return JSON.parse(JSON.stringify(cur));
    }
    if (command === 'get_delegation_routing') {
      return {
        supported: false,
        configured: 'default',
        blockedReason: null,
        backends: [],
        modelMapOptions: [],
      };
    }
    if (command === 'save_ui_preferences') return args?.ui;
    if (command === 'inspect_folder') {
      return {
        status: 'ok',
        message: null,
        path: String(args?.path ?? ''),
        git: { isRepo: true, isRoot: true, branch: 'main' },
      };
    }
    return null;
  },
};
(window as unknown as { __TAURI_INTERNALS__: typeof fakeBackend }).__TAURI_INTERNALS__ = fakeBackend;

const target = document.getElementById('app');
if (!target) {
  throw new Error('Root #app mount element not found');
}

mount(SettingsSectionsCheck, { target });
