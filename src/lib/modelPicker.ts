import { modelMatchesSearch } from './modelDisplay';
import {
  effortInEffect,
  effortLevelsFor,
  type ModelEfforts,
  type ReasoningEffort,
} from './reasoningEffort';
import type {
  AgentConfig,
  FavoriteModel,
  ModelOptionsResponse,
  ModelProviderOption,
} from './types';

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

/** Models directly reported (verified) by this profile, excluding same-host peer discovery hints. */
export function verifiedProviderModels(provider: ModelProviderOption): string[] {
  const all = providerModels(provider);
  if (!provider.peerDiscoveredModels || provider.peerDiscoveredModels.length === 0) return all;
  const peerOnly = new Set(provider.peerDiscoveredModels);
  return all.filter((m) => !peerOnly.has(m));
}

/** True when `modelId` is only present as a peer-profile discovery hint on `providerSlug`. */
export function isPeerDiscoveredModel(
  options: ModelOptionsResponse | null | undefined,
  providerSlug: string | null | undefined,
  modelId: string | null | undefined,
): boolean {
  if (!options || !modelId) return false;
  if (providerSlug) {
    const provider = options.providers.find((p) => p.slug === providerSlug);
    return Boolean(provider?.peerDiscoveredModels?.includes(modelId));
  }
  return options.providers.some((p) => p.peerDiscoveredModels?.includes(modelId));
}

/**
 * Derive a display catalog for `target` that includes models discovered by verified sibling
 * profiles on the same host, without mutating `target` or sibling caches. Every model added
 * from peers is recorded in `peerDiscoveredModels` so the UI and default resolver know it
 * has not yet been verified on `target`.
 */
export function mergeSameHostModelOptions(
  target: ModelOptionsResponse,
  peers: ModelOptionsResponse[],
): ModelOptionsResponse {
  if (peers.length === 0) return target;
  const supersetBySlug = new Map<string, string[]>();
  for (const peer of peers) {
    for (const p of peer.providers) {
      if (!isProviderConnected(p) || p.isUserDefined) continue;
      const existing = supersetBySlug.get(p.slug) ?? [];
      const seen = new Set(existing);
      for (const m of verifiedProviderModels(p)) {
        if (!seen.has(m)) {
          seen.add(m);
          existing.push(m);
        }
      }
      supersetBySlug.set(p.slug, existing);
    }
  }
  let changed = false;
  const mergedProviders = target.providers.map((p) => {
    if (!isProviderConnected(p) || p.isUserDefined) return p;
    const peerModels = supersetBySlug.get(p.slug);
    if (!peerModels || peerModels.length === 0) return p;
    const current = verifiedProviderModels(p);
    const seen = new Set(current);
    const additions = peerModels.filter((m) => !seen.has(m));
    if (additions.length === 0) return p;
    changed = true;
    // What a peer says about a model it added comes along; the profile's own word wins.
    const peerCapabilities = Object.assign(
      {},
      ...peers.map((peer) => peer.providers.find((pp) => pp.slug === p.slug)?.capabilities ?? {}),
    );
    return {
      ...p,
      models: [...current, ...additions],
      peerDiscoveredModels: additions,
      capabilities: { ...peerCapabilities, ...(p.capabilities ?? {}) },
    };
  });
  return changed ? { ...target, providers: mergedProviders } : target;
}

/**
 * Build the picker catalog for `agentId` from the unpolluted per-profile raw cache:
 * keeps `rawByAgent` untouched and attaches same-host peer discovery hints on read.
 */
