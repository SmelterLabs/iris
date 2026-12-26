import { describe, expect, it, vi } from 'vitest';
import { applyRunStreamPayload, createInitialRunState } from './runs';
import {
  applyCoalescedRunEvents,
  createStreamCoalescer,
  HIDDEN_FLUSH_FALLBACK_MS,
  isCoalescableStreamDelta,
  MIN_FRAME_INTERVAL_MS,
  type QueuedRunEvent,
} from './streamCoalescer';
import type { ActiveRunState, RunStreamPayload } from './types';

function framePayload(
  runId: string,
  seq: number,
  body: Record<string, unknown>,
  eventField: string | null = null,
): RunStreamPayload {
  return {
    agentId: 'agent-alpha',
    runId,
    kind: 'frame',
    frame: {
      event: eventField,
      id: String(seq),
      data: JSON.stringify(body),
      json: { ...body, seq },
    },
    error: null,
  };
}

function makeRun(runId = 'run-1', sessionId = 'sess-1', nowMs = 1000): ActiveRunState {
  return createInitialRunState({
    runId,
    agentId: 'agent-alpha',
    sessionId,
    userText: 'Explain it',
    nowMs,
  });
}

function makeFakeScheduler() {
  let nextFrameId = 1;
  let nextTimerId = 1;
  const frames = new Map<number, () => void>();
  const timers = new Map<number, { cb: () => void; ms: number }>();
  let hidden = false;
  const visListeners = new Set<() => void>();

  return {
    frames,
    timers,
    visListeners,
    setHidden(value: boolean) {
      hidden = value;
      for (const fn of [...visListeners]) fn();
    },
    options: {
      isHidden: () => hidden,
      scheduleFrame: (cb: () => void) => {
        const id = nextFrameId++;
        frames.set(id, cb);
        return id;
      },
      cancelFrame: (id: number) => {
        frames.delete(id);
      },
      scheduleTimer: (cb: () => void, ms: number) => {
        const id = nextTimerId++;
        timers.set(id, { cb, ms });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      cancelTimer: (id: ReturnType<typeof setTimeout>) => {
        timers.delete(id as unknown as number);
      },
      onVisibilityChange: (cb: () => void) => {
        visListeners.add(cb);
        return () => visListeners.delete(cb);
      },
    },
    runFrames() {
      const entries = [...frames.entries()];
      frames.clear();
      for (const [, cb] of entries) cb();
    },
    runTimers() {
      const entries = [...timers.entries()];
      timers.clear();
      for (const [, entry] of entries) entry.cb();
    },
  };
}

describe('isCoalescableStreamDelta', () => {
  it('matches only high-frequency streaming delta frames and never terminal/state events', () => {
    expect(isCoalescableStreamDelta(framePayload('r1', 1, { event: 'message.delta', delta: 'a' }))).toBe(true);
    expect(isCoalescableStreamDelta(framePayload('r1', 2, { event: 'assistant.delta', delta: 'b' }))).toBe(true);
    expect(isCoalescableStreamDelta(framePayload('r1', 3, { event: 'reasoning.delta', delta: 'c' }))).toBe(true);
    expect(isCoalescableStreamDelta(framePayload('r1', 4, { event: 'tool.delta', delta: 'd' }))).toBe(true);
    expect(isCoalescableStreamDelta(framePayload('r1', 5, { event: 'tool.output.delta', delta: 'e' }))).toBe(true);
    // Falls back to SSE frame.event when json.event is absent
    expect(
      isCoalescableStreamDelta({
        agentId: 'agent-alpha',
        runId: 'r1',
        kind: 'frame',
        frame: { event: 'message.delta', id: '6', data: '{}', json: {} },
        error: null,
      }),
    ).toBe(true);

    for (const ev of [
      'message.start',
      'run.started',
      'message.complete',
      'run.completed',
      'run.cancelled',
      'run.failed',
      'run.interrupted',
      'tool.started',
      'tool.start',
      'tool.completed',
      'tool.complete',
      'tool.failed',
      'approval.request',
      'approval.settled',
      'clarify.request',
      'reasoning.available',
      'model.route',
      'unknown.event',
    ]) {
      expect(isCoalescableStreamDelta(framePayload('r1', 10, { event: ev })), ev).toBe(false);
    }
    expect(
      isCoalescableStreamDelta({ agentId: 'a', runId: 'r1', kind: 'error', frame: null, error: 'drop' }),
    ).toBe(false);
    expect(
      isCoalescableStreamDelta({ agentId: 'a', runId: 'r1', kind: 'closed', frame: null, error: null }),
    ).toBe(false);
  });
});

describe('createStreamCoalescer', () => {
  it('collapses 100 burst message.delta events in one frame into 1 commit with exact text, seq, and timing', () => {
    const sched = makeFakeScheduler();
    let clock = 2000;
    let state = makeRun('run-1', 'sess-1', 1000);
    let reference = makeRun('run-1', 'sess-1', 1000);
    const commits: ActiveRunState[] = [];

    const coalescer = createStreamCoalescer({
      ...sched.options,
      now: () => clock,
      onFlush(_key, events) {
        state = applyCoalescedRunEvents(state, events);
        commits.push(state);
      },
    });

    for (let i = 1; i <= 100; i += 1) {
      clock = 2000 + i * 2;
      const payload = framePayload('run-1', i, { event: 'message.delta', delta: `t${i} ` });
      coalescer.enqueue('agent-alpha:sess-1', payload);
      reference = applyRunStreamPayload(reference, payload, clock);
    }

    expect(commits).toHaveLength(0);
    expect(coalescer.pendingCount()).toBe(100);
    expect(sched.frames.size).toBe(1);
    expect(sched.timers.size).toBe(1);

    sched.runFrames();

    expect(commits).toHaveLength(1);
    expect(coalescer.pendingCount()).toBe(0);
    // rAF winning cancels the armed 80 ms fallback timer so nothing fires twice
    expect([...sched.timers.values()].filter((t) => t.ms > 0)).toHaveLength(0);
    expect(state).toEqual(reference);
    expect(state.lastSeq).toBe(100);
    expect(state.timing.firstTokenSeenAt).toBe(2002);
    expect(state.timing.tokenEvents).toBe(100);
    coalescer.destroy();
  });

  it('flushes buffered deltas synchronously in strict order before non-delta or terminal events', () => {
    const sched = makeFakeScheduler();
    const log: string[] = [];
    let state = makeRun('run-1', 'sess-1', 1000);

    const coalescer = createStreamCoalescer({
      ...sched.options,
      now: () => 2500,
      onFlush(_key, events) {
        state = applyCoalescedRunEvents(state, events);
        log.push(`deltas:${state.content}|seq:${state.lastSeq}`);
      },
    });

    function dispatch(payload: RunStreamPayload) {
      const key = 'agent-alpha:sess-1';
      if (isCoalescableStreamDelta(payload)) {
        coalescer.enqueue(key, payload);
        return;
      }
      coalescer.flushKey(key);
      state = applyRunStreamPayload(state, payload, 2500);
      const ev = (payload.frame?.json as Record<string, unknown> | undefined)?.event ?? payload.kind;
      log.push(`${String(ev)}:${state.status}|seq:${state.lastSeq}`);
    }

    dispatch(framePayload('run-1', 1, { event: 'message.delta', delta: 'Step ' }));
    dispatch(framePayload('run-1', 2, { event: 'message.delta', delta: 'one. ' }));
    dispatch(framePayload('run-1', 3, { event: 'tool.started', tool: 'terminal', tool_call_id: 'tc-1', preview: 'ls' }));
    dispatch(framePayload('run-1', 4, { event: 'approval.request', request_id: 'req-1', command: 'rm -rf tmp', choices: ['once', 'deny'] }));
    dispatch(framePayload('run-1', 5, { event: 'approval.settled', request_id: 'req-1' }));
    dispatch(framePayload('run-1', 6, { event: 'tool.completed', tool: 'terminal', tool_call_id: 'tc-1' }));
    dispatch(framePayload('run-1', 7, { event: 'message.delta', delta: 'Done.' }));
    dispatch(framePayload('run-1', 8, { event: 'message.complete', status: 'completed', output: 'Step one. Done.' }));

    expect(log).toEqual([
      'deltas:Step one. |seq:2',
      'tool.started:running|seq:3',
      'approval.request:waiting_for_approval|seq:4',
      'approval.settled:running|seq:5',
      'tool.completed:running|seq:6',
      'deltas:Step one. Done.|seq:7',
      'message.complete:completed|seq:8',
    ]);
    expect(state.parts.map((p) => p.kind)).toEqual(['text', 'tool', 'text']);
    expect(sched.frames.size).toBe(0);
    expect(sched.timers.size).toBe(0);
    coalescer.destroy();
  });

  it('preserves sequence deduplication and replay semantics across coalesced bursts', () => {
    const sched = makeFakeScheduler();
    let clock = 2000;
    let state = makeRun('run-1', 'sess-1', 1000);
    const coalescer = createStreamCoalescer({
      ...sched.options,
      now: () => clock,
      onFlush(_key, events) {
        state = applyCoalescedRunEvents(state, events);
      },
    });

    coalescer.enqueue('k', framePayload('run-1', 1, { event: 'message.delta', delta: 'A' }));
    coalescer.enqueue('k', framePayload('run-1', 2, { event: 'message.delta', delta: 'B' }));
    sched.runFrames();
    expect(state.content).toBe('AB');
    expect(state.lastSeq).toBe(2);

    // Finish post-paint macrotask and advance past one frame interval, then replay seqs 1..3
    sched.runTimers();
    clock += MIN_FRAME_INTERVAL_MS;
    coalescer.enqueue('k', framePayload('run-1', 1, { event: 'message.delta', delta: 'DUP1' }));
    coalescer.enqueue('k', framePayload('run-1', 2, { event: 'message.delta', delta: 'DUP2' }));
    coalescer.enqueue('k', framePayload('run-1', 3, { event: 'message.delta', delta: 'C' }));
    sched.runFrames();

    expect(state.content).toBe('ABC');
    expect(state.lastSeq).toBe(3);
    coalescer.destroy();
  });

  it('uses fallback timer when tab is hidden or window is minimised, and flushes immediately on restore', () => {
    const sched = makeFakeScheduler();
    let clock = 5000;
    const flushed: Array<{ key: string; count: number }> = [];
    const coalescer = createStreamCoalescer({
      ...sched.options,
      now: () => clock,
      onFlush(key, events) {
        flushed.push({ key, count: events.length });
      },
    });

    // Hidden tab: never schedules rAF, schedules fallback timer instead
    sched.setHidden(true);
    coalescer.enqueue('k1', framePayload('run-1', 1, { event: 'message.delta', delta: 'bg1' }));
    coalescer.enqueue('k1', framePayload('run-1', 2, { event: 'message.delta', delta: 'bg2' }));
    expect(sched.frames.size).toBe(0);
    expect(sched.timers.size).toBe(1);
    expect([...sched.timers.values()][0].ms).toBe(HIDDEN_FLUSH_FALLBACK_MS);

    sched.runTimers();
    expect(flushed).toEqual([{ key: 'k1', count: 2 }]);

    // Finish post-paint macrotask, then queue while visible and simulate window minimised mid-frame
    sched.runTimers();
    sched.setHidden(false);
    clock += MIN_FRAME_INTERVAL_MS + 1;
    coalescer.enqueue('k1', framePayload('run-1', 3, { event: 'message.delta', delta: 'mid' }));
    expect(sched.frames.size).toBe(1);
    expect(sched.timers.size).toBe(1);
    sched.runTimers();
    expect(flushed).toEqual([
      { key: 'k1', count: 2 },
      { key: 'k1', count: 1 },
    ]);
    expect(sched.frames.size).toBe(0);

    // Queued while hidden, then user brings tab back to visible: flushes immediately
    sched.runTimers();
    sched.setHidden(true);
    coalescer.enqueue('k1', framePayload('run-1', 4, { event: 'message.delta', delta: 'back' }));
    expect(flushed).toHaveLength(2);
    sched.setHidden(false);
    expect(flushed).toHaveLength(3);
    expect([...sched.timers.values()].filter((t) => t.ms > 0)).toHaveLength(0);
    coalescer.destroy();
  });

  it('isolates sessions across flushKey/dropKey and cleans up all handles on destroy', () => {
    const sched = makeFakeScheduler();
    const flushed: Array<[string, readonly QueuedRunEvent[]]> = [];
    const coalescer = createStreamCoalescer({
      ...sched.options,
      onFlush(key, events) {
        flushed.push([key, events]);
      },
    });

    coalescer.enqueue('chat-a', framePayload('rA', 1, { event: 'message.delta', delta: 'A1' }));
    coalescer.enqueue('chat-b', framePayload('rB', 1, { event: 'message.delta', delta: 'B1' }));
    coalescer.enqueue('chat-a', framePayload('rA', 2, { event: 'message.delta', delta: 'A2' }));

    // Flushing chat-a leaves chat-b buffered until its own flush or frame
    coalescer.flushKey('chat-a');
    expect(flushed.map(([k, evs]) => [k, evs.length])).toEqual([['chat-a', 2]]);
    expect(coalescer.pendingCount()).toBe(1);
    expect(sched.frames.size).toBe(1);

    // Dropping chat-b cancels remaining schedule cleanly
    coalescer.dropKey('chat-b');
    expect(coalescer.pendingCount()).toBe(0);
    expect(sched.frames.size).toBe(0);
    expect(sched.timers.size).toBe(0);

    // Destroy cancels pending frames, timers, and visibility listeners and ignores later calls
    const spy = vi.fn();
    const c2 = createStreamCoalescer({ ...sched.options, onFlush: spy });
    c2.enqueue('chat-c', framePayload('rC', 1, { event: 'message.delta', delta: 'C1' }));
    expect(sched.frames.size).toBe(1);
    expect(sched.timers.size).toBe(1);
    c2.destroy();
    expect(sched.frames.size).toBe(0);
    expect(sched.timers.size).toBe(0);
    expect(sched.visListeners.size).toBe(1); // only `coalescer`, `c2` unsubscribed
    c2.enqueue('chat-c', framePayload('rC', 2, { event: 'message.delta', delta: 'C2' }));
    c2.flush();
    expect(spy).not.toHaveBeenCalled();

    coalescer.destroy();
    expect(sched.visListeners.size).toBe(0);
  });

  it('paces back-to-back bursts by MIN_FRAME_INTERVAL_MS so slow renders do not thrash overdue rAFs', () => {
    const sched = makeFakeScheduler();
    let clock = 1000;
    const batchSizes: number[] = [];
    const coalescer = createStreamCoalescer({
      ...sched.options,
      now: () => clock,
      onFlush(_key, events) {
        // Simulate a 20 ms slow render (longer than a 144 Hz or 60 Hz frame)
        clock += 20;
        batchSizes.push(events.length);
      },
    });

    // First delta after idle schedules rAF immediately
    coalescer.enqueue('k', framePayload('r1', 1, { event: 'message.delta', delta: 'a' }));
    expect(sched.frames.size).toBe(1);
    sched.runFrames();
    expect(batchSizes).toEqual([1]);

    // Even if Svelte + layout + paint took 25 ms (> 16 ms) before the post-paint macrotask ran,
    // next 10 deltas arrive while renderInFlight is still true and merge into one 16 ms timer
    clock += 25;
    for (let i = 2; i <= 11; i += 1) {
      coalescer.enqueue('k', framePayload('r1', i, { event: 'message.delta', delta: 'x' }));
    }
    expect(sched.frames.size).toBe(0);
    const pacing = [...sched.timers.values()].filter((t) => t.ms > 0);
    expect(pacing).toHaveLength(1);
    expect(pacing[0].ms).toBe(MIN_FRAME_INTERVAL_MS);

    sched.runTimers();
    expect(batchSizes).toEqual([1, 10]);
    coalescer.destroy();
  });
});
