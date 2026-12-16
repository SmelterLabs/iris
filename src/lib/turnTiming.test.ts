import { describe, expect, it } from 'vitest';
import { applyPolledRunStatus, applyRunStreamPayload, createInitialRunState } from './runs';
import {
  advanceRunTiming,
  createRunTiming,
  endRunTimingWithoutStream,
  eventTime,
  eventTimeMs,
  finalTurnRate,
  generationMsSoFar,
  liveTurnRate,
  modelActiveMsSoFar,
  timeToFirstTokenMs,
} from './turnTiming';
import type { ActiveRunState, RunStreamPayload } from './types';

const T0 = 1_700_000_000_000;

describe('run generation timing', () => {
  it('reads the gateway timestamp in seconds and falls back to the arrival time', () => {
    expect(eventTimeMs({ timestamp: 1_700_000_000.25 }, 5)).toBe(1_700_000_000_250);
    expect(eventTimeMs({}, 5)).toBe(5);
    expect(eventTimeMs({ timestamp: 'soon' }, 5)).toBe(5);
    expect(eventTimeMs({ timestamp: 0 }, 5)).toBe(5);
    expect(eventTime({ timestamp: 1_700_000_000.25 }, 5)).toEqual({
      atMs: 1_700_000_000_250,
      fromGateway: true,
    });
    expect(eventTime({}, 5)).toEqual({ atMs: 5, fromGateway: false });
  });

  it('excludes the wait for the first token for pure streamed replies', () => {
    let t = createRunTiming(T0); // message sent
    t = advanceRunTiming(t, 'token', T0 + 2000, 20); // first token after 2 s
    t = advanceRunTiming(t, 'token', T0 + 6000, 380);
    t = advanceRunTiming(t, 'end', T0 + 7000);

    expect(timeToFirstTokenMs(t)).toBe(2000);
    expect(generationMsSoFar(t)).toBe(5000);
    expect(modelActiveMsSoFar(t)).toBe(7000);
    const rate = finalTurnRate(t, 250);
    expect(rate?.tokensPerSecond).toBe(50);
    expect(rate?.approximate).toBe(false);
    expect(rate?.basis).toBe('stream');
    expect(rate?.timeToFirstTokenMs).toBe(2000);
    expect(rate?.generationMs).toBe(5000);
  });

  it('excludes tool execution from both generation time and active model time', () => {
    let t = createRunTiming(T0);
    t = advanceRunTiming(t, 'start', T0);
    t = advanceRunTiming(t, 'token', T0 + 1000, 100); // call 1 generates 1 s..3 s
    t = advanceRunTiming(t, 'pause', T0 + 3000, 0, T0 + 3000, { unstreamedOutput: true }); // tool starts
    t = advanceRunTiming(t, 'resume', T0 + 13000); // tool finished after 10 s
    t = advanceRunTiming(t, 'token', T0 + 15000, 100); // call 2 first token after 2 s more
    t = advanceRunTiming(t, 'end', T0 + 18000);

    expect(generationMsSoFar(t)).toBe(2000 + 3000);
    // 3 s before tool + 5 s after tool; the 10 s tool stretch is excluded.
    expect(modelActiveMsSoFar(t)).toBe(3000 + 5000);
    // Time to first token is the first one of the run, not of a later call.
    expect(timeToFirstTokenMs(t)).toBe(1000);
    const rate = finalTurnRate(t, 160);
    expect(rate?.tokensPerSecond).toBe(20);
    expect(rate?.approximate).toBe(true);
    expect(rate?.basis).toBe('model_time');
    expect(rate?.generationMs).toBe(8000);
  });

  it('counts no generating time for a model call that streamed nothing before its tool', () => {
    let t = createRunTiming(T0);
    t = advanceRunTiming(t, 'pause', T0 + 4000);
    expect(generationMsSoFar(t)).toBe(0);
    expect(modelActiveMsSoFar(t)).toBe(4000);
    expect(timeToFirstTokenMs(t)).toBeNull();
  });

  it('measures the wait for the first token on the local clock, whatever the gateway clock says', () => {
    // The gateway's clock is 90 s ahead; the token arrived here 1.8 s after the message was sent.
    let t = createRunTiming(T0);
    t = advanceRunTiming(t, 'token', T0 + 91_800, 20, T0 + 1800);
    t = advanceRunTiming(t, 'end', T0 + 95_800, 0, T0 + 5800);
    expect(timeToFirstTokenMs(t)).toBe(1800);
    expect(generationMsSoFar(t)).toBe(4000);
    // Must not mix local sentAt with the skewed gateway clock.
    expect(modelActiveMsSoFar(t)).toBe(4000);
  });

  it('has no time to first token when the send time is unknown', () => {
    const t = advanceRunTiming(createRunTiming(), 'token', T0 + 2000, 20);
    expect(timeToFirstTokenMs(t)).toBeNull();
  });

  it('never measures negative time when events arrive out of order', () => {
    let t = createRunTiming();
    t = advanceRunTiming(t, 'token', T0 + 5000, 10);
    t = advanceRunTiming(t, 'end', T0 + 1000);
    expect(generationMsSoFar(t)).toBe(0);
    expect(modelActiveMsSoFar(t)).toBe(0);
  });

  it('reports no final rate without output tokens or with too little active time', () => {
    let t = createRunTiming();
    t = advanceRunTiming(t, 'token', T0, 10);
    t = advanceRunTiming(t, 'end', T0 + 50);
    expect(finalTurnRate(t, 40)).toBeNull();

    let longer = advanceRunTiming(createRunTiming(), 'token', T0, 10);
    longer = advanceRunTiming(longer, 'end', T0 + 4000);
    expect(finalTurnRate(longer, 0)).toBeNull();
    expect(finalTurnRate(longer, null)).toBeNull();
    expect(finalTurnRate(longer, undefined)).toBeNull();
  });

  it('estimates the live rate from streamed text, requires at least two chunks, and marks it approximate', () => {
    let t = createRunTiming(T0);
    t = advanceRunTiming(t, 'token', T0 + 1500, 200);
    // Even if another event advances the clock, a single chunk never flashes a live spike.
    t = advanceRunTiming(t, 'other', T0 + 2500);
    expect(liveTurnRate(t)).toBeNull();

    t = advanceRunTiming(t, 'token', T0 + 3500, 200); // 400 chars ≈ 100 tokens in 2 s across 2 chunks
    const rate = liveTurnRate(t);
    expect(rate?.tokensPerSecond).toBe(50);
    expect(rate?.approximate).toBe(true);
    expect(rate?.basis).toBe('live_estimate');
    expect(rate?.outputTokens).toBe(100);
    expect(rate?.timeToFirstTokenMs).toBe(1500);
  });

  it('closes an unfinished stretch at the last event and marks it approximate when the end was polled', () => {
    let t = createRunTiming();
    t = advanceRunTiming(t, 'token', T0, 120);
    t = advanceRunTiming(t, 'token', T0 + 3000, 120);
    const ended = endRunTimingWithoutStream(t);
    expect(generationMsSoFar(ended)).toBe(3000);
    expect(ended.approximate).toBe(true);
    const polledRate = finalTurnRate(ended, 60);
    expect(polledRate?.approximate).toBe(true);
    expect(polledRate?.basis).toBe('stream');

    // A run that already ended on the stream is left exact.
    const exact = advanceRunTiming(t, 'end', T0 + 4000);
    expect(endRunTimingWithoutStream(exact).approximate).toBe(false);
  });

  it('falls back to active model time when output_tokens vastly exceeds streamed characters (hidden reasoning)', () => {
    // Model thinks silently for 20s, then streams a short 0.75s final reply (120 chars ≈ 30 tokens)
    // while reporting 2,200 total output tokens.
    let t = createRunTiming(T0);
    t = advanceRunTiming(t, 'start', T0);
    t = advanceRunTiming(t, 'token', T0 + 20_000, 40);
    t = advanceRunTiming(t, 'token', T0 + 20_350, 40);
    t = advanceRunTiming(t, 'token', T0 + 20_750, 40);
    t = advanceRunTiming(t, 'end', T0 + 20_750);

    const rate = finalTurnRate(t, 2200);
    expect(rate).not.toBeNull();
    // Must NEVER divide 2200 / 0.75 = 2933 t/s.
    expect(rate!.tokensPerSecond).toBeLessThan(150);
    expect(rate!.tokensPerSecond).toBeCloseTo(2200 / 20.75, 1);
    expect(rate!.approximate).toBe(true);
    expect(rate!.basis).toBe('model_time');
    expect(rate!.generationMs).toBe(20_750);
  });

  it('falls back to active model time for buffered / bursty providers flushing chunks at turn end', () => {
    // 12s model call where the provider flushes 600 tokens (~2400 chars) in 3 chunks over 300ms.
    let t = createRunTiming(T0);
    t = advanceRunTiming(t, 'start', T0);
    t = advanceRunTiming(t, 'token', T0 + 12_000, 800);
    t = advanceRunTiming(t, 'token', T0 + 12_150, 800);
    t = advanceRunTiming(t, 'token', T0 + 12_300, 800);
    t = advanceRunTiming(t, 'end', T0 + 12_300);

    const rate = finalTurnRate(t, 600);
    expect(rate).not.toBeNull();
    // Must not divide 600 / 0.3 = 2000 t/s.
    expect(rate!.tokensPerSecond).toBeCloseTo(600 / 12.3, 1);
    expect(rate!.approximate).toBe(true);
    expect(rate!.basis).toBe('model_time');
  });
});

