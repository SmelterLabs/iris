// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunApprovalRequest } from '../types';
import ApprovalCard from './ApprovalCard.svelte';

const mounted: Array<ReturnType<typeof mount>> = [];
const NOW = 5_000_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  while (mounted.length > 0) unmount(mounted.pop()!);
  document.body.innerHTML = '';
  vi.useRealTimers();
});

function approval(extra: Partial<RunApprovalRequest> = {}): RunApprovalRequest {
  return {
    runId: 'run-1',
    requestId: 'req-1',
    executionGeneration: 3,
    tool: 'terminal',
    command: 'rm -rf build',
    description: 'Removes the build folder',
    reason: null,
    choices: ['once', 'session', 'always', 'deny'],
    timeoutSeconds: 300,
    requestedAt: NOW - 48_000,
    expiresAt: NOW + 252_000,
    exactStart: true,
    expired: null,
    ...extra,
  };
}

function render(props: Partial<{ approval: RunApprovalRequest; submitting: boolean }> = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const onRespond = vi.fn(async () => {});
  const onExpire = vi.fn();
  const onDismiss = vi.fn();
  mounted.push(
    mount(ApprovalCard, {
      target,
      props: {
        approval: props.approval ?? approval(),
        submitting: props.submitting ?? false,
        onRespond,
        onExpire,
        onDismiss,
      },
    }),
  );
  flushSync();
  return { target, onRespond, onExpire, onDismiss };
}

function buttons(target: HTMLElement): string[] {
  return [...target.querySelectorAll('button')].map((b) => b.textContent?.trim() ?? '');
}

describe('ApprovalCard', () => {
  it('shows the answer buttons and a countdown while active', () => {
    const { target } = render();
    expect(target.querySelector('[data-approval-state]')?.getAttribute('data-approval-state')).toBe('active');
    expect(target.querySelector('[data-approval-countdown]')?.textContent?.trim()).toBe('4:12 left');
    expect(buttons(target)).toEqual(['Copy', 'Deny', 'Always Allow', 'Allow Session', 'Approve Once']);

    vi.advanceTimersByTime(2000);
    flushSync();
    expect(target.querySelector('[data-approval-countdown]')?.textContent?.trim()).toBe('4:10 left');
  });

  it('shows no countdown when the start of the wait is not known exactly', () => {
    const { target } = render({ approval: approval({ exactStart: false }) });
    expect(target.querySelector('[data-approval-countdown]')).toBeNull();
  });

  it('turns expired when the deadline passes, offers only Dismiss and reports it once', () => {
    const { target, onExpire, onDismiss, onRespond } = render({
      approval: approval({ expiresAt: NOW + 1500 }),
    });
    vi.advanceTimersByTime(2000);
    flushSync();
    expect(target.querySelector('[data-approval-state]')?.getAttribute('data-approval-state')).toBe('expired');
    expect(target.querySelector('[data-approval-title]')?.textContent?.trim()).toBe('Approval expired');
    expect(target.querySelector('[data-approval-expired-detail]')?.textContent).toBe(
      'Timed out after 5m. The agent continued without running this action.',
    );
    expect(buttons(target)).toEqual(['Copy', 'Dismiss']);
    expect(onExpire).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5000);
    flushSync();
    expect(onExpire).toHaveBeenCalledTimes(1);

    const dismiss = [...target.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Dismiss')!;
    dismiss.click();
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onRespond).not.toHaveBeenCalled();
  });

  it('does not expire by the clock while an answer is being sent', () => {
    const { target, onExpire } = render({
      approval: approval({ expiresAt: NOW + 1500 }),
      submitting: true,
    });
    vi.advanceTimersByTime(3000);
    flushSync();
    expect(target.querySelector('[data-approval-state]')?.getAttribute('data-approval-state')).toBe('active');
    expect(onExpire).not.toHaveBeenCalled();
  });

  it('renders an approval the run marked expired with only Dismiss', () => {
    const { target, onExpire } = render({
      approval: approval({ expired: { reason: 'not_pending', at: NOW } }),
    });
    expect(target.querySelector('[data-approval-state]')?.getAttribute('data-approval-state')).toBe('expired');
    expect(target.querySelector('[data-approval-countdown]')).toBeNull();
    expect(buttons(target)).toEqual(['Copy', 'Dismiss']);
    expect(target.textContent).toContain('already expired or was answered elsewhere');
    expect(onExpire).not.toHaveBeenCalled();
  });
});
