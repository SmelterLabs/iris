// @vitest-environment jsdom
/**
 * The "Agent settings" section, mounted for real with the backend mocked: inherited and
 * overridden values, clearing an override, warnings for models a host does not offer,
 * the gateway's own fallback setting, offline hosts, and the saved settings of agents
 * that are gone.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_AGENT_SETTINGS, withAgentChoice, withGlobalChoice } from '../agentSettings';
import AgentSettingsSection from '../settings/sections/AgentSettingsSection.svelte';
import type {
  AgentConfig,
  AgentFallbackState,
  AgentSettings,
  FavoriteModel,
  HostConfig,
  ModelChoice,
  ModelOptionsResponse,
  ModelProviderOption,
} from '../types';

const backend = vi.hoisted(() => ({
  getModelOptions: vi.fn(),
  getAgentFallback: vi.fn(),
  setAgentFallback: vi.fn(),
  getHostsHealth: vi.fn(),
}));
vi.mock('../ipc', () => backend);

function provider(overrides: Partial<ModelProviderOption> & { slug: string }): ModelProviderOption {
  return {
    name: overrides.slug,
    isCurrent: false,
    isUserDefined: false,
    authenticated: true,
    models: [],
    featuredModels: [],
    ...overrides,
  };
}

const ALPHA_OPTIONS: ModelOptionsResponse = {
  model: 'alpha-large',
  provider: 'provider-alpha',
  providers: [
    provider({ slug: 'provider-alpha', name: 'Provider Alpha', isCurrent: true, models: ['alpha-large', 'alpha-small'] }),
    provider({ slug: 'provider-beta', name: 'Provider Beta', models: ['beta-one', 'beta-two'] }),
  ],
};
const BETA_OPTIONS: ModelOptionsResponse = {
  model: 'beta-one',
  provider: 'provider-beta',
  providers: [provider({ slug: 'provider-beta', name: 'Provider Beta', isCurrent: true, models: ['beta-one'] })],
};

const HOSTS: HostConfig[] = [
  { id: 'host-local', name: 'Local Host', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
  { id: 'host-remote', name: 'Remote Host', baseUrl: 'http://127.0.0.1:8643', secretRef: 'iris:host:host-remote' },
];
const ALPHA: AgentConfig = { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: null };
const BETA: AgentConfig = { id: 'agent-beta', hostId: 'host-remote', profile: 'beta', name: 'Beta', color: '#10b981', defaultProject: null };
const GAMMA: AgentConfig = { id: 'agent-gamma', hostId: 'host-remote', profile: 'gamma', name: 'Gamma', color: '#f59e0b', defaultProject: null };
const AGENTS = [ALPHA, BETA, GAMMA];

const ALPHA_SMALL = { provider: 'provider-alpha', model: 'alpha-small' };
const BETA_ONE = { provider: 'provider-beta', model: 'beta-one' };
const BETA_TWO = { provider: 'provider-beta', model: 'beta-two' };

/** What each stand-in gateway holds as its own fallback chain; `agent-gamma` is offline. */
let chains: Record<string, AgentFallbackState>;
const NO_BRIDGE: AgentFallbackState = { bridgeAvailable: false, canWrite: false, managed: false, chain: [] };
const bridge = (chain: FavoriteModel[] = []): AgentFallbackState => ({
  bridgeAvailable: true,
  canWrite: true,
  managed: false,
  chain: chain.map((e) => ({ ...e, customRoute: false })),
});

const mounted: Array<Record<string, unknown>> = [];

function renderSection(overrides: { settings?: AgentSettings; agents?: AgentConfig[]; hosts?: HostConfig[] } = {}) {
  const props = $state({
    ui: {
      agentSettings: overrides.settings ?? EMPTY_AGENT_SETTINGS,
      favoriteModels: [] as FavoriteModel[],
    },
    config: { hosts: overrides.hosts ?? HOSTS, agents: overrides.agents ?? AGENTS },
    onUiChange: vi.fn(async (patch: { agentSettings?: AgentSettings; favoriteModels?: FavoriteModel[] }) => {
      props.ui = { ...props.ui, ...patch };
    }),
  });
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(AgentSettingsSection as never, { target, props } as never));
  flushSync();
  return props;
}

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

