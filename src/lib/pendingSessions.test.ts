import { describe, expect, it, vi } from 'vitest';
import {
  CLEANUP_CONCURRENCY,
  UNTITLED_SESSION_TITLE,
  agentsDoneAfterCleanup,
  buildPendingSummary,
  cleanupEmptySessions,
  countMessagesInResponse,
  hasComposerContent,
  isEmptyPendingSession,
  isSessionGoneError,
  leaveSession,
  newPendingSessionId,
  parseLocalSessionState,
  pendingRecordsToPersist,
  rekeyComposerState,
  restorePendingSessions,
  selectLeftoverCandidates,
  sessionKeyOf,
  shouldDiscardOnLeave,
  type LeaveState,
  type PendingSession,
} from './pendingSessions';
import { resolveReasoningEffort } from './reasoningEffort';
import type { AgentConfig, ChatAttachment, ProjectConfig, SessionSummary } from './types';

const agents: AgentConfig[] = [
  { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: '/workspace/demo-app' },
  { id: 'agent-beta', hostId: 'host-remote', profile: 'beta', name: 'Beta', color: '#10b981', defaultProject: null },
];
const projects: ProjectConfig[] = [
  { id: 'demo-app', name: 'Demo App', path: '/workspace/demo-app' },
  { id: 'docs-site', name: 'Docs Site', path: '/workspace/docs-site' },
];

function pending(id: string, over: Partial<PendingSession> = {}): PendingSession {
  return {
    id: `pending-${id}`,
    agentId: 'agent-alpha',
    request: { cwd: '/workspace/demo-app' },
    createdAt: 1_700_000_000,
    pinned: false,
    ...over,
  };
}

const attachment: ChatAttachment = {
  id: 'att-1',
  kind: 'text',
  name: 'notes.txt',
  mimeType: 'text/plain',
  size: 5,
  source: 'upload',
  thumbnail: null,
  localPath: '/workspace/demo-app/notes.txt',
  hostPath: null,
  isDir: false,
  status: 'ready',
  progress: null,
  error: null,
  uploadedFor: null,
};

function leaveState(over: Partial<LeaveState> = {}): LeaveState {
  return { pending: [], drafts: {}, attachments: {}, sending: new Set(), ...over };
}

function remote(id: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    title: UNTITLED_SESSION_TITLE,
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
    ...over,
  };
}

describe('hasComposerContent', () => {
  it('treats whitespace-only text as nothing', () => {
    expect(hasComposerContent('', [])).toBe(false);
    expect(hasComposerContent('  \n\t ', [])).toBe(false);
    expect(hasComposerContent(undefined, undefined)).toBe(false);
  });

  it('counts text or queued attachments', () => {
    expect(hasComposerContent('hi', [])).toBe(true);
    expect(hasComposerContent('', [attachment])).toBe(true);
  });
});

describe('buildPendingSummary', () => {
  it('lists the new session under its project, marked as local only', () => {
    const summary = buildPendingSummary(
      pending('a', { request: { cwd: '/workspace/docs-site', model: 'alpha-large', provider: 'provider-alpha' } }),
      agents,
      projects,
    );
    expect(summary).toMatchObject({
      id: 'pending-a',
      title: UNTITLED_SESSION_TITLE,
      agentName: 'Alpha',
      hostId: 'host-local',
      projectName: 'Docs Site',
      projectInferred: false,
      model: 'alpha-large',
      messageCount: 0,
      localOnly: true,
    });
  });

  it('uses the given title and reports Unassigned without any folder', () => {
    const summary = buildPendingSummary(
      pending('b', { agentId: 'agent-beta', request: { title: '  Release notes ' } }),
      agents,
      projects,
    );
    expect(summary?.title).toBe('Release notes');
    expect(summary?.projectName).toBe('Unassigned');
  });

  it('returns nothing when the agent no longer exists', () => {
    expect(buildPendingSummary(pending('c', { agentId: 'agent-gone' }), agents, projects)).toBeNull();
  });
});

