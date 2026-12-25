import type { RunApprovalExpiry, RunApprovalRequest } from './types';

/**
 * How long a card that was just drawn takes no answer, so that a click or the second half of a
 * double click meant for what was there before does not answer it. Shorter than reading it takes.
 */
export const CARD_GUARD_MS = 700;

/**
 * How close to its deadline an approval may be when the agent moves on and still be called
 * timed out rather than answered elsewhere: the gateway and Iris start their clocks a moment apart.
 */
export const APPROVAL_EXPIRY_GRACE_MS = 5000;

/** The deadline of an approval in local milliseconds, or null when the gateway did not say. */
export function approvalDeadline(approval: RunApprovalRequest): number | null {
  return typeof approval.expiresAt === 'number' && Number.isFinite(approval.expiresAt)
    ? approval.expiresAt
    : null;
}

/** True once the approval's deadline has passed by the local clock. */
export function isApprovalPastDeadline(approval: RunApprovalRequest, nowMs: number): boolean {
  const deadline = approvalDeadline(approval);
  return deadline !== null && nowMs >= deadline;
}

/**
 * Why the agent stopped waiting, when it moved on at `nowMs`: a move close to (or past) the
 * deadline is the timeout; an earlier one means the request was settled some other way.
 */
export function movedOnReason(
  approval: RunApprovalRequest,
  nowMs: number,
): RunApprovalExpiry['reason'] {
  const deadline = approvalDeadline(approval);
  return deadline !== null && nowMs >= deadline - APPROVAL_EXPIRY_GRACE_MS ? 'timeout' : 'moved_on';
}

/** Whether the card shows a countdown: only when the start of the wait is known exactly. */
export function showsCountdown(approval: RunApprovalRequest): boolean {
  return approval.exactStart !== false && approvalDeadline(approval) !== null;
}

/** "45s", "5m", "1m 30s", "1h", "1h 15m". */
export function formatWaitWindow(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return `${total}s`;
  if (total < 3600) {
    const m = Math.floor(total / 60);
    const s = total % 60;
    return s === 0 ? `${m}m` : `${m}m ${s}s`;
  }
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

/** "4:12 left", "0:07 left", "1:02:03 left". */
export function formatTimeLeft(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss} left` : `${m}:${ss} left`;
}

/** Heading and explanation of a card that no longer takes an answer. */
export function expiredApprovalCopy(
  approval: RunApprovalRequest,
  expiry: RunApprovalExpiry,
): { title: string; detail: string } {
  const window =
    typeof approval.timeoutSeconds === 'number' && approval.timeoutSeconds > 0
      ? formatWaitWindow(approval.timeoutSeconds)
      : null;
  switch (expiry.reason) {
    case 'timeout':
      return {
        title: 'Approval expired',
        detail: window
          ? `Timed out after ${window}. The agent continued without running this action.`
          : 'The wait for an answer ran out. The agent continued without running this action.',
      };
    case 'moved_on':
      return {
        title: 'No longer waiting',
        detail:
          'The agent moved on before an answer arrived here. It may have been answered in another app.',
      };
    case 'not_pending':
    default:
      return {
        title: 'Approval expired',
        detail:
          'This approval request already expired or was answered elsewhere. Your choice was not applied.',
      };
  }
}
