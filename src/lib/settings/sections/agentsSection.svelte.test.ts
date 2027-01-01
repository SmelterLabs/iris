// @vitest-environment jsdom
/**
 * Settings → Models and Settings → Agents (list + per-agent detail page), mounted for real
 * over an invented roster: global defaults on ModelsSection, per-agent pages on
 * AgentsListSection → AgentDetailPage, fallback lists, reconciliation, sub-agent defaults,
 * computer-use routing, and host-batched loading.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_AGENT_SETTINGS } from '../../agentModels';
import type {
  AgentConfig,
  AgentSettings,
  ComputerUseRouteConfig,
  FavoriteModel,
  GatewayDelegationDefaults,
  GatewayFallbackChain,
  GatewayToolRoutes,
  HostConfig,
  ModelOptionsResponse,
  ModelProviderOption,
  SubagentModelConfig,
} from '../../types';
import ConfirmDialogHost from '../../components/ConfirmDialogHost.svelte';
import { settleConfirmDialog } from '../../confirmDialog.svelte';
import { settingsFocus } from '../settingsFocus.svelte';
import type { SettingsSubpage } from '../types';
import AgentsListSection from './AgentsListSection.svelte';
import ModelsSection from './ModelsSection.svelte';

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
}));
vi.mock('../../ipc', () => ipc);

const workspaceIpc = vi.hoisted(() => ({
  getWorkspace: vi.fn(),
  createAgent: vi.fn(),
  updateAgent: vi.fn(),
  removeAgent: vi.fn(),
  listHostProfiles: vi.fn<(hostId: string) => Promise<{ profiles: string[]; source: string }>>(
    async () => ({ profiles: [], source: 'local' }),
  ),
}));
vi.mock('../workspaceIpc', () => workspaceIpc);

function provider(slug: string, name: string, models: string[]): ModelProviderOption {
  return { slug, name, isCurrent: false, isUserDefined: false, authenticated: true, models, featuredModels: [] };
}

const LOCAL_OPTIONS: ModelOptionsResponse = {
  model: 'alpha-small',
  provider: 'provider-alpha',
  providers: [
    provider('provider-alpha', 'Provider Alpha', ['alpha-large', 'alpha-small']),
    provider('provider-beta', 'Provider Beta', ['beta-one', 'beta-two']),
  ],
};
const REMOTE_OPTIONS: ModelOptionsResponse = {
  model: 'beta-one',
  provider: 'provider-beta',
  providers: [
    provider('provider-beta', 'Provider Beta', ['beta-one']),
    provider('provider-gamma', 'Provider Gamma', ['gamma-one']),
  ],
};

const HOSTS: HostConfig[] = [
  { id: 'host-local', name: 'Local Host', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
  { id: 'host-remote', name: 'Remote Host', baseUrl: 'http://127.0.0.1:8643', secretRef: 'iris:host:host-remote' },
];
const ALPHA: AgentConfig = { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: null };
const BETA: AgentConfig = { id: 'agent-beta', hostId: 'host-remote', profile: 'beta', name: 'Beta', color: '#10b981', defaultProject: null };

const LARGE: FavoriteModel = { provider: 'provider-alpha', model: 'alpha-large' };
const SMALL: FavoriteModel = { provider: 'provider-alpha', model: 'alpha-small' };
const BETA_ONE: FavoriteModel = { provider: 'provider-beta', model: 'beta-one' };
const BETA_TWO: FavoriteModel = { provider: 'provider-beta', model: 'beta-two' };
const GAMMA: FavoriteModel = { provider: 'provider-gamma', model: 'gamma-one' };

const NO_PLUGIN: GatewayFallbackChain = { bridgeAvailable: false, writable: false, chain: [] };
const NO_DELEGATION_PLUGIN: GatewayDelegationDefaults = {
  bridgeAvailable: false,
  writable: false,
  provider: null,
  model: null,
  reasoningEffort: null,
};
const NO_TOOL_ROUTES_PLUGIN: GatewayToolRoutes = {
  bridgeAvailable: false,
  supported: false,
  writable: false,
  computerUse: null,
  availableScopes: { toolsets: [], mcpServers: [] },
};

const mounted: Array<Record<string, unknown>> = [];

interface Overrides {
  settings?: AgentSettings;
  hosts?: HostConfig[];
  agents?: AgentConfig[];
}

function makeWorkspaceSnapshot(hosts: HostConfig[], agents: AgentConfig[]) {
  return {
    hosts: hosts.map((h) => ({
      id: h.id,
      name: h.name,
      baseUrl: h.baseUrl,
      isLocal: h.id === 'host-local',
      hasToken: true,
      tokenSource: 'keyring' as const,
      secretRef: h.secretRef,
      hermesHome: null,
      restartCommand: null,
      restartTimeoutSecs: null,
      connectionMode: 'http' as const,
    })),
    agents,
    projects: [],
  };
}

/**
 * Mounts the real shipped Settings → Models (`ModelsSection`) or Settings → Agents
 * (`AgentsListSection` → `AgentDetailPage`) with shared reactive `ui` and `config`,
 * allowing tests to switch between the two real pages just like SettingsView.
 */
function renderPages(start: 'models' | 'agents', overrides: Overrides = {}) {
  const hosts = overrides.hosts ?? HOSTS;
  const agents = overrides.agents ?? [ALPHA, BETA];
  workspaceIpc.getWorkspace.mockResolvedValue(makeWorkspaceSnapshot(hosts, agents));

  const props = $state({
    ui: { agentSettings: overrides.settings ?? EMPTY_AGENT_SETTINGS, favoriteModels: [] as FavoriteModel[] },
    config: { hosts, agents, projects: [] },
    onUiChange: vi.fn(async (patch: { agentSettings?: AgentSettings; favoriteModels?: FavoriteModel[] }) => {
      props.ui = { ...props.ui, ...patch };
    }),
  });

  const target = document.createElement('div');
  document.body.appendChild(target);
  const pageHost = document.createElement('div');
  target.appendChild(pageHost);
  mounted.push(mount(ConfirmDialogHost, { target }));

  let currentPage: Record<string, unknown> | null = null;
  let currentSubpage: SettingsSubpage | null = null;

  function unmountCurrent() {
    if (currentPage) {
      const idx = mounted.indexOf(currentPage);
      if (idx >= 0) mounted.splice(idx, 1);
      unmount(currentPage);
      currentPage = null;
      currentSubpage = null;
    }
  }

  function mountModels() {
    unmountCurrent();
    currentPage = mount(ModelsSection, { target: pageHost, props });
    mounted.push(currentPage);
    flushSync();
  }

  function mountAgents() {
    unmountCurrent();
    currentPage = mount(AgentsListSection as never, {
      target: pageHost,
      props: {
        get ui() {
          return props.ui;
        },
        get config() {
          return props.config;
        },
        onUiChange: props.onUiChange,
        onSubpageChange: (next: SettingsSubpage | null) => {
          currentSubpage = next;
        },
      },
    } as never);
    mounted.push(currentPage);
    flushSync();
  }

  if (start === 'models') mountModels();
  else mountAgents();

  return {
    props,
    get onUiChange() {
      return props.onUiChange;
    },
    showModels() {
      mountModels();
    },
    showAgents() {
      mountAgents();
    },
    backToList() {
      if (currentSubpage) {
        currentSubpage.onBack();
        flushSync();
      }
    },
    openAgent(agent: AgentConfig) {
      if (currentSubpage) {
        currentSubpage.onBack();
        flushSync();
      }
      const row = document.querySelector<HTMLButtonElement>(`[data-agent-row="${agent.id}"]`);
      if (!row) throw new Error(`Agent row not found for ${agent.id}`);
      row.click();
      flushSync();
    },
  };
}

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

const card = (agent: AgentConfig) =>
  document.querySelector<HTMLElement>(`[data-agent-card="${agent.hostId}/${agent.id}"]`)!;
const globalBlock = () => document.querySelector<HTMLElement>('[data-agents-global]')!;
const popover = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Model picker"]');
const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

function buttonByText(root: ParentNode, label: string): HTMLButtonElement {
  const found = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => text(b).includes(label));
  if (!found) throw new Error(`No button containing "${label}"`);
  return found;
}

/** Open the picker behind a trigger and pick a model of a provider. */
async function pick(trigger: HTMLElement, providerName: string, modelName: string) {
  trigger.click();
  await settle();
  const panel = popover();
  if (!panel) throw new Error('The picker did not open');
  buttonByText(panel, providerName).click();
  flushSync();
  buttonByText(panel, modelName).click();
  await settle();
}

const lastSaved = (session: ReturnType<typeof renderPages>): AgentSettings =>
  session.props.onUiChange.mock.calls.filter(([patch]) => patch.agentSettings).at(-1)![0].agentSettings!;

/** The models of a fallback list as shown, in order. */
function chainShown(root: ParentNode): string[] {
  return [...root.querySelectorAll('[data-fallback-entry] [data-model-picker-trigger] [data-model-id]')].map(
    (el) => el.getAttribute('data-model-id')!,
  );
}

