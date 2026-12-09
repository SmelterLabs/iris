import { describe, expect, it } from 'vitest';
import { applyPolledRunStatus, applyRunStreamPayload, createInitialRunState } from './runs';
import {
  advanceRunTiming,
  createRunTiming,
  endRunTimingWithoutStream,
  eventTimeMs,
  finalTurnRate,
  generationMsSoFar,
  liveTurnRate,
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
  });

  it('excludes the wait for the first token', () => {
    let t = createRunTiming(T0); // message sent
    t = advanceRunTiming(t, 'token', T0 + 2000, 20); // first token after 2 s
    t = advanceRunTiming(t, 'token', T0 + 6000, 380);
    t = advanceRunTiming(t, 'end', T0 + 7000);

    expect(timeToFirstTokenMs(t)).toBe(2000);
    expect(generationMsSoFar(t)).toBe(5000);
    const rate = finalTurnRate(t, 250);
    expect(rate?.tokensPerSecond).toBe(50);
    expect(rate?.approximate).toBe(false);
    expect(rate?.timeToFirstTokenMs).toBe(2000);
    expect(rate?.generationMs).toBe(5000);
  });

  it('excludes tool execution and the wait before each later model call', () => {
    let t = createRunTiming(T0);
    t = advanceRunTiming(t, 'token', T0 + 1000, 100); // call 1 generates 1 s..3 s
    t = advanceRunTiming(t, 'pause', T0 + 3000); // tool starts
    t = advanceRunTiming(t, 'other', T0 + 13000); // tool finished after 10 s
    t = advanceRunTiming(t, 'token', T0 + 15000, 100); // call 2 first token after 2 s more
    t = advanceRunTiming(t, 'end', T0 + 18000);

    expect(generationMsSoFar(t)).toBe(2000 + 3000);
    // Time to first token is the first one of the run, not of a later call.
    expect(timeToFirstTokenMs(t)).toBe(1000);
    expect(finalTurnRate(t, 100)?.tokensPerSecond).toBe(20);
  });

  it('counts no generating time for a model call that streamed nothing before its tool', () => {
    let t = createRunTiming(T0);
    t = advanceRunTiming(t, 'pause', T0 + 4000);
    expect(generationMsSoFar(t)).toBe(0);
    expect(timeToFirstTokenMs(t)).toBeNull();
  });

  it('measures the wait for the first token on the local clock, whatever the gateway clock says', () => {
    // The gateway's clock is 90 s ahead; the token arrived here 1.8 s after the message was sent.
    let t = createRunTiming(T0);
    t = advanceRunTiming(t, 'token', T0 + 91_800, 20, T0 + 1800);
    t = advanceRunTiming(t, 'end', T0 + 95_800, 0, T0 + 5800);
    expect(timeToFirstTokenMs(t)).toBe(1800);
    expect(generationMsSoFar(t)).toBe(4000);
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
  });

  it('reports no final rate without output tokens or with too little generating time', () => {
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

  it('estimates the live rate from streamed text and always marks it approximate', () => {
    let t = createRunTiming(T0);
    t = advanceRunTiming(t, 'token', T0 + 1500, 0);
    expect(liveTurnRate(t)).toBeNull(); // nothing measurable yet

    t = advanceRunTiming(t, 'token', T0 + 3500, 400); // 400 chars ≈ 100 tokens in 2 s
    const rate = liveTurnRate(t);
    expect(rate?.tokensPerSecond).toBe(50);
    expect(rate?.approximate).toBe(true);
    expect(rate?.outputTokens).toBe(100);
    expect(rate?.timeToFirstTokenMs).toBe(1500);
  });

  it('closes an unfinished stretch at the last event and marks it approximate when the end was polled', () => {
    let t = createRunTiming();
    t = advanceRunTiming(t, 'token', T0, 40);
    t = advanceRunTiming(t, 'token', T0 + 3000, 40);
    const ended = endRunTimingWithoutStream(t);
    expect(generationMsSoFar(ended)).toBe(3000);
    expect(ended.approximate).toBe(true);
    expect(finalTurnRate(ended, 60)?.approximate).toBe(true);

    // A run that already ended on the stream is left exact.
    const exact = advanceRunTiming(t, 'end', T0 + 4000);
    expect(endRunTimingWithoutStream(exact).approximate).toBe(false);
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

function startRun(): ActiveRunState {
  return createInitialRunState({
    runId: 'run_1',
    agentId: 'agent-alpha',
    sessionId: 'sess_1',
    userText: 'Summarize the repo',
    nowMs: T0,
  });
}

describe('timing through the run reducer', () => {
  const seconds = (offset: number) => T0 / 1000 + offset;

  it('measures a tool turn from gateway timestamps, whenever the frames arrive', () => {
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
    const rate = finalTurnRate(state.timing, state.usage?.output_tokens);
    expect(rate?.tokensPerSecond).toBe(30);
    expect(rate?.approximate).toBe(false);
  });

  it('pauses generation while waiting for an approval', () => {
    let state = startRun();
    state = applyRunStreamPayload(state, frame('run_1', 1, { event: 'message.delta', delta: 'Checking.', timestamp: seconds(1) }));
    state = applyRunStreamPayload(state, frame('run_1', 2, { event: 'approval.request', command: 'ls', timestamp: seconds(2) }));
    state = applyRunStreamPayload(state, frame('run_1', 3, { event: 'approval.responded', timestamp: seconds(90) }));
    expect(generationMsSoFar(state.timing)).toBe(1000);
  });

  it('does not count a replayed frame twice', () => {
    let state = startRun();
    const delta = frame('run_1', 1, { event: 'message.delta', delta: 'x'.repeat(100), timestamp: seconds(1) });
    state = applyRunStreamPayload(state, delta);
    state = applyRunStreamPayload(state, delta);
    expect(state.timing.streamedChars).toBe(100);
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
  });
});
