import { describe, expect, it } from 'vitest';
import {
  EMPTY_AGENT_SETTINGS,
  EMPTY_SUBAGENT_MODEL,
  setAgentSubagentModel,
  setGlobalSubagentModel,
} from '../../agentModels';
import type { ModelOptionsResponse } from '../../types';
import {
  delegationSource,
  hostDelegationResult,
  subagentSummary,
  UNKNOWN_HOST_DELEGATION,
} from './hostDelegation';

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
      models: ['beta-one'],
      featuredModels: [],
    },
  ],
};

const ALPHA = { id: 'agent-alpha', hostId: 'host-local' };
const BETA_MODEL = { provider: 'provider-beta', model: 'beta-one' };
const GAMMA_MODEL = { provider: 'provider-gamma', model: 'gamma-one' };

describe('hostDelegation helpers', () => {
  it('maps bridge absence and ready responses cleanly', () => {
    expect(
      hostDelegationResult({
        bridgeAvailable: false,
        writable: false,
        provider: null,
        model: null,
        reasoningEffort: null,
      }).status,
    ).toBe('absent');

    const ready = hostDelegationResult({
      bridgeAvailable: true,
      writable: true,
      provider: 'provider-beta',
      model: 'beta-one',
      reasoningEffort: 'medium',
    });
    expect(ready).toMatchObject({
      status: 'ready',
      writable: true,
      defaults: { model: BETA_MODEL, reasoningEffort: 'medium' },
    });
  });

  it('distinguishes global, per-agent, and host-drifted delegation defaults', () => {
    expect(delegationSource(EMPTY_AGENT_SETTINGS, ALPHA, LOCAL_OPTIONS, UNKNOWN_HOST_DELEGATION)).toBeNull();

    const hostInherit = hostDelegationResult({
      bridgeAvailable: true,
      writable: true,
      provider: null,
      model: null,
      reasoningEffort: null,
    });
    expect(delegationSource(EMPTY_AGENT_SETTINGS, ALPHA, LOCAL_OPTIONS, hostInherit)).toBe('global');

    const hostPinned = hostDelegationResult({
      bridgeAvailable: true,
      writable: true,
      provider: 'provider-beta',
      model: 'beta-one',
      reasoningEffort: 'low',
    });
    expect(delegationSource(EMPTY_AGENT_SETTINGS, ALPHA, LOCAL_OPTIONS, hostPinned)).toBe('host');

    const withGlobal = setGlobalSubagentModel(EMPTY_AGENT_SETTINGS, {
      model: BETA_MODEL,
      reasoningEffort: 'low',
    });
    expect(delegationSource(withGlobal, ALPHA, LOCAL_OPTIONS, hostPinned)).toBe('global');

    const withAgent = setAgentSubagentModel(EMPTY_AGENT_SETTINGS, ALPHA, {
      model: BETA_MODEL,
      reasoningEffort: 'low',
    });
    expect(delegationSource(withAgent, ALPHA, LOCAL_OPTIONS, hostPinned)).toBe('agent');

    // Global model unavailable on this host -> host falls back to model: null with same effort.
    const withUnavailableGlobal = setGlobalSubagentModel(EMPTY_AGENT_SETTINGS, {
      model: GAMMA_MODEL,
      reasoningEffort: 'low',
    });
    const hostEffortOnly = hostDelegationResult({
      bridgeAvailable: true,
      writable: true,
      provider: null,
      model: null,
      reasoningEffort: 'low',
    });
    expect(delegationSource(withUnavailableGlobal, ALPHA, LOCAL_OPTIONS, hostEffortOnly)).toBe('global');

    // A host with a custom endpoint (model or base_url with no provider) is always reported as 'host'.
    const hostCustom = hostDelegationResult({
      bridgeAvailable: true,
      writable: true,
      customEndpoint: true,
      provider: null,
      model: null,
      reasoningEffort: null,
    });
    expect(hostCustom.customEndpoint).toBe(true);
    expect(delegationSource(EMPTY_AGENT_SETTINGS, ALPHA, LOCAL_OPTIONS, hostCustom)).toBe('host');
  });

  it('formats readable summaries for all four combinations', () => {
    expect(subagentSummary(EMPTY_SUBAGENT_MODEL)).toBe('Same as agent · Inherit effort');
    expect(subagentSummary({ model: null, reasoningEffort: 'xhigh' })).toBe('Same as agent · Extra high');
    expect(subagentSummary({ model: BETA_MODEL, reasoningEffort: null })).toBe(
      'Beta One (provider-beta) · Inherit effort',
    );
    expect(subagentSummary({ model: BETA_MODEL, reasoningEffort: 'low' })).toBe(
      'Beta One (provider-beta) · Low',
    );
  });
});
