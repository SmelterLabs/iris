import { describe, expect, it } from 'vitest';
import {
  buildProviderGroups,
  computePopoverPlacement,
  describePickerSelection,
  hasColdUnavailableFavorite,
  initiallyExpanded,
  isFavorite,
  isPeerDiscoveredModel,
  mergeSameHostModelOptions,
  parseFavorites,
  POPOVER_ANCHOR_GAP,
  POPOVER_EDGE_GAP,
  POPOVER_MAX_HEIGHT,
  POPOVER_MAX_WIDTH,
  providerModelEfforts,
  providerModels,
  verifiedProviderModels,
  withSameHostPeerDiscovery,
  resolveActiveModel,
  resolveFavorites,
  resolvePickerEffort,
  resolvePickerSelection,
  sortProviders,
  supportsFast,
  toggleFavorite,
} from './modelPicker';
import type { FavoriteModel, ModelOptionsResponse, ModelProviderOption } from './types';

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

describe('Fast mode routes', () => {
  it('uses the gateway fast flag before legacy flags or route guesses', () => {
    const future = provider({ slug: 'other', capabilities: { new: { fast: true } } });
    const restricted = provider({ slug: 'openai', capabilities: { 'gpt-6': { fast: false, fast_mode: true } } });
    expect(supportsFast(future, 'new')).toBe(true);
    expect(supportsFast(restricted, 'gpt-6')).toBe(false);
  });
  it.each([
    ['openai-codex', 'gpt-6.3-astra-900k', true], ['openai', 'gpt-5-codex', false],
    ['openai-api', 'o3', true], ['xai', 'grok-4.6-reasoning', true], ['xai', 'grok-4', false],
    ['anthropic', 'anthropic/claude-opus-5.5', true], ['anthropic', 'claude-opus-4-7', false],
    ['anthropic', 'claude-fable-5-2', true], ['openrouter', 'openai/gpt-6.2-sol', false],
  ] as const)('%s / %s', (slug, model, expected) => {
    expect(supportsFast(provider({ slug }), model)).toBe(expected);
  });
  it('respects route and catalog constraints', () => {
    expect(supportsFast(provider({slug: 'openai', apiUrl: 'https://proxy.example'}), 'gpt-6')).toBe(false);
    expect(supportsFast(provider({slug: 'openai', capabilities: {'gpt-6': {fast_mode: false}}}), 'gpt-6')).toBe(false);
    expect(supportsFast(provider({slug: 'other', capabilities: {new: {fast_mode: true}}}), 'new')).toBe(true);
  });
});

const manyModels = Array.from({ length: 60 }, (_, i) => `bulk-model-${i + 1}`);

const options: ModelOptionsResponse = {
  model: 'alpha-large',
  provider: 'alpha',
  providers: [
    provider({
      slug: 'zeta-offline',
      name: 'Zeta Offline',
      authenticated: false,
      models: ['zeta-one'],
    }),
    provider({
      slug: 'bulk',
      name: 'Bulk Router',
      models: manyModels,
      featuredModels: ['bulk-model-3'],
    }),
    provider({
      slug: 'alpha',
      name: 'Alpha',
      isCurrent: true,
      models: ['alpha-large', 'alpha-small'],
    }),
    provider({
      slug: 'local',
      name: 'Local Runtime',
      authenticated: null,
      isUserDefined: true,
      models: [],
      featuredModels: ['local-coder', 'local-chat'],
    }),
    provider({ slug: 'empty', name: 'Empty Provider', authenticated: false }),
  ],
};

const noActive = { model: null, provider: null };
const none = new Set<string>();

describe('provider ordering and model lists', () => {
  it('sorts connected providers first and unconnected ones last', () => {
    expect(sortProviders(options.providers).map((p) => p.slug)).toEqual([
      'alpha',
      'bulk',
      'local',
      'empty',
      'zeta-offline',
    ]);
  });

  it('falls back to featuredModels when models is empty', () => {
    const local = options.providers.find((p) => p.slug === 'local')!;
    expect(providerModels(local)).toEqual(['local-coder', 'local-chat']);
  });
});