function frame(runId: string, seq: number, body: Record<string, unknown>): RunStreamPayload {
  return {
    agentId: 'agent-alpha',
    runId,
    kind: 'frame',
    frame: { event: null, id: String(seq), data: JSON.stringify(body), json: { ...body, seq } },
    error: null,
  };
}

function startRun(overrides: Partial<Parameters<typeof createInitialRunState>[0]> = {}): ActiveRunState {
  return createInitialRunState({
    runId: 'run_1',
    agentId: 'agent-alpha',
    sessionId: 'sess_1',
    userText: 'Summarize the repo',
    nowMs: T0,
    ...overrides,
  });
}

describe('timing through the run reducer', () => {
  const seconds = (offset: number) => T0 / 1000 + offset;

  it('measures a tool turn from gateway timestamps using active model time, whenever the frames arrive', () => {
    const events: Array<Record<string, unknown>> = [
      { event: 'run.started', timestamp: seconds(0) },
      { event: 'message.delta', delta: 'Looking at the repository. ', timestamp: seconds(1) },
      { event: 'tool.started', tool: 'terminal', tool_call_id: 'call_1', timestamp: seconds(2) },
      { event: 'tool.completed', tool: 'terminal', tool_call_id: 'call_1', timestamp: seconds(9) },
      { event: 'reasoning.available', text: 'The status is clean.', timestamp: seconds(10) },
      { event: 'message.delta', delta: 'It is clean.', timestamp: seconds(12) },
      {
        event: 'run.completed',
        output: 'Looking at the repository. It is clean.',
        usage: { input_tokens: 900, output_tokens: 120, total_tokens: 1020 },
        timestamp: seconds(13),
      },
    ];
    let state = startRun();
    // All frames arrive in one burst long after the fact, as after a reconnect.
    events.forEach((body, index) => {
      state = applyRunStreamPayload(state, frame('run_1', index + 1, body), T0 + 60_000);
    });

    expect(state.status).toBe('completed');
    // The first token reached this window with the burst, a minute after sending.
    expect(timeToFirstTokenMs(state.timing)).toBe(60_000);
    // 1 s before the tool, then 3 s from the reasoning to the end.
    expect(generationMsSoFar(state.timing)).toBe(4000);
    // Active model time: 2 s before the tool + 4 s after the tool (7 s tool execution excluded).
    expect(modelActiveMsSoFar(state.timing)).toBe(6000);
    const rate = finalTurnRate(state.timing, state.usage?.output_tokens);
    expect(rate?.tokensPerSecond).toBe(20);
    expect(rate?.approximate).toBe(true);
    expect(rate?.basis).toBe('model_time');
    expect(rate?.generationMs).toBe(6000);
  });

  it('reproduces the multi-tool + short final reply bug and reports realistic model-time t/s instead of 2931 t/s', () => {
    let state = startRun();
    state = applyRunStreamPayload(state, frame('run_1', 1, { event: 'message.start' }), T0);
    // Model spends 15s thinking and calling a tool
    state = applyRunStreamPayload(
      state,
      frame('run_1', 2, { event: 'tool.start', tool: 'terminal', tool_call_id: 'tc_1' }),
      T0 + 15_000,
    );
    // Tool executes for 10s (excluded)
    state = applyRunStreamPayload(
      state,
      frame('run_1', 3, { event: 'tool.complete', tool: 'terminal', tool_call_id: 'tc_1' }),
      T0 + 25_000,
    );
    // Model spends another 30s thinking, then streams a short final reply in 0.75s
    state = applyRunStreamPayload(
      state,
      frame('run_1', 4, { event: 'message.delta', delta: 'All checks passed. ' }),
      T0 + 55_000,
    );
    state = applyRunStreamPayload(
      state,
      frame('run_1', 5, { event: 'message.delta', delta: 'Ready to ship.' }),
      T0 + 55_750,
    );
    state = applyRunStreamPayload(
      state,
      frame('run_1', 6, {
        event: 'message.complete',
        status: 'completed',
        output: 'All checks passed. Ready to ship.',
        usage: { input_tokens: 12_000, output_tokens: 2200, total_tokens: 14_200 },
      }),
      T0 + 55_750,
    );

    expect(generationMsSoFar(state.timing)).toBe(750);
    expect(modelActiveMsSoFar(state.timing)).toBe(15_000 + 30_750);
    const rate = finalTurnRate(state.timing, state.usage?.output_tokens);
    expect(rate).not.toBeNull();
    // 2200 / 45.75 ≈ 48.1 t/s, never 2200 / 0.75 = 2933 t/s.
    expect(rate!.tokensPerSecond).toBeCloseTo(2200 / 45.75, 1);
    expect(rate!.approximate).toBe(true);
    expect(rate!.basis).toBe('model_time');
    expect(rate!.generationMs).toBe(45_750);
  });

  it('counts streamed reasoning.delta followed by message.delta accurately for both live and final rates', () => {
    let state = startRun();
    state = applyRunStreamPayload(state, frame('run_1', 1, { event: 'message.start' }), T0);
    state = applyRunStreamPayload(
      state,
      frame('run_1', 2, { event: 'reasoning.delta', delta: 'a'.repeat(200) }),
      T0 + 1000,
    );
    state = applyRunStreamPayload(
      state,
      frame('run_1', 3, { event: 'reasoning.delta', delta: 'b'.repeat(400) }),
      T0 + 4000,
    );
    // Live rate works smoothly while reasoning is streaming.
    const midReasoningRate = liveTurnRate(state.timing);
    expect(midReasoningRate).not.toBeNull();
    expect(midReasoningRate!.tokensPerSecond).toBeCloseTo(150 / 3, 1);
    expect(midReasoningRate!.basis).toBe('live_estimate');

    state = applyRunStreamPayload(
      state,
      frame('run_1', 4, { event: 'message.delta', delta: 'c'.repeat(400) }),
      T0 + 7000,
    );
    state = applyRunStreamPayload(
      state,
      frame('run_1', 5, { event: 'message.delta', delta: 'd'.repeat(200) }),
      T0 + 9000,
    );
    // A recap reasoning.available after streamed reasoning.delta must not double-count or degrade basis.
    state = applyRunStreamPayload(
      state,
      frame('run_1', 6, { event: 'reasoning.available', text: 'a'.repeat(200) + 'b'.repeat(400) }),
      T0 + 9000,
    );
    state = applyRunStreamPayload(
      state,
      frame('run_1', 7, {
        event: 'message.complete',
        status: 'completed',
        output: 'c'.repeat(400) + 'd'.repeat(200),
        usage: { input_tokens: 500, output_tokens: 320, total_tokens: 820 },
      }),
      T0 + 9000,
    );

    expect(state.timing.streamedChars).toBe(1200);
    expect(generationMsSoFar(state.timing)).toBe(8000);
    const rate = finalTurnRate(state.timing, state.usage?.output_tokens);
    expect(rate).not.toBeNull();
    expect(rate!.tokensPerSecond).toBe(40);
    expect(rate!.approximate).toBe(false);
    expect(rate!.basis).toBe('stream');
    expect(rate!.generationMs).toBe(8000);
  });

  it('excludes parallel tool execution wall time from modelActiveMs until every tool in the round completes', () => {
    let state = startRun();
    state = applyRunStreamPayload(state, frame('run_1', 1, { event: 'message.start' }), T0);
    // 4 s LLM time before calling 3 tools in parallel
    state = applyRunStreamPayload(
      state,
      frame('run_1', 2, { event: 'tool.start', tool: 'read_file', tool_call_id: 'tc_1' }),
      T0 + 4000,
    );
    state = applyRunStreamPayload(
      state,
      frame('run_1', 3, { event: 'tool.start', tool: 'read_file', tool_call_id: 'tc_2' }),
      T0 + 4010,
    );
    state = applyRunStreamPayload(
      state,
      frame('run_1', 4, { event: 'tool.start', tool: 'search_files', tool_call_id: 'tc_3' }),
      T0 + 4020,
    );
    // First two tools finish; third is still running -> model MUST stay paused.
    state = applyRunStreamPayload(
      state,
      frame('run_1', 5, { event: 'tool.complete', tool: 'read_file', tool_call_id: 'tc_1' }),
      T0 + 10_000,
    );
    expect(state.timing.paused).toBe(true);
    state = applyRunStreamPayload(
      state,
      frame('run_1', 6, { event: 'tool.complete', tool: 'read_file', tool_call_id: 'tc_2' }),
      T0 + 15_000,
    );
    expect(state.timing.paused).toBe(true);
    // Final tool completes at T0 + 24s -> model resumes!
    state = applyRunStreamPayload(
      state,
      frame('run_1', 7, { event: 'tool.complete', tool: 'search_files', tool_call_id: 'tc_3' }),
      T0 + 24_000,
    );
    expect(state.timing.paused).toBe(false);
    // 6 s more LLM time -> completion at T0 + 30s
    state = applyRunStreamPayload(
      state,
      frame('run_1', 8, { event: 'message.delta', delta: 'Done.' }),
      T0 + 29_500,
    );
    state = applyRunStreamPayload(
      state,
      frame('run_1', 9, {
        event: 'message.complete',
        status: 'completed',
        output: 'Done.',
        usage: { output_tokens: 500 },
      }),
      T0 + 30_000,
    );

    // 4 s before tools + 6 s after tools = 10 s active model time (20 s parallel tool wait excluded).
    expect(modelActiveMsSoFar(state.timing)).toBe(10_000);
    const rate = finalTurnRate(state.timing, state.usage?.output_tokens);
    expect(rate?.tokensPerSecond).toBe(50);
    expect(rate?.approximate).toBe(true);
    expect(rate?.basis).toBe('model_time');
  });

  it('reports model-time t/s for a non-streamed / single-chunk reply instead of showing a dash', () => {
    let state = startRun();
    state = applyRunStreamPayload(state, frame('run_1', 1, { event: 'message.start' }), T0);
    state = applyRunStreamPayload(
      state,
      frame('run_1', 2, {
        event: 'message.complete',
        status: 'completed',
        output: 'Here is the complete non-streamed answer.',
        usage: { input_tokens: 400, output_tokens: 300, total_tokens: 700 },
      }),
      T0 + 5000,
    );

    expect(generationMsSoFar(state.timing)).toBe(0);
    expect(modelActiveMsSoFar(state.timing)).toBe(5000);
    const rate = finalTurnRate(state.timing, state.usage?.output_tokens);
    expect(rate).not.toBeNull();
    expect(rate!.tokensPerSecond).toBe(60);
    expect(rate!.approximate).toBe(true);
    expect(rate!.basis).toBe('model_time');
    expect(rate!.generationMs).toBe(5000);
  });

  it('excludes approval and clarify question wait time from both generationMs and modelActiveMs', () => {
    let state = startRun();
    state = applyRunStreamPayload(state, frame('run_1', 1, { event: 'message.start' }), T0);
    state = applyRunStreamPayload(
      state,
      frame('run_1', 2, { event: 'message.delta', delta: 'Checking.' }),
      T0 + 1000,
    );
    state = applyRunStreamPayload(
      state,
      frame('run_1', 3, { event: 'approval.request', request_id: 'a1', command: 'ls' }),
      T0 + 2000,
    );
    // User waits 88s to approve
    state = applyRunStreamPayload(
      state,
      frame('run_1', 4, { event: 'approval.responded', request_id: 'a1' }),
      T0 + 90_000,
    );
    // Model works 3s then asks a clarify question
    state = applyRunStreamPayload(
      state,
      frame('run_1', 5, {
        event: 'clarify.request',
        request_id: 'q1',
        question: 'Which environment?',
        choices: ['staging', 'prod'],
      }),
      T0 + 93_000,
    );
    // User waits 40s to answer
    state = applyRunStreamPayload(
      state,
      frame('run_1', 6, { event: 'clarify.settled', request_id: 'q1' }),
      T0 + 133_000,
    );
    // Model works 5s and finishes
    state = applyRunStreamPayload(
      state,
      frame('run_1', 7, {
        event: 'message.complete',
        status: 'completed',
        output: 'Deployed to staging.',
        usage: { output_tokens: 500 },
      }),
      T0 + 138_000,
    );

    expect(generationMsSoFar(state.timing)).toBe(1000);
    // 2s + 3s + 5s = 10s model active time; 88s approval + 40s clarify excluded.
    expect(modelActiveMsSoFar(state.timing)).toBe(10_000);
    const rate = finalTurnRate(state.timing, state.usage?.output_tokens);
    expect(rate?.tokensPerSecond).toBe(50);
    expect(rate?.basis).toBe('model_time');
  });

  it('does not fabricate an inflated rate from a joined / replayed run burst', () => {
    let state = startRun({ joined: true, origin: 'external' });
    // `session.events.since` replays events in a tight local-timestamp burst (no gateway timestamps).
    state = applyRunStreamPayload(state, frame('run_1', 1, { event: 'message.start' }), T0 + 1);
    state = applyRunStreamPayload(
      state,
      frame('run_1', 2, { event: 'message.delta', delta: 'x'.repeat(2000) }),
      T0 + 2,
    );
    state = applyRunStreamPayload(
      state,
      frame('run_1', 3, { event: 'message.delta', delta: 'y'.repeat(2000) }),
      T0 + 3,
    );
    // Even if a live delta and completion arrive 500ms later, earlier tokens came from before joining.
    state = applyRunStreamPayload(
      state,
      frame('run_1', 4, { event: 'message.delta', delta: 'z'.repeat(200) }),
      T0 + 503,
    );
    expect(liveTurnRate(state.timing)).toBeNull();

    state = applyRunStreamPayload(
      state,
      frame('run_1', 5, {
        event: 'message.complete',
        status: 'completed',
        output: 'done',
        usage: { output_tokens: 1500 },
      }),
      T0 + 550,
    );
    expect(finalTurnRate(state.timing, state.usage?.output_tokens)).toBeNull();
  });

  it('does not count a replayed frame twice', () => {
    let state = startRun();
    const delta = frame('run_1', 1, { event: 'message.delta', delta: 'x'.repeat(100), timestamp: seconds(1) });
    state = applyRunStreamPayload(state, delta);
    state = applyRunStreamPayload(state, delta);
    expect(state.timing.streamedChars).toBe(100);
    expect(state.timing.tokenEvents).toBe(1);
  });

  it('marks the rate approximate when the end of the run came from polling', () => {
    let state = startRun();
    state = applyRunStreamPayload(state, frame('run_1', 1, { event: 'message.delta', delta: 'x'.repeat(200), timestamp: seconds(1) }));
    state = applyRunStreamPayload(state, frame('run_1', 2, { event: 'message.delta', delta: 'x'.repeat(200), timestamp: seconds(5) }));
    state = applyPolledRunStatus(state, {
      status: 'completed',
      output: 'x'.repeat(400),
      usage: { output_tokens: 100 },
    });
    const rate = finalTurnRate(state.timing, state.usage?.output_tokens);
    expect(rate?.tokensPerSecond).toBe(25);
    expect(rate?.approximate).toBe(true);
    expect(rate?.basis).toBe('stream');
  });
});