describe('leaving a session', () => {
  it('removes an empty new session when the user switches away', () => {
    const a = pending('a');
    const b = pending('b');
    const state = leaveState({ pending: [a, b] });
    const result = leaveSession(state, sessionKeyOf(a));
    expect(result.discarded).toBe(true);
    expect(result.state.pending).toEqual([b]);
  });

  it('keeps a new session that has an unsent draft, with the draft intact', () => {
    const a = pending('a');
    const key = sessionKeyOf(a);
    const state = leaveState({ pending: [a], drafts: { [key]: 'half a thought' } });
    const result = leaveSession(state, key);
    expect(result.discarded).toBe(false);
    expect(result.state).toBe(state);
    expect(result.state.drafts[key]).toBe('half a thought');
  });

  it('keeps a new session that has queued attachments', () => {
    const a = pending('a');
    const key = sessionKeyOf(a);
    const state = leaveState({ pending: [a], attachments: { [key]: [attachment] } });
    expect(leaveSession(state, key).discarded).toBe(false);
  });

  it('removes a new session whose draft was typed and then cleared', () => {
    const a = pending('a');
    const key = sessionKeyOf(a);
    const typed = leaveState({ pending: [a], drafts: { [key]: 'hello' } });
    expect(shouldDiscardOnLeave(typed, key)).toBe(false);

    const cleared = { ...typed, drafts: { [key]: '' }, attachments: { [key]: [] } };
    const result = leaveSession(cleared, key);
    expect(result.discarded).toBe(true);
    expect(result.state.pending).toEqual([]);
    expect(key in result.state.drafts).toBe(false);
    expect(key in result.state.attachments).toBe(false);
  });

  it('treats a whitespace-only draft as empty', () => {
    const a = pending('a');
    const key = sessionKeyOf(a);
    const state = leaveState({ pending: [a], drafts: { [key]: '   \n ' } });
    expect(leaveSession(state, key).discarded).toBe(true);
  });

  it('keeps a session with a sent message: it exists on the gateway and is never pending', () => {
    const sent = remote('sess-1', { messageCount: 2, title: 'Hello there' });
    const state = leaveState({ pending: [pending('a')] });
    const result = leaveSession(state, sessionKeyOf(sent));
    expect(result.discarded).toBe(false);
    expect(result.state).toBe(state);
  });

  it('keeps a new session while its first message is being sent', () => {
    const a = pending('a');
    const key = sessionKeyOf(a);
    // The composer is already cleared at this point; only the in-flight send protects it.
    const state = leaveState({ pending: [a], sending: new Set([key]) });
    expect(leaveSession(state, key).discarded).toBe(false);
  });

  it('keeps a pinned new session', () => {
    const a = pending('a', { pinned: true });
    expect(leaveSession(leaveState({ pending: [a] }), sessionKeyOf(a)).discarded).toBe(false);
  });

  it('ignores model, project or title choices: they are not content', () => {
    const a = pending('a', {
      request: { title: 'Named', cwd: '/workspace/docs-site', model: 'alpha-large', provider: 'provider-alpha' },
      reasoningEffort: 'high',
    });
    expect(leaveSession(leaveState({ pending: [a] }), sessionKeyOf(a)).discarded).toBe(true);
  });

  it('does nothing when no session was in view', () => {
    const state = leaveState({ pending: [pending('a')] });
    expect(leaveSession(state, null)).toEqual({ state, discarded: false });
  });
});

describe('an untouched new session', () => {
  const key = sessionKeyOf(pending('a'));
  const state = (over: Partial<LeaveState> = {}): LeaveState => ({
    pending: [pending('a')],
    drafts: {},
    attachments: {},
    sending: new Set(),
    ...over,
  });

  it('is a pending session with nothing typed, nothing attached and nothing on its way', () => {
    expect(isEmptyPendingSession(state(), key)).toBe(true);
    expect(isEmptyPendingSession(state({ drafts: { [key]: '   ' } }), key)).toBe(true);
    expect(isEmptyPendingSession(state({ drafts: { [key]: 'half a thought' } }), key)).toBe(false);
    expect(isEmptyPendingSession(state({ attachments: { [key]: [attachment] } }), key)).toBe(false);
    expect(isEmptyPendingSession(state({ sending: new Set([key]) }), key)).toBe(false);
    expect(isEmptyPendingSession(state(), 'agent-alpha:sess-1')).toBe(false);
  });
});