describe('buildProviderGroups', () => {
  it('lists every provider collapsed by default, including unconnected ones', () => {
    const groups = buildProviderGroups(options, '', none, noActive);
    expect(groups).toHaveLength(options.providers.length);
    expect(groups.every((g) => g.expanded === false)).toBe(true);
    expect(groups.find((g) => g.provider.slug === 'zeta-offline')?.connected).toBe(false);
    expect(groups.find((g) => g.provider.slug === 'alpha')?.connected).toBe(true);
  });

  it('expands only the providers the user opened', () => {
    const groups = buildProviderGroups(options, '', new Set(['bulk']), noActive);
    expect(groups.filter((g) => g.expanded).map((g) => g.provider.slug)).toEqual(['bulk']);
  });

  it('lists all models of a provider with no truncation', () => {
    const groups = buildProviderGroups(options, '', new Set(['bulk']), noActive);
    const bulk = groups.find((g) => g.provider.slug === 'bulk')!;
    expect(bulk.models).toEqual(manyModels);
    expect(bulk.totalCount).toBe(60);
  });

  it('auto-expands matching groups while searching and hides the rest', () => {
    const groups = buildProviderGroups(options, 'SMALL', none, noActive);
    expect(groups.map((g) => g.provider.slug)).toEqual(['alpha']);
    expect(groups[0].expanded).toBe(true);
    expect(groups[0].models).toEqual(['alpha-small']);
    expect(groups[0].totalCount).toBe(2);
  });

  it('keeps every model of a provider whose name or slug matches the search', () => {
    const groups = buildProviderGroups(options, 'router', none, noActive);
    expect(groups.map((g) => g.provider.slug)).toEqual(['bulk']);
    expect(groups[0].models).toHaveLength(60);
  });

  it('matches the readable name and the lab as well as the raw id', () => {
    const named: ModelOptionsResponse = {
      model: null,
      provider: null,
      providers: [
        provider({
          slug: 'provider-alpha',
          name: 'Provider Alpha',
          models: ['claude-fable-5-2', 'claude-opus-5-5[1m]', 'gpt-6.2-sol', 'o4-mini'],
        }),
      ],
    };
    const found = (query: string) =>
      buildProviderGroups(named, query, none, noActive).flatMap((g) => g.models);
    expect(found('fable 5.2')).toEqual(['claude-fable-5-2']);
    expect(found('claude-fable-5-2')).toEqual(['claude-fable-5-2']);
    expect(found('opus 1m')).toEqual(['claude-opus-5-5[1m]']);
    expect(found('GPT-6.2')).toEqual(['gpt-6.2-sol']);
    expect(found('openai')).toEqual(['gpt-6.2-sol', 'o4-mini']);
    expect(found('anthropic')).toEqual(['claude-fable-5-2', 'claude-opus-5-5[1m]']);
    expect(found('nothing-like-this')).toEqual([]);
  });

  it('returns to the collapsed state when the search is cleared', () => {
    expect(buildProviderGroups(options, 'small', none, noActive)[0].expanded).toBe(true);
    const cleared = buildProviderGroups(options, '   ', none, noActive);
    expect(cleared).toHaveLength(options.providers.length);
    expect(cleared.some((g) => g.expanded)).toBe(false);
  });

  it('flags the provider that contains the active model', () => {
    const active = resolveActiveModel('alpha-small', 'alpha', options);
    const groups = buildProviderGroups(options, '', none, active);
    expect(groups.filter((g) => g.containsActive).map((g) => g.provider.slug)).toEqual(['alpha']);
  });

  it('uses the gateway default as the active model when the session has none', () => {
    expect(resolveActiveModel(null, null, options)).toEqual({
      model: 'alpha-large',
      provider: 'alpha',
    });
  });

  it('returns no groups before options load', () => {
    expect(buildProviderGroups(null, '', none, noActive)).toEqual([]);
  });
});

