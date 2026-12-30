// @vitest-environment jsdom
/**
 * The compaction meter from the gateway's steps to the screen: it counts up while the gateway
 * works, turns to 100% only when the gateway reports success, and then goes away.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMPACTION_DONE_MS, compactionPercent, Compactions, type SessionCompactionEvent } from '../compaction.svelte';
import CompactionMeter from './CompactionMeter.svelte';

const KEY = 'agent-alpha:session-1';
const step = (state: SessionCompactionEvent['state'], elapsedMs = 0): SessionCompactionEvent => ({
  agentId: 'agent-alpha',
  sessionId: 'session-1',
  state,
  elapsedMs,
});

describe('the compaction meter', () => {
  let compactions: Compactions;
  let view: ReturnType<typeof mount> | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    compactions = new Compactions();
  });

  afterEach(() => {
    if (view) void unmount(view);
    view = null;
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  function run(durationMs: number) {
    compactions.apply(KEY, step('running'));
    vi.advanceTimersByTime(durationMs);
    compactions.apply(KEY, step('completed', durationMs));
    vi.advanceTimersByTime(COMPACTION_DONE_MS);
  }

  it('counts up in amber, completes in green and goes away', () => {
    compactions.apply(KEY, step('running'));
    const props = $state({ compaction: compactions.of(KEY)! });
    view = mount(CompactionMeter, { target: document.body, props });
    flushSync();
    const meter = document.querySelector<HTMLElement>('[data-compaction]')!;
    expect(meter.dataset.compaction).toBe('running');
    expect(meter.textContent).toContain('~0%');

    vi.advanceTimersByTime(37_500);
    flushSync();
    expect(meter.textContent).toMatch(/~4[45]%/);

    compactions.apply(KEY, step('completed', 37_500));
    props.compaction = compactions.of(KEY)!;
    flushSync();
    expect(meter.dataset.compaction).toBe('done');
    expect(meter.textContent).toContain('Context compacted');
    expect(meter.querySelector('[role=progressbar]')!.getAttribute('aria-valuenow')).toBe('100');

    vi.advanceTimersByTime(COMPACTION_DONE_MS);
    expect(compactions.of(KEY)).toBeNull();
  });

  it('never claims to be finished by the estimate alone', () => {
    let last = 0;
    for (let ms = 0; ms <= 3_600_000; ms += 1000) {
      const percent = compactionPercent(ms, 60_000);
      expect(percent).toBeGreaterThanOrEqual(last);
      last = percent;
    }
    expect(last).toBeLessThan(100);
  });

  it('keeps counting from the first start when the gateway repeats it', () => {
    compactions.apply(KEY, step('running'));
    const { startedAtMs } = compactions.of(KEY)!;
    vi.advanceTimersByTime(60_000);
    compactions.apply(KEY, step('running', 60_000));
    expect(compactions.of(KEY)!.startedAtMs).toBe(startedAtMs);
  });

  it('starts a client that comes late at the time already passed', () => {
    compactions.apply(KEY, step('running', 30_000));
    expect(Date.now() - compactions.of(KEY)!.startedAtMs).toBe(30_000);
  });

  it('goes away without turning green when the compaction was given up', () => {
    compactions.apply(KEY, step('running'));
    compactions.apply(KEY, step('ended', 5000));
    expect(compactions.of(KEY)).toBeNull();
  });

  it('learns the pace of an agent and ignores summaries that were ready in advance', () => {
    run(40_000);
    run(2000);
    compactions.apply(KEY, step('running'));
    expect(compactions.of(KEY)!.expectedMs).toBe(40_000);
  });

  it('leaves a compaction that starts right after another alone', () => {
    compactions.apply(KEY, step('running'));
    vi.advanceTimersByTime(1000);
    compactions.apply(KEY, step('completed', 1000));
    vi.advanceTimersByTime(500);
    compactions.apply(KEY, step('running'));
    vi.advanceTimersByTime(COMPACTION_DONE_MS);
    expect(compactions.of(KEY)?.done).toBe(false);
  });
});
