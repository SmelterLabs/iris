import { describe, expect, it } from 'vitest';
import {
  applyPolledRunStatus,
  applyRunStreamPayload,
  buildApprovalResponseBody,
  clearAnsweredApproval,
  clearAnsweredQuestion,
  couldAllowQueued,
  createInitialRunState,
  isApprovalAlreadySettled,
  LIVE_DETAIL_LIMIT,
  LIVE_RUN_LIMIT,
} from './runs';
import type { RunStreamPayload } from './types';

function framePayload(
  runId: string,
  seq: number,
  body: Record<string, unknown>,
): RunStreamPayload {
  return {
    agentId: 'agent-alpha',
    runId,
    kind: 'frame',
    frame: {
      event: null,
      id: String(seq),
      data: JSON.stringify(body),
      json: { ...body, seq },
    },
    error: null,
  };
}

describe('durable run SSE reducer', () => {
  it('streams tokens, reasoning, tools, approval, and completion while deduplicating replayed seqs', () => {
    let state = createInitialRunState({
      runId: 'run_1',
      agentId: 'agent-alpha',
      sessionId: 'sess_1',
      userText: 'Check repo status',
      nowMs: 1000,
    });

    state = applyRunStreamPayload(
      state,
      framePayload('run_1', 0, { event: 'reasoning.available', text: 'Let me inspect git.' }),
      1010,
    );
    state = applyRunStreamPayload(
      state,
      framePayload('run_1', 1, {
        event: 'tool.started',
        tool: 'terminal',
        preview: 'git status',
        tool_call_id: 'tc_1',
      }),
      1020,
    );
    state = applyRunStreamPayload(
      state,
      framePayload('run_1', 2, {
        event: 'approval.request',
        request_id: 'req_42',
        tool: 'terminal',
        command: 'rm -rf tmp',
        description: 'Needs approval',
        choices: ['once', 'session', 'deny'],
      }),
      1030,
    );

    expect(state.status).toBe('waiting_for_approval');
    expect(state.pendingApproval?.requestId).toBe('req_42');
    expect(state.pendingApproval?.command).toBe('rm -rf tmp');

    // Replayed frame with seq <= 2 must be ignored cleanly
    const dup = applyRunStreamPayload(
      state,
      framePayload('run_1', 1, { event: 'message.delta', delta: 'SHOULD_NOT_APPEND' }),
      1035,
    );
    expect(dup.content).toBe('');

    state = applyRunStreamPayload(
      state,
      framePayload('run_1', 3, { event: 'approval.responded', choice: 'once', resolved: 1 }),
      1040,
    );
    expect(state.status).toBe('running');
    expect(state.pendingApproval).toBeNull();

    state = applyRunStreamPayload(
      state,
      framePayload('run_1', 4, {
        event: 'tool.completed',
        tool: 'terminal',
        tool_call_id: 'tc_1',
        duration: 0.45,
        error: false,
        preview: 'clean working tree',
      }),
      1050,
    );
    expect(state.toolCalls).toHaveLength(1);
    expect(state.toolCalls[0].status).toBe('completed');
    expect(state.toolCalls[0].resultPreview).toBe('clean working tree');

    state = applyRunStreamPayload(
      state,
      framePayload('run_1', 5, { event: 'message.delta', delta: 'Working tree ' }),
      1060,
    );
    state = applyRunStreamPayload(
      state,
      framePayload('run_1', 6, { event: 'message.delta', delta: 'is clean.' }),
      1070,
    );
    state = applyRunStreamPayload(
      state,
      framePayload('run_1', 7, {
        event: 'run.completed',
        output: 'Working tree is clean.',
        usage: { input_tokens: 500, output_tokens: 20, total_tokens: 520 },
        runtime: {
          provider: 'demo',
          model: 'demo-model',
          requested: { provider: 'demo', model: 'demo-first' },
        },
      }),
      1080,
    );

    expect(state.status).toBe('completed');
    expect(state.content).toBe('Working tree is clean.');
    expect(state.usage?.total_tokens).toBe(520);
    expect(state.servedModel).toBe('demo-model');
    // The model that was asked for is kept next to the one that answered.
    expect(state.requestedModel).toBe('demo-first');
    expect(state.requestedProvider).toBe('demo');
    expect(state.lastSeq).toBe(7);
  });

  it('times the parts of the timeline and falls back to its own clock for tool durations', () => {
    let state = createInitialRunState({
      runId: 'run_t',
      agentId: 'agent-alpha',
      sessionId: 'sess_1',
      userText: 'List the files',
      nowMs: 1000,
    });
    state = applyRunStreamPayload(
      state,
      framePayload('run_t', 0, { event: 'tool.started', tool: 'terminal', preview: 'ls', tool_call_id: 'tc_1' }),
      2000,
    );
    // A gateway that does not time its tools reports a duration of 0.
    state = applyRunStreamPayload(
      state,
      framePayload('run_t', 1, { event: 'tool.completed', tool: 'terminal', tool_call_id: 'tc_1', duration: 0 }),
      3500,
    );
    state = applyRunStreamPayload(
      state,
      framePayload('run_t', 2, { event: 'tool.started', tool: 'terminal', preview: 'pwd', tool_call_id: 'tc_2' }),
      3600,
    );
    state = applyRunStreamPayload(
      state,
      framePayload('run_t', 3, { event: 'tool.completed', tool: 'terminal', tool_call_id: 'tc_2', duration: 0.25 }),
      4000,
    );
    state = applyRunStreamPayload(state, framePayload('run_t', 4, { event: 'message.delta', delta: 'Two ' }), 5000);
    state = applyRunStreamPayload(state, framePayload('run_t', 5, { event: 'message.delta', delta: 'files.' }), 5400);

    expect(state.toolCalls.map((call) => call.duration)).toEqual([1.5, 0.25]);
    expect(state.parts).toEqual([
      { kind: 'tool', id: 'tc_1', at: 2000 },
      { kind: 'tool', id: 'tc_2', at: 3600 },
      { kind: 'text', id: 'text-2', text: 'Two files.', at: 5000, endAt: 5400 },
    ]);
    expect(state.endedAt).toBeNull();

    state = applyRunStreamPayload(state, framePayload('run_t', 6, { event: 'run.completed', output: 'Two files.' }), 6000);
    expect(state.endedAt).toBe(6000);
  });

  it('reconciles a polled run snapshot after stream disconnect', () => {
    const initial = createInitialRunState({
      runId: 'run_2',
      agentId: 'agent-alpha',
      sessionId: 'sess_2',
      userText: 'Ping',
    });

    const reconciled = applyPolledRunStatus(initial, {
      status: 'completed',
      output: 'Pong!',
      usage: { total_tokens: 42 },
    });
    expect(reconciled.status).toBe('completed');
    expect(reconciled.content).toBe('Pong!');
    expect(reconciled.usage?.total_tokens).toBe(42);
  });

  it('keeps the message as it was sent, for showing it the way a stored message is shown', () => {
    const plain = createInitialRunState({ runId: 'run_1', agentId: 'agent-alpha', sessionId: 'sess_1', userText: 'Hi' });
    expect(plain.sentText).toBeNull();
    expect(plain.sentImages).toEqual([]);

    const sent = createInitialRunState({
      runId: 'run_2',
      agentId: 'agent-alpha',
      sessionId: 'sess_1',
      userText: 'Describe it',
      sentText: 'Describe it',
      sentImages: [{ hash: 'a'.repeat(32), name: 'shot.png', thumbnail: 'data:image/png;base64,AAAA' }],
    });
    expect(sent.sentText).toBe('Describe it');
    expect(sent.sentImages).toHaveLength(1);
  });

  it('builds exact 3-key authority approval payload and falls back cleanly for legacy gateways', () => {
    const approval = {
      runId: 'run_9',
      requestId: 'prompt_abc',
      executionGeneration: null,
      tool: 'patch',
      command: '<write to CLAUDE.md>',
      description: 'Protected file write',
      reason: null,
      choices: ['once', 'deny'],
    };

    const authorityBody = buildApprovalResponseBody('once', approval, {
      execution_generation: 7,
      pending_controls: [{ kind: 'approval', prompt_id: 'prompt_abc' }],
    });
    expect(authorityBody).toEqual({
      request_id: 'prompt_abc',
      execution_generation: 7,
      choice: 'once',
    });
    expect(Object.keys(authorityBody).sort()).toEqual([
      'choice',
      'execution_generation',
      'request_id',
    ]);

    // When requestId was missing on SSE, recover prompt_id from polled pending_controls
    const recoveredBody = buildApprovalResponseBody(
      'deny',
      { ...approval, requestId: null },
      {
        execution_generation: 12,
        pending_controls: [{ kind: 'approval', prompt_id: 'prompt_from_poll' }],
      },
    );
    expect(recoveredBody).toEqual({
      request_id: 'prompt_from_poll',
      execution_generation: 12,
      choice: 'deny',
    });

    // Legacy gateway without execution_generation
    const legacyBody = buildApprovalResponseBody('once', approval, null);
    expect(legacyBody).toEqual({ choice: 'once', request_id: 'prompt_abc' });
  });
});

