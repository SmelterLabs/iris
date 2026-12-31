import { describe, expect, it } from 'vitest';
import type { SubagentState } from './subagents';
import {
  buildSubagentStream,
  groupSubagentSteps,
  isNearStreamEnd,
  mergeTranscriptPages,
  STREAM_FOLLOW_SLACK,
  transcriptRowsLeftBehind,
  type SubagentStreamStep,
} from './subagentStream';
import type { PersistedMessage } from './types';

const NOW = 1_800_000_000_000;

function worker(overrides: Partial<SubagentState> = {}): SubagentState {
  return {
    subagentId: 'sub-a',
    depth: 0,
    goal: 'Audit the reconnect logic',
    status: 'running',
    live: true,
    acceptingSteer: true,
    toolCount: 0,
    recentTools: [],
    filesRead: [],
    filesWritten: [],
    startedAt: NOW - 8000,
    updatedAt: NOW,
    ...overrides,
  };
}

const stored: PersistedMessage[] = [
  { id: 1, role: 'user', content: 'Audit the reconnect logic in /workspace/demo-app', timestamp: 100 },
  {
    id: 2,
    role: 'assistant',
    content: '',
    reasoning: 'Start with the transport module.',
    timestamp: 101,
    tool_calls: [
      { id: 'call-1', function: { name: 'read_file', arguments: '{"path":"src/transport.ts"}' } },
    ],
  },
  { id: 3, role: 'tool', tool_call_id: 'call-1', content: '{"output":"42 lines"}', timestamp: 103 },
  { id: 4, role: 'assistant', content: '**Done.** The backoff is capped.', timestamp: 105 },
];

