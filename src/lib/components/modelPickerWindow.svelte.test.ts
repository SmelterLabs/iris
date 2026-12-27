// @vitest-environment jsdom
/**
 * Mounted component tests for ModelPickerPopover virtualization, keyboard navigation across
 * virtualized boundaries, reasoning-effort controls, and memoized provider model labeling.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FavoriteModel, ModelOptionsResponse, ModelProviderOption } from '../types';
import ModelPicker from './ModelPicker.svelte';

const labelModelIdsSpy = vi.hoisted(() => vi.fn());

vi.mock('../modelDisplay', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../modelDisplay')>();
  return {
    ...actual,
    labelModelIds: (...args: Parameters<typeof actual.labelModelIds>) => {
      labelModelIdsSpy(...args);
      return actual.labelModelIds(...args);
    },
  };
});

vi.mock('../transport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../transport')>();
  return {
    ...actual,
    listenEvent: vi.fn(async () => () => {}),
    invokeCommand: vi.fn(async () => ({ available: false, entries: [] })),
  };
});

vi.mock('../ipc', () => ({
  customEndpoints: vi.fn(async () => ({ bridgeAvailable: false, endpoints: [] })),
}));

function makeCatalog(totalModels: number, providerCount: number, heavyFirst = false): ModelOptionsResponse {
  const providers: ModelProviderOption[] = [];
  const firstCount =
    heavyFirst && providerCount > 1
      ? Math.max(1, totalModels - (providerCount - 1) * 10)
      : Math.max(1, totalModels - Math.floor(totalModels / providerCount) * (providerCount - 1));
  const otherCount =
    providerCount > 1 ? Math.floor((totalModels - firstCount) / (providerCount - 1)) : 0;

  for (let p = 0; p < providerCount; p += 1) {
    const slug = p === 0 ? 'openrouter' : `provider-${p}`;
    const name = p === 0 ? 'OpenRouter' : `Provider ${p}`;
    const count = p === 0 ? firstCount : otherCount;
    const models: string[] = [];
    const capabilities: Record<string, { reasoning: boolean; reasoning_efforts: string[] }> = {};
    for (let m = 0; m < count; m += 1) {
      const id = `model-${p}-${String(m).padStart(4, '0')}`;
      models.push(id);
      capabilities[id] = { reasoning: true, reasoning_efforts: ['low', 'medium', 'high', 'max'] };
    }
    providers.push({
      slug,
      name,
      isCurrent: p === 0,
      isUserDefined: false,
      authenticated: p < Math.max(1, providerCount - 1),
      models,
      featuredModels: models.slice(0, 3),
      capabilities,
    });
  }
  return {
    model: providers[0].models[0],
    provider: providers[0].slug,
    providers,
  };
}

const mounted: Array<Record<string, unknown>> = [];

function renderPicker(overrides: Record<string, unknown> = {}) {
  const catalog = (overrides.options as ModelOptionsResponse | undefined) ?? makeCatalog(500, 10);
  const props = $state({
    currentModel: catalog.model as string | null,
    currentProvider: catalog.provider as string | null,
    options: catalog as ModelOptionsResponse | null,
    loading: false,
    loadError: null as string | null,
    favorites: [] as FavoriteModel[],
    defaultOption: null as { label: string } | null,
    showReasoning: true,
    reasoningEffort: 'medium' as string | null,
    usualEffort: 'medium' as string | null,
    onRefresh: vi.fn(),
    onToggleFavorite: vi.fn(),
    onSelect: vi.fn(),
    ...overrides,
  });
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(ModelPicker, { target, props }));
  flushSync();
  return props;
}

async function settle() {
  for (let i = 0; i < 3; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

const popover = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Model picker"]');
const trigger = () => document.querySelector<HTMLButtonElement>('[data-model-picker-trigger]')!;

async function openPicker(): Promise<HTMLElement> {
  trigger().click();
  await settle();
  const panel = popover();
  if (!panel) throw new Error('Picker did not open');
  return panel;
}

function typeSearch(panel: HTMLElement, value: string) {
  const input = panel.querySelector<HTMLInputElement>('input[aria-label="Search models or providers"]')!;
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
}

function press(key: string, target: EventTarget = document.activeElement ?? document.body) {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  flushSync();
}

beforeEach(() => {
  labelModelIdsSpy.mockClear();
});

afterEach(() => {
  for (const component of mounted.splice(0)) unmount(component);
  document.body.innerHTML = '';
});

describe('ModelPickerPopover virtualization and memoization', () => {
  it('windows large expanded providers and search results to a bounded row and DOM node count', async () => {
    const catalog = makeCatalog(1500, 15, true);
    renderPicker({ options: catalog, currentModel: catalog.providers[0].models[0] });
    const panel = await openPicker();

    // OpenRouter has 1,360 models expanded on open, yet only the visible window is mounted.
    const openRows = panel.querySelectorAll('[data-picker-row]').length;
    expect(openRows).toBeGreaterThan(0);
    expect(openRows).toBeLessThan(60);
    expect(panel.querySelectorAll('[data-picker-spacer]').length).toBeGreaterThanOrEqual(1);

    // Searching 'model' matches all 1,500 models, yet DOM stays bounded (< 60 rows, < 1,200 nodes).
    typeSearch(panel, 'model');
    const searchRows = panel.querySelectorAll('[data-picker-row]').length;
    const domNodes = panel.querySelectorAll('*').length;
    expect(searchRows).toBeGreaterThan(0);
    expect(searchRows).toBeLessThan(60);
    expect(domNodes).toBeLessThan(1200);
    expect(panel.querySelectorAll('[data-picker-spacer]').length).toBeGreaterThanOrEqual(1);
  });

  it('bypasses virtualization cleanly for small catalogs (<= 80 rows)', async () => {
    const catalog = makeCatalog(50, 4);
    renderPicker({ options: catalog });
    const panel = await openPicker();
    typeSearch(panel, 'model');

    expect(panel.querySelectorAll('[data-picker-row]')).toHaveLength(50);
    expect(panel.querySelectorAll('[data-picker-spacer]')).toHaveLength(0);
  });

  it('memoizes provider labelModelIds across search keystrokes and invalidates when models change', async () => {
    const providerA: ModelProviderOption = {
      slug: 'provider-a',
      name: 'Provider A',
      isCurrent: true,
      isUserDefined: false,
      authenticated: true,
      models: ['alpha-pro-20250101', 'alpha-mini'],
      featuredModels: [],
    };
    const providerB: ModelProviderOption = {
      slug: 'provider-b',
      name: 'Provider B',
      isCurrent: false,
      isUserDefined: false,
      authenticated: true,
      models: ['beta-pro', 'beta-mini'],
      featuredModels: [],
    };
    const props = renderPicker({
      options: { model: 'alpha-pro-20250101', provider: 'provider-a', providers: [providerA, providerB] },
      currentModel: 'alpha-pro-20250101',
      currentProvider: 'provider-a',
    });
    const panel = await openPicker();

    // Provider A was labeled on open; typing multiple keystrokes must not re-label Provider A or B.
    const afterOpen = labelModelIdsSpy.mock.calls.length;
    expect(afterOpen).toBe(1);

    typeSearch(panel, 'p');
    const afterFirstSearch = labelModelIdsSpy.mock.calls.length;
    expect(afterFirstSearch).toBe(2); // provider-b labeled once on first appearance

    typeSearch(panel, 'pr');
    typeSearch(panel, 'pro');
    typeSearch(panel, 'p');
    typeSearch(panel, 'mini');
    // Zero redundant labelModelIds calls across all subsequent keystrokes!
    expect(labelModelIdsSpy.mock.calls.length).toBe(afterFirstSearch);

    // Updating provider-a's model list adds a second dated variant -> cache invalidates for provider-a only.
    props.options = {
      model: 'alpha-pro-20250101',
      provider: 'provider-a',
      providers: [
        { ...providerA, models: ['alpha-pro-20250101', 'alpha-pro-20250901', 'alpha-mini'] },
        providerB,
      ],
    };
    flushSync();
    typeSearch(panel, 'alpha');
    expect(labelModelIdsSpy.mock.calls.length).toBe(afterFirstSearch + 1);
    expect(panel.textContent).toContain('2025-01-01');
    expect(panel.textContent).toContain('2025-09-01');
  });

  it('navigates across virtualized boundaries with ArrowDown, ArrowUp, Home, End, and Effort bar', async () => {
    const catalog = makeCatalog(500, 10);
    renderPicker({ options: catalog });
    const panel = await openPicker();
    const input = panel.querySelector<HTMLInputElement>('input[aria-label="Search models or providers"]')!;
    typeSearch(panel, 'model');
    input.focus();

    // Home/End inside search input must stay on the input (for caret movement).
    press('End', input);
    expect(document.activeElement).toBe(input);

    // ArrowDown from search focuses first match (s:0).
    press('ArrowDown');
    expect((document.activeElement as HTMLElement).dataset.navId).toBe('s:0');

    // End jumps across the virtualized boundary to the 500th match (s:499) and scrolls the list.
    press('End');
    const lastBtn = document.activeElement as HTMLElement;
    expect(lastBtn.dataset.navId).toBe('s:499');
    expect(lastBtn.querySelector('[data-model-id]')?.getAttribute('data-model-id')).toBe('model-9-0049');
    const listEl = panel.querySelector<HTMLElement>('.iris-picker-list')!;
    expect(listEl.scrollTop).toBeGreaterThan(0);

    // ArrowUp steps to s:498, ArrowDown returns to s:499, next ArrowDown lands on effort control.
    press('ArrowUp');
    expect((document.activeElement as HTMLElement).dataset.navId).toBe('s:498');
    press('ArrowDown');
    expect((document.activeElement as HTMLElement).dataset.navId).toBe('s:499');
    press('ArrowDown');
    expect((document.activeElement as HTMLElement).dataset.navId).toBe('effort');

    // ArrowUp from effort jumps straight back to s:499.
    press('ArrowUp');
    expect((document.activeElement as HTMLElement).dataset.navId).toBe('s:499');

    // Home jumps across the virtualized boundary back to s:0 at the top.
    press('Home');
    expect((document.activeElement as HTMLElement).dataset.navId).toBe('s:0');
    expect(listEl.scrollTop).toBe(0);

    // ArrowUp from s:0 returns to search input.
    press('ArrowUp');
    expect(document.activeElement).toBe(input);
  });

  it('selects a virtualized row and applies its reasoning effort buttons after jumping to the bottom', async () => {
    const catalog = makeCatalog(400, 8);
    const props = renderPicker({ options: catalog, reasoningEffort: 'low' });
    let panel = await openPicker();
    typeSearch(panel, 'model');
    const input = panel.querySelector<HTMLInputElement>('input[aria-label="Search models or providers"]')!;
    input.focus();

    // Jump to the last match (s:399) and pick it directly.
    press('ArrowDown');
    press('End');
    const lastBtn = document.activeElement as HTMLButtonElement;
    expect(lastBtn.dataset.navId).toBe('s:399');
    lastBtn.click();
    await settle();
    expect(props.onSelect).toHaveBeenLastCalledWith({
      provider: 'provider-7',
      model: 'model-7-0049',
      reasoningEffort: 'low',
    });
    expect(popover()).toBeNull();

    // Re-open, jump to s:399 again, navigate to its reasoning effort buttons with ArrowRight, and pick High.
    panel = await openPicker();
    typeSearch(panel, 'model');
    const input2 = panel.querySelector<HTMLInputElement>('input[aria-label="Search models or providers"]')!;
    input2.focus();
    press('ArrowDown');
    press('End');
    press('ArrowRight');
    const markedLevel = document.activeElement as HTMLButtonElement;
    expect(markedLevel.dataset.level).toBe('low');
    press('ArrowRight');
    press('ArrowRight');
    const highBtn = document.activeElement as HTMLButtonElement;
    expect(highBtn.dataset.level).toBe('high');
    highBtn.click();
    await settle();
    expect(props.onSelect).toHaveBeenLastCalledWith({
      provider: 'provider-7',
      model: 'model-7-0049',
      reasoningEffort: 'high',
      effortChosen: true,
    });
  });

  it('picks the true first search match on Enter in the search box even after scrolling far down', async () => {
    const catalog = makeCatalog(400, 8);
    const props = renderPicker({
      options: catalog,
      favorites: [{ provider: 'provider-3', model: 'model-3-0010' }],
    });
    const panel = await openPicker();
    typeSearch(panel, 'model');
    const listEl = panel.querySelector<HTMLElement>('.iris-picker-list')!;
    listEl.scrollTop = 9000;
    listEl.dispatchEvent(new Event('scroll'));
    flushSync();

    // Favorite row s:0 is scrolled off-screen, yet Enter in search picks it (not a mid-list row).
    const input = panel.querySelector<HTMLInputElement>('input[aria-label="Search models or providers"]')!;
    input.focus();
    press('Enter', input);
    await settle();
    expect(props.onSelect).toHaveBeenCalledWith({
      provider: 'provider-3',
      model: 'model-3-0010',
      reasoningEffort: 'medium',
    });
  });

  it('mounts and reveals the active model on open even deep inside a large expanded provider', async () => {
    const catalog = makeCatalog(500, 5, true);
    const deepModel = catalog.providers[0].models[350];
    renderPicker({ options: catalog, currentModel: deepModel, currentProvider: 'openrouter' });
    const panel = await openPicker();

    const current = panel.querySelector<HTMLElement>('[data-current="true"]');
    expect(current).not.toBeNull();
    expect(current!.querySelector('[data-model-id]')?.getAttribute('data-model-id')).toBe(deepModel);
    expect(panel.querySelectorAll('[data-picker-row]').length).toBeLessThan(60);
  });
});