const text = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const card = (agentId: string) => document.querySelector<HTMLElement>(`[data-agent-card="${agentId}"]`)!;
const globalBlock = () => document.querySelector<HTMLElement>('[data-agent-settings="global"]')!;
const row = (root: HTMLElement, kind: 'default' | 'fallback') =>
  root.querySelector<HTMLElement>(`[data-model-row="${kind}"]`)!;
const trigger = (root: HTMLElement) => root.querySelector<HTMLButtonElement>('[data-model-picker-trigger]')!;
const popover = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Model picker"]');

function buttonByText(root: ParentNode, label: string): HTMLButtonElement {
  const found = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => text(b).includes(label));
  if (!found) throw new Error(`No button containing "${label}"`);
  return found;
}

async function openPicker(root: HTMLElement): Promise<HTMLElement> {
  trigger(root).click();
  await settle();
  const panel = popover();
  if (!panel) throw new Error('The picker did not open');
  return panel;
}

async function pick(root: HTMLElement, providerName: string, modelName: string) {
  const panel = await openPicker(root);
  buttonByText(panel, providerName).click();
  flushSync();
  buttonByText(panel, modelName).click();
  await settle();
}

beforeEach(() => {
  chains = { 'agent-alpha': bridge(), 'agent-beta': NO_BRIDGE };
  for (const fn of Object.values(backend)) fn.mockReset();
  backend.getModelOptions.mockImplementation(async (agentId: string) => {
    if (agentId === 'agent-alpha') return ALPHA_OPTIONS;
    if (agentId === 'agent-beta') return BETA_OPTIONS;
    throw new Error('Gateway is offline.');
  });
  backend.getAgentFallback.mockImplementation(async (agentId: string) => {
    if (!chains[agentId]) throw new Error('Gateway is offline.');
    return chains[agentId];
  });
  backend.setAgentFallback.mockImplementation(async (agentId: string, choice: ModelChoice) => {
    chains[agentId] = 'none' in choice ? bridge() : bridge([choice]);
    return chains[agentId];
  });
  backend.getHostsHealth.mockResolvedValue([]);
});