describe('the tool calls of a run', () => {
  it('stay the same list until a call starts or ends', () => {
    let state = createInitialRunState({ runId: 'run_1', agentId: 'agent-alpha', sessionId: 'session-1', userText: 'Go' });
    let seq = 0;
    const apply = (event: Record<string, unknown>) =>
      (state = applyRunStreamPayload(state, framePayload('run_1', (seq += 1), event), 1000 + seq));
    apply({ event: 'tool.started', tool: 'patch', preview: 'a.ts', tool_call_id: 'tc_1' });

    // The Changes and Environment tabs work out their list of files anew when this list is replaced.
    const calls = state.toolCalls;
    for (const event of [
      { event: 'message.delta', delta: 'word ' },
      { event: 'reasoning.delta', delta: 'thought ' },
      { event: 'reasoning.available', text: 'Thought.' },
      { event: 'message.interim', text: 'Still at it.' },
      { event: 'approval.request', request_id: 'p_1', command: 'ls' },
      { event: 'approval.settled', request_id: 'p_1' },
    ]) {
      const before = state;
      expect(apply(event)).not.toBe(before);
      expect(state.toolCalls, event.event).toBe(calls);
    }

    apply({ event: 'tool.completed', tool: 'patch', tool_call_id: 'tc_1' });
    expect(state.toolCalls).not.toBe(calls);
    const ended = state.toolCalls;
    apply({ event: 'run.completed', output: 'Done' });
    expect(state.toolCalls).toBe(ended);
  });
});

