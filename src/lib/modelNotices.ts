/**
 * The chat notices that say a turn ran on another model than it started on, or that no
 * model could answer. Plain TypeScript with no Svelte or DOM dependency.
 */
import type {
  ActiveRunState,
  FavoriteModel,
  ModelNotice,
  ModelSwitchEvent,
  NoticeModel,
  SessionModelEvents,
} from './types';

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

/** Most run-to-turn anchors remembered at once; the oldest is dropped first. */
const MAX_NOTICE_ANCHORS = 200;

/**
 * Remember which stored turn replaced a run's live turn. The stored history can load
 * before the run's notice exists, so the anchor is kept for the notice to pick up when it
 * is put in the list (see `upsertModelNotice`).
 */
export function rememberNoticeAnchor(anchors: Map<string, string>, runId: string, turnId: string): void {
  anchors.delete(runId);
  anchors.set(runId, turnId);
  while (anchors.size > MAX_NOTICE_ANCHORS) {
    const oldest = anchors.keys().next().value;
    if (oldest === undefined) break;
    anchors.delete(oldest);
  }
}

/**
 * Put a run's notice in the list, replacing an earlier one of the same run. The notice
 * stays on the stored turn an earlier one was tied to, or takes the one remembered in
 * `anchors` when its turn was stored before the notice existed.
 */
export function upsertModelNotice(
  list: readonly ModelNotice[],
  notice: ModelNotice,
  anchors?: ReadonlyMap<string, string>,
): ModelNotice[] {
  const existing = list.find((n) => n.runId === notice.runId);
  const turnId = existing?.turnId ?? anchors?.get(notice.runId) ?? notice.turnId;
  return [...list.filter((n) => n.runId !== notice.runId), { ...notice, turnId }].slice(-50);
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
