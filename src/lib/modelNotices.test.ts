import { describe, expect, it } from 'vitest';
import {
  anchorModelNotice,
  claimSwitches,
  deriveModelNotice,
  fallbackMarkerFor,
  fullFallbackReason,
  normalizeFallbackSwitch,
  noticesForTurn,
  parseFallbackText,
  shortFallbackReason,
  switchesOfRun,
  triedFromSwitches,
  rememberNoticeAnchor,
  upsertModelNotice,
} from './modelNotices';
import type { FavoriteModel, ModelNotice, ModelSwitchEvent, SessionModelEvents } from './types';

const LARGE: FavoriteModel = { provider: 'provider-alpha', model: 'alpha-large' };
const BETA: FavoriteModel = { provider: 'provider-beta', model: 'beta-one' };
const GAMMA: FavoriteModel = { provider: 'provider-gamma', model: 'gamma-one' };

function hop(
  seq: number,
  at: number,
  from: FavoriteModel,
  to: FavoriteModel,
  reason: string | null = null,
): ModelSwitchEvent {
  return { seq, at, from, to, reason };
}

describe('model notices', () => {
  const run = {
    runId: 'run-1',
    status: 'completed' as const,
    servedModel: 'alpha-large' as string | null,
    servedProvider: 'provider-alpha' as string | null,
    requestedModel: 'alpha-large' as string | null,
    requestedProvider: 'provider-alpha' as string | null,
  };

  it('says nothing when the turn ran on the model it started on', () => {
    expect(deriveModelNotice(run, [])).toBeNull();
    expect(deriveModelNotice({ ...run, servedModel: 'ALPHA-LARGE' }, [])).toBeNull();
  });

  it('names every model of a multi-step switch, in order, with the first reason', () => {
    const notice = deriveModelNotice(run, [
      hop(1, 100, LARGE, BETA, 'rate limited'),
      hop(2, 101, BETA, GAMMA, 'overloaded'),
    ])!;
    expect(notice.kind).toBe('switched');
    expect(notice.tried).toEqual([LARGE, BETA, GAMMA]);
    expect(notice.reason).toBe('rate limited');
    expect(triedFromSwitches([hop(1, 100, LARGE, BETA)])).toEqual([LARGE, BETA]);
  });

  it('lists the models tried when the turn failed after the chain was used up', () => {
    const notice = deriveModelNotice({ ...run, status: 'failed', servedModel: null }, [
      hop(1, 100, LARGE, BETA),
      hop(2, 101, BETA, GAMMA),
    ])!;
    expect(notice.kind).toBe('exhausted');
    expect(notice.tried).toEqual([LARGE, BETA, GAMMA]);
  });

  it('falls back on the run report when the gateway records no switches', () => {
    const notice = deriveModelNotice({ ...run, servedModel: 'beta-one', servedProvider: 'provider-beta' }, [])!;
    expect(notice.kind).toBe('switched');
    expect(notice.tried).toEqual([LARGE, BETA]);
    expect(notice.reason).toBeNull();
  });

  it('never guesses: no notice without a requested model, or for an unfinished or failed turn without switches', () => {
    const served = { ...run, servedModel: 'beta-one' };
    expect(deriveModelNotice({ ...served, requestedModel: null }, [])).toBeNull();
    expect(deriveModelNotice({ ...served, status: 'failed' }, [])).toBeNull();
    expect(deriveModelNotice({ ...served, status: 'running' }, [])).toBeNull();
  });

  it('takes only the switches recorded since the run started, on the clock of the gateway', () => {
    const answer: SessionModelEvents = {
      bridgeAvailable: true,
      gatewayNow: 5_000,
      events: [hop(1, 4_000, LARGE, BETA), hop(2, 4_985, LARGE, BETA), hop(3, 4_995, BETA, GAMMA)],
    };
    // The run started 20 s ago on this machine, whatever its clock says.
    const nowMs = 1_000_000;
    expect(switchesOfRun(answer, nowMs - 20_000, nowMs).map((e) => e.seq)).toEqual([2, 3]);
    expect(switchesOfRun({ ...answer, bridgeAvailable: false }, nowMs - 20_000, nowMs)).toEqual([]);
    expect(switchesOfRun({ ...answer, gatewayNow: null }, nowMs - 20_000, nowMs)).toEqual([]);
  });

  it('emits a quiet routed notice for temporary tool routes and never triggers fallback failure copy', () => {
    const routed: ModelSwitchEvent = {
      seq: 2,
      at: 4_990,
      kind: 'routed',
      route: 'computer_use',
      action: 'activated',
      from: LARGE,
      to: BETA,
      effort: 'medium',
      reason: 'computer_use',
    };
    const fallback: ModelSwitchEvent = {
      ...hop(3, 4_995, LARGE, GAMMA, 'rate limited'),
      kind: 'fallback',
    };
    const answer: SessionModelEvents = {
      bridgeAvailable: true,
      gatewayNow: 5_000,
      events: [routed, fallback],
    };
    const nowMs = 1_000_000;
    // Both routed and fallback events in the run's window are returned for claiming & derivation.
    expect(switchesOfRun(answer, nowMs - 20_000, nowMs).map((e) => e.seq)).toEqual([2, 3]);

    // When both a fallback and a tool route occurred, the fallback failure takes precedence.
    expect(deriveModelNotice(run, [routed, fallback])).toMatchObject({
      kind: 'switched',
      tried: [LARGE, GAMMA],
      reason: 'rate limited',
    });

    // Routed-and-finished: turn finishes while still on the routed model (servedModel !== requestedModel).
    const routedAndFinished = deriveModelNotice(
      { ...run, servedModel: BETA.model, servedProvider: BETA.provider },
      [routed],
    );
    expect(routedAndFinished).toEqual({
      runId: 'run-1',
      turnId: null,
      kind: 'routed',
      tried: [BETA],
      reason: 'computer_use',
      route: 'computer_use',
      effort: 'medium',
    });

    // Routed-then-failed-open: route activated, then failed open back to primary model.
    const failedOpen: ModelSwitchEvent = {
      seq: 4,
      at: 4_996,
      kind: 'routed',
      route: 'computer_use',
      action: 'failed_open',
      from: BETA,
      to: LARGE,
      reason: 'rate_limit',
    };
    expect(deriveModelNotice(run, [routed, failedOpen])).toMatchObject({
      kind: 'routed',
      tried: [BETA],
      route: 'computer_use',
      effort: 'medium',
    });

    // If only a failed_open or restored event is seen without an activation, never emit fallback copy.
    expect(
      deriveModelNotice(
        { ...run, servedModel: BETA.model, servedProvider: BETA.provider },
        [failedOpen],
      ),
    ).toBeNull();

    // Even if a turn later fails after routing (with no fallback switches), never emit 'exhausted'.
    expect(
      deriveModelNotice({ ...run, status: 'failed', servedModel: null }, [routed]),
    ).toMatchObject({
      kind: 'routed',
      tried: [BETA],
    });

    // Live stream `usedRoutes` (Native WS `model.route` frame) also produces a routed notice
    // and suppresses requested-vs-served fallback misdetection when the bridge event list is empty.
    expect(
      deriveModelNotice(
        {
          ...run,
          servedModel: BETA.model,
          servedProvider: BETA.provider,
          usedRoutes: [
            {
              route: 'computer_use',
              action: 'activated',
              model: BETA.model,
              provider: BETA.provider,
              effort: 'low',
              reason: 'computer_use',
            },
          ],
        },
        [],
      ),
    ).toEqual({
      runId: 'run-1',
      turnId: null,
      kind: 'routed',
      tried: [BETA],
      reason: 'computer_use',
      route: 'computer_use',
      effort: 'low',
    });
  });

  it('does not show the switch of one turn again under a turn sent right after it', () => {
    // Run 1 fell back at 101 s and ended; run 2 is sent 1.5 s later and stays on its model.
    const first = hop(1, 101, LARGE, BETA);
    const answer: SessionModelEvents = { bridgeAvailable: true, gatewayNow: 104, events: [first] };
    const owners = new Map<string, string>();
    const nowMs = 1_000_000;
    expect(claimSwitches(owners, 'run-1', [first])).toEqual([first]);
    // The loose time window alone still takes run 1's switch for run 2.
    const inWindow = switchesOfRun(answer, nowMs - 500, nowMs);
    expect(inWindow).toEqual([first]);
    expect(claimSwitches(owners, 'run-2', inWindow)).toEqual([]);
    expect(deriveModelNotice({ ...run, runId: 'run-2' }, claimSwitches(owners, 'run-2', inWindow))).toBeNull();

    // Run 2's own switch is counted, and asking again for either run gives the same answer.
    const second = hop(2, 103.8, LARGE, GAMMA);
    expect(claimSwitches(owners, 'run-2', [first, second])).toEqual([second]);
    expect(claimSwitches(owners, 'run-2', [first, second])).toEqual([second]);
    expect(claimSwitches(owners, 'run-1', [first, second])).toEqual([first]);
    // After a gateway restart the numbers start over; a new switch with an old number is new.
    const restarted = hop(1, 900, LARGE, BETA);
    expect(claimSwitches(owners, 'run-3', [restarted])).toEqual([restarted]);
  });

  it('keeps one notice per run and follows the turn from live to stored', () => {
    const first: ModelNotice = { runId: 'run-1', turnId: null, kind: 'switched', tried: [LARGE, BETA], reason: null };
    let list: readonly ModelNotice[] = upsertModelNotice([], first);
    const live = (runId: string) => `run:${runId}`;
    expect(noticesForTurn(list, 'run:run-1', live)).toHaveLength(1);
    expect(noticesForTurn(list, 'turn-7', live)).toHaveLength(0);

    list = anchorModelNotice(list, 'run-1', 'turn-7');
    expect(noticesForTurn(list, 'turn-7', live)).toHaveLength(1);
    expect(noticesForTurn(list, 'run:run-1', live)).toHaveLength(0);
    expect(anchorModelNotice(list, 'run-1', 'turn-7')).toBe(list);
    expect(anchorModelNotice(list, 'run-other', 'turn-9')).toBe(list);

    // A later, fuller report of the same run replaces the notice and stays on its turn.
    list = upsertModelNotice(list, { ...first, tried: [LARGE, BETA, GAMMA] });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ turnId: 'turn-7', tried: [LARGE, BETA, GAMMA] });
  });

  it('ties a notice to its stored turn when the turn was stored before the notice existed', () => {
    const live = (runId: string) => `run:${runId}`;
    const anchors = new Map<string, string>();
    // The stored history loaded first: there is no notice yet, so only the anchor is kept.
    expect(anchorModelNotice([], 'run-1', 'turn-7')).toEqual([]);
    rememberNoticeAnchor(anchors, 'run-1', 'turn-7');

    const late: ModelNotice = { runId: 'run-1', turnId: null, kind: 'switched', tried: [LARGE, BETA], reason: null };
    const list = upsertModelNotice([], late, anchors);
    expect(noticesForTurn(list, 'turn-7', live)).toHaveLength(1);
    // A run without an anchor stays on its live turn.
    const other = upsertModelNotice(list, { ...late, runId: 'run-2' }, anchors);
    expect(noticesForTurn(other, 'run:run-2', live)).toHaveLength(1);
  });

  describe('Hermes fallback notice text', () => {
    // The shape Hermes posts when a switch happens, with invented names.
    const SENTENCE =
      '⚠️ Model fallback: local-27b via custom could not respond (request timeout: Connection error.); using omega-large-5.5 via provider-omega.';
    const LOCAL: FavoriteModel = { provider: 'custom', model: 'local-27b' };

    it('reads both models and the bracketed reason', () => {
      expect(parseFallbackText(SENTENCE)).toEqual({
        from: { model: 'local-27b', provider: 'custom' },
        to: { model: 'omega-large-5.5', provider: 'provider-omega' },
        reason: 'request timeout: Connection error.',
      });
      // A retry note after the sentence and brackets inside the reason are both kept apart.
      expect(
        parseFallbackText(
          'Model fallback: alpha-large via provider-alpha could not respond (provider server error: upstream (502)); using beta-one via provider-beta. Primary retry eligible in ~30 s; recovery is not guaranteed.',
        ),
      ).toEqual({
        from: { model: 'alpha-large', provider: 'provider-alpha' },
        to: { model: 'beta-one', provider: 'provider-beta' },
        reason: 'provider server error: upstream (502)',
      });
      // Without providers.
      expect(parseFallbackText('Model fallback: alpha-large could not respond (rate limited); using gamma-backup')).toEqual({
        from: { model: 'alpha-large', provider: null },
        to: { model: 'gamma-backup', provider: null },
        reason: 'rate limited',
      });
      expect(parseFallbackText('rate limited')).toBeNull();
      expect(parseFallbackText(null)).toBeNull();
    });

    it('names the fallback when the recorded switch only knew the failed model', () => {
      // A recorder that took the session's own model as the target and the whole sentence as
      // the reason: the notice still names both models, in order.
      const recorded: ModelSwitchEvent = { ...hop(1, 100, LOCAL, LOCAL, SENTENCE), kind: 'fallback' };
      const notice = deriveModelNotice(run, [recorded])!;
      expect(notice.kind).toBe('switched');
      expect(notice.tried).toEqual([LOCAL, { model: 'omega-large-5.5', provider: 'provider-omega' }]);
      expect(notice.reason).toBe('request timeout: Connection error.');
      // A target that is missing altogether is filled the same way.
      const noTarget = { ...recorded, to: { model: '', provider: '' } };
      expect(deriveModelNotice(run, [noTarget])!.tried.map((m) => m.model)).toEqual([
        'local-27b',
        'omega-large-5.5',
      ]);
      // A recorded target that differs from the failed model is kept.
      const precise = { ...recorded, to: GAMMA };
      expect(normalizeFallbackSwitch(precise).to).toEqual(GAMMA);
    });

    it('shortens the reason for the line and keeps the whole one for the tooltip', () => {
      expect(shortFallbackReason(SENTENCE)).toBe('request timeout: Connection error');
      expect(fullFallbackReason(SENTENCE)).toBe('request timeout: Connection error.');
      expect(shortFallbackReason('rate limited')).toBe('rate limited');
      expect(shortFallbackReason(null)).toBeNull();
      expect(shortFallbackReason('   ')).toBeNull();
      const long = `provider server error: ${'the upstream service answered with a very long message '.repeat(4)}`;
      const short = shortFallbackReason(long)!;
      expect(short.length).toBeLessThanOrEqual(81);
      expect(short.endsWith('…')).toBe(true);
      expect(fullFallbackReason(long)).toBe(long.trim());
    });
  });

  describe('fallback marker', () => {
    const switched: ModelNotice = {
      runId: 'run-1',
      turnId: null,
      kind: 'switched',
      tried: [LARGE, BETA],
      reason: 'rate limited',
    };

    it('shows the model answering while the latest run is on a fallback', () => {
      expect(fallbackMarkerFor([switched], 'run-1')).toEqual({
        runId: 'run-1',
        primary: LARGE,
        serving: BETA,
        reason: 'rate limited',
      });
      // Three models tried: the last one answers, the first one was chosen.
      expect(fallbackMarkerFor([{ ...switched, tried: [LARGE, BETA, GAMMA] }], 'run-1')).toMatchObject({
        primary: LARGE,
        serving: GAMMA,
      });
    });

    it('clears when a new turn starts, since Hermes retries the chosen model then', () => {
      expect(fallbackMarkerFor([switched], 'run-2')).toBeNull();
      // The new turn fell back again: the marker comes back for it.
      const again = { ...switched, runId: 'run-2' };
      expect(fallbackMarkerFor([switched, again], 'run-2')?.runId).toBe('run-2');
    });

    it('clears when the user picks a model, and for routed or exhausted turns', () => {
      expect(fallbackMarkerFor([switched], 'run-1', 'run-1')).toBeNull();
      expect(fallbackMarkerFor([switched], 'run-1', 'run-0')).not.toBeNull();
      expect(fallbackMarkerFor([{ ...switched, kind: 'exhausted' }], 'run-1')).toBeNull();
      expect(fallbackMarkerFor([{ ...switched, kind: 'routed', tried: [BETA] }], 'run-1')).toBeNull();
      expect(fallbackMarkerFor([{ ...switched, tried: [LARGE] }], 'run-1')).toBeNull();
      expect(fallbackMarkerFor([switched], undefined)).toBeNull();
    });
  });

  it('remembers a bounded number of anchors, dropping the oldest', () => {
    const anchors = new Map<string, string>();
    for (let i = 0; i < 250; i += 1) rememberNoticeAnchor(anchors, `run-${i}`, `turn-${i}`);
    expect(anchors.size).toBe(200);
    expect(anchors.has('run-0')).toBe(false);
    expect(anchors.get('run-249')).toBe('turn-249');
  });
});
