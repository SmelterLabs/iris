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

  it('resets terminal fields cleanly when a finished worker is continued under the same subagentId', () => {
    let roster = applySubagentEvent(
      undefined,
      {
        event: 'subagent.start',
        subagent_id: 'sub-1',
        child_session_id: 'child-1',
        delegation_id: 'del-1',
        goal: 'Audit API',
      },
      10_000,
    );
    roster = applySubagentEvent(
      roster,
      {
        event: 'subagent.complete',
        subagent_id: 'sub-1',
        status: 'completed',
        summary: 'First pass done. Want me to check auth too?',
        duration_seconds: 12,
      },
      22_000,
    );
    expect(roster.items[0].status).toBe('completed');
    expect(roster.items[0].live).toBe(false);
    expect(roster.items[0].acceptingSteer).toBe(false);
    expect(roster.items[0].endedAt).toBe(22_000);
    expect(roster.items[0].durationSeconds).toBe(12);

    // Continued run starts with spawn_requested under the same subagent_id 10 minutes later.
    roster = applySubagentEvent(
      roster,
      {
        event: 'subagent.spawn_requested',
        subagent_id: 'sub-1',
        delegation_id: 'del-2',
      },
      622_000,
    );
    expect(roster.items).toHaveLength(1);
    expect(roster.items[0].status).toBe('queued');
    expect(roster.items[0].live).toBe(true);
    expect(roster.items[0].acceptingSteer).toBe(false);
    expect(roster.items[0].endedAt).toBeUndefined();
    expect(roster.items[0].durationSeconds).toBeUndefined();
    expect(roster.items[0].summary).toBeUndefined();
    expect(roster.items[0].startedAt).toBe(10_000);
    expect(roster.items[0].resumedAt).toBe(622_000);
    expect(roster.items[0].delegationId).toBe('del-2');

    roster = applySubagentEvent(
      roster,
      {
        event: 'subagent.start',
        subagent_id: 'sub-1',
        child_session_id: 'child-1',
      },
      623_000,
    );
    expect(roster.items[0].status).toBe('running');
    expect(roster.items[0].live).toBe(true);
    expect(roster.items[0].acceptingSteer).toBe(true);
    expect(roster.items[0].endedAt).toBeUndefined();
    expect(roster.items[0].durationSeconds).toBeUndefined();

    roster = applySubagentEvent(
      roster,
      {
        event: 'subagent.complete',
        subagent_id: 'sub-1',
        status: 'completed',
        summary: 'Auth checks passed.',
        duration_seconds: 5,
      },
      628_000,
    );
    expect(roster.items[0].status).toBe('completed');
    expect(roster.items[0].live).toBe(false);
    expect(roster.items[0].acceptingSteer).toBe(false);
    expect(roster.items[0].endedAt).toBe(628_000);
    expect(roster.items[0].durationSeconds).toBe(5);
    expect(roster.items[0].summary).toBe('Auth checks passed.');
  });

  it('does not revive a finished worker on trailing tool, thinking, or progress events, but revives on start or live roster reconciliation', () => {
    for (const [terminalStatus, event] of [
      ['completed', { event: 'subagent.tool', subagent_id: 'sub-x', tool_name: 'read_file', tool_preview: 'a.ts' }],
      ['failed', { event: 'subagent.thinking', subagent_id: 'sub-x', text: 'Re-checking logs' }],
      ['interrupted', { event: 'subagent.progress', subagent_id: 'sub-x' }],
    ] as const) {
      let roster = applySubagentEvent(
        undefined,
        { event: 'subagent.complete', subagent_id: 'sub-x', status: terminalStatus, duration_seconds: 9, summary: 'old' },
        5_000,
      );
      roster = applySubagentEvent(roster, event, 50_000);
      expect(roster.items[0].status).toBe(terminalStatus);
      expect(roster.items[0].live).toBe(false);
      expect(roster.items[0].acceptingSteer).toBe(false);
      expect(roster.items[0].endedAt).toBe(5_000);
      expect(roster.items[0].durationSeconds).toBe(9);
      expect(roster.items[0].summary).toBe('old');
      expect(roster.items[0].resumedAt).toBeUndefined();
    }

    // A direct subagent.start on a finished worker revives it cleanly.
    let started = applySubagentEvent(
      undefined,
      { event: 'subagent.complete', subagent_id: 'sub-s', status: 'interrupted', duration_seconds: 7, summary: 'stopped' },
      5_000,
    );
    started = applySubagentEvent(started, { event: 'subagent.start', subagent_id: 'sub-s' }, 60_000);
    expect(started.items[0].status).toBe('running');
    expect(started.items[0].live).toBe(true);
    expect(started.items[0].acceptingSteer).toBe(true);
    expect(started.items[0].endedAt).toBeUndefined();
    expect(started.items[0].durationSeconds).toBeUndefined();
    expect(started.items[0].summary).toBeUndefined();
    expect(started.items[0].resumedAt).toBe(60_000);

    // Reconciling a previously failed/interrupted/completed worker that came back live resets terminal fields.
    let roster = applySubagentEvent(
      undefined,
      {
        event: 'subagent.complete',
        subagent_id: 'sub-r',
        status: 'failed',
        summary: 'BLOCKED: no approval channel',
        duration_seconds: 14,
      },
      10_000,
    );
    roster = reconcileSubagentRoster(
      roster,
      {
        supported: true,
        sessionId: 'sess-1',
        subagents: [
          {
            subagentId: 'sub-r',
            status: 'running',
            live: true,
            acceptingSteer: true,
            startedAt: 1_700_000_200,
          },
        ],
      },
      1_700_000_205_000,
    );
    expect(roster.items[0].status).toBe('running');
    expect(roster.items[0].live).toBe(true);
    expect(roster.items[0].acceptingSteer).toBe(true);
    expect(roster.items[0].endedAt).toBeUndefined();
    expect(roster.items[0].durationSeconds).toBeUndefined();
    expect(roster.items[0].summary).toBeUndefined();
    expect(roster.items[0].resumedAt).toBe(1_700_000_200_000);
  });
});
