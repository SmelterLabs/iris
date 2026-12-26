// @vitest-environment jsdom
/**
 * Endless animations are moved by one slow timer. jsdom has no animations, so these are
 * stand-ins that count how often they are moved: that count is what the cost follows.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { stepEndlessAnimations } from './endlessMotion';

class FakeAnimation {
  playState = 'running';
  moves: number[] = [];
  private time: number;
  effect: { getComputedTiming: () => { iterations: number } };

  constructor(iterations = Infinity, startedAt = 0) {
    this.time = startedAt;
    this.effect = { getComputedTiming: () => ({ iterations }) };
  }
  get currentTime() {
    return this.time;
  }
  set currentTime(value: number) {
    this.time = value;
    this.moves.push(value);
  }
  pause() {
    this.playState = 'paused';
  }
  cancel() {
    this.playState = 'idle';
  }
}

/** An element whose animations have just started, as the browser tells it. */
function start(...animations: FakeAnimation[]) {
  const el = document.createElement('div');
  el.getAnimations = () => animations as unknown as Animation[];
  document.body.append(el);
  el.dispatchEvent(new Event('animationstart', { bubbles: true }));
  return el;
}

beforeAll(() => stepEndlessAnimations());
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  // Nothing is animated any more: the timer has to end by itself.
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('endless animations', () => {
  it('move 10 times a second, however fast the screen is, at their normal speed', () => {
    const spinner = new FakeAnimation();
    start(spinner);
    expect(spinner.playState).toBe('paused');
    vi.advanceTimersByTime(1000);
    expect(spinner.moves).toHaveLength(10);
    expect(spinner.currentTime).toBeGreaterThan(850);
    expect(spinner.currentTime).toBeLessThanOrEqual(1000);
    spinner.cancel();
    vi.advanceTimersByTime(100);
  });

  it('share one timer, which ends with the last of them', () => {
    const rows = Array.from({ length: 50 }, () => new FakeAnimation());
    rows.forEach((row) => start(row));
    expect(vi.getTimerCount()).toBe(1);
    rows.slice(1).forEach((row) => row.cancel());
    vi.advanceTimersByTime(1000);
    expect(rows[0].moves).toHaveLength(10);
    expect(rows[1].moves).toHaveLength(0);
    rows[0].cancel();
    vi.advanceTimersByTime(100);
    expect(vi.getTimerCount()).toBe(0);

    const later = new FakeAnimation();
    start(later);
    vi.advanceTimersByTime(1000);
    expect(later.moves).toHaveLength(10);
    later.cancel();
    vi.advanceTimersByTime(100);
  });

  it('keep the distance between two that start apart', () => {
    const [first, second] = [new FakeAnimation(Infinity, 0), new FakeAnimation(Infinity, 350)];
    start(first, second);
    vi.advanceTimersByTime(5000);
    expect(second.currentTime - first.currentTime).toBeCloseTo(350);
    first.cancel();
    second.cancel();
    vi.advanceTimersByTime(100);
  });

  it('leaves an animation that ends to the browser, and starts no timer for it', () => {
    const fade = new FakeAnimation(1);
    start(fade);
    expect(fade.playState).toBe('running');
    expect(vi.getTimerCount()).toBe(0);
  });
});
