import { describe, expect, it } from 'vitest';
import { actionResults, chatResults, hitAuthor, hitRows, unsearchedNotes, type AgentOutcome } from './globalSearch';
import type { AgentConfig, HostConfig, MessageSearchHit, SessionSummary } from './types';

const host = (id: string, name: string): HostConfig => ({ id, name, baseUrl: 'http://x', secretRef: '' });
const agent = (id: string, hostId: string, name: string): AgentConfig => ({
  id, hostId, name, color: '#fff', profile: 'default', defaultProject: null,
});
const hosts = [host('h1', 'Local'), host('h2', 'Remote')];
const agents = [agent('a1', 'h1', 'Alpha'), agent('a2', 'h1', 'Beta'), agent('a3', 'h2', 'Gamma')];
const session = (agentId: string, id: string, title: string, updatedAt: number, source = 'local') =>
  ({ agentId, id, title, updatedAt, source, agentName: 'Alpha', archived: false, status: 'idle' }) as SessionSummary;
const hit = (sessionId: string, more: Partial<MessageSearchHit> = {}): MessageSearchHit => ({
  sessionId, title: null, snippet: '>>>x<<<', role: 'assistant', lastActive: 1, archived: false, exact: true, ...more,
});
const done = (hits: MessageSearchHit[], supported = true): AgentOutcome => ({ state: 'done', result: { supported, hits } });

describe('hitRows', () => {
  it('puts the words as typed first, then the most recent, and keeps the name the list shows', () => {
    const rows = hitRows(
      new Map([
        ['a1', done([hit('loose', { exact: false, lastActive: 99 }), hit('old', { lastActive: 5 })])],
        ['a3', done([hit('new', { lastActive: 50, title: 'Gateway name' })])],
      ]),
      agents,
      [session('a3', 'new', 'Renamed here', 1)],
    );
    expect(rows.map((r) => r.sessionId)).toEqual(['new', 'old', 'loose']);
    expect(rows[0].title).toBe('Renamed here');
    expect(rows[1].title).toBe('Untitled session');
  });

  it('names the writer', () => {
    const [mine, theirs, tool] = hitRows(
      new Map([['a1', done([hit('1', { role: 'user', lastActive: 3 }), hit('2', { lastActive: 2 }), hit('3', { role: 'tool' })])]]),
      agents,
      [],
    );
    expect([mine, theirs, tool].map(hitAuthor)).toEqual(['You', 'Alpha', 'Alpha, tool output']);
  });
});

describe('chatResults', () => {
  it('lists loaded chats by name and the older ones a gateway found by name, each once', () => {
    const sessions = [session('a1', 's1', 'Dark mode', 10), session('a1', 'w', 'Dark worker', 99, 'subagent')];
    const older = hitRows(
      new Map([['a1', done([hit('s1', { role: null }), hit('s0', { role: null, title: 'Old dark one' }), hit('s2')])]]),
      agents,
      sessions,
    );
    expect(chatResults('dark', sessions, older).map((c) => c.title)).toEqual(['Dark mode', 'Old dark one']);
    expect(chatResults('', sessions, older)).toEqual([]);
  });
});

describe('actionResults', () => {
  it('finds an action by its words or its keys, and lists all without a query', () => {
    const actions = [{ id: 'app.newSession', run: () => {} }, { id: 'app.refresh', run: () => {} }] as const;
    expect(actionResults('new sess', actions).map((a) => a.id)).toEqual(['app.newSession']);
    expect(actionResults('', actions)).toHaveLength(2);
  });
});

describe('unsearchedNotes', () => {
  it('names a whole machine once, and only the agents that failed on one that answered', () => {
    const notes = unsearchedNotes(
      new Map([
        ['a1', done([])],
        ['a2', { state: 'failed', reason: 'Timed out.' }],
        ['a3', done([], false)],
      ]),
      agents,
      hosts,
    );
    expect(notes).toEqual([
      'Messages on Local (Beta) were not searched: Timed out.',
      'Messages on Remote were not searched: its connection or its version of Hermes has no message search.',
    ]);
  });
});
