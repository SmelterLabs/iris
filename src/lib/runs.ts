import type {
  ActiveRunState,
  ActiveRunStatus,
  ApprovalAgentWords,
  ChatAttachment,
  RunApprovalExpiry,
  RunApprovalRequest,
  RunModelRoute,
  RunPart,
  RunQuestion,
  RunStreamPayload,
  RunTiming,
  RunToolCall,
  RunUsage,
  SentImage,
  SessionSummary,
} from './types';
import { isApprovalPastDeadline, movedOnReason } from './approvalExpiry';
import {
  advanceRunTiming,
  createRunTiming,
  endRunTimingWithoutStream,
  eventTime,
  type TimingSignal,
} from './turnTiming';

export const TERMINAL_RUN_STATUSES = new Set<ActiveRunStatus>([
  'completed',
  'cancelled',
  'failed',
  'interrupted',
]);

export function isRunTerminal(status: ActiveRunStatus): boolean {
  return TERMINAL_RUN_STATUSES.has(status);
}

/**
 * What an effect watches to read again when a chat may have changed, without reading for every
 * streamed piece: a running turn replaces the chat's summary object on each of its events. This
 * changes with that object while no turn runs, and with each finished tool call while one does.
 */
export function chatReadMark(
  session: SessionSummary | null,
  run: ActiveRunState | null | undefined,
): SessionSummary | number | null {
  if (!run || isRunTerminal(run.status)) return session;
  return run.toolCalls.filter((call) => call.status !== 'running').length;
}

export function createInitialRunState(params: {
  runId: string;
  agentId: string;
  sessionId: string;
  userText: string;
  attachments?: ChatAttachment[];
  /** The message text exactly as sent, when the gateway has accepted it. */
  sentText?: string | null;
  sentImages?: SentImage[];
  nowMs?: number;
  /** Set for a turn that was not sent from this window (see `ActiveRunState.origin`). */
  origin?: ActiveRunState['origin'];
  noticeKind?: string | null;
  noticeTitle?: string | null;
  noticeText?: string | null;
  joined?: boolean;
}): ActiveRunState {
  const now = params.nowMs ?? Date.now();
  return {
    runId: params.runId,
    agentId: params.agentId,
    sessionId: params.sessionId,
    sessionKey: `${params.agentId}:${params.sessionId}`,
    userText: params.userText,
    attachments: params.attachments ?? [],
    sentText: params.sentText ?? null,
    sentImages: params.sentImages ?? [],
    status: 'queued',
    content: '',
    interim: [],
    reasoning: '',
    toolCalls: [],
    parts: [],
    pendingApproval: null,
    expiredApproval: null,
    pendingQuestion: null,
    origin: params.origin ?? 'user',
    noticeKind: params.noticeKind ?? null,
    noticeTitle: params.noticeTitle ?? null,
    noticeText: params.noticeText ?? null,
    joined: params.joined ?? false,
    steers: [],
    pendingSteer: null,
    usage: null,
    servedModel: null,
    servedProvider: null,
    activeRoute: null,
    usedRoutes: [],
    error: null,
    lastSeq: null,
    reconnectAttempts: 0,
    startedAt: now,
    updatedAt: now,
    endedAt: null,
    timing: createRunTiming(now, { joined: params.joined }),
  };
}

/** Longest tool preview or result preview kept per tool call of a live run. */
export const LIVE_DETAIL_LIMIT = 4000;

function capDetail(text: string): string {
  if (text.length <= LIVE_DETAIL_LIMIT) return text;
  // A slice keeps the whole text it was cut from in memory; one put together anew does not.
  return `${text.slice(0, LIVE_DETAIL_LIMIT - 1).split('').join('')}…`;
}

/**
 * Most a live run keeps of what its gateway sends, in characters. Every event that adds
 * something and every step of the timeline count extra, for the memory they take besides text.
 */
export const LIVE_RUN_LIMIT = 64 * 1024 * 1024;
const LIVE_EVENT_SIZE = 32;
const LIVE_STEP_SIZE = 512;
const LEFT_OUT_PART = 'This run has sent more than Iris shows of a live run. What follows is left out here.';

/** What the change from `prev` to `next` adds to the text and steps of a run. */
function liveGrowth(prev: ActiveRunState, next: ActiveRunState): number {
  const longer = (before: string, after: string) => Math.max(0, after.length - before.length);
  const partText = (part: RunPart | undefined) => (part && 'text' in part ? part.text : '');
  let size = longer(prev.content, next.content) + longer(prev.reasoning, next.reasoning);
  if (next.interim.length > prev.interim.length) {
    size += next.interim[next.interim.length - 1].length;
  }
  if (next.parts !== prev.parts && next.parts.length > 0) {
    // An event changes the last part or adds one.
    const last = next.parts.length - 1;
    size += longer(partText(prev.parts[last]), partText(next.parts[last]));
    if (next.parts.length > prev.parts.length) size += LIVE_STEP_SIZE;
  }
  if (next.toolCalls.length > prev.toolCalls.length) {
    // Room for both previews: the result comes later.
    const call = next.toolCalls[next.toolCalls.length - 1];
    size += call.id.length + call.tool.length + 2 * LIVE_DETAIL_LIMIT;
  }
  const queue = next.queuedApprovals ?? [];
  if (queue.length > (prev.queuedApprovals?.length ?? 0)) {
    size += 2 * LIVE_DETAIL_LIMIT + JSON.stringify(queue[queue.length - 1]).length;
  }
  const routes = next.usedRoutes ?? [];
  if (routes.length > (prev.usedRoutes?.length ?? 0)) {
    size += LIVE_STEP_SIZE + JSON.stringify(routes[routes.length - 1]).length;
  }
  return size > 0 ? size + LIVE_EVENT_SIZE : 0;
}

/**
 * Keeps a live run within `LIVE_RUN_LIMIT` (mutates `next`), so a gateway that never stops
 * sending cannot fill the window's memory. The change that would pass the limit and all text
 * and steps after it are left out, and a note in the timeline says so. The state of the run and
 * of the steps already shown is still followed.
 */
