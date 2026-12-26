import { describe, expect, it } from 'vitest';
import { applyRunStreamPayload, createInitialRunState } from './runs';
import {
  ACTIVE_RUN_LIST_FIELDS,
  deriveRunActivity,
  formatToolName,
  keepUnchanged,
  listedRun,
  overlayRunOnSession,
  resolveSessionIndicator,
  type ListedActiveRunField,
} from './sessionStatus';
import type { ActiveRunState, RunStreamPayload, SeenMarker, SessionSummary, TitleRecord } from './types';

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'session-1',
    title: 'Demo session',
    preview: '',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'Demo App',
    cwd: '/workspace/demo-app',
    gitBranch: null,
    model: 'model-a',
    provider: 'provider-a',
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
    messageCount: 2,
    ...overrides,
  };
}

function makeRun(): ActiveRunState {
  return createInitialRunState({
    runId: 'run-1',
    agentId: 'agent-alpha',
    sessionId: 'session-1',
    userText: 'Hello',
    nowMs: 1_000,
  });
}

let seq = 0;
function event(name: string, data: Record<string, unknown> = {}): RunStreamPayload {
  seq += 1;
  return {
    agentId: 'agent-alpha',
    runId: 'run-1',
    kind: 'frame',
    error: null,
    frame: { event: name, id: String(seq), data: '', json: { event: name, ...data } },
  };
}

function play(...events: RunStreamPayload[]): ActiveRunState {
  return events.reduce((run, payload) => applyRunStreamPayload(run, payload, 2_000), makeRun());
}

describe('deriveRunActivity', () => {
  it('is queued until the run starts', () => {
    expect(deriveRunActivity(makeRun())).toEqual({ activity: 'queued', tool: null });
    expect(deriveRunActivity(play(event('run.queued'))).activity).toBe('queued');
  });

  it('is thinking once started with nothing streamed, and while reasoning', () => {
    expect(deriveRunActivity(play(event('run.started'))).activity).toBe('thinking');
    expect(
      deriveRunActivity(play(event('run.started'), event('reasoning.available', { text: 'Hm' })))
        .activity,
    ).toBe('thinking');
  });

  it('is using a tool while a tool call is running, and names it', () => {
    const run = play(
      event('run.started'),
      event('message.delta', { delta: 'Let me look.' }),
      event('tool.started', { tool: 'terminal', tool_call_id: 'call-1' }),
    );
    expect(deriveRunActivity(run)).toEqual({ activity: 'tool', tool: 'terminal' });
  });

  it('names the most recently started tool when several are running', () => {
    const run = play(
      event('tool.started', { tool: 'terminal', tool_call_id: 'call-1' }),
      event('tool.started', { tool: 'read_file', tool_call_id: 'call-2' }),
    );
    expect(deriveRunActivity(run).tool).toBe('read_file');
  });

  it('goes back to thinking when the tool finishes', () => {
    const run = play(
      event('tool.started', { tool: 'terminal', tool_call_id: 'call-1' }),
      event('tool.completed', { tool: 'terminal', tool_call_id: 'call-1' }),
    );
    expect(deriveRunActivity(run).activity).toBe('thinking');
  });

  it('is writing while the most recent streamed part is reply text', () => {
    const run = play(
      event('run.started'),
      event('reasoning.available', { text: 'Plan' }),
      event('message.delta', { delta: 'Here is ' }),
      event('message.delta', { delta: 'the answer.' }),
    );
    expect(deriveRunActivity(run).activity).toBe('writing');
  });

  it('prefers a running tool over reply text streamed after it started', () => {
    const run = play(
      event('tool.started', { tool: 'subagent', tool_call_id: 'call-1' }),
      event('message.delta', { delta: 'Still working on it.' }),
    );
    expect(deriveRunActivity(run).activity).toBe('tool');
  });
});