describe('a new session that moves to another agent', () => {
  it('takes its draft and attachments to its new key', () => {
    const state = {
      drafts: { 'agent-alpha:pending-a': 'half a thought', 'agent-alpha:sess-1': 'other' },
      attachments: { 'agent-alpha:pending-a': [attachment] },
    };
    const next = rekeyComposerState(state, 'agent-alpha:pending-a', 'agent-beta:pending-a');
    expect(next.drafts).toEqual({ 'agent-beta:pending-a': 'half a thought', 'agent-alpha:sess-1': 'other' });
    expect(next.attachments).toEqual({ 'agent-beta:pending-a': [attachment] });
  });

  it('changes nothing when there is nothing to move', () => {
    const state = { drafts: { 'agent-alpha:sess-1': 'other' }, attachments: {} };
    const next = rekeyComposerState(state, 'agent-alpha:pending-a', 'agent-beta:pending-a');
    expect(next.drafts).toBe(state.drafts);
    expect(next.attachments).toBe(state.attachments);
    expect(rekeyComposerState(state, 'agent-alpha:sess-1', 'agent-alpha:sess-1')).toBe(state);
  });
});

describe('what survives a restart', () => {
  it('never writes an empty new session to disk', () => {
    const a = pending('a');
    const b = pending('b');
    const records = pendingRecordsToPersist([a, b], { [sessionKeyOf(b)]: '  ' });
    expect(records).toEqual([]);
  });

  it('writes a new session that has a draft, and a pinned one', () => {
    const a = pending('a');
    const b = pending('b', { pinned: true });
    const records = pendingRecordsToPersist([a, b], { [sessionKeyOf(a)]: 'draft text' });
    expect(records.map((r) => [r.id, r.draft, r.pinned])).toEqual([
      ['pending-a', 'draft text', false],
      ['pending-b', '', true],
    ]);
  });

  it('restores drafts and drops records that are empty or name a removed agent', () => {
    const { pending: restored, drafts } = restorePendingSessions(
      [
        { id: 'pending-a', agentId: 'agent-alpha', request: {}, createdAt: 1, draft: 'keep me', pinned: false },
        { id: 'pending-b', agentId: 'agent-alpha', request: {}, createdAt: 2, draft: '   ', pinned: false },
        { id: 'pending-c', agentId: 'agent-gone', request: {}, createdAt: 3, draft: 'orphaned', pinned: false },
        { id: 'pending-d', agentId: 'agent-beta', request: {}, createdAt: 4, draft: '', pinned: true },
      ],
      agents,
    );
    expect(restored.map((p) => p.id)).toEqual(['pending-a', 'pending-d']);
    expect(drafts).toEqual({ 'agent-alpha:pending-a': 'keep me' });
  });

  it('round-trips through the stored shape', () => {
    const a = pending('a', { reasoningEffort: 'high' });
    const stored = parseLocalSessionState(
      JSON.parse(
        JSON.stringify({
          version: 1,
          pendingSessions: pendingRecordsToPersist([a], { [sessionKeyOf(a)]: 'text' }),
          orphanedSessions: [{ agentId: 'agent-alpha', sessionId: 'sess-9' }],
          leftoverCleanupAgents: ['agent-alpha'],
        }),
      ),
    );
    const restored = restorePendingSessions(stored.pendingSessions, agents);
    expect(restored.pending).toEqual([a]);
    expect(resolveReasoningEffort(restored.pending[0].reasoningEffort)).toBe('high');
    expect(stored.orphanedSessions).toEqual([{ agentId: 'agent-alpha', sessionId: 'sess-9' }]);
    expect(stored.leftoverCleanupAgents).toEqual(['agent-alpha']);
  });

  it('keeps how the folder and the model were decided', () => {
    const a = pending('a', { folderAuto: true, modelChosen: true });
    const b = pending('b', { folderAuto: false, pinned: true });
    const stored = parseLocalSessionState(
      JSON.parse(
        JSON.stringify({
          version: 1,
          pendingSessions: pendingRecordsToPersist([a, b], { [sessionKeyOf(a)]: 'text' }),
        }),
      ),
    );
    const restored = restorePendingSessions(stored.pendingSessions, agents).pending;
    expect(restored[0]).toMatchObject({ folderAuto: true, modelChosen: true });
    expect(restored[1].folderAuto).toBeUndefined();
    expect(restored[1].modelChosen).toBeUndefined();
  });

  it('treats the model of a record written before the flag existed as picked by hand', () => {
    const record = (request: object, extra: object = {}) => ({
      id: 'pending-a',
      agentId: 'agent-alpha',
      request,
      createdAt: 1,
      draft: 'text',
      pinned: false,
      ...extra,
    });
    const read = (raw: object) => parseLocalSessionState({ pendingSessions: [raw] }).pendingSessions[0];
    expect(read(record({ model: 'alpha-small', provider: 'provider-alpha' })).modelChosen).toBe(true);
    expect(read(record({})).modelChosen).toBeUndefined();
    expect(
      read(record({ model: 'alpha-small', provider: 'provider-alpha' }, { modelChosen: false })).modelChosen,
    ).toBeUndefined();
  });

  it('reads damaged content as an empty state', () => {
    for (const raw of [null, undefined, 'text', 42, [], { pendingSessions: 'nope' }]) {
      expect(parseLocalSessionState(raw)).toEqual({
        version: 1,
        pendingSessions: [],
        orphanedSessions: [],
        leftoverCleanupAgents: [],
        titleRecords: {},
      });
    }
  });

  it('keeps the naming records of sessions whose name is not final', () => {
    const stored = parseLocalSessionState({
      version: 1,
      titleRecords: {
        'agent-alpha:sess-1': { kind: 'first', phase: 'provisional', title: 'Fix the login page', prompt: 'fix the login page' },
        'not-a-key': { phase: 'provisional', title: 'Ignored' },
      },
    });
    expect(Object.keys(stored.titleRecords ?? {})).toEqual(['agent-alpha:sess-1']);
  });

  it('reads a new session saved without a reasoning effort as medium, and keeps a saved level', () => {
    const stored = parseLocalSessionState({
      pendingSessions: [
        { id: 'pending-a', agentId: 'agent-alpha', request: {}, createdAt: 1, draft: 'x', pinned: false },
        { id: 'pending-b', agentId: 'agent-alpha', request: {}, createdAt: 2, draft: 'x', pinned: false, reasoningEffort: '' },
        { id: 'pending-c', agentId: 'agent-alpha', request: {}, createdAt: 3, draft: 'x', pinned: false, reasoningEffort: 'low' },
        { id: 'pending-d', agentId: 'agent-alpha', request: {}, createdAt: 4, draft: 'x', pinned: false, reasoningEffort: 'none' },
        { id: 'pending-e', agentId: 'agent-alpha', request: {}, createdAt: 5, draft: 'x', pinned: false, reasoningEffort: 'default' },
      ],
    });
    const { pending: restored } = restorePendingSessions(stored.pendingSessions, agents);
    expect(restored.map((p) => resolveReasoningEffort(p.reasoningEffort))).toEqual([
      'medium',
      'medium',
      'low',
      'none',
      'medium',
    ]);
    // Nothing is written for a session that never had a level picked.
    expect('reasoningEffort' in stored.pendingSessions[0]).toBe(false);
  });

  it('keeps the usual reasoning effort level when it names a level', () => {
    expect(parseLocalSessionState({ usualReasoningEffort: 'xhigh' }).usualReasoningEffort).toBe('xhigh');
    for (const value of ['', 'extreme', 3, null]) {
      expect('usualReasoningEffort' in parseLocalSessionState({ usualReasoningEffort: value })).toBe(false);
    }
    expect('usualReasoningEffort' in parseLocalSessionState({ version: 1 })).toBe(false);
  });

  it('drops the per-session levels an earlier version kept here: the session reports its own', () => {
    const stored = parseLocalSessionState({ sessionEfforts: { 'agent-alpha:sess-1': 'high' } });
    expect('sessionEfforts' in stored).toBe(false);
  });

  it('drops malformed records and null request fields', () => {
    const stored = parseLocalSessionState({
      pendingSessions: [
        { id: 'pending-a', agentId: 'agent-alpha', request: { title: null, cwd: '/workspace/demo-app' }, draft: 'x' },
        { id: 'sess-real', agentId: 'agent-alpha', draft: 'not a pending id' },
        { agentId: 'agent-alpha' },
        null,
      ],
      orphanedSessions: [{ agentId: 'agent-alpha' }, { agentId: 'agent-alpha', sessionId: 'sess-1' }],
      leftoverCleanupAgents: ['agent-alpha', 7, ''],
    });
    expect(stored.pendingSessions).toEqual([
      { id: 'pending-a', agentId: 'agent-alpha', request: { cwd: '/workspace/demo-app' }, createdAt: 0, draft: 'x', pinned: false },
    ]);
    expect(stored.orphanedSessions).toEqual([{ agentId: 'agent-alpha', sessionId: 'sess-1' }]);
    expect(stored.leftoverCleanupAgents).toEqual(['agent-alpha']);
  });

  it('generates distinct ids with the pending prefix', () => {
    const a = newPendingSessionId(1000, () => 0.123456789);
    const b = newPendingSessionId(1000, () => 0.987654321);
    expect(a.startsWith('pending-')).toBe(true);
    expect(a).not.toBe(b);
  });
});

