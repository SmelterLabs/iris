// @vitest-environment jsdom
/**
 * Focused component tests for AgentDetailPage's Models tab: sub-agent model & reasoning effort
 * controls, gateway drift detection, effort-only override, named-route hint, older-bridge
 * degradation, computer-use model & Advanced tools/routing disclosures.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EMPTY_AGENT_SETTINGS,
  setAgentComputerUse,
  setAgentSubagentModel,
  setGlobalComputerUse,
  setGlobalSubagentModel,
} from '../../agentModels';
import type {
  AgentConfig,
  AgentSettings,
  ComputerUseRouteConfig,
  DelegationRoutingResponse,
  FavoriteModel,
  ModelOptionsResponse,
  SubagentModelConfig,
} from '../../types';
import AgentDetailPage from './AgentDetailPage.svelte';
import { UNKNOWN_HOST_CHAIN } from './hostChain';
import { hostDelegationResult, type HostDelegationView } from './hostDelegation';
import { hostToolRoutesResult, type HostToolRoutesView } from './hostToolRoutes';

const workspaceIpc = vi.hoisted(() => ({
  listHostProfiles: vi.fn(async () => ({ profiles: [], source: 'local' })),
  updateAgent: vi.fn(),
  removeAgent: vi.fn(),
}));
vi.mock('../workspaceIpc', () => workspaceIpc);

const LOCAL_OPTIONS: ModelOptionsResponse = {
  model: 'alpha-large',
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
      capabilities: {
        'beta-one': { reasoning_efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'] },
      },
    },
  ],
};

const ALPHA: AgentConfig = {
  id: 'agent-alpha',
  hostId: 'host-local',
  profile: null,
  name: 'Alpha',
  color: '#6366f1',
  defaultProject: null,
};

const HOSTS = [{ id: 'host-local', name: 'Local Host', baseUrl: 'http://127.0.0.1:8642', isLocal: true }];

const BETA_ONE: FavoriteModel = { provider: 'provider-beta', model: 'beta-one' };
const GAMMA_ONE: FavoriteModel = { provider: 'provider-gamma', model: 'gamma-one' };

const mounted: Array<Record<string, unknown>> = [];

function readyDelegation(
  defaults: SubagentModelConfig,
  writable = true,
): HostDelegationView {
  return hostDelegationResult({
    bridgeAvailable: true,
    writable,
    provider: defaults.model?.provider ?? null,
    model: defaults.model?.model ?? null,
    reasoningEffort: defaults.reasoningEffort,
  });
}

function readyToolRoutes(
  route: ComputerUseRouteConfig | null = null,
  opts: { supported?: boolean; writable?: boolean; mcpServers?: Array<{ name: string; enabled: boolean }> } = {},
): HostToolRoutesView {
  return hostToolRoutesResult({
    bridgeAvailable: true,
    supported: opts.supported ?? true,
    writable: opts.writable ?? true,
    computerUse:
      route && route.enabled && route.model
        ? {
            enabled: true,
            provider: route.model.provider,
            model: route.model.model,
            reasoningEffort: route.reasoningEffort,
            toolsets: route.includeBuiltinTools ? ['browser', 'computer_use'] : [],
            mcpServers: route.mcpServers,
            tools: route.extraTools,
            exitTools: route.exitTools,
            minCalls: route.activation === 'immediate' ? 1 : 2,
            exitAfterNonMatchingRounds: 3,
          }
        : null,
    availableScopes: {
      toolsets: [
        { name: 'browser', enabled: true },
        { name: 'computer_use', enabled: true },
      ],
      mcpServers: opts.mcpServers ?? [
        { name: 'browser-tools', enabled: true },
        { name: 'desktop-control', enabled: true },
      ],
    },
  });
}

function renderDetail(overrides: {
  settings?: AgentSettings;
  options?: ModelOptionsResponse | null;
  hostDelegation?: HostDelegationView;
  hostToolRoutes?: HostToolRoutesView;
  showComputerUse?: boolean;
  delegationRouting?: DelegationRoutingResponse | null;
} = {}) {
  const onSubagentChange = vi.fn();
  const onAdoptHostSubagent = vi.fn();
  const onRetrySubagent = vi.fn();
  const onComputerUseChange = vi.fn();
  const onAdoptHostComputerUse = vi.fn();
  const onRetryComputerUse = vi.fn();
  const onChangeDelegationBackend = vi.fn();

  const props = $state({
    agent: ALPHA,
    hostName: 'Local Host',
    hosts: HOSTS,
    agents: [ALPHA],
    projects: [],
    settings: overrides.settings ?? EMPTY_AGENT_SETTINGS,
    options: overrides.options === undefined ? LOCAL_OPTIONS : overrides.options,
    loading: false,
    loadError: null as string | null,
    favorites: [] as FavoriteModel[],
    tab: 'models' as const,
    onTabChange: vi.fn(),
    onRefresh: vi.fn(),
    onToggleFavorite: vi.fn(),
    onSettingsChange: vi.fn(),
    busy: false,
    checking: false,
    hostChain: { ...UNKNOWN_HOST_CHAIN, status: 'absent' as const },
    onFallbackChange: vi.fn(async () => {}),
    onRetry: vi.fn(),
    onAdoptHostChain: vi.fn(),
    hostDelegation:
      overrides.hostDelegation ?? readyDelegation({ model: null, reasoningEffort: null }),
    onSubagentChange,
    onRetrySubagent,
    onAdoptHostSubagent,
    showComputerUse: overrides.showComputerUse ?? true,
    hostToolRoutes: overrides.hostToolRoutes ?? readyToolRoutes(null),
    onComputerUseChange,
    onRetryComputerUse,
    onAdoptHostComputerUse,
    delegationRouting: overrides.delegationRouting ?? null,
    onChangeDelegationBackend,
    onWorkspaceUpdated: vi.fn(),
    onRemoved: vi.fn(),
  });

  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(AgentDetailPage, { target, props }));
  flushSync();
  return {
    target,
    props,
    onSubagentChange,
    onAdoptHostSubagent,
    onRetrySubagent,
    onComputerUseChange,
    onAdoptHostComputerUse,
    onRetryComputerUse,
    onChangeDelegationBackend,
  };
}

const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

afterEach(() => {
  for (const c of mounted.splice(0)) unmount(c);
  document.body.innerHTML = '';
});

describe('AgentDetailPage sub-agent model & effort', () => {
  it('renders all four model/effort states accurately and exposes compact Effort selector when Same as agent', () => {
    // 1. Inherit model + inherit effort
    let view = renderDetail({
      hostDelegation: readyDelegation({ model: null, reasoningEffort: null }),
    });
    let sub = view.target.querySelector('[data-agent-subagent]')!;
    expect(text(sub.querySelector('[data-model-picker-trigger]'))).toContain('Same as agent');
    let effortSelect = sub.querySelector<HTMLSelectElement>('[data-agent-subagent-effort]')!;
    expect(effortSelect).not.toBeNull();
    expect(effortSelect.value).toBe('');
    expect([...effortSelect.options].map((o) => o.textContent)).toEqual([
      'Inherit',
      'Off',
      'Minimal',
      'Low',
      'Medium',
      'High',
      'XHigh',
      'Max',
    ]);

    // Changing the compact Effort selector triggers an effort-only override.
    effortSelect.value = 'low';
    effortSelect.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    expect(view.onSubagentChange).toHaveBeenCalledExactlyOnceWith({
      model: null,
      reasoningEffort: 'low',
    });

    for (const c of mounted.splice(0)) unmount(c);
    document.body.innerHTML = '';

    // 2. Inherit model + pinned effort
    view = renderDetail({
      settings: setAgentSubagentModel(EMPTY_AGENT_SETTINGS, ALPHA, {
        model: null,
        reasoningEffort: 'xhigh',
      }),
      hostDelegation: readyDelegation({ model: null, reasoningEffort: 'xhigh' }),
    });
    sub = view.target.querySelector('[data-agent-subagent]')!;
    expect(sub.getAttribute('data-agent-subagent')).toBe('own');
    effortSelect = sub.querySelector<HTMLSelectElement>('[data-agent-subagent-effort]')!;
    expect(effortSelect.value).toBe('xhigh');

    for (const c of mounted.splice(0)) unmount(c);
    document.body.innerHTML = '';

    // 3. Pinned model + inherit effort (compact effort select hidden; picker shows "Inherit")
    view = renderDetail({
      settings: setAgentSubagentModel(EMPTY_AGENT_SETTINGS, ALPHA, {
        model: BETA_ONE,
        reasoningEffort: null,
      }),
      hostDelegation: readyDelegation({ model: BETA_ONE, reasoningEffort: null }),
    });
    sub = view.target.querySelector('[data-agent-subagent]')!;
    expect(text(sub.querySelector('[data-model-picker-trigger]'))).toMatch(/Beta One.*Inherit/);
    expect(sub.querySelector('[data-agent-subagent-effort]')).toBeNull();

    for (const c of mounted.splice(0)) unmount(c);
    document.body.innerHTML = '';

    // 4. Pinned model + pinned effort
    view = renderDetail({
      settings: setAgentSubagentModel(EMPTY_AGENT_SETTINGS, ALPHA, {
        model: BETA_ONE,
        reasoningEffort: 'high',
      }),
      hostDelegation: readyDelegation({ model: BETA_ONE, reasoningEffort: 'high' }),
    });
    sub = view.target.querySelector('[data-agent-subagent]')!;
    expect(text(sub.querySelector('[data-model-picker-trigger]'))).toMatch(/Beta One.*High/);
    expect(sub.querySelector('[data-agent-subagent-effort]')).toBeNull();
  });

  it('detects gateway drift and offers Keep it and Use Iris\'s actions', () => {
    const view = renderDetail({
      settings: EMPTY_AGENT_SETTINGS,
      hostDelegation: readyDelegation({ model: BETA_ONE, reasoningEffort: 'medium' }),
    });
    const sub = view.target.querySelector('[data-agent-subagent]')!;
    expect(sub.getAttribute('data-agent-subagent')).toBe('host');
    expect(sub.querySelector('[data-agent-subagent-host-differs]')).not.toBeNull();
    expect(text(sub)).toContain('Set on the gateway.');

    sub.querySelector<HTMLButtonElement>('[data-agent-adopt-subagent]')!.click();
    expect(view.onAdoptHostSubagent).toHaveBeenCalledTimes(1);

    sub.querySelector<HTMLButtonElement>('[data-agent-clear-subagent]')!.click();
    expect(view.onSubagentChange).toHaveBeenCalledWith(null);
  });

  it('warns inline when a saved sub-agent model is not offered by this gateway', () => {
    const view = renderDetail({
      settings: setGlobalSubagentModel(EMPTY_AGENT_SETTINGS, {
        model: GAMMA_ONE,
        reasoningEffort: 'low',
      }),
      hostDelegation: readyDelegation({ model: null, reasoningEffort: 'low' }),
    });
    const warning = view.target.querySelector('[data-agent-warning="subagent"]');
    expect(text(warning)).toContain('Not offered');
    expect(text(warning)).toContain('Local Host does not offer the global sub-agent model');
  });

  it('shows a quiet named-route hint only for model_map and profile_routes backends, and places routing under Advanced', () => {
    for (const backend of ['model_map', 'profile_routes']) {
      const view = renderDetail({
        delegationRouting: {
          supported: true,
          configured: backend,
          blockedReason: null,
          backends: [{ name: 'default' }, { name: 'iris_models' }, { name: backend }],
          modelMapOptions: [],
        },
      });
      const hint = view.target.querySelector('[data-agent-subagent-route-hint]');
      expect(text(hint)).toContain(`Named routes (${backend}) override the default sub-agent model`);
      const adv = view.target.querySelector<HTMLDetailsElement>('[data-agent-advanced]')!;
      expect(adv.open).toBe(false);
      const select = adv.querySelector<HTMLSelectElement>('[data-agent-delegation-routing]')!;
      select.value = 'iris_models';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      expect(view.onChangeDelegationBackend).toHaveBeenCalledWith('iris_models');
      for (const c of mounted.splice(0)) unmount(c);
      document.body.innerHTML = '';
    }

    const irisModelsView = renderDetail({
      delegationRouting: {
        supported: true,
        configured: 'iris_models',
        blockedReason: null,
        backends: [{ name: 'default' }, { name: 'iris_models' }],
        modelMapOptions: [],
      },
    });
    expect(irisModelsView.target.querySelector('[data-agent-subagent-route-hint]')).toBeNull();
  });

  it('degrades gracefully when bridgeAvailable is false, read-only, or custom endpoint', () => {
    const absentView = renderDetail({
      hostDelegation: hostDelegationResult({
        bridgeAvailable: false,
        writable: false,
        provider: null,
        model: null,
        reasoningEffort: null,
      }),
    });
    const absentSub = absentView.target.querySelector('[data-agent-subagent]')!;
    expect(absentSub.getAttribute('data-agent-host-delegation')).toBe('absent');
    expect(text(absentSub)).toContain('keeps its own sub-agent settings');
    expect(absentSub.querySelector('[data-model-picker-trigger]')).toBeNull();

    for (const c of mounted.splice(0)) unmount(c);
    document.body.innerHTML = '';

    const roView = renderDetail({
      hostDelegation: readyDelegation({ model: BETA_ONE, reasoningEffort: 'low' }, false),
    });
    const roSub = roView.target.querySelector('[data-agent-subagent]')!;
    expect(text(roSub.querySelector('[data-agent-subagent-readonly]'))).toBe(
      'Beta One (provider-beta) · Low',
    );
    expect(text(roSub)).toContain('Read-only');
    expect(roSub.querySelector('[data-model-picker-trigger]')).toBeNull();

    for (const c of mounted.splice(0)) unmount(c);
    document.body.innerHTML = '';

    const customView = renderDetail({
      hostDelegation: hostDelegationResult({
        bridgeAvailable: true,
        writable: true,
        customEndpoint: true,
        provider: null,
        model: null,
        reasoningEffort: 'low',
      }),
    });
    const customSub = customView.target.querySelector('[data-agent-subagent]')!;
    expect(customSub.getAttribute('data-agent-subagent')).toBe('host');
    expect(customSub.querySelector('[data-agent-subagent-host-differs]')).not.toBeNull();
    expect(text(customSub.querySelector('[data-agent-subagent-custom-endpoint]'))).toBe(
      'Custom endpoint · Low',
    );
    expect(text(customSub)).toContain('Edit this custom endpoint on the gateway');
    expect(customSub.querySelector('[data-model-picker-trigger]')).toBeNull();
  });
});

describe('AgentDetailPage computer use model', () => {
  const CU_BETA: ComputerUseRouteConfig = {
    enabled: true,
    model: BETA_ONE,
    reasoningEffort: 'medium',
    includeBuiltinTools: true,
    mcpServers: ['browser-tools'],
    extraTools: [],
    exitTools: [],
    activation: 'second_call',
  };

  it('detects gateway-custom computer-use drift and offers Keep it and Use Iris\'s actions', () => {
    const view = renderDetail({
      settings: EMPTY_AGENT_SETTINGS,
      hostToolRoutes: readyToolRoutes(CU_BETA),
    });
    const cu = view.target.querySelector('[data-agent-computer-use]')!;
    expect(cu.getAttribute('data-agent-computer-use')).toBe('host');
    expect(cu.querySelector('[data-agent-computer-use-host-differs]')).not.toBeNull();

    cu.querySelector<HTMLButtonElement>('[data-agent-adopt-computer-use]')!.click();
    expect(view.onAdoptHostComputerUse).toHaveBeenCalledTimes(1);

    cu.querySelector<HTMLButtonElement>('[data-agent-clear-computer-use]')!.click();
    expect(view.onComputerUseChange).toHaveBeenCalledWith(null);
  });

  it('warns inline when a saved global computer-use model is not offered by this gateway', () => {
    const view = renderDetail({
      settings: setGlobalComputerUse(EMPTY_AGENT_SETTINGS, { ...CU_BETA, model: GAMMA_ONE }),
      hostToolRoutes: readyToolRoutes(null),
    });
    const warning = view.target.querySelector('[data-agent-warning="computer-use"]');
    expect(text(warning)).toContain('Not offered');
    expect(text(warning)).toContain('Local Host does not offer the global computer-use model');
  });

  it('has no computer-use row until the gateway has reported support', () => {
    const view = renderDetail({
      settings: setAgentComputerUse(EMPTY_AGENT_SETTINGS, ALPHA, CU_BETA),
      showComputerUse: false,
    });
    expect(view.target.querySelector('[data-agent-computer-use]')).toBeNull();
    expect(text(view.target)).not.toContain('Computer use');
  });
});