describe('buildSubagentStream', () => {
  it('reads the task, reasoning, steps and answer of a finished worker from its transcript', () => {
    const view = buildSubagentStream(
      worker({ status: 'completed', live: false, toolCount: 1, summary: 'Short summary' }),
      stored,
    );
    expect(view.task).toBe('Audit the reconnect logic in /workspace/demo-app');
    expect(view.reasoning).toBe('Start with the transport module.');
    expect(view.output).toBe('**Done.** The backoff is capped.');
    expect(view.steps).toHaveLength(1);
    expect(view.steps[0]).toMatchObject({ name: 'read_file', state: 'done', durationSec: 2 });
    expect(view.steps[0].args).toContain('src/transport.ts');
    expect(view.steps[0].result).toContain('42 lines');
  });

  it('falls back to the roster row when there is no transcript', () => {
    const view = buildSubagentStream(
      worker({
        toolCount: 2,
        lastThinking: 'Checking the retry cap',
        recentTools: [
          { tool: 'read_file', preview: 'src/transport.ts', at: NOW - 4000 },
          { tool: 'search_files', preview: 'backoff\n  cap', at: NOW - 1000 },
        ],
      }),
      null,
    );
    expect(view.task).toBe('Audit the reconnect logic');
    expect(view.reasoning).toBe('Checking the retry cap');
    expect(view.output).toBe('');
    expect(view.steps.map((step) => [step.name, step.state, step.summary])).toEqual([
      ['read_file', 'done', 'src/transport.ts'],
      ['search_files', 'running', 'backoff cap'],
    ]);
  });

  it('adds the steps a running worker has made since the transcript was read', () => {
    const view = buildSubagentStream(
      worker({
        toolCount: 2,
        recentTools: [
          { tool: 'read_file', preview: 'src/transport.ts', at: NOW - 4000 },
          { tool: 'terminal', preview: 'pnpm test', at: NOW - 500 },
        ],
      }),
      stored.slice(0, 3),
    );
    expect(view.steps.map((step) => [step.name, step.state])).toEqual([
      ['read_file', 'done'],
      ['terminal', 'running'],
    ]);
    // No answer is shown while the worker runs.
    expect(view.output).toBe('');
  });

  it('shows a stored call without a result as running only while its worker runs', () => {
    const open = stored.slice(0, 2);
    expect(buildSubagentStream(worker({ toolCount: 1 }), open).steps[0].state).toBe('running');
    expect(
      buildSubagentStream(worker({ status: 'interrupted', live: false, toolCount: 1 }), open).steps[0]
        .state,
    ).toBe('unknown');
  });

  it('gives every step its own id when a call id is used again in a later turn', () => {
    const again: PersistedMessage[] = [
      ...stored,
      { id: 5, role: 'user', content: 'Check the cap as well', timestamp: 110 },
      {
        id: 6,
        role: 'assistant',
        content: '',
        timestamp: 111,
        tool_calls: [
          { id: 'call-1', function: { name: 'search_files', arguments: '{"pattern":"cap"}' } },
        ],
      },
      { id: 7, role: 'tool', tool_call_id: 'call-1', content: '{"output":"2 matches"}', timestamp: 112 },
    ];
    const view = buildSubagentStream(worker({ status: 'completed', live: false, toolCount: 2 }), again);
    expect(view.steps.map((step) => step.name)).toEqual(['read_file', 'search_files']);
    expect(new Set(view.steps.map((step) => step.id)).size).toBe(2);
  });

  it('shows the summary of a finished worker whose transcript has no answer', () => {
    const view = buildSubagentStream(
      worker({ status: 'completed', live: false, summary: ' Verification is the constraint. ' }),
      null,
    );
    expect(view.output).toBe('Verification is the constraint.');
    expect(view.steps).toEqual([]);
    expect(view.turns).toHaveLength(1);
    expect(view.turns[0].output).toBe('Verification is the constraint.');
  });

  it('preserves multi-turn follow-ups, steers, and earlier replies in chronological turn order', () => {
    const multi: PersistedMessage[] = [
      { id: 1, role: 'user', content: 'Audit the reconnect logic', timestamp: 100 },
      {
        id: 2,
        role: 'assistant',
        content: '',
        reasoning: 'Check transport backoff first.',
        timestamp: 101,
        tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '{"path":"src/transport.ts"}' } }],
      },
      { id: 3, role: 'tool', tool_call_id: 'c1', content: 'ok', timestamp: 102 },
      { id: 4, role: 'user', display_kind: 'steer', content: 'Also check jitter', timestamp: 103 },
      {
        id: 5,
        role: 'assistant',
        content: '',
        timestamp: 104,
        tool_calls: [{ id: 'c2', function: { name: 'search_files', arguments: '{"pattern":"jitter"}' } }],
      },
      { id: 6, role: 'tool', tool_call_id: 'c2', content: '1 match', timestamp: 105 },
      { id: 7, role: 'assistant', content: 'Backoff is capped. Should I inspect retry timers too?', timestamp: 106 },
      { id: 8, role: 'user', content: 'Yes, inspect retry timers as well.', timestamp: 200 },
      {
        id: 9,
        role: 'assistant',
        content: '',
        reasoning: 'Inspecting timer cleanup paths.',
        timestamp: 201,
        tool_calls: [{ id: 'c3', function: { name: 'read_file', arguments: '{"path":"src/timers.ts"}' } }],
      },
      { id: 10, role: 'tool', tool_call_id: 'c3', content: 'clean', timestamp: 203 },
      { id: 11, role: 'assistant', content: 'Retry timers clean up cleanly on unmount.', timestamp: 205 },
    ];

    const finished = buildSubagentStream(
      worker({ status: 'completed', live: false, toolCount: 3 }),
      multi,
    );
    expect(finished.task).toBe('Audit the reconnect logic');
    expect(finished.output).toBe('Retry timers clean up cleanly on unmount.');
    expect(finished.steps.map((s) => s.name)).toEqual(['read_file', 'search_files', 'read_file']);
    expect(finished.turns).toHaveLength(3);
    expect(finished.turns[0]).toMatchObject({
      initial: true,
      steer: false,
      prompt: 'Audit the reconnect logic',
      reasoning: 'Check transport backoff first.',
      output: '',
    });
    expect(finished.turns[0].steps.map((s) => s.name)).toEqual(['read_file']);
    expect(finished.turns[1]).toMatchObject({
      initial: false,
      steer: true,
      prompt: 'Also check jitter',
      output: 'Backoff is capped. Should I inspect retry timers too?',
    });
    expect(finished.turns[1].steps.map((s) => s.name)).toEqual(['search_files']);
    expect(finished.turns[2]).toMatchObject({
      initial: false,
      steer: false,
      prompt: 'Yes, inspect retry timers as well.',
      reasoning: 'Inspecting timer cleanup paths.',
      output: 'Retry timers clean up cleanly on unmount.',
    });
    expect(finished.turns[2].steps.map((s) => s.name)).toEqual(['read_file']);

    // While the continued turn is actively running, earlier replies stay readable and live steps land on the latest turn.
    const activeContinued = buildSubagentStream(
      worker({
        status: 'running',
        live: true,
        toolCount: 4,
        lastThinking: 'Checking edge cases',
        recentTools: [
          { tool: 'read_file', preview: 'src/timers.ts', at: NOW - 2000 },
          { tool: 'terminal', preview: 'pnpm test', at: NOW - 500 },
        ],
      }),
      multi.slice(0, 10),
    );
    expect(activeContinued.output).toBe('');
    expect(activeContinued.turns[1].output).toBe('Backoff is capped. Should I inspect retry timers too?');
    expect(activeContinued.turns[2].output).toBe('');
    expect(activeContinued.turns[2].reasoning).toBe('Checking edge cases');
    expect(activeContinued.turns[2].steps.map((s) => [s.name, s.state])).toEqual([
      ['read_file', 'done'],
      ['terminal', 'running'],
    ]);
  });

  it('keeps worker.goal as the assigned task when a partial page starts on a follow-up message', () => {
    const partialPage: PersistedMessage[] = [
      { id: 201, role: 'user', content: 'Yes, inspect retry timers as well.', timestamp: 200 },
      {
        id: 202,
        role: 'assistant',
        content: '',
        timestamp: 201,
        tool_calls: [{ id: 'c3', function: { name: 'read_file', arguments: '{"path":"src/timers.ts"}' } }],
      },
      { id: 203, role: 'tool', tool_call_id: 'c3', content: 'clean', timestamp: 203 },
      { id: 204, role: 'assistant', content: 'Retry timers clean up cleanly on unmount.', timestamp: 205 },
    ];
    const view = buildSubagentStream(
      worker({ status: 'completed', live: false, toolCount: 24 }),
      partialPage,
      { complete: false },
    );
    expect(view.task).toBe('Audit the reconnect logic');
    expect(view.output).toBe('Retry timers clean up cleanly on unmount.');
    expect(view.turns).toHaveLength(2);
    expect(view.turns[0]).toMatchObject({
      initial: true,
      steer: false,
      prompt: 'Audit the reconnect logic',
      steps: [],
      output: '',
    });
    expect(view.turns[1]).toMatchObject({
      initial: false,
      steer: false,
      prompt: 'Yes, inspect retry timers as well.',
      output: 'Retry timers clean up cleanly on unmount.',
    });
    expect(view.turns[1].steps.map((s) => s.name)).toEqual(['read_file']);
  });
});

