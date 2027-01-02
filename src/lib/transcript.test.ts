import { describe, expect, it, vi } from 'vitest';
import { appendRunSteer, applyRunStreamPayload, createInitialRunState } from './runs';
import {
  ACTIVITY_DETAIL_LIMIT,
  activitySummary,
  buildHistoryTurns,
  buildLiveTurn,
  buildPendingTurn,
  carryFoldChoices,
  collapseSkillInvocation,
  createEphemeralTurn,
  describeLiveStatus,
  describeTurnAnnouncement,
  findLiveTurnInHistory,
  foldedVisibleItems,
  formatDuration,
  formatElapsed,
  formatToolArgs,
  formatToolResult,
  highestMessageId,
  historyTurnTimes,
  isActivityOpen,
  isOwnRun,
  isRunPersistedInHistory,
  isToolResultError,
  liveMatchContext,
  liveTurnId,
  mergeTurns,
  parseActivityDetail,
  prunePersistedEphemeralTurns,
  summarizeToolArgs,
  unwrapSteer,
  type ActivityBlock,
  type ActivityItem,
  type ReplyBlock,
  type Turn,
  type UserBlock,
} from './transcript';
import type { ActiveRunState, PersistedMessage, RunStreamPayload } from './types';

// ---------------------------------------------------------------------------------------
// Fixtures: one turn, once as stored messages and once as the events of a run
// ---------------------------------------------------------------------------------------

function toolCall(id: string, name: string, args: Record<string, unknown>) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

/**
 * Text, then two tools, then text, then one tool, then the final answer:
 * the stored form of the run built by `demoRun`.
 */
const DEMO_MESSAGES: PersistedMessage[] = [
  { id: 10, role: 'user', content: 'Check the demo app and fix the failing test.', timestamp: 1000 },
  {
    id: 11,
    role: 'assistant',
    content: 'I will look at the test output first.',
    reasoning: 'The user wants the failing test fixed.',
    tool_calls: [
      toolCall('call-1', 'terminal', { command: 'npm test' }),
      toolCall('call-2', 'read_file', { path: '/workspace/demo-app/src/sum.ts' }),
    ],
    finish_reason: 'tool_calls',
    timestamp: 1004,
  },
  {
    id: 12,
    role: 'tool',
    tool_call_id: 'call-1',
    tool_name: 'terminal',
    content: JSON.stringify({ output: '1 failed', exit_code: 1 }),
    timestamp: 1010,
  },
  {
    id: 13,
    role: 'tool',
    tool_call_id: 'call-2',
    tool_name: 'read_file',
    content: JSON.stringify({ content: 'export const sum = (a, b) => a - b;' }),
    timestamp: 1011,
  },
  {
    id: 14,
    role: 'assistant',
    content: 'The subtraction is the bug. Patching it now.',
    tool_calls: [toolCall('call-3', 'patch', { path: '/workspace/demo-app/src/sum.ts' })],
    finish_reason: 'tool_calls',
    timestamp: 1015,
  },
  {
    id: 15,
    role: 'tool',
    tool_call_id: 'call-3',
    tool_name: 'patch',
    content: JSON.stringify({ success: true }),
    timestamp: 1016,
  },
  {
    id: 16,
    role: 'assistant',
    content: 'Fixed: `sum` now adds. The test passes.',
    finish_reason: 'stop',
    timestamp: 1020,
  },
];

function frame(runId: string, seq: number, body: Record<string, unknown>): RunStreamPayload {
  return {
    agentId: 'agent-alpha',
    runId,
    kind: 'frame',
    frame: { event: null, id: String(seq), data: JSON.stringify(body), json: { ...body, seq } },
    error: null,
  };
}

function startRun(userText: string, startMs = 1_000_000): ActiveRunState {
  return createInitialRunState({
    runId: 'run-demo',
    agentId: 'agent-alpha',
    sessionId: 'session-demo',
    userText,
    nowMs: startMs,
  });
}

/** Applies events one second apart, starting one second after the run began. */
function play(run: ActiveRunState, events: Array<Record<string, unknown>>): ActiveRunState {
  let state = run;
  events.forEach((body, index) => {
    const seq = (state.lastSeq ?? -1) + 1;
    state = applyRunStreamPayload(state, frame(state.runId, seq, body), run.startedAt + (index + 1) * 1000);
  });
  return state;
}

const DEMO_EVENTS: Array<Record<string, unknown>> = [
  { event: 'run.started' },
  { event: 'message.delta', delta: 'I will look at the ' },
  { event: 'message.delta', delta: 'test output first.' },
  // The gateway reports reasoning once the model response is complete: after its text.
  { event: 'reasoning.available', text: 'The user wants the failing test fixed.' },
  { event: 'tool.started', tool: 'terminal', preview: 'npm test', tool_call_id: 'call-1' },
  { event: 'tool.started', tool: 'read_file', preview: '/workspace/demo-app/src/sum.ts', tool_call_id: 'call-2' },
  { event: 'tool.completed', tool: 'terminal', tool_call_id: 'call-1', duration: 6, error: true, preview: '1 failed' },
  { event: 'tool.completed', tool: 'read_file', tool_call_id: 'call-2', duration: 1, error: false, preview: 'export const sum' },
  { event: 'message.delta', delta: 'The subtraction is the bug. Patching it now.' },
  { event: 'tool.started', tool: 'patch', preview: '/workspace/demo-app/src/sum.ts', tool_call_id: 'call-3' },
  { event: 'tool.completed', tool: 'patch', tool_call_id: 'call-3', duration: 1, error: false, preview: 'ok' },
  { event: 'message.delta', delta: 'Fixed: `sum` now adds. The test passes.' },
];

function demoRun(finished: boolean): ActiveRunState {
  const run = play(startRun('Check the demo app and fix the failing test.'), DEMO_EVENTS);
  return finished ? play(run, [{ event: 'run.completed', output: 'Fixed: `sum` now adds. The test passes.' }]) : run;
}

/** The structure of a turn without ids, timings or raw payloads. */
function shape(turn: Turn): unknown[] {
  return turn.blocks.map((block) => {
    if (block.kind === 'user') return { user: block.text, steer: block.steer };
    if (block.kind === 'reply') return { reply: block.text };
    return {
      activity: block.state,
      items: block.items.map((item) =>
        item.kind === 'tool'
          ? `tool:${item.name}:${item.state}`
          : item.kind === 'reasoning'
            ? `reasoning:${item.text}`
            : `status:${item.tone}`,
      ),
    };
  });
}

function activityBlocks(turn: Turn): ActivityBlock[] {
  return turn.blocks.filter((block): block is ActivityBlock => block.kind === 'activity');
}

function block(items: ActivityItem[], state: ActivityBlock['state'], durationSec: number | null): ActivityBlock {
  return { kind: 'activity', id: 'turn/a0', items, state, durationSec };
}

function tool(id: string, state: 'running' | 'done' | 'error' | 'unknown' = 'done'): ActivityItem {
  return { kind: 'tool', id, name: 'terminal', summary: 'npm test', state, durationSec: 1, args: null, result: null };
}

// ---------------------------------------------------------------------------------------
// Grouping stored messages into turns
// ---------------------------------------------------------------------------------------

