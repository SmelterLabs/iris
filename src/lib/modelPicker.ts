import type { FavoriteModel, ModelOptionsResponse, ModelProviderOption } from './types';

/** One provider row in the picker, with the models currently visible under it. */
export interface ProviderGroup {
  provider: ModelProviderOption;
  /** Models to render when the group is expanded (all of them, or the search matches). */
  models: string[];
  /** Every model the provider offers, regardless of search. */
  totalCount: number;
  connected: boolean;
  expanded: boolean;
  /** True when the session's active model lives in this provider. */
  containsActive: boolean;
}

/** A saved favorite resolved against what the gateway currently offers. */
export interface ResolvedFavorite extends FavoriteModel {
  providerName: string;
  available: boolean;
}

export interface ActiveModel {
  model: string | null;
  provider: string | null;
}

/** Full model list of a provider: `models`, falling back to `featuredModels` when empty. */
export function providerModels(provider: ModelProviderOption): string[] {
  const pool = provider.models.length > 0 ? provider.models : provider.featuredModels;
  return [...new Set(pool)];
}

export function isProviderConnected(provider: ModelProviderOption): boolean {
  return provider.authenticated === true || provider.isUserDefined;
}

/** Connected providers first (the gateway default leading), then the rest, each by name. */
export function sortProviders(providers: ModelProviderOption[]): ModelProviderOption[] {
  return [...providers].sort((a, b) => {
    const aConnected = isProviderConnected(a);
    const bConnected = isProviderConnected(b);
    if (aConnected !== bConnected) return aConnected ? -1 : 1;
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
}

/**
 * The model the picker should mark as active: the session's own model when it has one,
 * otherwise the gateway default.
 */
export function resolveActiveModel(
  currentModel: string | null | undefined,
  currentProvider: string | null | undefined,
  options: ModelOptionsResponse | null,
): ActiveModel {
  if (currentModel) return { model: currentModel, provider: currentProvider ?? null };
  return { model: options?.model ?? null, provider: options?.provider ?? null };
}

export function isActiveModel(active: ActiveModel, providerSlug: string, modelId: string): boolean {
  if (!active.model || active.model !== modelId) return false;
  return !active.provider || active.provider === providerSlug;
}

/**
 * Build the provider rows for the picker.
 *
 * Without a search every provider is listed and is expanded only if its slug is in
 * `expanded` (so an empty set means everything collapsed). With a search only providers
 * with matches are listed, always expanded: a match on the provider name or slug keeps
 * all of its models, otherwise only the matching model ids.
 */
export function buildProviderGroups(
  options: ModelOptionsResponse | null,
  search: string,
  expanded: ReadonlySet<string>,
  active: ActiveModel,
): ProviderGroup[] {
  if (!options) return [];
  const q = search.trim().toLowerCase();
  const groups: ProviderGroup[] = [];

  for (const provider of sortProviders(options.providers)) {
    const all = providerModels(provider);
    const base = {
      provider,
      totalCount: all.length,
      connected: isProviderConnected(provider),
      containsActive: all.some((m) => isActiveModel(active, provider.slug, m)),
    };

    if (!q) {
      groups.push({ ...base, models: all, expanded: expanded.has(provider.slug) });
      continue;
    }

    const providerMatches =
      provider.name.toLowerCase().includes(q) || provider.slug.toLowerCase().includes(q);
    const models = providerMatches ? all : all.filter((m) => m.toLowerCase().includes(q));
    if (models.length > 0) {
      groups.push({ ...base, models, expanded: true });
    }
  }
  return groups;
}

export function favoriteKey(fav: FavoriteModel): string {
  return `${fav.provider}\u0000${fav.model}`;
}

export function isFavorite(favorites: FavoriteModel[], provider: string, model: string): boolean {
  return favorites.some((f) => f.provider === provider && f.model === model);
}

/** Add the favorite if absent, remove it if present. Returns a new list. */
export function toggleFavorite(favorites: FavoriteModel[], fav: FavoriteModel): FavoriteModel[] {
  if (isFavorite(favorites, fav.provider, fav.model)) {
    return favorites.filter((f) => !(f.provider === fav.provider && f.model === fav.model));
  }
  return [...favorites, { provider: fav.provider, model: fav.model }];
}

/**
 * Sanitize favorites read back from persisted configuration: drop malformed entries
 * and duplicates, keep the saved order.
 */
export function parseFavorites(raw: unknown): FavoriteModel[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: FavoriteModel[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const { provider, model } = item as Record<string, unknown>;
    if (typeof provider !== 'string' || typeof model !== 'string') continue;
    if (!provider.trim() || !model.trim()) continue;
    const fav = { provider, model };
    const key = favoriteKey(fav);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(fav);
  }
  return out;
}

/**
 * Resolve saved favorites against the gateway's current offer. A favorite whose provider
 * or model is no longer offered stays listed but is flagged unavailable. While options
 * have not loaded yet nothing is flagged, since availability is unknown.
 */
export function resolveFavorites(
  favorites: FavoriteModel[],
  options: ModelOptionsResponse | null,
): ResolvedFavorite[] {
  return favorites.map((fav) => {
    if (!options) return { ...fav, providerName: fav.provider, available: true };
    const provider = options.providers.find((p) => p.slug === fav.provider);
    return {
      ...fav,
      providerName: provider?.name ?? fav.provider,
      available: provider ? providerModels(provider).includes(fav.model) : false,
    };
  });
}