export function withSameHostPeerDiscovery(
  rawByAgent: Readonly<Record<string, ModelOptionsResponse>>,
  agents: readonly Pick<AgentConfig, 'id' | 'hostId'>[],
  agentId: string,
): ModelOptionsResponse | null {
  const target = rawByAgent[agentId] ?? null;
  if (!target) return null;
  const hostId = agents.find((a) => a.id === agentId)?.hostId ?? null;
  if (!hostId) return target;
  const peers = agents
    .filter((a) => a.hostId === hostId && a.id !== agentId)
    .map((a) => rawByAgent[a.id])
    .filter((v): v is ModelOptionsResponse => Boolean(v));
  return mergeSameHostModelOptions(target, peers);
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
 * all of its models, otherwise only the models whose raw id, readable name or lab match
 * (every word of the search must occur in one of them).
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
    const models = providerMatches
      ? all
      : all.filter((m) => modelMatchesSearch(m, q, { provider: provider.slug }));
    if (models.length > 0) {
      groups.push({ ...base, models, expanded: true });
    }
  }
  return groups;
}

/**
 * The providers a picker shows opened when it opens: the one holding the chosen model, unless
 * that model is already in view among the favorites. Everything else starts collapsed.
 */
export function initiallyExpanded(
  options: ModelOptionsResponse | null,
  active: ActiveModel,
  favorites: FavoriteModel[],
): Set<string> {
  const { model } = active;
  if (!options || !model) return new Set();
  const holder = active.provider
    ? options.providers.find((p) => p.slug === active.provider)
    : sortProviders(options.providers).find((p) => providerModels(p).includes(model));
  if (!holder || !providerModels(holder).includes(model)) return new Set();
  return isFavorite(favorites, holder.slug, model) ? new Set() : new Set([holder.slug]);
}

/** The levels a model offers through a provider, by what its gateway says about it. */
export function providerModelEfforts(
  provider: ModelProviderOption | null | undefined,
  model: string,
): ModelEfforts {
  return effortLevelsFor(model, provider?.capabilities?.[model]);
}

/** The model a picker's reasoning effort control applies to, with its levels. */
export interface PickerEffort extends ModelEfforts {
  provider: string;
  model: string;
  /** The level in effect, fitted to this model; null when no level was sent for it. */
  current: ReasoningEffort | null;
}

/**
 * What the reasoning effort control of a picker shows: the levels of `target` and the one in
 * effect. Null when there is no model to set a level for, or no provider to send it through
 * (a model the gateway reports without one, missing from every list).
 */