describe('selectLeftoverCandidates', () => {
  const ctx = { doneAgents: new Set<string>(), protectedKeys: new Set<string>() };

  it('shortlists untitled API sessions without messages', () => {
    const list = [remote('sess-1'), remote('sess-2', { source: null })];
    expect(selectLeftoverCandidates(list, ctx).map((s) => s.id)).toEqual(['sess-1', 'sess-2']);
  });

  it('never shortlists a session with messages, a title, a preview, a pin or a running turn', () => {
    const list = [
      remote('with-messages', { messageCount: 1 }),
      remote('titled', { title: 'Quarterly plan' }),
      remote('with-preview', { preview: 'Hello' }),
      remote('pinned', { pinned: true }),
      remote('archived', { archived: true }),
      remote('running', { status: 'running' }),
      remote('waiting', { status: 'needs_approval' }),
      remote('other-surface', { source: 'cli' }),
      remote('bot-room', { source: 'bot_room' }),
      remote('pending-x', { localOnly: true }),
      // Named by the gateway or shown under its first message: it has content.
      remote('named-by-gateway', { titleOrigin: 'gateway' }),
      remote('named-by-preview', { titleOrigin: 'preview' }),
    ];
    expect(selectLeftoverCandidates(list, ctx)).toEqual([]);
  });

  it('skips agents already cleaned and sessions in use', () => {
    const list = [remote('sess-1'), remote('sess-2'), remote('sess-3', { agentId: 'agent-beta' })];
    const picked = selectLeftoverCandidates(list, {
      doneAgents: new Set(['agent-beta']),
      protectedKeys: new Set(['agent-alpha:sess-2']),
    });
    expect(picked.map((s) => s.id)).toEqual(['sess-1']);
  });
});

