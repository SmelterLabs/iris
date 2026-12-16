// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RestartResumeNotice } from '../restartResume';
import RestartResumeToast from './RestartResumeToast.svelte';

const mounted: Array<ReturnType<typeof mount>> = [];

afterEach(() => {
  while (mounted.length > 0) unmount(mounted.pop()!);
  document.body.innerHTML = '';
});

function renderToast(
  notice: RestartResumeNotice | null,
  handlers: {
    onDismiss?: () => void;
    onOpenSession?: (target: { agentId: string; sessionId: string }) => void;
  } = {},
) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const onDismiss = handlers.onDismiss ?? vi.fn();
  const onOpenSession = handlers.onOpenSession ?? vi.fn();
  mounted.push(
    mount(RestartResumeToast, {
      target,
      props: { notice, onDismiss, onOpenSession },
    }),
  );
  flushSync();
  return { target, onDismiss, onOpenSession };
}

describe('RestartResumeToast', () => {
  it('renders nothing when notice is null', () => {
    const { target } = renderToast(null);
    expect(target.querySelector('[data-testid="restart-resume-toast"]')).toBeNull();
  });

  it('renders resumed notice copy and dismisses cleanly', () => {
    const { target, onDismiss } = renderToast({
      restartId: 'r-1',
      tone: 'info',
      headline: 'Resumed 2 sessions after restart',
      detail: null,
      waitingSessions: [],
    });
    const toast = target.querySelector('[role="status"]');
    expect(toast).not.toBeNull();
    expect(toast?.textContent).toContain('Resumed 2 sessions after restart');
    expect(target.querySelector('button[aria-label="Dismiss restart resume notice"]')).not.toBeNull();

    target.querySelector<HTMLButtonElement>('button[aria-label="Dismiss restart resume notice"]')!.click();
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('surfaces approval-paused detail and lets the user jump to the waiting chat', () => {
    const { target, onOpenSession } = renderToast({
      restartId: 'r-2',
      tone: 'warn',
      headline: 'Resumed 1 session after restart',
      detail: '1 session was paused because it is waiting for approval or your answer.',
      waitingSessions: [{ agentId: 'agent-beta', sessionId: 'sess-approval-1' }],
    });

    expect(target.textContent).toContain('Resumed 1 session after restart');
    expect(target.textContent).toContain(
      '1 session was paused because it is waiting for approval or your answer.',
    );

    const openBtn = Array.from(target.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Open waiting chat',
    );
    expect(openBtn).toBeDefined();
    openBtn!.click();

    expect(onOpenSession).toHaveBeenCalledWith({
      agentId: 'agent-beta',
      sessionId: 'sess-approval-1',
    });
  });
});