afterEach(() => {
  for (const component of mounted.splice(0)) unmount(component);
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('agent settings: layout', () => {
  it('shows the block for all agents first, then one card per agent grouped by host', async () => {
    renderSection();
    await settle();
    expect(text(globalBlock())).toContain('All agents');
    expect([...document.querySelectorAll('[data-agent-host]')].map((h) => text(h))).toEqual([
      'Local Host',
      'Remote Host',
    ]);
    expect([...document.querySelectorAll('[data-agent-card]')].map((c) => c.getAttribute('data-agent-card'))).toEqual([
      'agent-alpha',
      'agent-beta',
      'agent-gamma',
    ]);
    // Every level has the same two pickers, all of them the shared picker.
    expect(document.querySelectorAll('[data-model-picker-trigger]').length).toBe(8);
    expect(document.querySelectorAll('select').length).toBe(0);
  });

  it('has no host headings with a single host', async () => {
    renderSection({ hosts: [HOSTS[0]], agents: [ALPHA] });
    await settle();
    expect(document.querySelector('[data-agent-host]')).toBeNull();
    expect(text(card('agent-alpha'))).toContain('Local Host');
  });

  it('says so when no agent is configured', async () => {
    renderSection({ agents: [] });
    await settle();
    expect(document.body.textContent).toContain('No agents are configured.');
    expect(backend.getModelOptions).not.toHaveBeenCalled();
  });
});

describe('agent settings: inherited and overridden values', () => {
  const withGlobal = withGlobalChoice(EMPTY_AGENT_SETTINGS, 'default', BETA_ONE);

  it('shows the value for all agents in the muted style, labelled as inherited', async () => {
    renderSection({ settings: withGlobal });
    await settle();
    const alphaDefault = row(card('agent-alpha'), 'default');
    expect(alphaDefault.getAttribute('data-overridden')).toBe('false');
    expect(text(trigger(alphaDefault))).toContain('Beta One');
    expect(text(alphaDefault.querySelector('[data-model-picker-note]'))).toBe('· inherited');
    expect(alphaDefault.querySelector('[data-model-picker-muted]')).not.toBeNull();
    expect(alphaDefault.querySelector('[data-model-id="beta-one"]')!.classList.contains('iris-dim')).toBe(true);
    // Nothing to clear while nothing is overridden.
    expect(() => buttonByText(alphaDefault, 'Use global')).toThrow();
  });

  it("shows the agent's own default when nothing is set for all agents", async () => {
    renderSection();
    await settle();
    const alphaDefault = row(card('agent-alpha'), 'default');
    expect(text(trigger(alphaDefault))).toContain('Alpha Large');
    expect(text(alphaDefault.querySelector('[data-model-picker-note]'))).toBe("· agent's own default");
  });

  it('saves a picked model as an override of that agent only', async () => {
    const props = renderSection({ settings: withGlobal });
    await settle();
    const alphaDefault = row(card('agent-alpha'), 'default');
    const panel = await openPicker(alphaDefault);
    expect(text(panel)).toContain('Models offered by Alpha on Local Host');
    buttonByText(panel, 'Provider Alpha').click();
    flushSync();
    buttonByText(panel, 'Alpha Small').click();
    await settle();

    expect(props.onUiChange).toHaveBeenCalledWith({
      agentSettings: withAgentChoice(withGlobal, ALPHA, 'default', ALPHA_SMALL),
    });
    expect(alphaDefault.getAttribute('data-overridden')).toBe('true');
    expect(text(trigger(alphaDefault))).toContain('Alpha Small');
    expect(alphaDefault.querySelector('[data-model-picker-note]')).toBeNull();
    expect(alphaDefault.querySelector('[data-model-picker-muted]')).toBeNull();
    // The fallback of the same agent and the other agents still inherit.
    expect(row(card('agent-alpha'), 'fallback').getAttribute('data-overridden')).toBe('false');
    expect(row(card('agent-beta'), 'default').getAttribute('data-overridden')).toBe('false');
  });

  it('removes the override with Use global and shows the inherited value again', async () => {
    const overridden = withAgentChoice(withGlobal, ALPHA, 'default', ALPHA_SMALL);
    const props = renderSection({ settings: overridden });
    await settle();
    const alphaDefault = row(card('agent-alpha'), 'default');
    expect(text(trigger(alphaDefault))).toContain('Alpha Small');

    buttonByText(alphaDefault, 'Use global').click();
    await settle();
    expect(props.onUiChange).toHaveBeenCalledWith({ agentSettings: withGlobal });
    expect(props.ui.agentSettings.agents).toEqual([]);
    expect(text(trigger(alphaDefault))).toContain('Beta One');
    expect(text(alphaDefault.querySelector('[data-model-picker-note]'))).toBe('· inherited');
    expect(() => buttonByText(alphaDefault, 'Use global')).toThrow();
  });

  it('clears one override without touching the other', async () => {
    let both = withAgentChoice(withGlobal, ALPHA, 'default', ALPHA_SMALL);
    both = withAgentChoice(both, ALPHA, 'fallback', BETA_TWO);
    const props = renderSection({ settings: both });
    await settle();
    buttonByText(row(card('agent-alpha'), 'default'), 'Use global').click();
    await settle();
    expect(props.ui.agentSettings.agents).toEqual([
      { hostId: 'host-local', agentId: 'agent-alpha', name: 'Alpha', defaultModel: null, fallbackModel: BETA_TWO },
    ]);
    expect(text(trigger(row(card('agent-alpha'), 'fallback')))).toContain('Beta Two');
  });

  it("lets an agent use its own default although one is set for all agents", async () => {
    const props = renderSection({ settings: withGlobal });
    await settle();
    const alphaDefault = row(card('agent-alpha'), 'default');
    const panel = await openPicker(alphaDefault);
    panel.querySelector<HTMLElement>('[data-picker-default]')!.click();
    await settle();
    expect(props.ui.agentSettings.agents[0]).toMatchObject({ agentId: 'agent-alpha', defaultModel: { none: true } });
    expect(text(trigger(alphaDefault))).toMatch(/The agent's own default\s*Alpha Large/);
    expect(alphaDefault.getAttribute('data-overridden')).toBe('true');
  });

  it('sets the value for all agents from the models of every host', async () => {
    const props = renderSection();
    await settle();
    const globalDefault = row(globalBlock(), 'default');
    expect(text(trigger(globalDefault))).toContain("Each agent's own default");
    const panel = await openPicker(globalDefault);
    expect(text(panel)).toContain('Models offered by any of your hosts');
    // Provider Alpha only exists on the local host, Provider Beta on both.
    expect(panel.querySelectorAll('button[aria-expanded]').length).toBe(2);
    buttonByText(panel, 'Provider Alpha').click();
    flushSync();
    buttonByText(panel, 'Alpha Small').click();
    await settle();
    expect(props.onUiChange).toHaveBeenCalledWith({
      agentSettings: withGlobalChoice(EMPTY_AGENT_SETTINGS, 'default', ALPHA_SMALL),
    });
    expect(text(trigger(row(card('agent-alpha'), 'default')))).toContain('Alpha Small');
  });
});

describe('agent settings: models a host does not offer', () => {
  it('warns on the row of an agent whose host lacks the model set for all agents', async () => {
    renderSection({ settings: withGlobalChoice(EMPTY_AGENT_SETTINGS, 'default', ALPHA_SMALL) });
    await settle();
    // The local host offers it: no warning.
    expect(row(card('agent-alpha'), 'default').querySelector('[data-agent-warning]')).toBeNull();
    // The remote host does not: the agent falls through to its own default.
    const betaDefault = row(card('agent-beta'), 'default');
    const warning = betaDefault.querySelector('[data-agent-warning="global"]')!;
    expect(text(warning)).toContain('Alpha Small (set for all agents) is not offered by this host.');
    expect(text(warning)).toContain('Beta One is used instead.');
    expect(text(trigger(betaDefault))).toContain('Beta One');
    expect(text(betaDefault.querySelector('[data-model-picker-note]'))).toBe("· agent's own default");
  });

  it('keeps a stale override on screen with a warning and says what is used instead', async () => {
    const stale = withAgentChoice(
      withGlobalChoice(EMPTY_AGENT_SETTINGS, 'default', BETA_ONE),
      ALPHA,
      'default',
      { provider: 'provider-alpha', model: 'alpha-retired' },
    );
    const props = renderSection({ settings: stale });
    await settle();
    const alphaDefault = row(card('agent-alpha'), 'default');
    expect(text(trigger(alphaDefault))).toContain('Alpha Retired');
    const warning = alphaDefault.querySelector('[data-agent-warning="stale"]')!;
    expect(text(warning)).toContain('This host no longer offers the saved model. It is kept.');
    expect(text(warning)).toContain('Beta One is used instead.');
    expect(props.onUiChange).not.toHaveBeenCalled();
  });

  it('warns when no host offers the model set for all agents', async () => {
    renderSection({
      settings: withGlobalChoice(EMPTY_AGENT_SETTINGS, 'default', { provider: 'provider-alpha', model: 'alpha-retired' }),
    });
    await settle();
    expect(text(row(globalBlock(), 'default'))).toContain('None of your hosts offers this model any more.');
  });
});

describe('agent settings: the fallback model', () => {
  it('stores a fallback on the gateway and says so', async () => {
    const props = renderSection();
    await settle();
    const alphaFallback = row(card('agent-alpha'), 'fallback');
    expect(text(trigger(alphaFallback))).toContain('No fallback');
    await pick(alphaFallback, 'Provider Beta', 'Beta Two');

    expect(props.ui.agentSettings.agents[0]).toMatchObject({ agentId: 'agent-alpha', fallbackModel: BETA_TWO });
    expect(backend.setAgentFallback).toHaveBeenCalledWith('agent-alpha', BETA_TWO);
    expect(alphaFallback.querySelector('[data-fallback-sync="stored"]')).not.toBeNull();
  });

  it('applies a fallback for all agents to every reachable gateway that offers it', async () => {
    renderSection();
    await settle();
    await pick(row(globalBlock(), 'fallback'), 'Provider Beta', 'Beta One');

    expect(backend.setAgentFallback).toHaveBeenCalledWith('agent-alpha', BETA_ONE);
    // Beta's gateway has no bridge plugin: nothing is written, and the row says what happens instead.
    expect(backend.setAgentFallback).toHaveBeenCalledTimes(1);
    const betaFallback = row(card('agent-beta'), 'fallback');
    expect(text(trigger(betaFallback))).toContain('Beta One');
    expect(text(betaFallback.querySelector('[data-model-picker-note]'))).toBe('· inherited');
    expect(text(betaFallback.querySelector('[data-fallback-sync="no-bridge"]'))).toContain('iris-gateway-bridge');
  });

  it("shows the fallback a gateway is configured with when Iris sets none", async () => {
    chains['agent-alpha'] = bridge([ALPHA_SMALL]);
    renderSection();
    await settle();
    const alphaFallback = row(card('agent-alpha'), 'fallback');
    expect(text(trigger(alphaFallback))).toContain('Alpha Small');
    expect(text(alphaFallback.querySelector('[data-model-picker-note]'))).toBe('· set on the gateway');
    expect(backend.setAgentFallback).not.toHaveBeenCalled();
  });

  it('turns the fallback off for one agent and clears it on the gateway', async () => {
    chains['agent-alpha'] = bridge([BETA_ONE]);
    const props = renderSection({ settings: withGlobalChoice(EMPTY_AGENT_SETTINGS, 'fallback', BETA_ONE) });
    await settle();
    const alphaFallback = row(card('agent-alpha'), 'fallback');
    const panel = await openPicker(alphaFallback);
    panel.querySelector<HTMLElement>('[data-picker-default]')!.click();
    await settle();

    expect(props.ui.agentSettings.agents[0]).toMatchObject({ agentId: 'agent-alpha', fallbackModel: { none: true } });
    expect(backend.setAgentFallback).toHaveBeenCalledWith('agent-alpha', { none: true });
    expect(text(trigger(alphaFallback))).toContain('No fallback');
    expect(alphaFallback.querySelector('[data-model-picker-note]')).toBeNull();
    // The line under the row is about having no fallback, not about a stored model.
    expect(alphaFallback.querySelector('[data-fallback-sync="stored"]')).toBeNull();
    expect(text(alphaFallback.querySelector('[data-fallback-sync="cleared"]'))).toBe(
      'The gateway has no fallback for this agent.',
    );
  });

  it('does not offer a switch for an agent set to no fallback on a gateway without the plugin', async () => {
    const off = withAgentChoice(
      withGlobalChoice(EMPTY_AGENT_SETTINGS, 'fallback', BETA_ONE),
      BETA,
      'fallback',
      { none: true },
    );
    renderSection({ settings: off });
    await settle();
    const line = text(row(card('agent-beta'), 'fallback').querySelector('[data-fallback-sync="no-bridge"]'));
    expect(line).toContain('Iris offers no fallback for this agent.');
    expect(line).not.toContain('offers this model');
    expect(backend.setAgentFallback).not.toHaveBeenCalledWith('agent-beta', expect.anything());
  });

  it('does not offer a switch when no fallback is set for all agents on a gateway that cannot be changed', async () => {
    chains['agent-alpha'] = { ...bridge([BETA_ONE]), canWrite: false };
    renderSection({
      settings: {
        ...EMPTY_AGENT_SETTINGS,
        global: { ...EMPTY_AGENT_SETTINGS.global, fallbackModel: { none: true } },
      },
    });
    await settle();
    const line = text(row(card('agent-alpha'), 'fallback').querySelector('[data-fallback-sync="read-only"]'));
    expect(line).toContain('This gateway still has a fallback of its own');
    expect(line).not.toContain('offers this model');
    expect(backend.setAgentFallback).not.toHaveBeenCalled();
  });

  it('reports a failed first read of the gateway fallback and still syncs later changes', async () => {
    backend.getAgentFallback.mockImplementationOnce(async () => {
      throw new Error('gateway returned HTTP 502');
    });
    renderSection({ agents: [ALPHA], hosts: [HOSTS[0]] });
    await settle();
    const alphaFallback = row(card('agent-alpha'), 'fallback');
    expect(text(alphaFallback.querySelector('[data-fallback-sync="failed"]'))).toContain('HTTP 502');

    await pick(alphaFallback, 'Provider Beta', 'Beta Two');
    expect(backend.setAgentFallback).toHaveBeenCalledWith('agent-alpha', BETA_TWO);
    expect(alphaFallback.querySelector('[data-fallback-sync="stored"]')).not.toBeNull();
  });

  it('sends a second change only after the first write has answered, and then the newest', async () => {
    renderSection({ agents: [ALPHA], hosts: [HOSTS[0]] });
    await settle();
    const alphaFallback = row(card('agent-alpha'), 'fallback');
    let releaseFirst: () => void = () => {};
    backend.setAgentFallback.mockImplementationOnce(
      (agentId: string, choice: ModelChoice) =>
        new Promise<AgentFallbackState>((resolve) => {
          releaseFirst = () => {
            chains[agentId] = 'none' in choice ? bridge() : bridge([choice]);
            resolve(chains[agentId]);
          };
        }),
    );
    await pick(alphaFallback, 'Provider Beta', 'Beta Two');
    await pick(alphaFallback, 'Provider Beta', 'Beta One');
    // The first write is still on its way: nothing else has been sent.
    expect(backend.setAgentFallback).toHaveBeenCalledTimes(1);

    releaseFirst();
    await settle();
    expect(backend.setAgentFallback).toHaveBeenCalledTimes(2);
    expect(backend.setAgentFallback).toHaveBeenLastCalledWith('agent-alpha', BETA_ONE);
    expect(chains['agent-alpha'].chain[0]).toMatchObject(BETA_ONE);
    expect(alphaFallback.querySelector('[data-fallback-sync="stored"]')).not.toBeNull();
  });

  it('writes the first choice again after a quick change away from it and back', async () => {
    chains['agent-alpha'] = bridge([BETA_ONE]);
    renderSection({
      agents: [ALPHA],
      hosts: [HOSTS[0]],
      settings: withAgentChoice(EMPTY_AGENT_SETTINGS, ALPHA, 'fallback', BETA_ONE),
    });
    await settle();
    expect(backend.setAgentFallback).not.toHaveBeenCalled();
    const alphaFallback = row(card('agent-alpha'), 'fallback');
    let releaseFirst: () => void = () => {};
    backend.setAgentFallback.mockImplementationOnce(
      (agentId: string, choice: ModelChoice) =>
        new Promise<AgentFallbackState>((resolve) => {
          releaseFirst = () => {
            chains[agentId] = 'none' in choice ? bridge() : bridge([choice]);
            resolve(chains[agentId]);
          };
        }),
    );
    await pick(alphaFallback, 'Provider Beta', 'Beta Two');
    await pick(alphaFallback, 'Provider Beta', 'Beta One');

    releaseFirst();
    await settle();
    // The gateway took Beta Two meanwhile, so Beta One is written again instead of assumed.
    expect(backend.setAgentFallback).toHaveBeenLastCalledWith('agent-alpha', BETA_ONE);
    expect(chains['agent-alpha'].chain[0]).toMatchObject(BETA_ONE);
    expect(alphaFallback.querySelector('[data-fallback-sync="stored"]')).not.toBeNull();
  });

  it('hints that a fallback equal to the default model has no effect', async () => {
    let same = withGlobalChoice(EMPTY_AGENT_SETTINGS, 'default', BETA_ONE);
    same = withGlobalChoice(same, 'fallback', BETA_ONE);
    renderSection({ settings: same });
    await settle();
    expect(text(globalBlock().querySelector('[data-agent-hint="same-model"]'))).toContain('has no effect');
    expect(row(card('agent-alpha'), 'fallback').querySelector('[data-agent-hint="same-model"]')).not.toBeNull();
    // It is allowed all the same: the choice stays saved.
    expect(text(trigger(row(globalBlock(), 'fallback')))).toContain('Beta One');
  });

  it('reports a gateway that refuses the write and offers to try again', async () => {
    backend.setAgentFallback.mockRejectedValueOnce(new Error('gateway returned HTTP 500: fallback_write_failed'));
    renderSection();
    await settle();
    const alphaFallback = row(card('agent-alpha'), 'fallback');
    await pick(alphaFallback, 'Provider Beta', 'Beta Two');
    const failed = alphaFallback.querySelector<HTMLElement>('[data-fallback-sync="failed"]')!;
    expect(text(failed)).toContain('fallback_write_failed');

    buttonByText(failed, 'Try again').click();
    await settle();
    expect(alphaFallback.querySelector('[data-fallback-sync="stored"]')).not.toBeNull();
  });
});

describe('agent settings: unreachable hosts', () => {
  it('still shows saved values and a quiet unavailable state', async () => {
    const saved = withAgentChoice(EMPTY_AGENT_SETTINGS, GAMMA, 'default', BETA_TWO);
    const props = renderSection({ settings: saved });
    await settle();
    const gamma = card('agent-gamma');
    expect(text(gamma.querySelector('[data-agent-unavailable]'))).toContain('Models unavailable');
    expect(text(trigger(row(gamma, 'default')))).toContain('Beta Two');
    // An unchecked model is not called stale.
    expect(gamma.querySelector('[data-agent-warning]')).toBeNull();
    const panel = await openPicker(row(gamma, 'default'));
    expect(text(panel)).toContain('Models are unavailable: Gateway is offline.');
    expect(props.onUiChange).not.toHaveBeenCalled();
  });

  it('reads the agent again once its host answers health checks', async () => {
    vi.useFakeTimers();
    renderSection();
    await vi.advanceTimersByTimeAsync(1);
    flushSync();
    expect(card('agent-gamma').querySelector('[data-agent-unavailable]')).not.toBeNull();
    expect(backend.getHostsHealth).not.toHaveBeenCalled();

    // The host comes back.
    backend.getModelOptions.mockImplementation(async () => BETA_OPTIONS);
    chains['agent-gamma'] = NO_BRIDGE;
    backend.getHostsHealth.mockResolvedValue([{ hostId: 'host-remote', online: true }]);
    await vi.advanceTimersByTimeAsync(10_000);
    flushSync();
    await vi.advanceTimersByTimeAsync(1);
    flushSync();

    expect(backend.getHostsHealth).toHaveBeenCalledTimes(1);
    expect(card('agent-gamma').querySelector('[data-agent-unavailable]')).toBeNull();
    expect(text(trigger(row(card('agent-gamma'), 'default')))).toContain('Beta One');
    // With every host reachable the health checks stop.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(backend.getHostsHealth).toHaveBeenCalledTimes(1);
  });

  it('retries one agent on request', async () => {
    renderSection();
    await settle();
    backend.getModelOptions.mockImplementation(async () => BETA_OPTIONS);
    buttonByText(card('agent-gamma'), 'Try again').click();
    await settle();
    expect(card('agent-gamma').querySelector('[data-agent-unavailable]')).toBeNull();
  });
});

describe('agent settings: agents that are no longer configured', () => {
  const orphaned: AgentSettings = {
    global: { defaultModel: null, fallbackModel: null },
    agents: [
      { hostId: 'host-local', agentId: 'agent-alpha', name: 'Alpha', defaultModel: ALPHA_SMALL, fallbackModel: null },
      { hostId: 'host-remote', agentId: 'agent-delta', name: 'Delta', defaultModel: BETA_TWO, fallbackModel: { none: true } },
    ],
  };

  it('keeps their settings in a collapsed group', async () => {
    renderSection({ settings: orphaned });
    await settle();
    const group = document.querySelector<HTMLDetailsElement>('[data-agent-settings="orphans"]')!;
    expect(group.open).toBe(false);
    expect(text(group.querySelector('summary'))).toBe('No longer available (1)');
    expect(text(group)).toContain('Delta · agent-delta on Remote Host');
    expect(text(group)).toContain('Default: Beta Two');
    expect(text(group)).toContain('Fallback: none');
    expect(text(group)).not.toContain('agent-alpha');
  });

  it('removes them only when asked', async () => {
    const props = renderSection({ settings: orphaned });
    await settle();
    expect(props.onUiChange).not.toHaveBeenCalled();
    document
      .querySelector<HTMLElement>('[aria-label="Remove the saved settings of Delta"]')!
      .click();
    await settle();
    expect(props.ui.agentSettings.agents.map((a) => a.agentId)).toEqual(['agent-alpha']);
    expect(document.querySelector('[data-agent-settings="orphans"]')).toBeNull();
  });

  it('has no such group while every saved agent exists', async () => {
    renderSection({ settings: withAgentChoice(EMPTY_AGENT_SETTINGS, ALPHA, 'default', ALPHA_SMALL) });
    await settle();
    expect(document.querySelector('[data-agent-settings="orphans"]')).toBeNull();
  });
});
