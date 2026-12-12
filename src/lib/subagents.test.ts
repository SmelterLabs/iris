import { describe, expect, it } from 'vitest';
import {
  applySubagentEvent,
  reconcileSubagentRoster,
  subagentSessionKey,
} from './subagents';

describe('subagents store reducer', () => {
  it('tracks all six lifecycle events strictly by subagent_id without cross-talk', () => {
    let roster = applySubagentEvent(
      undefined,
      {
        event: 'subagent.spawn_requested',
        subagent_id: 'sub-1',
        goal: 'Review API',
        model: 'model-alpha',
      },
      1000,
    );
    expect(roster.items).toHaveLength(1);
    expect(roster.items[0].status).toBe('queued');
    expect(roster.items[0].model).toBe('model-alpha');

    roster = applySubagentEvent(
      roster,
      {
        event: 'subagent.start',
        subagent_id: 'sub-1',
        child_session_id: 'child-1',
        provider: 'prov-a',
      },
      1100,
    );
    expect(roster.items[0].status).toBe('running');
    expect(roster.items[0].acceptingSteer).toBe(true);
    expect(roster.items[0].childSessionId).toBe('child-1');

    roster = applySubagentEvent(
      roster,
      {
        event: 'subagent.start',
        subagent_id: 'sub-2',
        goal: 'Review UI',
        model: 'model-beta',
      },
      1200,
    );
    expect(roster.items.map((w) => w.subagentId)).toEqual(['sub-1', 'sub-2']);

    roster = applySubagentEvent(
      roster,
      {
        event: 'subagent.tool',
        subagent_id: 'sub-1',
        tool_name: 'read_file',
        tool_preview: 'src/lib/runs.ts',
        tool_count: 3,
        files_read: ['src/lib/runs.ts'],
      },
      1300,
    );
    expect(roster.items[0].lastTool).toBe('read_file');
    expect(roster.items[0].toolCount).toBe(3);
    expect(roster.items[0].recentTools).toHaveLength(1);
    expect(roster.items[1].toolCount).toBe(0);

    // An event missing subagent_id is ignored rather than guessed onto a running worker.
    const beforeUnknown = roster;
    roster = applySubagentEvent(roster, { event: 'subagent.complete', status: 'failed' }, 1400);
    expect(roster).toBe(beforeUnknown);

    roster = applySubagentEvent(
      roster,
      {
        event: 'subagent.complete',
        subagent_id: 'sub-1',
        status: 'completed',
        summary: 'API looks solid',
        duration_seconds: 2.5,
        input_tokens: 900,
        output_tokens: 210,
      },
      3500,
    );
    expect(roster.items[0].status).toBe('completed');
    expect(roster.items[0].live).toBe(false);
    expect(roster.items[0].acceptingSteer).toBe(false);
    expect(roster.items[0].summary).toBe('API looks solid');
    expect(roster.items[0].inputTokens).toBe(900);
    // Worker 2 remains untouched.
    expect(roster.items[1].status).toBe('running');
  });

  it('reconciles historical and live roster rows while preserving order and live trails', () => {
    let roster = applySubagentEvent(
      undefined,
      {
        event: 'subagent.tool',
        subagent_id: 'sub-2',
        goal: 'Live worker',
        tool_name: 'search_files',
        tool_preview: 'pattern=foo',
      },
      2000,
    );
    roster = reconcileSubagentRoster(
      roster,
      {
        supported: true,
        sessionId: 'sess-1',
        subagents: [
          {
            subagentId: 'sub-1',
            goal: 'Earlier worker',
            model: 'model-a',
            status: 'completed',
            live: false,
            startedAt: 1700000000,
            endedAt: 1700000010,
          },
          {
            subagentId: 'sub-2',
            goal: 'Live worker',
            model: 'model-b',
            status: 'running',
            live: true,
            acceptingSteer: true,
            toolCount: 4,
          },
        ],
      },
      3000,
    );
    expect(roster.supported).toBe(true);
    // Existing order stays stable (sub-2 first, newly discovered sub-1 appended).
    expect(roster.items.map((w) => w.subagentId)).toEqual(['sub-2', 'sub-1']);
    expect(roster.items[0].recentTools).toHaveLength(1);
    expect(roster.items[0].model).toBe('model-b');
    expect(roster.items[0].acceptingSteer).toBe(true);
    expect(roster.items[1].startedAt).toBe(1700000000000);
    expect(subagentSessionKey('agent-a', 'sess-1')).toBe('agent-a::sess-1');
  });
});
