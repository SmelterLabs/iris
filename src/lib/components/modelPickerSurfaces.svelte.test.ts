// @vitest-environment jsdom
/**
 * The shared model picker, mounted for real: on its own and in the "Agents" and "New
 * session defaults" settings sections. The composer's picker is covered in `sessionSetupControls.svelte.test.ts`.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toggleFavorite } from '../modelPicker';
import { EMPTY_AGENT_SETTINGS } from '../agentModels';
import ModelsSection from '../settings/sections/ModelsSection.svelte';
import ChatSection from '../settings/sections/ChatSection.svelte';
import SidebarSection from '../settings/sections/SidebarSection.svelte';
import type {
  AgentConfig,
  AgentSettings,
  FavoriteModel,
  HostConfig,
  ModelOptionsResponse,
  ModelProviderOption,
  NewSessionDefaults,
  ProjectConfig,
} from '../types';
import ModelPicker from './ModelPicker.svelte';

const getModelOptions = vi.hoisted(() => vi.fn());
const customEndpoints = vi.hoisted(() => vi.fn());
const localRuntime = vi.hoisted(() => vi.fn());
// The local model runtime is answered at the command boundary, so the shared plan and apply
// helpers in `localModels.ts` run for real.
vi.mock('../transport', async (importOriginal) => {
  const original = await importOriginal<typeof import('../transport')>();
  return {
    ...original,
    listenEvent: vi.fn(async () => () => {}),
    invokeCommand: vi.fn((name: string, args?: Record<string, unknown>) => name === 'local_model_runtime'
      ? localRuntime(args?.agentId, args?.request)
      : original.invokeCommand(name, args)),
  };
});
vi.mock('../ipc', () => ({
  getModelOptions,
  getAgentModelsBundle: vi.fn(async (agentIds: string[]) =>
    Promise.all(
      agentIds.map(async (agentId) => {
        try {
          const modelOptions = await getModelOptions(agentId);
          return {
            agentId,
            modelOptions,
            modelOptionsError: null,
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
            delegationRouting: null,
          };
        } catch (err) {
          return {
            agentId,
            modelOptions: null,
            modelOptionsError: err instanceof Error ? err.message : String(err),
            fallbackChain: null,
            delegationDefaults: null,
            toolRoutes: null,
            delegationRouting: null,
          };
        }
      }),
    ),
  ),
  customEndpoints,
  getHostsHealth: vi.fn(async () => []),
  getAgentFallbackChain: vi.fn(async () => ({ bridgeAvailable: false, writable: false, chain: [] })),
  setAgentFallbackChain: vi.fn(async () => ({ bridgeAvailable: false, writable: false, chain: [] })),
  getAgentDelegationDefaults: vi.fn(async () => ({
    bridgeAvailable: false,
    writable: false,
    provider: null,
    model: null,
    reasoningEffort: null,
  })),
  setAgentDelegationDefaults: vi.fn(async () => ({
    bridgeAvailable: false,
    writable: false,
    provider: null,
    model: null,
    reasoningEffort: null,
  })),
}));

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
    provider({
      slug: 'provider-offline',
      name: 'Provider Offline',
      authenticated: false,
      models: ['offline-one'],
    }),
    // alpha-large: nothing said, so the full range. alpha-small: no reasoning control.
    provider({
      slug: 'provider-alpha',
      name: 'Provider Alpha',
      isCurrent: true,
      models: ['alpha-large', 'alpha-small'],
      capabilities: { 'alpha-small': { reasoning: false } },
    }),
    // The gateway names the levels of both models itself.
    provider({
      slug: 'provider-beta',
      name: 'Provider Beta',
      models: ['beta-one', 'beta-two'],
      capabilities: {
        'beta-one': { reasoning_efforts: ['low', 'medium', 'high'] },
        'beta-two': { reasoning_efforts: ['none', 'low', 'high', 'max'] },
      },
    }),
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
const AGENTS: AgentConfig[] = [
  { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: null },
  { id: 'agent-beta', hostId: 'host-remote', profile: 'beta', name: 'Beta', color: '#10b981', defaultProject: null },
  { id: 'agent-gamma', hostId: 'host-remote', profile: 'gamma', name: 'Gamma', color: '#f59e0b', defaultProject: null },
];
const PROJECTS: ProjectConfig[] = [{ id: 'demo-app', name: 'Demo App', path: '/workspace/demo-app' }];
const NO_DEFAULTS: NewSessionDefaults = { hostId: null, agentId: null, projectId: null, autoName: true, namingModel: null };

const mounted: Array<Record<string, unknown>> = [];

function render<P extends Record<string, unknown>>(component: unknown, props: P): P {
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(component as never, { target, props } as never));
  flushSync();
  return props;
}

/** Let pending promises (the mocked gateway answer) and Svelte updates finish. */
async function settle() {
  for (let i = 0; i < 3; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

const popover = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Model picker"]');
const trigger = (root: ParentNode = document) =>
  root.querySelector<HTMLButtonElement>('[data-model-picker-trigger]')!;

function buttonByText(root: ParentNode, text: string): HTMLButtonElement {
  const found = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
    (b.textContent ?? '').replace(/\s+/g, ' ').includes(text),
  );
  if (!found) throw new Error(`No button containing "${text}"`);
  return found;
}

async function openPicker(root: ParentNode = document): Promise<HTMLElement> {
  trigger(root).click();
  await settle();
  const panel = popover();
  if (!panel) throw new Error('The picker did not open');
  return panel;
}

function type(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
}

function press(key: string, target: EventTarget = document.activeElement ?? document.body) {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  flushSync();
}

/** Model ids currently listed as rows, in order (favorites first, then provider groups). */
function modelRows(panel: HTMLElement): string[] {
  return [
    ...panel.querySelectorAll('button[data-nav]:not([aria-expanded]):not([data-picker-default]) [data-model-id]'),
  ].map((el) => el.getAttribute('data-model-id')!);
}

beforeEach(() => {
  customEndpoints.mockReset();
  localRuntime.mockReset();
  localRuntime.mockResolvedValue({ available: false, entries: [] });
  getModelOptions.mockReset();
  getModelOptions.mockImplementation(async (agentId: string) => {
    if (agentId === 'agent-alpha') return ALPHA_OPTIONS;
    if (agentId === 'agent-beta') return BETA_OPTIONS;
    throw new Error('Gateway is offline.');
  });
});

afterEach(() => {
  for (const component of mounted.splice(0)) unmount(component);
  document.body.innerHTML = '';
});

describe('shared model picker', () => {
  function renderPicker(overrides: Record<string, unknown> = {}) {
    const props = $state({
      currentModel: null as string | null,
      currentProvider: null as string | null,
      options: ALPHA_OPTIONS as ModelOptionsResponse | null,
      loading: false,
      loadError: null as string | null,
      favorites: [] as FavoriteModel[],
      defaultOption: { label: 'Agent default (alpha-large)' } as { label: string } | null,
      reasoningEffort: null as string | null,
      onRefresh: vi.fn(),
      onToggleFavorite: vi.fn(),
      onSelect: vi.fn(),
      ...overrides,
    });
    return render(ModelPicker, props);
  }

  it('shows the current choice on its trigger and stays closed until clicked', () => {
    renderPicker({ currentModel: 'beta-two', currentProvider: 'provider-beta' });
    expect(trigger().textContent).toContain('Beta Two');
    expect(trigger().textContent).toContain('Provider Beta');
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    expect(popover()).toBeNull();
  });

  it('confirms a managed swap with cancel focused and selects only after exact readiness', async () => {
    const binding = { endpointId: 'custom:demo', apiUrl: 'http://127.0.0.1:8080/v1', model: 'demo/offline' };
    const settings = { start: { executable: '/example/server', args: [] }, stop: { executable: '/example/stop', args: [] }, group: 'demo-gpu', conflictPort: 9000 };
    const custom = provider({ slug: binding.endpointId, isUserDefined: true, apiUrl: binding.apiUrl, endpointAgentIds: ['agent-alpha'], models: [binding.model] });
    customEndpoints.mockResolvedValue({ bridgeAvailable: true, endpoints: [{ id: custom.slug, models: [] }] });
    let complete: (result: { ready: boolean }) => void = () => {};
    localRuntime.mockImplementation(async (_agent, request) => {
      if (request.action === 'list') return { available: true, entries: [{ agentId: 'agent-alpha', binding, settings, status: 'Stopped' }] };
      if (request.action === 'plan') return { token: 'confirmed-plan', currentModel: 'demo/loaded', requestedModel: binding.model, unload: false, ready: false, conflictPort: 9000 };
      return new Promise<{ ready: boolean }>((resolve) => { complete = resolve; });
    });
    const onSelect = vi.fn();
    renderPicker({ currentModel: 'alpha-large', currentProvider: 'provider-alpha', options: { ...ALPHA_OPTIONS, providers: [custom, ...ALPHA_OPTIONS.providers] },
      localModelContext: { agentId: 'agent-alpha', sessionKey: 'agent-alpha:session-1' }, onSelect });
    const panel = await openPicker();
    buttonByText(panel, custom.name).click();
    await settle();
    const row = panel.querySelector<HTMLButtonElement>('button[data-model-row] [data-model-id="demo/offline"]')!.closest('button')!;
    row.click();
    await settle();
    expect(panel.textContent).toContain('Swap models?');
    expect(panel.textContent).toContain('9000');
    expect(document.activeElement).toBe(buttonByText(panel, 'Cancel'));
    buttonByText(panel, 'Cancel').click();
    await settle();
    expect(onSelect).not.toHaveBeenCalled();
    expect(localRuntime.mock.calls.some(([, request]) => request.action === 'apply')).toBe(false);
    row.click();
    await settle();
    buttonByText(panel, 'Load Anyway').click();
    await settle();
    expect(onSelect).not.toHaveBeenCalled();
    expect(localRuntime).toHaveBeenCalledWith('agent-alpha', { action: 'apply', binding, unload: false, token: 'confirmed-plan', allowConflict: true });
    complete({ ready: true });
    await settle();
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ provider: custom.slug, model: binding.model }));
    expect(popover()).toBeNull();
  });

  it('keeps the chat selection on a failed start and ignores readiness after session navigation', async () => {
    const binding = { endpointId: 'custom:demo', apiUrl: 'http://127.0.0.1:8080/v1', model: 'demo/requested' };
    const custom = provider({ slug: binding.endpointId, isUserDefined: true, apiUrl: binding.apiUrl, endpointAgentIds: ['agent-alpha'], models: [binding.model] });
    const entry = { agentId: 'agent-alpha', binding, status: 'Stopped', settings: { start: { executable: '/example/server', args: [] }, stop: null, group: 'demo-gpu', conflictPort: null } };
    customEndpoints.mockResolvedValue({ bridgeAvailable: true, endpoints: [{ id: custom.slug, models: [] }] });
    let finish: (result: { ready: boolean }) => void = () => {};
    let fail = true;
    localRuntime.mockImplementation(async (_agent, request) => {
      if (request.action === 'list') return { available: true, entries: [entry] };
      if (request.action === 'plan') return { token: 'confirmed-plan', currentModel: null, requestedModel: binding.model, unload: false, ready: false, conflictPort: null };
      if (fail) throw new Error('Timed out waiting for the exact model ID.');
      return new Promise<{ ready: boolean }>((resolve) => { finish = resolve; });
    });
    const onSelect = vi.fn();
    const props = renderPicker({ currentModel: 'alpha-large', currentProvider: 'provider-alpha', options: { model: 'alpha-large', provider: 'provider-alpha', providers: [custom, ...ALPHA_OPTIONS.providers] },
      localModelContext: { agentId: 'agent-alpha', sessionKey: 'agent-alpha:session-1' }, onSelect });
    const panel = await openPicker();
    buttonByText(panel, custom.name).click();
    await settle();
    // Progress and errors share one status slot, so the list does not jump between messages.
    expect(panel.querySelectorAll('[data-testid="local-model-status"]')).toHaveLength(1);
    const row = () => panel.querySelector<HTMLButtonElement>('button[data-model-row] [data-model-id="demo/requested"]')!.closest('button')!;
    row().click();
    await settle();
    panel.querySelector<HTMLElement>('[aria-label="Confirm local model action"]')!.querySelectorAll('button')[1].click();
    await settle();
    expect(panel.querySelector('[role="alert"]')?.textContent).toContain('Timed out');
    expect(panel.querySelectorAll('[data-testid="local-model-status"]')).toHaveLength(1);
    expect(onSelect).not.toHaveBeenCalled();
    expect(trigger().textContent).toContain('Alpha Large');
    fail = false;
    row().click();
    await settle();
    panel.querySelector<HTMLElement>('[aria-label="Confirm local model action"]')!.querySelectorAll('button')[1].click();
    await settle();
    Object.assign(props, { localModelContext: { agentId: 'agent-alpha', sessionKey: 'agent-alpha:session-2' } });
    flushSync();
    finish({ ready: true });
    await settle();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('unloads a ready model after naming the chats it would interrupt', async () => {
    const binding = { endpointId: 'custom:demo', apiUrl: 'http://127.0.0.1:8080/v1', model: 'demo/loaded' };
    const custom = provider({ slug: binding.endpointId, isUserDefined: true, apiUrl: binding.apiUrl, endpointAgentIds: ['agent-alpha'], models: [binding.model] });
    const entry = { agentId: 'agent-alpha', binding, status: 'Ready', settings: { start: null, stop: { executable: '/example/stop', args: [] }, group: 'demo-gpu', conflictPort: null } };
    customEndpoints.mockResolvedValue({ bridgeAvailable: true, endpoints: [{ id: custom.slug, models: [binding.model] }] });
    localRuntime.mockImplementation(async (_agent, request) => {
      if (request.action === 'list') return { available: true, entries: [entry] };
      if (request.action === 'plan') return { token: 'unload-plan', currentModel: binding.model, requestedModel: binding.model, unload: true, ready: true, conflictPort: null, activeTurns: 1 };
      return { ready: false };
    });
    const onSelect = vi.fn();
    renderPicker({ currentModel: 'alpha-large', currentProvider: 'provider-alpha', options: { ...ALPHA_OPTIONS, providers: [custom, ...ALPHA_OPTIONS.providers] },
      localModelContext: { agentId: 'agent-alpha', sessionKey: 'agent-alpha:session-1' }, onSelect });
    const panel = await openPicker();
    buttonByText(panel, custom.name).click();
    await settle();
    panel.querySelector<HTMLButtonElement>('button[aria-label^="Unload "]')!.click();
    await settle();
    const confirm = panel.querySelector<HTMLElement>('[aria-label="Confirm local model action"]')!;
    expect(confirm.textContent).toContain('Unload model?');
    expect(confirm.textContent).toContain('1 chat is using this model right now. Unloading will interrupt its turn.');
    buttonByText(confirm, 'Unload').click();
    await settle();
    expect(localRuntime).toHaveBeenCalledWith('agent-alpha', { action: 'apply', binding, unload: true, token: 'unload-plan', allowConflict: false, allowActiveTurns: true });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('keeps a swap check that a background status refresh overlapped', async () => {
    const binding = { endpointId: 'custom:demo', apiUrl: 'http://127.0.0.1:8080/v1', model: 'demo/requested' };
    const custom = provider({ slug: binding.endpointId, isUserDefined: true, apiUrl: binding.apiUrl, endpointAgentIds: ['agent-alpha'], models: [binding.model] });
    const entry = { agentId: 'agent-alpha', binding, status: 'Stopped', settings: { start: { executable: '/example/server', args: [] }, stop: null, group: 'demo-gpu', conflictPort: null } };
    customEndpoints.mockResolvedValue({ bridgeAvailable: true, endpoints: [{ id: custom.slug, models: [] }] });
    let answer: (plan: unknown) => void = () => {};
    localRuntime.mockImplementation(async (_agent, request) => {
      if (request.action === 'list') return { available: true, entries: [entry] };
      return new Promise((resolve) => { answer = resolve; });
    });
    const options = { model: 'alpha-large', provider: 'provider-alpha', providers: [custom, ...ALPHA_OPTIONS.providers] };
    const props = renderPicker({ currentModel: 'alpha-large', currentProvider: 'provider-alpha', options,
      localModelContext: { agentId: 'agent-alpha', sessionKey: 'agent-alpha:session-1' } });
    const panel = await openPicker();
    buttonByText(panel, custom.name).click();
    await settle();
    panel.querySelector<HTMLButtonElement>('button[data-model-row] [data-model-id="demo/requested"]')!.closest('button')!.click();
    await settle();
    // The model list refreshes while the check is still running (a new options object).
    Object.assign(props, { options: { ...options } });
    flushSync();
    await settle();
    answer({ token: 'confirmed-plan', currentModel: 'demo/loaded', requestedModel: binding.model, unload: false, ready: false, conflictPort: null });
    await settle();
    expect(panel.textContent).toContain('Swap models?');
  });

  it('finishes a load when the same chat refreshes or the picker closes meanwhile', async () => {
    const binding = { endpointId: 'custom:demo', apiUrl: 'http://127.0.0.1:8080/v1', model: 'demo/requested' };
    const custom = provider({ slug: binding.endpointId, isUserDefined: true, apiUrl: binding.apiUrl, endpointAgentIds: ['agent-alpha'], models: [binding.model] });
    const entry = { agentId: 'agent-alpha', binding, status: 'Stopped', settings: { start: { executable: '/example/server', args: [] }, stop: null, group: 'demo-gpu', conflictPort: null } };
    customEndpoints.mockResolvedValue({ bridgeAvailable: true, endpoints: [{ id: custom.slug, models: [] }] });
    const options = { model: 'alpha-large', provider: 'provider-alpha', providers: [custom, ...ALPHA_OPTIONS.providers] };
    const context = { agentId: 'agent-alpha', sessionKey: 'agent-alpha:session-1' };
    for (const closeMeanwhile of [false, true]) {
      let complete: (result: unknown) => void = () => {};
      localRuntime.mockReset();
      localRuntime.mockImplementation(async (_agent, request) => {
        if (request.action === 'list') return { available: true, entries: [entry] };
        if (request.action === 'plan') return { token: 'confirmed-plan', currentModel: 'demo/loaded', requestedModel: binding.model, unload: false, ready: false, conflictPort: null };
        return new Promise((resolve) => { complete = resolve; });
      });
      const onSelect = vi.fn();
      const props = renderPicker({ currentModel: 'alpha-large', currentProvider: 'provider-alpha', options, localModelContext: { ...context }, onSelect });
      const panel = await openPicker();
      buttonByText(panel, custom.name).click();
      await settle();
      panel.querySelector<HTMLButtonElement>('button[data-model-row] [data-model-id="demo/requested"]')!.closest('button')!.click();
      await settle();
      const lists = () => localRuntime.mock.calls.filter(([, request]) => request.action === 'list').length;
      const before = lists();
      buttonByText(panel, 'Swap').click();
      await settle();
      // The caller refreshes its own state during the load: same chat, a new context object.
      Object.assign(props, { localModelContext: { ...context } });
      flushSync();
      await settle();
      expect(lists()).toBe(before);
      expect(panel.querySelector('[data-testid="local-model-status"]')?.getAttribute('role')).toBe('status');
      if (closeMeanwhile) {
        // Escape and an outside click are ignored during a load; the trigger still toggles.
        trigger().click();
        await settle();
        expect(popover()).toBeNull();
      }
      complete({ ready: true });
      await settle();
      expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ provider: custom.slug, model: binding.model }));
      for (const component of mounted.splice(0)) unmount(component);
      document.body.innerHTML = '';
    }
  });

  it('drops a load result when the chat changed meanwhile', async () => {
    const binding = { endpointId: 'custom:demo', apiUrl: 'http://127.0.0.1:8080/v1', model: 'demo/requested' };
    const custom = provider({ slug: binding.endpointId, isUserDefined: true, apiUrl: binding.apiUrl, endpointAgentIds: ['agent-alpha'], models: [binding.model] });
    const entry = { agentId: 'agent-alpha', binding, status: 'Stopped', settings: { start: { executable: '/example/server', args: [] }, stop: null, group: 'demo-gpu', conflictPort: null } };
    customEndpoints.mockResolvedValue({ bridgeAvailable: true, endpoints: [{ id: custom.slug, models: [] }] });
    let complete: (result: unknown) => void = () => {};
    localRuntime.mockImplementation(async (_agent, request) => {
      if (request.action === 'list') return { available: true, entries: [entry] };
      if (request.action === 'plan') return { token: 'confirmed-plan', currentModel: null, requestedModel: binding.model, unload: false, ready: false, conflictPort: null };
      return new Promise((resolve) => { complete = resolve; });
    });
    const onSelect = vi.fn();
    const options = { model: 'alpha-large', provider: 'provider-alpha', providers: [custom, ...ALPHA_OPTIONS.providers] };
    const props = renderPicker({ currentModel: 'alpha-large', currentProvider: 'provider-alpha', options,
      localModelContext: { agentId: 'agent-alpha', sessionKey: 'agent-alpha:session-1' }, onSelect });
    const panel = await openPicker();
    buttonByText(panel, custom.name).click();
    await settle();
    panel.querySelector<HTMLButtonElement>('button[data-model-row] [data-model-id="demo/requested"]')!.closest('button')!.click();
    await settle();
    buttonByText(panel, 'Load & Switch').click();
    await settle();
    Object.assign(props, { localModelContext: { agentId: 'agent-alpha', sessionKey: 'agent-alpha:session-2' } });
    flushSync();
    complete({ ready: true });
    await settle();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('probes custom endpoints only while open and marks the actual returned model', async () => {
    const custom = provider({
      slug: 'custom:demo', name: 'Demo', isUserDefined: true,
      endpointAgentIds: ['agent-beta'], models: ['demo/loaded', 'demo/wrong'],
    });
    customEndpoints.mockResolvedValue({
      bridgeAvailable: true, endpoints: [{ id: custom.slug, models: ['demo/loaded'] }],
    });
    renderPicker({
      options: { model: 'demo/loaded', provider: custom.slug, providers: [custom] },
      currentProvider: custom.slug, currentModel: 'demo/loaded',
    });
    expect(customEndpoints).not.toHaveBeenCalled();
    const panel = await openPicker();
    expect(customEndpoints).toHaveBeenCalledTimes(1);
    expect(customEndpoints).toHaveBeenCalledWith('agent-beta', { action: 'status', ids: [custom.slug] });
    const rows = panel.querySelectorAll('[data-model-row]');
    expect(rows[0].querySelector('[aria-label="Ready"]')).not.toBeNull();
    expect(rows[1].querySelector('[aria-label="Stopped"]')).not.toBeNull();
    press('Escape');
    await settle();
    expect(customEndpoints).toHaveBeenCalledTimes(1);
    await openPicker();
    expect(customEndpoints).toHaveBeenCalledTimes(2);
  });

  it('opens outside any clipping parent, with providers collapsed and unconnected ones folded away', async () => {
    renderPicker();
    const panel = await openPicker();
    expect(panel.parentElement).toBe(document.body);
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(panel.querySelector('input'));

    const groups = [...panel.querySelectorAll<HTMLElement>('button[aria-expanded]')];
    expect(groups.map((g) => g.getAttribute('aria-expanded'))).toEqual(['false', 'false', 'false']);
    expect(groups.map((g) => g.textContent!.replace(/\s+/g, ' ').trim())).toEqual([
      'Provider Alpha default 2',
      'Provider Beta 2',
      'Not connected 1',
    ]);
    expect(panel.textContent).not.toContain('Provider Offline');
    expect(modelRows(panel)).toEqual([]);

    // Nothing the gateway lists is hidden for good: the fold opens.
    groups[2].click();
    flushSync();
    buttonByText(panel, 'Provider Offline').click();
    flushSync();
    expect(modelRows(panel)).toEqual(['offline-one']);
  });

  it('opens on the provider of the chosen model, unless that model is among the favorites', async () => {
    renderPicker({ defaultOption: null, currentModel: 'beta-two', currentProvider: 'provider-beta' });
    let panel = await openPicker();
    expect(modelRows(panel)).toEqual(['beta-one', 'beta-two']);
    expect(panel.querySelector('[data-current="true"] [data-model-id]')!.getAttribute('data-model-id')).toBe(
      'beta-two',
    );
    press('Escape');
    for (const component of mounted.splice(0)) unmount(component);
    document.body.innerHTML = '';

    renderPicker({
      defaultOption: null,
      currentModel: 'beta-two',
      currentProvider: 'provider-beta',
      favorites: [{ provider: 'provider-beta', model: 'beta-two' }],
    });
    panel = await openPicker();
    expect(modelRows(panel)).toEqual(['beta-two']);
    expect(panel.querySelector('button[aria-expanded="true"]')).toBeNull();
  });

  it('expands a provider on click', async () => {
    renderPicker();
    const panel = await openPicker();
    buttonByText(panel, 'Provider Beta').click();
    flushSync();
    expect(modelRows(panel)).toEqual(['beta-one', 'beta-two']);
  });

  it('lists the matches of a search in one list, favorites first, each with its provider', async () => {
    renderPicker({ favorites: [{ provider: 'provider-beta', model: 'beta-two' }] });
    const panel = await openPicker();
    type(panel.querySelector('input')!, 'small');
    expect(modelRows(panel)).toEqual(['alpha-small']);
    expect(panel.querySelector('button[aria-expanded]')).toBeNull();
    expect(panel.querySelector('[data-picker-default]')).toBeNull();
    expect(panel.querySelector('[data-picker-matches]')!.textContent).toContain('Provider Alpha');

    // A provider's name matches all of its models; the favorite leads and is listed once.
    type(panel.querySelector('input')!, 'provider');
    expect(modelRows(panel)).toEqual(['beta-two', 'alpha-large', 'alpha-small', 'beta-one', 'offline-one']);
    expect(panel.querySelector('[data-picker-matches]')!.textContent).toContain('Provider Offline · not connected');

    type(panel.querySelector('input')!, 'nothing like this');
    expect(panel.textContent).toContain('No matching models found.');
  });

  it('picks the first match with Enter in the search box', async () => {
    const props = renderPicker();
    const panel = await openPicker();
    press('Enter');
    expect(props.onSelect).not.toHaveBeenCalled();

    type(panel.querySelector('input')!, 'two');
    press('Enter');
    await settle();
    expect(props.onSelect).toHaveBeenCalledWith({
      provider: 'provider-beta',
      model: 'beta-two',
      reasoningEffort: undefined,
    });
    expect(popover()).toBeNull();
  });

  it('offers the no-selection choice as the first row and reports it as null', async () => {
    const props = renderPicker({ currentModel: 'alpha-small', currentProvider: 'provider-alpha' });
    const panel = await openPicker();
    const rows = [...panel.querySelectorAll<HTMLElement>('[data-nav]')];
    // The search box is the first stop; the no-selection row is the first choice after it.
    expect(rows[1].hasAttribute('data-picker-default')).toBe(true);
    expect(rows[1].textContent).toContain('Agent default (alpha-large)');

    rows[1].click();
    await settle();
    expect(props.onSelect).toHaveBeenCalledWith(null);
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it('has no no-selection row when the surface does not offer one', async () => {
    renderPicker({ defaultOption: null });
    const panel = await openPicker();
    expect(panel.querySelector('[data-picker-default]')).toBeNull();
  });

  it('reports a picked model, closes and returns focus to its trigger', async () => {
    const props = renderPicker();
    const panel = await openPicker();
    buttonByText(panel, 'Provider Beta').click();
    flushSync();
    buttonByText(panel, 'Beta Two').click();
    await settle();
    expect(props.onSelect).toHaveBeenCalledWith({
      provider: 'provider-beta',
      model: 'beta-two',
      reasoningEffort: undefined,
    });
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it('closes on Escape without letting the key reach a dialog underneath', async () => {
    renderPicker();
    await openPicker();
    const parentDialogHandler = vi.fn();
    window.addEventListener('keydown', parentDialogHandler);
    try {
      press('Escape');
      expect(popover()).toBeNull();
      expect(parentDialogHandler).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(trigger());

      // With the picker closed, the same key reaches the surface underneath again.
      press('Escape');
      expect(parentDialogHandler).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', parentDialogHandler);
    }
  });

  it('closes when the pointer goes down outside it', async () => {
    renderPicker();
    await openPicker();
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    flushSync();
    expect(popover()).toBeNull();
  });

  it('moves between rows with the arrow keys', async () => {
    renderPicker();
    const panel = await openPicker();
    press('ArrowDown');
    expect(document.activeElement).toBe(panel.querySelector('[data-picker-default]'));
    press('ArrowUp');
    expect(document.activeElement).toBe(panel.querySelector('input'));
  });

  it('pins favorites at the top and reports a star click', async () => {
    const props = renderPicker({ favorites: [{ provider: 'provider-beta', model: 'beta-two' }] });
    const panel = await openPicker();
    const favorites = panel.querySelector<HTMLElement>('section[aria-label="Favorites"]')!;
    expect(favorites.textContent).toContain('Beta Two');

    buttonByText(panel, 'Provider Alpha').click();
    flushSync();
    panel.querySelector<HTMLElement>('[aria-label="Add Alpha Small (provider-alpha) to favorites"]')!.click();
    expect(props.onToggleFavorite).toHaveBeenCalledWith({ provider: 'provider-alpha', model: 'alpha-small' });

    // The surface owns the list; the picker shows whatever it is given next.
    props.favorites = toggleFavorite(props.favorites, { provider: 'provider-alpha', model: 'alpha-small' });
    flushSync();
    expect(favorites.textContent).toContain('Alpha Small');
  });

  it('says so while the model list is loading', async () => {
    renderPicker({ options: null, loading: true });
    const panel = await openPicker();
    expect(panel.textContent).toContain('Loading available providers');
  });

  it('shows why the list could not be loaded and offers a retry', async () => {
    const props = renderPicker({ options: null, loadError: 'Models could not be loaded: Gateway is offline.' });
    const panel = await openPicker();
    expect(panel.textContent).toContain('Gateway is offline.');
    buttonByText(panel, 'Try again').click();
    expect(props.onRefresh).toHaveBeenCalledTimes(1);
    // The no-selection row stays usable when the gateway cannot be reached.
    expect(panel.querySelector('[data-picker-default]')).not.toBeNull();
  });

  it('says so when the gateway offers no providers', async () => {
    renderPicker({ options: { model: null, provider: null, providers: [] } });
    const panel = await openPicker();
    expect(panel.textContent).toContain('The gateway returned no providers.');
  });

  const effortControl = (panel: HTMLElement) => panel.querySelector<HTMLElement>('[data-picker-effort]')!;
  const effortLabels = (panel: HTMLElement) =>
    [...effortControl(panel).querySelectorAll('button')].map((b) => b.textContent!.trim());
  const pressedEffort = (panel: HTMLElement) =>
    [...effortControl(panel).querySelectorAll('button[aria-pressed="true"]')].map((b) => b.textContent!.trim());
  const rowOf = (panel: HTMLElement, model: string) =>
    panel.querySelector(`[data-model-row] [data-model-id="${model}"]`)!.closest<HTMLElement>('[data-picker-row]')!;
  const rowLevels = (panel: HTMLElement, model: string) =>
    [...rowOf(panel, model).querySelectorAll<HTMLElement>('[data-level]')].map((b) => b.textContent!.trim());

  /** The composer's picker on a session that runs Beta Two. */
  function renderSessionPicker(overrides: Record<string, unknown> = {}) {
    return renderPicker({
      showReasoning: true,
      defaultOption: null,
      currentModel: 'beta-two',
      currentProvider: 'provider-beta',
      ...overrides,
    });
  }

  function reset() {
    press('Escape');
    for (const component of mounted.splice(0)) unmount(component);
    document.body.innerHTML = '';
  }

  it('offers the levels of the model in use and marks none while no level was sent', async () => {
    renderSessionPicker();
    const panel = await openPicker();
    expect(effortControl(panel).querySelector('[role="group"]')!.getAttribute('aria-label')).toBe(
      'Reasoning effort for Beta Two',
    );
    expect(effortLabels(panel)).toEqual(['Off', 'Low', 'High', 'Max']);
    expect(pressedEffort(panel)).toEqual([]);
    expect(trigger().querySelector('[data-picker-trigger-effort]')).toBeNull();
  });

  it('offers every level to a model nothing is known about', async () => {
    renderSessionPicker({ currentModel: 'alpha-large', currentProvider: 'provider-alpha', reasoningEffort: 'max' });
    const panel = await openPicker();
    expect(effortLabels(panel)).toEqual(['Off', 'Low', 'Med', 'High', 'XHigh', 'Max']);
    expect(pressedEffort(panel)).toEqual(['Max']);
  });

  it('marks the level in effect, fitted to the model, and shows it on the trigger', async () => {
    for (const [reasoningEffort, shown] of [
      ['max', 'Max'],
      ['none', 'Off'],
      // Beta Two has no Medium and no XHigh: the nearest weaker level runs.
      ['medium', 'Low'],
      ['xhigh', 'High'],
      // A value that names no level reads as Medium.
      ['', 'Low'],
      ['default', 'Low'],
    ]) {
      renderSessionPicker({ reasoningEffort });
      expect(trigger().querySelector('[data-picker-trigger-effort]')!.textContent).toContain(shown);
      expect(trigger().getAttribute('aria-label')).toContain('reasoning effort:');
      expect(pressedEffort(await openPicker())).toEqual([shown]);
      reset();
    }
  });

  it('applies a level to the model in use at once and closes', async () => {
    const props = renderSessionPicker({ reasoningEffort: 'low' });
    const panel = await openPicker();
    buttonByText(effortControl(panel), 'Max').click();
    await settle();
    expect(props.onSelect).toHaveBeenCalledExactlyOnceWith({
      provider: 'provider-beta',
      model: 'beta-two',
      reasoningEffort: 'max',
      effortChosen: true,
    });
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(trigger());

    // The surface owns the level, as it owns the model.
    props.reasoningEffort = 'max';
    flushSync();
    expect(pressedEffort(await openPicker())).toEqual(['Max']);
  });

  it('sends the level in use with a picked model, fitted to that model', async () => {
    const props = renderSessionPicker({ reasoningEffort: 'max' });
    let panel = await openPicker();
    // Beta One stops at High. The level came along with the model: it is not reported as chosen.
    buttonByText(rowOf(panel, 'beta-one'), 'Beta One').click();
    await settle();
    expect(props.onSelect).toHaveBeenLastCalledWith({
      provider: 'provider-beta',
      model: 'beta-one',
      reasoningEffort: 'high',
    });
    expect('effortChosen' in props.onSelect.mock.lastCall![0]).toBe(false);

    // A model without a reasoning control is sent no level.
    panel = await openPicker();
    buttonByText(panel, 'Provider Alpha').click();
    flushSync();
    buttonByText(rowOf(panel, 'alpha-small'), 'Alpha Small').click();
    await settle();
    expect(props.onSelect).toHaveBeenLastCalledWith({
      provider: 'provider-alpha',
      model: 'alpha-small',
      reasoningEffort: undefined,
    });
  });

  it('sends Medium, fitted, with a picked model while no level was sent before', async () => {
    const props = renderSessionPicker();
    const panel = await openPicker();
    buttonByText(rowOf(panel, 'beta-one'), 'Beta One').click();
    await settle();
    expect(props.onSelect).toHaveBeenLastCalledWith({
      provider: 'provider-beta',
      model: 'beta-one',
      reasoningEffort: 'medium',
    });
  });

  it('sends the level the user last chose with a picked model while no level was sent before', async () => {
    const props = renderSessionPicker({ usualEffort: 'max' });
    let panel = await openPicker();
    // Nothing was sent for this session, so nothing is marked as in effect.
    expect(pressedEffort(panel)).toEqual([]);
    expect(trigger().querySelector('[data-picker-trigger-effort]')).toBeNull();
    // The row shows what a click on its name would send: Max, fitted to Beta One.
    expect(
      [...rowOf(panel, 'beta-one').querySelectorAll('[data-level][data-marked="true"]')].map((b) => b.textContent!.trim()),
    ).toEqual(['High']);
    buttonByText(rowOf(panel, 'beta-one'), 'Beta One').click();
    await settle();
    expect(props.onSelect).toHaveBeenLastCalledWith({
      provider: 'provider-beta',
      model: 'beta-one',
      reasoningEffort: 'high',
    });

    // A level that was sent for the session outranks the usual one.
    props.reasoningEffort = 'low';
    flushSync();
    panel = await openPicker();
    buttonByText(rowOf(panel, 'beta-two'), 'Beta Two').click();
    await settle();
    expect(props.onSelect).toHaveBeenLastCalledWith({
      provider: 'provider-beta',
      model: 'beta-two',
      reasoningEffort: 'low',
    });
  });

  it('offers on every row the levels of that model, and picks model and level with one click', async () => {
    const props = renderSessionPicker({ reasoningEffort: 'max' });
    const panel = await openPicker();
    buttonByText(panel, 'Provider Alpha').click();
    flushSync();
    expect(rowLevels(panel, 'beta-one')).toEqual(['Low', 'Med', 'High']);
    expect(rowLevels(panel, 'beta-two')).toEqual(['Off', 'Low', 'High', 'Max']);
    expect(rowLevels(panel, 'alpha-large')).toEqual(['Off', 'Low', 'Med', 'High', 'XHigh', 'Max']);
    expect(rowLevels(panel, 'alpha-small')).toEqual([]);
    // Marked: the level in effect on the row in use, the level a click would send elsewhere.
    const marked = (model: string) =>
      [...rowOf(panel, model).querySelectorAll('[data-level][data-marked="true"]')].map((b) => b.textContent!.trim());
    expect(marked('beta-two')).toEqual(['Max']);
    expect(marked('beta-one')).toEqual(['High']);

    buttonByText(rowOf(panel, 'beta-one'), 'Low').click();
    await settle();
    expect(props.onSelect).toHaveBeenCalledExactlyOnceWith({
      provider: 'provider-beta',
      model: 'beta-one',
      reasoningEffort: 'low',
      effortChosen: true,
    });
    expect(popover()).toBeNull();
  });

  it('moves along the levels of a row with Right and Left', async () => {
    renderSessionPicker({ reasoningEffort: 'high' });
    const panel = await openPicker();
    const row = rowOf(panel, 'beta-one');
    const main = row.querySelector<HTMLElement>('[data-model-row]')!;
    const level = (name: string) => row.querySelector<HTMLElement>(`[data-level="${name}"]`)!;
    main.focus();
    // Right lands on the level a click on the row would send, then moves on; it stops at the last.
    press('ArrowRight');
    expect(document.activeElement).toBe(level('high'));
    press('ArrowRight');
    expect(document.activeElement).toBe(level('high'));
    press('ArrowLeft');
    press('ArrowLeft');
    expect(document.activeElement).toBe(level('low'));
    press('ArrowLeft');
    expect(document.activeElement).toBe(main);
    // Down from a level continues from its row.
    press('ArrowRight');
    press('ArrowDown');
    expect(document.activeElement).toBe(rowOf(panel, 'beta-two').querySelector('[data-model-row]'));
  });

  it('reaches the effort control with the arrow keys', async () => {
    renderSessionPicker({ reasoningEffort: 'high' });
    const panel = await openPicker();
    const stops = [...panel.querySelectorAll<HTMLElement>('[data-nav]')];
    const last = stops[stops.length - 1];
    expect(last.getAttribute('data-effort')).toBe('high');
    stops[stops.length - 2].focus();
    press('ArrowDown');
    expect(document.activeElement).toBe(last);
    press('ArrowRight');
    expect((document.activeElement as HTMLElement).getAttribute('data-effort')).toBe('max');
    press('ArrowLeft');
    press('ArrowLeft');
    expect((document.activeElement as HTMLElement).getAttribute('data-effort')).toBe('low');
  });

  it('says so when the model in use has no effort setting', async () => {
    renderSessionPicker({ currentModel: 'alpha-small', currentProvider: 'provider-alpha', reasoningEffort: 'high' });
    const panel = await openPicker();
    expect(effortLabels(panel)).toEqual([]);
    expect(effortControl(panel).textContent).toContain('This model has no effort setting.');
    expect(trigger().querySelector('[data-picker-trigger-effort]')).toBeNull();
  });

  it('offers, on the no-selection choice, the levels of the model it stands for', async () => {
    const props = renderPicker({
      showReasoning: true,
      defaultOption: { label: 'Agent default', model: 'alpha-large', provider: 'provider-alpha' },
    });
    const panel = await openPicker();
    expect(effortLabels(panel)).toEqual(['Off', 'Low', 'Med', 'High', 'XHigh', 'Max']);
    expect(pressedEffort(panel)).toEqual([]);

    // Choosing a level is choosing that model with it.
    buttonByText(effortControl(panel), 'XHigh').click();
    await settle();
    expect(props.onSelect).toHaveBeenCalledExactlyOnceWith({
      provider: 'provider-alpha',
      model: 'alpha-large',
      reasoningEffort: 'xhigh',
      effortChosen: true,
    });
  });

  it('asks for a model when there is none to set a level for', async () => {
    renderPicker({ showReasoning: true, options: null, loading: true });
    const panel = await openPicker();
    expect(effortLabels(panel)).toEqual([]);
    expect(effortControl(panel).textContent).toContain('Pick a model to set its effort.');
  });

  it('shows the reasoning control only where the surface asks for it', async () => {
    renderSessionPicker({ reasoningEffort: 'high' });
    expect((await openPicker()).querySelector('[data-picker-effort]')).not.toBeNull();
    reset();

    renderPicker({ defaultOption: null, currentModel: 'beta-two', currentProvider: 'provider-beta' });
    const panel = await openPicker();
    expect(panel.querySelector('[data-picker-effort]')).toBeNull();
    expect(panel.querySelector('[data-level]')).toBeNull();
    expect(trigger().querySelector('[data-picker-trigger-effort]')).toBeNull();
  });

  it('supports explicit Inherit effort when allowInheritEffort is enabled', async () => {
    const props = renderPicker({
      showReasoning: true,
      allowInheritEffort: true,
      defaultOption: { label: 'Same as agent' },
      currentModel: 'beta-two',
      currentProvider: 'provider-beta',
      reasoningEffort: 'high',
    });
    expect(trigger().querySelector('[data-picker-trigger-effort]')!.textContent).toContain('High');

    let panel = await openPicker();
    expect(effortLabels(panel)).toEqual(['Inherit', 'Off', 'Low', 'High', 'Max']);
    expect(pressedEffort(panel)).toEqual(['High']);

    // Clicking Inherit clears reasoningEffort back to undefined with effortChosen: true.
    buttonByText(effortControl(panel), 'Inherit').click();
    await settle();
    expect(props.onSelect).toHaveBeenCalledExactlyOnceWith({
      provider: 'provider-beta',
      model: 'beta-two',
      reasoningEffort: undefined,
      effortChosen: true,
    });

    // When effort is null (inherit), trigger shows "Inherit" and clicking another model keeps it unset.
    props.reasoningEffort = null;
    flushSync();
    expect(trigger().querySelector('[data-picker-trigger-effort]')!.textContent).toContain('Inherit');

    panel = await openPicker();
    expect(pressedEffort(panel)).toEqual(['Inherit']);
    buttonByText(rowOf(panel, 'beta-one'), 'Beta One').click();
    await settle();
    expect(props.onSelect).toHaveBeenLastCalledWith({
      provider: 'provider-beta',
      model: 'beta-one',
      reasoningEffort: undefined,
    });
  });
});

describe('chat and sidebar settings sections', () => {
  function renderChatSection(
    overrides: { favorites?: FavoriteModel[]; agents?: AgentConfig[] } = {},
  ) {
    const props = $state({
      ui: {
        activityDetail: 'compact' as const,
        showMessageTimestamps: true,
        showMessageUsage: true,
        favoriteModels: overrides.favorites ?? [],
        newSessionDefaults: NO_DEFAULTS,
        showNewChatIdeas: true,
        autoResumeAfterRestart: true,
      },
      config: { hosts: HOSTS, agents: overrides.agents ?? AGENTS, projects: PROJECTS },
      onUiChange: vi.fn(
        async (patch: {
          favoriteModels?: FavoriteModel[];
          newSessionDefaults?: NewSessionDefaults;
          showNewChatIdeas?: boolean;
          autoResumeAfterRestart?: boolean;
        }) => {
          props.ui = { ...props.ui, ...patch };
        },
      ),
    });
    return render(ChatSection, props);
  }

  function renderSidebarSection(
    overrides: { agents?: AgentConfig[]; startupAgentId?: string } = {},
  ) {
    const props = $state({
      ui: {
        theme: 'dusk' as const,
        chatWidth: 'comfortable' as const,
        chatTextSize: 100,
        sidebarTextSize: 100,
        appTextSize: 100,
        activityDetail: 'compact' as const,
        showMessageTimestamps: true,
        showMessageUsage: true,
        density: 'comfortable' as const,
        groupBy: 'updated' as const,
        orderBy: 'updated' as const,
        orderDirection: 'desc' as const,
        projectOrder: [] as string[],
        projectOrderMode: 'recent' as const,
        smartFolders: [],
        favoriteModels: [],
        newSessionDefaults: NO_DEFAULTS,
        showNewChatIdeas: true,
        startupAgentId: (overrides.startupAgentId ?? null) as string | null,
        agentSettings: EMPTY_AGENT_SETTINGS,
        statusBarVisible: true,
        menuTransparency: 'glass' as const,
        updateChannel: 'stable' as const,
        autoResumeAfterRestart: true,
        mutedAlerts: [],
      },
      app: { appVersion: '1.0.0', buildSha: '', buildDate: '', configPath: '/workspace/config.json' },
      config: { hosts: HOSTS, agents: overrides.agents ?? AGENTS, projects: PROJECTS },
      onUiChange: vi.fn(async (patch: Record<string, unknown>) => {
        props.ui = { ...props.ui, ...patch };
      }),
    });
    return render(SidebarSection, props);
  }

  it('does not hold the default model, which has its own page', async () => {
    renderChatSection();
    await settle();
    expect([...document.querySelectorAll('select')].map((s) => s.id)).toEqual([
      'settings-start-with-agent',
      'settings-default-project',
    ]);
    // The one model picker left on this page chooses the model that names sessions.
    expect([...document.querySelectorAll('[data-model-picker-trigger]')].map((t) => t.id)).toEqual([
      'settings-naming-model',
    ]);
    expect(document.body.textContent).not.toContain('Default model');
  });

  it('offers the agent shown at startup on Sidebar and saves a choice at once', async () => {
    const view = renderSidebarSection();
    await settle();
    const select = document.querySelector<HTMLSelectElement>('#settings-startup-agent')!;
    expect(select.value).toBe('');
    expect(select.options[0].textContent).toBe('All agents');
    const choice = AGENTS[0].id;
    select.value = choice;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(view.onUiChange).toHaveBeenLastCalledWith({ startupAgentId: choice });
    expect(select.value).toBe(choice);
  });

  it('shows a removed startup agent as no longer available and can clear it', async () => {
    const view = renderSidebarSection({ startupAgentId: 'agent-removed' });
    await settle();
    const select = document.querySelector<HTMLSelectElement>('#settings-startup-agent')!;
    const card = select.closest('.iris-card')!;
    expect(select.value).toBe('agent-removed');
    expect(card.textContent).toContain('No longer available');
    expect(card.textContent).toContain('The sidebar opens on All agents instead.');
    const clearBtn = [...card.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Clear',
    )!;
    clearBtn.click();
    await settle();
    expect(view.onUiChange).toHaveBeenLastCalledWith({ startupAgentId: null });
    expect(card.textContent).not.toContain('No longer available');
  });

  it('marks a favorite no gateway offers on Models', async () => {
    const props = $state({
      ui: {
        agentSettings: EMPTY_AGENT_SETTINGS,
        favoriteModels: [{ provider: 'provider-alpha', model: 'alpha-retired' }] as FavoriteModel[],
      },
      config: { hosts: HOSTS, agents: AGENTS },
      onUiChange: vi.fn(async (patch: { favoriteModels?: FavoriteModel[]; agentSettings?: AgentSettings }) => {
        props.ui = { ...props.ui, ...patch };
      }),
    });
    render(ModelsSection, props);
    await settle();
    expect(document.querySelector('section[aria-label="Favorite models"]')!.textContent).toContain(
      'no longer available',
    );
  });
});

describe('favorites shared between surfaces', () => {
  it('shows a model starred in the settings picker in another picker', async () => {
    const shared = $state({ favorites: [] as FavoriteModel[] });
    const toggle = async (fav: FavoriteModel) => {
      shared.favorites = toggleFavorite(shared.favorites, fav);
    };

    const sectionTarget = document.createElement('div');
    const dialogTarget = document.createElement('div');
    document.body.append(sectionTarget, dialogTarget);
    mounted.push(
      mount(ModelsSection, {
        target: sectionTarget,
        props: {
          get ui() {
            return { favoriteModels: shared.favorites, agentSettings: EMPTY_AGENT_SETTINGS };
          },
          config: { hosts: HOSTS, agents: AGENTS },
          onUiChange: async (patch: { favoriteModels?: FavoriteModel[] }) => {
            if (patch.favoriteModels) shared.favorites = patch.favoriteModels;
          },
        },
      }),
      mount(ModelPicker, {
        target: dialogTarget,
        props: {
          currentModel: null,
          currentProvider: null,
          options: ALPHA_OPTIONS,
          loading: false,
          get favorites() {
            return shared.favorites;
          },
          onToggleFavorite: (fav: FavoriteModel) => void toggle(fav),
          onSelect: () => {},
        },
      }),
    );
    await settle();

    const settingsPanel = await openPicker(sectionTarget);
    buttonByText(settingsPanel, 'Provider Beta').click();
    flushSync();
    settingsPanel.querySelector<HTMLElement>('[aria-label="Add Beta One (provider-beta) to favorites"]')!.click();
    await settle();
    press('Escape');
    expect(popover()).toBeNull();

    const dialogPanel = await openPicker(dialogTarget);
    const favorites = dialogPanel.querySelector<HTMLElement>('section[aria-label="Favorites"]')!;
    expect(favorites.textContent).toContain('Beta One');

    // And back: removing the star there removes it from the settings list.
    favorites.querySelector<HTMLElement>('[aria-label="Remove Beta One (provider-beta) from favorites"]')!.click();
    await settle();
    expect(shared.favorites).toEqual([]);
    press('Escape');
    const again = await openPicker(sectionTarget);
    expect(again.querySelector('section[aria-label="Favorites"]')).toBeNull();
    expect(again.textContent).toContain('Star a model to keep it at the top.');
  });

  it('offers Set up a provider when zero providers or zero signed-in providers are returned', async () => {
    const onOpenProviders = vi.fn();
    const emptyTarget = document.createElement('div');
    const unconnectedTarget = document.createElement('div');
    document.body.append(emptyTarget, unconnectedTarget);
    mounted.push(
      mount(ModelPicker, {
        target: emptyTarget,
        props: {
          currentModel: null,
          currentProvider: null,
          options: { model: null, provider: null, providers: [] },
          loading: false,
          favorites: [],
          onOpenProviders,
          onToggleFavorite: () => {},
          onSelect: () => {},
        },
      }),
      mount(ModelPicker, {
        target: unconnectedTarget,
        props: {
          currentModel: null,
          currentProvider: null,
          options: {
            model: null,
            provider: null,
            providers: [
              provider({
                slug: 'provider-offline',
                name: 'Provider Offline',
                authenticated: false,
                models: ['offline-one'],
              }),
            ],
          },
          loading: false,
          favorites: [],
          onOpenProviders,
          onToggleFavorite: () => {},
          onSelect: () => {},
        },
      }),
    );
    await settle();

    const emptyPanel = await openPicker(emptyTarget);
    emptyPanel.querySelector<HTMLButtonElement>('[data-picker-setup-provider]')!.click();
    flushSync();
    expect(onOpenProviders).toHaveBeenCalledTimes(1);
    expect(popover()).toBeNull();

    const unconnectedPanel = await openPicker(unconnectedTarget);
    expect(unconnectedPanel.textContent).toContain('No providers signed in yet.');
    unconnectedPanel.querySelector<HTMLButtonElement>('[data-picker-setup-provider]')!.click();
    flushSync();
    expect(onOpenProviders).toHaveBeenCalledTimes(2);
    expect(popover()).toBeNull();
  });

  it('marks peer-discovered models with "seen on another profile" in the list and trigger', async () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    mounted.push(
      mount(ModelPicker, {
        target,
        props: {
          currentModel: 'alpha-peer',
          currentProvider: 'provider-alpha',
          options: {
            model: 'alpha-large',
            provider: 'provider-alpha',
            providers: [
              provider({
                slug: 'provider-alpha',
                name: 'Provider Alpha',
                isCurrent: true,
                authenticated: true,
                models: ['alpha-large', 'alpha-peer'],
                peerDiscoveredModels: ['alpha-peer'],
              }),
            ],
          },
          loading: false,
          favorites: [],
          onToggleFavorite: () => {},
          onSelect: () => {},
        },
      }),
    );
    await settle();

    // Trigger reflects that the selected model was only seen on another profile.
    expect(target.querySelector('[data-model-picker-peer-tag]')?.textContent).toContain(
      'seen on another profile',
    );

    const panel = await openPicker(target);
    const peerBadge = panel.querySelector('[data-peer-discovered]');
    expect(peerBadge?.textContent?.trim()).toBe('seen on another profile');
    // Verified model row does not carry the peer badge.
    const badges = panel.querySelectorAll('[data-peer-discovered]');
    expect(badges).toHaveLength(1);
  });
});