describe('listedRun', () => {
  const pieces = (count: number, nowMs = 2_000) => {
    let run = play(event('run.started'), event('message.delta', { delta: 'Here ' }));
    for (let i = 0; i < count; i += 1) {
      run = applyRunStreamPayload(run, event('message.delta', { delta: 'more ' }), nowMs);
    }
    return listedRun(run);
  };

  it('stays the same while a reply is streamed, and moves with each second of it', () => {
    const first = pieces(0);
    expect(keepUnchanged(first, pieces(50, 2_999))).toBe(first);
    expect(keepUnchanged(first, pieces(50, 3_000))).toEqual({ ...first, activeAt: 3 });
  });

  it('changes with everything the list shows of a run', () => {
    const writing = pieces(1);
    for (const run of [
      play(event('run.started')),
      play(event('tool.started', { tool: 'terminal', tool_call_id: 'call-1' })),
      play(event('approval.request', { command: 'rm -rf build' })),
      play(event('clarify.request', { request_id: 'q1', question: 'Tea or coffee?' })),
      play(event('run.failed')),
      play(event('run.interrupted')),
      play(event('run.completed', { output: 'Done' })),
      { ...play(event('run.started'), event('message.delta', { delta: 'Hi' })), servedModel: 'model-b' },
      { ...play(event('run.started'), event('message.delta', { delta: 'Hi' })), servedProvider: 'provider-b' },
    ]) {
      const next = listedRun(run);
      expect(keepUnchanged(writing, next)).toBe(next);
    }
  });

  it('classifies every runtime field on ActiveRunState and changes for every listed field', () => {
    const base = play(event('run.started'));
    // Every runtime property initialized on ActiveRunState must appear in the exhaustive table.
    for (const key of Object.keys(base)) {
      expect(key in ACTIVE_RUN_LIST_FIELDS, `missing classification for ${key}`).toBe(true);
    }

    const approvalSample = play(event('approval.request', { command: 'rm -rf build' })).pendingApproval;
    const questionSample = play(event('clarify.request', { request_id: 'q1', question: 'Tea?' })).pendingQuestion;
    const toolSample = play(event('tool.started', { tool: 'terminal', tool_call_id: 'c1' })).toolCalls;

    // Compile-time exhaustive: promoting any ActiveRunState field to 'listed' requires a test here.
    const listedFieldCases: Record<ListedActiveRunField, () => ActiveRunState> = {
      status: () => ({ ...base, status: 'failed' }),
      toolCalls: () => ({ ...base, toolCalls: toolSample }),
      parts: () => ({ ...base, parts: [{ kind: 'text', id: 'p1', text: 'Hi' }] }),
      pendingApproval: () => ({ ...base, pendingApproval: approvalSample }),
      pendingQuestion: () => ({ ...base, pendingQuestion: questionSample }),
      servedModel: () => ({ ...base, servedModel: 'model-b' }),
      servedProvider: () => ({ ...base, servedProvider: 'provider-b' }),
      updatedAt: () => ({ ...base, updatedAt: base.updatedAt + 1_000 }),
    };

    const declaredListed = Object.entries(ACTIVE_RUN_LIST_FIELDS)
      .filter(([, kind]) => kind === 'listed')
      .map(([key]) => key)
      .sort();
    expect(Object.keys(listedFieldCases).sort()).toEqual(declaredListed);

    const before = listedRun(base);
    for (const [field, mutate] of Object.entries(listedFieldCases)) {
      const next = listedRun(mutate());
      expect(keepUnchanged(before, next), `listed field ${field} did not change ListedRun`).toBe(next);
    }

    // Changing every 'ignored' field leaves ListedRun identical under keepUnchanged.
    const ignoredChanged: ActiveRunState = {
      ...base,
      runId: 'run-2',
      agentId: 'agent-beta',
      sessionId: 'session-2',
      sessionKey: 'agent-beta:session-2',
      userText: 'Different prompt',
      attachments: [],
      sentText: 'Sent copy',
      sentImages: [],
      content: 'Streamed text chunk',
      interim: ['Interim'],
      reasoning: 'Chain of thought',
      queuedApprovals: approvalSample ? [approvalSample] : [],
      answerUnconfirmed: true,
      expiredApproval: approvalSample,
      origin: 'external',
      noticeKind: 'cron',
      noticeTitle: 'Notice',
      noticeText: 'Details',
      joined: true,
      steers: ['Steer'],
      pendingSteer: 'Pending steer',
      usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
      requestedModel: 'req-model',
      requestedProvider: 'req-provider',
      activeRoute: { route: 'computer_use', action: 'enter', model: 'm', provider: null, effort: null, reason: null },
      usedRoutes: [],
      error: 'Something failed',
      persisted: true,
      lastSeq: 99,
      liveSize: 4096,
      reconnectAttempts: 3,
      startedAt: 500,
      endedAt: 2_500,
      timing: { ...base.timing, generationMs: 500 },
    };
    expect(keepUnchanged(before, listedRun(ignoredChanged))).toBe(before);
  });
});