describe('buildSubagentStream: what spins', () => {
  const call = (id: string, name: string, path = 'src/a.ts') => ({
    id,
    function: { name, arguments: JSON.stringify({ path }) },
  });
  const states = (view: { steps: SubagentStreamStep[] }) => view.steps.map((step) => [step.name, step.state]);

  it('spins the newest live step, not a stored call the transcript still shows unanswered', () => {
    // The transcript was read while `read_file` was out; the live events have moved on since.
    const view = buildSubagentStream(
      worker({
        toolCount: 2,
        recentTools: [
          { tool: 'read_file', preview: 'src/transport.ts', at: NOW - 4000 },
          { tool: 'terminal', preview: 'pnpm test', at: NOW - 500 },
        ],
      }),
      stored.slice(0, 2),
    );
    expect(states(view)).toEqual([
      // Overtaken, so it has finished; its result comes with the next read.
      ['read_file', 'done'],
      ['terminal', 'running'],
    ]);
    expect(view.steps.filter((step) => step.state === 'running')).toHaveLength(1);
    expect(view.steps[0]).toMatchObject({ durationSec: null, result: null });
  });

  it('spins a stored unanswered call while no live step is newer than it', () => {
    const view = buildSubagentStream(
      worker({ toolCount: 1, recentTools: [{ tool: 'read_file', preview: 'src/transport.ts', at: NOW - 4000 }] }),
      stored.slice(0, 2),
    );
    expect(states(view)).toEqual([['read_file', 'running']]);
  });

  it('spins every call of the newest message that is still out, and none an earlier message left behind', () => {
    const messages: PersistedMessage[] = [
      stored[0],
      { id: 2, role: 'assistant', content: '', timestamp: 101, tool_calls: [call('lost', 'terminal')] },
      {
        id: 3,
        role: 'assistant',
        content: '',
        timestamp: 102,
        tool_calls: [call('a', 'read_file'), call('b', 'search_files')],
      },
    ];
    expect(states(buildSubagentStream(worker({ toolCount: 3 }), messages))).toEqual([
      ['terminal', 'unknown'],
      ['read_file', 'running'],
      ['search_files', 'running'],
    ]);
    // Once the worker has ended nothing is in flight.
    expect(
      states(buildSubagentStream(worker({ status: 'failed', live: false, toolCount: 3 }), messages)).map(
        ([, state]) => state,
      ),
    ).toEqual(['unknown', 'unknown', 'unknown']);
  });
});

