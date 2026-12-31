/**
 * Session-scoped sub-agent state and pure reducers.
 *
 * Background sub-agents outlive the single parent turn (`ActiveRunState`) that spawned them,
 * so Iris tracks them per `(agentId, sessionId)` and indexes every worker strictly by its
 * server-assigned `subagentId` (never by guessing the latest running row).
 */

import type { PersistedMessage } from './types';

export type SubagentStatus = 'queued' | 'running' | 'completed' | 'failed' | 'interrupted';

export interface SubagentToolStep {
  tool: string;
  preview: string;
  at: number;
}

export interface SubagentState {
  subagentId: string;
  parentId?: string;
  childSessionId?: string;
  delegationId?: string;
  depth: number;
  goal: string;
  model?: string;
  provider?: string;
  status: SubagentStatus;
  live: boolean;
  acceptingSteer: boolean;
  toolCount: number;
  lastTool?: string;
  lastToolPreview?: string;
  lastThinking?: string;
  recentTools: SubagentToolStep[];
  filesRead: string[];
  filesWritten: string[];
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  apiCalls?: number;
  summary?: string;
  durationSeconds?: number;
  startedAt: number;
  resumedAt?: number;
  endedAt?: number;
  updatedAt: number;
}

export interface SessionSubagentRoster {
  supported: boolean;
  items: SubagentState[];
}

export interface SubagentEventEnvelope {
  agentId: string;
  sessionId: string;
  seq?: number | null;
  event: Record<string, unknown>;
}

export interface SubagentRosterRow {
  subagentId: string;
  parentId?: string;
  childSessionId?: string;
  delegationId?: string;
  depth?: number;
  goal?: string;
  model?: string;
  provider?: string;
  status?: string;
  live?: boolean;
  acceptingSteer?: boolean;
  toolCount?: number;
  lastTool?: string;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  apiCalls?: number;
  summary?: string;
  durationSeconds?: number;
  startedAt?: number;
  endedAt?: number;
}

export interface SubagentListResponse {
  supported: boolean;
  sessionId: string;
  subagents: SubagentRosterRow[];
}

export interface SubagentTailResponse {
  subagentId: string;
  available: boolean;
  text: string;
  truncated: boolean;
}

export interface SubagentTranscriptResponse {
  sessionId: string;
  subagentId: string;
  childSessionId: string | null;
  available: boolean;
  running: boolean;
  nextCursor: string | null;
  messages: PersistedMessage[];
}

export interface SubagentSteerResponse {
  status: 'queued' | 'rejected' | string;
  subagentId: string;
  text: string;
}

export interface SubagentContinueResponse {
  status: 'dispatched' | 'rejected' | 'unsupported' | string;
  subagentId: string;
  delegationId?: string;
  text: string;
  reason?: string;
}

export interface SubagentStopResponse {
  found: boolean;
  subagentId: string;
}

/** The calls a surface makes about one worker; injectable in tests. */
export interface SubagentApi {
  getTail: (agentId: string, sessionId: string, subagentId: string) => Promise<SubagentTailResponse>;
  getTranscript: (
    agentId: string,
    sessionId: string,
    subagentId: string,
    limit?: number,
    cursor?: string | null,
  ) => Promise<SubagentTranscriptResponse>;
  steer: (
    agentId: string,
    sessionId: string,
    subagentId: string,
    text: string,
  ) => Promise<SubagentSteerResponse>;
  continue: (
    agentId: string,
    sessionId: string,
    subagentId: string,
    text: string,
  ) => Promise<SubagentContinueResponse>;
  stop: (agentId: string, sessionId: string, subagentId: string) => Promise<SubagentStopResponse>;
}

const MAX_RECENT_TOOLS = 30;

export function subagentSessionKey(agentId: string, sessionId: string): string {
  return `${agentId}::${sessionId}`;
}

function asStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function asNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asStrList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim());
  return out.length > 0 ? out : undefined;
}

function toMs(epochOrMs: number | undefined, fallback: number): number {
  if (epochOrMs === undefined || !Number.isFinite(epochOrMs) || epochOrMs <= 0) return fallback;
  return epochOrMs < 1e11 ? Math.round(epochOrMs * 1000) : Math.round(epochOrMs);
}