describe('favorites', () => {
  const fav: FavoriteModel = { provider: 'alpha', model: 'alpha-small' };

  it('adds a favorite and removes it again', () => {
    const added = toggleFavorite([], fav);
    expect(added).toEqual([fav]);
    expect(isFavorite(added, 'alpha', 'alpha-small')).toBe(true);

    const removed = toggleFavorite(added, { ...fav });
    expect(removed).toEqual([]);
    expect(isFavorite(removed, 'alpha', 'alpha-small')).toBe(false);
  });

  it('identifies a favorite by provider slug plus model id', () => {
    const list = toggleFavorite([fav], { provider: 'bulk', model: 'alpha-small' });
    expect(list).toHaveLength(2);
    expect(isFavorite(list, 'local', 'alpha-small')).toBe(false);
  });

  it('survives a persistence round trip through serialized configuration', () => {
    const saved = toggleFavorite(toggleFavorite([], fav), { provider: 'bulk', model: 'bulk-model-7' });
    const restored = parseFavorites(JSON.parse(JSON.stringify({ favoriteModels: saved })).favoriteModels);
    expect(restored).toEqual(saved);
  });

  it('drops malformed and duplicate entries when reading persisted favorites', () => {
    expect(parseFavorites(undefined)).toEqual([]);
    expect(
      parseFavorites([fav, { ...fav }, { provider: 'alpha' }, { provider: '', model: 'x' }, 'text', null]),
    ).toEqual([fav]);
  });

  it('keeps a favorite the gateway no longer offers and flags it unavailable', () => {
    const resolved = resolveFavorites(
      [fav, { provider: 'alpha', model: 'alpha-retired' }, { provider: 'gone', model: 'gone-one' }],
      options,
    );
    expect(resolved.map((r) => r.available)).toEqual([true, false, false]);
    expect(resolved[0].providerName).toBe('Alpha');
    expect(resolved[2].providerName).toBe('gone');
  });

  it('does not flag favorites unavailable before options load', () => {
    expect(resolveFavorites([fav], null)[0].available).toBe(true);
  });

  it('resolves a favorite offered only through featuredModels', () => {
    const resolved = resolveFavorites([{ provider: 'local', model: 'local-chat' }], options);
    expect(resolved[0].available).toBe(true);
  });

  it('flags a cold retry when a favorite provider is missing or connected without the model', () => {
    expect(hasColdUnavailableFavorite([], options)).toBe(false);
    expect(hasColdUnavailableFavorite([fav], options)).toBe(false);
    // Provider absent from the initial cold response (e.g. plugin provider still warming).
    expect(
      hasColdUnavailableFavorite([{ provider: 'warming-plugin', model: 'model-x' }], options),
    ).toBe(true);
    // Connected provider present, but the favorite model is not in its list yet.
    expect(
      hasColdUnavailableFavorite([{ provider: 'alpha', model: 'alpha-new' }], options),
    ).toBe(true);
    // Explicitly unauthenticated provider should not trigger a retry.
    expect(
      hasColdUnavailableFavorite([{ provider: 'zeta-offline', model: 'zeta-missing' }], options),
    ).toBe(false);
  });
});

describe('providers opened when a picker opens', () => {
  const slugs = (active: { model: string | null; provider: string | null }, favorites: FavoriteModel[] = []) =>
    [...initiallyExpanded(options, active, favorites)];

  it('opens the provider that holds the chosen model', () => {
    expect(slugs({ model: 'alpha-small', provider: 'alpha' })).toEqual(['alpha']);
    expect(slugs({ model: 'local-chat', provider: 'local' })).toEqual(['local']);
  });

  it('finds the provider of a model reported without one', () => {
    expect(slugs({ model: 'bulk-model-7', provider: null })).toEqual(['bulk']);
  });

  it('opens nothing when the chosen model is in view among the favorites', () => {
    expect(slugs({ model: 'alpha-small', provider: 'alpha' }, [{ provider: 'alpha', model: 'alpha-small' }])).toEqual([]);
    // A favorite of the same name on another provider does not count.
    expect(slugs({ model: 'alpha-small', provider: 'alpha' }, [{ provider: 'bulk', model: 'alpha-small' }])).toEqual([
      'alpha',
    ]);
  });

  it('opens nothing without a chosen model, a known list or a provider that lists the model', () => {
    expect(slugs(noActive)).toEqual([]);
    expect([...initiallyExpanded(null, { model: 'alpha-small', provider: 'alpha' }, [])]).toEqual([]);
    expect(slugs({ model: 'retired-model', provider: 'alpha' })).toEqual([]);
    expect(slugs({ model: 'alpha-small', provider: 'gone' })).toEqual([]);
  });
});

