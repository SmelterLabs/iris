import { describe, expect, it } from 'vitest';
import type { SubagentState } from './subagents';
import {
  formatCompactTokens,
  formatSubagentActivityLine,
  formatSubagentDuration,
  groupSubagentBatches,
  isApprovalBlockedSummary,
  shortModelLabel,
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

    expect(formatCompactTokens(850)).toBe('850');
    expect(formatCompactTokens(14_200)).toBe('14.2k');
    expect(formatCompactTokens(1_500_000)).toBe('1.5M');
  });
});
