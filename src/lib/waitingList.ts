/**
 * What the user has to look at, from what Iris already holds: approvals and questions that wait
 * for an answer, then chats and scheduled jobs that failed. The list at the amber count and the
 * one on the opening screen are built from this. Plain TypeScript; tests in `waitingList.test.ts`.
 */
import { workAlert } from './alerts.svelte';
import { approvalDeadline, expiredApprovalCopy, movedOnReason } from './approvalExpiry';
import { jobLastRunFailed, lastRunVerdict } from './chatJobs';
import { isRunTerminal } from './runs';
import type {
  ActiveRunState,
  AgentApprovalCoverage,
  AgentConfig,
  AgentFetchError,
  GatewayPendingApproval,
  HostConfig,
  HostHealthStatus,
  JobRecord,
  RunApprovalRequest,
  RunQuestion,
  SessionSummary,
} from './types';

/** Names a chat, also one the session list does not reach. */
export interface ChatTarget {
  agentId: string;
  id: string;
}

/** How the list names a chat. */
export type ChatLabel = Pick<SessionSummary, 'title' | 'agentName' | 'projectName' | 'hostId' | 'archived'> & {
  hostName?: string;
};

/** Formats `hostName › agentName` for unambiguous identification at decision time. */
export function formatHostAgent(
  hostName: string | null | undefined,
  agentName: string | null | undefined,
): string {
  const host = hostName?.trim() ?? '';
  const agent = agentName?.trim() ?? '';
  if (host && agent) return `${host} › ${agent}`;
  return agent || host;
}

export interface WaitingItem {
  /** One per request: the next request of the same chat is another item. */
  key: string;
  chat: ChatTarget;
  hostId: string;
  hostName: string;
  agentName: string;
  projectName: string;
  title: string;
  /** Host › agent and project. */
  where: string;
  kind: 'approval' | 'question';
  /** Null for a question, and for an approval the gateway reported without its details. */
  approval: RunApprovalRequest | null;
  question: RunQuestion | null;
  /** When the agent stops waiting, in local milliseconds; null when the gateway did not say. */
  deadline: number | null;
  /** Further requests of the same chat that wait behind this one. */
  more: number;
  /** True when the last approval check for this profile failed and this row is preserved from an earlier check. */
  stale?: boolean;
  /** Optional error detail explaining why the profile could not be verified. */
  staleDetail?: string | null;
}

export interface FailedItem {
  key: string;
  title: string;
  where: string;
  reason: string;
  /** Local milliseconds. */
  at: number | null;
  /** What a click opens. */
  target: { chat: ChatTarget } | { job: JobRecord };
}

/** An approval a gateway listed that belongs to no turn this window follows. */
export interface ListedApproval {
  chat: ChatTarget;
  approval: RunApprovalRequest;
  more: number;
  stale?: boolean;
  staleDetail?: string | null;
}

/** External approval preserved alongside its freshness state. */
export interface ExternalApprovalRecord {
  approval: GatewayPendingApproval;
  stale: boolean;
  staleDetail?: string | null;
}

export interface ApprovalMergeResult {
  records: ExternalApprovalRecord[];
  coverage: Record<string, AgentApprovalCoverage>;
}

export interface ApprovalCoverageSummary {
  /** Warning for the Waiting List header whenever any queried profile could not be verified. */
  partialWarning: string | null;
  /** True if any preserved external approval row is currently stale. */
  hasStaleApprovals: boolean;
  /** Notes for HTTP hosts without the bridge plugin (in-chat approvals only). */
  unsupportedNotes: string[];
}

/**
 * Merge a fresh approval snapshot into the current external approval records and per-agent coverage.
 *
 * - `current`: replaces that profile's rows with the fresh verified rows (`stale: false`).
 * - `unsupported`: clears external rows for that profile (no bridge plugin; in-chat only).
 * - `unavailable` / `stale` (or `incomingApprovals === null`): preserves previously known rows for
 *   that profile marked `stale: true` instead of deleting them, and records coverage as `stale`
 *   (when prior rows exist) or `unavailable` (when none exist).
 */
