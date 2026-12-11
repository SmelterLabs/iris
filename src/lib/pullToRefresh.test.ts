// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PULL_MAX_PX,
  PULL_SLOP_PX,
  PULL_THRESHOLD_PX,
  pullDistance,
  pullReleases,
  pullToRefresh,
} from './pullToRefresh';

describe('pull distance', () => {
  it('ignores a tap, a wobble and an upward drag', () => {
    expect(pullDistance(0)).toBe(0);
    expect(pullDistance(PULL_SLOP_PX)).toBe(0);
    expect(pullDistance(-80)).toBe(0);
    expect(pullDistance(Number.NaN)).toBe(0);
  });

  it('moves slower than the finger and stops at the cap', () => {
    expect(pullDistance(PULL_SLOP_PX + 50)).toBeCloseTo(30);
    expect(pullDistance(5000)).toBe(PULL_MAX_PX);
  });

  it('releases only past the threshold', () => {
    expect(pullReleases(pullDistance(PULL_SLOP_PX + PULL_THRESHOLD_PX - 1))).toBe(false);
    expect(pullReleases(pullDistance(PULL_SLOP_PX + PULL_THRESHOLD_PX))).toBe(true);
  });
});

function touch(type: string, y: number | null, fingers = 1): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const touches = y === null ? [] : Array.from({ length: fingers }, () => ({ clientY: y }));
  Object.defineProperty(event, 'touches', { value: touches });
  return event;
}

function mount(scrollTop = 0) {
  const parent = document.createElement('div');
  const list = document.createElement('div');
  parent.appendChild(list);
  document.body.appendChild(parent);
  Object.defineProperty(list, 'scrollTop', { value: scrollTop, writable: true });
  // jsdom has no Web Animations.
  (HTMLElement.prototype as unknown as { animate: unknown }).animate = () => ({});
  return { parent, list };
}

const indicator = (parent: HTMLElement) => parent.querySelector('[data-pull-indicator]');

describe('the gesture', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('refreshes once when pulled past the threshold from the top', async () => {
    const { parent, list } = mount();
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    const action = pullToRefresh(list, { onRefresh });

    list.dispatchEvent(touch('touchstart', 100));
    const move = touch('touchmove', 100 + PULL_SLOP_PX + PULL_THRESHOLD_PX + 20);
    list.dispatchEvent(move);
    expect(move.defaultPrevented).toBe(true);
    expect(indicator(parent)).not.toBeNull();

    list.dispatchEvent(touch('touchend', null));
    await vi.waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(indicator(parent)).toBeNull());
    action.destroy();
  });

  it('does nothing on a short pull', () => {
    const { parent, list } = mount();
    const onRefresh = vi.fn();
    pullToRefresh(list, { onRefresh });
    list.dispatchEvent(touch('touchstart', 100));
    list.dispatchEvent(touch('touchmove', 140));
    list.dispatchEvent(touch('touchend', null));
    expect(onRefresh).not.toHaveBeenCalled();
    expect(indicator(parent)).toBeNull();
  });

  it('leaves ordinary scrolling alone when the list is not at its top', () => {
    const { parent, list } = mount(40);
    const onRefresh = vi.fn();
    pullToRefresh(list, { onRefresh });
    list.dispatchEvent(touch('touchstart', 100));
    const move = touch('touchmove', 400);
    list.dispatchEvent(move);
    list.dispatchEvent(touch('touchend', null));
    expect(move.defaultPrevented).toBe(false);
    expect(onRefresh).not.toHaveBeenCalled();
    expect(indicator(parent)).toBeNull();
  });

  it('ignores two fingers and a disabled gesture', () => {
    const { list } = mount();
    const onRefresh = vi.fn();
    const action = pullToRefresh(list, { onRefresh });
    list.dispatchEvent(touch('touchstart', 100, 2));
    list.dispatchEvent(touch('touchmove', 400, 2));
    list.dispatchEvent(touch('touchend', null));

    action.update({ onRefresh, enabled: false });
    list.dispatchEvent(touch('touchstart', 100));
    list.dispatchEvent(touch('touchmove', 400));
    list.dispatchEvent(touch('touchend', null));
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('does not start a second refresh while one is running', async () => {
    const { list } = mount();
    let finish = () => {};
    const onRefresh = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    pullToRefresh(list, { onRefresh });
    const pull = () => {
      list.dispatchEvent(touch('touchstart', 100));
      list.dispatchEvent(touch('touchmove', 400));
      list.dispatchEvent(touch('touchend', null));
    };
    pull();
    pull();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    finish();
    await Promise.resolve();
  });

  it('removes the indicator when the touch is cancelled', () => {
    const { parent, list } = mount();
    pullToRefresh(list, { onRefresh: vi.fn() });
    list.dispatchEvent(touch('touchstart', 100));
    list.dispatchEvent(touch('touchmove', 400));
    expect(indicator(parent)).not.toBeNull();
    list.dispatchEvent(touch('touchcancel', null));
    expect(indicator(parent)).toBeNull();
  });
});
