import { describe, expect, it } from 'vitest';
import {
  agentsWithChangedComputerUse,
  computerUseRoutesEqual,
  DEFAULT_COMPUTER_USE_ROUTE,
  EMPTY_AGENT_SETTINGS,
  gatewayComputerUseFor,
  parseAgentSettings,
  setAgentComputerUse,
  setGlobalComputerUse,
} from '../../agentModels';
import type { ComputerUseRouteConfig, ModelOptionsResponse } from '../../types';
import {
  computerUseSource,
  computerUseSummary,
  formatCommaToolList,
  gatewayRouteToConfig,
  hostToolRoutesResult,
  parseCommaToolList,
  UNKNOWN_HOST_TOOL_ROUTES,
} from './hostToolRoutes';

const LOCAL_OPTIONS: ModelOptionsResponse = {
  model: 'alpha-small',
  provider: 'provider-alpha',
  providers: [
    {
      slug: 'provider-alpha',
      name: 'Provider Alpha',
      isCurrent: true,
      isUserDefined: false,
      authenticated: true,
      models: ['alpha-large', 'alpha-small'],
      featuredModels: [],
    },
    {
      slug: 'provider-beta',
      name: 'Provider Beta',
      isCurrent: false,
      isUserDefined: false,
      authenticated: true,
      models: ['beta-one', 'beta-two'],
      featuredModels: [],
    },
  ],
};

const ALPHA = { id: 'agent-alpha', hostId: 'host-local' };
const BETA = { id: 'agent-beta', hostId: 'host-remote' };
const BETA_ONE = { provider: 'provider-beta', model: 'beta-one' };
const GAMMA_ONE = { provider: 'provider-gamma', model: 'gamma-one' };

const ENABLED_ROUTE: ComputerUseRouteConfig = {
  enabled: true,
  model: BETA_ONE,
  reasoningEffort: 'medium',
  includeBuiltinTools: true,
  mcpServers: ['browser-tools'],
  extraTools: ['capture_viewport'],
  exitTools: ['release_desktop'],
  activation: 'second_call',
};