describe('answered approvals', () => {
  function waitingRun(requestId: string | null) {
    const run = createInitialRunState({ runId: 'run_1', agentId: 'agent-alpha', sessionId: 'session-1', userText: 'hello' });
    const approval = {
      runId: 'run_1',
      requestId,
      executionGeneration: 1,
      tool: 'write_file',
      command: 'write demo.txt',
      description: null,
      reason: null,
      choices: ['once', 'deny'],
    };
    return { run: { ...run, status: 'waiting_for_approval' as const, pendingApproval: approval }, approval };
  }

  it('clears the card as soon as the gateway accepts the answer', () => {
    const { run, approval } = waitingRun('req-1');
    const next = clearAnsweredApproval(run, approval);
    expect(next.pendingApproval).toBeNull();
    expect(next.status).toBe('running');
  });

  it('keeps a newer approval that arrived while the answer was in flight', () => {
    const { approval } = waitingRun('req-1');
    const { run: newer } = waitingRun('req-2');
    const next = clearAnsweredApproval(newer, approval);
    expect(next.pendingApproval?.requestId).toBe('req-2');
    expect(next.status).toBe('waiting_for_approval');
  });

  it('treats "nothing pending" refusals as already settled', () => {
    expect(isApprovalAlreadySettled(new Error('gateway returned HTTP 409: approval_not_pending'))).toBe(true);
    expect(isApprovalAlreadySettled(new Error('gateway returned HTTP 409: approval_not_active'))).toBe(true);
    expect(isApprovalAlreadySettled(new Error('gateway returned HTTP 500: boom'))).toBe(false);
  });
});

