import { describe, expect, it } from 'vitest';
import {
  formatBackgroundTasksLabel,
  formatSubagentsLabel,
  formatSubagentsPlainSummary,
  placeSidebarTooltip,
  summarizeActiveSubagents,
} from './sidebarActivity';
import type { SessionSubagentRoster, SubagentState } from './subagents';

function worker(overrides: Partial<SubagentState> = {}): SubagentState {
  return {
    subagentId: 'sub-1',
    depth: 0,
    goal: 'Audit latency',
    model: 'google/gemini-4-neon',
    provider: 'openrouter',
    status: 'running',
    live: true,
    acceptingSteer: true,
    toolCount: 0,
    recentTools: [],
    filesRead: [],
    filesWritten: [],
    startedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function roster(items: SubagentState[]): SessionSubagentRoster {
  return { supported: true, items };
}

describe('summarizeActiveSubagents', () => {
  it('returns null when empty or when no workers are queued or running', () => {
    expect(summarizeActiveSubagents(null)).toBeNull();
    expect(summarizeActiveSubagents(undefined)).toBeNull();
    expect(summarizeActiveSubagents(roster([]))).toBeNull();
    expect(
      summarizeActiveSubagents(
        roster([
          worker({ subagentId: 'sub-1', status: 'completed', live: false }),
          worker({ subagentId: 'sub-2', status: 'failed', live: false }),
          worker({ subagentId: 'sub-3', status: 'interrupted', live: false }),
        ]),
      ),
    ).toBeNull();
  });

  it('counts queued and running workers and aggregates models ordered by count then name', () => {
    const summary = summarizeActiveSubagents(
      roster([
        worker({ subagentId: 'sub-1', status: 'running', model: 'anthropic/claude-opus-5-6' }),
        worker({ subagentId: 'sub-2', status: 'running', model: 'google/gemini-4-neon' }),
        worker({ subagentId: 'sub-3', status: 'queued', model: 'google/gemini-4-neon' }),
        worker({ subagentId: 'sub-4', status: 'running', model: 'google/gemini-4-neon' }),
        worker({ subagentId: 'sub-5', status: 'completed', model: 'openai/gpt-6' }),
      ]),
    );

    expect(summary).toEqual({
      total: 4,
      models: [
        { name: 'Gemini 4 Neon', count: 3, tintId: 'gemini' },
        { name: 'Opus 5.6', count: 1, tintId: 'claude' },
      ],
    });
  });

  it('falls back to Sub-agent and accent tint when a worker reports no model', () => {
    const summary = summarizeActiveSubagents(
      roster([
        worker({ subagentId: 'sub-1', model: undefined, provider: undefined }),
      ]),
    );
    expect(summary).toEqual({
      total: 1,
      models: [{ name: 'Sub-agent', count: 1, tintId: 'accent' }],
    });
  });
});

describe('activity labels', () => {
  it('formats background task labels with singular and plural copy', () => {
    expect(formatBackgroundTasksLabel(0)).toBeNull();
    expect(formatBackgroundTasksLabel(-1)).toBeNull();
    expect(formatBackgroundTasksLabel(1)).toBe('Background task running');
    expect(formatBackgroundTasksLabel(2)).toBe('2 background tasks running');
  });

  it('formats subagent labels and plain row summaries', () => {
    expect(formatSubagentsLabel(null)).toBeNull();
    expect(formatSubagentsLabel({ total: 1, models: [{ name: 'Gemini 4 Neon', count: 1, tintId: 'gemini' }] }))
      .toBe('1 subagent running');
    expect(formatSubagentsLabel({ total: 10, models: [{ name: 'Gemini 4 Neon', count: 10, tintId: 'gemini' }] }))
      .toBe('10 subagents running');

    expect(
      formatSubagentsPlainSummary({
        total: 4,
        models: [
          { name: 'Gemini 4 Neon', count: 3, tintId: 'gemini' },
          { name: 'Opus 5.6', count: 1, tintId: 'claude' },
        ],
      }),
    ).toBe('4 subagents running (3 × Gemini 4 Neon, 1 × Opus 5.6)');
  });
});

describe('placeSidebarTooltip', () => {
  const viewport = { width: 1200, height: 800 };

  it('centers above the anchor when space permits', () => {
    const pos = placeSidebarTooltip(
      { left: 220, top: 200, right: 244, bottom: 214, width: 24, height: 14 },
      { width: 180, height: 52 },
      viewport,
    );
    expect(pos).toEqual({ x: 142, y: 141 });
  });

  it('flips below the anchor near the top edge and clamps horizontally inside the viewport', () => {
    const pos = placeSidebarTooltip(
      { left: 8, top: 12, right: 32, bottom: 26, width: 24, height: 14 },
      { width: 200, height: 48 },
      viewport,
    );
    expect(pos).toEqual({ x: 10, y: 33 });
  });

  it('clamps to the right viewport margin when anchored near the right edge', () => {
    const pos = placeSidebarTooltip(
      { left: 1170, top: 300, right: 1194, bottom: 314, width: 24, height: 14 },
      { width: 180, height: 48 },
      viewport,
    );
    expect(pos).toEqual({ x: 1010, y: 245 });
  });
});