describe('hostToolRoutes & computer-use config helpers', () => {
  it('maps bridge absence, unsupported Hermes, and ready tool_routes responses cleanly', () => {
    expect(
      hostToolRoutesResult({
        bridgeAvailable: false,
        supported: false,
        writable: false,
        computerUse: null,
        availableScopes: { toolsets: [], mcpServers: [] },
      }).status,
    ).toBe('absent');

    const ready = hostToolRoutesResult({
      bridgeAvailable: true,
      supported: true,
      writable: true,
      computerUse: {
        enabled: true,
        provider: 'provider-beta',
        model: 'beta-one',
        reasoningEffort: 'medium',
        toolsets: ['browser', 'computer_use'],
        mcpServers: ['browser-tools'],
        tools: ['capture_viewport'],
        exitTools: ['release_desktop'],
        minCalls: 2,
        exitAfterNonMatchingRounds: 3,
      },
      availableScopes: {
        toolsets: [{ name: 'browser', enabled: true }],
        mcpServers: [{ name: 'browser-tools', enabled: true }],
      },
    });
    expect(ready).toMatchObject({
      status: 'ready',
      supported: true,
      writable: true,
      route: ENABLED_ROUTE,
    });
    expect(ready.availableScopes.mcpServers).toEqual([{ name: 'browser-tools', enabled: true }]);

    // minCalls === 1 maps to immediate activation; empty toolsets maps to includeBuiltinTools: false.
    expect(
      gatewayRouteToConfig({
        enabled: true,
        provider: 'provider-beta',
        model: 'beta-one',
        reasoningEffort: null,
        toolsets: [],
        mcpServers: [],
        tools: [],
        exitTools: [],
        minCalls: 1,
        exitAfterNonMatchingRounds: 3,
      }),
    ).toMatchObject({
      activation: 'immediate',
      includeBuiltinTools: false,
    });
  });

  it('distinguishes global, per-agent, and host-drifted computer-use routes', () => {
    expect(computerUseSource(EMPTY_AGENT_SETTINGS, ALPHA, LOCAL_OPTIONS, UNKNOWN_HOST_TOOL_ROUTES)).toBeNull();

    const hostOff = hostToolRoutesResult({
      bridgeAvailable: true,
      supported: true,
      writable: true,
      computerUse: null,
      availableScopes: { toolsets: [], mcpServers: [] },
    });
    expect(computerUseSource(EMPTY_AGENT_SETTINGS, ALPHA, LOCAL_OPTIONS, hostOff)).toBe('global');

    const hostOn = hostToolRoutesResult({
      bridgeAvailable: true,
      supported: true,
      writable: true,
      computerUse: {
        enabled: true,
        provider: 'provider-beta',
        model: 'beta-one',
        reasoningEffort: 'medium',
        toolsets: ['browser', 'computer_use'],
        mcpServers: ['browser-tools'],
        tools: ['capture_viewport'],
        exitTools: ['release_desktop'],
        minCalls: 2,
        exitAfterNonMatchingRounds: 3,
      },
      availableScopes: { toolsets: [], mcpServers: [] },
    });
    expect(computerUseSource(EMPTY_AGENT_SETTINGS, ALPHA, LOCAL_OPTIONS, hostOn)).toBe('host');

    const withGlobal = setGlobalComputerUse(EMPTY_AGENT_SETTINGS, ENABLED_ROUTE);
    expect(computerUseSource(withGlobal, ALPHA, LOCAL_OPTIONS, hostOn)).toBe('global');

    const withAgent = setAgentComputerUse(EMPTY_AGENT_SETTINGS, ALPHA, ENABLED_ROUTE);
    expect(computerUseSource(withAgent, ALPHA, LOCAL_OPTIONS, hostOn)).toBe('agent');

    // Global model not offered on this host -> gateway target is null (off), matching hostOff.
    const withUnavailableGlobal = setGlobalComputerUse(EMPTY_AGENT_SETTINGS, {
      ...ENABLED_ROUTE,
      model: GAMMA_ONE,
    });
    expect(gatewayComputerUseFor(withUnavailableGlobal, ALPHA, LOCAL_OPTIONS, null)).toBeNull();
    expect(computerUseSource(withUnavailableGlobal, ALPHA, LOCAL_OPTIONS, hostOff)).toBe('global');
    expect(gatewayComputerUseFor(withUnavailableGlobal, ALPHA, null, null)).toBeUndefined();
  });

  it('normalizes persisted computerUse config and identifies agents affected by global edits', () => {
    const parsed = parseAgentSettings({
      global: {
        computerUse: {
          enabled: true,
          model: { provider: ' provider-beta ', model: ' beta-one ' },
          reasoningEffort: 'low',
          includeBuiltinTools: false,
          mcpServers: ['browser-tools', 'browser-tools', '  '],
          extraTools: ['click_element'],
          exitTools: ['release_desktop'],
          activation: 'immediate',
        },
      },
      agents: [
        {
          hostId: 'host-local',
          agentId: 'agent-alpha',
          computerUse: { enabled: false, model: null },
        },
      ],
    });
    expect(parsed.global.computerUse).toEqual({
      enabled: true,
      model: BETA_ONE,
      reasoningEffort: 'low',
      includeBuiltinTools: false,
      mcpServers: ['browser-tools'],
      extraTools: ['click_element'],
      exitTools: ['release_desktop'],
      activation: 'immediate',
    });
    expect(parsed.agents).toHaveLength(1);
    expect(parsed.agents[0].computerUse?.enabled).toBe(false);

    // Global edit affects inheriting BETA, not overridden ALPHA.
    const after = setGlobalComputerUse(parsed, { ...ENABLED_ROUTE, activation: 'second_call' });
    expect(agentsWithChangedComputerUse(parsed, after, [ALPHA, BETA])).toEqual([BETA]);
    expect(computerUseRoutesEqual(DEFAULT_COMPUTER_USE_ROUTE, null)).toBe(true);
  });

  it('formats summaries and parses comma-separated tool lists cleanly', () => {
    expect(computerUseSummary(null)).toBe('Off — use default model');
    expect(computerUseSummary(DEFAULT_COMPUTER_USE_ROUTE)).toBe('Off — use default model');
    expect(computerUseSummary(ENABLED_ROUTE)).toBe('Beta One (provider-beta) · Medium');
    expect(computerUseSummary({ ...ENABLED_ROUTE, reasoningEffort: null })).toBe(
      'Beta One (provider-beta)',
    );
    expect(parseCommaToolList(' click_element,  take_screenshot , click_element , ')).toEqual([
      'click_element',
      'take_screenshot',
    ]);
    expect(formatCommaToolList(['click_element', 'take_screenshot'])).toBe(
      'click_element, take_screenshot',
    );
  });
});
