import { describe, expect, it } from 'vitest';
import {
  ApprovalAnswerLog,
  applyApprovalAnswer,
  applyPolledRunStatus,
  applyRunStreamPayload,
  createInitialRunState,
  dismissExpiredApproval,
  expireRunApproval,
  isAlreadyResolvedResponse,
  isApprovalAlreadySettled,
} from './runs';
import {
  expiredApprovalCopy,
  formatTimeLeft,
  formatWaitWindow,
  movedOnReason,
  showsCountdown,
} from './approvalExpiry';
import type { ActiveRunState, RunStreamPayload } from './types';

let seq = 0;

function frame(runId: string, body: Record<string, unknown>): RunStreamPayload {
  seq += 1;
  return {
    agentId: 'agent-alpha',
    runId,
    kind: 'frame',
    frame: { event: null, id: String(seq), data: JSON.stringify(body), json: { ...body, seq } },
    error: null,
  };
}

const T0 = 1_000_000;

function newRun(): ActiveRunState {
  seq = 0;
  return createInitialRunState({
    runId: 'run-1',
    agentId: 'agent-alpha',
    sessionId: 'sess-1',
    userText: 'Tidy the build folder',
    nowMs: T0,
  });
}

function step(run: ActiveRunState, body: Record<string, unknown>, at: number): ActiveRunState {
  return applyRunStreamPayload(run, frame(run.runId, body), at);
}

/** A run that started `terminal` (call-1) and asks to approve it with a 300 s window. */
function waitingRun(extra: Record<string, unknown> = {}): ActiveRunState {
  let run = newRun();
  run = step(run, { event: 'run.started' }, T0 + 10);
  run = step(run, { event: 'tool.started', tool: 'terminal', tool_call_id: 'call-1', preview: 'rm -rf build' }, T0 + 20);
  run = step(
    run,
    { event: 'approval.request', request_id: 'req-1', command: 'rm -rf build', timeout_s: 300, ...extra },
    T0 + 30,
  );
  return run;
}

describe('approval deadline from timeout_s', () => {
  it('reads timeout_s into a deadline counted from when the request was seen', () => {
    const run = waitingRun();
    expect(run.status).toBe('waiting_for_approval');
    expect(run.pendingApproval).toMatchObject({
      requestId: 'req-1',
      timeoutSeconds: 300,
      requestedAt: T0 + 30,
      expiresAt: T0 + 30 + 300_000,
      exactStart: true,
      gatedToolCallIds: ['call-1'],
      expired: null,
    });
    expect(showsCountdown(run.pendingApproval!)).toBe(true);
  });

  it('has no deadline or countdown when the gateway sends no timeout', () => {
    let run = newRun();
    run = step(run, { event: 'approval.request', request_id: 'req-1', command: 'ls' }, T0 + 5);
    expect(run.pendingApproval?.timeoutSeconds).toBeNull();
    expect(run.pendingApproval?.expiresAt).toBeNull();
    expect(showsCountdown(run.pendingApproval!)).toBe(false);
  });

  it('prefers the tool call the gateway names over the calls that happen to be running', () => {
    let run = newRun();
    run = step(run, { event: 'tool.started', tool: 'read_file', tool_call_id: 'call-a' }, T0 + 10);
    run = step(run, { event: 'tool.started', tool: 'terminal', tool_call_id: 'call-b' }, T0 + 11);
    run = step(run, { event: 'approval.request', request_id: 'req-1', tool_call_id: 'call-b' }, T0 + 12);
    expect(run.pendingApproval?.gatedToolCallIds).toEqual(['call-b']);
  });
});

