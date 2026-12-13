import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdSecondTick, secondTick } from './secondTick.svelte';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('secondTick', () => {
  it('runs one interval for every holder and none when nothing holds it', () => {
    expect(secondTick.running).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    const releaseFirst = holdSecondTick();
    const releaseSecond = holdSecondTick();
    expect(vi.getTimerCount()).toBe(1);
    expect(secondTick.now).toBe(100_000);

    vi.advanceTimersByTime(3000);
    expect(secondTick.now).toBe(103_000);

    releaseFirst();
    releaseFirst();
    expect(secondTick.running).toBe(true);

    releaseSecond();
    expect(secondTick.running).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts from the current time when it is held again', () => {
    const release = holdSecondTick();
    release();
    vi.setSystemTime(250_000);
    const releaseAgain = holdSecondTick();
    expect(secondTick.now).toBe(250_000);
    releaseAgain();
  });
});