export function mergeApprovalSnapshot(input: {
  previousRecords: readonly ExternalApprovalRecord[];
  previousCoverage: Readonly<Record<string, AgentApprovalCoverage>>;
  scopeAgentIds: readonly string[];
  agents: readonly Pick<AgentConfig, 'id' | 'hostId'>[];
  incomingApprovals: readonly GatewayPendingApproval[] | null;
  incomingCoverage?: readonly AgentApprovalCoverage[] | null;
  errorDetail?: string | null;
  isClosed?: (approval: GatewayPendingApproval) => boolean;
}): ApprovalMergeResult {
  const scope = new Set(input.scopeAgentIds);
  const agentOrder = input.agents.map((a) => a.id);
  const hostByAgent = new Map(input.agents.map((a) => [a.id, a.hostId]));
  const incomingCoverageByAgent = new Map<string, AgentApprovalCoverage>();
  if (input.incomingCoverage) {
    for (const cov of input.incomingCoverage) {
      incomingCoverageByAgent.set(cov.agentId, cov);
    }
  }
  const hasExplicitCoverage = Boolean(input.incomingCoverage && input.incomingCoverage.length > 0);
  const incomingByAgent = new Map<string, GatewayPendingApproval[]>();
  if (input.incomingApprovals) {
    for (const item of input.incomingApprovals) {
      const list = incomingByAgent.get(item.agentId);
      if (list) list.push(item);
      else incomingByAgent.set(item.agentId, [item]);
    }
  }
  const prevByAgent = new Map<string, ExternalApprovalRecord[]>();
  for (const rec of input.previousRecords) {
    const list = prevByAgent.get(rec.approval.agentId);
    if (list) list.push(rec);
    else prevByAgent.set(rec.approval.agentId, [rec]);
  }

  const nextCoverage: Record<string, AgentApprovalCoverage> = {};
  for (const [id, cov] of Object.entries(input.previousCoverage)) {
    if (hostByAgent.has(id)) nextCoverage[id] = cov;
  }

  const recordsByAgent = new Map<string, ExternalApprovalRecord[]>();
  for (const [id, list] of prevByAgent) {
    if (hostByAgent.has(id)) recordsByAgent.set(id, list);
  }

  for (const agentId of scope) {
    const hostId = hostByAgent.get(agentId) ?? incomingCoverageByAgent.get(agentId)?.hostId ?? '';
    let status: AgentApprovalCoverage['status'];
    let detail: string | null | undefined;
    if (input.incomingApprovals === null) {
      status = 'unavailable';
      detail = input.errorDetail ?? null;
    } else if (hasExplicitCoverage) {
      const cov = incomingCoverageByAgent.get(agentId);
      status = cov?.status ?? 'unavailable';
      detail = cov?.detail ?? null;
    } else {
      status = 'current';
      detail = null;
    }

    if (status === 'current') {
      const fresh = (incomingByAgent.get(agentId) ?? []).map((approval): ExternalApprovalRecord => ({
        approval,
        stale: false,
        staleDetail: null,
      }));
      recordsByAgent.set(agentId, fresh);
      nextCoverage[agentId] = { agentId, hostId, status: 'current', detail: null };
    } else if (status === 'unsupported') {
      recordsByAgent.set(agentId, []);
      nextCoverage[agentId] = { agentId, hostId, status: 'unsupported', detail: detail ?? null };
    } else {
      const prior = prevByAgent.get(agentId) ?? [];
      const preserved = prior.map((rec): ExternalApprovalRecord => ({
        approval: rec.approval,
        stale: true,
        staleDetail: detail ?? rec.staleDetail ?? null,
      }));
      const hasOpenPrior = preserved.some((rec) => !(input.isClosed?.(rec.approval) ?? false));
      recordsByAgent.set(agentId, preserved);
      nextCoverage[agentId] = {
        agentId,
        hostId,
        status: hasOpenPrior ? 'stale' : 'unavailable',
        detail: detail ?? null,
      };
    }
  }

  const orderedIds = [...agentOrder];
  for (const id of recordsByAgent.keys()) {
    if (!hostByAgent.has(id)) orderedIds.push(id);
  }
  const records: ExternalApprovalRecord[] = [];
  for (const id of orderedIds) {
    const list = recordsByAgent.get(id);
    if (list && list.length > 0) records.push(...list);
  }
  return { records, coverage: nextCoverage };
}

/** Whether the agent of this turn asked a question and waits for the answer. */
export function isAwaitingAnswer(run: ActiveRunState): boolean {
  return Boolean(run.pendingQuestion) && !isRunTerminal(run.status) && run.status !== 'waiting_for_approval';
}

const whereOf = (label: ChatLabel) =>
  [formatHostAgent(label.hostName, label.agentName), label.projectName].filter(Boolean).join(' · ');

