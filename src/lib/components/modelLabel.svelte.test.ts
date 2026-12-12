// @vitest-environment jsdom
/**
 * The shared model label, mounted for real: on its own, and inside the model picker and the
 * sidebar row, where no raw model id may appear as visible text.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelOptionsResponse, ModelProviderOption, SessionSummary } from '../types';
import LabIcon from './LabIcon.svelte';
import ModelLabel from './ModelLabel.svelte';
import ModelPicker from './ModelPicker.svelte';
import SidebarSessionRow from './SidebarSessionRow.svelte';

const mounted: Array<Record<string, unknown>> = [];

function render(component: unknown, props: Record<string, unknown>): HTMLElement {
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(component as never, { target, props } as never));
  flushSync();
  return target;
}

afterEach(() => {
  for (const component of mounted.splice(0)) unmount(component);
  document.body.innerHTML = '';
});

/** Everything a sighted user can read: text nodes only, no attributes. */
function visibleText(root: ParentNode = document.body): string {
  return (root.textContent ?? '').replace(/\s+/g, ' ').trim();
}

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

const OPTIONS: ModelOptionsResponse = {
  model: 'claude-opus-5-5[1m]',
  provider: 'anthropic',
  providers: [
    provider({
      slug: 'anthropic',
      name: 'Anthropic',
      isCurrent: true,
      models: ['claude-fable-5-2', 'claude-opus-5-5[1m]', 'claude-haiku-4-5', 'claude-haiku-4-5-20251001'],
    }),
    provider({
      slug: 'openrouter',
      name: 'OpenRouter',
      models: ['openai/gpt-6.2-sol', 'google/gemini-4-neon', 'stealth/tinsel-alpha', 'anthropic/claude-fable-5.2'],
    }),
    provider({ slug: 'provider-local', name: 'Local endpoint', isUserDefined: true, models: ['qwen3.8-27b'] }),
  ],
};
const ALL_IDS = OPTIONS.providers.flatMap((p) => p.models);

