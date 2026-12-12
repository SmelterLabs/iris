/**
 * Pure view helpers for sub-agent inline groups and the right-rail Agents tab.
 *
 * Kept free of Svelte and DOM imports so every grouping, summary, and status rule
 * is straightforward to unit test.
 */

import { isSubagentActive, type SubagentState, type SubagentStatus } from './subagents';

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

export function formatSubagentActivityLine(item: SubagentState): string {
  if (isApprovalBlockedSummary(item.summary)) {
    return 'Blocked on approval — ask the parent chat to run this interactively.';
  }
  if (isSubagentActive(item.status)) {
    if (item.lastTool) {
      return item.lastToolPreview
        ? `${item.lastTool}: ${item.lastToolPreview}`
        : item.lastTool;
    }
    if (item.lastThinking) return item.lastThinking;
    return item.status === 'queued' ? 'Waiting to start…' : 'Working…';
  }
  if (item.summary) return item.summary;
  return subagentStatusLabel(item.status);
}
