/**
 * Pure helpers for `@model:...` mentions in the chat composer.
 *
 * Lets users invoke specific sub-agent models directly from a message without switching
 * the main chat's model (e.g. `@model:provider/model-id`), backed by Hermes's
 * `iris_models` or `model_map` delegation backend.
 */

import { describeModel } from './modelDisplay';
import type { DelegationRoutingResponse, ModelOptionsResponse } from './types';

export interface ModelMentionCandidate {
  /** Unique key for list rendering. */
  id: string;
  /** Token inserted into the draft (e.g. `@model:anthropic/claude-opus-5-5`). */
  token: string;
  /** Model identifier passed to `ModelLabel`. */
  model: string;
  /** Provider slug passed to `ModelLabel`. */
  provider: string;
  /** Human-readable provider label or route description. */
  detail: string;
  /** When set, this candidate represents a named `model_map` route. */
  routeName?: string;
}

export interface ParsedModelMention {
  /** Exact token text in the draft (e.g. `@model:anthropic/claude-opus-5-5`). */
  token: string;
  /** Raw target after `@model:` (e.g. `anthropic/claude-opus-5-5` or `claude-opus-5-5`). */
  target: string;
  /** Provider prefix when qualified with `/` or `:`. */
  provider: string | null;
  /** Model identifier portion. */
  model: string;
}

/** Format a model mention token for insertion into the draft. */
export function formatModelMention(provider: string, model: string): string {
  const p = provider.trim();
  const m = model.trim();
  if (!m) return '';
  if (!p) return `@model:${m}`;
  if (m.toLowerCase().startsWith(`${p.toLowerCase()}/`)) {
    return `@model:${m}`;
  }
  return `@model:${p}/${m}`;
}

/** Format a named `model_map` route mention token. */
export function formatRouteMention(routeName: string): string {
  const name = routeName.trim();
  return name ? `@model:${name}` : '';
}