describe('turns over the session connection', () => {
  const start = () =>
    createInitialRunState({
      runId: 'adm_1',
      agentId: 'agent-alpha',
      sessionId: 'sess_1',
      userText: 'Pick a drink',
      nowMs: 1000,
    });

  it('starts as a turn sent from this window unless told otherwise', () => {
    expect(start()).toMatchObject({ origin: 'user', joined: false, noticeKind: null, pendingQuestion: null });
    const woken = createInitialRunState({
      runId: 'adm_2',
      agentId: 'agent-alpha',
      sessionId: 'sess_1',
      userText: '',
      origin: 'automation',
      noticeKind: 'async_delegation_complete',
      noticeText: 'Audit finished',
    });
    expect(woken).toMatchObject({ origin: 'automation', noticeKind: 'async_delegation_complete', noticeText: 'Audit finished' });
  });

  it('continues one reasoning block from streamed pieces and records timing token signals', () => {
    let state = start();
    state = applyRunStreamPayload(state, framePayload('adm_1', 1, { event: 'reasoning.delta', delta: 'Tea is ' }), 1010);
    state = applyRunStreamPayload(state, framePayload('adm_1', 2, { event: 'reasoning.delta', delta: 'warm.' }), 1510);
    expect(state.status).toBe('running');
    expect(state.reasoning).toBe('Tea is warm.');
    expect(state.parts).toHaveLength(1);
    expect(state.parts[0]).toMatchObject({ kind: 'reasoning', text: 'Tea is warm.' });
    expect(state.timing.tokenEvents).toBe(2);
    expect(state.timing.streamedChars).toBe('Tea is warm.'.length);
    expect(state.timing.sawReasoningDelta).toBe(true);
    expect(state.timing.firstTokenSeenAt).toBe(1010);
  });

  it('pauses active model timing during clarify questions and resumes when settled or answered', () => {
    let state = applyRunStreamPayload(start(), framePayload('adm_1', 1, { event: 'message.start' }), 1000);
    state = applyRunStreamPayload(
      state,
      framePayload('adm_1', 2, {
        event: 'clarify.request',
        request_id: 'q1',
        question: 'Tea or coffee?',
      }),
      2000,
    );
    expect(state.timing.paused).toBe(true);
    expect(state.timing.modelActiveMs).toBe(1000);

    // Answering directly resumes model timing even if clarify.settled arrives late or not at all.
    const answered = clearAnsweredQuestion(state, state.pendingQuestion!, 22_000);
    expect(answered.timing.paused).toBe(false);
    expect(answered.timing.modelPhaseAt).toBe(22_000);
    expect(answered.timing.modelActiveMs).toBe(1000);
  });

  it('keeps model timing paused across approval settlement while its tool is still executing', () => {
    let state = applyRunStreamPayload(start(), framePayload('adm_1', 1, { event: 'message.start' }), 1000);
    state = applyRunStreamPayload(
      state,
      framePayload('adm_1', 2, { event: 'tool.start', tool: 'terminal', tool_call_id: 'tc_1' }),
      2000,
    );
    state = applyRunStreamPayload(
      state,
      framePayload('adm_1', 3, { event: 'approval.request', request_id: 'p_1', command: 'ls' }),
      2100,
    );
    state = applyRunStreamPayload(
      state,
      framePayload('adm_1', 4, { event: 'approval.settled', request_id: 'p_1' }),
      12_000,
    );
    // Tool tc_1 is still running, so model active time must remain paused.
    expect(state.timing.paused).toBe(true);
    expect(state.timing.modelActiveMs).toBe(1000);

    state = applyRunStreamPayload(
      state,
      framePayload('adm_1', 5, { event: 'tool.complete', tool: 'terminal', tool_call_id: 'tc_1' }),
      15_000,
    );
    expect(state.timing.paused).toBe(false);
    expect(state.timing.modelPhaseAt).toBe(15_000);
  });

  it('holds a question of the agent until it is settled', () => {
    let state = applyRunStreamPayload(
      start(),
      framePayload('adm_1', 1, {
        event: 'clarify.request',
        request_id: 'q1',
        execution_generation: 4,
        question: 'Tea or coffee?',
        choices: ['Tea', 'Coffee', ''],
        multi_select: false,
        timeout_s: 120,
      }),
      1010,
    );
    expect(state.status).toBe('running');
    expect(state.pendingQuestion).toEqual({
      runId: 'adm_1',
      requestId: 'q1',
      executionGeneration: 4,
      question: 'Tea or coffee?',
      choices: ['Tea', 'Coffee'],
      multiSelect: false,
      timeoutSec: 120,
      askedAt: 1010,
    });

    // Another question's settlement leaves this one open.
    state = applyRunStreamPayload(state, framePayload('adm_1', 2, { event: 'clarify.settled', request_id: 'q0' }), 1020);
    expect(state.pendingQuestion?.requestId).toBe('q1');
    state = applyRunStreamPayload(state, framePayload('adm_1', 3, { event: 'clarify.settled', request_id: 'q1' }), 1030);
    expect(state.pendingQuestion).toBeNull();
  });

  it('ignores a question without an id or text, and drops an open one when the turn ends', () => {
    let state = applyRunStreamPayload(
      start(),
      framePayload('adm_1', 1, { event: 'clarify.request', question: 'No id' }),
      1010,
    );
    expect(state.pendingQuestion).toBeNull();
    state = applyRunStreamPayload(
      state,
      framePayload('adm_1', 2, { event: 'clarify.request', request_id: 'q1', question: 'Still there?' }),
      1020,
    );
    expect(state.pendingQuestion).toMatchObject({ executionGeneration: null, choices: [], timeoutSec: null });
    const ended = applyRunStreamPayload(state, framePayload('adm_1', 3, { event: 'run.completed', output: 'Done' }), 1030);
    expect(ended.pendingQuestion).toBeNull();
    expect(applyPolledRunStatus(state, { status: 'cancelled' }).pendingQuestion).toBeNull();
    expect(applyPolledRunStatus(state, { status: 'running' }).pendingQuestion?.requestId).toBe('q1');
  });

  it('clears an answered question, but not a newer one', () => {
    const asked = applyRunStreamPayload(
      start(),
      framePayload('adm_1', 1, { event: 'clarify.request', request_id: 'q1', question: 'First?' }),
      1010,
    );
    const first = asked.pendingQuestion!;
    expect(clearAnsweredQuestion(asked, first).pendingQuestion).toBeNull();
    const next = applyRunStreamPayload(
      asked,
      framePayload('adm_1', 2, { event: 'clarify.request', request_id: 'q2', question: 'Second?' }),
      1020,
    );
    expect(clearAnsweredQuestion(next, first).pendingQuestion?.requestId).toBe('q2');
    expect(clearAnsweredQuestion(start(), first)).toMatchObject({ pendingQuestion: null });
  });
});

