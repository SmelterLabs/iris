import { describe, expect, it } from 'vitest';
import { parseLocalSessionState } from './pendingSessions';
import {
  MAX_SESSION_MODELS,
  findSessionModel,
  forgetSessionModel,
  parseSessionModels,
  rememberSessionModel,
  withRunModel,
} from './sessionModels';

const ALPHA = { provider: 'provider-alpha', model: 'alpha-small' };
const BETA = { provider: 'provider-beta', model: 'beta-one' };
const one = { agentId: 'agent-alpha', id: 'session-1' };
const two = { agentId: 'agent-alpha', id: 'session-2' };

describe('session start models', () => {
  it('remembers one model per session and finds it again', () => {
    let list = rememberSessionModel([], one, ALPHA);
    list = rememberSessionModel(list, two, BETA);
    expect(findSessionModel(list, one)).toEqual(ALPHA);
    expect(findSessionModel(list, two)).toEqual(BETA);
    expect(findSessionModel(list, { agentId: 'agent-beta', id: 'session-1' })).toBeNull();
  });

  it('replaces the record of a session instead of adding a second one', () => {
    const list = rememberSessionModel(rememberSessionModel([], one, ALPHA), one, BETA);
    expect(list).toEqual([{ ...one, ...BETA }]);
  });

  it('forgets a session, and returns the same list when there is nothing to forget', () => {
    const list = rememberSessionModel([], one, ALPHA);
    expect(forgetSessionModel(list, one)).toEqual([]);
    expect(forgetSessionModel(list, two)).toBe(list);
  });

  it('drops the oldest records beyond the limit', () => {
    let list = rememberSessionModel([], one, ALPHA);
    for (let i = 0; i < MAX_SESSION_MODELS; i += 1) {
      list = rememberSessionModel(list, { agentId: 'agent-alpha', id: `bulk-${i}` }, BETA);
    }
    expect(list.length).toBe(MAX_SESSION_MODELS);
    expect(findSessionModel(list, one)).toBeNull();
  });

  it('names the model in the run request only when one is held', () => {
    const body = { session_id: 'session-1', input: 'hello' };
    expect(withRunModel(body, ALPHA)).toEqual({ ...body, ...ALPHA });
    expect(withRunModel(body, null)).toBe(body);
  });

  it('reads the saved list and skips broken or repeated entries', () => {
    expect(
      parseSessionModels([
        { ...one, ...ALPHA },
        { ...one, ...BETA },
        { agentId: 'agent-alpha', id: 'session-3', provider: '', model: 'alpha-small' },
        'nonsense',
        null,
      ]),
    ).toEqual([{ ...one, ...ALPHA }]);
    expect(parseSessionModels(undefined)).toEqual([]);
  });

  it('is part of the local session state, absent in files of earlier versions', () => {
    expect(parseLocalSessionState({ pendingSessions: [] }).sessionModels).toEqual([]);
    expect(parseLocalSessionState({ sessionModels: [{ ...two, ...BETA }] }).sessionModels).toEqual([
      { ...two, ...BETA },
    ]);
  });
});