describe('approval expiry by clock', () => {
  it('expires on the next event once the deadline has passed', () => {
    let run = waitingRun();
    run = step(run, { event: 'reasoning.available', text: '' }, T0 + 30 + 300_000);
    expect(run.pendingApproval).toBeNull();
    expect(run.expiredApproval?.expired).toEqual({ reason: 'timeout', at: T0 + 30 + 300_000 });
    expect(run.status).toBe('running');
  });

  it('expires when the deadline passes on screen (expireRunApproval)', () => {
    const run = waitingRun();
    const next = expireRunApproval(run, run.pendingApproval!, 'timeout', T0 + 400_000);
    expect(next.pendingApproval).toBeNull();
    expect(next.status).toBe('running');
    expect(next.expiredApproval?.requestId).toBe('req-1');
    expect(next.expiredApproval?.expired?.reason).toBe('timeout');
  });

  it('leaves a different, newer approval alone', () => {
    const run = waitingRun();
    const older = { ...run.pendingApproval!, requestId: 'req-0' };
    expect(expireRunApproval(run, older, 'timeout', T0 + 400_000)).toBe(run);
  });

  it('expires a polled waiting status whose deadline has passed and keeps the first clock', () => {
    const run = waitingRun();
    const polledEarly = applyPolledRunStatus(
      run,
      { status: 'waiting_for_approval', approval: { request_id: 'req-1', timeout_s: 300 } },
      T0 + 60_000,
    );
    expect(polledEarly.pendingApproval?.expiresAt).toBe(T0 + 30 + 300_000);
    const polledLate = applyPolledRunStatus(
      polledEarly,
      { status: 'waiting_for_approval', approval: { request_id: 'req-1', timeout_s: 300 } },
      T0 + 301_000,
    );
    expect(polledLate.pendingApproval).toBeNull();
    expect(polledLate.status).toBe('running');
    expect(polledLate.expiredApproval?.expired?.reason).toBe('timeout');
  });

  it('does not bring back an expired request from a lagging polled status', () => {
    const expired = expireRunApproval(waitingRun(), waitingRun().pendingApproval!, 'timeout', T0 + 301_000);
    const polled = applyPolledRunStatus(
      expired,
      { status: 'waiting_for_approval', approval: { request_id: 'req-1', timeout_s: 300 } },
      T0 + 302_000,
    );
    expect(polled.pendingApproval).toBeNull();
    expect(polled.status).toBe('running');
  });
});