describe('turns from stored messages', () => {
  it('pairs each tool call with its result as one line', () => {
    const [turn] = buildHistoryTurns(DEMO_MESSAGES);
    const tools = activityBlocks(turn).flatMap((b) => b.items).filter((item) => item.kind === 'tool');

    expect(tools.map((item) => item.id)).toEqual(['call-1', 'call-2', 'call-3']);
    // Three calls and three results are three lines, not six.
    expect(tools).toHaveLength(3);
    const terminal = tools[0];
    expect(terminal.kind === 'tool' && terminal.summary).toBe('npm test');
    expect(terminal.kind === 'tool' && terminal.result).toContain('1 failed');
    expect(terminal.kind === 'tool' && terminal.state).toBe('error');
    expect(terminal.kind === 'tool' && terminal.durationSec).toBe(6);
    expect(tools[1].kind === 'tool' && tools[1].state).toBe('done');
  });

  it('keeps text, tools, text in order and never produces an empty reply bubble', () => {
    const [turn] = buildHistoryTurns(DEMO_MESSAGES);

    expect(shape(turn)).toEqual([
      { user: 'Check the demo app and fix the failing test.', steer: false },
      { activity: 'completed', items: ['reasoning:The user wants the failing test fixed.'] },
      { reply: 'I will look at the test output first.' },
      { activity: 'completed', items: ['tool:terminal:error', 'tool:read_file:done'] },
      { reply: 'The subtraction is the bug. Patching it now.' },
      { activity: 'completed', items: ['tool:patch:done'] },
      { reply: 'Fixed: `sum` now adds. The test passes.' },
    ]);
  });

  it('renders a tool-only step as activity, with no bubble for it', () => {
    const turns = buildHistoryTurns([
      { id: 1, role: 'user', content: 'List the files.', timestamp: 10 },
      { id: 2, role: 'assistant', content: '', tool_calls: [toolCall('c1', 'terminal', { command: 'ls' })], timestamp: 12 },
      { id: 3, role: 'tool', tool_call_id: 'c1', tool_name: 'terminal', content: '{"output":"a.txt"}', timestamp: 13 },
      { id: 4, role: 'assistant', content: null, tool_calls: [toolCall('c2', 'terminal', { command: 'ls src' })], timestamp: 15 },
      { id: 5, role: 'tool', tool_call_id: 'c2', tool_name: 'terminal', content: '{"output":"b.ts"}', timestamp: 16 },
      { id: 6, role: 'assistant', content: 'Two files.', timestamp: 20 },
    ]);

    expect(turns).toHaveLength(1);
    const kinds = turns[0].blocks.map((b) => b.kind);
    // One activity block for both steps, one reply: no bubble per tool-only step.
    expect(kinds).toEqual(['user', 'activity', 'reply']);
    for (const b of turns[0].blocks) {
      if (b.kind === 'reply') expect(b.text.trim().length).toBeGreaterThan(0);
    }
    expect(activityBlocks(turns[0])[0].durationSec).toBe(10);
  });

  it('starts a new turn at every user message and skips hidden and bookkeeping rows', () => {
    const turns = buildHistoryTurns([
      { id: 1, role: 'user', content: 'First question', timestamp: 1 },
      { id: 2, role: 'assistant', content: 'First answer', timestamp: 2 },
      { id: 3, role: 'session_meta', content: '', timestamp: 2 },
      { id: 4, role: 'assistant', content: '', display_kind: 'hidden', timestamp: 2 },
      { id: 5, role: 'user', content: 'Second question', timestamp: 3 },
      { id: 6, role: 'assistant', content: 'Second answer', timestamp: 4 },
    ]);

    expect(turns.map((t) => t.id)).toEqual(['m1', 'm5']);
    expect(turns.map((t) => t.blocks.map((b) => b.kind))).toEqual([
      ['user', 'reply'],
      ['user', 'reply'],
    ]);
  });

  it('shows a result whose call is outside the loaded window as one line of a leading turn', () => {
    const turns = buildHistoryTurns([
      { id: 7, role: 'tool', tool_call_id: 'gone', tool_name: 'terminal', content: '{"output":"done"}', timestamp: 5 },
      { id: 8, role: 'assistant', content: 'Finished.', timestamp: 6 },
    ]);

    expect(turns).toHaveLength(1);
    expect(shape(turns[0])).toEqual([
      { activity: 'completed', items: ['tool:terminal:done'] },
      { reply: 'Finished.' },
    ]);
  });

  it('marks a call without a result as unknown instead of running', () => {
    const [turn] = buildHistoryTurns([
      { id: 1, role: 'user', content: 'Run it', timestamp: 1 },
      { id: 2, role: 'assistant', content: '', tool_calls: [toolCall('c1', 'terminal', { command: 'sleep 60' })], timestamp: 2 },
    ]);
    expect(shape(turn)[1]).toEqual({ activity: 'completed', items: ['tool:terminal:unknown'] });
  });

  it('keeps a steer inside the turn as a user bubble and gateway notices as gray lines', () => {
    const turns = buildHistoryTurns([
      { id: 1, role: 'user', content: 'Build the page', timestamp: 1 },
      { id: 2, role: 'assistant', content: '', tool_calls: [toolCall('c1', 'terminal', { command: 'npm run build' })], timestamp: 2 },
      { id: 3, role: 'user', content: 'Use the dark theme', display_kind: 'steer', timestamp: 3 },
      { id: 4, role: 'tool', tool_call_id: 'c1', tool_name: 'terminal', content: '{"output":"ok"}', timestamp: 4 },
      { id: 5, role: 'assistant', content: 'Built with the dark theme.', timestamp: 5 },
      { id: 6, role: 'user', content: 'provider-alpha/alpha-large', display_kind: 'model_switch', timestamp: 6 },
    ]);

    expect(turns).toHaveLength(2);
    expect(shape(turns[0])).toEqual([
      { user: 'Build the page', steer: false },
      { activity: 'completed', items: ['tool:terminal:done'] },
      { user: 'Use the dark theme', steer: true },
      { reply: 'Built with the dark theme.' },
    ]);
    expect(shape(turns[1])).toEqual([{ activity: 'completed', items: ['status:info'] }]);
  });

  it('shows a stored steer without the delivery envelope the gateway wrapped it in', () => {
    const wrapped =
      '[OUT-OF-BAND USER MESSAGE — a direct message from the user, delivered once at this position]\n' +
      'Use the dark theme\n[/OUT-OF-BAND USER MESSAGE]';
    expect(unwrapSteer(wrapped)).toBe('Use the dark theme');
    expect(unwrapSteer('Use the dark theme')).toBe('Use the dark theme');

    const [turn] = buildHistoryTurns([
      { id: 1, role: 'user', content: 'Build the page', timestamp: 1 },
      { id: 2, role: 'user', content: wrapped, display_kind: 'steer', timestamp: 2 },
    ]);
    expect(shape(turn)).toEqual([
      { user: 'Build the page', steer: false },
      { user: 'Use the dark theme', steer: true },
    ]);
  });

  it('reads a failed turn and an interrupted turn from what the gateway stored', () => {
    const failed = buildHistoryTurns([
      { id: 1, role: 'user', content: 'Deploy', timestamp: 1 },
      { id: 2, role: 'assistant', content: 'Provider returned an error.', display_kind: 'failed_turn', timestamp: 4 },
    ])[0];
    expect(failed.outcome).toBe('failed');
    expect(shape(failed)).toEqual([
      { user: 'Deploy', steer: false },
      { activity: 'failed', items: ['status:error'] },
    ]);

    const stopped = buildHistoryTurns([
      { id: 1, role: 'user', content: 'Deploy', timestamp: 1 },
      { id: 2, role: 'assistant', content: 'Starting the', timestamp: 4 },
      // The interruption is recorded on a hidden row of its own.
      { id: 3, role: 'assistant', content: '', display_kind: 'hidden', finish_reason: 'interrupted', timestamp: 4 },
    ])[0];
    expect(stopped.outcome).toBe('stopped');
    // The text stays a bubble; the stop is said on a line of its own.
    expect(shape(stopped)).toEqual([
      { user: 'Deploy', steer: false },
      { reply: 'Starting the' },
      { activity: 'stopped', items: [] },
    ]);
  });
});

// ---------------------------------------------------------------------------------------
// The turn of a run in progress
// ---------------------------------------------------------------------------------------

describe('turn of a live run', () => {
  it('has the same structure as the stored turn once the run has finished', () => {
    const live = buildLiveTurn(demoRun(true));
    const [stored] = buildHistoryTurns(DEMO_MESSAGES);

    expect(shape(live)).toEqual(shape(stored));
    expect(live.outcome).toBe(stored.outcome);
  });

  it('gives the same summary lines live and reloaded', () => {
    const live = activityBlocks(buildLiveTurn(demoRun(true))).map((b) => activitySummary(b).replace(/\d+s/, 'Ns'));
    const stored = activityBlocks(buildHistoryTurns(DEMO_MESSAGES)[0]).map((b) =>
      activitySummary(b).replace(/\d+s/, 'Ns'),
    );
    expect(live).toEqual(stored);
  });

  it('keeps every block open while the turn is still running', () => {
    const turn = buildLiveTurn(demoRun(false));
    expect(turn.outcome).toBe('running');
    expect(activityBlocks(turn).map((b) => b.state)).toEqual(['running', 'running', 'running']);
    // The same lines as the finished turn; only the block states differ.
    expect(turn.blocks.map((b) => b.kind)).toEqual(buildLiveTurn(demoRun(true)).blocks.map((b) => b.kind));
  });

  it('shows a running tool as running and never renders an empty reply', () => {
    const run = play(startRun('List the files'), [
      { event: 'run.started' },
      { event: 'tool.started', tool: 'terminal', preview: 'ls', tool_call_id: 'c1' },
    ]);
    const turn = buildLiveTurn(run);
    expect(shape(turn)).toEqual([
      { user: 'List the files', steer: false },
      { activity: 'running', items: ['tool:terminal:running'] },
    ]);
  });

  it('labels a stopped run and leaves an unfinished tool without a result', () => {
    const run = play(startRun('Run the long job'), [
      { event: 'run.started' },
      { event: 'tool.started', tool: 'terminal', preview: 'sleep 600', tool_call_id: 'c1' },
      { event: 'run.cancelled' },
    ]);
    const turn = buildLiveTurn(run);
    const [activity] = activityBlocks(turn);

    expect(turn.outcome).toBe('stopped');
    expect(shape(turn)[1]).toEqual({ activity: 'stopped', items: ['tool:terminal:unknown'] });
    expect(activitySummary(activity)).toBe('Stopped after 3s · 1 tool call');
  });

  it('keeps the error of a failed run as a visible line', () => {
    const run = play(startRun('Deploy'), [
      { event: 'run.started' },
      { event: 'message.delta', delta: 'Starting the deploy.' },
      { event: 'run.failed', error: 'Provider returned an error.' },
    ]);
    const turn = buildLiveTurn(run);
    const last = turn.blocks[turn.blocks.length - 1];

    expect(turn.outcome).toBe('failed');
    expect(last.kind).toBe('activity');
    if (last.kind !== 'activity') return;
    expect(last.state).toBe('failed');
    expect(foldedVisibleItems(last)).toEqual([
      {
        kind: 'status',
        id: `${turn.id}/error`,
        text: 'Provider returned an error.',
        detail: null,
        tone: 'error',
      },
    ]);
    expect(activitySummary(last)).toBe('Failed after 3s');
  });

  it('puts a steer into the turn in the order it was sent', () => {
    let run = play(startRun('Build the page'), [
      { event: 'run.started' },
      { event: 'tool.started', tool: 'terminal', preview: 'npm run build', tool_call_id: 'c1' },
    ]);
    run = appendRunSteer(run, 'Use the dark theme', run.startedAt + 2500);
    run = play(run, [{ event: 'tool.completed', tool: 'terminal', tool_call_id: 'c1', duration: 2 }]);

    expect(shape(buildLiveTurn(run))).toEqual([
      { user: 'Build the page', steer: false },
      { activity: 'running', items: ['tool:terminal:done'] },
      { user: 'Use the dark theme', steer: true },
    ]);
  });

  it('builds the turn of a message that is still being sent', () => {
    const turn = buildPendingTurn('Hello', [], 5000);
    expect(turn.outcome).toBe('running');
    expect(turn.blocks.map((b) => b.kind)).toEqual(['user']);
    expect(turn.startedAtMs).toBe(5000);
  });
});

// ---------------------------------------------------------------------------------------
// Things that need the user's answer
// ---------------------------------------------------------------------------------------