describe('native gateway event reducer', () => {
  it('handles native Hermes gateway event names directly without HTTP-API translation', () => {
    let state = createInitialRunState({
      runId: 'adm_native_1',
      agentId: 'agent-alpha',
      sessionId: 'local_1',
      userText: 'Check build',
      nowMs: 1000,
    });

    state = applyRunStreamPayload(state, framePayload('adm_native_1', 1, { event: 'message.start' }), 1010);
    expect(state.status).toBe('running');

    state = applyRunStreamPayload(
      state,
      framePayload('adm_native_1', 2, {
        event: 'tool.start',
        tool: 'terminal',
        tool_call_id: 'tc_n1',
        preview: 'cargo check',
      }),
      1020,
    );
    expect(state.toolCalls).toHaveLength(1);
    expect(state.toolCalls[0].status).toBe('running');

    state = applyRunStreamPayload(
      state,
      framePayload('adm_native_1', 3, {
        event: 'approval.request',
        request_id: 'p_1',
        command: 'cargo check',
        choices: ['once', 'deny'],
      }),
      1030,
    );
    expect(state.status).toBe('waiting_for_approval');

    state = applyRunStreamPayload(
      state,
      framePayload('adm_native_1', 4, { event: 'approval.settled', request_id: 'p_1' }),
      1040,
    );
    expect(state.status).toBe('running');
    expect(state.pendingApproval).toBeNull();

    state = applyRunStreamPayload(
      state,
      framePayload('adm_native_1', 5, {
        event: 'tool.complete',
        tool: 'terminal',
        tool_call_id: 'tc_n1',
        is_error: false,
        duration: 0.75,
        preview: 'Finished cleanly',
      }),
      1050,
    );
    expect(state.toolCalls[0].status).toBe('completed');
    expect(state.toolCalls[0].duration).toBe(0.75);

    state = applyRunStreamPayload(
      state,
      framePayload('adm_native_1', 6, { event: 'message.delta', delta: 'Build is green.' }),
      1060,
    );
    state = applyRunStreamPayload(
      state,
      framePayload('adm_native_1', 7, {
        event: 'message.complete',
        status: 'completed',
        output: 'Build is green.',
        usage: { input_tokens: 120, output_tokens: 15, total_tokens: 135 },
        runtime: { model: 'demo-model', provider: 'demo' },
      }),
      1070,
    );

    expect(state.status).toBe('completed');
    expect(state.content).toBe('Build is green.');
    expect(state.usage?.total_tokens).toBe(135);
    expect(state.servedModel).toBe('demo-model');
    expect(state.endedAt).toBe(1070);
  });

  it('handles native message.complete cancelled, failed, and interrupted statuses', () => {
    const base = createInitialRunState({
      runId: 'adm_native_2',
      agentId: 'agent-alpha',
      sessionId: 'local_2',
      userText: 'Stop me',
      nowMs: 1000,
    });

    const cancelled = applyRunStreamPayload(
      base,
      framePayload('adm_native_2', 1, { event: 'message.complete', status: 'cancelled' }),
      1050,
    );
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.endedAt).toBe(1050);

    const failed = applyRunStreamPayload(
      base,
      framePayload('adm_native_2', 1, {
        event: 'message.complete',
        status: 'failed',
        error: 'Rate limited',
      }),
      1060,
    );
    expect(failed.status).toBe('failed');
    expect(failed.error).toBe('Rate limited');

    const interrupted = applyRunStreamPayload(
      base,
      framePayload('adm_native_2', 1, {
        event: 'message.complete',
        status: 'interrupted',
        error: 'Gateway restarted',
      }),
      1070,
    );
    expect(interrupted.status).toBe('interrupted');
    expect(interrupted.error).toBe('Gateway restarted');
  });

  it('tracks temporary model.route activations and restores without altering servedModel', () => {
    let state = createInitialRunState({
      runId: 'run_route_1',
      agentId: 'agent-alpha',
      sessionId: 'sess_1',
      userText: 'Click the submit button',
      nowMs: 1000,
    });

    state = applyRunStreamPayload(
      state,
      framePayload('run_route_1', 1, {
        event: 'model.route',
        route: 'computer_use',
        action: 'activated',
        to: { provider: 'provider-beta', model: 'beta-gui', reasoning_effort: 'medium' },
        active_model: 'beta-gui',
        active_provider: 'provider-beta',
        active_effort: 'medium',
        temporary: true,
        reason: 'computer_use',
      }),
      1020,
    );
    expect(state.activeRoute).toEqual({
      route: 'computer_use',
      action: 'activated',
      model: 'beta-gui',
      provider: 'provider-beta',
      effort: 'medium',
      reason: 'computer_use',
    });
    expect(state.usedRoutes).toHaveLength(1);
    expect(state.servedModel).toBeNull();

    state = applyRunStreamPayload(
      state,
      framePayload('run_route_1', 2, {
        event: 'model.route',
        route: 'computer_use',
        action: 'restored',
        to: { provider: 'provider-alpha', model: 'alpha-large' },
        temporary: false,
        reason: 'exit_tool',
      }),
      1050,
    );
    expect(state.activeRoute).toBeNull();
    // Previously activated route remains recorded for the turn notice.
    expect(state.usedRoutes).toHaveLength(1);
  });

  it('populates reply text from message.complete without prior deltas and tracks persisted flag', () => {
    let state = createInitialRunState({
      runId: 'adm_cmd_1',
      agentId: 'agent-alpha',
      sessionId: 'sess_1',
      userText: '/save',
      sentText: '/save',
      nowMs: 1000,
    });

    state = applyRunStreamPayload(state, framePayload('adm_cmd_1', 1, { event: 'message.start' }), 1010);
    state = applyRunStreamPayload(
      state,
      framePayload('adm_cmd_1', 2, {
        event: 'message.complete',
        status: 'completed',
        output: 'Usage: /save <format>',
      }),
      1020,
    );

    expect(state.status).toBe('completed');
    expect(state.content).toBe('Usage: /save <format>');
    expect(state.persisted).toBeUndefined();
    expect(state.parts).toEqual([
      { kind: 'text', id: 'text-0', text: 'Usage: /save <format>', at: 1020, endAt: 1020 },
    ]);

    let persisted = createInitialRunState({
      runId: 'adm_turn_1',
      agentId: 'agent-alpha',
      sessionId: 'sess_1',
      userText: '/plan ship it',
      sentText: '/plan ship it',
      nowMs: 2000,
    });
    persisted = applyRunStreamPayload(
      persisted,
      framePayload('adm_turn_1', 3, {
        event: 'message.complete',
        status: 'completed',
        output: 'Plan ready.',
        persisted: true,
      }),
      2050,
    );
    expect(persisted.persisted).toBe(true);
    expect(persisted.content).toBe('Plan ready.');
  });
});