describe('approval expiry when the run moves past it', () => {
  it('expires when the gated tool call fails and the agent goes on', () => {
    let run = waitingRun();
    const at = T0 + 30 + 300_500;
    run = step(run, { event: 'tool.failed', tool: 'terminal', tool_call_id: 'call-1', preview: 'BLOCKED' }, at);
    expect(run.pendingApproval).toBeNull();
    expect(run.status).toBe('running');
    expect(run.expiredApproval?.expired).toEqual({ reason: 'timeout', at });
    run = step(run, { event: 'assistant.delta', delta: 'The cleanup was not approved, so ' }, at + 100);
    expect(run.expiredApproval?.requestId).toBe('req-1');
  });

  it('expires when the gated tool call completes', () => {
    let run = waitingRun();
    run = step(run, { event: 'tool.complete', tool: 'terminal', tool_call_id: 'call-1' }, T0 + 300_100);
    expect(run.pendingApproval).toBeNull();
    expect(run.expiredApproval?.expired?.reason).toBe('timeout');
  });

  it('expires when the model streams text again after the request', () => {
    let run = newRun();
    run = step(run, { event: 'approval.request', request_id: 'req-1', timeout_s: 300 }, T0 + 5);
    run = step(run, { event: 'assistant.delta', delta: 'Moving on.' }, T0 + 300_010);
    expect(run.pendingApproval).toBeNull();
    expect(run.expiredApproval?.expired?.reason).toBe('timeout');
  });

  it('calls an early move-on "moved_on", not a timeout', () => {
    let run = waitingRun();
    run = step(run, { event: 'tool.complete', tool: 'terminal', tool_call_id: 'call-1' }, T0 + 60_000);
    expect(run.expiredApproval?.expired?.reason).toBe('moved_on');
    expect(movedOnReason(run.expiredApproval!, T0 + 60_000)).toBe('moved_on');
  });

  it('does not expire on an unrelated parallel tool.start', () => {
    let run = waitingRun();
    run = step(run, { event: 'tool.started', tool: 'read_file', tool_call_id: 'call-2' }, T0 + 1000);
    expect(run.pendingApproval?.requestId).toBe('req-1');
    expect(run.status).toBe('waiting_for_approval');
    run = step(run, { event: 'tool.complete', tool: 'read_file', tool_call_id: 'call-2' }, T0 + 2000);
    expect(run.pendingApproval?.requestId).toBe('req-1');
    expect(run.status).toBe('waiting_for_approval');
  });

  it('waits for every call that may be gated when the gateway does not name one', () => {
    let run = newRun();
    run = step(run, { event: 'tool.started', tool: 'read_file', tool_call_id: 'call-a' }, T0 + 10);
    run = step(run, { event: 'tool.started', tool: 'terminal', tool_call_id: 'call-b' }, T0 + 11);
    run = step(run, { event: 'approval.request', request_id: 'req-1', timeout_s: 300 }, T0 + 12);
    expect(run.pendingApproval?.gatedToolCallIds).toEqual(['call-a', 'call-b']);
    run = step(run, { event: 'tool.complete', tool: 'read_file', tool_call_id: 'call-a' }, T0 + 500);
    expect(run.status).toBe('waiting_for_approval');
    // Before the deadline by the local clock, but within the start-up skew of the gateway's.
    run = step(run, { event: 'tool.failed', tool: 'terminal', tool_call_id: 'call-b' }, T0 + 298_000);
    expect(run.status).toBe('running');
    expect(run.expiredApproval?.expired?.reason).toBe('timeout');
  });

  it('keeps an approval answered through the stream out of the expired slot', () => {
    let run = waitingRun();
    run = step(run, { event: 'approval.responded', choice: 'once', request_id: 'req-1' }, T0 + 1000);
    run = step(run, { event: 'tool.complete', tool: 'terminal', tool_call_id: 'call-1' }, T0 + 2000);
    expect(run.expiredApproval ?? null).toBeNull();
  });

  it('a new request replaces the notice of an expired one', () => {
    let run = waitingRun();
    run = step(run, { event: 'tool.failed', tool: 'terminal', tool_call_id: 'call-1' }, T0 + 300_100);
    expect(run.expiredApproval).not.toBeNull();
    run = step(run, { event: 'approval.request', request_id: 'req-2', timeout_s: 300 }, T0 + 300_200);
    expect(run.expiredApproval).toBeNull();
    expect(run.pendingApproval?.requestId).toBe('req-2');
  });

  it('dismissing removes the notice', () => {
    let run = waitingRun();
    run = step(run, { event: 'tool.failed', tool: 'terminal', tool_call_id: 'call-1' }, T0 + 300_100);
    expect(dismissExpiredApproval(run).expiredApproval).toBeNull();
  });
});