describe('reasoning effort of a picked model', () => {
  const withLevels: ModelOptionsResponse = {
    model: 'alpha-large',
    provider: 'alpha',
    providers: [
      provider({
        slug: 'alpha',
        name: 'Alpha',
        isCurrent: true,
        models: ['alpha-large', 'alpha-small', 'alpha-plain'],
        capabilities: {
          'alpha-small': { reasoning: true, reasoning_efforts: ['low', 'high'] },
          'alpha-plain': { reasoning: false },
        },
      }),
      provider({ slug: 'beta', name: 'Beta', models: ['alpha-small'] }),
      provider({ slug: 'offline', name: 'Offline', authenticated: false, models: ['offline-one', 'alpha-small'] }),
    ],
  };
  const alpha = withLevels.providers[0];

  it('reads the levels from what the gateway says about the model', () => {
    expect(providerModelEfforts(alpha, 'alpha-small')).toEqual({ levels: ['low', 'high'], source: 'gateway' });
    expect(providerModelEfforts(alpha, 'alpha-plain')).toEqual({ levels: [], source: 'gateway' });
    expect(providerModelEfforts(alpha, 'alpha-large').source).toBe('generic');
    // The same id through a provider that says nothing about it.
    expect(providerModelEfforts(withLevels.providers[1], 'alpha-small').source).toBe('generic');
    expect(providerModelEfforts(undefined, 'gemini-4-argon')).toEqual({
      levels: ['low', 'medium', 'high'],
      source: 'family',
    });
  });

  it('fits the level in use to the model the control applies to', () => {
    expect(resolvePickerEffort(withLevels, { model: 'alpha-small', provider: 'alpha' }, 'max')).toEqual({
      provider: 'alpha',
      model: 'alpha-small',
      levels: ['low', 'high'],
      source: 'gateway',
      current: 'high',
    });
    expect(resolvePickerEffort(withLevels, { model: 'alpha-small', provider: 'alpha' }, 'medium')?.current).toBe('low');
  });

  it('has no level in effect while none was sent', () => {
    const effort = resolvePickerEffort(withLevels, { model: 'alpha-large', provider: 'alpha' }, null);
    expect(effort?.current).toBeNull();
    expect(effort?.levels).toEqual(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('has no levels for a model without a reasoning control', () => {
    expect(resolvePickerEffort(withLevels, { model: 'alpha-plain', provider: 'alpha' }, 'high')).toMatchObject({
      levels: [],
      current: null,
    });
  });

  it('finds the provider of a model reported without one, a connected one first', () => {
    expect(resolvePickerEffort(withLevels, { model: 'alpha-small', provider: null }, 'high')).toMatchObject({
      provider: 'alpha',
      levels: ['low', 'high'],
    });
    expect(resolvePickerEffort(withLevels, { model: 'offline-one', provider: null }, 'high')?.provider).toBe('offline');
  });

  it('still answers for a provider the list does not hold, from the model family', () => {
    expect(resolvePickerEffort(null, { model: 'grok-4.6', provider: 'provider-x' }, 'max')).toEqual({
      provider: 'provider-x',
      model: 'grok-4.6',
      levels: ['low', 'medium', 'high', 'xhigh'],
      source: 'family',
      current: 'xhigh',
    });
  });

  it('has nothing to set a level for without a model or a provider to send it through', () => {
    expect(resolvePickerEffort(withLevels, { model: null, provider: null }, 'high')).toBeNull();
    expect(resolvePickerEffort(withLevels, { model: 'unlisted-model', provider: null }, 'high')).toBeNull();
    expect(resolvePickerEffort(null, { model: 'alpha-small', provider: null }, 'high')).toBeNull();
  });
});

describe('model lists merged across profiles of one host', () => {
  const cold: ModelOptionsResponse = {
    model: 'alpha-large',
    provider: 'alpha',
    providers: [
      provider({
        slug: 'alpha',
        models: ['alpha-large'],
        capabilities: { 'alpha-large': { reasoning_efforts: ['low'] } },
      }),
      provider({ slug: 'offline', authenticated: false, models: [] }),
    ],
  };
  const warm: ModelOptionsResponse = {
    model: 'alpha-large',
    provider: 'alpha',
    providers: [
      provider({
        slug: 'alpha',
        models: ['alpha-large', 'alpha-small'],
        capabilities: {
          'alpha-large': { reasoning_efforts: ['low', 'high'] },
          'alpha-small': { reasoning: false },
        },
      }),
      provider({ slug: 'offline', models: ['offline-one'] }),
    ],
  };

  it('adds the models a peer lists, with what the peer says about them', () => {
    const merged = mergeSameHostModelOptions(cold, [warm]);
    expect(merged.providers[0].models).toEqual(['alpha-large', 'alpha-small']);
    expect(merged.providers[0].peerDiscoveredModels).toEqual(['alpha-small']);
    expect(verifiedProviderModels(merged.providers[0])).toEqual(['alpha-large']);
    expect(isPeerDiscoveredModel(merged, 'alpha', 'alpha-small')).toBe(true);
    expect(isPeerDiscoveredModel(merged, 'alpha', 'alpha-large')).toBe(false);
    expect(merged.providers[0].capabilities).toEqual({
      // The profile's own word about a model it lists itself wins.
      'alpha-large': { reasoning_efforts: ['low'] },
      'alpha-small': { reasoning: false },
    });
    // A provider this profile is not connected to stays as it is.
    expect(merged.providers[1]).toBe(cold.providers[1]);
  });

  it('keeps raw per-profile caches unpolluted when deriving same-host peer discovery views', () => {
    const rawByAgent = {
      'agent-cold': cold,
      'agent-warm': warm,
    };
    const agents = [
      { id: 'agent-cold', hostId: 'host-local' },
      { id: 'agent-warm', hostId: 'host-local' },
    ];
    const displayCold = withSameHostPeerDiscovery(rawByAgent, agents, 'agent-cold')!;
    const displayWarm = withSameHostPeerDiscovery(rawByAgent, agents, 'agent-warm')!;
    expect(displayCold.providers[0].models).toEqual(['alpha-large', 'alpha-small']);
    expect(displayCold.providers[0].peerDiscoveredModels).toEqual(['alpha-small']);
    // Raw cache entries stay completely unmutated and unpolluted.
    expect(rawByAgent['agent-cold'].providers[0].models).toEqual(['alpha-large']);
    expect(rawByAgent['agent-cold'].providers[0].peerDiscoveredModels).toBeUndefined();
    expect(displayWarm).toBe(warm);
  });

  it('returns the same answer when no peer adds anything', () => {
    expect(mergeSameHostModelOptions(warm, [cold])).toBe(warm);
    expect(mergeSameHostModelOptions(cold, [])).toBe(cold);
  });

  it('keeps custom provider models scoped to their own profiles', () => {
    const target = { model: null, provider: null, providers: [
      provider({ slug: 'custom:demo', isUserDefined: true, models: ['demo/a'] }),
    ] };
    const peer = { model: null, provider: null, providers: [
      provider({ slug: 'custom:demo', isUserDefined: true, models: ['demo/b'] }),
    ] };
    expect(mergeSameHostModelOptions(target, [peer])).toBe(target);
  });
});

describe('selection shown by a picker', () => {
  it('marks nothing in the list while a surface with a no-selection row has no model', () => {
    expect(resolvePickerSelection(null, null, options, true)).toEqual({ model: null, provider: null });
  });

  it('marks the chosen model on a surface with a no-selection row', () => {
    expect(resolvePickerSelection('alpha-small', 'alpha', options, true)).toEqual({
      model: 'alpha-small',
      provider: 'alpha',
    });
  });

  it('falls back to the gateway default on a surface without a no-selection row', () => {
    expect(resolvePickerSelection(null, null, options, false)).toEqual({
      model: 'alpha-large',
      provider: 'alpha',
    });
  });

  it('describes the trigger text for a chosen model with its provider name', () => {
    expect(describePickerSelection('alpha-small', 'alpha', options, null)).toEqual({
      primary: 'alpha-small',
      secondary: 'Alpha',
      isPlaceholder: false,
    });
  });

  it('keeps the provider slug when the gateway does not list the provider or has not answered', () => {
    expect(describePickerSelection('gone-one', 'gone', options, null).secondary).toBe('gone');
    expect(describePickerSelection('alpha-small', 'alpha', null, null).secondary).toBe('alpha');
  });

  it('shows the no-selection label, or a prompt when the surface has none', () => {
    expect(describePickerSelection(null, null, options, { label: 'Agent default' })).toEqual({
      primary: 'Agent default',
      secondary: null,
      isPlaceholder: true,
    });
    expect(describePickerSelection(null, null, options, null).primary).toBe('Choose a model');
  });
});

describe('popover placement', () => {
  const viewport = { width: 1200, height: 800 };

  it('opens above a trigger at the bottom of the window, as the composer does', () => {
    const placed = computePopoverPlacement({ left: 300, top: 740, bottom: 764 }, viewport, 'above');
    expect(placed.side).toBe('above');
    expect(placed.top).toBeNull();
    expect(placed.bottom).toBe(800 - 740 + POPOVER_ANCHOR_GAP);
    expect(placed.left).toBe(300);
    expect(placed.width).toBe(POPOVER_MAX_WIDTH);
    expect(placed.maxHeight).toBe(POPOVER_MAX_HEIGHT);
  });

  it('opens below a trigger that has room underneath', () => {
    const placed = computePopoverPlacement({ left: 300, top: 100, bottom: 130 }, viewport, 'below');
    expect(placed.side).toBe('below');
    expect(placed.bottom).toBeNull();
    expect(placed.top).toBe(130 + POPOVER_ANCHOR_GAP);
    expect(placed.maxHeight).toBe(POPOVER_MAX_HEIGHT);
  });

  it('flips above when there is little room below and more above', () => {
    const placed = computePopoverPlacement({ left: 300, top: 560, bottom: 590 }, viewport, 'below');
    expect(placed.side).toBe('above');
    expect(placed.bottom).toBe(800 - 560 + POPOVER_ANCHOR_GAP);
  });

  it('flips below when there is little room above and more below', () => {
    const placed = computePopoverPlacement({ left: 300, top: 60, bottom: 90 }, viewport, 'above');
    expect(placed.side).toBe('below');
    expect(placed.top).toBe(90 + POPOVER_ANCHOR_GAP);
  });

  it('stays on the preferred side when neither side is roomy but it is the larger one', () => {
    const small = { width: 800, height: 420 };
    const placed = computePopoverPlacement({ left: 40, top: 150, bottom: 180 }, small, 'below');
    expect(placed.side).toBe('below');
    expect(placed.top! + placed.maxHeight).toBeLessThanOrEqual(small.height - POPOVER_EDGE_GAP);
  });

  it('never extends past the window in either direction', () => {
    for (const prefer of ['above', 'below'] as const) {
      for (const top of [-500, 0, 200, 400, 790, 2000]) {
        const placed = computePopoverPlacement({ left: 5000, top, bottom: top + 30 }, viewport, prefer);
        const start = placed.top ?? viewport.height - placed.bottom! - placed.maxHeight;
        expect(start).toBeGreaterThanOrEqual(POPOVER_EDGE_GAP);
        expect(start + placed.maxHeight).toBeLessThanOrEqual(viewport.height - POPOVER_EDGE_GAP);
        expect(placed.left + placed.width).toBeLessThanOrEqual(viewport.width - POPOVER_EDGE_GAP);
        expect(placed.left).toBeGreaterThanOrEqual(POPOVER_EDGE_GAP);
      }
    }
  });

  it('shrinks to a narrow window', () => {
    const placed = computePopoverPlacement({ left: 200, top: 300, bottom: 330 }, { width: 360, height: 500 }, 'below');
    expect(placed.width).toBe(360 - POPOVER_EDGE_GAP * 2);
    expect(placed.left).toBe(POPOVER_EDGE_GAP);
  });

  it('sits at the window edge without a trigger', () => {
    const placed = computePopoverPlacement(null, viewport, 'above');
    expect(placed.side).toBe('above');
    expect(placed.left).toBe(POPOVER_EDGE_GAP);
  });
});
