import { describe, expect, it } from 'vitest';
import {
  applyPolledRunStatus,
  applyRunStreamPayload,
  buildRunInputPayload,
  createInitialRunState,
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

  it('formats plain text, text file attachments, and multimodal image payloads', () => {
    expect(buildRunInputPayload('Hello', [])).toBe('Hello');

    const withFile = buildRunInputPayload('Review this', [
      {
        id: 'f1',
        kind: 'text',
        name: 'notes.txt',
        mimeType: 'text/plain',
        size: 12,
        data: 'hello world',
      },
    ]);
    expect(typeof withFile).toBe('string');
    expect(withFile).toContain('Attached file: notes.txt');
    expect(withFile).toContain('hello world');

    const withImage = buildRunInputPayload('Describe image', [
      {
        id: 'i1',
        kind: 'image',
        name: 'shot.png',
        mimeType: 'image/png',
        size: 100,
        data: 'data:image/png;base64,AAAA',
      },
    ]);
    expect(Array.isArray(withImage)).toBe(true);
    if (Array.isArray(withImage)) {
      expect(withImage[0].role).toBe('user');
      expect(withImage[0].content).toEqual([
        { type: 'text', text: 'Describe image' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ]);
    }
  });
});