function normalizeStatus(raw: string | undefined, fallback: SubagentStatus): SubagentStatus {
  const s = (raw ?? '').trim().toLowerCase();
  if (s === 'queued') return 'queued';
  if (s === 'running' || s === 'active') return 'running';
  if (s === 'interrupted' || s === 'cancelled' || s === 'canceled' || s === 'stopped') {
    return 'interrupted';
  }
  if (s === 'failed' || s === 'error' || s === 'timeout' || s === 'timed_out') return 'failed';
  if (s === 'completed' || s === 'complete' || s === 'done') return 'completed';
  return fallback;
}

function mergeUnique(prev: string[], incoming: string[] | undefined): string[] {
  if (!incoming || incoming.length === 0) return prev;
  const set = new Set(prev);
  let changed = false;
  for (const item of incoming) {
    if (!set.has(item)) {
      set.add(item);
      changed = true;
    }
  }
  return changed ? Array.from(set) : prev;
}

export function isSubagentActive(status: SubagentStatus): boolean {
  return status === 'queued' || status === 'running';
}

export function applySubagentEvent(
  prev: SessionSubagentRoster | undefined,
  event: Record<string, unknown>,
  nowMs = Date.now(),
): SessionSubagentRoster {
  const base: SessionSubagentRoster = prev ?? { supported: true, items: [] };
  const kind = asStr(event.event);
  const subId = asStr(event.subagent_id);
  if (!kind || !subId) return base;

  const idx = base.items.findIndex((item) => item.subagentId === subId);
  const existing: SubagentState =
    idx >= 0
      ? base.items[idx]
      : {
          subagentId: subId,
          depth: asNum(event.depth) ?? 0,
          goal: asStr(event.goal) ?? 'Subagent task',
          status: kind === 'subagent.spawn_requested' ? 'queued' : 'running',
          live: kind !== 'subagent.complete',
          acceptingSteer: kind !== 'subagent.spawn_requested' && kind !== 'subagent.complete',
          toolCount: 0,
          recentTools: [],
          filesRead: [],
          filesWritten: [],
          startedAt: nowMs,
          updatedAt: nowMs,
        };

  const next: SubagentState = {
    ...existing,
    parentId: asStr(event.parent_id) ?? existing.parentId,
    childSessionId: asStr(event.child_session_id) ?? existing.childSessionId,
    delegationId: asStr(event.delegation_id) ?? existing.delegationId,
    depth: asNum(event.depth) ?? existing.depth,
    goal: asStr(event.goal) ?? existing.goal,
    model: asStr(event.model) ?? existing.model,
    provider: asStr(event.provider) ?? existing.provider,
    toolCount: asNum(event.tool_count) ?? existing.toolCount,
    filesRead: mergeUnique(existing.filesRead, asStrList(event.files_read)),
    filesWritten: mergeUnique(existing.filesWritten, asStrList(event.files_written)),
    inputTokens: asNum(event.input_tokens) ?? existing.inputTokens,
    outputTokens: asNum(event.output_tokens) ?? existing.outputTokens,
    reasoningTokens: asNum(event.reasoning_tokens) ?? existing.reasoningTokens,
    apiCalls: asNum(event.api_calls) ?? existing.apiCalls,
    updatedAt: nowMs,
  };

  const wasFinished = idx >= 0 && !isSubagentActive(existing.status);
  const resetForActiveRun = (): void => {
    next.endedAt = undefined;
    next.durationSeconds = undefined;
    if (wasFinished) {
      next.resumedAt = nowMs;
      next.summary = undefined;
    }
  };

  switch (kind) {
    case 'subagent.spawn_requested': {
      next.status = existing.status === 'running' ? 'running' : 'queued';
      next.live = true;
      if (wasFinished) {
        next.acceptingSteer = false;
      }
      resetForActiveRun();
      break;
    }
    case 'subagent.start': {
      next.status = 'running';
      next.live = true;
      next.acceptingSteer = true;
      resetForActiveRun();
      break;
    }
    case 'subagent.tool': {
      if (next.status === 'queued' || wasFinished) next.status = 'running';
      next.live = true;
      resetForActiveRun();
      const toolName = asStr(event.tool_name);
      const preview = asStr(event.tool_preview) ?? asStr(event.text) ?? '';
      if (toolName) {
        next.lastTool = toolName;
        next.lastToolPreview = preview;
        const step: SubagentToolStep = { tool: toolName, preview, at: nowMs };
        const combined = [...existing.recentTools, step];
        next.recentTools =
          combined.length > MAX_RECENT_TOOLS
            ? combined.slice(combined.length - MAX_RECENT_TOOLS)
            : combined;
      }
      if (asNum(event.tool_count) === undefined && toolName) {
        next.toolCount = existing.toolCount + 1;
      }
      break;
    }
    case 'subagent.thinking': {
      if (next.status === 'queued' || wasFinished) next.status = 'running';
      next.live = true;
      resetForActiveRun();
      const thought = asStr(event.text);
      if (thought) next.lastThinking = thought;
      break;
    }
    case 'subagent.progress': {
      if (next.status === 'queued' || wasFinished) next.status = 'running';
      next.live = true;
      resetForActiveRun();
      break;
    }
    case 'subagent.complete': {
      next.status = normalizeStatus(asStr(event.status), 'completed');
      next.live = false;
      next.acceptingSteer = false;
      next.summary = asStr(event.summary) ?? asStr(event.text) ?? existing.summary;
      next.durationSeconds = asNum(event.duration_seconds) ?? existing.durationSeconds;
      next.endedAt = nowMs;
      break;
    }
    default:
      return base;
  }

  const items =
    idx >= 0
      ? base.items.map((item, i) => (i === idx ? next : item))
      : [...base.items, next];
  return { supported: true, items };
}

