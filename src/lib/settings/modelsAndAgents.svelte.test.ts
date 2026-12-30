// @vitest-environment jsdom
/**
 * Integration tests for Step 3: Models page, Agents list (10 agents across 2 gateways,
 * one RPC per gateway), per-agent page (Models + Details, three states, Reset, Keep it,
 * Use Iris's, Advanced block, unreachable gateway, old bridge), and direct deep-link /
 * Back / Esc / phone Back navigation.
 */
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EMPTY_AGENT_SETTINGS,
  setAgentComputerUse,
  setAgentDefaultModel,
  setAgentFallbackModels,
  setAgentSubagentModel,
  setGlobalDefaultModel,
  setGlobalFallbackModels,
} from '../agentModels';
import ConfirmDialogHost from '../components/ConfirmDialogHost.svelte';
import { settleConfirmDialog } from '../confirmDialog.svelte';
import type { getAgentModelsBundle } from '../ipc';
import type {
  AgentConfig,
  ComputerUseRouteConfig,
  FavoriteModel,
  HostConfig,
  ModelOptionsResponse,
} from '../types';

type AgentModelsBundleEntry = Awaited<ReturnType<typeof getAgentModelsBundle>>[number];
import SettingsView from './SettingsView.svelte';
import { settingsFocus } from './settingsFocus.svelte';
import type { SettingsUiState } from './types';

const ipc = vi.hoisted(() => ({
  getModelOptions: vi.fn(),
  getAgentModelsBundle: vi.fn(),
  getHostsHealth: vi.fn(),
  getAgentFallbackChain: vi.fn(),
  setAgentFallbackChain: vi.fn(),
  getAgentDelegationDefaults: vi.fn(),
  setAgentDelegationDefaults: vi.fn(),
  getAgentToolRoutes: vi.fn(),
  setAgentToolRoutes: vi.fn(),
  checkAppUpdates: vi.fn(),
  getDeployStatus: vi.fn(),
  getBrowserLeftovers: vi.fn(),
}));
const workspaceIpc = vi.hoisted(() => ({
  getWorkspace: vi.fn(),
  listHostProfiles: vi.fn(),
  createAgent: vi.fn(),
  updateAgent: vi.fn(),
  removeAgent: vi.fn(),
}));
const delegationIpc = vi.hoisted(() => ({
  getDelegationRouting: vi.fn(),
  setDelegationBackend: vi.fn(),
}));

vi.mock('../ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ipc')>()),
  ...ipc,
}));
vi.mock('./workspaceIpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./workspaceIpc')>()),
  ...workspaceIpc,
}));
vi.mock('../delegationIpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../delegationIpc')>()),
  ...delegationIpc,
}));

const HOSTS: HostConfig[] = [
  { id: 'host-local', name: 'Local Gateway', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
  { id: 'host-remote', name: 'Studio Server', baseUrl: 'http://10.0.0.2:8642', secretRef: 'iris:host:host-remote' },
];
const WORKSPACE_HOSTS = [
  { id: 'host-local', name: 'Local Gateway', baseUrl: 'http://127.0.0.1:8642', isLocal: true },
  { id: 'host-remote', name: 'Studio Server', baseUrl: 'http://10.0.0.2:8642', isLocal: false },
];

const TEN_AGENTS: AgentConfig[] = [
  { id: 'agent-1', hostId: 'host-local', profile: null, name: 'Atlas', color: '#6366f1', defaultProject: null },
  { id: 'agent-2', hostId: 'host-local', profile: 'research', name: 'Juniper', color: '#10b981', defaultProject: null },
  { id: 'agent-3', hostId: 'host-local', profile: 'writer', name: 'Sable', color: '#f472b6', defaultProject: null },
  { id: 'agent-4', hostId: 'host-local', profile: 'ops', name: 'Wren', color: '#38bdf8', defaultProject: null },
  { id: 'agent-5', hostId: 'host-local', profile: 'jobs', name: 'Moss', color: '#a3e635', defaultProject: null },
  { id: 'agent-6', hostId: 'host-local', profile: 'qa', name: 'Flint', color: '#f59e0b', defaultProject: null },
  { id: 'agent-7', hostId: 'host-remote', profile: null, name: 'Orion', color: '#f59e0b', defaultProject: null },
  { id: 'agent-8', hostId: 'host-remote', profile: 'notes', name: 'Lyra', color: '#c084fc', defaultProject: null },
  { id: 'agent-9', hostId: 'host-remote', profile: 'lab', name: 'Vega', color: '#14b8a6', defaultProject: null },
  { id: 'agent-10', hostId: 'host-remote', profile: 'docs', name: 'Nova', color: '#ef4444', defaultProject: null },
];

const MODEL_A: FavoriteModel = { provider: 'provider-alpha', model: 'alpha-large' };
const MODEL_B: FavoriteModel = { provider: 'provider-beta', model: 'beta-one' };
const MODEL_C: FavoriteModel = { provider: 'provider-beta', model: 'beta-two' };
const MODEL_MISSING: FavoriteModel = { provider: 'provider-gamma', model: 'gamma-retired' };

const CATALOG: ModelOptionsResponse = {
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
    },
  ],
};

