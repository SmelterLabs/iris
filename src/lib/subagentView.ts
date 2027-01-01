/**
 * Pure view helpers for the sub-agent pills, the agent pane and the right-rail Agents tab.
 *
 * Kept free of Svelte and DOM imports so every grouping, summary, and status rule
 * is straightforward to unit test.
 */

import { describeModel } from './modelDisplay';
import { describeToolAction } from './plainActivity';
import { isSubagentActive, type SubagentState, type SubagentStatus } from './subagents';
import type { Turn } from './transcript';

export interface SubagentBatch {
  /** Stable key for Svelte keyed blocks. */
  id: string;
  delegationId: string | null;
  items: SubagentState[];
}

export interface SubagentBatchSummary {
  total: number;
  running: number;
  queued: number;
  completed: number;
  failed: number;
  interrupted: number;
  active: number;
  needsAttention: boolean;
  headline: string;
}

export type SubagentTone = 'info' | 'ok' | 'err' | 'warn' | 'muted';

/**
 * Group workers by `delegationId` while preserving stable first-seen order.
 * Workers without a `delegationId` (such as historical child sessions) stay in
 * individual batches so unrelated runs are never merged together.
 */
export function groupSubagentBatches(items: readonly SubagentState[]): SubagentBatch[] {
  if (items.length === 0) return [];
  const batches: SubagentBatch[] = [];
  const byKey = new Map<string, SubagentBatch>();

  for (const item of items) {
    const delId = item.delegationId?.trim() || null;
    const key = delId ? `delegation:${delId}` : `subagent:${item.subagentId}`;
    let batch = byKey.get(key);
    if (!batch) {
      batch = { id: key, delegationId: delId, items: [] };
      byKey.set(key, batch);
      batches.push(batch);
    }
    batch.items.push(item);
  }

  return batches;
}

/**
 * Detect Hermes's fail-closed background approval block so Iris surfaces a clear
 * plain-language explanation instead of a raw transport error.
 */
export function isApprovalBlockedSummary(summary: string | undefined | null): boolean {
  if (!summary) return false;
  const lower = summary.toLowerCase();
  return (
    lower.includes('blocked: no approval channel') ||
    lower.includes('no approval channel') ||
    lower.includes('approval_blocked')
  );
}

export function summarizeSubagentBatch(items: readonly SubagentState[]): SubagentBatchSummary {
  let running = 0;
  let queued = 0;
  let completed = 0;
  let failed = 0;
  let interrupted = 0;
  let approvalBlocked = false;

  for (const item of items) {
    switch (item.status) {
      case 'running':
        running += 1;
        break;
      case 'queued':
        queued += 1;
        break;
      case 'completed':
        completed += 1;
        break;
      case 'failed':
        failed += 1;
        break;
      case 'interrupted':
        interrupted += 1;
        break;
    }
    if (isApprovalBlockedSummary(item.summary)) {
      approvalBlocked = true;
    }
  }

  const total = items.length;
  const active = running + queued;
  const needsAttention = failed > 0 || approvalBlocked;

  const parts: string[] = [total === 1 ? '1 worker' : `${total} workers`];
  if (active > 0) parts.push(`${active} working`);
  if (completed > 0) parts.push(`${completed} returned`);
  if (failed > 0) parts.push(`${failed} failed`);
  if (interrupted > 0) parts.push(`${interrupted} stopped`);

  return {
    total,
    running,
    queued,
    completed,
    failed,
    interrupted,
    active,
    needsAttention,
    headline: parts.join(' · '),
  };
}

export function subagentStatusLabel(status: SubagentStatus): string {
  switch (status) {
    case 'queued':
      return 'Queued';
    case 'running':
      return 'Working';
    case 'completed':
      return 'Returned';
    case 'failed':
      return 'Failed';
    case 'interrupted':
      return 'Stopped';
  }
}

export function subagentStatusTone(status: SubagentStatus): SubagentTone {
  switch (status) {
    case 'queued':
      return 'muted';
    case 'running':
      return 'info';
    case 'completed':
      return 'ok';
    case 'failed':
      return 'err';
    case 'interrupted':
      return 'warn';
  }
}

/** Short, scannable model label (strips provider prefix like `anthropic/` or `openai/`). */
export function shortModelLabel(model: string | undefined | null): string | null {
  if (!model) return null;
  const trimmed = model.trim();
  if (!trimmed) return null;
  const slash = trimmed.lastIndexOf('/');
  return slash >= 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : trimmed;
}

