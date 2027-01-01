import { describe, expect, it, vi } from 'vitest';
import type { SubagentState } from './subagents';
import type { Turn } from './transcript';
import {
  anchorSubagentBatchesToTurns,
  cleanSubagentText,
  formatCompactTokens,
  formatSubagentActivityLine,
  formatSubagentDuration,
  formatSubagentRowLine,
  groupSubagentBatches,
  isApprovalBlockedSummary,
  shortModelLabel,
  subagentDisplayState,
  subagentModelName,
  summarizeAgentPane,
  SUBAGENT_FALLBACK_TITLE,
  subagentTaskTitle,
  subagentTitle,
  summarizeSubagentBatch,
} from './subagentView';

function makeWorker(overrides: Partial<SubagentState> = {}): SubagentState {
  return {
    subagentId: 'sub-1',
    depth: 0,
    goal: 'Inspect API contract',
    status: 'running',
    live: true,
    acceptingSteer: true,
    toolCount: 0,
    recentTools: [],
    filesRead: [],
    filesWritten: [],
    startedAt: 10_000,
    updatedAt: 10_000,
    ...overrides,
  };
}

describe('subagentView', () => {
  it('groups workers by delegationId in stable first-seen order', () => {
    const batches = groupSubagentBatches([
      makeWorker({ subagentId: 'a', delegationId: 'del-1' }),
      makeWorker({ subagentId: 'b', delegationId: 'del-2' }),
      makeWorker({ subagentId: 'c', delegationId: 'del-1' }),
    ]);
    expect(batches).toHaveLength(2);
    expect(batches[0].delegationId).toBe('del-1');
    expect(batches[0].items.map((w) => w.subagentId)).toEqual(['a', 'c']);
    expect(batches[1].delegationId).toBe('del-2');
    expect(batches[1].items.map((w) => w.subagentId)).toEqual(['b']);
  });

  it('summarizes counts, attention state, and quiet headline', () => {
    const summary = summarizeSubagentBatch([
      makeWorker({ subagentId: 'a', status: 'completed', live: false }),
      makeWorker({ subagentId: 'b', status: 'completed', live: false }),
      makeWorker({ subagentId: 'c', status: 'running', live: true }),
    ]);
    expect(summary.headline).toBe('3 workers · 1 working · 2 returned');
    expect(summary.needsAttention).toBe(false);

    const failed = summarizeSubagentBatch([
      makeWorker({ subagentId: 'a', status: 'failed', live: false, summary: 'boom' }),
    ]);
    expect(failed.headline).toBe('1 worker · 1 failed');
    expect(failed.needsAttention).toBe(true);
  });

  it('flags fail-closed background approval blocks clearly', () => {
    expect(isApprovalBlockedSummary('BLOCKED: no approval channel for background child')).toBe(true);
    expect(isApprovalBlockedSummary('Completed cleanly')).toBe(false);
    const line = formatSubagentActivityLine(
      makeWorker({
        status: 'failed',
        live: false,
        summary: 'BLOCKED: no approval channel',
      }),
    );
    expect(line).toContain('Blocked on approval');
  });

  it('formats short model labels, durations, and compact tokens', () => {
    expect(shortModelLabel('anthropic/claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(shortModelLabel('gpt-5.4')).toBe('gpt-5.4');
    expect(shortModelLabel('')).toBeNull();

    expect(
      formatSubagentDuration(makeWorker({ startedAt: 1_000, status: 'running' }), 15_400),
    ).toBe('14s');
    expect(
      formatSubagentDuration(makeWorker({ durationSeconds: 125, status: 'completed', live: false })),
    ).toBe('2m 5s');
    expect(
      formatSubagentDuration(
        makeWorker({
          startedAt: 1_000,
          resumedAt: 600_000,
          durationSeconds: 125,
          status: 'running',
          live: true,
        }),
        608_400,
      ),
    ).toBe('8s');
    expect(
      formatSubagentDuration(
        makeWorker({
          startedAt: 1_000,
          resumedAt: 600_000,
          endedAt: 605_000,
          durationSeconds: undefined,
          status: 'completed',
          live: false,
        }),
      ),
    ).toBe('5s');

    expect(formatCompactTokens(850)).toBe('850');
    expect(formatCompactTokens(14_200)).toBe('14.2k');
    expect(formatCompactTokens(1_500_000)).toBe('1.5M');
  });

  it('anchors sub-agent batches to the dispatching turn even after newer turns arrive', () => {
    const makeTurn = (id: string, atMs: number, delegateResult?: string): Turn => ({
      id,
      outcome: 'completed',
      live: false,
      startedAtMs: null,
      needsInput: null,
      blocks: [
        {
          kind: 'user',
          id: `${id}:u`,
          text: 'hi',
          images: [],
          files: [],
          pictures: [],
          matchText: 'hi',
          steer: false,
          atMs,
        },
        ...(delegateResult
          ? [
              {
                kind: 'activity' as const,
                id: `${id}:a`,
                state: 'completed' as const,
                durationSec: 1,
                items: [
                  {
                    kind: 'tool' as const,
                    id: `${id}:t`,
                    name: 'delegate_task',
                    summary: '2 tasks',
                    state: 'done' as const,
                    durationSec: 1,
                    args: null,
                    result: delegateResult,
                  },
                ],
              },
            ]
          : []),
        {
          kind: 'reply',
          id: `${id}:r`,
          text: 'done',
          images: [],
          roleLabel: null,
          tokenCount: null,
          atMs: atMs + 500,
        },
      ],
    });

    const turns: Turn[] = [
      makeTurn('turn-1', 10_000, '{"status":"dispatched","delegation_id":"deleg_abc"}'),
      makeTurn('turn-2', 20_000),
      makeTurn('turn-3', 30_000),
    ];
    const batches = groupSubagentBatches([
      makeWorker({ subagentId: 's1', delegationId: 'deleg_abc', startedAt: 10_200 }),
      makeWorker({ subagentId: 's2', delegationId: 'deleg_abc', startedAt: 10_250 }),
    ]);

    const anchored = anchorSubagentBatchesToTurns(batches, turns);
    expect(anchored.unanchored).toHaveLength(0);
    expect(anchored.byTurnId.get('turn-1')?.map((b) => b.delegationId)).toEqual(['deleg_abc']);
    expect(anchored.byTurnId.has('turn-2')).toBe(false);
    expect(anchored.byTurnId.has('turn-3')).toBe(false);
  });

  it('falls back to turn timestamps while a live delegate_task has no result yet', () => {
    const turns: Turn[] = [
      {
        id: 'turn-1',
        outcome: 'completed',
        live: false,
        startedAtMs: null,
        needsInput: null,
        blocks: [
          {
            kind: 'user',
            id: 't1:u',
            text: 'earlier',
            images: [],
            files: [],
            pictures: [],
            matchText: 'earlier',
            steer: false,
            atMs: 10_000,
          },
        ],
      },
      {
        id: 'live-2',
        outcome: 'running',
        live: true,
        startedAtMs: 50_000,
        needsInput: null,
        blocks: [],
      },
    ];
    const batches = groupSubagentBatches([
      makeWorker({ subagentId: 's1', delegationId: 'deleg_live', startedAt: 50_800 }),
    ]);

    const anchored = anchorSubagentBatchesToTurns(batches, turns);
    expect(anchored.byTurnId.get('live-2')?.map((b) => b.delegationId)).toEqual(['deleg_live']);
    expect(anchored.byTurnId.has('turn-1')).toBe(false);
  });

  it('keeps workers without a delegationId in individual batches', () => {
    const batches = groupSubagentBatches([
      makeWorker({ subagentId: 'hist-1', delegationId: undefined, startedAt: 10_000 }),
      makeWorker({ subagentId: 'hist-2', delegationId: undefined, startedAt: 90_000 }),
    ]);
    expect(batches).toHaveLength(2);
    expect(batches.map((b) => [b.id, b.delegationId, b.items.map((w) => w.subagentId)])).toEqual([
      ['subagent:hist-1', null, ['hist-1']],
      ['subagent:hist-2', null, ['hist-2']],
    ]);
  });

  it('keeps batches unanchored only when no turns are loaded yet', () => {
    const batches = groupSubagentBatches([makeWorker({ subagentId: 's1', delegationId: 'deleg_0' })]);
    const anchored = anchorSubagentBatchesToTurns(batches, []);
    expect(anchored.byTurnId.size).toBe(0);
    expect(anchored.unanchored).toHaveLength(1);
  });

  it('omits finished sub-agents older than the earliest loaded turn instead of pinning them to later messages', () => {
    const makeTimedTurn = (id: string, atMs: number, withDelegate = false): Turn => ({
      id,
      outcome: 'completed',
      live: false,
      startedAtMs: null,
      needsInput: null,
      blocks: [
        {
          kind: 'user',
          id: `${id}:u`,
          text: 'hello',
          images: [],
          files: [],
          pictures: [],
          matchText: 'hello',
          steer: false,
          atMs,
        },
        ...(withDelegate
          ? [
              {
                kind: 'activity' as const,
                id: `${id}:a`,
                state: 'completed' as const,
                durationSec: 1,
                items: [
                  {
                    kind: 'tool' as const,
                    id: `${id}:t`,
                    name: 'delegate_task',
                    summary: '1 task',
                    state: 'done' as const,
                    durationSec: 1,
                    args: null,
                    result: null,
                  },
                ],
              },
            ]
          : []),
      ],
    });

    const turns: Turn[] = [
      makeTimedTurn('turn-recent-1', 1_000_000, true),
      makeTimedTurn('turn-recent-2', 2_000_000),
    ];
    const batches = groupSubagentBatches([
      makeWorker({ subagentId: 'old-1', status: 'completed', live: false, startedAt: 100_000 }),
      makeWorker({ subagentId: 'old-2', status: 'completed', live: false, startedAt: 200_000 }),
      makeWorker({ subagentId: 'old-live', status: 'running', live: true, startedAt: 300_000 }),
      makeWorker({ subagentId: 'recent-1', status: 'completed', live: false, startedAt: 1_001_000 }),
      makeWorker({ subagentId: 'recent-2', status: 'completed', live: false, startedAt: 1_002_000 }),
    ]);

    const anchored = anchorSubagentBatchesToTurns(batches, turns);
    expect(anchored.byTurnId.get('turn-recent-1')?.flatMap((b) => b.items.map((w) => w.subagentId))).toEqual([
      'recent-1',
      'recent-2',
    ]);
    expect(anchored.byTurnId.has('turn-recent-2')).toBe(false);
    expect(anchored.unanchored.flatMap((b) => b.items.map((w) => w.subagentId))).toEqual(['old-live']);
  });

  it('does not pin finished sub-agents with no timestamp onto an unrelated last turn', () => {
    const turns: Turn[] = [
      {
        id: 'turn-1',
        outcome: 'completed',
        live: false,
        startedAtMs: null,
        needsInput: null,
        blocks: [],
      },
    ];
    const batches = groupSubagentBatches([
      makeWorker({ subagentId: 'done-no-ts', status: 'completed', live: false, startedAt: 0 }),
      makeWorker({ subagentId: 'live-no-ts', status: 'running', live: true, startedAt: 0 }),
    ]);

    const anchored = anchorSubagentBatchesToTurns(batches, turns);
    expect(anchored.byTurnId.get('turn-1')?.flatMap((b) => b.items.map((w) => w.subagentId))).toEqual([
      'live-no-ts',
    ]);
    expect(anchored.unanchored).toHaveLength(0);
  });

  it('matches compact, pretty-printed, multi-id, and earliest-turn JSON delegation_id results', () => {
    const makeDelegateTurn = (id: string, atMs: number, results: string[]): Turn => ({
      id,
      outcome: 'completed',
      live: false,
      startedAtMs: atMs,
      needsInput: null,
      blocks: [
        {
          kind: 'user',
          id: `${id}:u`,
          text: 'run',
          images: [],
          files: [],
          pictures: [],
          matchText: 'run',
          steer: false,
          atMs,
        },
        {
          kind: 'activity',
          id: `${id}:a`,
          state: 'completed',
          durationSec: 1,
          items: results.map((result, idx) => ({
            kind: 'tool' as const,
            id: `${id}:t:${idx}`,
            name: 'delegate_task',
            summary: 'delegate',
            state: 'done' as const,
            durationSec: 1,
            args: null,
            result,
          })),
        },
      ],
    });

    const turns: Turn[] = [
      makeDelegateTurn('turn-1', 10_000, [
        '{\n  "status": "ok",\n  "delegation_id" : \n  "deleg_pretty",\n  "workers": [{"delegation_id": "deleg_multi"}]\n}',
      ]),
      makeDelegateTurn('turn-2', 20_000, [
        '{"delegation_id":"deleg_pretty","note":"duplicate in later turn"}',
        '{"delegation_id":"deleg_second"}',
      ]),
    ];
    const batches = groupSubagentBatches([
      makeWorker({ subagentId: 's1', delegationId: 'deleg_pretty', startedAt: 25_000 }),
      makeWorker({ subagentId: 's2', delegationId: 'deleg_multi', startedAt: 25_000 }),
      makeWorker({ subagentId: 's3', delegationId: 'deleg_second', startedAt: 10_100 }),
    ]);

    const anchored = anchorSubagentBatchesToTurns(batches, turns);
    expect(anchored.unanchored).toHaveLength(0);
    expect(anchored.byTurnId.get('turn-1')?.map((b) => b.delegationId)).toEqual([
      'deleg_pretty',
      'deleg_multi',
    ]);
    expect(anchored.byTurnId.get('turn-2')?.map((b) => b.delegationId)).toEqual(['deleg_second']);
  });

  it('preserves exact substring fallback for non-JSON or alternate-key delegate_task results and earliest-turn order', () => {
    const makeDelegateTurn = (id: string, atMs: number, result: string): Turn => ({
      id,
      outcome: 'completed',
      live: false,
      startedAtMs: atMs,
      needsInput: null,
      blocks: [
        {
          kind: 'user',
          id: `${id}:u`,
          text: 'run',
          images: [],
          files: [],
          pictures: [],
          matchText: 'run',
          steer: false,
          atMs,
        },
        {
          kind: 'activity',
          id: `${id}:a`,
          state: 'completed',
          durationSec: 1,
          items: [
            {
              kind: 'tool',
              id: `${id}:t`,
              name: 'delegate_task',
              summary: 'delegate',
              state: 'done',
              durationSec: 1,
              args: null,
              result,
            },
          ],
        },
      ],
    });

    const turns: Turn[] = [
      makeDelegateTurn('turn-plain', 10_000, 'dispatched deleg_raw and deleg_shared'),
      makeDelegateTurn('turn-alt', 20_000, '{"id":"deleg_alt","delegation_id":null}'),
      makeDelegateTurn('turn-json', 30_000, '{"delegation_id":"deleg_shared"}'),
    ];
    const batches = groupSubagentBatches([
      makeWorker({ subagentId: 's1', delegationId: 'deleg_raw', startedAt: 35_000 }),
      makeWorker({ subagentId: 's2', delegationId: 'deleg_alt', startedAt: 35_000 }),
      makeWorker({ subagentId: 's3', delegationId: 'deleg_shared', startedAt: 35_000 }),
      makeWorker({ subagentId: 's4', delegationId: 'deleg_missing', status: 'completed', live: false, startedAt: 21_000 }),
    ]);

    const anchored = anchorSubagentBatchesToTurns(batches, turns);
    expect(anchored.unanchored).toHaveLength(0);
    expect(anchored.byTurnId.get('turn-plain')?.map((b) => b.delegationId)).toEqual([
      'deleg_raw',
      'deleg_shared',
    ]);
    expect(anchored.byTurnId.get('turn-alt')?.map((b) => b.delegationId)).toEqual([
      'deleg_alt',
      'deleg_missing',
    ]);
    expect(anchored.byTurnId.has('turn-json')).toBe(false);
  });

  it('anchors historical batches accurately across duplicate, null-interleaved, and non-monotonic turn timestamps', () => {
    const makeTimedTurn = (id: string, atMs: number | null): Turn => ({
      id,
      outcome: 'completed',
      live: false,
      startedAtMs: atMs,
      needsInput: null,
      blocks: atMs === null ? [] : [
        {
          kind: 'user',
          id: `${id}:u`,
          text: 'hi',
          images: [],
          files: [],
          pictures: [],
          matchText: 'hi',
          steer: false,
          atMs,
        },
      ],
    });

    // Monotonic with duplicate timestamps and interleaved null turn
    const monotonicTurns: Turn[] = [
      makeTimedTurn('t0', 10_000),
      makeTimedTurn('t1', 20_000),
      makeTimedTurn('t2', null),
      makeTimedTurn('t3', 20_000),
      makeTimedTurn('t4', 40_000),
    ];
    const monotonicBatches = groupSubagentBatches([
      makeWorker({ subagentId: 'b-before', status: 'completed', live: false, startedAt: 4_000 }),
      makeWorker({ subagentId: 'b-slack', status: 'completed', live: false, startedAt: 5_000 }),
      makeWorker({ subagentId: 'b-dup', status: 'completed', live: false, startedAt: 16_000 }),
      makeWorker({ subagentId: 'b-last', status: 'completed', live: false, startedAt: 50_000 }),
    ]);
    const monoAnchored = anchorSubagentBatchesToTurns(monotonicBatches, monotonicTurns);
    expect(monoAnchored.byTurnId.get('t0')?.map((b) => b.items[0].subagentId)).toEqual(['b-slack']);
    expect(monoAnchored.byTurnId.get('t3')?.map((b) => b.items[0].subagentId)).toEqual(['b-dup']);
    expect(monoAnchored.byTurnId.get('t4')?.map((b) => b.items[0].subagentId)).toEqual(['b-last']);
    expect(monoAnchored.byTurnId.has('t1')).toBe(false);
    expect(monoAnchored.byTurnId.has('t2')).toBe(false);

    // Non-monotonic turn timestamps must fall back to linear scan and pick latest matching index
    const nonMonotonicTurns: Turn[] = [
      makeTimedTurn('nm0', 30_000),
      makeTimedTurn('nm1', 10_000),
      makeTimedTurn('nm2', 50_000),
      makeTimedTurn('nm3', 20_000),
    ];
    const nonMonoBatches = groupSubagentBatches([
      makeWorker({ subagentId: 'nm-a', status: 'completed', live: false, startedAt: 22_000 }),
      makeWorker({ subagentId: 'nm-b', status: 'completed', live: false, startedAt: 11_000 }),
      makeWorker({ subagentId: 'nm-c', status: 'completed', live: false, startedAt: 60_000 }),
    ]);
    const nonMonoAnchored = anchorSubagentBatchesToTurns(nonMonoBatches, nonMonotonicTurns);
    // startedAt=22_000 (+5s=27_000): nm1 (10k) and nm3 (20k) match -> latest is nm3
    expect(nonMonoAnchored.byTurnId.get('nm3')?.map((b) => b.items[0].subagentId)).toEqual(['nm-a', 'nm-c']);
    // startedAt=11_000 (+5s=16_000): only nm1 (10k) matches
    expect(nonMonoAnchored.byTurnId.get('nm1')?.map((b) => b.items[0].subagentId)).toEqual(['nm-b']);
  });

  it('indexes delegation_ids in one pass over turns without quadratic substring scans', () => {
    let blockReads = 0;
    const turns: Turn[] = Array.from({ length: 120 }, (_, i) => {
      const hasDelegate = i % 2 === 0;
      const blocks: Turn['blocks'] = [
        {
          kind: 'user',
          id: `t${i}:u`,
          text: 'run',
          images: [],
          files: [],
          pictures: [],
          matchText: 'run',
          steer: false,
          atMs: 100_000 + i * 10_000,
        },
        {
          kind: 'activity',
          id: `t${i}:a`,
          state: 'completed',
          durationSec: 1,
          items: hasDelegate
            ? [
                {
                  kind: 'tool',
                  id: `t${i}:tool`,
                  name: 'delegate_task',
                  summary: 'delegate',
                  state: 'done',
                  durationSec: 1,
                  args: null,
                  result: JSON.stringify({
                    status: 'completed',
                    delegation_id: `deleg_${i}`,
                    summary: 'x'.repeat(2048),
                  }),
                },
              ]
            : [],
        },
      ];
      const turn: Turn = {
        id: `turn-${i}`,
        outcome: 'completed',
        live: false,
        startedAtMs: 100_000 + i * 10_000,
        needsInput: null,
        get blocks() {
          blockReads += 1;
          return blocks;
        },
      };
      return turn;
    });

    const matchedBatches = groupSubagentBatches(
      Array.from({ length: 60 }, (_, idx) =>
        makeWorker({
          subagentId: `sub-${idx}`,
          delegationId: `deleg_${idx * 2}`,
          status: 'completed',
          live: false,
          startedAt: 100_500 + idx * 20_000,
        }),
      ),
    );

    const includesSpy = vi.spyOn(String.prototype, 'includes');
    try {
      const anchored = anchorSubagentBatchesToTurns(matchedBatches, turns);
      expect(anchored.unanchored).toHaveLength(0);
      expect(anchored.byTurnId.size).toBe(60);
      // Single O(T) pass over turn.blocks (baseline performs 3*T = 360 reads)
      expect(blockReads).toBe(turns.length);
      // Indexed O(1) lookup avoids O(B*T) String.prototype.includes scans (baseline does 1,830)
      expect(includesSpy).toHaveBeenCalledTimes(0);
    } finally {
      includesSpy.mockRestore();
    }
  });
});

describe('cleanSubagentText', () => {
  it('drops the worker label and template section labels a prompt opens with', () => {
    expect(cleanSubagentText('Subagent: CONTEXT: #88')).toBe('');
    expect(cleanSubagentText('Subagent: CONTEXT: #88 Fix the login redirect')).toBe(
      '#88 Fix the login redirect',
    );
    expect(cleanSubagentText('Sub-agent task: Audit the reconnect logic')).toBe(
      'Audit the reconnect logic',
    );
    expect(cleanSubagentText('Delegated task - BACKGROUND: check the cache')).toBe('check the cache');
  });

  it('prefers the task section to the context written before it', () => {
    const prompt = [
      'Subagent: CONTEXT: #88 The demo app drops sessions after a restart.',
      '',
      'TASK: Review the reconnect path in **/workspace/demo-app**.',
      '',
      'CONSTRAINTS: read only',
    ].join('\n');
    expect(cleanSubagentText(prompt)).toBe('Review the reconnect path in /workspace/demo-app.');
    expect(cleanSubagentText('GOAL:\nSummarise the changelog\n\nOUTPUT: three bullets')).toBe(
      'Summarise the changelog',
    );
  });

  it('removes markdown markers and keeps the words', () => {
    expect(cleanSubagentText('**Pushback:** tests catch *regressions*, not `drift`')).toBe(
      'Pushback: tests catch regressions, not drift',
    );
    expect(cleanSubagentText('## Summary\n\n- [x] Coverage is ~~now~~ solid\n- See [the report](https://example.test/r)')).toBe(
      'Summary Coverage is now solid See the report',
    );
    expect(cleanSubagentText('> ***Done*** in two steps')).toBe('Done in two steps');
  });

  it('removes a marker whose partner was cut off', () => {
    expect(cleanSubagentText('**Weighing the pricing point')).toBe('Weighing the pricing point');
    expect(cleanSubagentText('Drafting the verdict**')).toBe('Drafting the verdict');
  });

  it('leaves names, globs and issue numbers alone', () => {
    expect(cleanSubagentText('Read src/__init__.py and call read_file')).toBe(
      'Read src/__init__.py and call read_file',
    );
    expect(cleanSubagentText('Search src/**/*.ts for #88')).toBe('Search src/**/*.ts for #88');
    expect(cleanSubagentText('Check C:/workspace/demo-app and http://host-local:8642')).toBe(
      'Check C:/workspace/demo-app and http://host-local:8642',
    );
  });

  it('collapses whitespace to one line and is empty for nothing readable', () => {
    expect(cleanSubagentText('  Compare\r\n\r\n  both   answers \n')).toBe('Compare both answers');
    expect(cleanSubagentText('Subagent: CONTEXT:')).toBe('');
    expect(cleanSubagentText('**  **')).toBe('');
    expect(cleanSubagentText(undefined)).toBe('');
    expect(cleanSubagentText(null)).toBe('');
  });

  it('titles a worker by its cleaned goal, with a fallback, and omits unknown tasks', () => {
    expect(subagentTitle({ goal: 'Subagent: **Audit** the transport' })).toBe('Audit the transport');
    expect(subagentTitle({ goal: 'Subagent: CONTEXT:' })).toBe(SUBAGENT_FALLBACK_TITLE);
    expect(subagentTitle({ goal: 'Subagent: CONTEXT: #88' })).toBe(SUBAGENT_FALLBACK_TITLE);

    expect(subagentTaskTitle({ goal: 'Subagent: **Audit** the transport' })).toBe('Audit the transport');
    expect(subagentTaskTitle({ goal: '' })).toBeNull();
    expect(subagentTaskTitle({ goal: undefined })).toBeNull();
    expect(subagentTaskTitle({ goal: 'Subagent: CONTEXT:' })).toBeNull();
    expect(subagentTaskTitle({ goal: 'Subagent: CONTEXT: #88' })).toBeNull();
    expect(subagentTaskTitle({ goal: SUBAGENT_FALLBACK_TITLE })).toBeNull();
  });

  it('cleans thoughts and summaries and translates tool calls into plain English', () => {
    expect(
      formatSubagentActivityLine(makeWorker({ lastThinking: '**Weighing** the pricing point…' })),
    ).toBe('Weighing the pricing point…');
    expect(
      formatSubagentActivityLine(
        makeWorker({ status: 'completed', summary: '## Result\n**Coverage** looks solid.' }),
      ),
    ).toBe('Result Coverage looks solid.');
    expect(
      formatSubagentActivityLine(
        makeWorker({ lastTool: 'search_files', lastToolPreview: 'src/**/*.ts\n  __init__' }),
      ),
    ).toBe('Searching files');
    expect(
      formatSubagentActivityLine(
        makeWorker({ lastTool: 'read_file', lastToolPreview: 'src-tauri/src/session_link.rs' }),
      ),
    ).toBe('Reading session_link.rs');
    expect(formatSubagentActivityLine(makeWorker({ status: 'completed', summary: '** **' }))).toBe(
      'Returned',
    );
  });
});

describe('agent pane helpers', () => {
  const done = { status: 'completed', live: false } as const;

  it('counts the workers for the pane header', () => {
    expect(summarizeAgentPane([])).toBe('');
    expect(summarizeAgentPane([makeWorker()])).toBe('1 agent working');
    expect(summarizeAgentPane([makeWorker(), makeWorker({ status: 'queued' })])).toBe(
      '2 agents working',
    );
    expect(summarizeAgentPane([makeWorker(), makeWorker(done)])).toBe('1 working · 1 returned');
    expect(summarizeAgentPane([makeWorker(done), makeWorker(done)])).toBe('2 agents returned');
    expect(summarizeAgentPane([makeWorker(done)])).toBe('1 agent returned');
    expect(
      summarizeAgentPane([
        makeWorker(),
        makeWorker(done),
        makeWorker({ status: 'failed' }),
        makeWorker({ status: 'interrupted' }),
      ]),
    ).toBe('1 working · 1 returned · 1 failed · 1 stopped');
    expect(summarizeAgentPane([makeWorker({ status: 'failed' })])).toBe('1 agent failed');
  });

  it('writes one line for a row: the live verb, then how the worker ended and its steps', () => {
    expect(
      formatSubagentRowLine(makeWorker({ lastThinking: '**Weighing** the pricing point…' })),
    ).toBe('Weighing the pricing point…');
    expect(formatSubagentRowLine(makeWorker({ ...done, toolCount: 3, summary: 'All good.' }))).toBe(
      'Returned · 3 steps',
    );
    expect(formatSubagentRowLine(makeWorker({ ...done, toolCount: 1 }))).toBe('Returned · 1 step');
    expect(formatSubagentRowLine(makeWorker({ ...done, toolCount: 0 }))).toBe('Returned');
    expect(formatSubagentRowLine(makeWorker({ status: 'failed', toolCount: 2 }))).toBe(
      'Failed · 2 steps',
    );
    expect(formatSubagentRowLine(makeWorker({ status: 'interrupted', toolCount: 0 }))).toBe('Stopped');
    expect(
      formatSubagentRowLine(makeWorker({ ...done, toolCount: 2, summary: 'BLOCKED: no approval channel' })),
    ).toBe('Needs approval');
  });

  it('names how a worker reads at a glance, and its model', () => {
    expect(subagentDisplayState(makeWorker())).toBe('working');
    expect(subagentDisplayState(makeWorker({ status: 'queued' }))).toBe('queued');
    expect(subagentDisplayState(makeWorker(done))).toBe('returned');
    expect(subagentDisplayState(makeWorker({ status: 'interrupted' }))).toBe('stopped');
    expect(subagentDisplayState(makeWorker({ ...done, summary: 'approval_blocked' }))).toBe('failed');

    expect(subagentModelName({ model: 'anthropic/claude-opus-5-5', provider: 'anthropic' })).toBe(
      'Opus 5.5',
    );
    expect(subagentModelName({ model: '  ' })).toBe('Sub-agent');
    expect(subagentModelName({})).toBe('Sub-agent');
  });
});
