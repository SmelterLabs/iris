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

/** Which run each recorded switch of a session was counted for, by switch identity. */
export type SwitchOwners = Map<string, string>;

/** Most switches of one session whose run is remembered; the oldest is dropped first. */
const MAX_SWITCH_OWNERS = 200;

/** A switch is named by its number and its time, so a restarted gateway's numbers do not collide. */
function switchKey(event: ModelSwitchEvent): string {
  return `${event.seq}@${event.at}`;
}

/**
 * Of the switches that fall in a run's time window, those not already counted for another
 * run of the session; they are then recorded as this run's. The time window is loose, so a
 * turn sent right after one that fell back would otherwise show that turn's switch again.
 * Asking twice for the same run gives the same answer.
 */
export function claimSwitches(
  owners: SwitchOwners,
  runId: string,
  events: readonly ModelSwitchEvent[],
): ModelSwitchEvent[] {
  const mine = events.filter((event) => (owners.get(switchKey(event)) ?? runId) === runId);
  for (const event of mine) owners.set(switchKey(event), runId);
  while (owners.size > MAX_SWITCH_OWNERS) {
    const oldest = owners.keys().next().value;
    if (oldest === undefined) break;
    owners.delete(oldest);
  }
  return mine;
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
 * The notice for a run, or null when it ran solely on the model it started on.
 *
 * Recorded switches are the precise source:
 * - Fallback-chain switches (`kind !== 'routed'`) produce `'switched'` or `'exhausted'`.
 * - Temporary tool-route events (`kind === 'routed'` or live `run.usedRoutes`) produce a
 *   quiet `'routed'` notice and NEVER fall through to fallback failure copy (`"could not
 *   answer"`), even when the turn finishes while still on the routed model or after failing
 *   open back to the primary model.
 * - Without recorded switches (a gateway without the bridge plugin), a completed run whose
 *   requested and served models differ produces `'switched'`. A run whose requested model is
 *   unknown is never guessed at.
 */
export function deriveModelNotice(
  run: Pick<
    ActiveRunState,
    | 'runId'
    | 'status'
    | 'servedModel'
    | 'servedProvider'
    | 'requestedModel'
    | 'requestedProvider'
    | 'usedRoutes'
  >,
  switches: readonly ModelSwitchEvent[],
): ModelNotice | null {
  const fallbackSwitches = switches.filter((event) => event.kind !== 'routed');
  if (fallbackSwitches.length > 0) {
    return {
      runId: run.runId,
      turnId: null,
      kind: run.status === 'failed' ? 'exhausted' : 'switched',
      tried: triedFromSwitches(fallbackSwitches),
      reason: fallbackSwitches[0].reason,
    };
  }

  const routedSwitches = switches.filter((event) => event.kind === 'routed');
  const activatedSwitch = routedSwitches.find(
    (event) => !event.action || event.action === 'activated',
  );
  if (activatedSwitch) {
    return {
      runId: run.runId,
      turnId: null,
      kind: 'routed',
      tried: [{ model: activatedSwitch.to.model, provider: activatedSwitch.to.provider }],
      reason: activatedSwitch.reason ?? activatedSwitch.route ?? null,
      route: activatedSwitch.route ?? 'computer_use',
      effort: activatedSwitch.effort ?? null,
    };
  }

  const streamRoute = run.usedRoutes?.find((r) => !r.action || r.action === 'activated');
  if (streamRoute) {
    return {
      runId: run.runId,
      turnId: null,
      kind: 'routed',
      tried: [{ model: streamRoute.model, provider: streamRoute.provider }],
      reason: streamRoute.reason ?? streamRoute.route ?? null,
      route: streamRoute.route ?? 'computer_use',
      effort: streamRoute.effort ?? null,
    };
  }

  // If a tool-route transition (such as restore or fail-open) occurred during this turn without
  // an activation record, still never misclassify the turn as a fallback failure.
  if (routedSwitches.length > 0 || (run.usedRoutes?.length ?? 0) > 0) {
    return null;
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
