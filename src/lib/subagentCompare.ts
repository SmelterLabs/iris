/**
 * Pure helpers for the sub-agent compare view: which workers its columns open on and
 * the one-line label a worker has in a column's picker.
 *
 * Kept free of Svelte and DOM imports so the rules are straightforward to unit test.
 */

import { modelDisplayName } from './modelDisplay';
import { isSubagentActive, type SubagentState } from './subagents';
import { formatSubagentDuration, subagentStatusLabel, subagentTitle } from './subagentView';

/** How many columns the compare view opens with when that many workers exist. */
export const COMPARE_DEFAULT_COLUMNS = 4;
/** The fewest columns the compare view keeps (fewer only when fewer workers exist). */
export const COMPARE_MIN_COLUMNS = 2;
/** The longest picker label, in characters. */
export const COMPARE_LABEL_MAX = 58;

/** Workers in roster order, the ones that have finished before the ones still working. */
function settledFirst(workers: readonly SubagentState[]): SubagentState[] {
  return [...workers].sort(
    (a, b) => Number(isSubagentActive(a.status)) - Number(isSubagentActive(b.status)),
  );
}

/**
 * The workers the compare columns show, in order: the preferred ids that exist (once
 * each), then the rest of the roster, finished workers first, up to `limit` columns.
 */
export function pickCompareColumns(
  workers: readonly SubagentState[],
  preferred: readonly (string | null | undefined)[] = [],
  limit = COMPARE_DEFAULT_COLUMNS,
): string[] {
  const known = new Set(workers.map((w) => w.subagentId));
  const out: string[] = [];
  const add = (id: string | null | undefined) => {
    if (id && known.has(id) && !out.includes(id) && out.length < limit) out.push(id);
  };
  for (const id of preferred) add(id);
  for (const worker of settledFirst(workers)) add(worker.subagentId);
  return out;
}

/** The next worker a new column would show: the first one no column shows yet. */
export function nextCompareWorker(
  workers: readonly SubagentState[],
  shown: readonly string[],
): string | null {
  return settledFirst(workers).find((w) => !shown.includes(w.subagentId))?.subagentId ?? null;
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
    subagentStatusLabel(worker.status),
    formatSubagentDuration(worker, nowMs),
  ]
    .filter(Boolean)
    .join(' · ');
  const room = max - head.length - 3;
  if (room < 8) return truncate(head, max);
  return `${head} — ${truncate(subagentTitle(worker), room)}`;
}