describe('buildSubagentStream: live steps by identity', () => {
  const reads = (count: number, from = 1): PersistedMessage[] => {
    const out: PersistedMessage[] = [];
    for (let i = from; i < from + count; i += 1) {
      out.push({
        id: i * 10,
        role: 'assistant',
        content: '',
        timestamp: 100 + i * 2,
        tool_calls: [{ id: `call-${i}`, function: { name: 'read_file', arguments: `{"path":"src/file-${i}.ts"}` } }],
      });
      out.push({ id: i * 10 + 1, role: 'tool', tool_call_id: `call-${i}`, content: 'ok', timestamp: 101 + i * 2 });
    }
    return out;
  };
  const liveRead = (i: number) => ({ tool: 'read_file', preview: `src/file-${i}.ts`, at: NOW - 60_000 + i * 1000 });

  it('adds nothing twice when the transcript is only the newest page of a long run', () => {
    // 300 steps were made; the page holds steps 291-300 and the live list its last 30.
    const view = buildSubagentStream(
      worker({ toolCount: 300, recentTools: Array.from({ length: 30 }, (_, k) => liveRead(271 + k)) }),
      reads(10, 291),
      { complete: false },
    );
    expect(view.steps).toHaveLength(10);
    expect(view.steps.every((step) => step.id.startsWith('t:'))).toBe(true);
  });

  it('finds the steps the transcript is behind by, among calls of one tool, from what they were for', () => {
    const view = buildSubagentStream(
      worker({ toolCount: 300, recentTools: Array.from({ length: 30 }, (_, k) => liveRead(273 + k)) }),
      reads(10, 291),
      { complete: false },
    );
    // Steps 301 and 302 are new; 291-300 are the stored ones, each once.
    expect(view.steps.map((step) => step.summary)).toEqual([
      ...Array.from({ length: 10 }, (_, k) => `src/file-${291 + k}.ts`),
      'src/file-301.ts',
      'src/file-302.ts',
    ]);
    expect(view.steps.slice(-2).map((step) => step.state)).toEqual(['done', 'running']);
  });

  it('counts against a whole transcript when the calls cannot be told apart', () => {
    const same = (at: number) => ({ tool: 'terminal', preview: '', at });
    const messages: PersistedMessage[] = [
      stored[0],
      { id: 2, role: 'assistant', content: '', timestamp: 101, tool_calls: [{ id: 'c1', function: { name: 'terminal', arguments: '' } }] },
      { id: 3, role: 'tool', tool_call_id: 'c1', content: 'ok', timestamp: 102 },
    ];
    const view = buildSubagentStream(
      worker({ toolCount: 3, recentTools: [same(NOW - 3000), same(NOW - 2000), same(NOW - 1000)] }),
      messages,
    );
    expect(view.steps.map((step) => step.state)).toEqual(['done', 'done', 'running']);
  });

  it('leaves out a result whose call is on the page before, until that page is read', () => {
    const page = reads(3, 5).slice(1);
    expect(page[0].role).toBe('tool');
    const done = worker({ status: 'completed', live: false, toolCount: 7 });
    expect(buildSubagentStream(done, page, { complete: false }).steps.map((step) => step.name)).toEqual([
      'read_file',
      'read_file',
    ]);
    // In a whole transcript such a row is all there is of the step, and it is shown.
    expect(buildSubagentStream(done, page).steps).toHaveLength(3);
  });

  it('adds nothing when the transcript is ahead of the live list', () => {
    const view = buildSubagentStream(
      worker({ toolCount: 2, recentTools: [liveRead(1), liveRead(2)] }),
      [stored[0], ...reads(4)],
    );
    expect(view.steps.map((step) => step.summary)).toEqual([1, 2, 3, 4].map((i) => `src/file-${i}.ts`));
  });

  it('keeps the id of a live step as more steps arrive, and hands it to the stored step that replaces it', () => {
    const first = { tool: 'terminal', preview: 'pnpm test', at: NOW - 3000 };
    const second = { tool: 'search_files', preview: 'backoff', at: NOW - 1000 };
    const one = buildSubagentStream(worker({ toolCount: 2, recentTools: [liveRead(1), first] }), reads(1));
    const two = buildSubagentStream(worker({ toolCount: 3, recentTools: [liveRead(1), first, second] }), reads(1));
    const liveId = one.steps[1].id;
    expect(liveId).toBe(`l:${first.at}:terminal`);
    // Not a position in the list: another step after it changes nothing.
    expect(two.steps[1].id).toBe(liveId);
    expect(two.steps[2].id).toBe(`l:${second.at}:search_files`);
    expect(new Set(two.steps.map((step) => step.id)).size).toBe(3);

    // The transcript catches up with `terminal`: one row, under its stored id, that remembers the live one.
    const caughtUp = buildSubagentStream(worker({ toolCount: 3, recentTools: [liveRead(1), first, second] }), [
      ...reads(1),
      { id: 90, role: 'assistant', content: '', timestamp: 110, tool_calls: [{ id: 'call-t', function: { name: 'terminal', arguments: '{"command":"pnpm test"}' } }] },
      { id: 91, role: 'tool', tool_call_id: 'call-t', content: 'passed', timestamp: 114 },
    ]);
    expect(caughtUp.steps.map((step) => step.name)).toEqual(['read_file', 'terminal', 'search_files']);
    expect(caughtUp.steps[1]).toMatchObject({ id: 't:call-t', liveId, state: 'done', durationSec: 4 });
    expect(caughtUp.steps[2].state).toBe('running');
  });

  it('gives two live steps of one tool reported in the same instant different ids', () => {
    const at = NOW - 1000;
    const view = buildSubagentStream(
      worker({ toolCount: 2, recentTools: [{ tool: 'read_file', preview: 'a', at }, { tool: 'read_file', preview: 'b', at }] }),
      null,
    );
    expect(new Set(view.steps.map((step) => step.id)).size).toBe(2);
  });
});

