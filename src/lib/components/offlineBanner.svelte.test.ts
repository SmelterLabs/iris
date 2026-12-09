// @vitest-environment jsdom
/**
 * The sidebar's offline banner: its Retry button shows the attempt while it runs, cannot be
 * clicked twice, and becomes usable again however the attempt ends.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentFetchError } from '../types';
import OfflineBanner, { MIN_RETRYING_MS } from './OfflineBanner.svelte';

const OFFLINE: AgentFetchError[] = [
  { hostId: 'host-local', agentId: 'agent-alpha', agentName: 'Alpha', message: 'connection refused' },
];

function deferred() {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let mounted: Record<string, unknown> | null = null;

function render(onRetry: () => void | Promise<void>, errors: AgentFetchError[] = OFFLINE) {
  const props = $state({ errors, onRetry });
  mounted = mount(OfflineBanner, { target: document.body, props });
  flushSync();
  return props;
}

function button(): HTMLButtonElement {
  const el = document.querySelector<HTMLButtonElement>('button');
  if (!el) throw new Error('The banner has no button.');
  return el;
}

/** Let the pending attempt and the minimum display time run out. */
async function settle() {
  await vi.advanceTimersByTimeAsync(MIN_RETRYING_MS);
  flushSync();
}

function expectIdle() {
  expect(button().textContent?.trim()).toBe('Retry');
  expect(button().disabled).toBe(false);
  expect(button().getAttribute('aria-busy')).toBe('false');
  expect(document.querySelector('.retry-spinner')).toBeNull();
}

function expectRetrying() {
  expect(button().textContent?.trim()).toBe('Retrying…');
  expect(button().disabled).toBe(true);
  expect(button().getAttribute('aria-busy')).toBe('true');
  expect(document.querySelector('.retry-spinner')).not.toBeNull();
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('OfflineBanner', () => {
  it('names the offline agents and offers Retry', () => {
    render(() => {}, [
      ...OFFLINE,
      { hostId: 'host-local', agentId: 'agent-beta', agentName: 'Beta', message: 'timed out' },
    ]);
    expect(document.body.textContent).toContain('2 offline (Alpha, Beta)');
    expectIdle();
  });

  it('shows nothing when every agent answered', () => {
    render(() => {}, []);
    expect(document.querySelector('button')).toBeNull();
  });

  it('shows the retrying state while the attempt is pending, then offers Retry again', async () => {
    const attempt = deferred();
    const onRetry = vi.fn(() => attempt.promise);
    render(onRetry);

    button().click();
    flushSync();
    expectRetrying();

    // Still pending well past the minimum display time.
    await vi.advanceTimersByTimeAsync(MIN_RETRYING_MS * 5);
    flushSync();
    expectRetrying();

    attempt.resolve();
    await settle();
    expectIdle();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('ignores further clicks while an attempt is running', async () => {
    const attempt = deferred();
    const onRetry = vi.fn(() => attempt.promise);
    render(onRetry);

    button().click();
    flushSync();
    button().click();
    button().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    attempt.resolve();
    await settle();
    button().click();
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it('offers Retry again when the attempt fails', async () => {
    const attempt = deferred();
    render(() => attempt.promise);

    button().click();
    flushSync();
    expectRetrying();

    attempt.reject(new Error('connection refused'));
    await settle();
    expectIdle();
  });

  it('keeps the retrying state visible briefly when the attempt answers at once', async () => {
    render(() => {});

    button().click();
    flushSync();
    expectRetrying();

    await vi.advanceTimersByTimeAsync(MIN_RETRYING_MS - 1);
    flushSync();
    expectRetrying();

    await vi.advanceTimersByTimeAsync(1);
    flushSync();
    expectIdle();
  });

  it('disappears when the agents are back, and starts idle the next time it shows', async () => {
    const attempt = deferred();
    const props = render(() => attempt.promise);

    button().click();
    flushSync();
    props.errors = [];
    attempt.resolve();
    await settle();
    expect(document.querySelector('button')).toBeNull();

    props.errors = OFFLINE;
    flushSync();
    expectIdle();
  });
});