beforeEach(() => {
  for (const fn of Object.values(ipc)) fn.mockReset();
  workspaceIpc.getWorkspace.mockReset();
  ipc.getModelOptions.mockImplementation(async (agentId: string) => {
    if (agentId === 'agent-alpha') return LOCAL_OPTIONS;
    if (agentId === 'agent-beta') return REMOTE_OPTIONS;
    throw new Error('Gateway is offline.');
  });
  ipc.getHostsHealth.mockResolvedValue([]);
  ipc.getAgentFallbackChain.mockResolvedValue(NO_PLUGIN);
  ipc.setAgentFallbackChain.mockResolvedValue(NO_PLUGIN);
  ipc.getAgentDelegationDefaults.mockResolvedValue(NO_DELEGATION_PLUGIN);
  ipc.setAgentDelegationDefaults.mockResolvedValue(NO_DELEGATION_PLUGIN);
  ipc.getAgentToolRoutes.mockResolvedValue(NO_TOOL_ROUTES_PLUGIN);
  ipc.setAgentToolRoutes.mockResolvedValue(NO_TOOL_ROUTES_PLUGIN);
  ipc.getAgentModelsBundle.mockImplementation(async (agentIds: string[]) =>
    Promise.all(
      agentIds.map(async (agentId) => {
        const [modelRes, fallbackChain, delegationDefaults, toolRoutes] = await Promise.all([
          ipc
            .getModelOptions(agentId)
            .then((options: ModelOptionsResponse) => ({ options, error: null as string | null }))
            .catch((err: unknown) => ({
              options: null,
              error: err instanceof Error ? err.message : String(err),
            })),
          ipc.getAgentFallbackChain(agentId).catch(() => null),
          ipc.getAgentDelegationDefaults(agentId).catch(() => null),
          ipc.getAgentToolRoutes(agentId).catch(() => null),
        ]);
        return {
          agentId,
          modelOptions: modelRes.options,
          modelOptionsError: modelRes.error,
          fallbackChain,
          delegationDefaults,
          toolRoutes,
          delegationRouting: null,
        };
      }),
    ),
  );
});

