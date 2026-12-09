import { describe, expect, it } from 'vitest';
import {
  anchorModelNotice,
  deriveModelNotice,
  noticesForTurn,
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

  it('remembers a bounded number of anchors, dropping the oldest', () => {
    const anchors = new Map<string, string>();
    for (let i = 0; i < 250; i += 1) rememberNoticeAnchor(anchors, `run-${i}`, `turn-${i}`);
    expect(anchors.size).toBe(200);
    expect(anchors.has('run-0')).toBe(false);
    expect(anchors.get('run-249')).toBe('turn-249');
  });
});