describe('approval requests', () => {
  const waiting = () =>
    play(startRun('Clean the build folder'), [
      { event: 'run.started' },
      { event: 'tool.started', tool: 'terminal', preview: 'rm -rf build', tool_call_id: 'c1' },
      { event: 'approval.request', request_id: 'req-1', tool: 'terminal', command: 'rm -rf build' },
    ]);

  it('are exposed on the turn, never as an item of the activity stream', () => {
    const turn = buildLiveTurn(waiting());

    expect(turn.needsInput?.requestId).toBe('req-1');
    const items = activityBlocks(turn).flatMap((b) => b.items);
    expect(items.map((item) => item.kind)).toEqual(['tool']);
    // Folding the stream (any mode, any choice) cannot remove it: it is not in the stream.
    for (const b of activityBlocks(turn)) {
      expect(foldedVisibleItems(b).some((item) => item.kind === 'status')).toBe(false);
    }
  });

  it('turn the status line into a request for the user', () => {
    const status = describeLiveStatus(waiting());
    expect(status).toEqual({ label: 'Waiting for your approval', detail: 'rm -rf build', needsInput: true });
    expect(describeTurnAnnouncement(buildLiveTurn(waiting()))).toBe('The agent is waiting for your approval.');
  });

  it('are gone from the turn once answered', () => {
    const run = play(waiting(), [{ event: 'approval.responded' }]);
    expect(buildLiveTurn(run).needsInput).toBeNull();
    expect(describeLiveStatus(run).needsInput).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------
// Folding and summary text
// ---------------------------------------------------------------------------------------

describe('fold summary', () => {
  it('states the duration and the number of tool calls', () => {
    const tools = ['a', 'b', 'c', 'd', 'e'].map((id) => tool(id));
    expect(activitySummary(block(tools, 'completed', 133))).toBe('Worked for 2m 13s · 5 tool calls');
    expect(activitySummary(block([tool('a')], 'completed', 4))).toBe('Worked for 4s · 1 tool call');
  });

  it('has stopped and failed variants', () => {
    const tools = [tool('a'), tool('b'), tool('c')];
    expect(activitySummary(block(tools, 'stopped', 41))).toBe('Stopped after 41s · 3 tool calls');
    expect(activitySummary(block(tools, 'failed', 12))).toBe('Failed after 12s · 3 tool calls');
    expect(activitySummary(block([], 'failed', null))).toBe('Failed');
    expect(activitySummary(block([], 'stopped', null))).toBe('Stopped');
  });

  it('counts failed tool calls', () => {
    const tools = [tool('a'), tool('b', 'error')];
    expect(activitySummary(block(tools, 'completed', 9))).toBe('Worked for 9s · 2 tool calls · 1 failed');
  });

  it('says thought when there was only reasoning, and copes with a missing duration', () => {
    const reasoning: ActivityItem = { kind: 'reasoning', id: 'r', text: 'Considering options.' };
    expect(activitySummary(block([reasoning], 'completed', 12))).toBe('Thought for 12s');
    expect(activitySummary(block([tool('a')], 'completed', null))).toBe('Worked · 1 tool call');
    // Never "0s".
    expect(activitySummary(block([tool('a')], 'completed', 0.2))).toBe('Worked for 1s · 1 tool call');
  });

  it('formats durations for lines and for totals', () => {
    expect(formatDuration(0.42)).toBe('0.4s');
    expect(formatDuration(7.25)).toBe('7.3s');
    expect(formatDuration(41)).toBe('41s');
    expect(formatDuration(133)).toBe('2m 13s');
    expect(formatElapsed(59.6)).toBe('1m 0s');
    expect(formatElapsed(3840)).toBe('1h 4m');
  });
});

describe('folding', () => {
  const running = block([tool('a', 'running')], 'running', null);
  const finished = block([tool('a')], 'completed', 5);

  it('follows the activity detail setting when the user has not chosen', () => {
    expect(isActivityOpen(running, 'compact', undefined)).toBe(true);
    expect(isActivityOpen(finished, 'compact', undefined)).toBe(false);

    expect(isActivityOpen(running, 'expanded', undefined)).toBe(true);
    expect(isActivityOpen(finished, 'expanded', undefined)).toBe(true);

    expect(isActivityOpen(running, 'hidden', undefined)).toBe(false);
    expect(isActivityOpen(finished, 'hidden', undefined)).toBe(false);
  });

  it("lets the user's own choice win in every mode, running or finished", () => {
    for (const mode of ['compact', 'expanded', 'hidden'] as const) {
      for (const b of [running, finished]) {
        expect(isActivityOpen(b, mode, true)).toBe(true);
        expect(isActivityOpen(b, mode, false)).toBe(false);
      }
    }
  });

  it('never hides errors: failed tools and error notices stay visible when folded', () => {
    const items: ActivityItem[] = [
      tool('ok'),
      tool('bad', 'error'),
      { kind: 'reasoning', id: 'r', text: 'thinking' },
      { kind: 'status', id: 's1', text: 'Model changed', detail: null, tone: 'info' },
      { kind: 'status', id: 's2', text: 'Provider returned an error.', detail: null, tone: 'error' },
    ];
    const visible = foldedVisibleItems(block(items, 'failed', 8));
    expect(visible.map((item) => item.id)).toEqual(['bad', 's2']);
    expect(foldedVisibleItems(block([tool('ok')], 'completed', 2))).toEqual([]);
  });

  it("moves the user's choices from the live turn to the stored turn that replaces it", () => {
    const choices = { 'run:run-demo/a0': true, 'run:run-demo/a1': false, 'm3/a0': true };
    expect(carryFoldChoices(choices, 'run:run-demo', 'm10')).toEqual({
      'm10/a0': true,
      'm10/a1': false,
      'm3/a0': true,
    });
    // Nothing to move: the same object comes back.
    expect(carryFoldChoices(choices, 'run:other', 'm10')).toBe(choices);
  });

  it('gives live and stored blocks of one turn ids that differ only in the turn id', () => {
    const live = buildLiveTurn(demoRun(true));
    const [stored] = buildHistoryTurns(DEMO_MESSAGES);
    const strip = (turn: Turn) => activityBlocks(turn).map((b) => b.id.slice(turn.id.length));
    expect(live.id).toBe(liveTurnId('run-demo'));
    expect(strip(live)).toEqual(strip(stored));
  });
});

// ---------------------------------------------------------------------------------------
// A stored copy of the running turn is not shown twice
// ---------------------------------------------------------------------------------------

describe('stored turns plus the live turn', () => {
  const earlier: PersistedMessage[] = [
    { id: 1, role: 'user', content: 'Hello', timestamp: 100 },
    { id: 2, role: 'assistant', content: 'Hi there.', timestamp: 101 },
  ];

  it('appends the live turn when history does not hold it yet', () => {
    const run = startRun('Check the demo app and fix the failing test.');
    const history = buildHistoryTurns(earlier);
    const merged = mergeTurns(history, buildLiveTurn(run), liveMatchContext(run, 2, earlier));
    expect(merged.map((t) => t.id)).toEqual(['m1', 'run:run-demo']);
  });

  it('replaces the stored copy when history was reloaded while the run is going', () => {
    const run = demoRun(false);
    // The gateway has already stored the message and the first steps of the same run.
    const reloaded = [...earlier, ...DEMO_MESSAGES.slice(0, 4)];
    const history = buildHistoryTurns(reloaded);
    const merged = mergeTurns(history, buildLiveTurn(run), liveMatchContext(run, 2, reloaded));

    expect(merged.map((t) => t.id)).toEqual(['m1', 'run:run-demo']);
    const userBubbles = merged.flatMap((t) => t.blocks).filter((b) => b.kind === 'user');
    expect(userBubbles.map((b) => b.kind === 'user' && b.text)).toEqual([
      'Hello',
      'Check the demo app and fix the failing test.',
    ]);
  });

  it('keeps an earlier message with the same text: only a message written after the send is the copy', () => {
    const repeated: PersistedMessage[] = [
      { id: 1, role: 'user', content: 'Run the tests', timestamp: 100 },
      { id: 2, role: 'assistant', content: 'All green.', timestamp: 110 },
    ];
    const run = startRun('Run the tests');
    const history = buildHistoryTurns(repeated);

    // Sent when message 2 was the newest: turn m1 is an earlier, genuine message.
    expect(findLiveTurnInHistory(history, liveMatchContext(run, 2, repeated))).toBe(-1);
    expect(mergeTurns(history, buildLiveTurn(run), liveMatchContext(run, 2, repeated))).toHaveLength(2);
  });

  it('falls back to the time of the message when no message id is known for the send', () => {
    const run = startRun('Run the tests', 2_000_000_000);
    const old: PersistedMessage[] = [{ id: 1, role: 'user', content: 'Run the tests', timestamp: 1000 }];
    const fresh: PersistedMessage[] = [{ id: 9, role: 'user', content: 'Run the tests', timestamp: 2_000_001 }];

    expect(findLiveTurnInHistory(buildHistoryTurns(old), liveMatchContext(run, null, old))).toBe(-1);
    expect(findLiveTurnInHistory(buildHistoryTurns(fresh), liveMatchContext(run, null, fresh))).toBe(0);
  });

  it('matches a message sent with an attached text file', () => {
    const run = createInitialRunState({
      runId: 'run-demo',
      agentId: 'agent-alpha',
      sessionId: 'session-demo',
      userText: 'Review this',
      sentText: 'Review this\n\n--- Attached file: notes.md ---\nhello\n--- End of notes.md ---',
      nowMs: 1_000_000,
    });
    const stored: PersistedMessage[] = [
      {
        id: 5,
        role: 'user',
        content: 'Review this\n\n--- Attached file: notes.md ---\nhello\n--- End of notes.md ---',
        timestamp: 1000,
      },
    ];
    expect(findLiveTurnInHistory(buildHistoryTurns(stored), liveMatchContext(run, 4, stored))).toBe(0);
  });

  it('does not treat a different last message as the copy', () => {
    const run = startRun('Something else');
    const history = buildHistoryTurns(earlier);
    expect(findLiveTurnInHistory(history, liveMatchContext(run, null, earlier))).toBe(-1);
    expect(mergeTurns(history, null, null)).toBe(history);
  });

  it('finds the highest stored message id', () => {
    expect(highestMessageId(earlier)).toBe(2);
    expect(highestMessageId([{ id: '17', role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }])).toBe(17);
    expect(highestMessageId([])).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------
// Line text and details
// ---------------------------------------------------------------------------------------

describe('activity line text', () => {
  it('summarizes arguments in one line from the most telling argument', () => {
    expect(summarizeToolArgs('{"command":"cd /workspace/demo-app\\nnpm test","timeout":30}')).toBe(
      'cd /workspace/demo-app npm test',
    );
    expect(summarizeToolArgs({ path: '/workspace/demo-app/README.md', offset: 1 })).toBe(
      '/workspace/demo-app/README.md',
    );
    expect(summarizeToolArgs('{"urls":["https://example.com/a","https://example.com/b"]}')).toBe(
      'https://example.com/a +1',
    );
    expect(summarizeToolArgs('{"limit":5}')).toBe('{"limit":5}');
    expect(summarizeToolArgs('not json')).toBe('not json');
    expect(summarizeToolArgs(null)).toBe('');
    expect(summarizeToolArgs(`{"command":"${'x'.repeat(500)}"}`).length).toBeLessThanOrEqual(200);
  });

  it('judges a failed result by its shape, not by words in its text', () => {
    expect(isToolResultError('{"output":"","exit_code":2}')).toBe(true);
    expect(isToolResultError('{"output":"ok","exit_code":0}')).toBe(false);
    expect(isToolResultError('{"error":"Refusing to overwrite the file"}')).toBe(true);
    expect(isToolResultError('{"success":false,"message":"not found"}')).toBe(true);
    expect(isToolResultError('{"output":"0 errors, 0 warnings","error":""}')).toBe(false);
    expect(isToolResultError('error: this is plain text output')).toBe(false);
    expect(isToolResultError(null)).toBe(false);
  });

  it('formats arguments and results for the expanded line and caps their length', () => {
    expect(formatToolArgs('{"command":"ls"}')).toBe('{\n  "command": "ls"\n}');
    expect(formatToolResult('{"output":"a.txt","exit_code":0,"cwd":"/workspace/demo-app"}')).toEqual({
      meta: 'exit 0 · /workspace/demo-app',
      body: 'a.txt',
    });
    expect(formatToolResult('{"output":"out","error":"boom"}').body).toBe('out\n\n[error]\nboom');
    expect(formatToolResult('plain text')).toEqual({ meta: null, body: 'plain text' });

    const long = formatToolResult('y'.repeat(ACTIVITY_DETAIL_LIMIT + 500)).body;
    expect(long.length).toBeLessThan(ACTIVITY_DETAIL_LIMIT + 80);
    expect(long).toContain('500 more characters not shown');
  });

  it('describes what a running turn is doing right now', () => {
    const base = play(startRun('Go'), [{ event: 'run.started' }]);
    expect(describeLiveStatus(startRun('Go')).label).toBe('Queued');
    expect(describeLiveStatus(base)).toEqual({ label: 'Working', detail: 'waiting for the model', needsInput: false });

    const withTool = play(base, [{ event: 'tool.started', tool: 'terminal', preview: 'npm test', tool_call_id: 'c1' }]);
    expect(describeLiveStatus(withTool).detail).toBe('terminal npm test');

    const writing = play(base, [{ event: 'message.delta', delta: 'Hello' }]);
    expect(describeLiveStatus(writing).detail).toBe('writing the reply');

    const thinking = play(base, [{ event: 'reasoning.available', text: 'Hmm' }]);
    expect(describeLiveStatus(thinking).detail).toBe('thinking');
  });

  it('announces state changes only', () => {
    expect(describeTurnAnnouncement(null)).toBe('');
    expect(describeTurnAnnouncement(buildLiveTurn(demoRun(false)))).toBe('The agent is working.');
    expect(describeTurnAnnouncement(buildLiveTurn(demoRun(true)))).toMatch(/^Finished\. Worked for \d+s · 1 tool call\.$/);
    const stopped = play(startRun('Go'), [
      { event: 'run.started' },
      { event: 'tool.started', tool: 'terminal', preview: 'sleep 600', tool_call_id: 'c1' },
      { event: 'run.cancelled' },
    ]);
    expect(describeTurnAnnouncement(buildLiveTurn(stopped))).toBe('Stopped after 3s · 1 tool call.');
  });

  it('reads the activity detail setting and falls back to compact', () => {
    expect(parseActivityDetail('expanded')).toBe('expanded');
    expect(parseActivityDetail('hidden')).toBe('hidden');
    expect(parseActivityDetail('everything')).toBe('compact');
    expect(parseActivityDetail(undefined)).toBe('compact');
  });
});

// ---------------------------------------------------------------------------------------
// Message times
// ---------------------------------------------------------------------------------------

describe('message times', () => {
  /** The time of every bubble of a turn, in order; activity blocks carry none. */
  function times(turn: Turn): Array<number | null> {
    return turn.blocks.flatMap((block) => (block.kind === 'activity' ? [] : [block.atMs]));
  }

  it('gives each stored bubble the time of its own message, in milliseconds', () => {
    const [turn] = buildHistoryTurns(DEMO_MESSAGES);
    // The user message, then the three replies. Tool rows add no time of their own.
    expect(times(turn)).toEqual([1_000_000, 1_004_000, 1_015_000, 1_020_000]);
    expect(turn.blocks.filter((block) => block.kind === 'activity').every((block) => !('atMs' in block))).toBe(true);
  });

  it('reads a time stored as text', () => {
    const [turn] = buildHistoryTurns([
      { id: 1, role: 'user', content: 'Hello', timestamp: '2026-06-10T14:45:07Z' },
      { id: 2, role: 'assistant', content: 'Hi', timestamp: '1781102710.5' },
    ]);
    expect(times(turn)).toEqual([Date.parse('2026-06-10T14:45:07Z'), 1_781_102_710_500]);
  });

  it('leaves a message without a usable time without one', () => {
    const [turn] = buildHistoryTurns([
      { id: 1, role: 'user', content: 'Hello' },
      { id: 2, role: 'assistant', content: 'First', timestamp: null },
      { id: 3, role: 'assistant', content: 'Second', timestamp: 0 },
      { id: 4, role: 'assistant', content: 'Third', timestamp: 'soon' },
      { id: 5, role: 'assistant', content: 'Fourth', timestamp: 1020 },
    ]);
    // A time is never borrowed from a neighbouring message.
    expect(times(turn)).toEqual([null, null, null, null, 1_020_000]);
  });

  it('times a stored steer by its own message', () => {
    const [turn] = buildHistoryTurns([
      { id: 1, role: 'user', content: 'Start', timestamp: 1000 },
      { id: 2, role: 'user', content: 'Use the other file', display_kind: 'steer', timestamp: 1007 },
      { id: 3, role: 'assistant', content: 'Done', timestamp: 1012 },
    ]);
    expect(times(turn)).toEqual([1_000_000, 1_007_000, 1_012_000]);
  });

  it('shows when a live message was sent', () => {
    const turn = buildLiveTurn(startRun('Hello', 1_000_000));
    expect(times(turn)).toEqual([1_000_000]);
    expect(times(buildPendingTurn('Hello', [], 2_000_000))).toEqual([2_000_000]);
  });

  it('shows the start of a reply while it is written, then the time it was finished', () => {
    let run = play(startRun('Hello'), [{ event: 'run.started' }, { event: 'message.delta', delta: 'One ' }]);
    // First text at +2s.
    expect(times(buildLiveTurn(run))).toEqual([1_000_000, 1_002_000]);

    // More text arrives: the label keeps the start, so it does not tick while streaming.
    run = applyRunStreamPayload(run, frame(run.runId, 7, { event: 'message.delta', delta: 'two ' }), 1_004_000);
    run = applyRunStreamPayload(run, frame(run.runId, 8, { event: 'message.delta', delta: 'three.' }), 1_006_000);
    expect(times(buildLiveTurn(run))).toEqual([1_000_000, 1_002_000]);

    // The run ends: the reply settles on the time its last text arrived.
    run = applyRunStreamPayload(run, frame(run.runId, 9, { event: 'run.completed', output: 'One two three.' }), 1_010_000);
    expect(run.status).toBe('completed');
    expect(times(buildLiveTurn(run))).toEqual([1_000_000, 1_006_000]);
  });

  it('settles an earlier reply of a running turn once the agent moved on', () => {
    const turn = buildLiveTurn(demoRun(false));
    expect(turn.outcome).toBe('running');
    // First reply: written from +2s to +3s, finished. Second: one piece at +9s. Third: still
    // being written, so it shows its start.
    expect(times(turn)).toEqual([1_000_000, 1_003_000, 1_009_000, 1_012_000]);
    expect(times(buildLiveTurn(demoRun(true)))).toEqual([1_000_000, 1_003_000, 1_009_000, 1_012_000]);
  });

  it('times a live steer by the moment it was sent', () => {
    const run = appendRunSteer(play(startRun('Start'), [{ event: 'run.started' }]), 'Use the other file', 1_005_000);
    expect(times(buildLiveTurn(run))).toEqual([1_000_000, 1_005_000]);
  });
});

// ---------------------------------------------------------------------------------------
// Turns that were not sent from this window
// ---------------------------------------------------------------------------------------

describe('turns the gateway or another client started', () => {
  const NOTICE = '[ASYNC DELEGATION BATCH COMPLETE] audit: 3 findings';
  const earlier: PersistedMessage[] = [
    { id: 1, role: 'user', content: 'Audit the docs in the background', timestamp: 900 },
    { id: 2, role: 'assistant', content: 'Started. I will report when it is done.', timestamp: 905 },
  ];
  // The same turn as the gateway stores it: a notice in the user role, then the reply.
  const wokenStored: PersistedMessage[] = [
    ...earlier,
    { id: 3, role: 'user', content: NOTICE, display_kind: 'async_delegation_complete', timestamp: 999 },
    { id: 4, role: 'assistant', content: 'The audit found 3 things.', timestamp: 1003 },
  ];
  const TITLE = 'Subagent Task Completed: audit the docs';

  function foreignRun(overrides: Partial<Parameters<typeof createInitialRunState>[0]> = {}): ActiveRunState {
    return {
      ...createInitialRunState({
        runId: 'adm_wake',
        agentId: 'agent-alpha',
        sessionId: 'session-demo',
        userText: '',
        origin: 'automation',
        noticeKind: 'async_delegation_complete',
        noticeText: NOTICE,
        nowMs: 1_000_000,
        ...overrides,
      }),
      status: 'running',
    };
  }

  it('tells a turn sent from here from any other', () => {
    expect(isOwnRun(startRun('Hello'))).toBe(true);
    expect(isOwnRun({})).toBe(true);
    expect(isOwnRun(foreignRun())).toBe(false);
    expect(isOwnRun(foreignRun({ origin: 'external' }))).toBe(false);
  });

  it('opens a turn the gateway started with the same gray line the stored turn has', () => {
    const run = play(foreignRun(), [{ event: 'run.started' }, { event: 'message.delta', delta: 'The audit found 3 things.' }]);
    const live = buildLiveTurn(run);
    const stored = buildHistoryTurns(wokenStored)[1];

    expect(live.noticeKind).toBe('async_delegation_complete');
    expect(stored.noticeKind).toBe('async_delegation_complete');
    expect(live.blocks.some((b) => b.kind === 'user')).toBe(false);
    const line = (turn: Turn) => activityBlocks(turn)[0].items[0];
    expect(line(live)).toMatchObject({ kind: 'status', tone: 'info' });
    expect(line(live)).toMatchObject({ text: (line(stored) as { text: string }).text });
    expect(live.blocks.filter((b) => b.kind === 'reply')).toHaveLength(1);
    // Without the gateway's own wording the line is the label and the start of the text.
    expect(line(stored)).toMatchObject({ text: `Delegated task finished: ${NOTICE}`, detail: null });

    // With it, that wording is the line, live and stored alike, and the text is the detail.
    const titled = buildLiveTurn({ ...run, noticeTitle: TITLE });
    const storedTitled = buildHistoryTurns(
      wokenStored.map((m) => (m.id === 3 ? { ...m, display_metadata: { display_text: TITLE } } : m)),
    )[1];
    expect(line(titled)).toMatchObject({ kind: 'status', tone: 'info', text: TITLE, detail: NOTICE });
    expect(line(storedTitled)).toMatchObject({ text: TITLE, detail: NOTICE });
    expect(storedTitled.noticeKind).toBe('async_delegation_complete');
    // A blank or malformed wording falls back to the label.
    const blank = buildHistoryTurns(
      wokenStored.map((m) => (m.id === 3 ? { ...m, display_metadata: { display_text: 42 } } : m)),
    )[1];
    expect(line(blank)).toMatchObject({ text: `Delegated task finished: ${NOTICE}` });

    // Any other turn the gateway starts for itself is a gray line too, never a message bubble.
    const notice: PersistedMessage[] = [
      { id: 9, role: 'user', content: '[SYSTEM: a watched process printed a line]', display_kind: 'internal_notification', timestamp: 999 },
    ];
    const noticeTurn = buildHistoryTurns(notice)[0];
    expect(noticeTurn.noticeKind).toBe('internal_notification');
    expect(noticeTurn.blocks.some((b) => b.kind === 'user')).toBe(false);
    expect(line(noticeTurn)).toMatchObject({ kind: 'status', text: 'Gateway notice: [SYSTEM: a watched process printed a line]' });
    // A turn of the user's own has no notice.
    expect(buildLiveTurn(startRun('Hello')).noticeKind).toBeUndefined();
    expect(buildHistoryTurns(earlier)[0].noticeKind).toBeUndefined();
  });

  it('names each finished background task on process_complete notices while keeping raw detail', () => {
    const batchText = [
      '[IMPORTANT: 2 background process results arrived while this session was busy.]',
      '[IMPORTANT: Background process proc_1 completed normally (exit code 0).',
      'Command: ssh buildbox python /workspace/demo/draft.py',
      'Output:\ndone\n]',
      '[IMPORTANT: Background process proc_2 completed normally (exit code 0).',
      'Command: pnpm run build',
      'Output:\nok\n]',
    ].join('\n');
    const stored: PersistedMessage[] = [
      {
        id: 10,
        role: 'user',
        content: batchText,
        display_kind: 'process_complete',
        display_metadata: { display_text: '2 Background Processes Finished' },
        timestamp: 1010,
      },
    ];
    const firstItem = (turn: ReturnType<typeof buildLiveTurn>) =>
      turn.blocks[0]?.kind === 'activity' ? turn.blocks[0].items[0] : null;
    const storedTurn = buildHistoryTurns(stored)[0];
    expect(firstItem(storedTurn)).toMatchObject({
      kind: 'status',
      text: '2 background tasks finished: Running draft script on buildbox, Building project',
      detail: batchText,
    });

    const liveTurn = buildLiveTurn(
      foreignRun({
        noticeKind: 'process_complete',
        noticeTitle: '2 Background Processes Finished',
        noticeText: batchText,
      }),
    );
    expect(firstItem(liveTurn)).toMatchObject({
      kind: 'status',
      text: '2 background tasks finished: Running draft script on buildbox, Building project',
      detail: batchText,
    });
  });

  it('replaces the stored copy of a turn the gateway started, placed by message id', () => {
    const run = play(foreignRun(), [{ event: 'message.delta', delta: 'The audit found 3 things.' }]);
    // The transcript on screen was read before the turn began: message 2 was the newest.
    const merged = mergeTurns(buildHistoryTurns(wokenStored), buildLiveTurn(run), liveMatchContext(run, 2, wokenStored));
    expect(merged.map((t) => t.id)).toEqual(['m1', 'run:adm_wake']);
    // Before the transcript holds the turn, it is simply added.
    const before = mergeTurns(buildHistoryTurns(earlier), buildLiveTurn(run), liveMatchContext(run, 2, earlier));
    expect(before.map((t) => t.id)).toEqual(['m1', 'run:adm_wake']);
  });

  it('places such a turn by its time when the transcript was read after it began', () => {
    const run = foreignRun();
    const history = buildHistoryTurns(wokenStored);
    expect(findLiveTurnInHistory(history, liveMatchContext(run, null, wokenStored))).toBe(1);

    // An earlier turn of the same kind is a different turn.
    const old: PersistedMessage[] = [
      ...earlier,
      { id: 3, role: 'user', content: NOTICE, display_kind: 'async_delegation_complete', timestamp: 950 },
      { id: 4, role: 'assistant', content: 'An earlier audit.', timestamp: 955 },
    ];
    expect(findLiveTurnInHistory(buildHistoryTurns(old), liveMatchContext(run, null, old))).toBe(-1);
    expect(mergeTurns(buildHistoryTurns(old), buildLiveTurn(run), liveMatchContext(run, null, old))).toHaveLength(3);
    // A message of the user's own is never the copy of a turn the gateway started.
    expect(findLiveTurnInHistory(buildHistoryTurns(earlier), liveMatchContext(run, null, earlier))).toBe(-1);
    // Another kind of notice is not the same turn either.
    const other = wokenStored.map((m) => (m.id === 3 ? { ...m, display_kind: 'process_complete' } : m));
    expect(findLiveTurnInHistory(buildHistoryTurns(other), liveMatchContext(run, null, other))).toBe(-1);
  });

  it("keeps the stored message in front of a turn another client's message started", () => {
    const run = play(foreignRun({ runId: 'adm_ext', origin: 'external', noticeKind: null, noticeText: null }), [
      { event: 'message.delta', delta: 'On it.' },
    ]);
    const live = buildLiveTurn(run);
    expect(shape(live)).toEqual([{ reply: 'On it.' }]);

    const stored: PersistedMessage[] = [
      ...earlier,
      { id: 3, role: 'user', content: 'Sent from another window', timestamp: 1000 },
    ];
    const merged = mergeTurns(buildHistoryTurns(stored), live, liveMatchContext(run, 2, stored));
    expect(merged.map((t) => t.id)).toEqual(['m1', 'run:adm_ext']);
    expect(shape(merged[1])).toEqual([{ user: 'Sent from another window', steer: false }, { reply: 'On it.' }]);
    // It never takes the place of a turn that a gateway notice opened.
    expect(findLiveTurnInHistory(buildHistoryTurns(wokenStored), liveMatchContext(run, 2, wokenStored))).toBe(-1);
  });

  it('renders replayed and live blocks on a joined foreign turn without matching unrelated stored turns', () => {
    const run = play(
      foreignRun({
        runId: 'adm_mid',
        origin: 'external',
        noticeKind: null,
        noticeText: null,
        joined: true,
      }),
      [
        { event: 'reasoning.delta', delta: 'Inspecting the failing test' },
        { event: 'tool.started', tool: 'terminal', preview: 'npm test', tool_call_id: 'call-9' },
        { event: 'message.delta', delta: 'the rest of a sentence' },
      ],
    );
    const live = buildLiveTurn(run);
    expect(live.outcome).toBe('running');
    expect(describeLiveStatus(run)).toMatchObject({ label: 'Working', detail: 'terminal npm test' });
    expect(activityBlocks(live)[0].items).toMatchObject([
      { kind: 'reasoning', text: 'Inspecting the failing test' },
      { kind: 'tool', id: 'call-9', name: 'terminal', state: 'running' },
    ]);
    expect(live.blocks.filter((b) => b.kind === 'reply')).toMatchObject([
      { kind: 'reply', text: 'the rest of a sentence' },
    ]);

    // An earlier turn of another kind (`async_delegation_complete`) stays untouched and the
    // joined live turn appends after it.
    const merged = mergeTurns(buildHistoryTurns(wokenStored), live, liveMatchContext(run, null, wokenStored));
    expect(merged.map((t) => t.id)).toEqual(['m1', 'm3', 'run:adm_mid']);

    // An older completed user turn with a different prompt is not replaced either.
    const withPrompt = play(
      foreignRun({
        runId: 'adm_mid2',
        origin: 'external',
        noticeKind: null,
        noticeText: 'Run the test suite',
        joined: true,
      }),
      [{ event: 'message.delta', delta: 'Starting tests...' }],
    );
    const beforeStored = mergeTurns(
      buildHistoryTurns(earlier),
      buildLiveTurn(withPrompt),
      liveMatchContext(withPrompt, null, earlier),
    );
    expect(beforeStored.map((t) => t.id)).toEqual(['m1', 'run:adm_mid2']);

    // How it ended is still said when it did not end well.
    const failed = buildLiveTurn(play(run, [{ event: 'run.failed', error: 'The provider refused the request.' }]));
    expect(failed.outcome).toBe('failed');
    expect(activityBlocks(failed).at(-1)?.items).toMatchObject([
      { kind: 'status', tone: 'error', text: 'The provider refused the request.' },
    ]);
  });

  it('merges a joined foreign turn onto its stored partial copy without duplicating blocks or losing truncated steps', () => {
    // Stored history already has step 0 (dropped from a truncated replay ring) and step 1
    // (still marked running in DB because the tool result row had not landed yet), plus an
    // interim reply that the live stream has since continued.
    const stored: PersistedMessage[] = [
      ...earlier,
      { id: 3, role: 'user', content: 'Audit the repository', timestamp: 600 },
      {
        id: 4,
        role: 'assistant',
        content: '',
        reasoning: 'First pass over the tree',
        tool_calls: [{ id: 'call-0', function: { name: 'list_files', arguments: '{"path":"src"}' } }],
        timestamp: 605,
      },
      { id: 5, role: 'tool', tool_call_id: 'call-0', tool_name: 'list_files', content: 'src/a.ts', timestamp: 606 },
      {
        id: 6,
        role: 'assistant',
        content: 'Checking src/a.ts',
        tool_calls: [{ id: 'call-1', function: { name: 'read_file', arguments: '{"path":"src/a.ts"}' } }],
        timestamp: 610,
      },
    ];

    // Replayed ring holds call-1 (now completed), a new running call-2, the same interim reply,
    // and new streaming reply text.
    const run = play(
      foreignRun({
        runId: 'adm_join_merge',
        origin: 'external',
        noticeKind: null,
        noticeText: 'Audit the repository',
        joined: true,
      }),
      [
        { event: 'reasoning.delta', delta: 'First pass over the tree' },
        { event: 'tool.started', tool: 'read_file', preview: 'src/a.ts', tool_call_id: 'call-1' },
        { event: 'tool.completed', tool: 'read_file', tool_call_id: 'call-1', duration: 0.4, result_preview: 'ok' },
        { event: 'reasoning.delta', delta: 'Looking at imports next' },
        { event: 'tool.started', tool: 'terminal', preview: 'pnpm test', tool_call_id: 'call-2' },
        { event: 'message.delta', delta: 'Checking src/a.ts' },
        { event: 'message.delta', delta: ' and running tests now.' },
      ],
    );

    const history = buildHistoryTurns(stored);
    const live = buildLiveTurn(run);
    const merged = mergeTurns(history, live, liveMatchContext(run, null, stored));

    expect(merged.map((t) => t.id)).toEqual(['m1', 'run:adm_join_merge']);
    const joined = merged[1];
    expect(joined.live).toBe(true);
    expect(joined.blocks[0]).toMatchObject({ kind: 'user', text: 'Audit the repository', steer: false });

    const allTools = activityBlocks(joined).flatMap((b) =>
      b.items.filter((i): i is Extract<typeof i, { kind: 'tool' }> => i.kind === 'tool'),
    );
    // call-0 from stored history survives; call-1 is upgraded to done once (not duplicated); call-2 is appended.
    expect(allTools.map((t) => [t.id, t.state])).toEqual([
      ['call-0', 'done'],
      ['call-1', 'done'],
      ['call-2', 'running'],
    ]);

    const allReasoning = activityBlocks(joined).flatMap((b) =>
      b.items.filter((i): i is Extract<typeof i, { kind: 'reasoning' }> => i.kind === 'reasoning').map((r) => r.text),
    );
    expect(allReasoning).toEqual(['First pass over the tree', 'Looking at imports next']);

    const replies = joined.blocks
      .filter((b): b is Extract<typeof b, { kind: 'reply' }> => b.kind === 'reply')
      .map((b) => b.text);
    // The earlier stored interim reply before call-1 stays once, and only the new tail
    // after call-2 is appended (never repeating "Checking src/a.ts").
    expect(replies).toEqual(['Checking src/a.ts', 'and running tests now.']);

    // When no activity sits between a stored reply and a longer live reply, the reply upgrades in place.
    const storedReplyTail: PersistedMessage[] = [
      ...earlier,
      { id: 3, role: 'user', content: 'Audit the repository', timestamp: 600 },
      { id: 4, role: 'assistant', content: 'Checking src/a.ts', timestamp: 610 },
    ];
    const growingRun = play(
      foreignRun({
        runId: 'adm_join_grow',
        origin: 'external',
        noticeKind: null,
        noticeText: 'Audit the repository',
        joined: true,
      }),
      [{ event: 'message.delta', delta: 'Checking src/a.ts and running tests now.' }],
    );
    const mergedGrow = mergeTurns(
      buildHistoryTurns(storedReplyTail),
      buildLiveTurn(growingRun),
      liveMatchContext(growingRun, null, storedReplyTail),
    );
    expect(
      mergedGrow[1].blocks
        .filter((b): b is Extract<typeof b, { kind: 'reply' }> => b.kind === 'reply')
        .map((b) => b.text),
    ).toEqual(['Checking src/a.ts and running tests now.']);
  });

  it('keeps activity blocks running and upgrades stored unknown tools when every live step is already stored', () => {
    // Stored history holds an unanswered tool call (buildHistoryTurns marks it `unknown`
    // and sets the activity block to `completed`). Live replay has only that same call,
    // still running (so `keptItems` in mergeJoinedTurn is empty).
    const storedWithRunningTool: PersistedMessage[] = [
      ...earlier,
      { id: 3, role: 'user', content: 'Run tests', timestamp: 600 },
      {
        id: 4,
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'call-1', function: { name: 'terminal', arguments: '{"command":"pnpm test"}' } }],
        timestamp: 605,
      },
    ];
    const runningCall = play(
      foreignRun({
        runId: 'adm_all_stored',
        origin: 'external',
        noticeKind: null,
        noticeText: 'Run tests',
        joined: true,
      }),
      [{ event: 'tool.started', tool: 'terminal', preview: 'pnpm test', tool_call_id: 'call-1' }],
    );
    const mergedRunning = mergeTurns(
      buildHistoryTurns(storedWithRunningTool),
      buildLiveTurn(runningCall),
      liveMatchContext(runningCall, null, storedWithRunningTool),
    );
    const runningActs = activityBlocks(mergedRunning[1]);
    expect(runningActs).toHaveLength(1);
    expect(runningActs[0].state).toBe('running');
    expect(runningActs[0].durationSec).toBeNull();
    expect(runningActs[0].items[0]).toMatchObject({ kind: 'tool', id: 'call-1', state: 'running' });

    // Once the tool is stored as done and the model is thinking or waiting on approval with
    // no newer items, the merged activity block still stays `running` so the status line draws.
    const storedDoneTool: PersistedMessage[] = [
      ...storedWithRunningTool,
      { id: 5, role: 'tool', tool_call_id: 'call-1', tool_name: 'terminal', content: 'ok', timestamp: 608 },
    ];
    const thinking = play(runningCall, [
      { event: 'tool.completed', tool: 'terminal', tool_call_id: 'call-1', duration: 3, result_preview: 'ok' },
    ]);
    const mergedThinking = mergeTurns(
      buildHistoryTurns(storedDoneTool),
      buildLiveTurn(thinking),
      liveMatchContext(thinking, null, storedDoneTool),
    );
    const thinkingActs = activityBlocks(mergedThinking[1]);
    expect(thinkingActs[0].state).toBe('running');
    expect(thinkingActs[0].durationSec).toBeNull();

    // When the joined turn stops or fails, the last activity block carries that outcome and
    // the whole-turn duration from the live run rather than a short stored block's duration.
    const stopped = play(runningCall, [{ event: 'run.cancelled' }]);
    const mergedStopped = mergeTurns(
      buildHistoryTurns(storedWithRunningTool),
      buildLiveTurn(stopped),
      liveMatchContext(stopped, null, storedWithRunningTool),
    );
    const stoppedActs = activityBlocks(mergedStopped[1]);
    expect(stoppedActs[0].state).toBe('stopped');
    expect(stoppedActs[0].durationSec).toBe(1);
    expect(stoppedActs[0].items[0]).toMatchObject({ kind: 'tool', id: 'call-1', state: 'unknown' });

    const stoppedAfterLongThink = applyRunStreamPayload(
      thinking,
      frame(thinking.runId, 99, { event: 'run.cancelled' }),
      thinking.startedAt + 180_000,
    );
    const mergedLongStopped = mergeTurns(
      buildHistoryTurns(storedDoneTool),
      buildLiveTurn(stoppedAfterLongThink),
      liveMatchContext(stoppedAfterLongThink, null, storedDoneTool),
    );
    const longStoppedActs = activityBlocks(mergedLongStopped[1]);
    expect(longStoppedActs[0].state).toBe('stopped');
    expect(longStoppedActs[0].durationSec).toBe(180);

    // When a stopped joined turn ends on a stored reply, the appended tail block also carries
    // the whole-turn duration.
    const storedWithReply: PersistedMessage[] = [
      ...storedDoneTool,
      { id: 6, role: 'assistant', content: 'Halfway done.', timestamp: 612 },
    ];
    const mergedStoppedTail = mergeTurns(
      buildHistoryTurns(storedWithReply),
      buildLiveTurn(stoppedAfterLongThink),
      liveMatchContext(stoppedAfterLongThink, null, storedWithReply),
    );
    const tailActs = activityBlocks(mergedStoppedTail[1]);
    expect(tailActs).toHaveLength(2);
    expect(tailActs[0].state).toBe('completed');
    expect(tailActs[1].state).toBe('stopped');
    expect(tailActs[1].durationSec).toBe(180);
  });

  it('deduplicates a joined automation notice once stored history loads it', () => {
    const run = play(
      foreignRun({
        runId: 'adm_join_wake',
        origin: 'automation',
        noticeKind: 'async_delegation_complete',
        noticeTitle: TITLE,
        noticeText: NOTICE,
        joined: true,
      }),
      [{ event: 'message.delta', delta: 'Summarizing the audit.' }],
    );

    const live = buildLiveTurn(run);
    // Before history loads the notice, the live turn opens with it and streams the reply.
    expect(live.noticeKind).toBe('async_delegation_complete');
    expect(activityBlocks(live)[0].items[0]).toMatchObject({ kind: 'status', text: TITLE });
    expect(live.blocks.filter((b) => b.kind === 'reply')).toMatchObject([{ text: 'Summarizing the audit.' }]);

    // Once stored history holds the notice turn (started recently or matching), the notice is not duplicated.
    const stored: PersistedMessage[] = [
      ...earlier,
      {
        id: 3,
        role: 'user',
        content: NOTICE,
        display_kind: 'async_delegation_complete',
        display_metadata: { display_text: TITLE },
        timestamp: 998,
      },
    ];
    const merged = mergeTurns(buildHistoryTurns(stored), live, liveMatchContext(run, null, stored));
    expect(merged.map((t) => t.id)).toEqual(['m1', 'run:adm_join_wake']);
    const notices = activityBlocks(merged[1]).flatMap((b) => b.items.filter((i) => i.kind === 'status'));
    expect(notices).toHaveLength(1);
    expect(merged[1].blocks.filter((b) => b.kind === 'reply')).toMatchObject([{ text: 'Summarizing the audit.' }]);
  });

  it('says when a turn waits for an answer', () => {
    const run = play(startRun('Pick a drink'), [
      { event: 'run.started' },
      { event: 'clarify.request', request_id: 'q1', question: 'Tea or\ncoffee?', choices: ['Tea', 'Coffee'] },
    ]);
    expect(describeLiveStatus(run)).toEqual({ label: 'Waiting for your answer', detail: 'Tea or coffee?', needsInput: true });
    const turn = buildLiveTurn(run);
    expect(turn.needsAnswer).toBe(true);
    expect(describeTurnAnnouncement(turn)).toBe('The agent is waiting for your answer.');
    const done = play(run, [{ event: 'run.completed', output: 'Tea it is.' }]);
    expect(buildLiveTurn(done).needsAnswer).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------
// Skill commands as the gateway stores them
// ---------------------------------------------------------------------------------------

describe('a stored skill command', () => {
  const HEADER =
    '[IMPORTANT: The user has invoked the "demo-skill" skill, indicating they want you to follow its instructions. The full skill content is loaded below.]';
  const BODY = '---\nname: demo-skill\n---\n\n# Demo\n\nSteps of the skill.\n\n[Skill directory: /workspace/skills/demo-skill]';
  const ASK = 'The user has provided the following instruction alongside the skill invocation: ';

  it('is shown as the command and the request the user typed', () => {
    expect(collapseSkillInvocation(`${HEADER}\n\n${BODY}\n\n${ASK}Check the demo app.`)).toBe(
      '/demo-skill Check the demo app.',
    );
    // A request of several lines is kept whole; a runtime note after it is not part of it.
    expect(collapseSkillInvocation(`${HEADER}\n\n${BODY}\n\n${ASK}First line\nsecond line\n\n[Runtime note: x]`)).toBe(
      '/demo-skill First line\nsecond line',
    );
    // The skill's own text may quote the same sentence: the request is the last one.
    expect(collapseSkillInvocation(`${HEADER}\n\n${BODY}\n${ASK}quoted in the skill\n\n${ASK}the real one`)).toBe(
      '/demo-skill the real one',
    );
  });

  it('is the bare command when nothing was asked', () => {
    expect(collapseSkillInvocation(`${HEADER}\n\n${BODY}`)).toBe('/demo-skill');
  });

  it('reads the request of several skills invoked together', () => {
    const bundle =
      '[IMPORTANT: The user has invoked the "/clean /work" skill bundle, loading 2 skills together. Treat every skill below as active guidance for this turn.]\n\n' +
      'Skills loaded: clean, work\n\nUser instruction: tidy the demo app\n\n[Loaded as part of the "/clean /work" skill bundle]\n\nUser instruction: quoted inside a skill';
    expect(collapseSkillInvocation(bundle)).toBe('/clean /work tidy the demo app');
  });

  it('leaves every other message as it is', () => {
    for (const text of ['Hello', '/demo-skill typed by hand', '[IMPORTANT: something else]', `${'[IMPORTANT: The user has invoked the '}no quotes`]) {
      expect(collapseSkillInvocation(text)).toBe(text);
    }
  });

  it('is the stored copy of the message that was sent', () => {
    const stored: PersistedMessage[] = [
      { id: 7, role: 'user', content: `${HEADER}\n\n${BODY}\n\n${ASK}Check the demo app.`, timestamp: 1001 },
      { id: 8, role: 'assistant', content: 'Checked.', timestamp: 1004 },
    ];
    const history = buildHistoryTurns(stored);
    expect(shape(history[0])).toEqual([{ user: '/demo-skill Check the demo app.', steer: false }, { reply: 'Checked.' }]);
    const run = startRun('/demo-skill Check the demo app.');
    expect(findLiveTurnInHistory(history, liveMatchContext(run, 6, stored))).toBe(0);
  });
});

describe('gateway display_content projection', () => {
  const RESTATED_PREFIX =
    '[STILL IN PROGRESS — this is the active request, restated after the compaction boundary because it was not finished yet. Continue it; do not start over.]';

  it('shows display_content instead of raw compaction restatement framing and reconciles with the live turn', () => {
    const stored: PersistedMessage[] = [
      {
        id: 42,
        role: 'user',
        content: `${RESTATED_PREFIX}\nFinish the demo migration.`,
        display_content: 'Finish the demo migration.',
        timestamp: 2001,
      },
      { id: 43, role: 'assistant', content: 'Done.', timestamp: 2005 },
    ];
    const history = buildHistoryTurns(stored);
    expect(shape(history[0])).toEqual([{ user: 'Finish the demo migration.', steer: false }, { reply: 'Done.' }]);
    const run = startRun('Finish the demo migration.');
    expect(findLiveTurnInHistory(history, liveMatchContext(run, 40, stored))).toBe(0);
  });

  it('preserves multimodal images from content when display_content is text-only', () => {
    const stored: PersistedMessage[] = [
      {
        id: 50,
        role: 'user',
        content: [
          { type: 'text', text: `${RESTATED_PREFIX}\nCheck this screenshot.` },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
        display_content: 'Check this screenshot.',
        timestamp: 2010,
      },
    ];
    const history = buildHistoryTurns(stored);
    const userBlock = history[0]?.blocks[0];
    expect(userBlock?.kind).toBe('user');
    if (userBlock?.kind === 'user') {
      expect(userBlock.text).toBe('Check this screenshot.');
      expect(userBlock.images).toEqual(['data:image/png;base64,AAAA']);
    }
  });
});

describe('buildHistoryTurns of work that is still going', () => {
  const call = (id: string, name = 'read_file') => ({ id, function: { name, arguments: '{"path":"src/a.ts"}' } });
  const tools = (turns: ReturnType<typeof buildHistoryTurns>) =>
    turns.flatMap((turn) =>
      turn.blocks.flatMap((block) =>
        block.kind === 'activity' ? block.items.flatMap((item) => (item.kind === 'tool' ? [item] : [])) : [],
      ),
    );
  const running: PersistedMessage[] = [
    { id: 1, role: 'user', content: 'Audit the module', timestamp: 100 },
    { id: 2, role: 'assistant', content: '', timestamp: 101, tool_calls: [call('call-1')] },
    { id: 3, role: 'tool', tool_call_id: 'call-1', content: 'ok', timestamp: 102 },
    // Its result never came, and the model was asked again all the same.
    { id: 4, role: 'assistant', content: '', timestamp: 103, tool_calls: [call('call-lost', 'terminal')] },
    { id: 5, role: 'assistant', content: '', timestamp: 104, tool_calls: [call('call-2'), call('call-3', 'search_files')] },
    { id: 6, role: 'tool', tool_call_id: 'call-3', content: '2 matches', timestamp: 105 },
  ];

  it('reads every unanswered call of a stored transcript as unknown', () => {
    const turns = buildHistoryTurns(running);
    expect(turns[turns.length - 1].outcome).toBe('completed');
    expect(tools(turns).map((item) => [item.id, item.state])).toEqual([
      ['call-1', 'done'],
      ['call-lost', 'unknown'],
      ['call-2', 'unknown'],
      ['call-3', 'done'],
    ]);
  });

  it('keeps only the unanswered calls of the newest assistant message running when open-ended', () => {
    const turns = buildHistoryTurns(running, { openEnded: true });
    expect(turns[turns.length - 1].outcome).toBe('running');
    expect(tools(turns).map((item) => [item.id, item.state])).toEqual([
      ['call-1', 'done'],
      // Left behind by an earlier message: not in flight, whatever became of it.
      ['call-lost', 'unknown'],
      // One of two made together is still out; the other has answered.
      ['call-2', 'running'],
      ['call-3', 'done'],
    ]);
  });

  it('has nothing running once the newest assistant message made no call', () => {
    const answered: PersistedMessage[] = [
      ...running.slice(0, 4),
      { id: 7, role: 'assistant', content: 'Still looking.', timestamp: 106 },
    ];
    expect(tools(buildHistoryTurns(answered, { openEnded: true })).map((item) => item.state)).toEqual([
      'done',
      'unknown',
    ]);
  });

  it('leaves the turns before the last one as they are stored, and a stopped last turn stopped', () => {
    const two: PersistedMessage[] = [
      { id: 1, role: 'user', content: 'First', timestamp: 100 },
      { id: 2, role: 'assistant', content: '', timestamp: 101, tool_calls: [call('call-a')] },
      { id: 3, role: 'user', content: 'Second', timestamp: 110 },
      { id: 4, role: 'assistant', content: '', timestamp: 111, tool_calls: [call('call-b')] },
    ];
    const turns = buildHistoryTurns(two, { openEnded: true });
    expect(turns.map((turn) => turn.outcome)).toEqual(['completed', 'running']);
    expect(tools(turns).map((item) => item.state)).toEqual(['unknown', 'running']);

    const stopped = buildHistoryTurns(
      [...two, { id: 5, role: 'assistant', content: '', display_kind: 'hidden', finish_reason: 'interrupted', timestamp: 112 }],
      { openEnded: true },
    );
    expect(stopped[1].outcome).toBe('stopped');
    expect(tools(stopped).map((item) => item.state)).toEqual(['unknown', 'unknown']);
  });
});

describe('unpersisted gateway command replies (ephemeral turns)', () => {
  function completedCommandRun(runId: string, command: string, output: string, startedAt: number): ActiveRunState {
    return {
      ...createInitialRunState({
        runId,
        agentId: 'agent-alpha',
        sessionId: 'sess-1',
        userText: command,
        sentText: command,
        nowMs: startedAt,
      }),
      status: 'completed',
      content: output,
      parts: [{ kind: 'text', id: 'text-0', text: output, at: startedAt + 10, endAt: startedAt + 10 }],
      endedAt: startedAt + 10,
      updatedAt: startedAt + 10,
    };
  }

  it('keeps unpersisted command replies in chronological order before later saved turns without duplicating', () => {
    const prior: PersistedMessage[] = [
      { id: 1, role: 'user', content: 'Hello', timestamp: 100 },
      { id: 2, role: 'assistant', content: 'Hi there', timestamp: 101 },
    ];
    const priorTurns = buildHistoryTurns(prior);

    const saveRun = completedCommandRun('adm_save', '/save', 'Usage: /save <format>', 200_000);
    const saveCtx = liveMatchContext(saveRun, 2, prior);
    expect(isRunPersistedInHistory(saveRun, priorTurns, prior, saveCtx)).toBe(false);
    const saveEphemeral = createEphemeralTurn(saveRun, 2, priorTurns.length, saveCtx)!;
    expect(saveEphemeral.turn.ephemeral).toBe(true);
    expect(saveEphemeral.turn.live).toBe(false);

    const statusRun = completedCommandRun('adm_status', '/status', 'Model: alpha-large', 210_000);
    const statusCtx = liveMatchContext(statusRun, 2, prior);
    expect(isRunPersistedInHistory(statusRun, priorTurns, prior, statusCtx)).toBe(false);
    const statusEphemeral = createEphemeralTurn(statusRun, 2, priorTurns.length, statusCtx)!;

    // Later a normal persisted turn arrives after both commands.
    const afterNormal: PersistedMessage[] = [
      ...prior,
      { id: 3, role: 'user', content: 'Next question', timestamp: 220 },
      { id: 4, role: 'assistant', content: 'Next answer', timestamp: 221 },
    ];
    const afterTurns = buildHistoryTurns(afterNormal);
    const kept = prunePersistedEphemeralTurns([saveEphemeral, statusEphemeral], afterTurns, afterNormal);
    expect(kept).toHaveLength(2);

    const merged = mergeTurns(afterTurns, null, null, kept);
    expect(merged.map((t) => (t.blocks[0] as UserBlock).text)).toEqual([
      'Hello',
      '/save',
      '/status',
      'Next question',
    ]);
    expect((merged[1].blocks[1] as ReplyBlock).text).toBe('Usage: /save <format>');
    expect((merged[2].blocks[1] as ReplyBlock).text).toBe('Model: alpha-large');
  });

  it('recognizes persisted prompt-rewriting turns and prunes delayed persistence without duplicates', () => {
    const prior: PersistedMessage[] = [
      { id: 1, role: 'user', content: 'Start', timestamp: 100 },
      { id: 2, role: 'assistant', content: 'Ready', timestamp: 101 },
    ];
    const planRun: ActiveRunState = {
      ...completedCommandRun('adm_plan', '/plan build tests', 'Here is the plan.', 200_000),
      persisted: true,
    };
    const storedAfter: PersistedMessage[] = [
      ...prior,
      { id: 3, role: 'user', content: '[Expanded plan prompt] build tests', timestamp: 201 },
      { id: 4, role: 'assistant', content: 'Here is the plan.', timestamp: 202 },
    ];
    const turnsAfter = buildHistoryTurns(storedAfter);

    // Persisted immediately on reload -> not treated as ephemeral.
    expect(isRunPersistedInHistory(planRun, turnsAfter, storedAfter, liveMatchContext(planRun, 2, storedAfter))).toBe(true);

    // If a reload raced before DB commit, it stays ephemeral briefly and prunes once stored.
    const earlyCtx = liveMatchContext(planRun, 2, prior);
    expect(isRunPersistedInHistory(planRun, buildHistoryTurns(prior), prior, earlyCtx)).toBe(false);
    const temporary = createEphemeralTurn(planRun, 2, 1, earlyCtx)!;
    expect(prunePersistedEphemeralTurns([temporary], turnsAfter, storedAfter)).toEqual([]);
  });
});

describe('historyTurnTimes memoization across streaming deltas', () => {
  it('scans unchanged messages once across repeated liveMatchContext calls and invalidates on change', () => {
    let roleReads = 0;
    const messages: PersistedMessage[] = [];
    for (let i = 0; i < 400; i += 1) {
      messages.push({
        id: i + 1,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: i % 2 === 0 ? `Question ${i}` : `Answer ${i}`,
        timestamp: 1_000 + i,
      });
    }
    const probe = messages[200];
    messages[200] = {
      id: probe.id,
      content: probe.content,
      timestamp: probe.timestamp,
      get role() {
        roleReads += 1;
        return 'user';
      },
    };

    const run = startRun('Live turn', 2_000_000);
    const firstCtx = liveMatchContext(run, 400, messages);
    for (let f = 1; f < 100; f += 1) {
      const nextCtx = liveMatchContext({ ...run, updatedAt: run.startedAt + f * 16 }, 400, messages);
      expect(nextCtx.turnStartedAt).toBe(firstCtx.turnStartedAt);
    }
    // Count-based win assertion: 100 streaming frames scan messages only once.
    expect(roleReads).toBe(1);
    expect(firstCtx.turnStartedAt?.m201).toBe(1_200);

    // Replacing the messages array recomputes immediately.
    const replaced: PersistedMessage[] = [
      ...messages,
      { id: 401, role: 'user', content: 'Fresh turn', timestamp: 1_500 },
    ];
    const afterReplace = liveMatchContext(run, 400, replaced);
    expect(roleReads).toBe(2);
    expect(afterReplace.turnStartedAt?.m401).toBe(1_500);

    // In-place array push also invalidates the cache.
    messages.push({ id: 402, role: 'user', content: 'Pushed turn', timestamp: 1_600 });
    const afterPush = historyTurnTimes(messages);
    expect(roleReads).toBe(3);
    expect(afterPush.m402).toBe(1_600);

    // Passing precomputed turnStartedAt avoids touching messages at all.
    const beforePrecomputed = roleReads;
    const precomputed = liveMatchContext(run, 402, messages, afterPush);
    expect(precomputed.turnStartedAt).toBe(afterPush);
    expect(roleReads).toBe(beforePrecomputed);
  });
});

describe('large tool payload fast paths with exact parity', () => {
  function referenceSummarizeToolArgs(raw: string): string {
    const oneLineRef = (s: string) => s.replace(/\s+/g, ' ').trim();
    const clipRef = (s: string) => (s.length > 200 ? `${s.slice(0, 199)}…` : s);
    const summarizeVal = (v: unknown): string => {
      if (typeof v === 'string') return oneLineRef(v);
      if (typeof v === 'number' || typeof v === 'boolean') return String(v);
      if (Array.isArray(v)) {
        const first = v.length > 0 ? summarizeVal(v[0]) : '';
        return v.length > 1 && first ? `${first} +${v.length - 1}` : first;
      }
      if (v && typeof v === 'object') return oneLineRef(JSON.stringify(v));
      return '';
    };
    const trimmed = raw.trim();
    let parsed: Record<string, unknown> | null = null;
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj = JSON.parse(trimmed) as unknown;
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsed = obj as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    }
    if (!parsed) return clipRef(oneLineRef(raw));
    for (const key of [
      'command',
      'code',
      'query',
      'pattern',
      'url',
      'urls',
      'path',
      'file_path',
      'goal',
      'prompt',
      'question',
      'name',
      'target',
      'message',
      'action',
      'text',
    ]) {
      const t = summarizeVal(parsed[key]);
      if (t) return clipRef(t);
    }
    for (const v of Object.values(parsed)) {
      if (typeof v === 'string' && v.trim()) return clipRef(oneLineRef(v));
    }
    return Object.keys(parsed).length === 0 ? '' : clipRef(oneLineRef(JSON.stringify(parsed)));
  }

  function referenceIsToolResultError(raw: string): boolean {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
    let data: Record<string, unknown>;
    try {
      const obj = JSON.parse(trimmed) as unknown;
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
      data = obj as Record<string, unknown>;
    } catch {
      return false;
    }
    if (typeof data.exit_code === 'number' && data.exit_code !== 0) return true;
    const message = data.error ?? data.message;
    const hasMessage = typeof message === 'string' ? message.trim().length > 0 : Boolean(message);
    if (data.success === false && hasMessage) return true;
    if ('error' in data) {
      const err = data.error;
      return typeof err === 'string' ? err.trim().length > 0 : Boolean(err);
    }
    return false;
  }

  it('avoids full JSON.parse calls when building history with large tool calls and results', () => {
    const bigContent = 'const row = { id: 1, label: "alpha" };\n'.repeat(3_000);
    const bigArgs = JSON.stringify({ path: 'src/lib/generated.ts', content: bigContent });
    const bigMatches = JSON.stringify({
      matches: Array.from({ length: 1_200 }, (_, i) => ({ id: i, path: `src/f_${i}.ts`, line: i })),
      total_count: 1_200,
      exit_code: 0,
    });
    const messages: PersistedMessage[] = [
      { id: 1, role: 'user', content: 'Update generated modules', timestamp: 100 },
    ];
    let nextId = 2;
    for (let i = 0; i < 20; i += 1) {
      messages.push({
        id: nextId++,
        role: 'assistant',
        content: '',
        tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'write_file', arguments: bigArgs } }],
        timestamp: 100 + i * 2,
      });
      messages.push({
        id: nextId++,
        role: 'tool',
        tool_call_id: `c${i}`,
        tool_name: 'write_file',
        content: bigMatches,
        timestamp: 101 + i * 2,
      });
    }
    messages.push({ id: nextId++, role: 'assistant', content: 'Done.', timestamp: 200 });

    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      const [turn] = buildHistoryTurns(messages);
      const toolItems = activityBlocks(turn)
        .flatMap((b) => b.items)
        .filter((item) => item.kind === 'tool');
      expect(toolItems).toHaveLength(20);
      expect(toolItems.every((item) => item.summary === 'src/lib/generated.ts' && item.state === 'done')).toBe(true);
      // Count-based win assertion: zero JSON.parse calls for 20 large tool pairs (40 payloads).
      expect(parseSpy).toHaveBeenCalledTimes(0);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('matches JSON.parse output byte-for-byte on edge-case large tool arguments', () => {
    const big = 'line_item = "quoted\value"\n'.repeat(4_000);
    const cases: Array<[string, string]> = [
      ['leading path + huge content', JSON.stringify({ path: 'src/app.ts', content: big })],
      ['huge content + trailing path', JSON.stringify({ content: big, path: 'src/tail.ts' })],
      ['huge code with escapes', JSON.stringify({ code: '# café "test"\n' + big, timeout: 30 })],
      ['unknown payload + trailing meta', JSON.stringify({ payload: big, meta: { count: 42, ok: true } })],
      ['trailing urls array', JSON.stringify({ content: big, urls: ['https://example.com/a', 'https://example.com/b'] })],
      ['escaped quotes & unicode in path', JSON.stringify({ path: 'dir/\"café\"\nfile.ts', content: big })],
      ['nested higher-priority key in head', JSON.stringify({ meta: { command: 'nested' }, path: 'top.ts', content: big })],
      ['nested higher-priority key in tail', JSON.stringify({ path: 'top.ts', content: big, meta: { command: 'nested' } })],
      ['duplicate primary key', `{"path":"first.ts","content":"${'a'.repeat(10_000)}","path":"second.ts"}`],
      ['unicode-escaped primary key', `{"path":"a.ts","\\u0063ommand":"npm test","content":"${'a'.repeat(10_000)}"}`],
      ['threshold boundary overlap (~4.2KB)', JSON.stringify({ pad: 'p'.repeat(600), path: 'src/edge.ts', content: 'x'.repeat(3_500), extra: 'tail' })],
      ['truncated json missing brace', `{"path":"src/a.ts","content":"${'x'.repeat(10_000)}`],
      ['malformed trailing comma', `{"path":"src/a.ts","content":"${'x'.repeat(10_000)}",}`],
      ['malformed escaped closing quote', `{"path":"src/a.ts","content":"${'x'.repeat(10_000)}\\"}`],
      ['malformed tail primitive', `{"pad":"${'x'.repeat(10_000)}","ok":truex}`],
      ['malformed unkeyed tail', `{"path":"src/a.ts","content":"${'x'.repeat(10_000)}" BROKEN}`],
      ['plain non-json text', 'plain text with   spaces\n' + 'x'.repeat(10_000)],
    ];
    for (const [label, raw] of cases) {
      expect(summarizeToolArgs(raw), label).toBe(referenceSummarizeToolArgs(raw));
    }
  });

  it('matches JSON.parse output on edge-case large tool results without false positives', () => {
    const big = '2026-12-27 INFO ok=true line=abcdef0123456789\n'.repeat(5_500);
    const cases: Array<[string, string, boolean, boolean]> = [
      // [label, payload, expectedError, expectZeroParse]
      ['trailing error after 250KB stdout', JSON.stringify({ stdout: big, error: 'failed at tail' }), true, false],
      ['trailing exit_code=2 after 250KB stdout', JSON.stringify({ stdout: big, exit_code: 2 }), true, false],
      ['trailing exit_code=0 after 250KB stdout', JSON.stringify({ stdout: big, exit_code: 0 }), false, true],
      ['trailing success=false with message', JSON.stringify({ stdout: big, success: false, message: 'denied' }), true, false],
      ['trailing success=false without message', JSON.stringify({ stdout: big, success: false }), false, false],
      ['fake nested error inside escaped string', JSON.stringify({ content: '{"error":true,"exit_code":9,"success":false}\n' + big + '{"error":"boom"}', exit_code: 0 }), false, true],
      ['fake error in nested head object', JSON.stringify({ nested: { error: true, exit_code: 2 }, content: big }), false, true],
      ['fake error in nested tail object', JSON.stringify({ content: big, nested: { error: true, note: 'a } in str' } }), false, true],
      ['content ending with escaped backslash', JSON.stringify({ content: big + '\\', exit_code: 0 }), false, true],
      ['duplicate error cleared at tail', `{"error":"first","pad":"${'a'.repeat(20_000)}","error":""}`, false, false],
      ['unicode-escaped error key at head', `{"\\u0065rror":"boom","pad":"${'a'.repeat(20_000)}"}`, true, false],
      ['unicode-escaped error key at tail', `{"pad":"${'a'.repeat(20_000)}","\\u0065rror":"boom"}`, true, false],
      ['BOM-prefixed error json', `\uFEFF{"stdout":"${'a'.repeat(20_000)}","exit_code":1}`, true, false],
      ['truncated json with exit_code=1', `{"stdout":"${'a'.repeat(20_000)}","exit_code":1`, false, true],
      ['malformed trailing comma with exit_code=1', `{"stdout":"${'a'.repeat(20_000)}","exit_code":1,}`, false, false],
      ['malformed escaped quote before brace', `{"stdout":"${'a'.repeat(20_000)}\\"}`, false, false],
    ];
    for (const [label, raw, expected, expectZeroParse] of cases) {
      expect(referenceIsToolResultError(raw), `reference(${label})`).toBe(expected);
      const spy = vi.spyOn(JSON, 'parse');
      try {
        expect(isToolResultError(raw), label).toBe(expected);
        if (expectZeroParse) expect(spy, `zero JSON.parse for ${label}`).toHaveBeenCalledTimes(0);
      } finally {
        spy.mockRestore();
      }
    }
  });
});

describe('a tool call id used twice in one turn', () => {
  const items = (messages: PersistedMessage[]) => activityBlocks(buildHistoryTurns(messages)[0]).flatMap((b) => b.items);
  const results = (list: ActivityItem[]) => list.map((item) => (item.kind === 'tool' ? [item.name, item.result] : null));

  it('gives every call a line of its own, with its own result', () => {
    const list = items([
      { id: 1, role: 'user', content: 'Go' },
      { id: 2, role: 'assistant', content: '', tool_calls: [toolCall('call_1', 'read_file', { path: 'a' })] },
      { id: 3, role: 'tool', tool_call_id: 'call_1', content: 'one' },
      { id: 4, role: 'assistant', content: '', tool_calls: [toolCall('call_1', 'patch', { path: 'b' })] },
      { id: 5, role: 'tool', tool_call_id: 'call_1', content: 'two' },
    ]);
    expect(results(list)).toEqual([['read_file', 'one'], ['patch', 'two']]);
    expect(new Set(list.map((item) => item.id)).size).toBe(2);
  });

  it('answers calls of one message in order', () => {
    const list = items([
      { id: 1, role: 'user', content: 'Go' },
      {
        id: 2,
        role: 'assistant',
        content: '',
        tool_calls: [toolCall('call_1', 'read_file', { path: 'a' }), toolCall('call_1', 'read_file', { path: 'b' })],
      },
      { id: 3, role: 'tool', tool_call_id: 'call_1', content: 'one' },
      { id: 4, role: 'tool', tool_call_id: 'call_1', content: 'two' },
    ]);
    expect(results(list)).toEqual([['read_file', 'one'], ['read_file', 'two']]);
    expect(new Set(list.map((item) => item.id)).size).toBe(2);
  });
});