describe('cleanupEmptySessions', () => {
  const ref = (sessionId: string, agentId = 'agent-alpha') => ({ agentId, sessionId });

  it('deletes a session only after its history was loaded and found empty', async () => {
    const deleteSession = vi.fn(async () => {});
    const result = await cleanupEmptySessions([ref('empty'), ref('has-messages')], {
      loadMessages: async (_agent, id) =>
        id === 'empty' ? { data: [] } : { data: [{ role: 'user', content: 'hi' }] },
      deleteSession,
    });
    expect(deleteSession).toHaveBeenCalledTimes(1);
    expect(deleteSession).toHaveBeenCalledWith('agent-alpha', 'empty');
    expect(result.removed).toEqual([ref('empty')]);
    expect(result.kept).toEqual([ref('has-messages')]);
    expect(result.unresolved).toEqual([]);
  });

  it('leaves a session alone when its history cannot be loaded', async () => {
    const deleteSession = vi.fn(async () => {});
    const result = await cleanupEmptySessions([ref('offline'), ref('empty', 'agent-beta')], {
      loadMessages: async (_agent, id) => {
        if (id === 'offline') throw new Error('HTTP request failed: connection refused');
        return { messages: [] };
      },
      deleteSession,
    });
    expect(deleteSession).toHaveBeenCalledTimes(1);
    expect(deleteSession).not.toHaveBeenCalledWith('agent-alpha', 'offline');
    expect(result.unresolved).toEqual([ref('offline')]);
    expect(result.removed).toEqual([ref('empty', 'agent-beta')]);
  });

  it('leaves a session alone when the answer has an unknown shape', async () => {
    const deleteSession = vi.fn(async () => {});
    const result = await cleanupEmptySessions([ref('odd')], {
      loadMessages: async () => ({ unexpected: true }),
      deleteSession,
    });
    expect(deleteSession).not.toHaveBeenCalled();
    expect(result.unresolved).toEqual([ref('odd')]);
  });

  it('reports a failed delete as unresolved without throwing', async () => {
    const result = await cleanupEmptySessions([ref('empty')], {
      loadMessages: async () => ({ data: [] }),
      deleteSession: async () => {
        throw new Error('HTTP request failed: timed out');
      },
    });
    expect(result.removed).toEqual([]);
    expect(result.unresolved).toEqual([ref('empty')]);
  });

  it('does not delete a session that came into use while its history was loading', async () => {
    const deleteSession = vi.fn(async () => {});
    const result = await cleanupEmptySessions([ref('now-selected')], {
      loadMessages: async () => ({ data: [] }),
      deleteSession,
      stillEligible: () => false,
    });
    expect(deleteSession).not.toHaveBeenCalled();
    expect(result.unresolved).toEqual([ref('now-selected')]);
  });

  it('counts a session the gateway no longer has as dealt with', async () => {
    const deleteSession = vi.fn(async () => {});
    const result = await cleanupEmptySessions([ref('gone')], {
      loadMessages: async () => {
        throw new Error('gateway returned HTTP 404: session not found');
      },
      deleteSession,
    });
    expect(deleteSession).not.toHaveBeenCalled();
    expect(result.removed).toEqual([ref('gone')]);
  });

  it('runs multiple sessions concurrently up to CLEANUP_CONCURRENCY', async () => {
    const refs = Array.from({ length: 15 }, (_, i) => ref(`sess-${i}`));
    let inFlight = 0;
    let peakInFlight = 0;
    const pendingLoads: Array<() => void> = [];
    const deleteSession = vi.fn(async () => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
    });

    const run = cleanupEmptySessions(refs, {
      loadMessages: async () => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise<void>((resolve) => pendingLoads.push(resolve));
        inFlight -= 1;
        return { data: [] };
      },
      deleteSession,
    });

    // Wait until the initial worker batch is in flight, then drain wave by wave.
    await Promise.resolve();
    expect(pendingLoads).toHaveLength(CLEANUP_CONCURRENCY);
    while (pendingLoads.length > 0) {
      const batch = pendingLoads.splice(0, pendingLoads.length);
      for (const release of batch) release();
      for (let i = 0; i < 6; i++) await Promise.resolve();
    }

    const result = await run;
    expect(peakInFlight).toBe(CLEANUP_CONCURRENCY);
    expect(peakInFlight).toBeGreaterThan(1);
    expect(deleteSession).toHaveBeenCalledTimes(15);
    expect(result.removed).toEqual(refs);
    expect(result.kept).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it('does not let one hung/failing session block healthy sessions on the same agent', async () => {
    const refs = Array.from({ length: 20 }, (_, i) => ref(`sess-${i}`));
    let rejectHung!: (err: Error) => void;
    const deleted: string[] = [];

    const run = cleanupEmptySessions(refs, {
      loadMessages: async (_agent, id) => {
        if (id === 'sess-0') {
          return await new Promise((_, reject) => {
            rejectHung = reject;
          });
        }
        await Promise.resolve();
        return { data: [] };
      },
      deleteSession: async (_agent, id) => {
        await Promise.resolve();
        deleted.push(id);
      },
    });

    // All 19 healthy sessions must finish deleting while sess-0 is still hung.
    for (let i = 0; i < 100 && deleted.length < 19; i++) {
      await Promise.resolve();
    }
    expect(deleted).toHaveLength(19);
    expect(deleted).not.toContain('sess-0');

    rejectHung(new Error('HTTP request failed: timed out'));
    const result = await run;
    expect(result.removed).toEqual(refs.slice(1));
    expect(result.unresolved).toEqual([refs[0]]);
    expect(result.kept).toEqual([]);
  });

  it('spreads active slots across agents so a hung agent cannot starve a healthy one', async () => {
    const slowRefs = Array.from({ length: 10 }, (_, i) => ref(`slow-${i}`, 'agent-slow'));
    const fastRefs = Array.from({ length: 10 }, (_, i) => ref(`fast-${i}`, 'agent-fast'));
    const slowRejects: Array<(err: Error) => void> = [];
    const deleted: string[] = [];

    const run = cleanupEmptySessions([...slowRefs, ...fastRefs], {
      loadMessages: async (agentId) => {
        if (agentId === 'agent-slow') {
          return await new Promise((_, reject) => {
            slowRejects.push(reject);
          });
        }
        await Promise.resolve();
        return { data: [] };
      },
      deleteSession: async (agentId, id) => {
        await Promise.resolve();
        deleted.push(`${agentId}:${id}`);
      },
    });

    // All 10 healthy agent-fast sessions finish while every agent-slow request is still hung.
    for (let i = 0; i < 100 && deleted.length < 10; i++) {
      await Promise.resolve();
    }
    expect(deleted).toHaveLength(10);
    expect(deleted.every((k) => k.startsWith('agent-fast:'))).toBe(true);

    // Drain all agent-slow requests with offline errors.
    while (slowRejects.length > 0) {
      const batch = slowRejects.splice(0, slowRejects.length);
      for (const rej of batch) rej(new Error('HTTP request failed: connection refused'));
      for (let i = 0; i < 6; i++) await Promise.resolve();
    }

    const result = await run;
    expect(result.removed).toEqual(fastRefs);
    expect(result.unresolved).toEqual(slowRefs);
    expect(
      agentsDoneAfterCleanup({
        agentIds: ['agent-slow', 'agent-fast'],
        previouslyDone: [],
        failedAgentIds: new Set(),
        unresolved: result.unresolved,
      }),
    ).toEqual(['agent-fast']);
  });

  it('preserves input order and leaves non-empty or ineligible sessions untouched when responses settle out of order', async () => {
    const refs = [
      ref('empty-first'),
      ref('non-empty'),
      ref('unknown-shape'),
      ref('gone-on-load'),
      ref('gone-on-delete'),
      ref('became-active'),
      ref('delete-fails'),
      ref('empty-last'),
    ];
    const resolvers = new Map<string, () => void>();
    const deleted: string[] = [];
    let activeEligible = true;

    const run = cleanupEmptySessions(refs, {
      loadMessages: async (_agent, id) => {
        await new Promise<void>((resolve) => resolvers.set(id, resolve));
        if (id === 'gone-on-load') throw new Error('gateway returned HTTP 404: not found');
        if (id === 'non-empty') return { data: [{ role: 'user', content: 'keep me' }] };
        if (id === 'unknown-shape') return { unexpected: true };
        return { data: [] };
      },
      stillEligible: (r) => (r.sessionId === 'became-active' ? activeEligible : true),
      deleteSession: async (_agent, id) => {
        deleted.push(id);
        if (id === 'gone-on-delete') throw new Error('gateway returned HTTP 404: already gone');
        if (id === 'delete-fails') throw new Error('gateway returned HTTP 500: boom');
      },
    });

    // Resolve in reverse order so later refs complete before earlier ones.
    let settled = 0;
    for (let round = 0; round < 20 && settled < refs.length; round++) {
      await Promise.resolve();
      const ready = [...resolvers.keys()].reverse();
      for (const id of ready) {
        if (id === 'became-active') activeEligible = false;
        const release = resolvers.get(id)!;
        resolvers.delete(id);
        settled += 1;
        release();
        for (let t = 0; t < 4; t++) await Promise.resolve();
      }
    }

    const result = await run;
    expect(deleted).not.toContain('non-empty');
    expect(deleted).not.toContain('unknown-shape');
    expect(deleted).not.toContain('gone-on-load');
    expect(deleted).not.toContain('became-active');
    expect(result.removed).toEqual([
      ref('empty-first'),
      ref('gone-on-load'),
      ref('gone-on-delete'),
      ref('empty-last'),
    ]);
    expect(result.kept).toEqual([ref('non-empty')]);
    expect(result.unresolved).toEqual([
      ref('unknown-shape'),
      ref('became-active'),
      ref('delete-fails'),
    ]);
  });

  it('handles empty input and isolated concurrent invocations', async () => {
    const loadMessages = vi.fn(async () => ({ data: [] }));
    const deleteSession = vi.fn(async () => {});
    expect(await cleanupEmptySessions([], { loadMessages, deleteSession })).toEqual({
      removed: [],
      kept: [],
      unresolved: [],
    });
    expect(loadMessages).not.toHaveBeenCalled();

    const refsA = Array.from({ length: 8 }, (_, i) => ref(`a-${i}`, 'agent-alpha'));
    const refsB = Array.from({ length: 8 }, (_, i) => ref(`b-${i}`, 'agent-beta'));
    const [resA, resB] = await Promise.all([
      cleanupEmptySessions(refsA, { loadMessages, deleteSession }),
      cleanupEmptySessions(refsB, { loadMessages, deleteSession }),
    ]);
    expect(resA.removed).toEqual(refsA);
    expect(resB.removed).toEqual(refsB);
    expect(deleteSession).toHaveBeenCalledTimes(16);
  });
});