describe('limit of a live run', () => {
  const text = 'A'.repeat(LIVE_RUN_LIMIT / 8);
  const start = () =>
    createInitialRunState({ runId: 'run_1', agentId: 'agent-alpha', sessionId: 'sess_1', userText: 'hi', nowMs: 1000 });

  it('stops keeping text a gateway sends without end, says so once and still follows the run', () => {
    let state = applyRunStreamPayload(
      start(),
      framePayload('run_1', 0, { event: 'tool.started', tool: 'terminal', tool_call_id: 'tc_1' }),
      1010,
    );
    // The text is kept in the answer and in the timeline, so three pieces fit, not four.
    for (let seq = 1; seq <= 10; seq += 1) {
      state = applyRunStreamPayload(state, framePayload('run_1', seq, { event: 'message.delta', delta: text }), 1020);
    }
    expect(state.content.length).toBe(3 * text.length);
    expect(state.parts.map((part) => part.kind)).toEqual(['tool', 'text', 'note']);

    for (const body of [
      { event: 'message.interim', text: 'more' },
      { event: 'reasoning.delta', delta: 'more' },
      { event: 'tool.started', tool: 'terminal', tool_call_id: 'tc_2' },
    ]) {
      state = applyRunStreamPayload(state, framePayload('run_1', (state.lastSeq ?? 0) + 1, body), 1030);
    }
    expect(state.interim).toEqual([]);
    expect(state.reasoning).toBe('');
    expect(state.toolCalls.length).toBe(1);
    expect(state.parts.length).toBe(3);

    state = applyRunStreamPayload(
      state,
      framePayload('run_1', 20, { event: 'tool.completed', tool: 'terminal', tool_call_id: 'tc_1' }),
      1040,
    );
    expect(state.toolCalls[0].status).toBe('completed');
    state = applyRunStreamPayload(state, framePayload('run_1', 21, { event: 'run.completed', output: 'Done.' }), 1050);
    expect(state.status).toBe('completed');
    expect(state.parts.length).toBe(3);
  });

  it('counts requests for approval that wait behind the open one, and keeps one of them', () => {
    let state = start();
    for (let seq = 0; seq < 10; seq += 1) {
      const request = { event: 'approval.request', command: `${seq}${text}` };
      state = applyRunStreamPayload(state, framePayload('run_1', seq, request), 1010);
    }
    expect(state.pendingApproval?.command?.[0]).toBe('0');
    expect(state.queuedApprovals!.length).toBeLessThan(9);
    expect(couldAllowQueued(state, 'once')).toBe(true);

    let full = { ...start(), liveSize: LIVE_RUN_LIMIT };
    for (let seq = 0; seq < 5; seq += 1) {
      const request = { event: 'approval.request', command: `run ${seq}` };
      full = applyRunStreamPayload(full, framePayload('run_1', seq, request), 1010) as typeof full;
    }
    expect(full.pendingApproval?.command).toBe('run 0');
    expect(full.queuedApprovals?.map((request) => request.command)).toEqual(['run 1']);
    expect(couldAllowQueued(full, 'once')).toBe(true);
  });

  it('counts notes and final answers sent again and again', () => {
    let notes = start();
    let answers = start();
    for (let seq = 0; seq < 10; seq += 1) {
      notes = applyRunStreamPayload(
        notes,
        framePayload('run_1', seq, { event: 'message.interim', text: `${seq}${text}` }),
        1010,
      );
      answers = applyRunStreamPayload(
        answers,
        framePayload('run_1', seq, { event: 'run.completed', output: `${seq}${text}` }),
        1010,
      );
    }
    expect(notes.interim.length).toBe(3);
    expect(answers.parts.length).toBeLessThan(9);
    expect(answers.parts[answers.parts.length - 1].kind).toBe('note');
  });

  it('does not keep the whole of a long tool result for the short preview of it', () => {
    // The tests run in Node, whose types this project does not install.
    const { process } = globalThis as unknown as {
      process: {
        memoryUsage(): { heapUsed: number };
        getBuiltinModule(name: 'v8'): { setFlagsFromString(flags: string): void };
        getBuiltinModule(name: 'vm'): { runInNewContext(code: string): unknown };
      };
    };
    process.getBuiltinModule('v8').setFlagsFromString('--expose-gc');
    const collect = process.getBuiltinModule('vm').runInNewContext('gc') as () => void;
    const heap = () => {
      collect();
      return process.memoryUsage().heapUsed;
    };
    const before = heap();
    let state = start();
    // 40 results of 2 MB each: kept whole they would take 80 MB.
    for (let n = 0; n < 40; n += 1) {
      const preview = `${n}${'r'.repeat(2 * 1024 * 1024)}`;
      const call = { tool: 'terminal', tool_call_id: `tc_${n}` };
      const answer = JSON.parse(JSON.stringify({ event: 'tool.completed', preview, ...call }));
      state = applyRunStreamPayload(state, framePayload('run_1', 2 * n, { event: 'tool.started', ...call }), 1010);
      state = applyRunStreamPayload(state, framePayload('run_1', 2 * n + 1, answer), 1010);
    }
    expect(heap() - before).toBeLessThan(20 * 1024 * 1024);
    expect(state.toolCalls[39].resultPreview).toHaveLength(LIVE_DETAIL_LIMIT);
  });
});

