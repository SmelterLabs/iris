/**
 * The model each session runs on, as chosen in Iris.
 *
 * The gateway's run endpoint uses a model only when the request names it: neither a model
 * given when the session was created nor one set with `POST /api/sessions/{id}/model` is
 * applied to runs. So Iris remembers the model a session was started on, or was switched to
 * in the composer, and names it in every turn of that session. A model named per turn keeps
 * the gateway's fallback chain active. A session without a record runs on its agent's
 * default.
 *
 * The list is part of the local session state file. Plain TypeScript, no Svelte or DOM.
 */
import type { FavoriteModel, SessionModelRecord } from './types';

/** A session as the session list names it. */
type SessionRef = { agentId: string; id: string };

/** Oldest records are dropped beyond this. A dropped session runs on its agent's default. */
export const MAX_SESSION_MODELS = 2000;

const same = (a: SessionRef, b: SessionRef) => a.agentId === b.agentId && a.id === b.id;

export function parseSessionModels(raw: unknown): SessionModelRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: SessionModelRecord[] = [];
  for (const item of raw) {
    const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : null;
    const [agentId, id, provider, model] = ['agentId', 'id', 'provider', 'model'].map((k) =>
      typeof rec?.[k] === 'string' ? (rec[k] as string).trim() : '',
    );
    if (!agentId || !id || !provider || !model) continue;
    if (out.some((r) => same(r, { agentId, id }))) continue;
    out.push({ agentId, id, provider, model });
  }
  return out.slice(-MAX_SESSION_MODELS);
}

export function findSessionModel(
  list: readonly SessionModelRecord[],
  ref: SessionRef,
): FavoriteModel | null {
  const found = list.find((r) => same(r, ref));
  return found ? { provider: found.provider, model: found.model } : null;
}

/** Record (or replace) the model of a session; the newest record is last. */
export function rememberSessionModel(
  list: readonly SessionModelRecord[],
  ref: SessionRef,
  model: FavoriteModel,
): SessionModelRecord[] {
  const next = list.filter((r) => !same(r, ref));
  next.push({ agentId: ref.agentId, id: ref.id, provider: model.provider, model: model.model });
  return next.slice(-MAX_SESSION_MODELS);
}

/** Drop the record of a session. Returns the same list when there was none. */
export function forgetSessionModel(
  list: readonly SessionModelRecord[],
  ref: SessionRef,
): readonly SessionModelRecord[] {
  return list.some((r) => same(r, ref)) ? list.filter((r) => !same(r, ref)) : list;
}

/** The run request body of a turn, naming the session's model when Iris holds one. */
export function withRunModel(
  body: Record<string, unknown>,
  model: FavoriteModel | null,
): Record<string, unknown> {
  return model ? { ...body, provider: model.provider, model: model.model } : body;
}