describe('cleanup helpers', () => {
  it('counts messages in the known answer shapes only', () => {
    expect(countMessagesInResponse({ data: [] })).toBe(0);
    expect(countMessagesInResponse({ messages: [{}, {}] })).toBe(2);
    expect(countMessagesInResponse([{}])).toBe(1);
    expect(countMessagesInResponse(null)).toBeNull();
    expect(countMessagesInResponse({ data: 'nope' })).toBeNull();
  });

  it('recognises only a 404 as "gone"', () => {
    expect(isSessionGoneError(new Error('gateway returned HTTP 404: not found'))).toBe(true);
    expect(isSessionGoneError('gateway returned HTTP 500: boom')).toBe(false);
    expect(isSessionGoneError(new Error('HTTP request failed: connection refused'))).toBe(false);
  });

  it('marks an agent as cleaned only when its list loaded and nothing is unresolved', () => {
    const done = agentsDoneAfterCleanup({
      agentIds: ['agent-alpha', 'agent-beta', 'agent-gamma'],
      previouslyDone: ['agent-removed'],
      failedAgentIds: new Set(['agent-beta']),
      unresolved: [{ agentId: 'agent-gamma', sessionId: 'sess-1' }],
    });
    expect(done).toEqual(['agent-alpha']);
  });

  it('keeps an agent cleaned once it was, even if its host is offline later', () => {
    const done = agentsDoneAfterCleanup({
      agentIds: ['agent-alpha', 'agent-beta'],
      previouslyDone: ['agent-beta'],
      failedAgentIds: new Set(['agent-beta']),
      unresolved: [],
    });
    expect(done).toEqual(['agent-alpha', 'agent-beta']);
  });
});