describe('buildSubagentStream: the returned output', () => {
  it('is the reply that closes the newest page, not a remark made on the way', () => {
    const messages: PersistedMessage[] = [
      // The newest page of a long run: it starts in the middle, without the task.
      { id: 40, role: 'assistant', content: 'Let me check the cap first.', timestamp: 200, tool_calls: [{ id: 'c9', function: { name: 'read_file', arguments: '{"path":"src/cap.ts"}' } }] },
      { id: 41, role: 'tool', tool_call_id: 'c9', content: 'ok', timestamp: 201 },
      { id: 42, role: 'assistant', content: 'The cap holds. **Done.**', timestamp: 203 },
    ];
    const view = buildSubagentStream(
      worker({ status: 'completed', live: false, toolCount: 9, summary: 'Short summary' }),
      messages,
      { complete: false },
    );
    expect(view.output).toBe('The cap holds. **Done.**');
    // The task is not on the page: the roster's goal stands in.
    expect(view.task).toBe('Audit the reconnect logic');
  });

  it('prefers what the worker returned over a remark that was followed by more tool calls', () => {
    const messages: PersistedMessage[] = [
      stored[0],
      { id: 2, role: 'assistant', content: 'Let me check the cap first.', timestamp: 101, tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '{}' } }] },
      { id: 3, role: 'tool', tool_call_id: 'c1', content: 'ok', timestamp: 102 },
    ];
    const done = { status: 'interrupted', live: false, toolCount: 1 } as const;
    expect(buildSubagentStream(worker({ ...done, summary: 'Stopped before the answer.' }), messages).output).toBe(
      'Stopped before the answer.',
    );
    // With nothing returned, the remark is still better than nothing.
    expect(buildSubagentStream(worker(done), messages).output).toBe('Let me check the cap first.');
  });
});

