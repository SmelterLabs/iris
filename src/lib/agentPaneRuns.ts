/**
 * The runs of the agent pane: which sub-agents of a chat belong together, and which of
 * them the pane shows by default.
 *
 * A run is the set of workers started from one turn. The turn is the one the pills in the
 * chat are anchored to (`anchorSubagentBatchesToTurns`), so the pane and the transcript
 * never disagree about what belongs together. Without that anchoring (no transcript yet,
 * or a host that passes none) a run is one delegation.
 *
 * Kept free of Svelte and DOM imports, like `subagentView.ts`.
 */

import { isSubagentActive, type SubagentState } from './subagents';
import { groupSubagentBatches, type AnchoredSubagentBatches } from './subagentView';

export interface AgentPaneRun {
  /** Stable key: the turn the run is anchored to, or its delegation. */
  id: string;
  /** Its place in the chat, counted from 1 at the oldest run. */
  number: number;
  items: SubagentState[];
}

export interface AgentPaneRuns {
  /** The workers the pane lists by default, in roster order. */
  current: SubagentState[];
  /** Older runs with nothing left running, the most recent first. */
  earlier: AgentPaneRun[];
  /** How many workers `earlier` holds. */
  earlierCount: number;
}

function runStart(items: readonly SubagentState[]): number {
  let earliest = Number.POSITIVE_INFINITY;
  for (const item of items) {
    if (Number.isFinite(item.startedAt) && item.startedAt > 0 && item.startedAt < earliest) {
      earliest = item.startedAt;
    }
  }
  return earliest;
}

/**
 * The workers of a chat as runs, oldest first. Workers keep their roster order inside a
 * run; runs are ordered by when their first worker started, and by first appearance in the
 * roster when that does not tell them apart.
 */
export function groupAgentPaneRuns(
  items: readonly SubagentState[],
  anchored?: AnchoredSubagentBatches | null,
): AgentPaneRun[] {
  if (items.length === 0) return [];

  // Every worker's run key: its turn when its batch is anchored, else its delegation.
  const keyOf = new Map<string, string>();
  if (anchored) {
    for (const [turnId, batches] of anchored.byTurnId) {
      for (const batch of batches) {
        for (const item of batch.items) keyOf.set(item.subagentId, `turn:${turnId}`);
      }
    }
  }
  for (const batch of groupSubagentBatches(items)) {
    for (const item of batch.items) {
      if (!keyOf.has(item.subagentId)) keyOf.set(item.subagentId, batch.id);
    }
  }

  const byKey = new Map<string, SubagentState[]>();
  for (const item of items) {
    const key = keyOf.get(item.subagentId)!;
    const list = byKey.get(key);
    if (list) list.push(item);
    else byKey.set(key, [item]);
  }

  // Array.prototype.sort is stable, so first appearance breaks a tie.
  return Array.from(byKey, ([id, runItems]) => ({ id, items: runItems, start: runStart(runItems) }))
    .sort((a, b) => (a.start === b.start ? 0 : a.start < b.start ? -1 : 1))
    .map(({ id, items: runItems }, index) => ({ id, number: index + 1, items: runItems }));
}

/**
 * What the pane lists by default and what it tucks behind **Earlier in this chat**.
 *
 * The current set is the latest run, together with any older run that still has a worker
 * running or queued: work in progress is never hidden in a collapsed group. Every other run
 * is earlier.
 */
export function splitAgentPaneRuns(
  items: readonly SubagentState[],
  runs: readonly AgentPaneRun[],
): AgentPaneRuns {
  if (runs.length === 0) return { current: [], earlier: [], earlierCount: 0 };
  const latest = runs[runs.length - 1];
  const earlier = runs
    .filter((run) => run !== latest && !run.items.some((item) => isSubagentActive(item.status)))
    .reverse();
  const tucked = new Set<string>();
  for (const run of earlier) for (const item of run.items) tucked.add(item.subagentId);
  return {
    current: items.filter((item) => !tucked.has(item.subagentId)),
    earlier,
    earlierCount: tucked.size,
  };
}

/**
 * The workers the compare view opens on: the run `subagentId` belongs to, or the current set
 * when no worker is named or the named one is part of it.
 */
export function compareRun(
  items: readonly SubagentState[],
  anchored?: AnchoredSubagentBatches | null,
  subagentId?: string | null,
): string[] {
  const { current } = splitAgentPaneRuns(items, groupAgentPaneRuns(items, anchored));
  const ids = current.map((item) => item.subagentId);
  return !subagentId || ids.includes(subagentId) ? ids : runMembers(items, anchored, [subagentId]);
}

/**
 * Every worker of the runs that `ids` belong to. An open compare view follows its run with
 * this: a worker the run gains is included, and a newer run is not.
 */
export function runMembers(
  items: readonly SubagentState[],
  anchored: AnchoredSubagentBatches | null | undefined,
  ids: readonly string[],
): string[] {
  return groupAgentPaneRuns(items, anchored)
    .filter((run) => run.items.some((item) => ids.includes(item.subagentId)))
    .flatMap((run) => run.items.map((item) => item.subagentId));
}
