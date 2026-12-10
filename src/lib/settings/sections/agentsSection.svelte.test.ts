// @vitest-environment jsdom
/**
 * Settings → Agents, mounted for real over an invented roster: the global block, the
 * per-agent cards (inherited and overridden values), the fallback list (add, remove,
 * reorder, duplicates) and the chain kept on each agent's gateway.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_AGENT_SETTINGS } from '../../agentModels';
import type {
  AgentConfig,
  AgentSettings,
  FavoriteModel,
  GatewayFallbackChain,
  HostConfig,
  ModelOptionsResponse,
  ModelProviderOption,
} from '../../types';
import AgentsSection from './AgentsSection.svelte';

const ipc = vi.hoisted(() => ({
  getModelOptions: vi.fn(),
  getHostsHealth: vi.fn(),
  getAgentFallbackChain: vi.fn(),
  setAgentFallbackChain: vi.fn(),
}));
vi.mock('../../ipc', () => ipc);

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

const mounted: Array<Record<string, unknown>> = [];

interface Overrides {
  settings?: AgentSettings;
  hosts?: HostConfig[];
  agents?: AgentConfig[];
}

function renderSection(overrides: Overrides = {}) {
  const props = $state({
    ui: { agentSettings: overrides.settings ?? EMPTY_AGENT_SETTINGS, favoriteModels: [] as FavoriteModel[] },
    config: { hosts: overrides.hosts ?? HOSTS, agents: overrides.agents ?? [ALPHA, BETA] },
    onUiChange: vi.fn(async (patch: { agentSettings?: AgentSettings; favoriteModels?: FavoriteModel[] }) => {
      props.ui = { ...props.ui, ...patch };
    }),
  });
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(AgentsSection, { target, props }));
  flushSync();
  return props;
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

const lastSaved = (props: ReturnType<typeof renderSection>): AgentSettings =>
  props.onUiChange.mock.calls.filter(([patch]) => patch.agentSettings).at(-1)![0].agentSettings!;

/** The models of a fallback list as shown, in order. */
function chainShown(root: ParentNode): string[] {
  return [...root.querySelectorAll('[data-fallback-entry] [data-model-picker-trigger] [data-model-id]')].map(
    (el) => el.getAttribute('data-model-id')!,
  );
}

beforeEach(() => {
  for (const fn of Object.values(ipc)) fn.mockReset();
  ipc.getModelOptions.mockImplementation(async (agentId: string) => {
    if (agentId === 'agent-alpha') return LOCAL_OPTIONS;
    if (agentId === 'agent-beta') return REMOTE_OPTIONS;
    throw new Error('Gateway is offline.');
  });
  ipc.getHostsHealth.mockResolvedValue([]);
  ipc.getAgentFallbackChain.mockResolvedValue(NO_PLUGIN);
  ipc.setAgentFallbackChain.mockResolvedValue(NO_PLUGIN);
});

