import { describe, expect, it } from 'vitest';
import { compareRun, groupAgentPaneRuns, runMembers, splitAgentPaneRuns } from './agentPaneRuns';
import type { SubagentState } from './subagents';
import { groupSubagentBatches, type AnchoredSubagentBatches } from './subagentView';

const NOW = 1_800_000_000_000;

function worker(subagentId: string, overrides: Partial<SubagentState> = {}): SubagentState {
  return {
    subagentId,
    delegationId: 'del-1',
    depth: 0,
    goal: 'Audit transport reconnect logic',
    status: 'completed',
    live: false,
    acceptingSteer: false,
    toolCount: 0,
    recentTools: [],
    filesRead: [],
    filesWritten: [],
    startedAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

const ids = (items: readonly SubagentState[]) => items.map((item) => item.subagentId);

/** Anchors each delegation of `items` to the turn named for it. */
function anchor(items: SubagentState[], turnOf: Record<string, string>): AnchoredSubagentBatches {
  const byTurnId = new Map<string, ReturnType<typeof groupSubagentBatches>>();
  for (const batch of groupSubagentBatches(items)) {
    const turn = turnOf[batch.delegationId ?? ''];
    byTurnId.set(turn, [...(byTurnId.get(turn) ?? []), batch]);
  }
  return { byTurnId, unanchored: [] };
}

describe('groupAgentPaneRuns', () => {
  it('has no runs without workers', () => {
    expect(groupAgentPaneRuns([])).toEqual([]);
    expect(splitAgentPaneRuns([], [])).toEqual({ current: [], earlier: [], earlierCount: 0 });
  });

  it('makes one run per delegation when the chat anchors nothing, oldest first', () => {
    const items = [
      worker('sub-c', { delegationId: 'del-2', startedAt: NOW + 60_000 }),
      worker('sub-a', { startedAt: NOW }),
      worker('sub-d', { delegationId: 'del-2', startedAt: NOW + 61_000 }),
      worker('sub-b', { startedAt: NOW + 1000 }),
    ];
    const runs = groupAgentPaneRuns(items);
    expect(runs.map((run) => [run.id, run.number, ids(run.items)])).toEqual([
      ['delegation:del-1', 1, ['sub-a', 'sub-b']],
      ['delegation:del-2', 2, ['sub-c', 'sub-d']],
    ]);
  });

  it('joins the delegations of one turn into one run, as the pills are anchored', () => {
    const items = [
      worker('sub-a', { delegationId: 'del-1', startedAt: NOW }),
      worker('sub-b', { delegationId: 'del-2', startedAt: NOW + 2000 }),
      worker('sub-c', { delegationId: 'del-3', startedAt: NOW + 90_000 }),
    ];
    const runs = groupAgentPaneRuns(
      items,
      anchor(items, { 'del-1': 'turn-1', 'del-2': 'turn-1', 'del-3': 'turn-2' }),
    );
    expect(runs.map((run) => [run.id, ids(run.items)])).toEqual([
      ['turn:turn-1', ['sub-a', 'sub-b']],
      ['turn:turn-2', ['sub-c']],
    ]);
  });

  it('keeps a worker the anchoring does not know in a run of its delegation', () => {
    const known = [worker('sub-a', { startedAt: NOW })];
    const items = [...known, worker('sub-b', { delegationId: 'del-2', startedAt: NOW + 5000 })];
    const runs = groupAgentPaneRuns(items, anchor(known, { 'del-1': 'turn-1' }));
    expect(runs.map((run) => run.id)).toEqual(['turn:turn-1', 'delegation:del-2']);
  });

  it('keeps roster order between runs that started together', () => {
    const items = [worker('sub-a', { delegationId: 'del-2' }), worker('sub-b', { delegationId: 'del-1' })];
    expect(groupAgentPaneRuns(items).map((run) => run.id)).toEqual(['delegation:del-2', 'delegation:del-1']);
  });
});

describe('splitAgentPaneRuns', () => {
  const split = (items: SubagentState[]) => splitAgentPaneRuns(items, groupAgentPaneRuns(items));

  it('shows the only run and tucks nothing away', () => {
    const items = [worker('sub-a'), worker('sub-b')];
    expect(split(items)).toEqual({ current: items, earlier: [], earlierCount: 0 });
  });

  it('shows the latest run and puts finished older runs behind it, the most recent first', () => {
    const items = [
      worker('sub-a', { delegationId: 'del-1', startedAt: NOW }),
      worker('sub-b', { delegationId: 'del-1', startedAt: NOW }),
      worker('sub-c', { delegationId: 'del-2', startedAt: NOW + 60_000 }),
      worker('sub-d', { delegationId: 'del-3', startedAt: NOW + 120_000, status: 'running', live: true }),
      worker('sub-e', { delegationId: 'del-3', startedAt: NOW + 120_000 }),
    ];
    const runs = split(items);
    expect(ids(runs.current)).toEqual(['sub-d', 'sub-e']);
    expect(runs.earlier.map((run) => [run.number, ids(run.items)])).toEqual([
      [2, ['sub-c']],
      [1, ['sub-a', 'sub-b']],
    ]);
    expect(runs.earlierCount).toBe(3);
  });

  it('is the most recent run when nothing is running', () => {
    const items = [
      worker('sub-a', { delegationId: 'del-1', startedAt: NOW }),
      worker('sub-b', { delegationId: 'del-2', startedAt: NOW + 60_000 }),
    ];
    expect(ids(split(items).current)).toEqual(['sub-b']);
  });

  it('never tucks away a run that still has a worker running or queued', () => {
    const items = [
      worker('sub-a', { delegationId: 'del-1', startedAt: NOW, status: 'running', live: true }),
      worker('sub-b', { delegationId: 'del-1', startedAt: NOW }),
      worker('sub-c', { delegationId: 'del-2', startedAt: NOW + 30_000 }),
      worker('sub-d', { delegationId: 'del-3', startedAt: NOW + 60_000, status: 'queued' }),
    ];
    const runs = split(items);
    expect(ids(runs.current)).toEqual(['sub-a', 'sub-b', 'sub-d']);
    expect(runs.earlier.map((run) => ids(run.items))).toEqual([['sub-c']]);
  });
});

describe('the run the compare view shows', () => {
  const items = [
    worker('sub-a', { delegationId: 'del-1', startedAt: NOW }),
    worker('sub-b', { delegationId: 'del-1', startedAt: NOW }),
    worker('sub-c', { delegationId: 'del-2', startedAt: NOW + 60_000, status: 'running', live: true }),
    worker('sub-d', { delegationId: 'del-2', startedAt: NOW + 60_000 }),
  ];

  it('is the current one, or the run of the worker asked for', () => {
    expect(compareRun(items)).toEqual(['sub-c', 'sub-d']);
    expect(compareRun(items, null, 'sub-d')).toEqual(['sub-c', 'sub-d']);
    expect(compareRun(items, null, 'sub-b')).toEqual(['sub-a', 'sub-b']);
    expect(compareRun(items, null, 'missing')).toEqual([]);
  });

  it('follows the workers of one turn when the chat anchors them', () => {
    const anchored = anchor(items, { 'sub-a': 'turn-1', 'sub-b': 'turn-1', 'sub-c': 'turn-1', 'sub-d': 'turn-1' });
    expect(compareRun(items, anchored)).toEqual(['sub-a', 'sub-b', 'sub-c', 'sub-d']);
  });

  it('gains a worker that joins it and stays put when a newer run starts', () => {
    const opened = compareRun(items);
    const later = [
      ...items,
      worker('sub-e', { delegationId: 'del-2', startedAt: NOW + 70_000 }),
      worker('sub-f', { delegationId: 'del-3', startedAt: NOW + 90_000, status: 'running', live: true }),
    ];
    expect(runMembers(later, null, opened)).toEqual(['sub-c', 'sub-d', 'sub-e']);
  });
});
