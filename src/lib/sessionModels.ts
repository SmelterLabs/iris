/**
 * The model chosen for each session in Iris, and the chat notices that say a turn ran on
 * another model.
 *
 * A gateway run uses the model named in its request; it does not read the model stored
 * with the session. Iris therefore remembers the model chosen for a session (when it was
 * created, or later in the composer) and sends it with every turn. Plain TypeScript with
 * no Svelte or DOM dependency.
 */
import type {
  ActiveRunState,
  FavoriteModel,
  ModelNotice,
  ModelSwitchEvent,
  NoticeModel,
  SessionModelEvents,
} from './types';

/** Most sessions whose model is remembered; the oldest entries go first. */
export const MAX_SESSION_MODELS = 500;

/** Sanitize the stored map; anything malformed is dropped. */
export function parseSessionModels(raw: unknown): Record<string, FavoriteModel> {
  const out: Record<string, FavoriteModel> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const entries = Object.entries(raw as Record<string, unknown>).slice(-MAX_SESSION_MODELS);
  for (const [key, value] of entries) {
    if (!key.includes(':') || !value || typeof value !== 'object') continue;
    const { provider, model } = value as Record<string, unknown>;
    if (typeof provider !== 'string' || typeof model !== 'string') continue;
    if (!provider.trim() || !model.trim()) continue;
    out[key] = { provider: provider.trim(), model: model.trim() };
  }
  return out;
}

/** Record the model of a session. The newest entry is last; the map never outgrows its cap. */
export function rememberSessionModel(
  map: Record<string, FavoriteModel>,
  key: string,
  choice: FavoriteModel,
): Record<string, FavoriteModel> {
  const current = map[key];
  if (current && current.provider === choice.provider && current.model === choice.model) return map;
  const next: Record<string, FavoriteModel> = {};
  for (const [k, v] of Object.entries(map)) if (k !== key) next[k] = v;
  next[key] = { provider: choice.provider, model: choice.model };
  const keys = Object.keys(next);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_SESSION_MODELS))) delete next[k];
  return next;
}

export function forgetSessionModel(
  map: Record<string, FavoriteModel>,
  key: string,
): Record<string, FavoriteModel> {
  if (!(key in map)) return map;
  const next = { ...map };
  delete next[key];
  return next;
}

/** The `model` and `provider` fields of a run request; empty when no model is known. */
export function runModelFields(choice: FavoriteModel | null | undefined): {
  model?: string;
  provider?: string;
} {
  return choice ? { model: choice.model, provider: choice.provider } : {};
}

// --- Notices ---------------------------------------------------------------------------

/** Clocks of the gateway and this machine are compared loosely, to this many seconds. */
const RUN_WINDOW_SLACK_SEC = 3;

/**
 * The switches that belong to one run: those recorded since the run started. The gateway's
 * own clock at answer time is compared with the run's age, so the two machines' clocks
 * need not agree.
 */
export function switchesOfRun(
  answer: SessionModelEvents,
  runStartedAtMs: number,
  nowMs: number,
): ModelSwitchEvent[] {
  if (!answer.bridgeAvailable || answer.gatewayNow === null) return [];
  const ageSec = Math.max(0, (nowMs - runStartedAtMs) / 1000);
  const since = answer.gatewayNow - ageSec - RUN_WINDOW_SLACK_SEC;
  return answer.events.filter((event) => event.at >= since);
}

function sameId(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
}

/** The models a run went through according to the recorded switches, in order. */
export function triedFromSwitches(events: readonly ModelSwitchEvent[]): NoticeModel[] {
  const tried: NoticeModel[] = [];
  const push = (m: FavoriteModel) => {
    const last = tried[tried.length - 1];
    if (last && sameId(last.model, m.model) && sameId(last.provider, m.provider)) return;
    tried.push({ model: m.model, provider: m.provider });
  };
  for (const event of events) {
    push(event.from);
    push(event.to);
  }
  return tried;
}

/**
 * The notice for a run, or null when it ran on the model it started on.
 *
 * Recorded switches are the precise source. Without them (a gateway without the bridge
 * plugin), a finished run still tells which model answered and which one Iris asked for;
 * when the two differ the gateway moved to another model. A run whose requested model is
 * unknown is never guessed at.
 */
export function deriveModelNotice(
  run: Pick<
    ActiveRunState,
    'runId' | 'status' | 'servedModel' | 'servedProvider' | 'requestedModel' | 'requestedProvider'
  >,
  switches: readonly ModelSwitchEvent[],
): ModelNotice | null {
  if (switches.length > 0) {
    return {
      runId: run.runId,
      turnId: null,
      kind: run.status === 'failed' ? 'exhausted' : 'switched',
      tried: triedFromSwitches(switches),
      reason: switches[0].reason,
    };
  }
  if (run.status !== 'completed') return null;
  if (!run.requestedModel || !run.servedModel || sameId(run.requestedModel, run.servedModel)) {
    return null;
  }
  return {
    runId: run.runId,
    turnId: null,
    kind: 'switched',
    tried: [
      { model: run.requestedModel, provider: run.requestedProvider ?? null },
      { model: run.servedModel, provider: run.servedProvider ?? null },
    ],
    reason: null,
  };
}

/** Put a run's notice in the list, replacing an earlier one of the same run. */
export function upsertModelNotice(list: readonly ModelNotice[], notice: ModelNotice): ModelNotice[] {
  const existing = list.find((n) => n.runId === notice.runId);
  const merged = existing ? { ...notice, turnId: existing.turnId } : notice;
  return [...list.filter((n) => n.runId !== notice.runId), merged].slice(-50);
}

/** Tie a run's notice to the stored turn that replaced the live one. */
export function anchorModelNotice(
  list: readonly ModelNotice[],
  runId: string,
  turnId: string,
): readonly ModelNotice[] {
  if (!list.some((n) => n.runId === runId && n.turnId !== turnId)) return list;
  return list.map((n) => (n.runId === runId ? { ...n, turnId } : n));
}

/** The notices shown under a turn: by stored turn id, or by the live turn of their run. */
export function noticesForTurn(
  list: readonly ModelNotice[],
  turnId: string,
  liveTurnIdOf: (runId: string) => string,
): ModelNotice[] {
  return list.filter(
    (n) => n.turnId === turnId || (n.turnId === null && liveTurnIdOf(n.runId) === turnId),
  );
}