describe('answering an approval that may have expired', () => {
  it('a refusal after this window already answered (double click) clears the card silently', () => {
    const log = new ApprovalAnswerLog();
    const run = waitingRun();
    expect(log.markSent('agent-alpha', 'run-1', 'req-1')).toBe(false);
    expect(log.markSent('agent-alpha', 'run-1', 'req-1')).toBe(true);
    const next = applyApprovalAnswer(run, run.pendingApproval!, { refused: true, answeredBefore: true }, T0 + 5000);
    expect(next.pendingApproval).toBeNull();
    expect(next.expiredApproval ?? null).toBeNull();
    expect(next.status).toBe('running');
  });

  it('a refusal of the first answer turns the card into an expired notice', () => {
    const run = waitingRun();
    const next = applyApprovalAnswer(run, run.pendingApproval!, { refused: true, answeredBefore: false }, T0 + 5000);
    expect(next.pendingApproval).toBeNull();
    expect(next.status).toBe('running');
    expect(next.expiredApproval?.expired).toEqual({ reason: 'not_pending', at: T0 + 5000 });
  });

  it('an accepted answer just clears the card', () => {
    const run = waitingRun();
    const next = applyApprovalAnswer(run, run.pendingApproval!, { refused: false, answeredBefore: false }, T0 + 5000);
    expect(next.pendingApproval).toBeNull();
    expect(next.expiredApproval ?? null).toBeNull();
  });

  it('an answer accepted after the deadline passed in flight removes the expired notice', () => {
    const run = waitingRun();
    const answered = run.pendingApproval!;
    const expired = expireRunApproval(run, answered, 'timeout', T0 + 300_100);
    expect(expired.expiredApproval?.requestId).toBe('req-1');
    const next = applyApprovalAnswer(expired, answered, { refused: false, answeredBefore: false }, T0 + 300_200);
    expect(next.expiredApproval).toBeNull();
    expect(next.pendingApproval).toBeNull();
  });

  it('a stream answer for a request already called expired removes the notice', () => {
    let run = waitingRun();
    run = expireRunApproval(run, run.pendingApproval!, 'timeout', T0 + 300_100);
    run = step(run, { event: 'approval.responded', choice: 'once', request_id: 'req-1' }, T0 + 300_200);
    expect(run.expiredApproval).toBeNull();
  });

  it('a stream answer for another request leaves the notice', () => {
    let run = waitingRun();
    run = expireRunApproval(run, run.pendingApproval!, 'timeout', T0 + 300_100);
    run = step(run, { event: 'approval.settled', request_id: 'req-9' }, T0 + 300_200);
    expect(run.expiredApproval?.requestId).toBe('req-1');
  });

  it('a first answer that failed for another reason does not count as sent', () => {
    const log = new ApprovalAnswerLog();
    expect(log.markSent('agent-alpha', 'run-1', 'req-1')).toBe(false);
    log.forget('agent-alpha', 'run-1', 'req-1');
    expect(log.markSent('agent-alpha', 'run-1', 'req-1')).toBe(false);
  });

  it('recognises every way a gateway says nothing is waiting', () => {
    expect(isApprovalAlreadySettled(new Error('HTTP 409: approval_not_pending'))).toBe(true);
    expect(isApprovalAlreadySettled(new Error('HTTP 409: approval_not_active'))).toBe(true);
    expect(isApprovalAlreadySettled(new Error('already_resolved'))).toBe(true);
    expect(isApprovalAlreadySettled(new Error('Approval is no longer pending.'))).toBe(true);
    expect(isApprovalAlreadySettled(new Error('HTTP 500: boom'))).toBe(false);
    expect(isAlreadyResolvedResponse({ status: 'already_resolved', prompt_id: 'req-1' })).toBe(true);
    expect(isAlreadyResolvedResponse({ status: 'resolved', prompt_id: 'req-1' })).toBe(false);
    expect(isAlreadyResolvedResponse(null)).toBe(false);
  });
});

describe('approval expiry wording', () => {
  it('formats the wait window and the time left', () => {
    expect(formatWaitWindow(45)).toBe('45s');
    expect(formatWaitWindow(300)).toBe('5m');
    expect(formatWaitWindow(90)).toBe('1m 30s');
    expect(formatWaitWindow(3600)).toBe('1h');
    expect(formatTimeLeft(252_000)).toBe('4:12 left');
    expect(formatTimeLeft(6_200)).toBe('0:07 left');
    expect(formatTimeLeft(-50)).toBe('0:00 left');
  });

  it('says what happened for each reason', () => {
    const approval = waitingRun().pendingApproval!;
    expect(expiredApprovalCopy(approval, { reason: 'timeout', at: 0 })).toEqual({
      title: 'Approval expired',
      detail: 'Timed out after 5m. The agent continued without running this action.',
    });
    expect(expiredApprovalCopy(approval, { reason: 'moved_on', at: 0 }).title).toBe('No longer waiting');
    expect(expiredApprovalCopy(approval, { reason: 'not_pending', at: 0 }).detail).toContain('already expired');
  });
});