describe('groupSubagentSteps', () => {
  const step = (index: number, name: string, state: SubagentStreamStep['state'] = 'done'): SubagentStreamStep => ({
    id: `t:${index}`,
    name,
    summary: '',
    state,
    durationSec: 1,
    args: null,
    result: null,
  });
  const run = (names: string[]) => names.map((name, index) => step(index, name));

  it('folds the older finished steps into one line and keeps the newest three in view', () => {
    const names = [...Array(11).fill('read_file'), ...Array(7).fill('search_files'), 'terminal', 'read_file', 'patch'];
    const groups = groupSubagentSteps(run(names));
    expect(groups.summary).toBe('18 completed steps (11 read_file, 7 search_files)');
    expect(groups.folded).toHaveLength(18);
    expect(groups.shown.map((s) => s.name)).toEqual(['terminal', 'read_file', 'patch']);
    expect(groups.failed).toBe(0);
  });

  it('keeps every step in flight in view beside the newest finished ones', () => {
    const steps = [...run(['a', 'b', 'c', 'd', 'e', 'f']), step(6, 'terminal', 'running'), step(7, 'read_file', 'running')];
    const groups = groupSubagentSteps(steps);
    expect(groups.folded.map((s) => s.name)).toEqual(['a', 'b', 'c']);
    expect(groups.shown.map((s) => [s.name, s.state])).toEqual([
      ['d', 'done'],
      ['e', 'done'],
      ['f', 'done'],
      ['terminal', 'running'],
      ['read_file', 'running'],
    ]);
  });

  it('folds nothing until two steps are older than the newest three', () => {
    expect(groupSubagentSteps(run(['a', 'b', 'c'])).folded).toEqual([]);
    const four = groupSubagentSteps(run(['a', 'b', 'c', 'd']));
    expect(four.folded).toEqual([]);
    expect(four.shown).toHaveLength(4);
    expect(four.summary).toBe('');
    expect(groupSubagentSteps(run(['a', 'b', 'c', 'd', 'e'])).folded).toHaveLength(2);
    expect(groupSubagentSteps([])).toEqual({ folded: [], shown: [], summary: '', failed: 0 });
  });

  it('names the three most used tools, counts the rest, and says when a step failed', () => {
    const steps = [
      ...run(['read_file', 'terminal', 'read_file', 'patch', 'search_files', 'read_file', 'web_fetch', 'terminal']),
      step(8, 'x'),
      step(9, 'y'),
      step(10, 'z'),
    ];
    steps[1] = step(1, 'terminal', 'error');
    steps[4] = step(4, 'search_files', 'unknown');
    const groups = groupSubagentSteps(steps);
    expect(groups.summary).toBe('8 earlier steps (3 read_file, 2 terminal, 1 patch, 2 other)');
    expect(groups.failed).toBe(1);
  });

  it('keeps an opened step in view, under either of its ids, while the rest fold around it', () => {
    const steps = run(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    steps[1].liveId = 'l:1:b';
    expect(groupSubagentSteps(steps, new Set(['t:0'])).shown.map((s) => s.name)).toEqual(['a', 'e', 'f', 'g']);
    const byLiveId = groupSubagentSteps(steps, new Set(['l:1:b']));
    expect(byLiveId.shown.map((s) => s.name)).toEqual(['b', 'e', 'f', 'g']);
    expect(byLiveId.summary).toBe('3 completed steps (1 a, 1 c, 1 d)');
  });
});

describe('following the end of the stream', () => {
  it('counts a reader within the slack of the end as following', () => {
    const at = (scrollTop: number) => ({ scrollTop, scrollHeight: 1000, clientHeight: 400 });
    expect(isNearStreamEnd(at(600))).toBe(true);
    expect(isNearStreamEnd(at(600 - STREAM_FOLLOW_SLACK))).toBe(true);
    expect(isNearStreamEnd(at(600 - STREAM_FOLLOW_SLACK - 1))).toBe(false);
    expect(isNearStreamEnd(at(0))).toBe(false);
    // Nothing to scroll: the end is in view.
    expect(isNearStreamEnd({ scrollTop: 0, scrollHeight: 300, clientHeight: 400 })).toBe(true);
  });
});

describe('pages of a transcript', () => {
  const row = (id: number): PersistedMessage => ({ id, role: 'assistant', content: `row ${id}`, timestamp: id });
  const ids = (rows: PersistedMessage[]) => rows.map((msg) => msg.id);

  it('puts older pages first and takes a row both hold from the newer read', () => {
    expect(ids(mergeTranscriptPages([], [row(5), row(6)]))).toEqual([5, 6]);
    expect(ids(mergeTranscriptPages([row(1), row(2)], [row(3), row(4)]))).toEqual([1, 2, 3, 4]);
    const newer = { ...row(3), content: 'row 3, read again' };
    const merged = mergeTranscriptPages([row(1), row(2), row(3)], [newer, row(4)]);
    expect(ids(merged)).toEqual([1, 2, 3, 4]);
    expect(merged[2].content).toBe('row 3, read again');
  });

  it('keeps the rows a newer read of the latest page no longer holds', () => {
    const left = (earlier: PersistedMessage[], later: PersistedMessage[]) => {
      const rows = transcriptRowsLeftBehind(earlier, later);
      return rows && ids(rows);
    };
    // The page slid forward by two rows.
    expect(left([row(1), row(2), row(3), row(4)], [row(3), row(4), row(5), row(6)])).toEqual([1, 2]);
    // The same page again, or one that only grew: nothing fell off its front.
    expect(left([row(1), row(2)], [row(1), row(2)])).toEqual([]);
    expect(left([row(1), row(2)], [row(1), row(2), row(3)])).toEqual([]);
    // No row in common: the newer read does not continue the earlier one.
    expect(left([row(1), row(2)], [row(7), row(8)])).toBeNull();
    expect(left([], [row(1)])).toBeNull();
  });

  it('does not keep a row without an id that the newer read still holds', () => {
    const result = (n: number): PersistedMessage => ({ role: 'tool', content: `result ${n}`, timestamp: n });
    // Rows 1 and its result fell off; the result of row 2 opens the newer page.
    const earlier = [row(1), result(1), row(2), result(2), row(3), result(3)];
    const later = [result(2), row(3), result(3), row(4), result(4)];
    const kept = transcriptRowsLeftBehind(earlier, later)!;
    expect(kept.map((msg) => msg.content)).toEqual(['row 1', 'result 1', 'row 2']);
    // Joined up again, every row is there once.
    expect(mergeTranscriptPages(kept, later).map((msg) => msg.content)).toEqual([
      'row 1', 'result 1', 'row 2', 'result 2', 'row 3', 'result 3', 'row 4', 'result 4',
    ]);
    // A different result in the same place is not taken for the same row.
    expect(transcriptRowsLeftBehind([row(1), result(1), row(2)], [result(9), row(2)])!.map((m) => m.content)).toEqual([
      'row 1', 'result 1',
    ]);
  });
});