describe('a tool call id used twice in one run', () => {
  const play = (events: Record<string, unknown>[]) =>
    events.reduce(
      (state, event, seq) => applyRunStreamPayload(state, framePayload('run_1', seq, event), 1000 + seq),
      createInitialRunState({ runId: 'run_1', agentId: 'agent-alpha', sessionId: 'sess_1', userText: 'Go', nowMs: 1000 }),
    );
  const start = { event: 'tool.started', tool: 'patch', tool_call_id: 'call_1' };
  const end = { event: 'tool.completed', tool: 'patch', tool_call_id: 'call_1' };

  it('keeps the calls apart and ends each one', () => {
    const run = play([{ ...start, preview: 'a' }, { ...end, preview: 'one' }, { ...start, preview: 'b' }]);
    expect(new Set(run.toolCalls.map((call) => call.id)).size).toBe(2);
    expect(run.parts.map((part) => part.id)).toEqual(run.toolCalls.map((call) => call.id));
    expect(run.toolCalls.map((call) => call.status)).toEqual(['completed', 'running']);

    const done = applyRunStreamPayload(run, framePayload('run_1', 3, { ...end, preview: 'two' }), 1003);
    expect(done.toolCalls.map((call) => [call.preview, call.resultPreview])).toEqual([['a', 'one'], ['b', 'two']]);
  });

  it('ties an approval to the call that is waiting', () => {
    const run = play([start, end, start, { event: 'approval.request', request_id: 'req_1', tool_call_id: 'call_1' }]);
    expect(run.pendingApproval?.gatedToolCallIds).toEqual([run.toolCalls[1].id]);
  });

  it('shows a sub-agent that goes on as the one line it has', () => {
    const run = play([
      { event: 'subagent.start', subagent_id: 'sub_1', goal: 'First pass' },
      { event: 'subagent.complete', subagent_id: 'sub_1', summary: 'Done' },
      { event: 'subagent.start', subagent_id: 'sub_1', goal: 'Second pass' },
    ]);
    expect(run.toolCalls).toHaveLength(1);
    expect(run.toolCalls[0]).toMatchObject({ preview: 'Second pass', status: 'running' });
    expect(run.parts).toHaveLength(1);
  });
});