export function resolvePickerEffort(
  options: ModelOptionsResponse | null,
  target: ActiveModel,
  wanted: string | null,
): PickerEffort | null {
  const { model } = target;
  if (!model) return null;
  const holder = target.provider
    ? options?.providers.find((p) => p.slug === target.provider)
    : sortProviders(options?.providers ?? []).find((p) => providerModels(p).includes(model));
  const provider = target.provider ?? holder?.slug;
  if (!provider) return null;
  const efforts = providerModelEfforts(holder, model);
  return {
    ...efforts,
    provider,
    model,
    current: wanted === null ? null : effortInEffect(efforts.levels, wanted),
  };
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

/**
 * True when a saved favorite is currently unavailable and could plausibly appear once a
 * cold gateway catalog finishes warming: either its provider is not in the response yet
 * (e.g. a plugin-backed provider still populating its disk cache), or the provider is
 * connected but does not list the model yet. Explicitly unauthenticated providers are
 * skipped so we do not retry for credentials that are not configured.
 */
export function hasColdUnavailableFavorite(
  favorites: FavoriteModel[],
  options: ModelOptionsResponse,
): boolean {
  return resolveFavorites(favorites, options).some((f) => {
    if (f.available) return false;
    const provider = options.providers.find((p) => p.slug === f.provider);
    return !provider || isProviderConnected(provider);
  });
}


/** Match Hermes resolve_fast_mode_overrides when an older catalog omits the capability. */
export function supportsFast(provider: ModelProviderOption | undefined, model: string): boolean {
  if (!provider) return false;
  const caps = provider.capabilities?.[model];
  if (caps && typeof caps === 'object') {
    if ('fast' in caps && typeof caps.fast === 'boolean') return caps.fast;
    if ('fast_mode' in caps && typeof caps.fast_mode === 'boolean') return caps.fast_mode;
  }
  const id = model.trim().toLowerCase().split(':')[0].split('/').pop() ?? '';
  const host = provider.apiUrl ? URL.parse(provider.apiUrl)?.hostname : '';
  if (host === undefined) return false;
  if (provider.slug === 'anthropic') {
    return (!host || host === 'api.anthropic.com') &&
      /^claude-(opus-(4-8|5|5-5)|fable-5-2|mythos-5-2)$/.test(id.replace(/(\d)\.(\d)/g, '$1-$2').replace(/-\d{8}$/, ''));
  }
  if (provider.slug === 'xai') {
    return (!host || host === 'api.x.ai') && /^grok-4\.6(-|$)/.test(id.replaceAll('_', '-'));
  }
  if (!/^(gpt-|o1|o3|o4)/.test(id) || id.includes('codex')) return false;
  if (provider.slug === 'openai-codex') return !host || host === 'chatgpt.com';
  if (!['openai', 'openai-api', 'custom'].includes(provider.slug)) return false;
  if (!host) return provider.slug !== 'custom';
  if (host === 'eu.api.openai.com') return /^gpt-(6\.2-(astra|sol)|6\.1-(sol|terra)|6-luna)$/.test(id.replace(/-\d+k$/, ''));
  return host === 'api.openai.com' || host === 'us.api.openai.com';
}

/** What a picker reports when a model row is chosen. */
export interface ModelPickerSelection {
  fast?: boolean;
  provider: string;
  model: string;
  /** A level the model offers; only sent by pickers that show the reasoning effort control. */
  reasoningEffort?: string;
  /**
   * True when the level itself was clicked. Absent when it only came along with a click on
   * the model, so the surface can tell a level the user asked for from one that was carried.
   */
  effortChosen?: true;
}

/** The row offered when a surface allows "no specific model" (for example the agent default). */
export interface PickerDefaultOption {
  label: string;
  /** Short explanation shown under the label. */
  hint?: string;
  /** The model this choice currently resolves to, shown beside the label when known. */
  model?: string | null;
  /** Provider slug of `model`. */
  provider?: string | null;
  /**
   * How the trigger reads while this choice is in effect. `label-first` (the default)
   * shows the label and then the model; `model-first` shows the model, muted, followed by
   * the label, for a value that is inherited rather than chosen ("Model · inherited").
   * `model-only` shows just the resolved model, or the trigger placeholder until known.
   */
  triggerOrder?: 'label-first' | 'model-first' | 'model-only';
}

/** A model a picker lists but does not let the user choose, with the reason shown on its row. */
export interface PickerDisabledModel {
  provider: string;
  model: string;
  /** Short and visible, for example "already the default". */
  reason: string;
}

export function findDisabledModel(
  disabled: readonly PickerDisabledModel[],
  provider: string,
  model: string,
): PickerDisabledModel | null {
  return disabled.find((d) => d.provider === provider && d.model === model) ?? null;
}

/**
 * The model a picker marks as chosen. A surface with a no-selection row has nothing marked
 * in the list while no model is chosen; a surface without one (a running session) falls
 * back to the gateway default, which is what the session actually uses.
 */
export function resolvePickerSelection(
  currentModel: string | null | undefined,
  currentProvider: string | null | undefined,
  options: ModelOptionsResponse | null,
  hasDefaultOption: boolean,
): ActiveModel {
  if (hasDefaultOption) {
    return currentModel
      ? { model: currentModel, provider: currentProvider ?? null }
      : { model: null, provider: null };
  }
  return resolveActiveModel(currentModel, currentProvider, options);
}

export interface PickerTriggerText {
  /** The placeholder text, or the raw id of the chosen model (shown through `ModelLabel`). */
  primary: string;
  /** Provider display name for a chosen model, when known. */
  secondary: string | null;
  /** True when the text names the no-selection choice or a placeholder, not a model. */
  isPlaceholder: boolean;
}

/** What a picker's trigger button says for the current choice. */
export function describePickerSelection(
  currentModel: string | null | undefined,
  currentProvider: string | null | undefined,
  options: ModelOptionsResponse | null,
  defaultOption: PickerDefaultOption | null,
  placeholder = 'Choose a model',
): PickerTriggerText {
  if (!currentModel) {
    return {
      primary: defaultOption?.label ?? placeholder,
      secondary: null,
      isPlaceholder: true,
    };
  }
  const providerName = currentProvider
    ? (options?.providers.find((p) => p.slug === currentProvider)?.name ?? currentProvider)
    : null;
  return { primary: currentModel, secondary: providerName, isPlaceholder: false };
}

export type PopoverSide = 'above' | 'below';

export interface PopoverPlacement {
  side: PopoverSide;
  left: number;
  width: number;
  maxHeight: number;
  /** Distance from the window top; set when the popover opens below its trigger. */
  top: number | null;
  /** Distance from the window bottom; set when the popover opens above its trigger. */
  bottom: number | null;
}

export const POPOVER_EDGE_GAP = 8;
export const POPOVER_ANCHOR_GAP = 6;
export const POPOVER_MAX_WIDTH = 448;
export const POPOVER_MAX_HEIGHT = 560;
/** Below this much room on the preferred side, the roomier side is used instead. */
export const POPOVER_COMFORTABLE_HEIGHT = 320;

/**
 * Where the picker popover goes, in window coordinates (`position: fixed`).
 *
 * It opens on the preferred side of its trigger and flips to the other side when the
 * preferred side has less than a comfortable height and the other side has more room.
 * Width and height are clamped to the window, so the popover is always fully visible and
 * scrolls internally. Without an anchor it sits at the window edge.
 */
export function computePopoverPlacement(
  anchor: { left: number; top: number; bottom: number } | null,
  viewport: { width: number; height: number },
  prefer: PopoverSide,
): PopoverPlacement {
  const { width: vw, height: vh } = viewport;
  const width = Math.min(POPOVER_MAX_WIDTH, vw - POPOVER_EDGE_GAP * 2);
  const rect = anchor ?? {
    left: POPOVER_EDGE_GAP,
    top: vh - POPOVER_EDGE_GAP,
    bottom: vh - POPOVER_EDGE_GAP,
  };
  const left = Math.max(POPOVER_EDGE_GAP, Math.min(rect.left, vw - width - POPOVER_EDGE_GAP));

  const room: Record<PopoverSide, number> = {
    above: rect.top - POPOVER_ANCHOR_GAP - POPOVER_EDGE_GAP,
    below: vh - rect.bottom - POPOVER_ANCHOR_GAP - POPOVER_EDGE_GAP,
  };
  const other: PopoverSide = prefer === 'above' ? 'below' : 'above';
  const side =
    room[prefer] < POPOVER_COMFORTABLE_HEIGHT && room[other] > room[prefer] ? other : prefer;

  // Never let the popover leave the window, even if the trigger is scrolled away.
  const farLimit = vh - 160;
  if (side === 'above') {
    const bottom = Math.max(POPOVER_EDGE_GAP, Math.min(vh - rect.top + POPOVER_ANCHOR_GAP, farLimit));
    const maxHeight = Math.max(120, Math.min(POPOVER_MAX_HEIGHT, vh - bottom - POPOVER_EDGE_GAP));
    return { side, left, width, maxHeight, top: null, bottom };
  }
  const top = Math.max(POPOVER_EDGE_GAP, Math.min(rect.bottom + POPOVER_ANCHOR_GAP, farLimit));
  const maxHeight = Math.max(120, Math.min(POPOVER_MAX_HEIGHT, vh - top - POPOVER_EDGE_GAP));
  return { side, left, width, maxHeight, top, bottom: null };
}
