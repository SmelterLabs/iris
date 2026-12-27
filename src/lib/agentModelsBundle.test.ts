import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelOptionsResponse } from './types';

const transport = vi.hoisted(() => ({
  invokeCommand: vi.fn(),
  isTauriRuntime: vi.fn(() => true),
  hasBackendRuntime: vi.fn(() => true),
  getConnectionStatus: vi.fn(),
  onConnectionStatus: vi.fn(),
  onAppEvent: vi.fn(),
  isWebAuthRequired: vi.fn(() => false),
  onWebAuthRequired: vi.fn(),
  notifyWebAuthRequired: vi.fn(),
}));
vi.mock('./transport', () => transport);

import { getAgentModelsBundle } from './ipc';

const SHARED_CATALOG: ModelOptionsResponse = {
  model: 'alpha-small',
  provider: 'provider-alpha',
  providers: [
    {
      slug: 'provider-alpha',
      name: 'Provider Alpha',
      isCurrent: true,
      isUserDefined: false,
      authenticated: true,
      models: ['alpha-small', 'alpha-large'],
      featuredModels: ['alpha-small'],
      totalModels: 2,
    },
  ],
};

const CUSTOM_CATALOG: ModelOptionsResponse = {
  model: 'custom-one',
  provider: 'custom:local',
  providers: [
    {
      slug: 'custom:local',
      name: 'Custom Local',
      isCurrent: true,
      isUserDefined: true,
      authenticated: true,
      models: ['custom-one'],
      featuredModels: ['custom-one'],
      totalModels: 1,
    },
  ],
};

describe('getAgentModelsBundle', () => {
  beforeEach(() => {
    transport.invokeCommand.mockReset();
  });

  it('hydrates shared catalogs by reference and tags user-defined endpoints per agent without mutation', async () => {
    transport.invokeCommand.mockResolvedValueOnce({
      catalogs: [SHARED_CATALOG, CUSTOM_CATALOG],
      agents: [
        { agentId: 'agent-1', modelOptionsIndex: 0 },
        { agentId: 'agent-2', modelOptionsIndex: 0 },
        { agentId: 'agent-3', modelOptionsIndex: 1 },
        { agentId: 'agent-4', modelOptionsIndex: 1 },
        { agentId: 'agent-offline', modelOptionsError: 'Gateway is offline.' },
      ],
    });

    const items = await getAgentModelsBundle([
      'agent-1',
      'agent-2',
      'agent-3',
      'agent-4',
      'agent-offline',
    ]);

    expect(transport.invokeCommand).toHaveBeenCalledTimes(1);
    expect(transport.invokeCommand).toHaveBeenCalledWith('get_agent_models_bundle', {
      agentIds: ['agent-1', 'agent-2', 'agent-3', 'agent-4', 'agent-offline'],
    });
    // Non-custom catalogs share the same object reference so mergeModelOptions skips repeats.
    expect(items[0].modelOptions).toBe(items[1].modelOptions);
    // Custom-endpoint providers are tagged with their own agentId without mutating the shared catalog.
    expect(items[2].modelOptions?.providers[0].endpointAgentIds).toEqual(['agent-3']);
    expect(items[3].modelOptions?.providers[0].endpointAgentIds).toEqual(['agent-4']);
    expect(CUSTOM_CATALOG.providers[0].endpointAgentIds).toBeUndefined();
    expect(items[4].modelOptions).toBeNull();
    expect(items[4].modelOptionsError).toBe('Gateway is offline.');
  });

  it.each([
    "unknown command 'get_agent_models_bundle'",
    'Command get_agent_models_bundle not found',
  ])('falls back to the five per-agent commands on older backends (%s)', async (errorText) => {
    transport.invokeCommand.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'get_agent_models_bundle') throw new Error(errorText);
      if (cmd === 'get_model_options') return SHARED_CATALOG;
      if (cmd === 'get_agent_fallback_chain') {
        return { bridgeAvailable: true, writable: true, chain: [] };
      }
      if (cmd === 'get_agent_delegation_defaults') {
        return { bridgeAvailable: false, writable: false, provider: null, model: null, reasoningEffort: null };
      }
      if (cmd === 'get_agent_tool_routes') {
        return {
          bridgeAvailable: false,
          supported: false,
          writable: false,
          computerUse: null,
          availableScopes: { toolsets: [], mcpServers: [] },
        };
      }
      if (cmd === 'get_delegation_routing') {
        return { supported: false, configured: 'default', blockedReason: null, backends: [], modelMapOptions: [] };
      }
      throw new Error(`unexpected ${cmd} for ${String(args?.agentId)}`);
    });

    const items = await getAgentModelsBundle(['agent-a']);
    expect(items).toHaveLength(1);
    expect(items[0].agentId).toBe('agent-a');
    expect(items[0].modelOptions).toEqual(SHARED_CATALOG);
    expect(items[0].fallbackChain?.bridgeAvailable).toBe(true);
    expect(items[0].delegationRouting?.configured).toBe('default');
  });

  it('rethrows transport errors rather than silently falling back', async () => {
    transport.invokeCommand.mockRejectedValueOnce(new Error('Network timeout'));
    await expect(getAgentModelsBundle(['agent-a'])).rejects.toThrow('Network timeout');
    expect(transport.invokeCommand).toHaveBeenCalledTimes(1);
  });
});
