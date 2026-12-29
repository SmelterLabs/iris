/**
 * Pure helpers for the sub-agent compare view: which workers its columns open on and
 * the one-line label a worker has in a column's picker.
 *
 * Kept free of Svelte and DOM imports so the rules are straightforward to unit test.
 */

import { modelDisplayName } from './modelDisplay';
import { isSubagentActive, type SubagentState } from './subagents';
import {
  formatSubagentDuration,
  isApprovalBlockedSummary,
  subagentDisplayState,
  subagentStatusLabel,
  subagentTitle,
  type SubagentDisplayState,
} from './subagentView';

/** The fewest columns the compare view keeps (fewer only when fewer workers exist). */
export const COMPARE_MIN_COLUMNS = 2;
/** The longest picker label, in characters. */
export const COMPARE_LABEL_MAX = 58;

export interface CompareGroups {
  /** The run being compared, in roster order. */
  run: SubagentState[];
  /** Every other worker of the chat, the most recently started first. */
  others: SubagentState[];
  /** Some of `others` started after the run, so they are not all earlier than it. */
  hasLater: boolean;
}

/** The workers of a chat as the run being compared and the rest. */
export function groupCompareWorkers(
  workers: readonly SubagentState[],
  runIds: readonly string[],
): CompareGroups {
  const run = workers.filter((w) => runIds.includes(w.subagentId));
  const others = workers
    .filter((w) => !runIds.includes(w.subagentId))
    .sort((a, b) => b.startedAt - a.startedAt);
  const newest = Math.max(...run.map((w) => w.startedAt));
  return { run, others, hasLater: others.some((w) => w.startedAt > newest) };
}

/**
 * The workers the compare columns open on: the whole run, `firstId` first. A run of one is
 * put beside the most recent other worker, as a comparison needs two.
 */
export function pickCompareColumns(groups: CompareGroups, firstId?: string | null): string[] {
  const ids = groups.run.map((w) => w.subagentId);
  if (firstId && ids.includes(firstId)) {
    ids.splice(ids.indexOf(firstId), 1);
    ids.unshift(firstId);
  }
  return fillCompareColumns(groups, ids);
}

/** `ids`, with the next workers added while there are fewer than the least columns. */
export function fillCompareColumns(groups: CompareGroups, ids: readonly string[]): string[] {
  const out = [...ids];
  while (out.length < COMPARE_MIN_COLUMNS) {
    const next = nextCompareWorker(groups, out);
    if (!next) break;
    out.push(next);
  }
  return out;
}

/** The next worker a new column would show: of the run first, then the most recent other. */
export function nextCompareWorker(groups: CompareGroups, shown: readonly string[]): string | null {
  return (
    [...groups.run, ...groups.others].find((w) => !shown.includes(w.subagentId))?.subagentId ?? null
  );
}

/** How many workers the run has, and how many the rest of the chat: `10 in this run · 22 earlier`. */
export function compareCountLabel({ run, others, hasLater }: CompareGroups): string {
  const count = `${run.length} in this run`;
  if (others.length === 0) return count;
  return `${count} · ${others.length} ${hasLater ? 'in other runs' : 'earlier'}`;
}

/** The colour family of a status: the Iris accent, a semantic tint, or none. */
export type CompareStatusTone = 'accent' | 'ok' | 'err' | 'warn' | 'muted';

export interface CompareStatus {
  /** How the worker reads; `approval` is a worker blocked on an approval. */
  state: SubagentDisplayState | 'approval';
  /** The words of the status. Always shown: the colour is never the only sign. */
  label: string;
  tone: CompareStatusTone;
  /** The worker is working, so its dot pulses. */
  pulsing: boolean;
}

const STATE_TONE: Record<SubagentDisplayState, CompareStatusTone> = {
  working: 'accent',
  queued: 'muted',
  returned: 'ok',
  failed: 'err',
  stopped: 'warn',
};

/**
 * A worker's status as the compare view shows it: green for Returned, the accent for
 * Working, red for Failed and Needs approval, amber for Stopped, and no colour for Queued.
 */
export function compareStatus(worker: Pick<SubagentState, 'status' | 'summary'>): CompareStatus {
  if (isApprovalBlockedSummary(worker.summary)) {
    return { state: 'approval', label: 'Needs approval', tone: 'err', pulsing: false };
  }
  const state = subagentDisplayState(worker);
  return {
    state,
    label: subagentStatusLabel(worker.status),
    tone: STATE_TONE[state],
    pulsing: state === 'working',
  };
}

/** `text` cut to `max` characters at a word boundary when one is near, ending in `…`. */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, Math.max(1, max - 1));
  const space = cut.lastIndexOf(' ');
  if (space >= cut.length / 2) cut = cut.slice(0, space);
  return `${cut.replace(/[\s.,;:!?–—-]+$/, '')}…`;
}

/**
 * A worker as one short line for a picker: model, status, duration, then as much of its
 * task as fits, e.g. `Opus 5.5 · Returned · 7m 55s — Audit the stream pane…`. Never
 * longer than `max` characters, whatever the length of the task prompt.
 */
export function compareWorkerLabel(
  worker: SubagentState,
  nowMs = Date.now(),
  max = COMPARE_LABEL_MAX,
): string {
  const head = [
    worker.model ? modelDisplayName(worker.model, { provider: worker.provider }) : null,
    compareStatus(worker).label,
    formatSubagentDuration(worker, nowMs),
  ]
    .filter(Boolean)
    .join(' · ');
  const room = max - head.length - 3;
  if (room < 8) return truncate(head, max);
  return `${head} — ${truncate(subagentTitle(worker), room)}`;
}
