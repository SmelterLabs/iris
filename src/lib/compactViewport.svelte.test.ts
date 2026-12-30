// @vitest-environment jsdom
import { flushSync } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';
import { isCompactViewport, viewport } from './compactViewport.svelte';

function setWindow(width: number, height: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
  window.dispatchEvent(new Event('resize'));
  flushSync();
}

afterEach(() => setWindow(1024, 768));

describe('compact viewport', () => {
  it('is a window narrower than a tablet in portrait', () => {
    expect(isCompactViewport(390, 844)).toBe(true);
    expect(isCompactViewport(767, 1024)).toBe(true);
    expect(isCompactViewport(768, 1024)).toBe(false);
    expect(isCompactViewport(1600, 900)).toBe(false);
  });

  it('is a window too short for three panes, however wide: a phone on its side', () => {
    expect(isCompactViewport(844, 390)).toBe(true);
    expect(isCompactViewport(932, 499)).toBe(true);
    expect(isCompactViewport(932, 500)).toBe(false);
  });

  it('is not compact while the window size is unknown', () => {
    expect(isCompactViewport(0, 0)).toBe(false);
  });

  it('follows the window as it is resized or turned', () => {
    const seen: boolean[] = [];
    const stop = $effect.root(() => {
      $effect(() => {
        seen.push(viewport.compact);
      });
    });
    flushSync();
    setWindow(390, 844);
    setWindow(844, 390);
    setWindow(1280, 800);
    stop();
    expect(seen).toEqual([false, true, false]);
  });

  it('tells a phone on its side from one held upright', () => {
    setWindow(390, 844);
    expect([viewport.short, viewport.narrow]).toEqual([false, true]);
    setWindow(844, 390);
    expect([viewport.short, viewport.narrow]).toEqual([true, false]);
    setWindow(1280, 800);
    expect([viewport.short, viewport.narrow]).toEqual([false, false]);
  });

  it('notifies independent narrow subscribers even when a compact subscriber reads narrow during resize', () => {
    setWindow(1280, 800);
    const narrowOnly: boolean[] = [];
    const both: Array<[boolean, boolean]> = [];
    const stop = $effect.root(() => {
      $effect(() => {
        both.push([viewport.compact, viewport.narrow]);
      });
      $effect(() => {
        narrowOnly.push(viewport.narrow);
      });
    });
    flushSync();
    setWindow(390, 844);
    setWindow(1280, 800);
    stop();
    expect(narrowOnly).toEqual([false, true, false]);
    expect(both.at(-1)).toEqual([false, false]);
  });
});
