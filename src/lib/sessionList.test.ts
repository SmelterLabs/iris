import { describe, expect, it } from 'vitest';
import { TITLE_FIELDS, mergeSessionList, withFields, type SessionListContext } from './sessionList';
import type { SessionSummary } from './types';

function session(id: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    title: 'Untitled session',
    preview: '',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'Demo App',
    cwd: '/workspace/demo-app',
    gitBranch: null,
    model: null,
    provider: null,
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
    messageCount: 0,
    source: 'api_server',
    titleOrigin: 'none',
    titleSource: null,
    ...over,
  };
}

function ctx(over: Partial<SessionListContext> = {}): SessionListContext {
  return {
    requestedAtMs: 1000,
    isLive: () => false,
    createdAtMs: new Map(),
    renamedAtMs: new Map(),
    ...over,
  };
}

describe('mergeSessionList', () => {
  it('takes the list as it is when nothing happened meanwhile', () => {
    const fresh = [session('a', { messageCount: 4 }), session('b')];
    const previous = [session('a', { messageCount: 9 }), session('gone')];
    expect(mergeSessionList(previous, fresh, ctx())).toEqual(fresh);
  });

  it('keeps a session created after the list was requested', () => {
    const created = session('new', { messageCount: 1 });
    const merged = mergeSessionList(
      [created, session('a')],
      [session('a')],
      ctx({ createdAtMs: new Map([['agent-alpha:new', 1500]]) }),
    );
    expect(merged.map((s) => s.id)).toEqual(['new', 'a']);
    expect(merged[0]).toBe(created);
  });

  it('drops a session created before the list was requested that the list does not hold', () => {
    const merged = mergeSessionList(
      [session('old'), session('a')],
      [session('a')],
      ctx({ createdAtMs: new Map([['agent-alpha:old', 500]]) }),
    );
    expect(merged.map((s) => s.id)).toEqual(['a']);
  });

  it('does not list a created session twice once the gateway reports it', () => {
    const merged = mergeSessionList(
      [session('new', { messageCount: 1 })],
      [session('new', { messageCount: 2 })],
      ctx({ createdAtMs: new Map([['agent-alpha:new', 1500]]) }),
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].messageCount).toBe(2);
  });

  it('keeps the counted message and last activity of a session with a running turn', () => {
    const merged = mergeSessionList(
      [session('a', { messageCount: 3, updatedAt: 1_700_000_500 })],
      [session('a', { messageCount: 2, updatedAt: 1_700_000_100, title: 'Plan the release' })],
      ctx({ isLive: (key) => key === 'agent-alpha:a' }),
    );
    expect(merged[0]).toMatchObject({
      messageCount: 3,
      updatedAt: 1_700_000_500,
      title: 'Plan the release',
    });
  });

  it('keeps a name given after the list was requested', () => {
    const renamed = session('a', { title: 'Release notes', titleOrigin: 'gateway', titleSource: 'user' });
    const merged = mergeSessionList(
      [renamed],
      [session('a', { messageCount: 5 })],
      ctx({ renamedAtMs: new Map([['agent-alpha:a', 1200]]) }),
    );
    expect(merged[0]).toMatchObject({
      title: 'Release notes',
      titleOrigin: 'gateway',
      titleSource: 'user',
      messageCount: 5,
    });
  });

  it('takes the listed name when the rename was made before the request', () => {
    const merged = mergeSessionList(
      [session('a', { title: 'Old name' })],
      [session('a', { title: 'Name on the gateway', titleOrigin: 'gateway' })],
      ctx({ renamedAtMs: new Map([['agent-alpha:a', 900]]) }),
    );
    expect(merged[0].title).toBe('Name on the gateway');
  });
});

describe('withFields', () => {
  it('takes only the fields that were asked to change from the answer', () => {
    const current = session('a', { title: 'Release notes', messageCount: 3, pinned: false });
    const answer = session('a', { title: 'Untitled session', messageCount: 2, pinned: true });
    expect(withFields(current, answer, ['pinned'])).toEqual({ ...current, pinned: true });
  });

  it('can take a pin back', () => {
    const current = session('a', { pinned: true });
    expect(withFields(current, session('a', { pinned: false }), ['pinned']).pinned).toBe(false);
  });

  it('takes the name and where it comes from together', () => {
    const current = session('a', { messageCount: 3 });
    const answer = session('a', { title: 'Release notes', titleOrigin: 'gateway', titleSource: 'user' });
    expect(withFields(current, answer, TITLE_FIELDS)).toEqual({
      ...current,
      title: 'Release notes',
      titleOrigin: 'gateway',
      titleSource: 'user',
    });
  });
});