function makeBundleEntry(
  agentId: string,
  overrides: Partial<AgentModelsBundleEntry> = {},
): AgentModelsBundleEntry {
  return {
    agentId,
    modelOptions: CATALOG,
    modelOptionsError: null,
    fallbackChain: { bridgeAvailable: true, writable: true, chain: [] },
    delegationDefaults: {
      bridgeAvailable: true,
      writable: true,
      provider: null,
      model: null,
      reasoningEffort: null,
    },
    toolRoutes: {
      bridgeAvailable: true,
      supported: true,
      writable: true,
      computerUse: null,
      availableScopes: {
        toolsets: [{ name: 'browser', enabled: true }],
        mcpServers: [{ name: 'desktop-mcp', enabled: true }],
      },
    },
    delegationRouting: {
      supported: true,
      configured: 'iris_models',
      blockedReason: null,
      backends: [{ name: 'default' }, { name: 'iris_models' }, { name: 'model_map' }],
      modelMapOptions: [],
    },
    ...overrides,
  };
}

function makeUi(overrides: Partial<SettingsUiState> = {}): SettingsUiState {
  return {
    theme: 'dusk',
    chatWidth: 'comfortable',
    chatTextSize: 100,
    sidebarTextSize: 100,
    activityDetail: 'compact',
    showMessageTimestamps: true,
    showMessageUsage: true,
    density: 'comfortable',
    groupBy: 'updated',
    orderBy: 'updated',
    orderDirection: 'desc',
    projectOrder: [],
    projectOrderMode: 'recent',
    smartFolders: [],
    favoriteModels: [MODEL_A, MODEL_B],
    newSessionDefaults: { hostId: null, agentId: null, projectId: null, autoName: true, namingModel: null },
    showNewChatIdeas: true,
    startupAgentId: null,
    agentSettings: EMPTY_AGENT_SETTINGS,
    statusBarVisible: true,
    statusBarHiddenItems: [],
    statusBarAccountUsage: false,
    menuTransparency: 'glass',
    updateChannel: 'stable',
    autoResumeAfterRestart: true,
    mutedAlerts: [],
    ...overrides,
  };
}

const APP = {
  appVersion: '1.0.0',
  buildSha: 'abc1234',
  buildDate: '2026-12-20',
  configPath: '/workspace/config.json',
};

const mounted: Array<ReturnType<typeof mount>> = [];
const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

function setWindow(width: number, height: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
  window.dispatchEvent(new Event('resize'));
  flushSync();
}

async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
    await tick();
    flushSync();
  }
}

function openSettings(opts: {
  sectionId?: string;
  ui?: Partial<SettingsUiState>;
  agents?: AgentConfig[];
  hosts?: HostConfig[];
  pageRequest?: number;
} = {}) {
  const onClose = vi.fn();
  const onUiChange = vi.fn();
  const hosts = opts.hosts ?? HOSTS;
  const agents = opts.agents ?? TEN_AGENTS;
  const props = $state({
    sectionId: opts.sectionId ?? 'agents',
    ui: makeUi(opts.ui),
    app: APP,
    config: { hosts, agents, projects: [] },
    shortcutLabel: 'Ctrl+,',
    pageRequest: opts.pageRequest,
    onSectionChange: (id: string) => (props.sectionId = id),
    onUiChange: (patch: Partial<SettingsUiState>) => {
      onUiChange(patch);
      props.ui = { ...props.ui, ...patch };
    },
    onClose,
  });
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(ConfirmDialogHost, { target }));
  mounted.push(mount(SettingsView, { target, props }));
  flushSync();
  return { target, props, onClose, onUiChange };
}

