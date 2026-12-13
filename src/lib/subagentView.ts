/**
 * Pure view helpers for sub-agent inline groups and the right-rail Agents tab.
 *
 * Kept free of Svelte and DOM imports so every grouping, summary, and status rule
 * is straightforward to unit test.
 */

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
 * Workers without a `delegationId` are grouped into a single fallback batch.
 */
export function groupSubagentBatches(items: readonly SubagentState[]): SubagentBatch[] {
  if (items.length === 0) return [];
  const batches: SubagentBatch[] = [];
  const byKey = new Map<string, SubagentBatch>();

  for (const item of items) {
    const delId = item.delegationId?.trim() || null;
    const key = delId ? `delegation:${delId}` : 'delegation:default';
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
  if (item.durationSeconds !== undefined && Number.isFinite(item.durationSeconds) && item.durationSeconds >= 0) {
    seconds = item.durationSeconds;
  } else {
    const end = isSubagentActive(item.status) ? nowMs : (item.endedAt ?? item.updatedAt ?? nowMs);
    seconds = Math.max(0, (end - item.startedAt) / 1000);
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
      // Images and links read as their text.
      .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, '$1')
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

/** The title a worker is shown under: its goal, cleaned. */
export function subagentTitle(item: Pick<SubagentState, 'goal'>): string {
  return cleanSubagentText(item.goal) || SUBAGENT_FALLBACK_TITLE;
}

export function formatSubagentActivityLine(item: SubagentState): string {
  if (isApprovalBlockedSummary(item.summary)) {
    return 'Blocked on approval — ask the parent chat to run this interactively.';
  }
  if (isSubagentActive(item.status)) {
    if (item.lastTool) {
      // A tool preview is an argument (a path, a pattern, a command), not prose: it is put
      // on one line and otherwise left as the tool received it.
      const preview = item.lastToolPreview?.replace(/\s+/g, ' ').trim();
      return preview ? `${item.lastTool}: ${preview}` : item.lastTool;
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

function turnDelegateTaskResults(turn: Turn): string[] {
  const out: string[] = [];
  for (const block of turn.blocks) {
    if (block.kind !== 'activity') continue;
    for (const item of block.items) {
      if (item.kind === 'tool' && item.name === 'delegate_task' && item.result) {
        out.push(item.result);
      }
    }
  }
  return out;
}

function turnHasDelegateTask(turn: Turn): boolean {
  for (const block of turn.blocks) {
    if (block.kind !== 'activity') continue;
    for (const item of block.items) {
      if (item.kind === 'tool' && item.name === 'delegate_task') return true;
    }
  }
  return false;
}

function turnStartMs(turn: Turn): number | null {
  for (const block of turn.blocks) {
    if ((block.kind === 'user' || block.kind === 'reply') && block.atMs !== null) {
      return block.atMs;
    }
  }
  return turn.startedAtMs;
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

/**
 * Anchor each sub-agent batch to the turn that dispatched it so the inline strip stays
 * in place in the transcript instead of drifting below newer messages.
 *
 * Priority:
 * 1. Exact `delegationId` match inside a turn's `delegate_task` tool result.
 * 2. Latest turn whose start timestamp is at or before the batch's `startedAt` (+5s slack).
 * 3. Latest turn containing a `delegate_task` tool call.
 * 4. Last turn in the transcript (or `unanchored` when no turns exist yet).
 */
export function anchorSubagentBatchesToTurns(
  batches: readonly SubagentBatch[],
  turns: readonly Turn[],
): AnchoredSubagentBatches {
  const byTurnId = new Map<string, SubagentBatch[]>();
  const unanchored: SubagentBatch[] = [];
  if (batches.length === 0) return { byTurnId, unanchored };
  if (turns.length === 0) return { byTurnId, unanchored: [...batches] };

  const resultsByTurn = turns.map(turnDelegateTaskResults);
  const startsByTurn = turns.map(turnStartMs);
  let lastDelegateTurnIndex = -1;
  for (let i = 0; i < turns.length; i += 1) {
    if (turnHasDelegateTask(turns[i])) lastDelegateTurnIndex = i;
  }

  for (const batch of batches) {
    let targetIndex = -1;

    if (batch.delegationId) {
      for (let i = 0; i < turns.length; i += 1) {
        if (resultsByTurn[i].some((res) => res.includes(batch.delegationId!))) {
          targetIndex = i;
          break;
        }
      }
    }

    if (targetIndex === -1) {
      const started = batchStartMs(batch);
      if (started !== null) {
        for (let i = 0; i < turns.length; i += 1) {
          const tStart = startsByTurn[i];
          if (tStart !== null && tStart <= started + BATCH_TIMESTAMP_SLACK_MS) {
            targetIndex = i;
          }
        }
      }
    }

    if (targetIndex === -1 && lastDelegateTurnIndex !== -1) {
      targetIndex = lastDelegateTurnIndex;
    }

    if (targetIndex === -1) {
      targetIndex = turns.length - 1;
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
