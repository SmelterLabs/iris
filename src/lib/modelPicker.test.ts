import { describe, expect, it } from 'vitest';
import {
  buildProviderGroups,
  isFavorite,
  parseFavorites,
  providerModels,
  resolveActiveModel,
  resolveFavorites,
  sortProviders,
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
});