beforeEach(() => {
  setWindow(1440, 900);
  ipc.getAgentModelsBundle.mockImplementation(async (ids: string[]) =>
    ids.map((id) => makeBundleEntry(id)),
  );
  ipc.getModelOptions.mockResolvedValue(CATALOG);
  ipc.getHostsHealth.mockResolvedValue([]);
  ipc.getAgentFallbackChain.mockResolvedValue({ bridgeAvailable: true, writable: true, chain: [] });
  ipc.setAgentFallbackChain.mockImplementation(async (_id: string, chain: FavoriteModel[]) => ({
    bridgeAvailable: true,
    writable: true,
    chain,
  }));
  ipc.getAgentDelegationDefaults.mockResolvedValue({
    bridgeAvailable: true,
    writable: true,
    provider: null,
    model: null,
    reasoningEffort: null,
  });
  ipc.setAgentDelegationDefaults.mockImplementation(async (_id: string, d: { model: FavoriteModel | null; reasoningEffort: string | null }) => ({
    bridgeAvailable: true,
    writable: true,
    provider: d.model?.provider ?? null,
    model: d.model?.model ?? null,
    reasoningEffort: d.reasoningEffort,
  }));
  ipc.getAgentToolRoutes.mockResolvedValue({
    bridgeAvailable: true,
    supported: true,
    writable: true,
    computerUse: null,
    availableScopes: { toolsets: [], mcpServers: [] },
  });
  ipc.setAgentToolRoutes.mockResolvedValue({
    bridgeAvailable: true,
    supported: true,
    writable: true,
    computerUse: null,
    availableScopes: { toolsets: [], mcpServers: [] },
  });
  ipc.checkAppUpdates.mockResolvedValue(null);
  ipc.getDeployStatus.mockResolvedValue({ buildingApp: false, lastError: null });
  ipc.getBrowserLeftovers.mockResolvedValue(null);
  workspaceIpc.getWorkspace.mockImplementation(async () => ({
    hosts: WORKSPACE_HOSTS,
    agents: TEN_AGENTS,
    projects: [],
  }));
  workspaceIpc.listHostProfiles.mockResolvedValue({ profiles: ['research', 'writer'] });
  workspaceIpc.updateAgent.mockImplementation(async (id: string, input: { name: string }) => ({
    hosts: WORKSPACE_HOSTS,
    agents: TEN_AGENTS.map((a) => (a.id === id ? { ...a, name: input.name } : a)),
    projects: [],
  }));
  workspaceIpc.removeAgent.mockImplementation(async (id: string) => ({
    hosts: WORKSPACE_HOSTS,
    agents: TEN_AGENTS.filter((a) => a.id !== id),
    projects: [],
  }));
  delegationIpc.setDelegationBackend.mockResolvedValue(undefined);
  delegationIpc.getDelegationRouting.mockResolvedValue({
    supported: true,
    configured: 'default',
    blockedReason: null,
    backends: [{ name: 'default' }, { name: 'iris_models' }],
    modelMapOptions: [],
  });
});

afterEach(async () => {
  settleConfirmDialog(false);
  settingsFocus.takeAgent();
  settingsFocus.takeProject();
  while (mounted.length > 0) await unmount(mounted.pop()!);
  document.body.innerHTML = '';
  setWindow(1440, 900);
  vi.clearAllMocks();
});