describe('App.svelte $state.raw immutability guards', () => {
  function findInPlaceMutations(source: string): string[] {
    const patterns: [string, RegExp][] = [
      ['sessions array mutator', /\bsessions\.(?:push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin)\s*\(/g],
      ['sessions length write', /\bsessions\.length\s*(?:[+\-*/%]?=(?!=)|\+\+|--)/g],
      ['sessions index/element write', /\bsessions\[[^\]]+\](?:\.[A-Za-z_$][\w$]*)?\s*(?:[+\-*/%]?=(?!=)|\+\+|--)/g],
      ['sessions delete', /\bdelete\s+sessions\[/g],
      ['record property write', /\b(?:titleRecords|seenMarkers)\[[^\]]+\](?:\.[A-Za-z_$][\w$]*)?\s*(?:[+\-*/%]?=(?!=)|\+\+|--)/g],
      ['record delete', /\bdelete\s+(?:titleRecords|seenMarkers)\[/g],
      ['Object.assign in-place', /\bObject\.assign\s*\(\s*(?:sessions|titleRecords|seenMarkers)\b/g],
    ];
    const hits: string[] = [];
    for (const [label, re] of patterns) {
      for (const match of source.matchAll(re)) hits.push(`${label}: ${match[0]}`);
    }
    return hits;
  }

  it('declares sessions, titleRecords, and seenMarkers as readonly $state.raw with zero in-place mutations', async () => {
    const fsModuleId = 'node:fs';
    const fs = (await import(/* @vite-ignore */ fsModuleId)) as {
      readFileSync: (path: URL, encoding: 'utf8') => string;
    };
    const appSource = fs.readFileSync(new URL('../App.svelte', import.meta.url), 'utf8');
    expect(appSource).toContain('let sessions = $state.raw<readonly Readonly<SessionSummary>[]>([])');
    expect(appSource).toContain('let titleRecords = $state.raw<Readonly<Record<string, Readonly<TitleRecord>>>>({})');
    expect(appSource).toContain('let seenMarkers = $state.raw<Readonly<Record<string, Readonly<SeenMarker>>>>({})');
    expect(findInPlaceMutations(appSource)).toEqual([]);

    // Self-check: the static detector catches every forbidden in-place mutation shape.
    for (const sample of [
      'sessions.push(item)',
      'sessions.splice(0, 1)',
      'sessions[0] = item',
      'sessions[0].title = "x"',
      'sessions.length = 0',
      'titleRecords[key] = rec',
      'delete titleRecords[key]',
      'seenMarkers[key].messageCount = 2',
      'delete seenMarkers[key]',
      'Object.assign(seenMarkers, next)',
    ]) {
      expect(findInPlaceMutations(sample).length, `detector missed: ${sample}`).toBeGreaterThan(0);
    }
  });

  it('rejects in-place mutations on the readonly $state.raw types at compile time', () => {
    const sessions: readonly Readonly<SessionSummary>[] = [makeSession()];
    const titleRecords: Readonly<Record<string, Readonly<TitleRecord>>> = {
      'a:1': { phase: 'settled', title: 'Demo' },
    };
    const seenMarkers: Readonly<Record<string, Readonly<SeenMarker>>> = {
      'a:1': { updatedAt: 1, messageCount: 2 },
    };
    // Never executed; checked by `pnpm run check` (`svelte-check` / TypeScript).
    if (false) {
      // @ts-expect-error sessions is readonly
      sessions.push(makeSession());
      // @ts-expect-error sessions elements cannot be reassigned
      sessions[0] = makeSession();
      // @ts-expect-error session properties are readonly
      sessions[0].title = 'Mutated';
      // @ts-expect-error titleRecords is readonly
      titleRecords['a:2'] = { phase: 'settled', title: 'New' };
      // @ts-expect-error titleRecords entries cannot be deleted in place
      delete titleRecords['a:1'];
      // @ts-expect-error seenMarkers is readonly
      seenMarkers['a:2'] = { updatedAt: 2, messageCount: 3 };
      // @ts-expect-error seenMarkers entries cannot be mutated in place
      seenMarkers['a:1'].messageCount = 9;
      // @ts-expect-error seenMarkers entries cannot be deleted in place
      delete seenMarkers['a:1'];
    }
    expect(sessions.length).toBe(1);
    expect(titleRecords['a:1']?.phase).toBe('settled');
    expect(seenMarkers['a:1']?.messageCount).toBe(2);
  });
});

describe('keepUnchanged', () => {
  it('keeps the earlier object only when every value is the same', () => {
    const before = { title: 'One', unread: true };
    expect(keepUnchanged(before, { title: 'One', unread: true })).toBe(before);
    expect(keepUnchanged(before, { title: 'Two', unread: true })).toEqual({ title: 'Two', unread: true });
    expect(keepUnchanged<object>(before, { title: 'One' })).toEqual({ title: 'One' });
    // As many fields, but not the same ones.
    expect(keepUnchanged<object>(before, { title: 'One', pinned: undefined })).not.toBe(before);
    expect(keepUnchanged(undefined, before)).toBe(before);
  });
});

describe('overlayRunOnSession', () => {
  const overlay = (session: SessionSummary, run: ActiveRunState) =>
    overlayRunOnSession(session, listedRun(run));

  it('moves the last activity with an unfinished run, never back', () => {
    const run = play(event('run.started'));
    expect(overlay(makeSession({ updatedAt: 1 }), run).updatedAt).toBe(2);
    expect(overlay(makeSession({ updatedAt: 90 }), run).updatedAt).toBe(90);
    const ended = play(event('run.completed', { output: 'Done' }));
    expect(overlay(makeSession({ updatedAt: 1 }), ended).updatedAt).toBe(1);
  });

  it('returns the same session object when there is no run', () => {
    const session = makeSession();
    expect(overlayRunOnSession(session, undefined)).toBe(session);
    expect(overlayRunOnSession(session, null)).toBe(session);
  });

  it('marks a queued or running run as running with its activity', () => {
    const queued = overlay(makeSession(), makeRun());
    expect(queued.status).toBe('running');
    expect(queued.activity).toBe('queued');

    const tool = overlay(
      makeSession(),
      play(event('tool.started', { tool: 'terminal', tool_call_id: 'call-1' })),
    );
    expect(tool.status).toBe('running');
    expect(tool.activity).toBe('tool');
    expect(tool.activityTool).toBe('terminal');
  });

  it('marks a run waiting for approval', () => {
    const run = play(event('approval.request', { command: 'rm -rf build' }));
    const session = overlay(makeSession(), run);
    expect(session.status).toBe('needs_approval');
    expect(session.activity).toBeUndefined();
  });

  it('marks a run whose agent asked a question as waiting for the answer', () => {
    const asked = play(event('clarify.request', { request_id: 'q1', question: 'Tea or coffee?' }));
    const session = overlay(makeSession(), asked);
    expect(session).toMatchObject({ status: 'needs_approval', awaiting: 'answer' });
    expect(resolveSessionIndicator(session)).toEqual({
      symbol: 'approval',
      label: 'Waiting for your answer',
      sweep: false,
    });
    // An approval keeps its own words, and a finished turn waits for nothing.
    expect(overlay(makeSession(), play(event('approval.request', { command: 'rm -rf build' }))).awaiting).toBeUndefined();
    const ended = play(
      event('clarify.request', { request_id: 'q1', question: 'Tea or coffee?' }),
      event('run.completed', { output: 'Tea.' }),
    );
    expect(overlay(makeSession(), ended).status).not.toBe('needs_approval');
  });

  it('marks failed and interrupted runs as errors and says which', () => {
    expect(overlay(makeSession(), play(event('run.failed')))).toMatchObject({
      status: 'error',
      failure: 'failed',
    });
    expect(overlay(makeSession(), play(event('run.interrupted')))).toMatchObject({
      status: 'error',
      failure: 'interrupted',
    });
  });

  it('keeps the gateway status once the run completed, and shows the served model', () => {
    const run = play(
      event('run.completed', { output: 'Done', runtime: { model: 'model-b', provider: 'provider-b' } }),
    );
    const session = overlay(makeSession(), run);
    expect(session.status).toBe('idle');
    expect(session.model).toBe('model-b');
    expect(session.provider).toBe('provider-b');
  });
});

describe('resolveSessionIndicator', () => {
  const indicator = (overrides: Partial<SessionSummary>) =>
    resolveSessionIndicator(makeSession(overrides));

  it('maps every state to its symbol and words', () => {
    expect(indicator({ status: 'needs_approval' })).toEqual({
      symbol: 'approval',
      label: 'Waiting for approval',
      sweep: false,
    });
    expect(indicator({ status: 'error', failure: 'failed' })).toMatchObject({
      symbol: 'failed',
      label: 'Failed',
    });
    expect(indicator({ status: 'error', failure: 'interrupted' })).toMatchObject({
      symbol: 'failed',
      label: 'Connection lost',
    });
    expect(indicator({ status: 'running', activity: 'queued' })).toEqual({
      symbol: 'queued',
      label: 'Queued',
      sweep: false,
    });
    expect(indicator({ status: 'running', activity: 'thinking' })).toEqual({
      symbol: 'thinking',
      label: 'Thinking',
      sweep: true,
    });
    expect(indicator({ status: 'running', activity: 'tool', activityTool: 'terminal' })).toEqual({
      symbol: 'tool',
      label: 'Using terminal',
      sweep: true,
    });
    expect(indicator({ status: 'running', activity: 'writing' })).toEqual({
      symbol: 'writing',
      label: 'Writing',
      sweep: true,
    });
    expect(indicator({ unread: true })).toEqual({ symbol: 'unread', label: 'Unread', sweep: false });
    expect(indicator({})).toEqual({ symbol: 'read', label: null, sweep: false });
    expect(indicator({ archived: true })).toMatchObject({ symbol: 'archived', label: 'Archived' });
    expect(indicator({ status: 'archived' })).toMatchObject({ symbol: 'archived' });
  });

  it('shows thinking for a session the gateway reports as running with no live run', () => {
    expect(indicator({ status: 'running' })).toMatchObject({ symbol: 'thinking', sweep: true });
  });

  it('reports a failure of unknown kind as Failed', () => {
    expect(indicator({ status: 'error' }).label).toBe('Failed');
  });

  it('falls back to "Using a tool" when the tool has no usable name', () => {
    expect(indicator({ status: 'running', activity: 'tool' }).label).toBe('Using a tool');
    expect(indicator({ status: 'running', activity: 'tool', activityTool: 'tool' }).label).toBe(
      'Using a tool',
    );
  });

  it('lets the more urgent state win when several apply', () => {
    expect(indicator({ status: 'needs_approval', unread: true, archived: true }).symbol).toBe(
      'approval',
    );
    expect(indicator({ status: 'error', unread: true }).symbol).toBe('failed');
    expect(indicator({ status: 'running', activity: 'writing', unread: true }).symbol).toBe(
      'writing',
    );
    expect(indicator({ unread: true, archived: true }).symbol).toBe('unread');
  });
});

describe('formatToolName', () => {
  it('turns identifiers into words', () => {
    expect(formatToolName('read_file')).toBe('read file');
    expect(formatToolName('web-search')).toBe('web search');
    expect(formatToolName('  ')).toBeNull();
    expect(formatToolName(null)).toBeNull();
  });
});