/** Approvals and questions, the soonest deadline first; those without one last, in the order given. */
export function waitingItems(
  runs: readonly ActiveRunState[],
  listed: readonly ListedApproval[],
  labelOf: (chat: ChatTarget) => ChatLabel,
): WaitingItem[] {
  const items: WaitingItem[] = [];
  const add = (
    chat: ChatTarget,
    id: string,
    rest: Pick<WaitingItem, 'approval' | 'question' | 'deadline' | 'more' | 'stale' | 'staleDetail'>,
  ) => {
    const label = labelOf(chat);
    items.push({
      key: `${chat.agentId}:${chat.id}:${id}`,
      chat,
      hostId: label.hostId,
      hostName: label.hostName ?? '',
      agentName: label.agentName,
      projectName: label.projectName,
      title: label.title,
      where: whereOf(label),
      kind: rest.question ? 'question' : 'approval',
      ...rest,
    });
  };
  const listedChats = new Set(listed.map(({ chat }) => `${chat.agentId}:${chat.id}`));
  for (const run of runs) {
    const chat = { agentId: run.agentId, id: run.sessionId };
    if (run.status === 'waiting_for_approval') {
      const approval = run.pendingApproval;
      // The gateway's listing knows more about it than a turn that only says it waits.
      if (!approval && listedChats.has(`${chat.agentId}:${chat.id}`)) continue;
      add(chat, approval?.requestId ?? `${run.runId}:${approval?.requestedAt ?? ''}:${approval?.command ?? ''}`, {
        approval,
        question: null,
        deadline: approval && approvalDeadline(approval),
        more: run.queuedApprovals?.length ?? 0,
      });
    } else if (isAwaitingAnswer(run)) {
      const question = run.pendingQuestion!;
      add(chat, question.requestId, {
        approval: null,
        question,
        deadline: question.timeoutSec ? question.askedAt + question.timeoutSec * 1000 : null,
        more: 0,
      });
    }
  }
  for (const { chat, approval, more, stale, staleDetail } of listed) {
    add(chat, approval.requestId ?? '', {
      approval,
      question: null,
      deadline: approvalDeadline(approval),
      more,
      stale,
      staleDetail,
    });
  }
  const time = (item: WaitingItem) => item.deadline ?? Number.MAX_VALUE;
  return items.sort((a, b) => time(a) - time(b));
}

/** Failed chats and scheduled jobs whose last run failed, the newest first. */
export function failedItems(
  runs: readonly ActiveRunState[],
  jobs: readonly JobRecord[],
  labelOf: (chat: ChatTarget) => ChatLabel,
  hostNameOf?: (hostId: string) => string,
): FailedItem[] {
  const items: FailedItem[] = [];
  for (const run of runs) {
    if (run.status !== 'failed' && run.status !== 'interrupted') continue;
    const chat = { agentId: run.agentId, id: run.sessionId };
    const label = labelOf(chat);
    if (label.archived) continue;
    items.push({
      key: `chat:${run.sessionKey}`,
      title: label.title,
      where: whereOf(label),
      reason: workAlert(run, label.agentName)?.body ?? '',
      at: run.endedAt ?? run.updatedAt,
      target: { chat },
    });
  }
  for (const job of jobs) {
    if (!jobLastRunFailed(job)) continue;
    const at = Date.parse(job.lastRunAt ?? '');
    const who = formatHostAgent(hostNameOf?.(job.hostId), job.agentName);
    items.push({
      key: `job:${job.agentId}:${job.id}`,
      title: job.name?.trim() || 'Unnamed job',
      where: `${who} · scheduled job`,
      reason: lastRunVerdict(job)?.text ?? '',
      at: Number.isNaN(at) ? null : at,
      target: { job },
    });
  }
  return items.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
}

const listNames = (names: string[]) =>
  names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