describe('Agents list & Models page loading', () => {
  it('makes exactly one getAgentModelsBundle request per gateway for 10 agents and shows changes, problems and removed agents', async () => {
    let settings = setGlobalDefaultModel(EMPTY_AGENT_SETTINGS, MODEL_A);
    settings = setAgentDefaultModel(settings, TEN_AGENTS[1], MODEL_B); // Juniper: 1 change
    settings = setAgentFallbackModels(settings, TEN_AGENTS[1], [MODEL_C]); // Juniper: 2 changes
    // Orphan override for a removed agent
    settings = {
      ...settings,
      agents: [
        ...settings.agents,
        { hostId: 'host-local', agentId: 'agent-gone', defaultModel: MODEL_B, fallbackModels: null },
      ],
    };

    ipc.getAgentModelsBundle.mockImplementation(async (ids: string[]) =>
      ids.map((id) => {
        if (id === 'agent-2') {
          return makeBundleEntry(id, {
            fallbackChain: { bridgeAvailable: true, writable: true, chain: [MODEL_C] },
          });
        }
        if (id === 'agent-5') {
          // Moss has a missing fallback on gateway
          return makeBundleEntry(id, {
            fallbackChain: { bridgeAvailable: true, writable: true, chain: [MODEL_MISSING] },
          });
        }
        if (id === 'agent-9') {
          // Vega is unreachable
          return makeBundleEntry(id, {
            modelOptions: null,
            modelOptionsError: 'Connection refused',
            fallbackChain: null,
            delegationDefaults: null,
            toolRoutes: null,
          });
        }
        return makeBundleEntry(id);
      }),
    );

    openSettings({ sectionId: 'agents', ui: { agentSettings: settings } });
    await settle();

    // Exactly 2 batched RPCs: one for Local Gateway (6 agents), one for Studio Server (4 agents).
    expect(ipc.getAgentModelsBundle).toHaveBeenCalledTimes(2);
    expect(ipc.getAgentModelsBundle.mock.calls.map(([ids]) => ids)).toEqual([
      ['agent-1', 'agent-2', 'agent-3', 'agent-4', 'agent-5', 'agent-6'],
      ['agent-7', 'agent-8', 'agent-9', 'agent-10'],
    ]);

    // All 10 agents rendered under their two gateway cards, plus Add agent at top and orphans at foot.
    expect(document.querySelectorAll('[data-agent-row]')).toHaveLength(10);
    expect(document.querySelector('[data-settings-header-action]')?.textContent?.trim()).toBe('Add agent');
    expect(text(document.querySelector('[data-agent-row="agent-2"] [data-agent-row-changes]'))).toBe('2 changes');
    expect(text(document.querySelector('[data-agent-row="agent-5"] [data-agent-row-problem]'))).toBe('Fallback missing');
    expect(text(document.querySelector('[data-agent-row="agent-9"] [data-agent-row-problem]'))).toBe('Unavailable');
    expect(document.querySelector('[data-agents-orphans]')).not.toBeNull();
  });

  it('holds Favorite models on Models and removes them from Chat', async () => {
    const { props, onUiChange } = openSettings({ sectionId: 'models' });
    await settle();

    expect(ipc.getAgentModelsBundle).toHaveBeenCalledTimes(2);
    const favSection = document.querySelector('section[aria-label="Favorite models"]')!;
    expect(text(favSection)).toContain('Alpha Large');
    expect(text(favSection)).toContain('Beta One');
    favSection.querySelector<HTMLButtonElement>('[aria-label*="Remove Beta One"]')!.click();
    await settle();
    expect(onUiChange).toHaveBeenLastCalledWith({ favoriteModels: [MODEL_A] });

    // Chat no longer holds Favorite models.
    props.sectionId = 'chat';
    await settle();
    expect(document.querySelector('section[aria-label="Favorite models"]')).toBeNull();
  });
});

