// @vitest-environment jsdom
/**
 * The shared model picker, mounted for real: on its own and in the "New session defaults"
 * settings section. The composer's picker is covered in `sessionSetupControls.svelte.test.ts`.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toggleFavorite } from '../modelPicker';
import NewSessionDefaultsSection from '../settings/sections/NewSessionDefaultsSection.svelte';
import type {
  AgentConfig,
  FavoriteModel,
  HostConfig,
  ModelOptionsResponse,
  ModelProviderOption,
  NewSessionDefaults,
  ProjectConfig,
} from '../types';
import ModelPicker from './ModelPicker.svelte';

const getModelOptions = vi.hoisted(() => vi.fn());
vi.mock('../ipc', () => ({ getModelOptions }));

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
    provider({
      slug: 'provider-alpha',
      name: 'Provider Alpha',
      isCurrent: true,
      models: ['alpha-large', 'alpha-small'],
    }),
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
const AGENTS: AgentConfig[] = [
  { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: null },
  { id: 'agent-beta', hostId: 'host-remote', profile: 'beta', name: 'Beta', color: '#10b981', defaultProject: null },
  { id: 'agent-gamma', hostId: 'host-remote', profile: 'gamma', name: 'Gamma', color: '#f59e0b', defaultProject: null },
];
const PROJECTS: ProjectConfig[] = [{ id: 'demo-app', name: 'Demo App', path: '/workspace/demo-app' }];
const NO_DEFAULTS: NewSessionDefaults = { hostId: null, agentId: null, projectId: null, model: null, autoName: true, namingModel: null };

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

  it('opens outside any clipping parent, with providers collapsed and unconnected ones last', async () => {
    renderPicker();
    const panel = await openPicker();
    expect(panel.parentElement).toBe(document.body);
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(panel.querySelector('input'));

    const groups = [...panel.querySelectorAll<HTMLElement>('button[aria-expanded]')];
    expect(groups.map((g) => g.getAttribute('aria-expanded'))).toEqual(['false', 'false', 'false']);
    expect(groups.map((g) => g.textContent!.includes('not connected'))).toEqual([false, false, true]);
    expect(groups[2].textContent).toContain('Provider Offline');
    expect(modelRows(panel)).toEqual([]);
  });

  it('expands a provider on click and auto-expands search matches', async () => {
    renderPicker();
    const panel = await openPicker();
    buttonByText(panel, 'Provider Beta').click();
    flushSync();
    expect(modelRows(panel)).toEqual(['beta-one', 'beta-two']);

    type(panel.querySelector('input')!, 'small');
    expect(modelRows(panel)).toEqual(['alpha-small']);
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

  const effortGroup = (panel: HTMLElement) => panel.querySelector<HTMLElement>('[aria-label="Reasoning effort"]')!;
  const effortLabels = (panel: HTMLElement) =>
    [...effortGroup(panel).querySelectorAll('button')].map((b) => b.textContent!.trim());
  const pressedEffort = (panel: HTMLElement) =>
    [...effortGroup(panel).querySelectorAll('button[aria-pressed="true"]')].map((b) => b.textContent!.trim());

  async function pickBetaTwo(panel: HTMLElement) {
    buttonByText(panel, 'Provider Beta').click();
    flushSync();
    buttonByText(panel, 'Beta Two').click();
    await settle();
  }

  it('offers the reasoning levels without a Default choice and starts on Medium', async () => {
    const props = renderPicker({ showReasoning: true });
    const panel = await openPicker();
    expect(effortLabels(panel)).toEqual(['Off', 'Low', 'Med', 'High']);
    expect(pressedEffort(panel)).toEqual(['Med']);

    await pickBetaTwo(panel);
    expect(props.onSelect).toHaveBeenCalledWith({
      provider: 'provider-beta',
      model: 'beta-two',
      reasoningEffort: 'medium',
    });
  });

  it('reads a missing, empty or unknown reasoning effort as Medium', async () => {
    for (const reasoningEffort of [null, '', 'default']) {
      renderPicker({ showReasoning: true, reasoningEffort });
      expect(pressedEffort(await openPicker())).toEqual(['Med']);
      press('Escape');
      for (const component of mounted.splice(0)) unmount(component);
      document.body.innerHTML = '';
    }
  });

  it('reports the level picked before the model', async () => {
    const props = renderPicker({ showReasoning: true });
    const panel = await openPicker();
    buttonByText(effortGroup(panel), 'High').click();
    flushSync();
    expect(pressedEffort(panel)).toEqual(['High']);
    await pickBetaTwo(panel);
    expect(props.onSelect).toHaveBeenCalledWith({
      provider: 'provider-beta',
      model: 'beta-two',
      reasoningEffort: 'high',
    });
  });

  it('reopens on the level the session already has', async () => {
    const props = renderPicker({ showReasoning: true, reasoningEffort: 'low' });
    let panel = await openPicker();
    expect(pressedEffort(panel)).toEqual(['Low']);

    // A level clicked without picking a model is not a choice: the next open shows what is in effect.
    buttonByText(effortGroup(panel), 'High').click();
    flushSync();
    press('Escape');
    panel = await openPicker();
    expect(pressedEffort(panel)).toEqual(['Low']);
    press('Escape');

    // The surface owns the level, as it owns the model.
    props.reasoningEffort = 'high';
    flushSync();
    expect(pressedEffort(await openPicker())).toEqual(['High']);
  });

  it('shows the reasoning control only where the surface asks for it', async () => {
    renderPicker({ showReasoning: true });
    expect((await openPicker()).querySelector('[aria-label="Reasoning effort"]')).not.toBeNull();
    press('Escape');
    for (const component of mounted.splice(0)) unmount(component);
    document.body.innerHTML = '';

    renderPicker();
    expect((await openPicker()).querySelector('[aria-label="Reasoning effort"]')).toBeNull();
  });
});

describe('new session defaults settings section', () => {
  function renderSection(overrides: { defaults?: NewSessionDefaults; favorites?: FavoriteModel[]; agents?: AgentConfig[] } = {}) {
    const props = $state({
      ui: {
        favoriteModels: overrides.favorites ?? [],
        newSessionDefaults: overrides.defaults ?? NO_DEFAULTS,
      },
      config: { hosts: HOSTS, agents: overrides.agents ?? AGENTS, projects: PROJECTS },
      onUiChange: vi.fn(async (patch: { favoriteModels?: FavoriteModel[]; newSessionDefaults?: NewSessionDefaults }) => {
        props.ui = { ...props.ui, ...patch };
      }),
    });
    return render(NewSessionDefaultsSection, props);
  }

  it('chooses the default model with the shared picker instead of a select', async () => {
    renderSection();
    await settle();
    // Host, agent and project stay selects; the model is the picker.
    expect([...document.querySelectorAll('select')].map((s) => s.id)).toEqual([
      'settings-default-host',
      'settings-default-agent',
      'settings-default-project',
    ]);
    expect(trigger().id).toBe('settings-default-model');
    expect(trigger().textContent).toContain("The agent's own default");
  });

  it('saves the picked model as the default and shows it on the trigger', async () => {
    const props = renderSection();
    await settle();
    const panel = await openPicker();
    expect(panel.textContent).toContain('Models offered by Alpha on Local Host');
    buttonByText(panel, 'Provider Beta').click();
    flushSync();
    buttonByText(panel, 'Beta Two').click();
    await settle();
    expect(props.onUiChange).toHaveBeenCalledWith({
      newSessionDefaults: { ...NO_DEFAULTS, model: { provider: 'provider-beta', model: 'beta-two' } },
    });
    expect(trigger().textContent).toContain('Beta Two');
  });

  it("clears the default through the agent's own default row", async () => {
    const props = renderSection({
      defaults: { ...NO_DEFAULTS, model: { provider: 'provider-alpha', model: 'alpha-small' } },
    });
    await settle();
    expect(trigger().textContent).toContain('Alpha Small');
    const panel = await openPicker();
    panel.querySelector<HTMLElement>('[data-picker-default]')!.click();
    await settle();
    expect(props.onUiChange).toHaveBeenCalledWith({ newSessionDefaults: NO_DEFAULTS });
  });

  it('lists the models of the default agent and reloads them when that agent changes', async () => {
    const props = renderSection({ defaults: { ...NO_DEFAULTS, agentId: 'agent-beta' } });
    await settle();
    expect(getModelOptions).toHaveBeenLastCalledWith('agent-beta');
    props.ui = { ...props.ui, newSessionDefaults: { ...NO_DEFAULTS, agentId: 'agent-alpha' } };
    await settle();
    expect(getModelOptions).toHaveBeenLastCalledWith('agent-alpha');
    const panel = await openPicker();
    expect(panel.querySelectorAll('button[aria-expanded]').length).toBe(3);
  });

  it('shows an unreachable gateway inside the picker and keeps the saved default', async () => {
    const saved = { provider: 'provider-alpha', model: 'alpha-small' };
    const props = renderSection({ defaults: { ...NO_DEFAULTS, agentId: 'agent-gamma', model: saved } });
    await settle();
    expect(trigger().textContent).toContain('Alpha Small');
    const panel = await openPicker();
    expect(panel.textContent).toContain('Models could not be loaded: Gateway is offline.');
    expect(props.onUiChange).not.toHaveBeenCalled();
  });

  it('explains an empty roster inside the picker', async () => {
    renderSection({ agents: [] });
    await settle();
    const panel = await openPicker();
    expect(panel.textContent).toContain('Add an agent to list its models.');
    expect(getModelOptions).not.toHaveBeenCalled();
  });

  it('writes a star to the shared favorites list, which the favorites list below shows', async () => {
    const props = renderSection();
    await settle();
    const panel = await openPicker();
    buttonByText(panel, 'Provider Alpha').click();
    flushSync();
    panel.querySelector<HTMLElement>('[aria-label="Add Alpha Small (provider-alpha) to favorites"]')!.click();
    await settle();
    expect(props.onUiChange).toHaveBeenCalledWith({
      favoriteModels: [{ provider: 'provider-alpha', model: 'alpha-small' }],
    });
    expect(document.querySelector('section[aria-label="Favorite models"]')!.textContent).toContain('Alpha Small');
    expect(panel.querySelector('section[aria-label="Favorites"]')!.textContent).toContain('Alpha Small');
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
      mount(NewSessionDefaultsSection, {
        target: sectionTarget,
        props: {
          get ui() {
            return { favoriteModels: shared.favorites, newSessionDefaults: NO_DEFAULTS };
          },
          config: { hosts: HOSTS, agents: AGENTS, projects: PROJECTS },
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
    expect(sectionTarget.querySelector('section[aria-label="Favorite models"]')!.textContent).toContain(
      'No favorite models yet.',
    );
  });
});