describe('attachments of a draft', () => {
  const a = pending('pending-a');
  const key = sessionKeyOf(a);

  it('are stored with the draft, without upload state', () => {
    const uploading: ChatAttachment = { ...attachment, kind: 'file', status: 'uploading', progress: 0.4 };
    const records = pendingRecordsToPersist([a], {}, { [key]: [uploading] });
    expect(records).toHaveLength(1);
    expect(records[0].draft).toBe('');
    expect(records[0].attachments).toEqual([{ ...uploading, status: 'ready', progress: null }]);
  });

  it('keep a new session that holds nothing else alive across a restart', () => {
    const records = pendingRecordsToPersist([a], {}, { [key]: [attachment] });
    const stored = parseLocalSessionState(JSON.parse(JSON.stringify({ version: 1, pendingSessions: records })));
    const restored = restorePendingSessions(stored.pendingSessions, agents);
    expect(restored.pending.map((p) => p.id)).toEqual([a.id]);
    expect(restored.drafts).toEqual({});
    expect(restored.attachments[key]).toEqual([attachment]);
  });

  it('are left out of the record when there are none, and damaged ones are dropped', () => {
    const [record] = pendingRecordsToPersist([a], { [key]: 'text' });
    expect('attachments' in record).toBe(false);

    const stored = parseLocalSessionState({
      version: 1,
      pendingSessions: [{ ...record, attachments: [{ id: 'x' }, 'nonsense', { ...attachment, id: 'att-2' }] }],
    });
    expect(stored.pendingSessions[0].attachments?.map((c) => c.id)).toEqual(['att-2']);
  });
});