describe('Agent page: three states, Reset, Keep it, Use Iris\'s, Advanced, unreachable & old bridge', () => {
  it('renders Following Models, Changed for <agent> with Reset, and Set on the gateway with Use Iris\'s and Keep it', async () => {
    const cuRoute: ComputerUseRouteConfig = {
      enabled: true,
      model: MODEL_B,
      reasoningEffort: 'low',
      includeBuiltinTools: true,
      mcpServers: ['desktop-mcp'],
      extraTools: [],
      exitTools: [],
      activation: 'second_call',
    };

    let settings = setGlobalDefaultModel(EMPTY_AGENT_SETTINGS, MODEL_A);
    settings = setGlobalFallbackModels(settings, [MODEL_B]);
    // Juniper overrides Default model and Computer use, inherits Sub-agents, and drifts on Fallback models
    settings = setAgentDefaultModel(settings, TEN_AGENTS[1], MODEL_B);
    settings = setAgentComputerUse(settings, TEN_AGENTS[1], cuRoute);

    const hostFallback = [MODEL_C];
    ipc.getAgentModelsBundle.mockImplementation(async (ids: string[]) =>
      ids.map((id) =>
        makeBundleEntry(id, {
          fallbackChain: {
            bridgeAvailable: true,
            writable: true,
            chain: id === 'agent-2' ? hostFallback : [MODEL_B],
          },
          toolRoutes: {
            bridgeAvailable: true,
            supported: true,
            writable: true,
            computerUse:
              id === 'agent-2'
                ? {
                    enabled: true,
                    provider: MODEL_B.provider,
                    model: MODEL_B.model,
                    reasoningEffort: 'low',
                    toolsets: ['browser', 'computer_use'],
                    mcpServers: ['desktop-mcp'],
                    tools: [],
                    exitTools: [],
                    minCalls: 2,
                    exitAfterNonMatchingRounds: 3,
                  }
                : null,
            availableScopes: {
              toolsets: [{ name: 'browser', enabled: true }],
              mcpServers: [{ name: 'desktop-mcp', enabled: true }],
            },
          },
        }),
      ),
    );
    ipc.getAgentFallbackChain.mockResolvedValue({
      bridgeAvailable: true,
      writable: true,
      chain: hostFallback,
    });

    const { onUiChange } = openSettings({ sectionId: 'agents', ui: { agentSettings: settings } });
    await settle();

    // Open Juniper's page
    document.querySelector<HTMLButtonElement>('[data-agent-row="agent-2"]')!.click();
    await settle();

    expect(document.querySelector('h1')?.textContent?.trim()).toBe('Juniper');
    expect(text(document.querySelector('[data-agent-default]'))).toContain('Changed for Juniper');
    expect(text(document.querySelector('[data-agent-default] [data-agent-clear-default]'))).toBe('Reset');
    expect(text(document.querySelector('[data-agent-subagent]'))).toContain('Following Models');
    expect(text(document.querySelector('[data-agent-computer-use]'))).toContain('Changed for Juniper');
    expect(text(document.querySelector('[data-agent-fallback]'))).toContain('Set on the gateway');
    expect(text(document.querySelector('[data-agent-fallback] [data-agent-adopt-chain]'))).toBe('Keep it');
    expect(text(document.querySelector('[data-agent-fallback] [data-agent-clear-fallback]'))).toBe("Use Iris's");

    // Advanced block is closed at first and holds sub-agent routing ("By @model in chat") + computer use tools.
    const adv = document.querySelector<HTMLDetailsElement>('[data-agent-advanced]')!;
    expect(adv).not.toBeNull();
    expect(adv.open).toBe(false);
    adv.open = true;
    flushSync();
    const routingSelect = adv.querySelector<HTMLSelectElement>('[data-agent-delegation-routing="agent-2"]')!;
    expect(routingSelect.selectedOptions[0]?.textContent?.trim()).toBe('By @model in chat');
    expect(adv.querySelector('[data-computer-use-scope]')).not.toBeNull();

    // Reset on Default model clears Juniper's override back to Following Models.
    document.querySelector<HTMLButtonElement>('[data-agent-default] [data-agent-clear-default]')!.click();
    await settle();
    expect(text(document.querySelector('[data-agent-default]'))).toContain('Following Models');

    // Keep it on drifted Fallback models saves the gateway's chain in Iris without calling setAgentFallbackChain.
    document.querySelector<HTMLButtonElement>('[data-agent-fallback] [data-agent-adopt-chain]')!.click();
    await settle();
    expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();
    expect(onUiChange).toHaveBeenLastCalledWith({
      agentSettings: expect.objectContaining({
        agents: expect.arrayContaining([
          expect.objectContaining({ agentId: 'agent-2', fallbackModels: [MODEL_C] }),
        ]),
      }),
    });
    expect(text(document.querySelector('[data-agent-fallback]'))).toContain('Changed for Juniper');
  });

  it('handles unreachable gateways and old bridges cleanly on an agent page', async () => {
    ipc.getAgentModelsBundle.mockImplementation(async (ids: string[]) =>
      ids.map((id) => {
        if (id === 'agent-1') {
          return makeBundleEntry(id, {
            modelOptions: null,
            modelOptionsError: 'Gateway offline',
            fallbackChain: null,
            delegationDefaults: null,
            toolRoutes: null,
          });
        }
        return makeBundleEntry(id, {
          fallbackChain: { bridgeAvailable: false, writable: false, chain: [] },
          delegationDefaults: {
            bridgeAvailable: false,
            writable: false,
            provider: null,
            model: null,
            reasoningEffort: null,
          },
          toolRoutes: {
            bridgeAvailable: false,
            supported: false,
            writable: false,
            computerUse: null,
            availableScopes: { toolsets: [], mcpServers: [] },
          },
        });
      }),
    );

    openSettings({ sectionId: 'agents', agents: TEN_AGENTS.slice(0, 2), hosts: [HOSTS[0]] });
    await settle();

    // Unreachable agent
    document.querySelector<HTMLButtonElement>('[data-agent-row="agent-1"]')!.click();
    await settle();
    expect(document.querySelector('[data-agent-unavailable]')?.textContent).toContain('Model list unavailable');
    expect(text(document.querySelector('[data-agent-fallback]'))).toContain('Could not verify fallbacks');

    // Back to list, open old-bridge agent
    document.querySelector<HTMLButtonElement>('[data-settings-crumb-back]')!.click();
    await settle();
    document.querySelector<HTMLButtonElement>('[data-agent-row="agent-2"]')!.click();
    await settle();
    expect(text(document.querySelector('[data-agent-fallback]'))).toContain('Install the Iris gateway bridge');
    expect(text(document.querySelector('[data-agent-subagent]'))).toContain('keeps its own sub-agent settings');
    expect(document.querySelector('[data-agent-computer-use]')).toBeNull();
  });

  it('edits Details and removes an agent back to the list', async () => {
    openSettings({ sectionId: 'agents', agents: TEN_AGENTS.slice(0, 2), hosts: [HOSTS[0]] });
    await settle();

    document.querySelector<HTMLButtonElement>('[data-agent-row="agent-2"]')!.click();
    await settle();
    const detailsTab = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
      (b) => b.textContent?.trim() === 'Details',
    )!;
    detailsTab.click();
    flushSync();

    const nameInput = document.querySelector<HTMLInputElement>('#agent-detail-name')!;
    expect(nameInput.value).toBe('Juniper');
    nameInput.value = 'Juniper Two';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await settle();
    expect(workspaceIpc.updateAgent).toHaveBeenCalledWith(
      'agent-2',
      expect.objectContaining({ name: 'Juniper Two' }),
    );

    // Remove agent returns to the list.
    const removeTrigger = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Remove agent',
    )!;
    removeTrigger.click();
    flushSync();
    const confirmRemove = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Remove agent',
    )!;
    confirmRemove.click();
    await settle();
    expect(workspaceIpc.removeAgent).toHaveBeenCalledWith('agent-2');
    expect(document.querySelector('[data-agents-list]')).not.toBeNull();
  });
});

