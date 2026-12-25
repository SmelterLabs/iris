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
  AgentFetchError,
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
export type ChatLabel = Pick<SessionSummary, 'title' | 'agentName' | 'projectName' | 'hostId' | 'archived'>;

export interface WaitingItem {
  /** One per request: the next request of the same chat is another item. */
  key: string;
  chat: ChatTarget;
  hostId: string;
  title: string;
  /** Agent and project. */
  where: string;
  kind: 'approval' | 'question';
  /** Null for a question, and for an approval the gateway reported without its details. */
  approval: RunApprovalRequest | null;
  question: RunQuestion | null;
  /** When the agent stops waiting, in local milliseconds; null when the gateway did not say. */
  deadline: number | null;
  /** Further requests of the same chat that wait behind this one. */
  more: number;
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
}

/** Whether the agent of this turn asked a question and waits for the answer. */
export function isAwaitingAnswer(run: ActiveRunState): boolean {
  return Boolean(run.pendingQuestion) && !isRunTerminal(run.status) && run.status !== 'waiting_for_approval';
}

const whereOf = (label: ChatLabel) => [label.agentName, label.projectName].filter(Boolean).join(' · ');

/** Approvals and questions, the soonest deadline first; those without one last, in the order given. */
export function waitingItems(
  runs: readonly ActiveRunState[],
  listed: readonly ListedApproval[],
  labelOf: (chat: ChatTarget) => ChatLabel,
): WaitingItem[] {
  const items: WaitingItem[] = [];
  const add = (chat: ChatTarget, id: string, rest: Pick<WaitingItem, 'approval' | 'question' | 'deadline' | 'more'>) => {
    const label = labelOf(chat);
    items.push({
      key: `${chat.agentId}:${chat.id}:${id}`,
      chat,
      hostId: label.hostId,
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
  for (const { chat, approval, more } of listed) {
    add(chat, approval.requestId ?? '', { approval, question: null, deadline: approvalDeadline(approval), more });
  }
  const time = (item: WaitingItem) => item.deadline ?? Number.MAX_VALUE;
  return items.sort((a, b) => time(a) - time(b));
}

/** Failed chats and scheduled jobs whose last run failed, the newest first. */
export function failedItems(
  runs: readonly ActiveRunState[],
  jobs: readonly JobRecord[],
  labelOf: (chat: ChatTarget) => ChatLabel,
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
    items.push({
      key: `job:${job.agentId}:${job.id}`,
      title: job.name?.trim() || 'Unnamed job',
      where: `${job.agentName} · scheduled job`,
      reason: lastRunVerdict(job)?.text ?? '',
      at: Number.isNaN(at) ? null : at,
      target: { job },
    });
  }
  return items.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
}

const listNames = (names: string[]) =>
  names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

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