/** Summarize per-profile approval coverage into a header warning and unsupported-bridge notes. */
export function summarizeApprovalCoverage(input: {
  hosts: readonly HostConfig[];
  agents: readonly AgentConfig[];
  health: readonly HostHealthStatus[];
  coverage: Readonly<Record<string, AgentApprovalCoverage>>;
  unread: boolean;
}): ApprovalCoverageSummary {
  const healthByHost = new Map(input.health.map((h) => [h.hostId, h]));
  const failedTargets: string[] = [];
  const unsupportedNotes: string[] = [];
  let hasStaleApprovals = false;

  for (const host of input.hosts) {
    const hostAgents = input.agents.filter((a) => a.hostId === host.id);
    if (hostAgents.length === 0) continue;
    const state = healthByHost.get(host.id);
    const hostUnreachable = Boolean(state && (state.status === 'connecting' || !state.online));

    const failedAgents: AgentConfig[] = [];
    const unsupportedAgents: AgentConfig[] = [];
    for (const agent of hostAgents) {
      const cov = input.coverage[agent.id];
      if (!cov) continue;
      if (cov.status === 'stale') {
        hasStaleApprovals = true;
        failedAgents.push(agent);
      } else if (cov.status === 'unavailable') {
        // Offline/connecting hosts with no stale rows are already explained by unseenNotes.
        if (!hostUnreachable) failedAgents.push(agent);
      } else if (cov.status === 'unsupported') {
        unsupportedAgents.push(agent);
      }
    }

    if (failedAgents.length === hostAgents.length) {
      failedTargets.push(host.name);
    } else if (failedAgents.length > 0) {
      for (const agent of failedAgents) {
        failedTargets.push(formatHostAgent(host.name, agent.name));
      }
    }

    if (unsupportedAgents.length === hostAgents.length) {
      unsupportedNotes.push(
        `${host.name} has no Iris bridge plugin — only in-chat approvals are shown.`,
      );
    } else if (unsupportedAgents.length > 0) {
      unsupportedNotes.push(
        `${host.name} (${listNames(unsupportedAgents.map((a) => a.name))}) has no Iris bridge plugin — only in-chat approvals are shown.`,
      );
    }
  }

  let partialWarning: string | null = null;
  if (failedTargets.length > 0) {
    partialWarning = hasStaleApprovals
      ? `Couldn't verify approvals on ${listNames(failedTargets)}. Previously seen approvals stay visible as stale until verified.`
      : `Couldn't verify approvals on ${listNames(failedTargets)}. Pending approvals there may not be shown.`;
  } else if (input.unread) {
    partialWarning = hasStaleApprovals
      ? "Couldn't verify approvals on every host. Previously seen approvals stay visible as stale until verified."
      : "Couldn't verify approvals on every host. Pending approvals may not be shown.";
  }

  return { partialWarning, hasStaleApprovals, unsupportedNotes };
}

/** What the list cannot know, in sentences: a host that does not answer may hold more. */
export function unseenNotes(input: {
  hosts: readonly HostConfig[];
  health: readonly HostHealthStatus[];
  /** Agents whose chats or jobs could not be read. */
  errors: readonly AgentFetchError[];
  /** Nothing was read from any host yet. */
  loading: boolean;
  /** A listing failed as a whole. */
  unread: boolean;
  /** Optional notes for HTTP hosts without the bridge plugin (in-chat approvals only). */
  unsupportedNotes?: readonly string[];
}): string[] {
  if (input.loading) return ['Checking what is waiting…'];
  const health = new Map(input.health.map((h) => [h.hostId, h]));
  const failing = new Set(input.errors.map((e) => e.hostId));
  const connecting: string[] = [];
  const offline: string[] = [];
  const partly: string[] = [];
  for (const host of input.hosts) {
    const state = health.get(host.id);
    if (state?.status === 'connecting') connecting.push(host.name);
    else if (state && !state.online) offline.push(host.name);
    else if (failing.has(host.id)) partly.push(host.name);
  }
  const notes: string[] = [];
  const are = (names: string[]) => (names.length === 1 ? 'is' : 'are');
  if (offline.length > 0) {
    notes.push(`${listNames(offline)} ${are(offline)} offline. Anything waiting or failed there may not be shown.`);
  }
  if (connecting.length > 0) {
    notes.push(`${listNames(connecting)} ${are(connecting)} still connecting. Anything waiting or failed there may not be shown yet.`);
  }
  if (partly.length > 0) {
    notes.push(`Not everything on ${listNames(partly)} could be read, so something may be missing here.`);
  }
  if (input.unsupportedNotes && input.unsupportedNotes.length > 0) {
    notes.push(...input.unsupportedNotes);
  }
  if (input.unread) notes.push('Not everything could be read, so something may be missing here.');
  return notes;
}

/** A row on screen: a request that waits, or one that stopped waiting and is about to go. */
export interface WaitingRow {
  item: WaitingItem;
  settled: boolean;
}

/**
 * The rows to show for `live`, given the ones on screen. A request that is gone keeps its place
 * for a moment, so nothing slides under the pointer without a word.
 */
export function nextRows(previous: readonly WaitingRow[], live: readonly WaitingItem[]): WaitingRow[] {
  const keys = new Set(live.map((item) => item.key));
  const rows: WaitingRow[] = live.map((item) => ({ item, settled: false }));
  previous.forEach((row, index) => {
    if (keys.has(row.item.key)) return;
    rows.splice(Math.min(index, rows.length), 0, row.settled ? row : { item: row.item, settled: true });
  });
  return rows;
}

/** Why a request that was not answered here is gone. */
export function goneNote(item: WaitingItem, hostAnswers: boolean, nowMs: number): string {
  if (!hostAnswers) return 'Its host stopped answering, so Iris cannot say whether this still waits.';
  if (item.approval) {
    return expiredApprovalCopy(item.approval, { reason: movedOnReason(item.approval, nowMs), at: nowMs }).detail;
  }
  return 'No longer waiting. It may have been answered in another app.';
}