describe('ModelLabel', () => {
  it('shows the product logo and the readable name, with the raw id only as a tooltip', () => {
    const root = render(ModelLabel, { model: 'claude-fable-5-2', providerName: 'Provider Alpha' });
    const label = root.querySelector<HTMLElement>('.iris-model-label')!;
    expect(visibleText(label)).toBe('Fable 5.2');
    expect(label.title).toBe('claude-fable-5-2 · Provider Alpha');
    expect(label.dataset.modelId).toBe('claude-fable-5-2');

    const icon = label.querySelector('svg')!;
    expect(icon.getAttribute('role')).toBe('img');
    expect(icon.getAttribute('aria-label')).toBe('Anthropic');
    expect(icon.getAttribute('data-lab-icon')).toBe('claude');
    expect(icon.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(icon.getAttribute('fill')).toBe('currentColor');
    // The Claude mark in its own colour, not a shape that follows the text colour.
    expect(icon.querySelector('path')!.getAttribute('fill')).toBe('#D97757');
    // The lab is announced, never written out.
    expect(visibleText(label)).not.toContain('Anthropic');
  });

  it('has a dense and a normal size', () => {
    const dense = render(ModelLabel, { model: 'gpt-6.2-sol', size: 'dense' });
    const normal = render(ModelLabel, { model: 'gpt-6.2-sol' });
    expect(dense.querySelector('.iris-model-label-dense')).not.toBeNull();
    expect(normal.querySelector('.iris-model-label-normal')).not.toBeNull();
    expect(visibleText(dense)).toBe('GPT-6.2 Sol');
  });

  it('shows the neutral icon, hidden from assistive technology, for an unknown lab', () => {
    const root = render(ModelLabel, { model: 'stealth/tinsel-alpha' });
    const icon = root.querySelector('svg')!;
    expect(visibleText(root)).toBe('Tinsel Alpha');
    expect(icon.getAttribute('data-lab-icon')).toBe('generic');
    expect(icon.getAttribute('aria-hidden')).toBe('true');
    expect(icon.hasAttribute('aria-label')).toBe(false);
    expect(icon.querySelector('path')).not.toBeNull();
  });

  it('shows a disambiguator after the name when the list owner passes one', () => {
    const root = render(ModelLabel, { model: 'claude-haiku-4-5-20251001', tag: '2025-10-01' });
    expect(root.querySelector('.iris-model-label-name')!.textContent).toBe('Haiku 4.5');
    expect(root.querySelector('.iris-model-label-tag')!.textContent).toBe('2025-10-01');
  });

  it('prefers a usable name supplied by the gateway', () => {
    const root = render(ModelLabel, { model: 'sample-xl-2', displayName: 'Sample XL Two' });
    expect(visibleText(root)).toBe('Sample XL Two');
  });
});

describe('LabIcon', () => {
  it('is decorative without a label', () => {
    const root = render(LabIcon, { icon: 'openai' });
    const icon = root.querySelector('svg')!;
    expect(icon.getAttribute('aria-hidden')).toBe('true');
    expect(icon.hasAttribute('role')).toBe(false);
  });

  it('draws the Antigravity mark for a Gemini model and the Grok mark for a Grok model', () => {
    const gemini = render(ModelLabel, { model: 'google/gemini-4-neon', provider: 'openrouter' });
    const grok = render(ModelLabel, { model: 'grok-4.7' });
    expect(gemini.querySelector('svg')!.getAttribute('data-lab-icon')).toBe('antigravity');
    expect(gemini.querySelector('svg')!.getAttribute('aria-label')).toBe('Google');
    expect(grok.querySelector('svg')!.getAttribute('data-lab-icon')).toBe('grok');
    expect(grok.querySelector('svg')!.getAttribute('aria-label')).toBe('xAI');
  });

  it('gives two copies of a logo with gradients or masks separate ids', () => {
    const first = render(LabIcon, { icon: 'antigravity' });
    const second = render(LabIcon, { icon: 'antigravity' });
    const ids = (root: ParentNode) => [...root.querySelectorAll('[id]')].map((el) => el.id);
    expect(ids(first).length).toBeGreaterThan(0);
    expect(ids(first).length).toBe(ids(second).length);
    expect(ids(first).filter((id) => ids(second).includes(id))).toEqual([]);
    // Every reference inside a copy points at an id of the same copy.
    const refs = [...first.querySelectorAll('[mask], [filter], [fill^="url("]')].flatMap((el) =>
      ['mask', 'filter', 'fill'].map((name) => /url\(#([^)]+)\)/.exec(el.getAttribute(name) ?? '')?.[1]),
    );
    expect(refs.filter(Boolean).length).toBeGreaterThan(0);
    for (const ref of refs.filter(Boolean)) expect(ids(first)).toContain(ref);
  });

  it('is drawn grey when muted', () => {
    const root = render(LabIcon, { icon: 'claude', muted: true });
    expect(root.querySelector('svg')!.classList.contains('iris-lab-icon-muted')).toBe(true);
    expect(render(LabIcon, { icon: 'claude' }).querySelector('.iris-lab-icon-muted')).toBeNull();
  });
});

describe('no raw model id as visible text', () => {
  async function settle() {
    for (let i = 0; i < 3; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSync();
    }
  }

  function expectNoRawIds(root: ParentNode) {
    const text = visibleText(root);
    for (const id of ALL_IDS) expect([id, text.includes(id)]).toEqual([id, false]);
  }

  it('holds in the model picker: trigger, header, favorites, group headers and rows', async () => {
    render(ModelPicker, {
      currentModel: 'claude-opus-5-5[1m]',
      currentProvider: 'anthropic',
      options: OPTIONS,
      loading: false,
      favorites: [
        { provider: 'anthropic', model: 'claude-fable-5-2' },
        { provider: 'openrouter', model: 'anthropic/claude-fable-5.2' },
      ],
      onToggleFavorite: vi.fn(),
      onSelect: vi.fn(),
    });
    const trigger = document.querySelector<HTMLButtonElement>('[data-model-picker-trigger]')!;
    // The provider tag is left out when it would only repeat the lab's name.
    expect(visibleText(trigger)).toBe('Opus 5.5 1M ▾');
    expect(trigger.getAttribute('aria-label')).toBe('Model: Anthropic Opus 5.5 1M. Change model');
    expect(trigger.querySelector('[data-model-id]')!.getAttribute('title')).toContain('claude-opus-5-5[1m]');

    trigger.click();
    await settle();
    const panel = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Model picker"]')!;
    // The provider of the chosen model is open already; open the others too.
    for (const header of panel.querySelectorAll<HTMLElement>('button[aria-expanded="false"]')) header.click();
    flushSync();

    expectNoRawIds(panel);
    expect(visibleText(panel.querySelector('[data-picker-current]')!)).toBe('selected: Opus 5.5 1M');

    // The same model through two providers is told apart in Favorites.
    const favorites = panel.querySelector<HTMLElement>('section[aria-label="Favorites"]')!;
    expect(
      [...favorites.querySelectorAll('.iris-model-label')].map((el) => visibleText(el)),
    ).toEqual(['Fable 5.2 Anthropic', 'Fable 5.2 OpenRouter']);

    // Provider group headers carry a logo; a custom endpoint takes its models' lab.
    const headerIcons = [...panel.querySelectorAll('button[aria-expanded] svg[data-lab-icon]')].map((el) =>
      el.getAttribute('data-lab-icon'),
    );
    expect(headerIcons).toEqual(['claude', 'qwen', 'openrouter']);

    // Rows: readable names, a date only where two ids would read the same, raw id on hover.
    const rows = [...panel.querySelectorAll('button[data-nav]:not([aria-expanded]) .iris-model-label')];
    const byId = new Map(rows.map((el) => [el.getAttribute('data-model-id'), visibleText(el)]));
    expect(byId.get('claude-haiku-4-5')).toBe('Haiku 4.5');
    expect(byId.get('claude-haiku-4-5-20251001')).toBe('Haiku 4.5 2025-10-01');
    expect(byId.get('openai/gpt-6.2-sol')).toBe('GPT-6.2 Sol');
    expect(byId.get('stealth/tinsel-alpha')).toBe('Tinsel Alpha');
    for (const el of rows) expect(el.getAttribute('title')).toContain(el.getAttribute('data-model-id'));

    // A search lists its matches in one list, each with the provider that offers it.
    const search = panel.querySelector('input')!;
    search.value = 'haiku';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expectNoRawIds(panel);
    expect(
      [...panel.querySelectorAll('[data-picker-matches] .iris-model-label')].map((el) => visibleText(el)),
    ).toEqual(['Haiku 4.5 Anthropic', 'Haiku 4.5 2025-10-01 · Anthropic']);
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    expect(
      panel.querySelector('[aria-label="Add Anthropic Haiku 4.5 (anthropic) to favorites"]'),
    ).not.toBeNull();
  });

  it('finds models by readable name and by raw id in the picker search', async () => {
    render(ModelPicker, {
      currentModel: null,
      currentProvider: null,
      options: OPTIONS,
      loading: false,
      favorites: [],
      onToggleFavorite: vi.fn(),
      onSelect: vi.fn(),
    });
    document.querySelector<HTMLButtonElement>('[data-model-picker-trigger]')!.click();
    await settle();
    const panel = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Model picker"]')!;
    const search = panel.querySelector('input')!;
    const found = (query: string) => {
      search.value = query;
      search.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
      return [...panel.querySelectorAll('button[data-nav]:not([aria-expanded]) [data-model-id]')].map(
        (el) => el.getAttribute('data-model-id'),
      );
    };
    expect(found('fable 5.2')).toEqual(['claude-fable-5-2', 'anthropic/claude-fable-5.2']);
    expect(found('claude-fable-5-2')).toEqual(['claude-fable-5-2']);
    expect(found('gpt-6.2 sol')).toEqual(['openai/gpt-6.2-sol']);
    expect(found('google')).toEqual(['google/gemini-4-neon']);
  });

  it('holds in a sidebar session row', () => {
    const session: SessionSummary = {
      id: 'session-1',
      title: 'Demo session',
      preview: '',
      hostId: 'host-local',
      agentId: 'agent-alpha',
      agentName: 'Alpha',
      agentColor: '#6366f1',
      projectName: 'Demo App',
      cwd: '/workspace/demo-app',
      gitBranch: null,
      model: 'claude-fable-5-2',
      provider: 'anthropic',
      status: 'idle' as SessionSummary['status'],
      pinned: false,
      archived: false,
      createdAt: 1_700_000_000,
      updatedAt: 1_700_000_000,
      messageCount: 3,
    };
    const root = render(SidebarSessionRow, {
      session,
      selected: false,
      busy: false,
      density: 'comfortable',
      showAgent: true,
      showProject: true,
      renaming: false,
      onSelect: vi.fn(),
      onPinToggle: vi.fn(),
      onOpenMenu: vi.fn(),
      onCommitRename: vi.fn(),
      onCancelRename: vi.fn(),
    });
    const label = root.querySelector<HTMLElement>('.iris-model-label')!;
    expect(visibleText(label)).toBe('Fable 5.2');
    expect(label.title).toBe('claude-fable-5-2');
    expect(label.querySelector('svg')!.getAttribute('aria-label')).toBe('Anthropic');
    expect(visibleText(root)).not.toContain('claude-fable-5-2');
    // The row tooltip names the model the readable way too.
    expect(root.innerHTML).toContain('Fable 5.2');
  });
});