afterEach(() => {
  for (const component of mounted.splice(0)) unmount(component);
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('layout', () => {
  it('shows the global block first, then a card per agent grouped by host', async () => {
    renderSection();
    await settle();
    expect(text(globalBlock().querySelector('h2'))).toBe('All agents');
    expect([...document.querySelectorAll('[data-agents-host]')].map((h) => text(h))).toEqual([
      'Local Host',
      'Remote Host',
    ]);
    expect([...document.querySelectorAll('[data-agent-card]')].map((c) => c.getAttribute('data-agent-card'))).toEqual([
      'host-local/agent-alpha',
      'host-remote/agent-beta',
    ]);
    // The global block comes before every card.
    const first = document.querySelector('[data-agents-global], [data-agent-card]')!;
    expect(first.hasAttribute('data-agents-global')).toBe(true);
  });

  it('has no host headings with a single host', async () => {
    renderSection({ hosts: [HOSTS[0]], agents: [ALPHA] });
    await settle();
    expect(document.querySelector('[data-agents-host]')).toBeNull();
    expect(document.querySelectorAll('[data-agent-card]')).toHaveLength(1);
  });

  it('lists the union of every host in the global pickers', async () => {
    renderSection();
    await settle();
    document.getElementById('agents-global-default')!.click();
    await settle();
    const panel = popover()!;
    expect(text(panel)).toContain('Models offered by any of your hosts');
    for (const name of ['Provider Alpha', 'Provider Beta', 'Provider Gamma']) {
      expect(() => buttonByText(panel, name)).not.toThrow();
    }
  });
});

describe('default model: inherited and overridden', () => {
  it('shows the inherited global default in a muted style, labelled inherited', async () => {
    renderSection({ settings: { global: { defaultModel: LARGE, fallbackModels: [] }, agents: [] } });
    await settle();
    const trigger = card(ALPHA).querySelector<HTMLElement>('[data-agent-default] [data-model-picker-trigger]')!;
    const inherited = trigger.querySelector('[data-picker-inherited]');
    expect(inherited).not.toBeNull();
    expect(text(trigger)).toMatch(/Alpha Large.*inherited/);
    expect(card(ALPHA).querySelector('[data-agent-clear-default]')).toBeNull();
  });

  it("shows the host's own default when nothing is set globally", async () => {
    renderSection();
    await settle();
    const trigger = card(ALPHA).querySelector<HTMLElement>('[data-agent-default] [data-model-picker-trigger]')!;
    expect(text(trigger)).toMatch(/Alpha Small.*host default/);
  });

  it('sets an override when a model is picked, and shows it as the agent own value', async () => {
    const props = renderSection({ settings: { global: { defaultModel: LARGE, fallbackModels: [] }, agents: [] } });
    await settle();
    await pick(
      card(ALPHA).querySelector<HTMLElement>('[data-agent-default] [data-model-picker-trigger]')!,
      'Provider Beta',
      'Beta Two',
    );
    expect(lastSaved(props).agents).toEqual([
      { hostId: 'host-local', agentId: 'agent-alpha', defaultModel: BETA_TWO, fallbackModels: null },
    ]);
    const trigger = card(ALPHA).querySelector<HTMLElement>('[data-agent-default] [data-model-picker-trigger]')!;
    expect(text(trigger)).toContain('Beta Two');
    expect(trigger.querySelector('[data-picker-inherited]')).toBeNull();
    // The other agent still inherits.
    expect(card(BETA).querySelector('[data-agent-clear-default]')).toBeNull();
  });

  it('removes the override with "Use global" and goes back to the inherited value', async () => {
    const props = renderSection({
      settings: {
        global: { defaultModel: LARGE, fallbackModels: [] },
        agents: [{ hostId: 'host-local', agentId: 'agent-alpha', defaultModel: BETA_TWO, fallbackModels: null }],
      },
    });
    await settle();
    card(ALPHA).querySelector<HTMLElement>('[data-agent-clear-default]')!.click();
    await settle();
    expect(lastSaved(props).agents).toEqual([]);
    const trigger = card(ALPHA).querySelector<HTMLElement>('[data-agent-default] [data-model-picker-trigger]')!;
    expect(text(trigger)).toMatch(/Alpha Large.*inherited/);
  });

  it('warns on the row of an agent whose host does not offer the global default', async () => {
    renderSection({ settings: { global: { defaultModel: LARGE, fallbackModels: [] }, agents: [] } });
    await settle();
    expect(card(ALPHA).querySelector('[data-agent-warning="default"]')).toBeNull();
    const warning = card(BETA).querySelector('[data-agent-warning="default"]');
    expect(text(warning)).toContain('Remote Host does not offer the global default');
  });

  it('keeps a stale choice of an agent, warns, and says what is used instead', async () => {
    const stale = { provider: 'provider-alpha', model: 'alpha-retired' };
    const props = renderSection({
      settings: {
        global: { defaultModel: LARGE, fallbackModels: [] },
        agents: [{ hostId: 'host-local', agentId: 'agent-alpha', defaultModel: stale, fallbackModels: null }],
      },
    });
    await settle();
    const warning = card(ALPHA).querySelector('[data-agent-warning="default"]');
    expect(text(warning)).toContain('no longer offers');
    expect(text(warning)).toContain('new sessions start on Alpha Large');
    expect(props.onUiChange).not.toHaveBeenCalled();
  });
});

describe('fallback list', () => {
  it('starts with a single picker labelled Fallback', async () => {
    renderSection();
    await settle();
    const list = globalBlock().querySelector<HTMLElement>('[data-fallback-list]')!;
    expect(list.querySelectorAll('[data-fallback-entry]')).toHaveLength(0);
    const draft = list.querySelector<HTMLElement>('[data-fallback-draft]')!;
    expect(text(draft)).toContain('Fallback No fallback');
    expect(text(draft)).not.toMatch(/Fallback 1/);
  });

  it('adds entries in order: Fallback, then Fallback 2 and 3', async () => {
    const props = renderSection();
    await settle();
    const list = () => globalBlock().querySelector<HTMLElement>('[data-fallback-list]')!;
    await pick(list().querySelector<HTMLElement>('[data-fallback-draft] [data-model-picker-trigger]')!, 'Provider Beta', 'Beta One');
    expect(lastSaved(props).global.fallbackModels).toEqual([BETA_ONE]);

    list().querySelector<HTMLElement>('[data-fallback-add]')!.click();
    flushSync();
    await pick(list().querySelector<HTMLElement>('[data-fallback-draft] [data-model-picker-trigger]')!, 'Provider Alpha', 'Alpha Small');
    list().querySelector<HTMLElement>('[data-fallback-add]')!.click();
    flushSync();
    await pick(list().querySelector<HTMLElement>('[data-fallback-draft] [data-model-picker-trigger]')!, 'Provider Gamma', 'Gamma One');

    expect(lastSaved(props).global.fallbackModels).toEqual([BETA_ONE, SMALL, GAMMA]);
    expect(chainShown(list())).toEqual(['beta-one', 'alpha-small', 'gamma-one']);
    const labels = [...list().querySelectorAll('[data-fallback-entry]')].map((row) => text(row).match(/Fallback \d/)?.[0]);
    expect(labels).toEqual(['Fallback 1', 'Fallback 2', 'Fallback 3']);
  });

  it('removes an entry and an empty list means no fallback', async () => {
    const props = renderSection({ settings: { global: { defaultModel: null, fallbackModels: [BETA_ONE, GAMMA] }, agents: [] } });
    await settle();
    const list = () => globalBlock().querySelector<HTMLElement>('[data-fallback-list]')!;
    list().querySelector<HTMLElement>('[aria-label^="Remove Fallback 1"]')!.click();
    await settle();
    expect(lastSaved(props).global.fallbackModels).toEqual([GAMMA]);
    list().querySelector<HTMLElement>('[aria-label^="Remove Fallback"]')!.click();
    await settle();
    expect(lastSaved(props).global.fallbackModels).toEqual([]);
    expect(list().querySelector('[data-fallback-draft]')).not.toBeNull();
  });

  it('reorders with the move buttons and with the arrow keys on the handle', async () => {
    const props = renderSection({
      settings: { global: { defaultModel: null, fallbackModels: [BETA_ONE, GAMMA, LARGE] }, agents: [] },
    });
    await settle();
    const list = () => globalBlock().querySelector<HTMLElement>('[data-fallback-list]')!;
    list().querySelector<HTMLElement>('[aria-label^="Move Fallback 3"][aria-label$="up"]')!.click();
    await settle();
    expect(lastSaved(props).global.fallbackModels).toEqual([BETA_ONE, LARGE, GAMMA]);

    const handle = list().querySelector<HTMLElement>('[aria-label^="Reorder Fallback 1"]')!;
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    await settle();
    expect(lastSaved(props).global.fallbackModels).toEqual([LARGE, BETA_ONE, GAMMA]);
    expect(chainShown(list())).toEqual(['alpha-large', 'beta-one', 'gamma-one']);

    // The ends cannot move further.
    expect(list().querySelector<HTMLButtonElement>('[aria-label^="Move Fallback 1"][aria-label$="up"]')!.disabled).toBe(true);
    expect(list().querySelector<HTMLButtonElement>('[aria-label^="Move Fallback 3"][aria-label$="down"]')!.disabled).toBe(true);
  });

  it('disables a model already used as the default or earlier in the chain, with a hint', async () => {
    renderSection({ settings: { global: { defaultModel: LARGE, fallbackModels: [BETA_ONE] }, agents: [] } });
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

describe("an agent's own fallback chain", () => {
  const withGlobalChain: AgentSettings = {
    global: { defaultModel: null, fallbackModels: [LARGE, GAMMA] },
    agents: [],
  };

  it('shows the inherited chain muted, with entries the host does not offer marked as skipped', async () => {
    renderSection({ settings: withGlobalChain });
    await settle();
    const inherited = card(BETA).querySelector<HTMLElement>('[data-agent-inherited-chain]')!;
    expect(card(BETA).querySelector('[data-agent-fallback]')!.getAttribute('data-agent-fallback')).toBe('inherited');
    expect([...inherited.querySelectorAll('li')].map((li) => li.getAttribute('data-fallback-state'))).toEqual([
      'missing',
      'ok',
    ]);
    expect(text(inherited)).toContain('inherited');
    expect(text(inherited.querySelector('[data-agent-warning="fallback"]'))).toContain('not offered on Remote Host');
  });

  it('overrides the chain as a whole, starting from a copy of the global one', async () => {
    const props = renderSection({ settings: withGlobalChain });
    await settle();
    card(ALPHA).querySelector<HTMLElement>('[data-agent-own-fallback]')!.click();
    await settle();
    expect(lastSaved(props).agents).toEqual([
      { hostId: 'host-local', agentId: 'agent-alpha', defaultModel: null, fallbackModels: [LARGE, GAMMA] },
    ]);
    expect(card(ALPHA).querySelector('[data-agent-fallback]')!.getAttribute('data-agent-fallback')).toBe('own');
    // The global chain itself is untouched, and so is the default.
    expect(lastSaved(props).global).toEqual(withGlobalChain.global);
  });

  it('sets an explicit "no fallback", which is not the same as inheriting', async () => {
    const props = renderSection({ settings: withGlobalChain });
    await settle();
    card(ALPHA).querySelector<HTMLElement>('[data-agent-no-fallback]')!.click();
    await settle();
    expect(lastSaved(props).agents[0].fallbackModels).toEqual([]);
    expect(text(card(ALPHA).querySelector('[data-agent-fallback]'))).toContain('No fallback for this agent');

    card(ALPHA).querySelector<HTMLElement>('[data-agent-clear-fallback]')!.click();
    await settle();
    expect(lastSaved(props).agents).toEqual([]);
    expect(card(ALPHA).querySelector('[data-agent-inherited-chain]')).not.toBeNull();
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

  it('keeps their settings in a collapsed group with a remove action', async () => {
    const props = renderSection({ settings });
    await settle();
    const group = document.querySelector<HTMLDetailsElement>('details[data-agents-orphans]')!;
    expect(group.open).toBe(false);
    expect(text(group.querySelector('summary'))).toBe('No longer available (1)');
    expect(text(group)).toContain('agent-removed');
    expect(props.onUiChange).not.toHaveBeenCalled();

    buttonByText(group, 'Remove').click();
    await settle();
    expect(lastSaved(props).agents.map((a) => a.agentId)).toEqual(['agent-alpha']);
    expect(document.querySelector('details[data-agents-orphans]')).toBeNull();
  });
});

describe('gateway offline', () => {
  it('still shows saved values, marks the list as unavailable and writes nothing', async () => {
    const gamma: AgentConfig = { id: 'agent-gamma', hostId: 'host-remote', profile: 'gamma', name: 'Gamma', color: '#f59e0b', defaultProject: null };
    const props = renderSection({
      agents: [ALPHA, gamma],
      settings: {
        global: { defaultModel: LARGE, fallbackModels: [BETA_ONE] },
        agents: [{ hostId: 'host-remote', agentId: 'agent-gamma', defaultModel: GAMMA, fallbackModels: null }],
      },
    });
    await settle();
    expect(text(globalBlock())).toContain('One agent could not be reached; its models are not listed.');
    const offline = card(gamma);
    expect(text(offline.querySelector('[data-agent-unavailable]'))).toContain('Model list unavailable');
    expect(text(offline.querySelector('[data-agent-default] [data-model-picker-trigger]'))).toContain('Gamma One');
    // Nothing is called missing while the host cannot be asked.
    expect(offline.querySelector('[data-agent-warning]')).toBeNull();
    expect(props.onUiChange).not.toHaveBeenCalled();
  });

  it('loads the models again once the host answers its health check', async () => {
    vi.useFakeTimers();
    const gamma: AgentConfig = { id: 'agent-gamma', hostId: 'host-remote', profile: 'gamma', name: 'Gamma', color: '#f59e0b', defaultProject: null };
    renderSection({ agents: [gamma] });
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

describe('the chain on the gateway', () => {
  const ready = (chain: FavoriteModel[]): GatewayFallbackChain => ({ bridgeAvailable: true, writable: true, chain });

  it('only reads when the page opens, and says when the host uses another list', async () => {
    ipc.getAgentFallbackChain.mockImplementation(async (agentId: string) =>
      agentId === 'agent-alpha' ? ready([BETA_TWO]) : NO_PLUGIN,
    );
    renderSection({ settings: { global: { defaultModel: null, fallbackModels: [LARGE] }, agents: [] } });
    await settle();
    expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();
    const differs = card(ALPHA).querySelector('[data-agent-host-differs]');
    expect(text(differs)).toContain('Local Host currently uses:');
    expect(differs!.querySelector('[data-model-id="beta-two"]')).not.toBeNull();
    // Without the plugin the host keeps its own configuration, and the card says so.
    expect(card(BETA).querySelector('[data-agent-host-chain]')!.getAttribute('data-agent-host-chain')).toBe('absent');
    expect(text(card(BETA).querySelector('[data-agent-host-chain]'))).toContain('keeps its own fallback configuration');
  });

  it('writes the list of an agent after an edit changed it, without what its host does not offer', async () => {
    ipc.getAgentFallbackChain.mockResolvedValue(ready([]));
    ipc.setAgentFallbackChain.mockImplementation(async (_agentId: string, chain: FavoriteModel[]) => ready(chain));
    renderSection({ settings: { global: { defaultModel: null, fallbackModels: [LARGE] }, agents: [] } });
    await settle();
    const list = globalBlock().querySelector<HTMLElement>('[data-fallback-list]')!;
    list.querySelector<HTMLElement>('[data-fallback-add]')!.click();
    flushSync();
    await pick(list.querySelector<HTMLElement>('[data-fallback-draft] [data-model-picker-trigger]')!, 'Provider Gamma', 'Gamma One');
    await settle();

    const writes = Object.fromEntries(ipc.setAgentFallbackChain.mock.calls.map(([agentId, chain]) => [agentId, chain]));
    expect(writes['agent-alpha']).toEqual([LARGE]);
    expect(writes['agent-beta']).toEqual([GAMMA]);
    expect(card(ALPHA).querySelector('[data-agent-host-in-sync]')).not.toBeNull();
  });

  it('does not write when only a default model changed', async () => {
    ipc.getAgentFallbackChain.mockResolvedValue(ready([LARGE]));
    renderSection({ settings: { global: { defaultModel: null, fallbackModels: [LARGE] }, agents: [] } });
    await settle();
    await pick(document.getElementById('agents-global-default')!, 'Provider Beta', 'Beta Two');
    await settle();
    expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();
  });

  it('applies the list on request, and can keep the list of the host instead', async () => {
    ipc.getAgentFallbackChain.mockResolvedValue(ready([BETA_TWO]));
    ipc.setAgentFallbackChain.mockImplementation(async (_agentId: string, chain: FavoriteModel[]) => ready(chain));
    const props = renderSection({
      agents: [ALPHA],
      hosts: [HOSTS[0]],
      settings: { global: { defaultModel: null, fallbackModels: [LARGE] }, agents: [] },
    });
    await settle();
    card(ALPHA).querySelector<HTMLElement>('[data-agent-apply-chain]')!.click();
    await settle();
    expect(ipc.setAgentFallbackChain).toHaveBeenCalledWith('agent-alpha', [LARGE]);
    expect(card(ALPHA).querySelector('[data-agent-host-in-sync]')).not.toBeNull();

    // The other way round: take over what the host has as this agent's own list. The host's
    // list holds a model its model list does not name; it is kept whole and not written back.
    const UNLISTED: FavoriteModel = { provider: 'provider-custom', model: 'custom-one' };
    ipc.setAgentFallbackChain.mockClear();
    ipc.getAgentFallbackChain.mockResolvedValue(ready([BETA_TWO, UNLISTED]));
    for (const component of mounted.splice(0)) unmount(component);
    document.body.innerHTML = '';
    const again = renderSection({
      agents: [ALPHA],
      hosts: [HOSTS[0]],
      settings: { global: { defaultModel: null, fallbackModels: [LARGE] }, agents: [] },
    });
    await settle();
    card(ALPHA).querySelector<HTMLElement>('[data-agent-adopt-chain]')!.click();
    await settle();
    expect(lastSaved(again).agents).toEqual([
      { hostId: 'host-local', agentId: 'agent-alpha', defaultModel: null, fallbackModels: [BETA_TWO, UNLISTED] },
    ]);
    expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();
    // The host holds exactly the saved list now, so nothing is offered to be applied.
    expect(card(ALPHA).querySelector('[data-agent-apply-chain]')).toBeNull();
    expect(card(ALPHA).querySelector('[data-agent-host-in-sync]')).not.toBeNull();
    expect(props.onUiChange).not.toHaveBeenCalled();
  });

  it('keeps a host list longer than the cap up to the cap, and then counts as in step', async () => {
    const long = Array.from({ length: 12 }, (_, i) => ({ provider: 'provider-custom', model: `custom-${i}` }));
    ipc.getAgentFallbackChain.mockResolvedValue(ready(long));
    const props = renderSection({ agents: [ALPHA], hosts: [HOSTS[0]] });
    await settle();
    card(ALPHA).querySelector<HTMLElement>('[data-agent-adopt-chain]')!.click();
    await settle();
    expect(lastSaved(props).agents[0].fallbackModels).toEqual(long.slice(0, 10));
    expect(ipc.setAgentFallbackChain).not.toHaveBeenCalled();
    expect(card(ALPHA).querySelector('[data-agent-host-differs]')).toBeNull();
  });

  it('ignores a read of the chain that answers after a later write', async () => {
    // The read made when the page opens is slow; an edit is written and answered first.
    let answerRead: (chain: GatewayFallbackChain) => void = () => {};
    ipc.getAgentFallbackChain.mockImplementation(
      () => new Promise<GatewayFallbackChain>((resolve) => (answerRead = resolve)),
    );
    ipc.setAgentFallbackChain.mockImplementation(async (_agentId: string, chain: FavoriteModel[]) => ready(chain));
    renderSection({ agents: [ALPHA], hosts: [HOSTS[0]] });
    await settle();
    const list = globalBlock().querySelector<HTMLElement>('[data-fallback-list]')!;
    await pick(list.querySelector<HTMLElement>('[data-fallback-draft] [data-model-picker-trigger]')!, 'Provider Alpha', 'Alpha Large');
    await settle();
    expect(ipc.setAgentFallbackChain).toHaveBeenCalledWith('agent-alpha', [LARGE]);
    expect(card(ALPHA).querySelector('[data-agent-host-in-sync]')).not.toBeNull();

    answerRead(ready([BETA_TWO]));
    await settle();
    expect(card(ALPHA).querySelector('[data-agent-host-in-sync]')).not.toBeNull();
    expect(card(ALPHA).querySelector('[data-agent-host-differs]')).toBeNull();
  });

  it('says so when the write fails and offers to try again', async () => {
    ipc.getAgentFallbackChain.mockResolvedValue(ready([]));
    ipc.setAgentFallbackChain.mockRejectedValueOnce(new Error('gateway returned HTTP 409'));
    ipc.setAgentFallbackChain.mockImplementation(async (_agentId: string, chain: FavoriteModel[]) => ready(chain));
    renderSection({
      agents: [ALPHA],
      hosts: [HOSTS[0]],
      settings: { global: { defaultModel: null, fallbackModels: [LARGE] }, agents: [] },
    });
    await settle();
    card(ALPHA).querySelector<HTMLElement>('[data-agent-apply-chain]')!.click();
    await settle();
    const error = card(ALPHA).querySelector('[data-agent-host-chain-error]');
    expect(text(error)).toContain('Could not apply the list to Local Host: gateway returned HTTP 409');
    buttonByText(card(ALPHA).querySelector<HTMLElement>('[data-agent-host-chain]')!, 'Try again').click();
    await settle();
    expect(card(ALPHA).querySelector('[data-agent-host-in-sync]')).not.toBeNull();
  });
});