export function formatSubagentDuration(item: SubagentState, nowMs = Date.now()): string {
  let seconds: number;
  if (
    !isSubagentActive(item.status) &&
    item.durationSeconds !== undefined &&
    Number.isFinite(item.durationSeconds) &&
    item.durationSeconds >= 0
  ) {
    seconds = item.durationSeconds;
  } else {
    const start = item.resumedAt ?? item.startedAt;
    const end = isSubagentActive(item.status) ? nowMs : (item.endedAt ?? item.updatedAt ?? nowMs);
    seconds = Math.max(0, (end - start) / 1000);
  }
  if (seconds < 1) return '<1s';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

export function formatCompactTokens(count: number | undefined): string | null {
  if (count === undefined || !Number.isFinite(count) || count <= 0) return null;
  if (count < 1000) return `${Math.round(count)}`;
  if (count < 1_000_000) return `${(count / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return `${(count / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
}

/** The title of a worker whose prompt leaves nothing readable. */
export const SUBAGENT_FALLBACK_TITLE = 'Sub-agent task';

/** Labels a delegation prompt opens with that name the worker, not the work. */
const WORKER_LABEL = /^(?:sub-?agent(?:\s+task)?|delegated\s+task|worker)\s*(?:#?\d+\s*)?[:\-–—]\s*/i;
/** A section label of a prompt template, written in capitals: `CONTEXT:`, `YOUR TASK:`. */
const SECTION_LABEL = /^[A-Z][A-Z0-9 _/-]{1,24}:(?:\s+|$)/;
/** The section labels whose text says what the worker is to do. */
const TASK_SECTION = /(?:^|\n)[ \t]*(?:YOUR[ _])?(?:TASK|GOAL|OBJECTIVE|ASSIGNMENT|REQUEST|ASK)S?:[ \t]*/;
const NEXT_SECTION = /\n[ \t]*[A-Z][A-Z0-9 _/-]{1,24}:/;

/** Markdown read as the plain text it stands for; one line at a time is not assumed. */
function stripMarkdown(text: string): string {
  return (
    text
      // Fenced code keeps its content, loses its fences.
      .replace(/```[\w-]*\n?/g, '')
      // Images and links read as their text. The limits keep a run of brackets quick to read.
      .replace(/!?\[([^\]\n]{0,200})\]\([^)\n]{0,2000}\)/g, '$1')
      // Line-leading marks: headings, quotes, list bullets, rules.
      .replace(/^[ \t]*(?:[-*_]{3,}|={3,})[ \t]*$/gm, '')
      .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
      .replace(/^[ \t]*>+[ \t]?/gm, '')
      .replace(/^[ \t]*[-*+][ \t]+(?:\[[ xX]\][ \t]+)?/gm, '')
      // Emphasis written with asterisks, strongest first, so `***x***` unwraps in one pass.
      // Underscores are left alone: they are part of names (`read_file`, `__init__.py`)
      // far more often than they are emphasis.
      .replace(/(\*{2,3})(?=\S)([^\n]*?\S)\1/g, '$2')
      .replace(/(^|[\s(])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?=[\s.,;:!?)]|$)/gm, '$1$2')
      .replace(/~~(?=\S)([^\n]*?\S)~~/g, '$1')
      .replace(/`([^`\n]+)`/g, '$1')
      // A marker left without its partner, as in a preview cut off mid-phrase.
      .replace(/(^|[\s(])\*{2,3}(?=\w)/gm, '$1')
      .replace(/(?<=[\w.!?:…])\*{2,3}(?=[\s.,;:!?)]|$)/gm, '')
      .replace(/`/g, '')
  );
}

/**
 * A worker's title, status verb or summary as one line of plain text.
 *
 * Text that comes from a worker is prompt and model output, not interface copy: a goal can
 * open with a template's own labels (`Subagent: CONTEXT: #88 …`) and a summary or a thought
 * can carry markdown (`**Done**`). Neither is shown: the worker label and capitalised
 * section labels are dropped from the front, a `TASK:` or `GOAL:` section is preferred to
 * the context written before it, markdown markers are removed, and the whitespace is
 * collapsed. The result is empty when nothing readable is left (a placeholder such as
 * `Subagent: CONTEXT: #88` is nothing but labels and a counter); the caller supplies the
 * fallback. Used by every surface that names a worker or previews what it is doing.
 */
export function cleanSubagentText(raw: string | null | undefined): string {
  if (!raw) return '';
  let text = stripMarkdown(raw.replace(/\r\n?/g, '\n')).trim();

  const task = TASK_SECTION.exec(text);
  if (task) {
    const rest = text.slice(task.index + task[0].length);
    const end = NEXT_SECTION.exec(rest);
    const body = (end ? rest.slice(0, end.index) : rest).trim();
    if (body) text = body;
  }

  for (let previous = ''; previous !== text; ) {
    previous = text;
    text = text.replace(WORKER_LABEL, '').replace(SECTION_LABEL, '').trimStart();
  }

  // Markers and punctuation alone say nothing, and neither does the bare counter a
  // placeholder title ends in (`Subagent: CONTEXT: #88`).
  if (!/[\p{L}\p{N}]/u.test(text) || /^#\d+$/.test(text.trim())) return '';
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * The worker's cleaned task title, or null when no readable task is known (empty goal,
 * prompt boilerplate alone, or the generic fallback title).
 */
export function subagentTaskTitle(item: { goal?: string | null }): string | null {
  const cleaned = cleanSubagentText(item.goal);
  return cleaned && cleaned !== SUBAGENT_FALLBACK_TITLE ? cleaned : null;
}

/** The title a worker is shown under: its goal, cleaned. */
export function subagentTitle(item: Pick<SubagentState, 'goal'>): string {
  return subagentTaskTitle(item) ?? SUBAGENT_FALLBACK_TITLE;
}

export function formatSubagentActivityLine(item: SubagentState): string {
  if (isApprovalBlockedSummary(item.summary)) {
    return 'Blocked on approval — ask the parent chat to run this interactively.';
  }
  if (isSubagentActive(item.status)) {
    if (item.lastTool) {
      return describeToolAction(item.lastTool, item.lastToolPreview);
    }
    const thought = cleanSubagentText(item.lastThinking);
    if (thought) return thought;
    return item.status === 'queued' ? 'Waiting to start…' : 'Working…';
  }
  return cleanSubagentText(item.summary) || subagentStatusLabel(item.status);
}

export interface AnchoredSubagentBatches {
  /** Batches anchored to a specific turn id in the transcript. */
  byTurnId: Map<string, SubagentBatch[]>;
  /** Batches that could not be anchored (only when no turns are loaded yet). */
  unanchored: SubagentBatch[];
}

const BATCH_TIMESTAMP_SLACK_MS = 5_000;
const DELEGATION_ID_KEY = '"delegation_id"';

interface DelegateTurnResults {
  index: number;
  results: string[];
}

function indexDelegationIds(
  text: string,
  turnIndex: number,
  out: Map<string, number>,
): boolean {
  let found = false;
  let pos = 0;
  while ((pos = text.indexOf(DELEGATION_ID_KEY, pos)) !== -1) {
    pos += DELEGATION_ID_KEY.length;
    while (pos < text.length && text.charCodeAt(pos) <= 32) pos += 1;
    if (pos >= text.length || text.charCodeAt(pos) !== 58) continue;
    pos += 1;
    while (pos < text.length && text.charCodeAt(pos) <= 32) pos += 1;
    if (pos >= text.length || text.charCodeAt(pos) !== 34) continue;
    const start = pos + 1;
    let end = text.indexOf('"', start);
    while (end > start && text.charCodeAt(end - 1) === 92) {
      let slashes = 1;
      while (end - 1 - slashes >= start && text.charCodeAt(end - 1 - slashes) === 92) {
        slashes += 1;
      }
      if ((slashes & 1) === 0) break;
      end = text.indexOf('"', end + 1);
    }
    if (end === -1) break;
    if (end > start) {
      const id = text.slice(start, end);
      if (!out.has(id)) out.set(id, turnIndex);
      found = true;
    }
    pos = end + 1;
  }
  return found;
}

function batchStartMs(batch: SubagentBatch): number | null {
  let earliest = Number.POSITIVE_INFINITY;
  for (const item of batch.items) {
    if (Number.isFinite(item.startedAt) && item.startedAt > 0 && item.startedAt < earliest) {
      earliest = item.startedAt;
    }
  }
  return Number.isFinite(earliest) ? earliest : null;
}

function batchHasActive(batch: SubagentBatch): boolean {
  return batch.items.some((item) => isSubagentActive(item.status));
}

/**
 * Anchor each sub-agent batch to the turn that dispatched it so the inline strip stays
 * in place in the transcript instead of drifting below newer messages.
 *
 * Priority:
 * 1. Exact `delegationId` match inside a turn's `delegate_task` tool result.
 * 2. Latest turn whose start timestamp is at or before the batch's `startedAt` (+5s slack).
 *    A batch that started before the earliest loaded turn belongs to an unloaded/compacted
 *    turn: finished ones are omitted from inline pills (they remain in the Agents tab and
 *    agent pane), while active ones stay in `unanchored` so live work is never hidden.
 * 3. When timestamps cannot be compared, the latest turn containing a `delegate_task` tool
 *    call, or the last turn only while the batch still has an active worker.
 */
export function anchorSubagentBatchesToTurns(
  batches: readonly SubagentBatch[],
  turns: readonly Turn[],
): AnchoredSubagentBatches {
  const byTurnId = new Map<string, SubagentBatch[]>();
  const unanchored: SubagentBatch[] = [];
  if (batches.length === 0) return { byTurnId, unanchored };
  if (turns.length === 0) return { byTurnId, unanchored: [...batches] };

  let anyDelegationId = false;
  for (let i = 0; i < batches.length; i += 1) {
    if (batches[i].delegationId) {
      anyDelegationId = true;
      break;
    }
  }

  const turnByDelegationId = anyDelegationId ? new Map<string, number>() : null;
  const delegateResultTurns: DelegateTurnResults[] = [];
  const unindexedDelegateTurns: DelegateTurnResults[] = [];
  const timedStarts: number[] = [];
  const timedIndices: number[] = [];
  let earliestTurnStartMs: number | null = null;
  let lastDelegateTurnIndex = -1;
  let monotonic = true;
  let prevTimedStart = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i];
    let tStart: number | null = null;
    let hasDelegate = false;
    let turnResults: string[] | null = null;
    let turnUnindexed: string[] | null = null;

    for (const block of turn.blocks) {
      if (
        tStart === null &&
        (block.kind === 'user' || block.kind === 'reply') &&
        block.atMs !== null
      ) {
        tStart = block.atMs;
      } else if (block.kind === 'activity') {
        if (!anyDelegationId && hasDelegate) continue;
        for (const item of block.items) {
          if (item.kind === 'tool' && item.name === 'delegate_task') {
            hasDelegate = true;
            if (!anyDelegationId) break;
            if (item.result) {
              if (!turnResults) turnResults = [];
              turnResults.push(item.result);
              if (!indexDelegationIds(item.result, i, turnByDelegationId!)) {
                if (!turnUnindexed) turnUnindexed = [];
                turnUnindexed.push(item.result);
              }
            }
          }
        }
      }
    }

    if (tStart === null) tStart = turn.startedAtMs;
    if (tStart !== null) {
      if (earliestTurnStartMs === null || tStart < earliestTurnStartMs) {
        earliestTurnStartMs = tStart;
      }
      if (!(tStart >= prevTimedStart)) {
        monotonic = false;
      }
      prevTimedStart = tStart;
      timedStarts.push(tStart);
      timedIndices.push(i);
    }
    if (hasDelegate) lastDelegateTurnIndex = i;
    if (turnResults !== null) {
      delegateResultTurns.push({ index: i, results: turnResults });
    }
    if (turnUnindexed !== null) {
      unindexedDelegateTurns.push({ index: i, results: turnUnindexed });
    }
  }

  for (const batch of batches) {
    let targetIndex = -1;

    if (batch.delegationId) {
      const delegationId = batch.delegationId;
      const indexed = turnByDelegationId!.get(delegationId);
      if (indexed !== undefined) {
        targetIndex = indexed;
        for (let j = 0; j < unindexedDelegateTurns.length; j += 1) {
          const entry = unindexedDelegateTurns[j];
          if (entry.index >= indexed) break;
          let matched = false;
          for (let k = 0; k < entry.results.length; k += 1) {
            if (entry.results[k].includes(delegationId)) {
              matched = true;
              break;
            }
          }
          if (matched) {
            targetIndex = entry.index;
            break;
          }
        }
      } else {
        for (let j = 0; j < delegateResultTurns.length; j += 1) {
          const entry = delegateResultTurns[j];
          for (let k = 0; k < entry.results.length; k += 1) {
            if (entry.results[k].includes(delegationId)) {
              targetIndex = entry.index;
              break;
            }
          }
          if (targetIndex !== -1) break;
        }
      }
    }

    if (targetIndex === -1) {
      const started = batchStartMs(batch);
      if (started !== null && earliestTurnStartMs !== null) {
        const limit = started + BATCH_TIMESTAMP_SLACK_MS;
        if (limit < earliestTurnStartMs) {
          if (batchHasActive(batch)) unanchored.push(batch);
          continue;
        }
        if (monotonic) {
          let lo = 0;
          let hi = timedStarts.length - 1;
          while (lo <= hi) {
            const mid = (lo + hi) >>> 1;
            if (timedStarts[mid] <= limit) {
              targetIndex = timedIndices[mid];
              lo = mid + 1;
            } else {
              hi = mid - 1;
            }
          }
        } else {
          for (let j = 0; j < timedStarts.length; j += 1) {
            if (timedStarts[j] <= limit) {
              targetIndex = timedIndices[j];
            }
          }
        }
      }
    }

    if (targetIndex === -1 && lastDelegateTurnIndex !== -1) {
      targetIndex = lastDelegateTurnIndex;
    }

    if (targetIndex === -1) {
      if (batchHasActive(batch)) {
        targetIndex = turns.length - 1;
      } else {
        continue;
      }
    }

    const turnId = turns[targetIndex].id;
    const list = byTurnId.get(turnId);
    if (list) {
      list.push(batch);
    } else {
      byTurnId.set(turnId, [batch]);
    }
  }

  return { byTurnId, unanchored };
}

/** The readable name of a worker's model; **Sub-agent** when it reported none. */
export function subagentModelName(item: Pick<SubagentState, 'model' | 'provider'>): string {
  const id = item.model?.trim();
  return id ? describeModel(id, { provider: item.provider }).name : 'Sub-agent';
}

/** How a worker reads at a glance, on a pill or a row. */
export type SubagentDisplayState = 'working' | 'queued' | 'returned' | 'failed' | 'stopped';

/** A worker blocked on an approval reads as failed, whatever status it still reports. */
export function subagentDisplayState(
  item: Pick<SubagentState, 'status' | 'summary'>,
): SubagentDisplayState {
  if (isApprovalBlockedSummary(item.summary)) return 'failed';
  switch (item.status) {
    case 'running':
      return 'working';
    case 'queued':
      return 'queued';
    case 'completed':
      return 'returned';
    case 'failed':
      return 'failed';
    case 'interrupted':
      return 'stopped';
  }
}

/**
 * The count line of the agent pane's header: `2 agents working`, `1 working · 1 returned`,
 * `2 agents returned`. Queued workers count as working; one that failed or was stopped is
 * named apart from those that returned. Empty for no workers.
 */
export function summarizeAgentPane(items: readonly SubagentState[]): string {
  const summary = summarizeSubagentBatch(items);
  const parts = (
    [
      [summary.active, 'working'],
      [summary.completed, 'returned'],
      [summary.failed, 'failed'],
      [summary.interrupted, 'stopped'],
    ] as const
  ).filter(([count]) => count > 0);
  if (parts.length === 0) return '';
  if (parts.length === 1) {
    const [count, verb] = parts[0];
    return `${count} ${count === 1 ? 'agent' : 'agents'} ${verb}`;
  }
  return parts.map(([count, verb]) => `${count} ${verb}`).join(' · ');
}

/**
 * The one line under a worker's name in a row: what it is doing while it works, and once
 * it has finished how it ended and in how many steps (`Returned · 3 steps`).
 */
export function formatSubagentRowLine(item: SubagentState): string {
  if (isSubagentActive(item.status)) return formatSubagentActivityLine(item);
  if (isApprovalBlockedSummary(item.summary)) return 'Needs approval';
  const label = subagentStatusLabel(item.status);
  if (!(item.toolCount > 0)) return label;
  return `${label} · ${item.toolCount} ${item.toolCount === 1 ? 'step' : 'steps'}`;
}