function limitLiveRun(prev: ActiveRunState, next: ActiveRunState, nowMs: number): void {
  const growth = liveGrowth(prev, next);
  if (growth === 0) return;
  const before = prev.liveSize ?? 0;
  next.liveSize = before + growth;
  if (next.liveSize <= LIVE_RUN_LIMIT) return;
  next.liveSize = LIVE_RUN_LIMIT + 1;
  next.content = prev.content;
  next.reasoning = prev.reasoning;
  next.interim = prev.interim;
  next.usedRoutes = prev.usedRoutes;
  // The open request always stays, and one behind it: an answer must not reach an unseen one.
  const queued = prev.queuedApprovals ?? [];
  if (queued.length > 0 && (next.queuedApprovals?.length ?? 0) > queued.length) next.queuedApprovals = queued;
  if (next.toolCalls.length > prev.toolCalls.length) next.toolCalls = prev.toolCalls;
  next.parts =
    before > LIVE_RUN_LIMIT
      ? prev.parts
      : [
          ...prev.parts,
          {
            kind: 'note',
            id: `note-${prev.parts.length}`,
            text: LEFT_OUT_PART,
            at: nowMs,
          },
        ];
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function asString(val: unknown): string | null {
  return typeof val === 'string' && val.length > 0 ? val : null;
}

function parseSeq(frameId: string | null | undefined, jsonSeq: unknown): number | null {
  if (typeof jsonSeq === 'number' && Number.isFinite(jsonSeq)) return jsonSeq;
  if (frameId && /^\d+$/.test(frameId.trim())) {
    return Number.parseInt(frameId.trim(), 10);
  }
  return null;
}

function parseUsage(raw: unknown): RunUsage | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const out: RunUsage = {};
  for (const key of [
    'input_tokens',
    'output_tokens',
    'total_tokens',
    'cache_read_tokens',
    'cache_write_tokens',
  ] as const) {
    if (typeof rec[key] === 'number' && Number.isFinite(rec[key])) {
      out[key] = rec[key];
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** A positive `timeout_s`, or null. */
function parseTimeoutSeconds(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : null;
}

/**
 * Reads an `approval.request` event. The deadline is counted from `nowMs`, when Iris saw the
 * request, so it is never earlier than the gateway's own. The tool calls running at that moment
 * are the candidates for the call that waits on it, unless the gateway names the call.
 */
function parseApproval(
  runId: string,
  data: Record<string, unknown>,
  nowMs: number,
  toolCalls: RunToolCall[] = [],
): RunApprovalRequest {
  const rawChoices = Array.isArray(data.choices)
    ? data.choices.filter((c): c is string => typeof c === 'string' && c.length > 0)
    : [];
  const timeoutSeconds = parseTimeoutSeconds(data.timeout_s);
  const gatedCall = asString(data.tool_call_id);
  return {
    runId,
    requestId: asString(data.request_id) ?? asString(data.prompt_id),
    executionGeneration:
      typeof data.execution_generation === 'number' && Number.isInteger(data.execution_generation)
        ? data.execution_generation
        : null,
    tool: asString(data.tool) ?? asString(data.tool_name),
    command: asString(data.command),
    description: asString(data.description) ?? asString(data.message),
    reason: asString(data.reason) ?? asString(data.category),
    why: asString(data.why),
    choices: rawChoices.length > 0 ? rawChoices : ['once', 'session', 'deny'],
    timeoutSeconds,
    requestedAt: nowMs,
    expiresAt: timeoutSeconds !== null ? nowMs + timeoutSeconds * 1000 : null,
    exactStart: true,
    gatedToolCallIds: gatedCall
      ? [toolCalls[indexOfCall(toolCalls, gatedCall)]?.id ?? gatedCall]
      : toolCalls.filter((t) => t.status === 'running').map((t) => t.id),
    expired: null,
  };
}

/**
 * Index of the call the gateway means by `callId`, or -1. Some models hand out the same call id
 * more than once in a run; the oldest one still running is meant then.
 */
function indexOfCall(calls: readonly RunToolCall[], callId: string): number {
  const isMeant = (call: RunToolCall) => (call.callId ?? call.id) === callId;
  const running = calls.findIndex((call) => call.status === 'running' && isMeant(call));
  return running !== -1 ? running : calls.findIndex(isMeant);
}

/** The end of a long text: what the agent wrote last stands closest to the call. */
function capWords(text: string): string {
  return text.length <= LIVE_DETAIL_LIMIT ? text : `…${text.slice(1 - LIVE_DETAIL_LIMIT)}`;
}

/** Tools during which a sub-agent works, whose requests reach the same chat. */
const DELEGATING_TOOLS = new Set(['subagent', 'delegate_task']);

/**
 * What the agent wrote in this turn before the call that waits on a new request. Null when that
 * is not known: the call is not in the timeline, the request may be a sub-agent's, the calls it
 * may be about follow different texts, the user redirected the agent and it wrote nothing since,
 * or part of the turn did not reach this window.
 */
function agentWordsBefore(run: ActiveRunState, callIds: string[]): ApprovalAgentWords | null {
  const calls = callIds.map((id) => run.parts.findIndex((part) => part.kind === 'tool' && part.id === id));
  if (calls.length === 0 || calls.includes(-1)) return null;
  if (run.toolCalls.some((call) => callIds.includes(call.id) && DELEGATING_TOOLS.has(call.tool))) return null;

  const last = Math.max(...calls);
  const isGap = (part: RunPart) =>
    part.kind === 'note' && (part.text === MISSED_PART || part.text === LEFT_OUT_PART);
  // After a gap, a call that looks like it still runs may be over.
  if (run.parts.slice(Math.min(...calls)).some(isGap)) return null;
  const isWords = (part: RunPart) =>
    (part.kind === 'text' || part.kind === 'note' || part.kind === 'reasoning') && part.text.trim() !== '';
  if (run.parts.slice(Math.min(...calls), last).some(isWords)) return null;

  const words: ApprovalAgentWords = { reply: null, reasoning: null };
  for (let i = Math.min(...calls) - 1; i >= 0 && words.reply === null; i -= 1) {
    const part = run.parts[i];
    if (isGap(part)) return null;
    // What came before the user redirected the agent does not explain what it does now. Whether
    // the agent had read the message by then is not known, so this is not "wrote nothing" either.
    if (part.kind === 'steer') return words.reasoning === null ? null : words;
    if (!isWords(part) || !('text' in part)) continue;
    if (part.kind === 'reasoning') words.reasoning ??= capWords(part.text.trim());
    else words.reply = capWords(part.text.trim());
  }
  // The start of a turn followed from the middle was not seen.
  return words.reply === null && run.joined ? null : words;
}

/** True when both describe the same request. */
export function isSameApproval(a: RunApprovalRequest, b: RunApprovalRequest): boolean {
  return a.requestId ? a.requestId === b.requestId : a === b;
}

/**
 * True when `choice`, made on the open request, could allow a queued one instead. Without a
 * request id the gateway decides which waiting request an answer is for, and the open one may
 * have stopped waiting there unannounced. A denial runs nothing, whichever request it reaches.
 */
export function couldAllowQueued(run: ActiveRunState, choice: string): boolean {
  return choice !== 'deny' && !run.pendingApproval?.requestId && (run.queuedApprovals?.length ?? 0) > 0;
}

/**
 * Opens a request, or queues it while a different one is open (mutates `next`): the request
 * the user is reading is never replaced by a newer one.
 */
function addApproval(next: ActiveRunState, request: RunApprovalRequest): void {
  const open = next.pendingApproval;
  if (!open || isSameApproval(open, request)) {
    // Sent again (after a reconnect), it is still about the same call.
    next.pendingApproval = open?.agentSaid ? { ...request, agentSaid: open.agentSaid } : request;
    return;
  }
  const queue = next.queuedApprovals ?? [];
  if (!queue.some((q) => isSameApproval(q, request))) next.queuedApprovals = [...queue, request];
}

/** Closes the open request; the oldest queued one, if any, takes its place (mutates `next`). */
function closeOpenApproval(next: ActiveRunState): void {
  const [following, ...rest] = next.queuedApprovals ?? [];
  next.pendingApproval = following ?? null;
  if (following) next.queuedApprovals = rest;
  else if (next.status === 'waiting_for_approval') next.status = 'running';
}

/**
 * A request read again (a polled snapshot) keeps the clock and candidates of the first reading,
 * so its deadline does not move later each time it is read.
 */
function keepApprovalClock(
  previous: RunApprovalRequest | null,
  fresh: RunApprovalRequest,
): RunApprovalRequest {
  if (!previous || !fresh.requestId || previous.requestId !== fresh.requestId) return fresh;
  return {
    ...fresh,
    why: fresh.why ?? previous.why ?? null,
    timeoutSeconds: fresh.timeoutSeconds ?? previous.timeoutSeconds ?? null,
    requestedAt: previous.requestedAt ?? fresh.requestedAt,
    expiresAt: previous.expiresAt ?? fresh.expiresAt,
    gatedToolCallIds: previous.gatedToolCallIds ?? fresh.gatedToolCallIds,
    agentSaid: previous.agentSaid ?? null,
  };
}

/**
 * True when a snapshot that cannot be told from the open request by id says nothing different
 * from it: it is that request read again, not a second one.
 */
function isReadAgain(open: RunApprovalRequest, snapshot: RunApprovalRequest): boolean {
  return (
    !(open.requestId && snapshot.requestId) &&
    (!snapshot.command || snapshot.command === open.command) &&
    (!snapshot.description || snapshot.description === open.description)
  );
}

/** Moves the run's open approval to `expiredApproval` (mutates `next`). */
function moveApprovalToExpired(
  next: ActiveRunState,
  approval: RunApprovalRequest,
  reason: RunApprovalExpiry['reason'],
  nowMs: number,
): void {
  next.expiredApproval = { ...approval, expired: { reason, at: nowMs } };
  closeOpenApproval(next);
}

/**
 * Marks the run's open approval as no longer waiting (its deadline passed, or the gateway
 * refused an answer because nothing was waiting). The run stops counting as waiting on the
 * user and the card turns into an expired notice. A different approval is left in place.
 */
export function expireRunApproval(
  run: ActiveRunState,
  approval: RunApprovalRequest,
  reason: RunApprovalExpiry['reason'],
  nowMs: number = Date.now(),
): ActiveRunState {
  const current = run.pendingApproval;
  if (!current || !isSameApproval(current, approval)) return run;
  const next: ActiveRunState = { ...run };
  moveApprovalToExpired(next, current, reason, nowMs);
  releaseSteers(next);
  if (!hasOpenModelBlocker(next) && run.timing.paused && !run.timing.sawGatewayTimestamp) {
    next.timing = advanceRunTiming(run.timing, 'resume', nowMs, 0, nowMs);
  }
  return next;
}

/**
 * Remembers which approval requests this window already sent an answer for, so a refusal can
 * be told apart: after our own answer it is a repeated click, otherwise the request expired.
 */
export class ApprovalAnswerLog {
  private readonly sent = new Set<string>();

  /** Records an answer about to be sent; true when one was already sent for this request. */
  markSent(agentId: string, runId: string, requestId: string | null): boolean {
    const key = ApprovalAnswerLog.key(agentId, runId, requestId);
    const before = this.sent.has(key);
    this.sent.add(key);
    return before;
  }

  /** Whether an answer for this request was sent, or is on its way. */
  has(agentId: string, runId: string, requestId: string | null): boolean {
    return this.sent.has(ApprovalAnswerLog.key(agentId, runId, requestId));
  }

  /**
   * Forgets an answer that failed for another reason (network, server error): the gateway
   * never took it, so a later refusal must still read as an expiry, not a repeated click.
   */
  forget(agentId: string, runId: string, requestId: string | null): void {
    this.sent.delete(ApprovalAnswerLog.key(agentId, runId, requestId));
  }

  private static key(agentId: string, runId: string, requestId: string | null): string {
    return `${agentId}:${runId}:${requestId ?? ''}`;
  }
}

/**
 * Applies the gateway's reply to an approval answer. An accepted answer, or a refusal after
 * this window's own earlier answer (a double click), clears the card. A refusal of the first
 * answer means the request had already stopped waiting: the card says it expired.
 */
export function applyApprovalAnswer(
  run: ActiveRunState,
  answered: RunApprovalRequest,
  outcome: { refused: boolean; answeredBefore: boolean },
  nowMs: number = Date.now(),
): ActiveRunState {
  return outcome.refused && !outcome.answeredBefore
    ? expireRunApproval(run, answered, 'not_pending', nowMs)
    : clearAnsweredApproval(run, answered, nowMs);
}

/** Removes the expired-approval notice the user dismissed. */
export function dismissExpiredApproval(run: ActiveRunState): ActiveRunState {
  return run.expiredApproval ? { ...run, expiredApproval: null } : run;
}

const TEXT_STREAM_EVENTS = new Set(['message.delta', 'assistant.delta', 'reasoning.delta']);
const TOOL_END_EVENTS = new Set(['tool.completed', 'tool.complete', 'tool.failed', 'subagent.complete']);

/**
 * Whether the event shows the run went past an approval that is still marked open, and why.
 * The gateway does not announce a timed-out approval, so this is read from what follows it:
 * - the deadline has passed by the local clock;
 * - every tool call that may be the one waiting has ended (a parallel call that started or
 *   ended on its own does not count);
 * - the model streams text again, which it only does once the tools of its round are done.
 */
function approvalPassedBy(
  approval: RunApprovalRequest,
  next: ActiveRunState,
  eventName: string,
  data: Record<string, unknown>,
  nowMs: number,
): RunApprovalExpiry['reason'] | null {
  if (isApprovalPastDeadline(approval, nowMs)) return 'timeout';
  let movedOn = false;
  if (TEXT_STREAM_EVENTS.has(eventName)) {
    movedOn = streamedTextLength(eventName, data) > 0;
  } else if (TOOL_END_EVENTS.has(eventName)) {
    const ids = approval.gatedToolCallIds ?? [];
    movedOn =
      ids.length > 0 &&
      ids.every((id) => {
        const call = next.toolCalls.find((t) => t.id === id);
        return call !== undefined && call.status !== 'running';
      });
  }
  return movedOn ? movedOnReason(approval, nowMs) : null;
}

/**
 * True when the gateway refused an approval answer because nothing is waiting any more:
 * the request was already answered (an earlier click, another app), it timed out, or the run
 * moved on. Callers decide whether that is a duplicate of their own answer or an expiry.
 */
export function isApprovalAlreadySettled(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /approval_not_pending|approval_not_active|already_resolved|no longer pending/i.test(message);
}

/**
 * True when the gateway accepted the call but reports that the request was already settled
 * (`{"status": "already_resolved"}` from a session connection): the answer was not applied.
 */
export function isAlreadyResolvedResponse(result: unknown): boolean {
  return asRecord(result)?.status === 'already_resolved';
}

/** Reads a `clarify.request` event. Null when it names no question to answer. */
function parseQuestion(runId: string, data: Record<string, unknown>, nowMs: number): RunQuestion | null {
  const requestId = asString(data.request_id) ?? asString(data.prompt_id);
  const question = asString(data.question);
  if (!requestId || !question) return null;
  return {
    runId,
    requestId,
    executionGeneration:
      typeof data.execution_generation === 'number' && Number.isInteger(data.execution_generation)
        ? data.execution_generation
        : null,
    question,
    choices: Array.isArray(data.choices)
      ? data.choices.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
      : [],
    multiSelect: data.multi_select === true,
    timeoutSec: typeof data.timeout_s === 'number' && data.timeout_s > 0 ? data.timeout_s : null,
    askedAt: nowMs,
  };
}

/**
 * Clears an answered question from the run once the gateway has accepted the answer. A
 * different question that arrived meanwhile is left in place.
 */
export function clearAnsweredQuestion(
  run: ActiveRunState,
  answered: RunQuestion,
  nowMs: number = Date.now(),
): ActiveRunState {
  if (!run.pendingQuestion || run.pendingQuestion.requestId !== answered.requestId) return run;
  const next: ActiveRunState = { ...run, pendingQuestion: null };
  if (!hasOpenModelBlocker(next) && run.timing.paused && !run.timing.sawGatewayTimestamp) {
    next.timing = advanceRunTiming(run.timing, 'resume', nowMs, 0, nowMs);
  }
  return next;
}

/**
 * Clears an answered approval from the run once the gateway has accepted the answer, without
 * waiting for the `approval.responded` stream event (which can arrive late or not at all).
 * A different approval that arrived meanwhile is left in place.
 */
export function clearAnsweredApproval(
  run: ActiveRunState,
  answered: RunApprovalRequest,
  nowMs: number = Date.now(),
): ActiveRunState {
  const current = run.pendingApproval;
  // The deadline can pass while an accepted answer is in flight: the request was answered
  // after all, so its expired notice goes too.
  const expired = run.expiredApproval;
  const expiredToo = Boolean(expired && answered.requestId && expired.requestId === answered.requestId);
  const same = current
    ? answered.requestId
      ? current.requestId === answered.requestId
      : current === answered
    : false;
  if (!same && !expiredToo) return run;
  const next: ActiveRunState = { ...run };
  if (expiredToo) next.expiredApproval = null;
  next.answerUnconfirmed = true;
  if (!same) return next;
  closeOpenApproval(next);
  releaseSteers(next);
  if (!hasOpenModelBlocker(next) && run.timing.paused && !run.timing.sawGatewayTimestamp) {
    next.timing = advanceRunTiming(run.timing, 'resume', nowMs, 0, nowMs);
  }
  return next;
}

const DIFFERENT_APPROVAL = 'The gateway is waiting on a different approval than the one shown. Nothing was sent.';

/**
 * Builds the exact JSON body for `POST /v1/runs/{run_id}/approval`.
 * Gateways with session authority require the exact 3-key shape
 * `{ request_id, execution_generation, choice }` (rejecting missing or extra keys
 * with HTTP 400 `invalid_params`), while legacy gateways accept `{ choice, request_id? }`.
 */
export function buildApprovalResponseBody(
  choice: string,
  approval: RunApprovalRequest,
  polledRun?: Record<string, unknown> | null,
): Record<string, unknown> {
  let requestId = approval.requestId;
  let generation = approval.executionGeneration ?? null;

  if (polledRun) {
    // Older gateways name the waiting request in the run's status, without an id.
    const waitingFor = asString(asRecord(polledRun.approval)?.command);
    if (!requestId && waitingFor && waitingFor !== approval.command) throw new Error(DIFFERENT_APPROVAL);
    if (
      generation === null &&
      typeof polledRun.execution_generation === 'number' &&
      Number.isInteger(polledRun.execution_generation)
    ) {
      generation = polledRun.execution_generation;
    }
    if (!requestId && Array.isArray(polledRun.pending_controls)) {
      const waiting = polledRun.pending_controls.filter(
        (item): item is Record<string, unknown> =>
          Boolean(item && typeof item === 'object' && (item as Record<string, unknown>).kind === 'approval'),
      );
      // The id looked up must belong to the request the user read: the entry with its command,
      // or the only entry when that one names no command.
      const pending =
        waiting.find((item) => approval.command && asString(item.command) === approval.command) ??
        (waiting.length === 1 && !asString(waiting[0].command) ? waiting[0] : null);
      if (pending) {
        requestId = asString(pending.prompt_id) ?? asString(pending.request_id);
      } else if (waiting.length > 0) {
        throw new Error(DIFFERENT_APPROVAL);
      }
    }
  }

  if (requestId && generation !== null) {
    return {
      request_id: requestId,
      execution_generation: generation,
      choice,
    };
  }
  const legacy: Record<string, unknown> = { choice };
  if (requestId) {
    legacy.request_id = requestId;
  }
  return legacy;
}

/**
 * Appends streamed text to the run timeline: extends the last part when it has the
 * same kind, otherwise opens a new part. Untouched parts keep their identity.
 */
function appendToParts(
  parts: RunPart[],
  kind: 'text' | 'reasoning',
  text: string,
  nowMs: number,
  joiner = '',
): RunPart[] {
  if (!text) return parts;
  const last = parts[parts.length - 1];
  if (last && last.kind === kind) {
    const merged = { ...last, text: last.text ? `${last.text}${joiner}${text}` : text };
    if (merged.kind === 'text') merged.endAt = nowMs;
    return [...parts.slice(0, -1), merged];
  }
  if (kind === 'text') {
    return [...parts, { kind, id: `${kind}-${parts.length}`, text, at: nowMs, endAt: nowMs }];
  }
  return [...parts, { kind, id: `${kind}-${parts.length}`, text, at: nowMs }];
}

const MISSED_PART = '*Part of this reply did not reach this device. It appears when the reply is finished.*';

/** Marks the place in the timeline where events of the run were lost for good, once per gap. */
export function noteMissedPart(run: ActiveRunState, nowMs: number = Date.now()): ActiveRunState {
  const last = run.parts[run.parts.length - 1];
  if (last?.kind === 'note' && last.text === MISSED_PART) return run;
  const note: RunPart = { kind: 'note', id: `note-${run.parts.length}`, text: MISSED_PART, at: nowMs };
  return { ...run, parts: [...run.parts, note] };
}

/**
 * Whether every step of the run so far reached this window: it was followed from its start,
 * and nothing was lost on the way or left out for its size.
 */
export function sawWholeRun(run: ActiveRunState): boolean {
  return (
    !run.joined &&
    (run.liveSize ?? 0) <= LIVE_RUN_LIMIT &&
    !run.parts.some((part) => part.kind === 'note' && part.text === MISSED_PART)
  );
}

/**
 * Makes sure the final answer reported by the gateway is present in the timeline.
 * Streamed text normally already contains it; a run that streamed nothing (or was
 * resumed after a dropped stream) gets it as its last text part.
 */
export function reconcileFinalOutput(
  parts: RunPart[],
  output: string,
  nowMs: number = Date.now(),
): RunPart[] {
  const final = output.trim();
  if (!final) return parts;
  let streamed = '';
  for (const part of parts) {
    if (part.kind === 'text') streamed += part.text;
  }
  if (streamed.includes(final)) return parts;
  const last = parts[parts.length - 1];
  if (last && last.kind === 'text' && final.startsWith(last.text.trim())) {
    return [...parts.slice(0, -1), { ...last, text: output, endAt: nowMs }];
  }
  return [...parts, { kind: 'text', id: `text-${parts.length}`, text: output, at: nowMs, endAt: nowMs }];
}

/**
 * Records a steering message the user sent mid-run, in timeline order, with the chips that
 * went with it (their thumbnails only, as on a sent message).
 */
export function appendRunSteer(
  run: ActiveRunState,
  text: string,
  nowMs: number = Date.now(),
  attachments: ChatAttachment[] = [],
): ActiveRunState {
  return {
    ...run,
    steers: [...run.steers, text],
    parts: [
      ...run.parts,
      {
        kind: 'steer',
        id: `steer-${run.parts.length}`,
        text,
        at: nowMs,
        ...(attachments.length > 0 ? { attachments } : {}),
        // An open approval blocks the agent inside a tool call; it reads this when that returns.
        ...(run.pendingApproval
          ? { heldBy: run.toolCalls.filter((call) => call.status === 'running').map((call) => call.id) }
          : {}),
      },
    ],
  };
}

/**
 * Marks steers that waited behind an approval as read (mutates `next`). The gateway does not
 * announce it, so it is read from what they waited for: no approval is open, and the tool calls
 * of that moment have ended.
 */
function releaseSteers(next: ActiveRunState): void {
  if (next.pendingApproval || !next.parts.some((part) => part.kind === 'steer' && part.heldBy)) return;
  const running = new Set(next.toolCalls.filter((call) => call.status === 'running').map((call) => call.id));
  next.parts = next.parts.map((part) => {
    if (part.kind !== 'steer' || !part.heldBy) return part;
    if (!isRunTerminal(next.status) && part.heldBy.some((id) => running.has(id))) return part;
    const { heldBy: _read, ...rest } = part;
    return rest;
  });
}

const START_EVENTS = new Set(['run.started', 'message.start']);
const PAUSE_EVENTS = new Set([
  'tool.started',
  'tool.start',
  'subagent.start',
  'approval.request',
  'clarify.request',
]);
const RESUME_EVENTS = new Set([
  'tool.completed',
  'tool.complete',
  'tool.failed',
  'subagent.complete',
  'approval.responded',
  'approval.settled',
  'clarify.settled',
]);
const TOOL_EVENTS = new Set([
  'tool.started',
  'tool.start',
  'tool.completed',
  'tool.complete',
  'tool.failed',
  'subagent.start',
  'subagent.complete',
]);
const END_EVENTS = new Set([
  'run.completed',
  'run.cancelled',
  'run.failed',
  'run.interrupted',
  'message.complete',
]);

/** True while any tool, sub-agent, approval, or clarify question is still blocking the model. */
function hasOpenModelBlocker(run: ActiveRunState): boolean {
  return (
    run.pendingApproval !== null ||
    (run.pendingQuestion ?? null) !== null ||
    run.toolCalls.some((t) => t.status === 'running')
  );
}

/** Characters of answer or reasoning text an event streamed; 0 for every other event. */
function streamedTextLength(eventName: string, data: Record<string, unknown>): number {
  if (
    eventName === 'message.delta' ||
    eventName === 'assistant.delta' ||
    eventName === 'reasoning.delta'
  ) {
    return typeof data.delta === 'string' ? data.delta.length : 0;
  }
  if (eventName === 'reasoning.available') {
    return (asString(data.text) ?? asString(data.delta) ?? '').length;
  }
  return 0;
}

/** Advances generation and active model timing using the updated post-event run state. */
function advanceRunTimingFromEvent(
  prev: ActiveRunState,
  next: ActiveRunState,
  eventName: string,
  data: Record<string, unknown>,
  nowMs: number,
): RunTiming {
  const { atMs, fromGateway } = eventTime(data, nowMs);
  const isReasoningDelta = eventName === 'reasoning.delta';
  const isReasoningSummary = eventName === 'reasoning.available';
  const duplicateSummary = isReasoningSummary && prev.timing.sawReasoningDelta;

  let signal: TimingSignal = 'other';
  let chars = 0;

  if (END_EVENTS.has(eventName)) {
    signal = 'end';
  } else if (START_EVENTS.has(eventName)) {
    signal = 'start';
  } else if (PAUSE_EVENTS.has(eventName)) {
    // A malformed `clarify.request` (missing id or question) is ignored and opens no blocker.
    signal = eventName === 'clarify.request' && !next.pendingQuestion ? 'other' : 'pause';
  } else if (RESUME_EVENTS.has(eventName)) {
    // Only resume active model time once every parallel tool, sub-agent, approval, and question
    // in the current round has settled.
    signal = hasOpenModelBlocker(next) ? 'other' : 'resume';
  } else if (!duplicateSummary) {
    chars = streamedTextLength(eventName, data);
    if (chars > 0) signal = 'token';
  }

  const unstreamedOutput =
    TOOL_EVENTS.has(eventName) || (isReasoningSummary && !prev.timing.sawReasoningDelta);

  return advanceRunTiming(prev.timing, signal, atMs, chars, nowMs, {
    fromGatewayTimestamp: fromGateway,
    isReasoningDelta,
    unstreamedOutput,
    isSummaryBlock: isReasoningSummary,
  });
}

/**
 * Pure reducer applying one `iris://run-event` payload from the Rust SSE client
 * onto an `ActiveRunState`. Handles deduplication via `seq`, streaming deltas,
 * tool calls, reasoning, inline approval prompts, steers, and terminal events.
 */
export function applyRunStreamPayload(
  prev: ActiveRunState,
  payload: RunStreamPayload,
  nowMs: number = Date.now(),
): ActiveRunState {
  if (payload.runId !== prev.runId) return prev;

  if (payload.kind === 'error') {
    if (isRunTerminal(prev.status)) return prev;
    return {
      ...prev,
      error: payload.error ?? 'Stream disconnected',
      updatedAt: nowMs,
    };
  }

  if (payload.kind === 'closed') {
    return {
      ...prev,
      updatedAt: nowMs,
    };
  }

  const frame = payload.frame;
  if (!frame) return prev;

  const data = asRecord(frame.json) ?? {};
  const seq = parseSeq(frame.id, data.seq);

  // Deduplicate replayed events after a Last-Event-ID reconnect.
  if (seq !== null && prev.lastSeq !== null && seq <= prev.lastSeq) {
    return prev;
  }

  const eventName = asString(data.event) ?? frame.event ?? '';
  const next: ActiveRunState = {
    ...prev,
    lastSeq: seq ?? prev.lastSeq,
    reconnectAttempts: 0,
    updatedAt: nowMs,
  };

  applyRunEventBody(prev, next, eventName, data, nowMs);
  limitLiveRun(prev, next, nowMs);
  // An approval this event left untouched may have been passed by: the gateway sends no event
  // when its wait runs out, so the run's own progress says so.
  const open = prev.pendingApproval;
  if (next.queuedApprovals?.length) {
    next.queuedApprovals = isRunTerminal(next.status)
      ? []
      : next.queuedApprovals.filter((q) => !approvalPassedBy(q, next, eventName, data, nowMs));
  }
  if (open && next.pendingApproval === open && !isRunTerminal(next.status)) {
    const reason = approvalPassedBy(open, next, eventName, data, nowMs);
    if (reason) moveApprovalToExpired(next, open, reason, nowMs);
  }
  releaseSteers(next);
  next.timing = advanceRunTimingFromEvent(prev, next, eventName, data, nowMs);
  return next;
}

function applyRunEventBody(
  prev: ActiveRunState,
  next: ActiveRunState,
  eventName: string,
  data: Record<string, unknown>,
  nowMs: number,
): void {
  switch (eventName) {
    case 'run.queued': {
      next.status = 'queued';
      return;
    }

    case 'run.started':
    case 'message.start': {
      next.status = 'running';
      return;
    }

    case 'message.delta':
    case 'assistant.delta': {
      const delta = typeof data.delta === 'string' ? data.delta : '';
      if (next.status === 'queued') next.status = 'running';
      next.content = prev.content + delta;
      next.parts = appendToParts(prev.parts, 'text', delta, nowMs);
      return;
    }

    case 'message.interim':
    case 'assistant.commentary': {
      const text = asString(data.text);
      if (next.status === 'queued') next.status = 'running';
      if (text && !data.already_streamed) {
        next.interim = [...prev.interim, text];
        next.parts = [
          ...prev.parts,
          { kind: 'note', id: `note-${prev.parts.length}`, text, at: nowMs },
        ];
      }
      return;
    }

    case 'reasoning.delta': {
      // Reasoning that arrives in pieces continues the same block.
      const delta = typeof data.delta === 'string' ? data.delta : '';
      if (next.status === 'queued') next.status = 'running';
      if (delta) {
        next.reasoning = prev.reasoning + delta;
        next.parts = appendToParts(prev.parts, 'reasoning', delta, nowMs);
      }
      return;
    }

    case 'reasoning.available': {
      const text = asString(data.text) ?? asString(data.delta);
      if (next.status === 'queued') next.status = 'running';
      if (text) {
        next.reasoning = prev.reasoning ? `${prev.reasoning}\n${text}` : text;
        next.parts = appendToParts(prev.parts, 'reasoning', text, nowMs, '\n');
      }
      return;
    }

    case 'tool.started':
    case 'tool.start': {
      if (next.status === 'queued') next.status = 'running';
      const tool = asString(data.tool) ?? asString(data.tool_name) ?? 'tool';
      const preview = typeof data.preview === 'string' ? capDetail(data.preview) : '';
      const callId = asString(data.tool_call_id);
      const reused = callId !== null && prev.toolCalls.some((call) => call.id === callId);
      const id = callId === null || reused ? `${tool}-${prev.toolCalls.length + 1}-${nowMs}` : callId;
      next.toolCalls = [
        ...prev.toolCalls,
        {
          id,
          ...(reused ? { callId } : {}),
          tool,
          preview,
          status: 'running',
          startedAt: nowMs,
        },
      ];
      next.parts = [...prev.parts, { kind: 'tool', id, at: nowMs }];
      return;
    }

    case 'tool.completed':
    case 'tool.complete':
    case 'tool.failed': {
      const tool = asString(data.tool) ?? asString(data.tool_name) ?? 'tool';
      const callId = asString(data.tool_call_id);
      const isError = eventName === 'tool.failed' || Boolean(data.error) || Boolean(data.is_error);
      // A gateway that does not time its tools reports 0 (or nothing); the time between
      // the two events as seen here is used instead.
      const reported =
        typeof data.duration === 'number' && data.duration > 0 ? data.duration : undefined;
      const resultPreview = typeof data.preview === 'string' ? capDetail(data.preview) : undefined;

      const updated = [...prev.toolCalls];
      let idx = -1;
      if (callId) {
        idx = indexOfCall(updated, callId);
      }
      if (idx === -1) {
        for (let i = updated.length - 1; i >= 0; i -= 1) {
          if (updated[i].tool === tool && updated[i].status === 'running') {
            idx = i;
            break;
          }
        }
      }
      if (idx >= 0) {
        updated[idx] = {
          ...updated[idx],
          status: isError ? 'error' : 'completed',
          duration: reported ?? Math.max(0, (nowMs - updated[idx].startedAt) / 1000),
          resultPreview: resultPreview || updated[idx].resultPreview,
        };
      } else {
        const orphanId = callId ?? `${tool}-${updated.length + 1}`;
        next.parts = [...prev.parts, { kind: 'tool', id: orphanId, at: nowMs }];
        updated.push({
          id: orphanId,
          tool,
          preview: '',
          resultPreview,
          status: isError ? 'error' : 'completed',
          duration: reported,
          startedAt: nowMs,
        });
      }
      next.toolCalls = updated;
      return;
    }

    case 'subagent.start': {
      if (next.status === 'queued') next.status = 'running';
      const subId = asString(data.subagent_id) ?? asString(data.delegation_id) ?? `sub-${nowMs}`;
      const goal = capDetail(asString(data.goal) ?? asString(data.preview) ?? 'Subagent task');
      if (prev.toolCalls.some((call) => call.id === subId)) {
        // The same worker goes on (a follow-up): its line is there already.
        next.toolCalls = prev.toolCalls.map((call) =>
          call.id === subId ? { ...call, preview: goal, status: 'running' } : call,
        );
        return;
      }
      next.toolCalls = [
        ...prev.toolCalls,
        {
          id: subId,
          tool: 'subagent',
          preview: goal,
          status: 'running',
          startedAt: nowMs,
        },
      ];
      next.parts = [...prev.parts, { kind: 'tool', id: subId, at: nowMs }];
      return;
    }

    case 'subagent.complete': {
      const subId = asString(data.subagent_id) ?? asString(data.delegation_id);
      const summary = capDetail(asString(data.summary) ?? asString(data.preview) ?? '');
      const duration = typeof data.duration_seconds === 'number' ? data.duration_seconds : undefined;
      const isError = asString(data.status) === 'failed' || asString(data.status) === 'error';
      if (!subId) return;
      const updated = [...prev.toolCalls];
      const idx = updated.findIndex((t) => t.id === subId);
      if (idx >= 0) {
        updated[idx] = {
          ...updated[idx],
          status: isError ? 'error' : 'completed',
          duration,
          resultPreview: summary || updated[idx].resultPreview,
        };
      }
      next.toolCalls = updated;
      return;
    }

    case 'approval.request': {
      next.status = 'waiting_for_approval';
      const request = parseApproval(prev.runId, data, nowMs, prev.toolCalls);
      // Read now: what the agent writes later is not why it asked.
      addApproval(next, { ...request, agentSaid: agentWordsBefore(prev, request.gatedToolCallIds ?? []) });
      // A newer request replaces the notice of one that expired.
      next.expiredApproval = null;
      return;
    }

    case 'approval.responded':
    case 'approval.settled': {
      // An answer for a request Iris already called expired means it was answered in time
      // after all; an answer that names no request settles whatever was shown, unless it
      // confirms the answer that already closed its card here.
      const settled = asString(data.request_id) ?? asString(data.prompt_id);
      const openId = prev.pendingApproval?.requestId;
      if (settled && prev.queuedApprovals?.some((q) => q.requestId === settled)) {
        next.queuedApprovals = prev.queuedApprovals.filter((q) => q.requestId !== settled);
      } else if (settled ? !openId || openId === settled : !prev.answerUnconfirmed) {
        closeOpenApproval(next);
      }
      next.answerUnconfirmed = false;
      next.status = next.pendingApproval ? 'waiting_for_approval' : 'running';
      if (prev.expiredApproval && (!settled || prev.expiredApproval.requestId === settled)) {
        next.expiredApproval = null;
      }
      return;
    }

    case 'clarify.request': {
      if (next.status === 'queued') next.status = 'running';
      next.pendingQuestion = parseQuestion(prev.runId, data, nowMs) ?? prev.pendingQuestion ?? null;
      return;
    }

    case 'clarify.settled': {
      const settled = asString(data.request_id);
      if (!settled || prev.pendingQuestion?.requestId === settled) next.pendingQuestion = null;
      return;
    }

    case 'run.steered': {
      next.status = next.pendingApproval ? 'waiting_for_approval' : 'running';
      return;
    }

    case 'model.route': {
      const action = asString(data.action);
      const route = asString(data.route);
      const to = asRecord(data.to);
      const model = asString(to?.model) ?? asString(data.active_model);
      const provider = asString(to?.provider) ?? asString(data.active_provider);
      const effort = asString(to?.reasoning_effort) ?? asString(data.active_effort);
      const reason = asString(data.reason);
      if (action === 'restored' || action === 'failed_open' || data.temporary === false) {
        next.activeRoute = null;
        return;
      }
      if (model) {
        const entry: RunModelRoute = { route, action, model, provider, effort, reason };
        next.activeRoute = entry;
        const prior = prev.usedRoutes ?? [];
        const duplicate = prior.some(
          (r) =>
            r.route === entry.route &&
            r.model.toLowerCase() === entry.model.toLowerCase() &&
            (r.provider ?? '').toLowerCase() === (entry.provider ?? '').toLowerCase() &&
            (r.effort ?? null) === (entry.effort ?? null),
        );
        next.usedRoutes = duplicate ? prior : [...prior, entry];
      }
      return;
    }

    case 'message.complete': {
      const outcome = asString(data.status) ?? 'completed';
      next.endedAt = nowMs;
      next.pendingApproval = null;
      next.pendingQuestion = null;
      next.activeRoute = null;
      next.pendingSteer = asString(data.pending_steer) ?? prev.pendingSteer;
      if (data.persisted === true) next.persisted = true;
      if (outcome === 'cancelled') {
        next.status = 'cancelled';
        return;
      }
      if (outcome === 'failed' || outcome === 'error' || outcome === 'interrupted') {
        next.status = outcome === 'interrupted' ? 'interrupted' : 'failed';
        next.error =
          asString(data.error) ??
          asString(data.text) ??
          asString(data.content) ??
          asString(data.turn_exit_reason) ??
          (outcome === 'interrupted' ? 'Run interrupted by gateway restart.' : 'Run failed.');
        return;
      }
      next.status = 'completed';
      const finalOutput =
        typeof data.output === 'string' && data.output.length > 0
          ? data.output
          : (asString(data.text) ?? asString(data.content) ?? asString(data.warning));
      if (finalOutput && (!prev.content || finalOutput.length >= prev.content.length)) {
        next.content = finalOutput;
      }
      if (finalOutput) next.parts = reconcileFinalOutput(prev.parts, finalOutput, nowMs);
      const usage = parseUsage(data.usage);
      if (usage) next.usage = usage;
      const runtime = asRecord(data.runtime);
      if (runtime) {
        next.servedModel = asString(runtime.model) ?? prev.servedModel;
        next.servedProvider = asString(runtime.provider) ?? prev.servedProvider;
        const requested = asRecord(runtime.requested);
        next.requestedModel = asString(requested?.model) ?? prev.requestedModel ?? null;
        next.requestedProvider = asString(requested?.provider) ?? prev.requestedProvider ?? null;
      }
      next.error = null;
      return;
    }

    case 'run.completed': {
      next.status = 'completed';
      next.endedAt = nowMs;
      next.pendingApproval = null;
      next.pendingQuestion = null;
      next.activeRoute = null;
      const finalOutput = typeof data.output === 'string' ? data.output : null;
      if (finalOutput && (!prev.content || finalOutput.length >= prev.content.length)) {
        next.content = finalOutput;
      }
      if (finalOutput) next.parts = reconcileFinalOutput(prev.parts, finalOutput, nowMs);
      const usage = parseUsage(data.usage);
      if (usage) next.usage = usage;
      const runtime = asRecord(data.runtime);
      if (runtime) {
        next.servedModel = asString(runtime.model) ?? prev.servedModel;
        next.servedProvider = asString(runtime.provider) ?? prev.servedProvider;
        const requested = asRecord(runtime.requested);
        next.requestedModel = asString(requested?.model) ?? prev.requestedModel ?? null;
        next.requestedProvider = asString(requested?.provider) ?? prev.requestedProvider ?? null;
      }
      next.pendingSteer = asString(data.pending_steer) ?? prev.pendingSteer;
      next.error = null;
      return;
    }

    case 'run.cancelled': {
      next.status = 'cancelled';
      next.endedAt = nowMs;
      next.pendingApproval = null;
      next.pendingQuestion = null;
      next.activeRoute = null;
      next.pendingSteer = asString(data.pending_steer) ?? prev.pendingSteer;
      return;
    }

    case 'run.failed':
    case 'run.interrupted': {
      next.status = eventName === 'run.interrupted' ? 'interrupted' : 'failed';
      next.endedAt = nowMs;
      next.pendingApproval = null;
      next.pendingQuestion = null;
      next.activeRoute = null;
      next.error =
        asString(data.error) ??
        asString(data.turn_exit_reason) ??
        (eventName === 'run.interrupted' ? 'Run interrupted by gateway restart.' : 'Run failed.');
      next.pendingSteer = asString(data.pending_steer) ?? prev.pendingSteer;
      return;
    }

    default:
      return;
  }
}

/**
 * Reconciles a polled `GET /v1/runs/{runId}` snapshot onto `ActiveRunState`
 * (used after SSE drops or gateway restarts so runs never get stuck in 'running').
 */
export function applyPolledRunStatus(
  prev: ActiveRunState,
  polled: Record<string, unknown>,
  nowMs: number = Date.now(),
): ActiveRunState {
  const rawStatus = asString(polled.status);
  if (!rawStatus) return prev;

  const validStatuses = new Set<ActiveRunStatus>([
    'queued',
    'running',
    'waiting_for_approval',
    'completed',
    'cancelled',
    'failed',
    'interrupted',
  ]);
  const status: ActiveRunStatus = validStatuses.has(rawStatus as ActiveRunStatus)
    ? (rawStatus as ActiveRunStatus)
    : prev.status;

  const next: ActiveRunState = {
    ...prev,
    status,
    updatedAt: nowMs,
    // The stream did not deliver the end of this run, so its last stretch is closed where
    // the stream stopped.
    timing:
      isRunTerminal(status) && !isRunTerminal(prev.status)
        ? endRunTimingWithoutStream(prev.timing)
        : prev.timing,
  };
  if (isRunTerminal(status) && !isRunTerminal(prev.status)) next.endedAt = nowMs;
  if (isRunTerminal(status)) next.pendingQuestion = null;

  if (typeof polled.output === 'string' && polled.output.length > 0) {
    next.content = polled.output;
    if (isRunTerminal(status)) {
      next.parts = reconcileFinalOutput(prev.parts, polled.output, nowMs);
    }
    limitLiveRun(prev, next, nowMs);
  }
  const usage = parseUsage(polled.usage);
  if (usage) next.usage = usage;

  const runtime = asRecord(polled.runtime);
  if (runtime) {
    next.servedModel = asString(runtime.model) ?? prev.servedModel;
    next.servedProvider = asString(runtime.provider) ?? prev.servedProvider;
    const requested = asRecord(runtime.requested);
    next.requestedModel = asString(requested?.model) ?? prev.requestedModel ?? null;
    next.requestedProvider = asString(requested?.provider) ?? prev.requestedProvider ?? null;
  }

  if (status === 'waiting_for_approval') {
    const approval = asRecord(polled.approval);
    const request =
      approval &&
      keepApprovalClock(prev.pendingApproval, parseApproval(prev.runId, approval, nowMs, prev.toolCalls));
    if (request?.requestId && request.requestId === prev.expiredApproval?.requestId) {
      // The gateway's status lags behind: this request already stopped waiting.
      if (!next.pendingApproval) next.status = 'running';
    } else if (request && !(prev.pendingApproval && isReadAgain(prev.pendingApproval, request))) {
      addApproval(next, request);
    }
    const open = next.pendingApproval;
    if (open && isApprovalPastDeadline(open, nowMs)) {
      moveApprovalToExpired(next, open, 'timeout', nowMs);
    }
  } else {
    next.pendingApproval = null;
    next.queuedApprovals = [];
  }

  if (status === 'failed' || status === 'interrupted') {
    next.error = asString(polled.error) ?? prev.error ?? 'Run failed.';
  } else if (status === 'completed') {
    next.error = null;
  }

  if (polled.persisted === true) {
    next.persisted = true;
  }

  next.pendingSteer = asString(polled.pending_steer) ?? prev.pendingSteer;
  releaseSteers(next);
  return next;
}