/** A target ends at white space, a quote or any bracket: `@model:a(@model:b)` is two tokens. */
const MODEL_MENTION_RE = /(?:^|[\s(\[{])(@model:([^\s`"'()\[\]{}]+))/g;

/** Extract unique `@model:...` mentions present in a draft string, in order of appearance. */
export function extractModelMentions(text: string): ParsedModelMention[] {
  if (!text || !text.includes('@model:')) return [];
  const seen = new Set<string>();
  const out: ParsedModelMention[] = [];
  MODEL_MENTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MODEL_MENTION_RE.exec(text)) !== null) {
    const token = match[1];
    const target = match[2].replace(/[.,;:!?]+$/, '');
    if (!target) continue;
    const normalizedToken = `@model:${target}`;
    const key = normalizedToken.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const slashIdx = target.indexOf('/');
    if (slashIdx > 0 && slashIdx < target.length - 1) {
      out.push({
        token: normalizedToken,
        target,
        provider: target.slice(0, slashIdx),
        model: target.slice(slashIdx + 1),
      });
    } else {
      out.push({
        token: normalizedToken,
        target,
        provider: null,
        model: target,
      });
    }
  }
  return out;
}

/** Remove a single `@model:...` token from a draft cleanly. */
export function removeModelMention(text: string, token: string): string {
  if (!text || !token) return text;
  let out = text;
  let from = 0;
  while (true) {
    const idx = out.indexOf(token, from);
    if (idx < 0) break;
    const before = idx === 0 ? '' : out[idx - 1];
    const after = out[idx + token.length] ?? '';
    const okBefore = before === '' || /[\s(\[{]/.test(before);
    const okAfter = after === '' || /[\s.,;:!?)\]}]/.test(after);
    if (okBefore && okAfter) {
      out = out.slice(0, idx) + out.slice(idx + token.length);
      from = idx;
    } else {
      from = idx + token.length;
    }
  }
  return out.replace(/[ 	]{2,}/g, ' ').trim();
}

/**
 * Return the `@` scope at `caret`:
 * - `'model'` when the user typed `@model:`
 * - `'file'` when the user typed `@file:` or `@folder:`
 * - `'any'` when the user typed a bare `@...`
 */
export function mentionScopeAt(text: string, caret: number): 'any' | 'file' | 'model' {
  const before = text.slice(0, caret);
  const start = before.lastIndexOf('@');
  if (start < 0) return 'any';
  const typed = before.slice(start + 1).toLowerCase();
  if (typed.startsWith('model:')) return 'model';
  if (typed.startsWith('file:') || typed.startsWith('folder:')) return 'file';
  return 'any';
}

function scoreCandidate(c: ModelMentionCandidate, needle: string): number {
  if (!needle) return 10;
  const label = describeModel(c.model, { provider: c.provider }).name.toLowerCase();
  const modelLower = c.model.toLowerCase();
  const provLower = c.provider.toLowerCase();
  const routeLower = (c.routeName ?? '').toLowerCase();
  const combined = `${provLower}/${modelLower}`;
  if (routeLower === needle || modelLower === needle || label === needle) return 100;
  if (routeLower.startsWith(needle) || label.startsWith(needle) || modelLower.startsWith(needle)) return 80;
  if (combined.startsWith(needle) || provLower.startsWith(needle)) return 60;
  if (
    routeLower.includes(needle) ||
    label.includes(needle) ||
    modelLower.includes(needle) ||
    combined.includes(needle)
  ) {
    return 40;
  }
  return 0;
}

/**
 * Every `@model:` token the composer offers for an agent: the named `model_map` routes while
 * that backend is active, then the models of each signed-in provider. The sent-message pills
 * (`knownMentionTargets`) are built from the same list, so a token the composer inserted is
 * always drawn as a pill.
 */
export function modelMentionCandidates(
  options: ModelOptionsResponse | null,
  routing: DelegationRoutingResponse | null = null,
): ModelMentionCandidate[] {
  const candidates: ModelMentionCandidate[] = [];
  const seen = new Set<string>();

  if (routing?.configured === 'model_map' && routing.modelMapOptions.length > 0) {
    for (const opt of routing.modelMapOptions) {
      const name = opt.name?.trim();
      const model = opt.model?.trim();
      if (!name || !model) continue;
      const provider = opt.provider?.trim() ?? '';
      const token = formatRouteMention(name);
      const id = `route:${name.toLowerCase()}`;
      if (seen.has(id)) continue;
      seen.add(id);
      candidates.push({
        id,
        token,
        model,
        provider,
        detail: opt.description?.trim() || `Route @${name}`,
        routeName: name,
      });
    }
  }

  if (options?.providers) {
    for (const prov of options.providers) {
      if (prov.authenticated === false) continue;
      const provId = prov.slug?.trim() ?? '';
      if (!provId) continue;
      const provLabel = prov.name?.trim() || provId;
      for (const model of prov.models ?? []) {
        const trimmed = model?.trim();
        if (!trimmed) continue;
        const token = formatModelMention(provId, trimmed);
        const id = token.toLowerCase();
        if (seen.has(id)) continue;
        seen.add(id);
        candidates.push({
          id,
          token,
          model: trimmed,
          provider: provId,
          detail: provLabel,
        });
      }
    }
  }
  return candidates;
}

/**
 * Build and filter `@model` palette candidates from the agent's live `model.options`
 * (and configured `model_map` named routes when `model_map` is active).
 */
export function filterModelMentionCandidates(
  options: ModelOptionsResponse | null,
  query: string,
  routing: DelegationRoutingResponse | null = null,
  limit = 8,
): ModelMentionCandidate[] {
  const candidates = modelMentionCandidates(options, routing);

  const needle = query.trim().toLowerCase();
  const scored = candidates
    .map((c) => ({ c, score: scoreCandidate(c, needle) }))
    .filter((entry) => entry.score > 0);

  scored.sort((a, b) => b.score - a.score || a.c.model.localeCompare(b.c.model));
  return scored.slice(0, limit).map((entry) => entry.c);
}

/** True when `iris_models` is registered on the host and ready to enable. */
export function hasIrisModelsBackend(routing: DelegationRoutingResponse | null): boolean {
  if (!routing?.supported) return false;
  return routing.backends.some((b) => b.name === 'iris_models' && b.available !== false);
}

// --- Sent messages: `@model:` tokens shown as pills ---

/** One run of a sent message: plain text, or an `@model:` token that names a known model. */
export type SentTextSegment =
  | { kind: 'text'; text: string }
  | {
      kind: 'mention';
      /** The token exactly as it was typed (`@model:anthropic/claude-opus-5-5`). */
      text: string;
      /** Everything after `@model:`: a model id, or the name of a route. */
      target: string;
      /** Provider of the model: the prefix of a `provider/model` target, or the route's. */
      provider: string | null;
      /** The model without that prefix; for a named route, the model the route runs. */
      model: string;
      /** Set when the target is a named `model_map` route: the name as configured. */
      routeName?: string;
    };

/** What a target the agent offers stands for. */
export interface KnownMentionTarget {
  model: string;
  provider: string | null;
  routeName?: string;
}

/** Targets (lower case, without `@model:`) the agent offers, as `knownMentionTargets` builds them. */
export type KnownMentionTargets = ReadonlyMap<string, KnownMentionTarget>;

const MENTION_PREFIX = '@model:';

/**
 * The targets a sent message may name beyond the models Iris recognises by itself: every
 * token of the composer's list (`modelMentionCandidates`), so a named route and a model of a
 * custom provider are pills too. A model is also known by its bare id, as the gateway
 * accepts it; a route of the same name comes first, as it does in the composer.
 */
export function knownMentionTargets(
  options: ModelOptionsResponse | null,
  routing: DelegationRoutingResponse | null = null,
): KnownMentionTargets {
  const known = new Map<string, KnownMentionTarget>();
  const bare: Array<[string, KnownMentionTarget]> = [];
  for (const candidate of modelMentionCandidates(options, routing)) {
    const key = candidate.token.slice(MENTION_PREFIX.length).toLowerCase();
    if (!key || known.has(key)) continue;
    const entry: KnownMentionTarget = { model: candidate.model, provider: candidate.provider || null };
    if (candidate.routeName) entry.routeName = candidate.routeName;
    else bare.push([candidate.model.toLowerCase(), entry]);
    known.set(key, entry);
  }
  for (const [key, entry] of bare) if (!known.has(key)) known.set(key, entry);
  return known;
}

/** A target ends at white space, a quote or any bracket, opening ones included. */
const SENT_MENTION_RE = /@model:([^\s`"'()\[\]{}]*)/g;
/** What a model identifier may consist of, with every `/` between two non-empty parts. */
const MENTION_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._:@+-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:@+-]*)*$/;

/**
 * Split the text of a sent message into plain text and `@model:` mentions, in order.
 *
 * The `text` of the segments, joined, is always the input: nothing is trimmed, collapsed or
 * reordered, so what is rendered from the segments copies as what was typed. A token becomes
 * a mention only when it starts the text or follows white space or an opening bracket, and
 * its target is one the agent offers (`known`: a named route, or a model of any provider the
 * composer lists) or a well-formed identifier of a model whose maker Iris knows. Every other
 * token (an unknown or mistyped model, `name@model:...`) stays plain text. Punctuation that
 * ends a sentence right after a token is text, not part of the token.
 */
export function splitModelMentions(text: string, known: KnownMentionTargets | null = null): SentTextSegment[] {
  if (!text) return [];
  if (!text.includes(MENTION_PREFIX)) return [{ kind: 'text', text }];
  const out: SentTextSegment[] = [];
  let plainFrom = 0;
  SENT_MENTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SENT_MENTION_RE.exec(text)) !== null) {
    const start = match.index;
    const mention = sentMention(text, start, match[1], known);
    if (!mention) {
      // Only the prefix is given up: a token inside the rejected one is still looked at.
      SENT_MENTION_RE.lastIndex = start + MENTION_PREFIX.length;
      continue;
    }
    if (start > plainFrom) out.push({ kind: 'text', text: text.slice(plainFrom, start) });
    out.push(mention);
    plainFrom = start + mention.text.length;
    // Punctuation stripped from the token is scanned again as text.
    SENT_MENTION_RE.lastIndex = plainFrom;
  }
  if (plainFrom < text.length) out.push({ kind: 'text', text: text.slice(plainFrom) });
  return out;
}

/** The mention that starts at `start`, or null when the token there is not one. */
function sentMention(
  text: string,
  start: number,
  raw: string,
  known: KnownMentionTargets | null,
): Extract<SentTextSegment, { kind: 'mention' }> | null {
  if (start > 0 && !/[\s(\[{]/.test(text[start - 1])) return null;
  // An opening bracket ends the token but is not what follows a mention: `id[1m]`, `id(...)`.
  if (/[(\[{]/.test(text[start + MENTION_PREFIX.length + raw.length] ?? '')) return null;
  const target = raw.replace(/[.,;:!?]+$/, '');
  // Two tokens run together are a typing slip, not one model id.
  if (!target || target.includes(MENTION_PREFIX)) return null;
  const token = `${MENTION_PREFIX}${target}`;

  const offered = known?.get(target.toLowerCase());
  if (offered?.routeName) {
    return {
      kind: 'mention',
      text: token,
      target,
      provider: offered.provider,
      model: offered.model,
      routeName: offered.routeName,
    };
  }
  if (!MENTION_TARGET_RE.test(target)) return null;
  const slash = target.indexOf('/');
  const provider = slash > 0 ? target.slice(0, slash) : (offered?.provider ?? null);
  if (!offered && !describeModel(target, { provider }).lab) return null;
  return {
    kind: 'mention',
    text: token,
    target,
    provider,
    model: slash > 0 ? target.slice(slash + 1) : target,
  };
}