afterEach(() => {
  settleConfirmDialog(false);
  for (const component of mounted.splice(0)) unmount(component);
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('layout', () => {
  it('shows All agents on Models, and agents grouped by gateway on Agents with per-agent detail pages', async () => {
    const session = renderPages('models');
    await settle();
    expect(text(globalBlock().querySelector('h2'))).toBe('All agents');

    session.showAgents();
    await settle();
    expect([...document.querySelectorAll('[data-agents-host]')].map((h) => h.getAttribute('data-agents-host'))).toEqual([
      'host-local',
      'host-remote',
    ]);
    expect([...document.querySelectorAll('[data-agent-row]')].map((r) => r.getAttribute('data-agent-row'))).toEqual([
      'agent-alpha',
      'agent-beta',
    ]);

    session.openAgent(ALPHA);
    await settle();
    expect(card(ALPHA)).not.toBeNull();
    session.openAgent(BETA);
    await settle();
    expect(card(BETA)).not.toBeNull();
  });

  it('lists one gateway group with a single gateway and opens its agent detail page', async () => {
    const session = renderPages('agents', { hosts: [HOSTS[0]], agents: [ALPHA] });
    await settle();
    expect(document.querySelectorAll('[data-agents-host]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-agent-row]')).toHaveLength(1);
    session.openAgent(ALPHA);
    await settle();
    expect(card(ALPHA)).not.toBeNull();
  });

  it('lists the union of every gateway in the global pickers on Models', async () => {
    renderPages('models');
    await settle();
    document.getElementById('agents-global-default')!.click();
    await settle();
    const panel = popover()!;
    expect(text(panel)).toContain('Models offered by any of your gateways');
    for (const name of ['Provider Alpha', 'Provider Beta', 'Provider Gamma']) {
      expect(() => buttonByText(panel, name)).not.toThrow();
    }
  });
});

describe('default model: inherited and overridden', () => {
  it('shows the inherited global default in a muted style, labelled Following Models', async () => {
    const session = renderPages('agents', { settings: { global: { defaultModel: LARGE, fallbackModels: [] }, agents: [] } });
    await settle();
    session.openAgent(ALPHA);
    await settle();
    const trigger = card(ALPHA).querySelector<HTMLElement>('[data-agent-default] [data-model-picker-trigger]')!;
    const inherited = trigger.querySelector('[data-picker-inherited]');
    expect(inherited).not.toBeNull();
    expect(text(trigger)).toMatch(/Alpha Large.*Following Models/);
    expect(card(ALPHA).querySelector('[data-agent-clear-default]')).toBeNull();
  });

  it("shows the gateway's own default when nothing is set globally", async () => {
    const session = renderPages('agents');
    await settle();
    session.openAgent(ALPHA);
    await settle();
    const trigger = card(ALPHA).querySelector<HTMLElement>('[data-agent-default] [data-model-picker-trigger]')!;
    expect(text(trigger)).toMatch(/Alpha Small.*Gateway default/);
  });

  it('sets an override when a model is picked, and shows it as the agent own value', async () => {
    const session = renderPages('agents', { settings: { global: { defaultModel: LARGE, fallbackModels: [] }, agents: [] } });
    await settle();
    session.openAgent(ALPHA);
    await settle();
    await pick(
      card(ALPHA).querySelector<HTMLElement>('[data-agent-default] [data-model-picker-trigger]')!,
      'Provider Beta',
      'Beta Two',
    );
    expect(lastSaved(session).agents).toEqual([
      {
        hostId: 'host-local',
        agentId: 'agent-alpha',
        defaultModel: BETA_TWO,
        fallbackModels: null,
        subagentModel: null,
        computerUse: null,
      },
    ]);
    const trigger = card(ALPHA).querySelector<HTMLElement>('[data-agent-default] [data-model-picker-trigger]')!;
    expect(text(trigger)).toContain('Beta Two');
    expect(trigger.querySelector('[data-picker-inherited]')).toBeNull();
    // The other agent still follows Models.
    session.openAgent(BETA);
    await settle();
    expect(card(BETA).querySelector('[data-agent-clear-default]')).toBeNull();
  });

  it('removes the override with Reset and goes back to the inherited value', async () => {
    const session = renderPages('agents', {
      settings: {
        global: { defaultModel: LARGE, fallbackModels: [] },
        agents: [{ hostId: 'host-local', agentId: 'agent-alpha', defaultModel: BETA_TWO, fallbackModels: null }],
      },
    });
    await settle();
    session.openAgent(ALPHA);
    await settle();
    card(ALPHA).querySelector<HTMLElement>('[data-agent-clear-default]')!.click();
    await settle();
    expect(lastSaved(session).agents).toEqual([]);
    const trigger = card(ALPHA).querySelector<HTMLElement>('[data-agent-default] [data-model-picker-trigger]')!;
    expect(text(trigger)).toMatch(/Alpha Large.*Following Models/);
  });

  it('warns on the row of an agent whose gateway does not offer the global default', async () => {
    const session = renderPages('agents', { settings: { global: { defaultModel: LARGE, fallbackModels: [] }, agents: [] } });
    await settle();
    session.openAgent(ALPHA);
    await settle();
    expect(card(ALPHA).querySelector('[data-agent-warning="default"]')).toBeNull();
    session.openAgent(BETA);
    await settle();
    const warning = card(BETA).querySelector('[data-agent-warning="default"]');
    expect(text(warning)).toContain('Remote Host does not offer the global default');
  });

  it('keeps a stale choice of an agent, warns, and says what is used instead', async () => {
    const stale = { provider: 'provider-alpha', model: 'alpha-retired' };
    const session = renderPages('agents', {
      settings: {
        global: { defaultModel: LARGE, fallbackModels: [] },
        agents: [{ hostId: 'host-local', agentId: 'agent-alpha', defaultModel: stale, fallbackModels: null }],
      },
    });
    await settle();
    session.openAgent(ALPHA);
    await settle();
    const warning = card(ALPHA).querySelector('[data-agent-warning="default"]');
    expect(text(warning)).toContain('no longer offers');
    expect(text(warning)).toContain('new sessions start on Alpha Large');
    expect(session.onUiChange).not.toHaveBeenCalled();
  });
});

describe('fallback list', () => {
  it('starts with a single picker labelled Fallback', async () => {
    renderPages('models');
    await settle();
    const list = globalBlock().querySelector<HTMLElement>('[data-fallback-list]')!;
    expect(list.querySelectorAll('[data-fallback-entry]')).toHaveLength(0);
    const draft = list.querySelector<HTMLElement>('[data-fallback-draft]')!;
    expect(text(draft)).toContain('Fallback No fallback');
    expect(text(draft)).not.toMatch(/Fallback 1/);
  });

  it('adds entries in order: Fallback, then Fallback 2 and 3', async () => {
    const session = renderPages('models');
    await settle();
    const list = () => globalBlock().querySelector<HTMLElement>('[data-fallback-list]')!;
    await pick(list().querySelector<HTMLElement>('[data-fallback-draft] [data-model-picker-trigger]')!, 'Provider Beta', 'Beta One');
    expect(lastSaved(session).global.fallbackModels).toEqual([BETA_ONE]);

    list().querySelector<HTMLElement>('[data-fallback-add]')!.click();
    flushSync();
    await pick(list().querySelector<HTMLElement>('[data-fallback-draft] [data-model-picker-trigger]')!, 'Provider Alpha', 'Alpha Small');
    list().querySelector<HTMLElement>('[data-fallback-add]')!.click();
    flushSync();
    await pick(list().querySelector<HTMLElement>('[data-fallback-draft] [data-model-picker-trigger]')!, 'Provider Gamma', 'Gamma One');

    expect(lastSaved(session).global.fallbackModels).toEqual([BETA_ONE, SMALL, GAMMA]);
    expect(chainShown(list())).toEqual(['beta-one', 'alpha-small', 'gamma-one']);
    const labels = [...list().querySelectorAll('[data-fallback-entry]')].map((row) => text(row).match(/Fallback \d/)?.[0]);
    expect(labels).toEqual(['Fallback 1', 'Fallback 2', 'Fallback 3']);
  });

  it('removes an entry and an empty list means no fallback', async () => {
    const session = renderPages('models', { settings: { global: { defaultModel: null, fallbackModels: [BETA_ONE, GAMMA] }, agents: [] } });
    await settle();
    const list = () => globalBlock().querySelector<HTMLElement>('[data-fallback-list]')!;
    list().querySelector<HTMLElement>('[aria-label^="Remove Fallback 1"]')!.click();
    await settle();
    expect(lastSaved(session).global.fallbackModels).toEqual([GAMMA]);
    list().querySelector<HTMLElement>('[aria-label^="Remove Fallback"]')!.click();
    await settle();
    expect(text(dialog())).toContain('Gamma One');
    await answer(true);
    expect(lastSaved(session).global.fallbackModels).toEqual([]);
    expect(list().querySelector('[data-fallback-draft]')).not.toBeNull();
  });

  it('reorders with the move buttons and with the arrow keys on the handle', async () => {
    const session = renderPages('models', {
      settings: { global: { defaultModel: null, fallbackModels: [BETA_ONE, GAMMA, LARGE] }, agents: [] },
    });
    await settle();
    const list = () => globalBlock().querySelector<HTMLElement>('[data-fallback-list]')!;
    list().querySelector<HTMLElement>('[aria-label^="Move Fallback 3"][aria-label$="up"]')!.click();
    await settle();
    expect(lastSaved(session).global.fallbackModels).toEqual([BETA_ONE, LARGE, GAMMA]);

    const handle = list().querySelector<HTMLElement>('[aria-label^="Reorder Fallback 1"]')!;
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    await settle();
    expect(lastSaved(session).global.fallbackModels).toEqual([LARGE, BETA_ONE, GAMMA]);
    expect(chainShown(list())).toEqual(['alpha-large', 'beta-one', 'gamma-one']);

    // The ends cannot move further.
    expect(list().querySelector<HTMLButtonElement>('[aria-label^="Move Fallback 1"][aria-label$="up"]')!.disabled).toBe(true);
    expect(list().querySelector<HTMLButtonElement>('[aria-label^="Move Fallback 3"][aria-label$="down"]')!.disabled).toBe(true);
  });

  it('disables a model already used as the default or earlier in the chain, with a hint', async () => {
    renderPages('models', { settings: { global: { defaultModel: LARGE, fallbackModels: [BETA_ONE] }, agents: [] } });
    await settle();
    const list = globalBlock().querySelector<HTMLElement>('[data-fallback-list]')!;
    list.querySelector<HTMLElement>('[data-fallback-add]')!.click();
    flushSync();
    list.querySelector<HTMLElement>('[data-fallback-draft] [data-model-picker-trigger]')!.click();
    await settle();
    const panel = popover()!;
    // Nothing is chosen in a new row: the header says so and no model is marked as selected.
    expect(text(panel.querySelector('[data-picker-current]'))).toBe('None selected');
    buttonByText(panel, 'Provider Alpha').click();
    buttonByText(panel, 'Provider Beta').click();
    flushSync();
    const large = buttonByText(panel, 'Alpha Large');
    expect(large.disabled).toBe(true);
    expect(text(large.querySelector('[data-picker-disabled-reason]'))).toBe('already the default');
    const betaOne = buttonByText(panel, 'Beta One');
    expect(betaOne.disabled).toBe(true);
    expect(text(betaOne.querySelector('[data-picker-disabled-reason]'))).toBe('already Fallback 1');
    expect(buttonByText(panel, 'Beta Two').disabled).toBe(false);
  });
});

describe('agents that are no longer configured', () => {
  const settings: AgentSettings = {
    global: { defaultModel: null, fallbackModels: [] },
    agents: [
      { hostId: 'host-local', agentId: 'agent-alpha', defaultModel: BETA_TWO, fallbackModels: null },
      { hostId: 'host-remote', agentId: 'agent-removed', defaultModel: BETA_ONE, fallbackModels: [] },
    ],
  };

  it('keeps their settings in a collapsed group at the foot of Agents with a remove action', async () => {
    const session = renderPages('agents', { settings });
    await settle();
    const group = document.querySelector<HTMLDetailsElement>('details[data-agents-orphans]')!;
    expect(group.open).toBe(false);
    expect(text(group.querySelector('summary'))).toBe('No longer available (1)');
    expect(text(group)).toContain('agent-removed');
    expect(session.onUiChange).not.toHaveBeenCalled();

    buttonByText(group, 'Remove').click();
    await settle();
    expect(lastSaved(session).agents.map((a) => a.agentId)).toEqual(['agent-alpha']);
    expect(document.querySelector('details[data-agents-orphans]')).toBeNull();
  });
});

describe('gateway offline', () => {
  it('still shows saved values, marks the list as unavailable and writes nothing', async () => {
    const gamma: AgentConfig = { id: 'agent-gamma', hostId: 'host-remote', profile: 'gamma', name: 'Gamma', color: '#f59e0b', defaultProject: null };
    const session = renderPages('models', {
      agents: [ALPHA, gamma],
      settings: {
        global: { defaultModel: LARGE, fallbackModels: [BETA_ONE] },
        agents: [{ hostId: 'host-remote', agentId: 'agent-gamma', defaultModel: GAMMA, fallbackModels: null }],
      },
    });
    await settle();
    expect(text(globalBlock())).toContain('One agent could not be reached; its models are not listed.');

    session.showAgents();
    await settle();
    session.openAgent(gamma);
    await settle();
    const offline = card(gamma);
    expect(text(offline.querySelector('[data-agent-unavailable]'))).toContain('Model list unavailable');
    expect(text(offline.querySelector('[data-agent-default] [data-model-picker-trigger]'))).toContain('Gamma One');
    // Nothing is called missing while the gateway cannot be asked.
    expect(offline.querySelector('[data-agent-warning]')).toBeNull();
    expect(session.onUiChange).not.toHaveBeenCalled();
  });

  it('loads the models again once the gateway answers its health check', async () => {
    vi.useFakeTimers();
    const gamma: AgentConfig = { id: 'agent-gamma', hostId: 'host-remote', profile: 'gamma', name: 'Gamma', color: '#f59e0b', defaultProject: null };
    const session = renderPages('agents', { agents: [gamma] });
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
    session.openAgent(gamma);
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
    expect(card(gamma).querySelector('[data-agent-unavailable]')).not.toBeNull();

    ipc.getModelOptions.mockResolvedValue(REMOTE_OPTIONS);
    ipc.getHostsHealth.mockResolvedValue([{ hostId: 'host-remote', online: true }]);
    await vi.advanceTimersByTimeAsync(10_500);
    flushSync();
    expect(card(gamma).querySelector('[data-agent-unavailable]')).toBeNull();
    expect(ipc.getModelOptions.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

function pendingChain() {
  let resolve!: (answer: GatewayFallbackChain) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<GatewayFallbackChain>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const ready = (chain: FavoriteModel[]): GatewayFallbackChain => ({ bridgeAvailable: true, writable: true, chain });
const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
const fallback = (agent = ALPHA) => card(agent).querySelector<HTMLElement>('[data-agent-fallback]')!;
const rows = (agent = ALPHA) =>
  [...fallback(agent).querySelectorAll('ol [data-model-id]')].map((el) => el.getAttribute('data-model-id'));
const globalSettings = (...fallbackModels: FavoriteModel[]): AgentSettings => ({
  global: { defaultModel: null, fallbackModels, subagentModel: null, computerUse: null },
  agents: [],
});
const alphaSettings = (...fallbackModels: FavoriteModel[]): AgentSettings => ({
  ...globalSettings(),
  agents: [
    {
      hostId: ALPHA.hostId,
      agentId: ALPHA.id,
      defaultModel: null,
      fallbackModels,
      subagentModel: null,
      computerUse: null,
    },
  ],
});

async function answer(accept: boolean) {
  const button = dialog()!.querySelector<HTMLButtonElement>(accept ? '[data-confirm-accept]' : '[data-confirm-cancel]')!;
  button.click();
  await settle();
}

/** A successful write persists across subsequent reads, independently for each agent. */
function profiles(alpha: FavoriteModel[], beta: FavoriteModel[] = []) {
  const chains: Record<string, FavoriteModel[]> = { [ALPHA.id]: alpha, [BETA.id]: beta };
  ipc.getAgentFallbackChain.mockImplementation(async (id: string) => ready(chains[id]));
  ipc.setAgentFallbackChain.mockImplementation(async (id: string, chain: FavoriteModel[]) => {
    chains[id] = chain;
    return ready(chain);
  });
  return chains;
}

describe('keyboard focus across fallback saves', () => {
  // jsdom does not blur an inert subtree like WebView2. Simulate that part of the save.
  async function activate(button: HTMLElement, key?: string) {
    button.focus();
    if (key) button.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    else button.click();
    button.blur();
    await settle();
  }

  it.each(['global', 'agent'])('follows the same model through repeated %s moves', async (scope) => {
    const chain = [LARGE, BETA_ONE, BETA_TWO];
    profiles(chain);
    const session = renderPages(scope === 'global' ? 'models' : 'agents', {
      settings: scope === 'global' ? globalSettings(...chain) : alphaSettings(...chain),
    });
    await settle();
    if (scope === 'agent') {
      session.openAgent(ALPHA);
      await settle();
    }
    const list = scope === 'global' ? globalBlock() : fallback();
    const handle = (n: number) => list.querySelector<HTMLElement>(`[aria-label^="Reorder Fallback ${n}"]`)!;
    await activate(handle(1), 'ArrowDown');
    expect(document.activeElement).toBe(handle(2));
    await activate(document.activeElement as HTMLElement, 'ArrowDown');
    expect(document.activeElement).toBe(handle(3));
    expect(chainShown(list)).toEqual(['beta-one', 'beta-two', 'alpha-large']);
    await activate(list.querySelector<HTMLElement>('[aria-label^="Move Fallback 3"][aria-label$="up"]')!);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Move Fallback 2 (Alpha Large) up');
    await activate(document.activeElement as HTMLElement);
    expect(document.activeElement).toBe(handle(1));
    expect(chainShown(list)).toEqual(['alpha-large', 'beta-one', 'beta-two']);
  });

  it.each(['global', 'agent', 'host'])('returns to %s Remove on cancel and the empty picker after clearing', async (scope) => {
    profiles([LARGE]);
    const settings = scope === 'global' ? globalSettings(LARGE) : scope === 'agent' ? alphaSettings(LARGE) : globalSettings();
    const session = renderPages(scope === 'global' ? 'models' : 'agents', { settings });
    await settle();
    if (scope !== 'global') {
      session.openAgent(ALPHA);
      await settle();
    }
    const list = scope === 'global' ? globalBlock() : fallback();
    if (scope === 'host') {
      buttonByText(list, 'Edit this list').click();
      flushSync();
    }
    const remove = buttonByText(list, 'Remove');
    await activate(remove);
    expect(document.activeElement).toBe(dialog()!.querySelector('[data-confirm-cancel]'));
    await answer(false);
    expect(document.activeElement).toBe(remove);
    expect(session.onUiChange).not.toHaveBeenCalled();
    expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();
    await activate(remove);
    await answer(true);
    expect(document.activeElement).toBe(list.querySelector('[data-fallback-draft] [data-model-picker-trigger]'));
    expect(ipc.setAgentFallbackChain).toHaveBeenCalledExactlyOnceWith(ALPHA.id, []);
  });

  it('does not take focus back from another control after a delayed write', async () => {
    profiles([LARGE, BETA_TWO]);
    const pending = pendingChain();
    ipc.setAgentFallbackChain.mockReturnValueOnce(pending.promise);
    const session = renderPages('agents', { settings: alphaSettings(LARGE, BETA_TWO) });
    await settle();
    session.openAgent(ALPHA);
    await settle();
    await activate(buttonByText(fallback(), 'Remove'));
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    pending.resolve(ready([BETA_TWO]));
    await settle();
    expect(document.activeElement).toBe(outside);
  });
});

describe('the actual profile list', () => {
  it.each([[BETA_TWO], [BETA_TWO, LARGE]].map((chain) => ({ chain })))(
    'shows existing gateway fallbacks in order with an empty global list ($chain)',
    async ({ chain }) => {
      profiles(chain);
      const session = renderPages('agents');
      await settle();
      session.openAgent(ALPHA);
      await settle();
      expect(text(fallback())).toContain('Set on the gateway.');
      expect(text(fallback())).not.toMatch(/No fallback|Following Models|Apply this list/i);
      expect(rows()).toEqual(chain.map((m) => m.model));
      session.openAgent(BETA);
      await settle();
      expect(text(fallback(BETA))).toContain('Following Models');
      expect(text(fallback(BETA))).toContain('No fallback');
      expect(session.onUiChange).not.toHaveBeenCalled();
      expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();
    },
  );

  it('keeps compact numbered inherited rows and creates an editable override without a gateway write', async () => {
    profiles([LARGE, BETA_TWO], [GAMMA]);
    const session = renderPages('agents', { settings: globalSettings(LARGE, BETA_TWO, GAMMA) });
    await settle();
    session.openAgent(BETA);
    await settle();
    expect(rows(BETA)).toEqual(['gamma-one']);
    expect(text(fallback(BETA))).toContain('Only models offered here');
    session.openAgent(ALPHA);
    await settle();
    expect(text(fallback())).toContain('Following Models');
    expect(rows()).toEqual(['alpha-large', 'beta-two']);
    expect(fallback().querySelector('[data-agent-inherited-chain]')).not.toBeNull();
    buttonByText(fallback(), 'Change for Alpha').click();
    await settle();
    expect(lastSaved(session).agents[0].fallbackModels).toEqual([LARGE, BETA_TWO]);
    expect(chainShown(fallback())).toEqual(['alpha-large', 'beta-two']);
    expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();
    fallback().querySelector<HTMLElement>('[aria-label^="Move Fallback 2"]')!.click();
    await settle();
    expect(dialog()).toBeNull();
    expect(ipc.setAgentFallbackChain).toHaveBeenCalledWith(ALPHA.id, [BETA_TWO, LARGE]);
    expect(lastSaved(session).global).toEqual(globalSettings(LARGE, BETA_TWO, GAMMA).global);
  });

  it('edits the gateway list in place without dropping a custom entry or saving on open', async () => {
    const custom = { provider: 'custom', model: 'extra' };
    profiles([BETA_TWO, custom]);
    const session = renderPages('agents', { settings: alphaSettings(LARGE) });
    await settle();
    session.openAgent(ALPHA);
    await settle();
    buttonByText(fallback(), 'Edit this list').click();
    flushSync();
    expect(chainShown(fallback())).toEqual(['beta-two', 'extra']);
    expect(session.onUiChange).not.toHaveBeenCalled();
    fallback().querySelector<HTMLElement>('[data-fallback-add]')!.click();
    flushSync();
    await pick(fallback().querySelector<HTMLElement>('[data-fallback-draft] button')!, 'Provider Alpha', 'Alpha Large');
    expect(dialog()).toBeNull();
    expect(lastSaved(session).agents[0].fallbackModels).toEqual([BETA_TWO, custom, LARGE]);
    expect(ipc.setAgentFallbackChain).toHaveBeenCalledWith(ALPHA.id, [BETA_TWO, custom, LARGE]);
    expect(chainShown(fallback())).toEqual(['beta-two', 'extra', 'alpha-large']);
  });

  it('recognizes a preserved custom entry alongside filtered global models', async () => {
    const custom = { provider: 'custom', model: 'extra' };
    profiles([custom, LARGE]);
    const session = renderPages('agents', { settings: globalSettings(custom, LARGE, GAMMA) });
    await settle();
    session.openAgent(ALPHA);
    await settle();
    expect(rows()).toEqual(['extra', 'alpha-large']);
    expect(fallback().querySelector('[data-agent-inherited-chain]')).not.toBeNull();
    expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();
  });

  it('keeps a gateway list as an override with Keep it and no gateway mutation', async () => {
    profiles([BETA_TWO, GAMMA]);
    const session = renderPages('agents');
    await settle();
    session.openAgent(ALPHA);
    await settle();
    buttonByText(fallback(), 'Keep it').click();
    await settle();
    expect(lastSaved(session)).toEqual(alphaSettings(BETA_TWO, GAMMA));
    expect(chainShown(fallback())).toEqual(['beta-two', 'gamma-one']);
    expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();
  });

  it('shows an oversized list in full without truncating it for an edit', async () => {
    const long = Array.from({ length: 12 }, (_, i) => ({ provider: 'custom', model: `extra-${i}` }));
    profiles(long);
    const session = renderPages('agents', { settings: alphaSettings(...long.slice(0, 10)) });
    await settle();
    session.openAgent(ALPHA);
    await settle();
    expect(rows()).toHaveLength(12);
    expect(text(fallback())).toContain('Edit this list on the gateway');
    expect(fallback().querySelector('button')).toBeNull();
  });

  it('never sends a fallback update for global or per-agent default changes', async () => {
    profiles([BETA_TWO], [GAMMA]);
    const session = renderPages('models');
    await settle();
    await pick(document.getElementById('agents-global-default')!, 'Provider Beta', 'Beta Two');
    session.showAgents();
    await settle();
    session.openAgent(ALPHA);
    await settle();
    await pick(card(ALPHA).querySelector<HTMLElement>('[data-agent-default] button')!, 'Provider Alpha', 'Alpha Large');
    expect(lastSaved(session).agents[0].fallbackModels).toBeNull();
    expect(lastSaved(session).global.fallbackModels).toEqual([]);
    expect(rows()).toEqual(['beta-two']);
    expect(dialog()).toBeNull();
    expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();
  });
});

describe('clearing fallbacks', () => {
  it("cancels and confirms Use Iris's with an empty global list on a gateway with two backups", async () => {
    const chains = profiles([BETA_TWO, LARGE]);
    const session = renderPages('agents');
    await settle();
    session.openAgent(ALPHA);
    await settle();
    buttonByText(fallback(), "Use Iris's").click();
    await settle();
    expect(text(dialog())).toMatch(/Alpha on Local Host.*Beta Two.*Alpha Large/);
    expect(document.activeElement).toBe(dialog()!.querySelector('[data-confirm-cancel]'));
    await answer(false);
    expect(session.onUiChange).not.toHaveBeenCalled();
    expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();
    expect(chains[ALPHA.id]).toEqual([BETA_TWO, LARGE]);
    buttonByText(fallback(), "Use Iris's").click();
    await settle();
    await answer(true);
    expect(ipc.setAgentFallbackChain).toHaveBeenCalledExactlyOnceWith(ALPHA.id, []);
    expect(text(fallback())).toContain('Following Models');
    expect(text(fallback())).toContain('No fallback');
  });

  it('protects the last saved override even when the gateway is already empty', async () => {
    profiles([]);
    const session = renderPages('agents', { settings: alphaSettings(LARGE) });
    await settle();
    session.openAgent(ALPHA);
    await settle();
    buttonByText(fallback(), 'Keep it').click();
    await settle();
    expect(text(dialog())).toMatch(/saved list for Alpha on Local Host.*Alpha Large/);
    await answer(false);
    expect(session.onUiChange).not.toHaveBeenCalled();
    expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();
  });

  it('confirms only the last removal and keeps an explicitly empty override', async () => {
    profiles([BETA_TWO, LARGE]);
    const session = renderPages('agents', { settings: alphaSettings(BETA_TWO, LARGE) });
    await settle();
    session.openAgent(ALPHA);
    await settle();
    buttonByText(fallback(), 'Remove').click();
    await settle();
    expect(dialog()).toBeNull();
    expect(lastSaved(session)).toEqual(alphaSettings(LARGE));
    buttonByText(fallback(), 'Remove').click();
    await settle();
    expect(text(dialog())).toMatch(/Alpha on Local Host.*Alpha Large/);
    await answer(false);
    expect(ipc.setAgentFallbackChain).toHaveBeenCalledExactlyOnceWith(ALPHA.id, [LARGE]);
    buttonByText(fallback(), 'Remove').click();
    await settle();
    await answer(true);
    expect(lastSaved(session)).toEqual(alphaSettings());
    expect(text(fallback())).toContain('Changed for Alpha');
    expect(ipc.setAgentFallbackChain).toHaveBeenLastCalledWith(ALPHA.id, []);
  });

  it('confirms a per-agent clear of inherited backups and restores the global list with Reset without a prompt', async () => {
    profiles([LARGE]);
    const session = renderPages('agents', { settings: globalSettings(LARGE) });
    await settle();
    session.openAgent(ALPHA);
    await settle();
    buttonByText(fallback(), 'Clear fallbacks').click();
    await settle();
    await answer(true);
    expect(lastSaved(session).agents[0].fallbackModels).toEqual([]);
    buttonByText(fallback(), 'Reset').click();
    await settle();
    expect(dialog()).toBeNull();
    expect(lastSaved(session).agents).toEqual([]);
    expect(ipc.setAgentFallbackChain).toHaveBeenLastCalledWith(ALPHA.id, [LARGE]);
  });

  it('names all affected profiles in one dialog on Models, before the save or any writes', async () => {
    profiles([BETA_ONE], [BETA_ONE]);
    const session = renderPages('models', { settings: globalSettings(BETA_ONE) });
    await settle();
    buttonByText(globalBlock(), 'Remove').click();
    await settle();
    expect(text(dialog())).toMatch(/global list.*Alpha on Local Host.*Beta One.*Beta on Remote Host.*Beta One/);
    await answer(false);
    expect(session.onUiChange).not.toHaveBeenCalled();
    expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();
    buttonByText(globalBlock(), 'Remove').click();
    await settle();
    await answer(true);
    expect(lastSaved(session)).toEqual(globalSettings());
    expect(ipc.setAgentFallbackChain.mock.calls).toEqual([[ALPHA.id, []], [BETA.id, []]]);
  });

  it('confirms a filtered empty replacement even when the global list remains nonempty', async () => {
    profiles([BETA_ONE, LARGE], [BETA_ONE]);
    const session = renderPages('models', { settings: globalSettings(BETA_ONE, LARGE) });
    await settle();
    buttonByText(globalBlock(), 'Remove').click();
    await settle();
    expect(text(dialog())).toMatch(/Beta on Remote Host.*Beta One/);
    expect(text(dialog())).not.toContain('Local Host');
    await answer(false);
    expect(session.onUiChange).not.toHaveBeenCalled();
    expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();
  });
});

describe('safe reconciliation and recovery', () => {
  it('excludes a gateway-specific list from global edits, including a profile changed since opening', async () => {
    const chains = profiles([BETA_TWO], []);
    const session = renderPages('models');
    await settle();
    chains[BETA.id] = [GAMMA];
    await pick(globalBlock().querySelector<HTMLElement>('[data-fallback-draft] button')!, 'Provider Beta', 'Beta One');
    expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();

    session.showAgents();
    await settle();
    session.openAgent(ALPHA);
    await settle();
    expect(rows()).toEqual(['beta-two']);
    session.openAgent(BETA);
    await settle();
    expect(rows(BETA)).toEqual(['gamma-one']);
  });

  it('updates only the inheriting profile and filters the global list for that gateway', async () => {
    profiles([BETA_TWO], [BETA_ONE]);
    const session = renderPages('models', { settings: globalSettings(BETA_ONE, LARGE) });
    await settle();
    globalBlock().querySelector<HTMLElement>('[data-fallback-add]')!.click();
    flushSync();
    await pick(globalBlock().querySelector<HTMLElement>('[data-fallback-draft] button')!, 'Provider Gamma', 'Gamma One');
    expect(ipc.setAgentFallbackChain).toHaveBeenCalledExactlyOnceWith(BETA.id, [BETA_ONE, GAMMA]);
    expect(dialog()).toBeNull();

    session.showAgents();
    await settle();
    session.openAgent(ALPHA);
    await settle();
    expect(rows()).toEqual(['beta-two']);
    session.openAgent(BETA);
    await settle();
    expect(rows(BETA)).toEqual(['beta-one', 'gamma-one']);
  });

  it('skips a loading chain and a read-only profile, then shows the real answers', async () => {
    const pending = pendingChain();
    ipc.getAgentFallbackChain.mockImplementation(async (id: string) =>
      id === ALPHA.id ? pending.promise : { ...ready([GAMMA]), writable: false });

    // On Models: global edit skips loading Alpha and read-only Beta.
    const session = renderPages('models');
    await settle();
    await pick(globalBlock().querySelector<HTMLElement>('[data-fallback-draft] button')!, 'Provider Beta', 'Beta One');
    expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();

    // On Agents: loading Alpha shows "Checking fallbacks", read-only Beta has no buttons, then Alpha resolves.
    session.showAgents();
    await settle();
    session.openAgent(ALPHA);
    await settle();
    expect(text(fallback())).toContain('Checking fallbacks');
    expect(text(fallback())).not.toContain('No fallback');
    session.openAgent(BETA);
    await settle();
    expect(text(fallback(BETA))).toContain('Read-only');
    expect(rows(BETA)).toEqual(['gamma-one']);
    expect(fallback(BETA).querySelector('button')).toBeNull();

    session.openAgent(ALPHA);
    await settle();
    pending.resolve(ready([BETA_TWO]));
    await settle();
    expect(rows()).toEqual(['beta-two']);
    expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();
  });

  it('does not invent a chain when the bridge is absent or the read fails, and recovers by reading only', async () => {
    vi.useFakeTimers();
    ipc.getAgentFallbackChain.mockRejectedValueOnce(new Error('offline'));
    ipc.getHostsHealth.mockResolvedValue([{ hostId: ALPHA.hostId, online: true }]);
    const session = renderPages('agents', { settings: globalSettings(LARGE) });
    await vi.advanceTimersByTimeAsync(0);
    flushSync();

    session.openAgent(BETA);
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
    expect(text(fallback(BETA))).toContain('keeps its own fallback configuration');
    expect(rows(BETA)).toEqual([]);

    session.openAgent(ALPHA);
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
    expect(text(fallback())).toContain('Could not verify');
    expect(rows()).toEqual([]);

    profiles([BETA_TWO]);
    await vi.advanceTimersByTimeAsync(10500);
    flushSync();
    expect(rows()).toEqual(['beta-two']);
    expect(session.onUiChange).not.toHaveBeenCalled();
    expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();
  });

  it('does not overwrite a gateway changed during confirmation', async () => {
    const chains = profiles([BETA_TWO]);
    const session = renderPages('agents');
    await settle();
    session.openAgent(ALPHA);
    await settle();
    buttonByText(fallback(), "Use Iris's").click();
    await settle();
    chains[ALPHA.id] = [LARGE];
    await answer(true);
    expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();
    expect(rows()).toEqual(['alpha-large']);
    expect(text(fallback())).toContain('Review it before retrying');
  });

  it('leaves the confirmed list alone if local persistence fails', async () => {
    profiles([BETA_TWO]);
    const session = renderPages('agents', { settings: alphaSettings(BETA_TWO) });
    await settle();
    session.openAgent(ALPHA);
    await settle();
    session.onUiChange.mockRejectedValueOnce(new Error('save failed'));
    buttonByText(fallback(), 'Remove').click();
    await settle();
    await answer(true);
    expect(rows()).toEqual(['beta-two']);
    expect(text(document.querySelector('[role="alert"]'))).toContain('save failed');
    expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();
  });

  it('shows the last confirmed rows during a write and rechecks a failed write before an explicit retry', async () => {
    profiles([BETA_TWO]);
    const pending = pendingChain();
    ipc.setAgentFallbackChain.mockReturnValueOnce(pending.promise);
    const session = renderPages('agents', { settings: globalSettings(LARGE) });
    await settle();
    session.openAgent(ALPHA);
    await settle();
    buttonByText(fallback(), "Use Iris's").click();
    await settle();
    expect(text(fallback())).toContain('Updating Local Host');
    expect(rows()).toEqual(['beta-two']);
    pending.reject(new Error('HTTP 409'));
    await settle();
    expect(text(fallback())).toContain('HTTP 409');
    expect(rows()).toEqual(['beta-two']);
    buttonByText(fallback(), 'Retry with Alpha Large').click();
    await settle();
    expect(rows()).toEqual(['alpha-large']);
    expect(fallback().querySelector('[data-agent-host-chain-error]')).toBeNull();
    expect(ipc.setAgentFallbackChain).toHaveBeenCalledTimes(2);
  });

  it('recomputes the filtered target on retry and never schedules a cancelled clear', async () => {
    profiles([BETA_TWO]);
    ipc.setAgentFallbackChain.mockRejectedValueOnce(new Error('timeout'));
    ipc.getHostsHealth.mockResolvedValue([{ hostId: ALPHA.hostId, online: true }]);
    const session = renderPages('agents', { settings: globalSettings(LARGE) });
    await settle();
    session.openAgent(ALPHA);
    await settle();
    buttonByText(fallback(), "Use Iris's").click();
    await settle();
    ipc.getModelOptions.mockResolvedValue(REMOTE_OPTIONS);
    buttonByText(fallback(), 'Retry with').click();
    await settle();
    expect(text(dialog())).toMatch(/Alpha on Local Host.*Beta Two/);
    await answer(false);
    expect(ipc.setAgentFallbackChain).toHaveBeenCalledExactlyOnceWith(ALPHA.id, [LARGE]);
    expect(session.onUiChange).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual(['beta-two']);
    buttonByText(fallback(), 'Retry clearing').click();
    await settle();
    await answer(true);
    expect(ipc.setAgentFallbackChain).toHaveBeenLastCalledWith(ALPHA.id, []);
    expect(rows()).toEqual([]);
  });

  it('requires fresh confirmation after a failed clear, with no automatic retry across recovery ticks', async () => {
    vi.useFakeTimers();
    profiles([BETA_TWO]);
    ipc.setAgentFallbackChain.mockRejectedValueOnce(new Error('timeout'));
    ipc.getHostsHealth.mockResolvedValue([{ hostId: ALPHA.hostId, online: true }]);
    const session = renderPages('agents', { settings: alphaSettings(BETA_TWO) });
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
    session.openAgent(ALPHA);
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
    buttonByText(fallback(), 'Remove').click();
    await vi.advanceTimersByTimeAsync(0);
    settleConfirmDialog(true);
    await vi.advanceTimersByTimeAsync(25000);
    expect(ipc.setAgentFallbackChain).toHaveBeenCalledTimes(1);
    buttonByText(fallback(), 'Retry clearing').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(text(dialog())).toContain('Beta Two');
    settleConfirmDialog(false);
    await vi.advanceTimersByTimeAsync(25000);
    expect(rows()).toEqual(['beta-two']);
    expect(session.onUiChange).toHaveBeenCalledTimes(1);
    expect(ipc.setAgentFallbackChain).toHaveBeenCalledTimes(1);
  });
});

describe('sub-agent default model & reasoning effort', () => {
  const readyDefaults = (cfg: SubagentModelConfig, writable = true): GatewayDelegationDefaults => ({
    bridgeAvailable: true,
    writable,
    provider: cfg.model?.provider ?? null,
    model: cfg.model?.model ?? null,
    reasoningEffort: cfg.reasoningEffort,
  });

  function delegationProfiles(
    alpha: SubagentModelConfig = { model: null, reasoningEffort: null },
    beta: SubagentModelConfig = { model: null, reasoningEffort: null },
  ) {
    const state: Record<string, SubagentModelConfig> = { [ALPHA.id]: alpha, [BETA.id]: beta };
    ipc.getAgentDelegationDefaults.mockImplementation(async (id: string) => readyDefaults(state[id]));
    ipc.setAgentDelegationDefaults.mockImplementation(async (id: string, next: SubagentModelConfig) => {
      state[id] = next;
      return readyDefaults(next);
    });
    return state;
  }

  const subRow = (agent = ALPHA) => card(agent).querySelector<HTMLElement>('[data-agent-subagent]')!;

  it('defaults to Same as agent + Inherit effort globally and syncs global effort-only overrides to inheriting gateways', async () => {
    const state = delegationProfiles();
    const session = renderPages('models');
    await settle();

    const globalRow = globalBlock().querySelector<HTMLElement>('[data-global-subagent]')!;
    expect(text(globalRow.querySelector('[data-model-picker-trigger]'))).toContain('Same as agent');
    const effortSelect = globalRow.querySelector<HTMLSelectElement>('[data-global-subagent-effort]')!;
    expect(effortSelect.value).toBe('');

    effortSelect.value = 'low';
    effortSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();

    expect(lastSaved(session).global.subagentModel).toEqual({ model: null, reasoningEffort: 'low' });
    expect(ipc.setAgentDelegationDefaults.mock.calls).toEqual([
      [ALPHA.id, { model: null, reasoningEffort: 'low' }],
      [BETA.id, { model: null, reasoningEffort: 'low' }],
    ]);
    expect(state[ALPHA.id]).toEqual({ model: null, reasoningEffort: 'low' });
    expect(state[BETA.id]).toEqual({ model: null, reasoningEffort: 'low' });
  });

  it("syncs a pinned global model only where offered and leaves gateway-drifted agents untouched, supporting Keep it and Use Iris's", async () => {
    const state = delegationProfiles(
      { model: null, reasoningEffort: null },
      { model: GAMMA, reasoningEffort: 'high' }, // drifted directly on Remote Host
    );
    const session = renderPages('models');
    await settle();

    // Pick Beta Two globally (with Inherit effort preserved).
    await pick(
      globalBlock().querySelector<HTMLElement>('[data-global-subagent] [data-model-picker-trigger]')!,
      'Provider Beta',
      'Beta Two',
    );
    expect(lastSaved(session).global.subagentModel).toEqual({ model: BETA_TWO, reasoningEffort: null });
    // Only Alpha (inheriting) was updated; drifted Beta was left untouched.
    expect(ipc.setAgentDelegationDefaults).toHaveBeenCalledExactlyOnceWith(ALPHA.id, {
      model: BETA_TWO,
      reasoningEffort: null,
    });
    expect(state[BETA.id]).toEqual({ model: GAMMA, reasoningEffort: 'high' });

    // Open Beta's real AgentDetailPage: shows Set on the gateway with Keep it and Use Iris's.
    session.showAgents();
    await settle();
    session.openAgent(BETA);
    await settle();
    expect(subRow(BETA).getAttribute('data-agent-subagent')).toBe('host');
    expect(subRow(BETA).querySelector('[data-agent-subagent-host-differs]')).not.toBeNull();

    // Keep it adopts Beta's gateway setting in Iris without writing to Beta's gateway.
    subRow(BETA).querySelector<HTMLButtonElement>('[data-agent-adopt-subagent]')!.click();
    await settle();
    expect(lastSaved(session).agents).toContainEqual({
      hostId: BETA.hostId,
      agentId: BETA.id,
      defaultModel: null,
      fallbackModels: null,
      subagentModel: { model: GAMMA, reasoningEffort: 'high' },
      computerUse: null,
    });
    expect(ipc.setAgentDelegationDefaults).toHaveBeenCalledTimes(1);

    // Reset clears Beta's override and falls back to model: null (since Beta lacks Beta Two).
    subRow(BETA).querySelector<HTMLButtonElement>('[data-agent-clear-subagent]')!.click();
    await settle();
    expect(lastSaved(session).agents).toEqual([]);
    expect(ipc.setAgentDelegationDefaults).toHaveBeenLastCalledWith(BETA.id, {
      model: null,
      reasoningEffort: null,
    });
    expect(text(card(BETA).querySelector('[data-agent-warning="subagent"]'))).toContain('Not offered');
  });

  it('supports per-agent explicit Same as agent override despite a global sub-agent model', async () => {
    delegationProfiles({ model: BETA_ONE, reasoningEffort: 'medium' }, { model: BETA_ONE, reasoningEffort: 'medium' });
    const session = renderPages('agents', {
      settings: {
        global: { defaultModel: null, fallbackModels: [], subagentModel: { model: BETA_ONE, reasoningEffort: 'medium' } },
        agents: [],
      },
    });
    await settle();
    session.openAgent(ALPHA);
    await settle();

    // Open Alpha's sub-agent picker and click "Same as agent".
    subRow(ALPHA).querySelector<HTMLElement>('[data-model-picker-trigger]')!.click();
    await settle();
    popover()!.querySelector<HTMLButtonElement>('[data-picker-default]')!.click();
    await settle();

    // Alpha now overrides global with model: null (effort carried as medium, editable via compact Effort select).
    expect(lastSaved(session).agents[0].subagentModel).toEqual({ model: null, reasoningEffort: 'medium' });
    expect(ipc.setAgentDelegationDefaults).toHaveBeenLastCalledWith(ALPHA.id, {
      model: null,
      reasoningEffort: 'medium',
    });

    // Clear effort to Inherit via the compact Effort dropdown.
    const effortSelect = subRow(ALPHA).querySelector<HTMLSelectElement>('[data-agent-subagent-effort]')!;
    effortSelect.value = '';
    effortSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();

    // Explicit { model: null, reasoningEffort: null } override is retained so Alpha stays Same as agent.
    expect(lastSaved(session).agents[0].subagentModel).toEqual({ model: null, reasoningEffort: null });
    expect(ipc.setAgentDelegationDefaults).toHaveBeenLastCalledWith(ALPHA.id, {
      model: null,
      reasoningEffort: null,
    });
  });

  const differing = () =>
    [...globalBlock().querySelectorAll<HTMLElement>('[data-differs-agent]')].map((el) => el.dataset.differsAgent);

  it('names the agents that do not follow the global row on Models, and matches one on request', async () => {
    const state = delegationProfiles(undefined, { model: GAMMA, reasoningEffort: 'max' });
    renderPages('models');
    await settle();

    expect(differing()).toEqual([BETA.id]);
    const row = globalBlock().querySelector<HTMLElement>(`[data-differs-agent="${BETA.id}"]`)!;
    expect(text(row)).toContain('Beta on Remote Host: Gamma One (provider-gamma) · Max');
    expect(ipc.setAgentDelegationDefaults).not.toHaveBeenCalled();

    buttonByText(row, 'Match').click();
    await settle();

    expect(ipc.setAgentDelegationDefaults).toHaveBeenCalledExactlyOnceWith(BETA.id, {
      model: null,
      reasoningEffort: null,
    });
    expect(state[BETA.id]).toEqual({ model: null, reasoningEffort: null });
    expect(differing()).toEqual([]);
  });

  it('keeps naming an agent whose different setting is saved in Iris, and drops it on Match', async () => {
    delegationProfiles({ model: LARGE, reasoningEffort: null });
    const session = renderPages('models', {
      settings: {
        ...EMPTY_AGENT_SETTINGS,
        agents: [
          {
            hostId: ALPHA.hostId,
            agentId: ALPHA.id,
            defaultModel: null,
            fallbackModels: null,
            subagentModel: { model: LARGE, reasoningEffort: null },
            computerUse: null,
          },
        ],
      },
    });
    await settle();
    expect(differing()).toEqual([ALPHA.id]);

    buttonByText(globalBlock().querySelector(`[data-differs-agent="${ALPHA.id}"]`)!, 'Match').click();
    await settle();
    expect(lastSaved(session).agents).toEqual([]);
    expect(differing()).toEqual([]);
  });

  it('does not call an agent different because its gateway lacks the global model', async () => {
    delegationProfiles({ model: BETA_TWO, reasoningEffort: null }, { model: null, reasoningEffort: null });
    renderPages('models', {
      settings: {
        ...EMPTY_AGENT_SETTINGS,
        global: { ...EMPTY_AGENT_SETTINGS.global, subagentModel: { model: BETA_TWO, reasoningEffort: null } },
      },
    });
    await settle();
    expect(differing()).toEqual([]);
  });

  it('says which agents it could not check', async () => {
    delegationProfiles();
    const answerImpl = ipc.getAgentDelegationDefaults.getMockImplementation()!;
    ipc.getAgentDelegationDefaults.mockImplementation(async (id: string) => {
      if (id === BETA.id) throw new Error('offline');
      return answerImpl(id);
    });
    renderPages('models');
    await settle();
    expect(differing()).toEqual([]);
    expect(text(globalBlock().querySelector('[data-global-subagent-unverified]'))).toContain('Could not check: Beta.');
  });

  it('degrades cleanly when bridgeAvailable is false', async () => {
    const session = renderPages('agents');
    await settle();
    session.openAgent(ALPHA);
    await settle();
    expect(subRow(ALPHA).getAttribute('data-agent-host-delegation')).toBe('absent');
    expect(text(subRow(ALPHA))).toContain('keeps its own sub-agent settings');
    expect(ipc.setAgentDelegationDefaults).not.toHaveBeenCalled();
  });

  it('never overwrites a gateway with a custom-endpoint sub-agent setup on global edits', async () => {
    ipc.getAgentDelegationDefaults.mockImplementation(async (id: string) =>
      id === ALPHA.id
        ? {
            bridgeAvailable: true,
            writable: true,
            customEndpoint: false,
            provider: null,
            model: null,
            reasoningEffort: null,
          }
        : {
            bridgeAvailable: true,
            writable: true,
            customEndpoint: true,
            provider: null,
            model: null,
            reasoningEffort: null,
          },
    );
    ipc.setAgentDelegationDefaults.mockImplementation(async (_id: string, next: SubagentModelConfig) =>
      readyDefaults(next),
    );
    const session = renderPages('models');
    await settle();

    // Named beside the global row, without an action that could not be carried out.
    const differs = globalBlock().querySelector<HTMLElement>(`[data-differs-agent="${BETA.id}"]`)!;
    expect(text(differs)).toContain('a custom endpoint set on the gateway');
    expect(differs.querySelector('button')).toBeNull();

    // Global effort-only edit updates Alpha, never touching Beta's custom endpoint.
    const effortSelect = globalBlock().querySelector<HTMLSelectElement>('[data-global-subagent-effort]')!;
    effortSelect.value = 'low';
    effortSelect.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();

    expect(ipc.setAgentDelegationDefaults).toHaveBeenCalledExactlyOnceWith(ALPHA.id, {
      model: null,
      reasoningEffort: 'low',
    });

    // Opening Beta on Agents shows Set on the gateway + custom endpoint text.
    session.showAgents();
    await settle();
    session.openAgent(BETA);
    await settle();
    expect(subRow(BETA).getAttribute('data-agent-subagent')).toBe('host');
    expect(subRow(BETA).querySelector('[data-agent-subagent-host-differs]')).not.toBeNull();
  });
});

describe('computer use model settings', () => {
  function readyToolRoutes(
    route: ComputerUseRouteConfig | null,
    opts: { supported?: boolean; writable?: boolean; mcpServers?: Array<{ name: string; enabled: boolean }> } = {},
  ): GatewayToolRoutes {
    return {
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
    };
  }

  function toolRouteProfiles(
    alpha: ComputerUseRouteConfig | null = null,
    beta: ComputerUseRouteConfig | null = null,
  ) {
    const state: Record<string, ComputerUseRouteConfig | null> = {
      [ALPHA.id]: alpha,
      [BETA.id]: beta,
    };
    ipc.getAgentToolRoutes.mockImplementation(async (id: string) => readyToolRoutes(state[id]));
    ipc.setAgentToolRoutes.mockImplementation(
      async (id: string, next: ComputerUseRouteConfig | null) => {
        state[id] = next;
        return readyToolRoutes(next);
      },
    );
    return state;
  }

  const cuRow = (agent = ALPHA) =>
    card(agent).querySelector<HTMLElement>('[data-agent-computer-use]')!;

  it('syncs global computer-use model and activation to inheriting gateways and skips gateways that do not offer it', async () => {
    const state = toolRouteProfiles();
    const session = renderPages('models');
    await settle();

    // Pick Beta Two globally (offered on Alpha, not offered on Beta).
    await pick(
      globalBlock().querySelector<HTMLElement>('[data-global-computer-use] [data-model-picker-trigger]')!,
      'Provider Beta',
      'Beta Two',
    );
    expect(lastSaved(session).global.computerUse).toMatchObject({
      enabled: true,
      model: BETA_TWO,
      includeBuiltinTools: true,
      activation: 'second_call',
    });
    expect(ipc.setAgentToolRoutes).toHaveBeenCalledExactlyOnceWith(
      ALPHA.id,
      expect.objectContaining({ enabled: true, model: BETA_TWO, activation: 'second_call' }),
    );
    expect(state[BETA.id]).toBeNull();

    // Switch global activation to immediate -> updates Alpha on gateway too.
    const activation = globalBlock().querySelector<HTMLSelectElement>(
      '[data-global-computer-use] [data-computer-use-activation]',
    )!;
    activation.value = 'immediate';
    activation.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(lastSaved(session).global.computerUse?.activation).toBe('immediate');
    expect(state[ALPHA.id]?.activation).toBe('immediate');

    // Beta's real AgentDetailPage warns that Remote Host does not offer the global computer-use model.
    session.showAgents();
    await settle();
    session.openAgent(BETA);
    await settle();
    expect(text(card(BETA).querySelector('[data-agent-warning="computer-use"]'))).toContain('Not offered');
  });

  it('lets an agent override MCP server chips under Advanced without overwriting other agents', async () => {
    const state = toolRouteProfiles(
      {
        enabled: true,
        model: BETA_ONE,
        reasoningEffort: 'low',
        includeBuiltinTools: true,
        mcpServers: [],
        extraTools: [],
        exitTools: [],
        activation: 'second_call',
      },
      null,
    );
    const session = renderPages('agents', {
      settings: {
        global: {
          defaultModel: null,
          fallbackModels: [],
          computerUse: {
            enabled: true,
            model: BETA_ONE,
            reasoningEffort: 'low',
            includeBuiltinTools: true,
            mcpServers: [],
            extraTools: [],
            exitTools: [],
            activation: 'second_call',
          },
        },
        agents: [],
      },
    });
    await settle();
    session.openAgent(ALPHA);
    await settle();

    // Computer use tools live inside the Advanced disclosure on AgentDetailPage.
    const adv = document.querySelector<HTMLDetailsElement>('[data-agent-advanced]')!;
    expect(adv.open).toBe(false);
    adv.querySelector('summary')!.click();
    flushSync();

    const chip = adv.querySelector<HTMLButtonElement>('[data-computer-use-mcp="browser-tools"]')!;
    chip.click();
    await settle();
    expect(lastSaved(session).agents[0].computerUse?.mcpServers).toEqual(['browser-tools']);
    expect(state[ALPHA.id]?.mcpServers).toEqual(['browser-tools']);
  });

  const globalRow = () => globalBlock().querySelector('[data-global-computer-use]');
  const SAVED: ComputerUseRouteConfig = {
    enabled: true,
    model: BETA_ONE,
    reasoningEffort: null,
    includeBuiltinTools: true,
    mcpServers: [],
    extraTools: [],
    exitTools: [],
    activation: 'second_call',
  };
  const SAVED_SETTINGS = {
    global: { defaultModel: null, fallbackModels: [], computerUse: SAVED },
    agents: [],
  };

  it.each([
    ['the bridge is absent', NO_TOOL_ROUTES_PLUGIN],
    ['the gateway does not support it', { ...NO_TOOL_ROUTES_PLUGIN, bridgeAvailable: true, writable: true }],
  ])('hides the setting everywhere when %s, and leaves a saved choice alone', async (_, answer) => {
    ipc.getAgentToolRoutes.mockResolvedValue(answer);
    const session = renderPages('models', { settings: SAVED_SETTINGS });
    await settle();
    expect(globalRow()).toBeNull();

    session.showAgents();
    await settle();
    session.openAgent(ALPHA);
    await settle();
    expect(cuRow(ALPHA)).toBeNull();
    session.openAgent(BETA);
    await settle();
    expect(cuRow(BETA)).toBeNull();
    expect(session.onUiChange).not.toHaveBeenCalled();
    expect(ipc.setAgentToolRoutes).not.toHaveBeenCalled();
  });

  it('shows it only on the agent whose gateway supports it, and under All agents on Models', async () => {
    ipc.getAgentToolRoutes.mockImplementation(async (id: string) =>
      readyToolRoutes(null, { supported: id === ALPHA.id }),
    );
    const session = renderPages('models');
    expect(globalRow()).toBeNull(); // nothing has answered yet
    await settle();
    expect(globalRow()).not.toBeNull();

    session.showAgents();
    await settle();
    session.openAgent(ALPHA);
    await settle();
    expect(cuRow(ALPHA)).not.toBeNull();
    session.openAgent(BETA);
    await settle();
    expect(cuRow(BETA)).toBeNull();
  });

  it('stays hidden while a gateway has never answered', async () => {
    ipc.getAgentToolRoutes.mockRejectedValue(new Error('offline'));
    const session = renderPages('models', { settings: SAVED_SETTINGS });
    await settle();
    expect(globalRow()).toBeNull();
    session.showAgents();
    await settle();
    session.openAgent(ALPHA);
    await settle();
    expect(cuRow(ALPHA)).toBeNull();
  });

  it('keeps the row when a supporting gateway drops out while the page is open', async () => {
    toolRouteProfiles(SAVED, null);
    const session = renderPages('agents', { settings: SAVED_SETTINGS });
    await settle();
    session.openAgent(ALPHA);
    await settle();

    ipc.getAgentToolRoutes.mockRejectedValue(new Error('offline'));
    // An edit re-reads the gateway first, and now cannot.
    const activation = cuRow(ALPHA).querySelector<HTMLSelectElement>('[data-computer-use-activation]')!;
    activation.value = 'immediate';
    activation.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(cuRow(ALPHA)).not.toBeNull();
    expect(text(cuRow(ALPHA))).toContain('Could not verify computer-use settings');
  });
});

describe('host-batched loading and isolation', () => {
  it('loads a multi-gateway roster with exactly one bundled RPC per gateway instead of 5xN individual calls', async () => {
    const hosts: HostConfig[] = [
      { id: 'host-0', name: 'Host 0', baseUrl: 'http://127.0.0.1:19000', secretRef: 'iris:host:host-0' },
      { id: 'host-1', name: 'Host 1', baseUrl: 'http://127.0.0.1:19001', secretRef: 'iris:host:host-1' },
      { id: 'host-2', name: 'Host 2', baseUrl: 'http://127.0.0.1:19002', secretRef: 'iris:host:host-2' },
    ];
    const agents: AgentConfig[] = hosts.flatMap((h, hi) =>
      Array.from({ length: 4 }, (_, ai) => ({
        id: `agent-${hi}-${ai}`,
        hostId: h.id,
        profile: ai === 0 ? null : `p-${ai}`,
        name: `Agent ${hi}-${ai}`,
        color: '#6366f1',
        defaultProject: null,
      })),
    );
    ipc.getAgentModelsBundle.mockImplementation(async (agentIds: string[]) =>
      agentIds.map((agentId) => ({
        agentId,
        modelOptions: LOCAL_OPTIONS,
        modelOptionsError: null,
        fallbackChain: NO_PLUGIN,
        delegationDefaults: NO_DELEGATION_PLUGIN,
        toolRoutes: NO_TOOL_ROUTES_PLUGIN,
        delegationRouting: null,
      })),
    );

    renderPages('agents', { hosts, agents });
    await settle();

    // Count guard: 12 agents across 3 gateways -> 3 gateway-batched RPCs, 0 direct per-agent reads.
    expect(ipc.getAgentModelsBundle).toHaveBeenCalledTimes(3);
    expect(ipc.getAgentModelsBundle.mock.calls.map(([ids]) => ids)).toEqual([
      ['agent-0-0', 'agent-0-1', 'agent-0-2', 'agent-0-3'],
      ['agent-1-0', 'agent-1-1', 'agent-1-2', 'agent-1-3'],
      ['agent-2-0', 'agent-2-1', 'agent-2-2', 'agent-2-3'],
    ]);
    expect(ipc.getModelOptions).not.toHaveBeenCalled();
    expect(ipc.getAgentFallbackChain).not.toHaveBeenCalled();
    expect(ipc.getAgentDelegationDefaults).not.toHaveBeenCalled();
    expect(ipc.getAgentToolRoutes).not.toHaveBeenCalled();
    expect(document.querySelectorAll('[data-agent-row]')).toHaveLength(12);
  });

  it('renders healthy gateways immediately while another gateway bundle is still pending', async () => {
    let resolveHung: ((value: unknown) => void) | null = null;
    ipc.getAgentModelsBundle.mockImplementation((agentIds: string[]) => {
      if (agentIds.includes(BETA.id)) {
        return new Promise((resolve) => {
          resolveHung = resolve;
        });
      }
      return Promise.resolve(
        agentIds.map((agentId) => ({
          agentId,
          modelOptions: LOCAL_OPTIONS,
          modelOptionsError: null,
          fallbackChain: NO_PLUGIN,
          delegationDefaults: NO_DELEGATION_PLUGIN,
          toolRoutes: NO_TOOL_ROUTES_PLUGIN,
          delegationRouting: null,
        })),
      );
    });

    const session = renderPages('agents');
    await settle();

    // Local gateway is already rendered while Remote gateway is still hung.
    session.openAgent(ALPHA);
    await settle();
    expect(text(card(ALPHA).querySelector('[data-agent-default] [data-model-picker-trigger]'))).toMatch(
      /Alpha Small.*Gateway default/,
    );
    expect(resolveHung).not.toBeNull();

    // Resolving the slow gateway later populates Beta without disturbing Alpha.
    resolveHung!([
      {
        agentId: BETA.id,
        modelOptions: REMOTE_OPTIONS,
        modelOptionsError: null,
        fallbackChain: NO_PLUGIN,
        delegationDefaults: NO_DELEGATION_PLUGIN,
        toolRoutes: NO_TOOL_ROUTES_PLUGIN,
        delegationRouting: null,
      },
    ]);
    await settle();
    session.openAgent(BETA);
    await settle();
    expect(text(card(BETA).querySelector('[data-agent-default] [data-model-picker-trigger]'))).toMatch(
      /Beta One.*Gateway default/,
    );
  });

  it('keeps distinct per-agent catalogs isolated when two profiles share one gateway', async () => {
    const alphaTwo: AgentConfig = { ...ALPHA, id: 'agent-alpha-2', profile: 'alt', name: 'Alpha Two' };
    ipc.getAgentModelsBundle.mockResolvedValueOnce([
      {
        agentId: ALPHA.id,
        modelOptions: LOCAL_OPTIONS,
        modelOptionsError: null,
        fallbackChain: NO_PLUGIN,
        delegationDefaults: NO_DELEGATION_PLUGIN,
        toolRoutes: NO_TOOL_ROUTES_PLUGIN,
        delegationRouting: null,
      },
      {
        agentId: alphaTwo.id,
        modelOptions: REMOTE_OPTIONS,
        modelOptionsError: null,
        fallbackChain: NO_PLUGIN,
        delegationDefaults: NO_DELEGATION_PLUGIN,
        toolRoutes: NO_TOOL_ROUTES_PLUGIN,
        delegationRouting: null,
      },
    ]);

    const session = renderPages('agents', { hosts: [HOSTS[0]], agents: [ALPHA, alphaTwo] });
    await settle();

    expect(ipc.getAgentModelsBundle).toHaveBeenCalledTimes(1);
    session.openAgent(ALPHA);
    await settle();
    expect(text(card(ALPHA).querySelector('[data-agent-default] [data-model-picker-trigger]'))).toMatch(
      /Alpha Small.*Gateway default/,
    );
    session.openAgent(alphaTwo);
    await settle();
    expect(text(card(alphaTwo).querySelector('[data-agent-default] [data-model-picker-trigger]'))).toMatch(
      /Beta One.*Gateway default/,
    );
  });

  it('ignores late bundle responses after unmount without errors', async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    ipc.getAgentModelsBundle.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );

    renderPages('agents');
    await settle();
    expect(resolvers).toHaveLength(2);

    // Unmount before either gateway finishes.
    for (const component of mounted.splice(0)) unmount(component);
    resolvers[0]([
      {
        agentId: ALPHA.id,
        modelOptions: LOCAL_OPTIONS,
        modelOptionsError: null,
        fallbackChain: NO_PLUGIN,
        delegationDefaults: NO_DELEGATION_PLUGIN,
        toolRoutes: NO_TOOL_ROUTES_PLUGIN,
        delegationRouting: null,
      },
    ]);
    resolvers[1]([
      {
        agentId: BETA.id,
        modelOptions: REMOTE_OPTIONS,
        modelOptionsError: null,
        fallbackChain: NO_PLUGIN,
        delegationDefaults: NO_DELEGATION_PLUGIN,
        toolRoutes: NO_TOOL_ROUTES_PLUGIN,
        delegationRouting: null,
      },
    ]);
    await settle();
    expect(document.querySelector('[data-agent-row]')).toBeNull();
  });

  it('preselects the requested gateway and populates profile suggestions when opened from Gateways', async () => {
    workspaceIpc.listHostProfiles.mockImplementation(async (hostId: string) =>
      hostId === 'host-remote'
        ? { profiles: ['research', 'writing'], source: 'gateway' }
        : { profiles: [], source: 'none' },
    );
    settingsFocus.openAddAgent('host-remote');
    renderPages('agents');
    await settle();

    const hostSelect = document.getElementById('agent-new-host') as HTMLSelectElement | null;
    expect(hostSelect).not.toBeNull();
    expect(hostSelect!.value).toBe('host-remote');
    expect(workspaceIpc.listHostProfiles).toHaveBeenCalledWith('host-remote');

    const suggestions = document.querySelector('[data-agent-profile-suggestions]');
    expect(suggestions?.textContent).toContain('research');
    expect(suggestions?.textContent).toContain('writing');

    // Clicking a suggestion fills the profile input, and typing a custom name still works.
    const profileInput = document.getElementById('agent-new-profile') as HTMLInputElement;
    buttonByText(suggestions!, 'research').click();
    flushSync();
    expect(profileInput.value).toBe('research');

    profileInput.value = 'custom-worker';
    profileInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(profileInput.value).toBe('custom-worker');
  });
});