describe('Direct agent deep links, Back, Esc, and phone Back navigation', () => {
  it('opens the requested agent and tab directly from settingsFocus and handles Esc cleanly', async () => {
    settingsFocus.openAgent('agent-2', 'details');
    const { onClose } = openSettings({ sectionId: 'agents', agents: TEN_AGENTS.slice(0, 2), hosts: [HOSTS[0]] });
    await settle();

    expect(document.querySelector('h1')?.textContent?.trim()).toBe('Juniper');
    expect(document.querySelector('#agent-detail-name')).not.toBeNull();

    // Pressing Escape inside the agent page goes back to Agents list without closing Settings.
    const crumb = document.querySelector<HTMLElement>('[data-settings-crumb-back]')!;
    crumb.focus();
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    crumb.dispatchEvent(esc);
    await settle();
    expect(esc.defaultPrevented).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector('h1')?.textContent?.trim()).toBe('Agents');
    expect(document.querySelector('[data-agents-list]')).not.toBeNull();
  });

  it('steps back from agent page -> Agents list -> Settings menu on a phone', async () => {
    setWindow(390, 844);
    settingsFocus.openAgent('agent-2', 'models');
    openSettings({
      sectionId: 'agents',
      agents: TEN_AGENTS.slice(0, 2),
      hosts: [HOSTS[0]],
      pageRequest: 1,
    });
    await settle();

    // Directly on Juniper's Models tab on phone.
    expect(document.querySelector('h1')?.textContent?.trim()).toBe('Juniper');
    expect(document.querySelector('[data-settings-list]')).toBeNull();

    // First phone Back returns to the Agents list (still inside Settings page).
    document.querySelector<HTMLButtonElement>('[data-settings-back]')!.click();
    await settle();
    expect(document.querySelector('h1')?.textContent?.trim()).toBe('Agents');
    expect(document.querySelector('[data-agents-list]')).not.toBeNull();
    expect(document.querySelector('[data-settings-list]')).toBeNull();

    // Second phone Back returns to the root Settings menu.
    document.querySelector<HTMLButtonElement>('[data-settings-back]')!.click();
    await settle();
    expect(document.querySelector('[data-settings-list]')).not.toBeNull();
  });
});
