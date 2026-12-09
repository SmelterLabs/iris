import { describe, expect, it } from 'vitest';
import { parseLocalSessionState, settlePendingModel, type PendingSession } from './pendingSessions';
import {
  MAX_SESSION_MODELS,
  anchorModelNotice,
  deriveModelNotice,
  forgetSessionModel,
  noticesForTurn,
  parseSessionModels,
  rememberSessionModel,
  runModelFields,
  switchesOfRun,
  triedFromSwitches,
  upsertModelNotice,
} from './sessionModels';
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

describe('the model of a session', () => {
  it('is sent with a run only when known', () => {
    expect(runModelFields(LARGE)).toEqual({ model: 'alpha-large', provider: 'provider-alpha' });
    expect(runModelFields(null)).toEqual({});
    expect(runModelFields(undefined)).toEqual({});
  });

  it('is remembered per session, newest last, and forgotten on request', () => {
    let map = rememberSessionModel({}, 'agent-alpha:sess-1', LARGE);
    map = rememberSessionModel(map, 'agent-alpha:sess-2', BETA);
    expect(rememberSessionModel(map, 'agent-alpha:sess-2', BETA)).toBe(map);
    map = rememberSessionModel(map, 'agent-alpha:sess-1', GAMMA);
    expect(Object.keys(map)).toEqual(['agent-alpha:sess-2', 'agent-alpha:sess-1']);
    expect(map['agent-alpha:sess-1']).toEqual(GAMMA);
    expect(forgetSessionModel(map, 'agent-alpha:sess-2')).toEqual({ 'agent-alpha:sess-1': GAMMA });
    expect(forgetSessionModel(map, 'agent-alpha:none')).toBe(map);
  });

  it('never outgrows its cap; the oldest entries go first', () => {
    let map: Record<string, FavoriteModel> = {};
    for (let i = 0; i < MAX_SESSION_MODELS + 5; i += 1) {
      map = rememberSessionModel(map, `agent-alpha:sess-${i}`, LARGE);
    }
    const keys = Object.keys(map);
    expect(keys).toHaveLength(MAX_SESSION_MODELS);
    expect(keys[0]).toBe('agent-alpha:sess-5');
  });

  it('survives a restart in the local session state, and damaged entries are dropped', () => {
    const stored = parseLocalSessionState({
      sessionModels: {
        'agent-alpha:sess-1': { provider: ' provider-alpha ', model: 'alpha-large', extra: 1 },
        'agent-alpha:sess-2': { provider: 'provider-alpha' },
        'no-colon': LARGE,
        'agent-alpha:sess-3': 'text',
      },
    });
    expect(stored.sessionModels).toEqual({ 'agent-alpha:sess-1': LARGE });
    expect(parseSessionModels([LARGE])).toEqual({});
    expect(parseSessionModels(null)).toEqual({});
  });
});

describe('a new session started before its models were known', () => {
  const pending: PendingSession = {
    id: 'pending-1',
    agentId: 'agent-alpha',
    request: { title: 'Demo', cwd: '/workspace/demo-app' },
    createdAt: 10,
    pinned: false,
    modelUnresolved: true,
  };

  it('gets the default model once it can be resolved', () => {
    const settled = settlePendingModel(pending, LARGE);
    expect(settled.request).toEqual({ title: 'Demo', cwd: '/workspace/demo-app', ...LARGE });
    expect(settled.modelUnresolved).toBeUndefined();
  });

  it('is left to the host when no saved model applies', () => {
    const settled = settlePendingModel(pending, null);
    expect(settled.request.model).toBeUndefined();
    expect(settled.modelUnresolved).toBeUndefined();
  });

  it('keeps a model chosen by hand in the meantime', () => {
    const chosen = { ...pending, request: { ...pending.request, ...BETA } };
    expect(settlePendingModel(chosen, LARGE).request).toMatchObject(BETA);
  });

  it('is untouched when nothing is left to settle', () => {
    const done: PendingSession = { ...pending, modelUnresolved: undefined };
    expect(settlePendingModel(done, LARGE)).toBe(done);
  });

  it('keeps the marker across a restart', () => {
    const stored = parseLocalSessionState({
      pendingSessions: [
        {
          id: 'pending-1',
          agentId: 'agent-alpha',
          request: {},
          createdAt: 1,
          draft: 'hi',
          pinned: false,
          modelUnresolved: true,
        },
      ],
    });
    expect(stored.pendingSessions[0].modelUnresolved).toBe(true);
  });
});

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
});