export function reconcileSubagentRoster(
  prev: SessionSubagentRoster | undefined,
  response: SubagentListResponse,
  nowMs = Date.now(),
): SessionSubagentRoster {
  const existingById = new Map<string, SubagentState>(
    (prev?.items ?? []).map((item) => [item.subagentId, item]),
  );
  const mergedById = new Map<string, SubagentState>(existingById);
  const order: string[] = (prev?.items ?? []).map((item) => item.subagentId);

  for (const row of response.subagents) {
    if (!row.subagentId) continue;
    const existing = mergedById.get(row.subagentId);
    const wasFinished = existing !== undefined && !isSubagentActive(existing.status);
    const fallbackStatus: SubagentStatus =
      row.live === true && wasFinished ? 'running' : (existing?.status ?? 'running');
    const rowStatus = normalizeStatus(row.status, fallbackStatus);
    const isLive = row.live ?? isSubagentActive(rowStatus);
    const isActive = isLive || isSubagentActive(rowStatus);
    const resumed = wasFinished && isActive;
    const merged: SubagentState = {
      subagentId: row.subagentId,
      parentId: row.parentId ?? existing?.parentId,
      childSessionId: row.childSessionId ?? existing?.childSessionId,
      delegationId: row.delegationId ?? existing?.delegationId,
      depth: row.depth ?? existing?.depth ?? 0,
      goal: row.goal?.trim() || existing?.goal || 'Subagent task',
      model: row.model ?? existing?.model,
      provider: row.provider ?? existing?.provider,
      status: isLive && !isSubagentActive(rowStatus) ? 'running' : rowStatus,
      live: isLive,
      acceptingSteer: isActive
        ? (row.acceptingSteer ?? (resumed ? rowStatus === 'running' : (existing?.acceptingSteer ?? false)))
        : false,
      toolCount: Math.max(row.toolCount ?? 0, existing?.toolCount ?? 0),
      lastTool: row.lastTool ?? existing?.lastTool,
      lastToolPreview: existing?.lastToolPreview,
      lastThinking: existing?.lastThinking,
      recentTools: existing?.recentTools ?? [],
      filesRead: existing?.filesRead ?? [],
      filesWritten: existing?.filesWritten ?? [],
      inputTokens: row.inputTokens ?? existing?.inputTokens,
      outputTokens: row.outputTokens ?? existing?.outputTokens,
      reasoningTokens: row.reasoningTokens ?? existing?.reasoningTokens,
      apiCalls: row.apiCalls ?? existing?.apiCalls,
      summary: resumed ? row.summary : (row.summary ?? existing?.summary),
      durationSeconds: isActive ? undefined : (row.durationSeconds ?? existing?.durationSeconds),
      startedAt: existing?.startedAt ?? toMs(row.startedAt, nowMs),
      resumedAt: resumed
        ? (row.startedAt !== undefined ? toMs(row.startedAt, nowMs) : nowMs)
        : existing?.resumedAt,
      endedAt: isActive
        ? undefined
        : (row.endedAt !== undefined ? toMs(row.endedAt, nowMs) : existing?.endedAt),
      updatedAt: nowMs,
    };
    if (!mergedById.has(row.subagentId)) {
      order.push(row.subagentId);
    }
    mergedById.set(row.subagentId, merged);
  }

  return {
    supported: response.supported,
    items: order
      .map((id) => mergedById.get(id))
      .filter((item): item is SubagentState => item !== undefined),
  };
}
