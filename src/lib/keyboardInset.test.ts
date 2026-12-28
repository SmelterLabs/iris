// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { followKeyboardInset, KEYBOARD_INSET_SELECTOR } from './keyboardInset';

class FakeView extends EventTarget {
  height = 844;
  offsetTop = 0;
  scale = 1;
  change(patch: Partial<Pick<FakeView, 'height' | 'offsetTop' | 'scale'>>, event = 'resize') {
    Object.assign(this, patch);
    this.dispatchEvent(new Event(event));
  }
}

const coveredOf = (el: HTMLElement) =>
  ['--iris-covered-top', '--iris-covered-bottom'].map((name) => el.style.getPropertyValue(name));

const flushMicrotasks = () => new Promise<void>((resolve) => queueMicrotask(resolve));

let stop = () => {};
function follow(initial?: Partial<Pick<FakeView, 'height' | 'offsetTop' | 'scale'>>) {
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
  const view = new FakeView();
  if (initial) Object.assign(view, initial);
  stop = followKeyboardInset(view as unknown as VisualViewport);
  return view;
}

function mountOverlay(tag: string, attrs: Record<string, string>, parent: HTMLElement = document.body): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  parent.appendChild(el);
  return el;
}

afterEach(() => {
  stop();
  stop = () => {};
  document.body.innerHTML = '';
  document.documentElement.style.removeProperty('--iris-covered-top');
  document.documentElement.style.removeProperty('--iris-covered-bottom');
  vi.restoreAllMocks();
});

describe('what the on-screen keyboard covers', () => {
  it('is nothing until the keyboard opens, and nothing again when it closes', () => {
    const modal = mountOverlay('div', { class: 'iris-modal-backdrop' });
    const settings = mountOverlay('div', { class: 'iris-settings-surface' });
    const rail = mountOverlay('div', { 'data-right-rail': 'overlay' });
    const view = follow();

    expect(coveredOf(modal)).toEqual(['', '']);
    expect(coveredOf(settings)).toEqual(['', '']);
    expect(coveredOf(rail)).toEqual(['', '']);

    view.change({ height: 500 });
    expect(coveredOf(modal)).toEqual(['', '344px']);
    expect(coveredOf(settings)).toEqual(['', '344px']);
    expect(coveredOf(rail)).toEqual(['', '344px']);

    view.change({ height: 844 });
    expect(coveredOf(modal)).toEqual(['', '']);
    expect(coveredOf(settings)).toEqual(['', '']);
    expect(coveredOf(rail)).toEqual(['', '']);
  });

  it('never writes --iris-covered-* to :root or fires a :root style MutationObserver', async () => {
    const modal = mountOverlay('div', { class: 'iris-modal-backdrop' });
    const setSpy = vi.spyOn(document.documentElement.style, 'setProperty');
    const removeSpy = vi.spyOn(document.documentElement.style, 'removeProperty');
    let rootStyleMutations = 0;
    const obs = new MutationObserver(() => {
      rootStyleMutations++;
    });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });

    try {
      const view = follow();
      for (let i = 1; i <= 10; i++) {
        view.change({ height: 844 - i * 30, offsetTop: i * 4 });
      }
      for (let i = 0; i < 5; i++) {
        view.change({ height: 544, offsetTop: 40 }, 'scroll');
      }
      view.change({ height: 844, offsetTop: 0 });
      stop();
      await flushMicrotasks();

      expect(setSpy).toHaveBeenCalledTimes(0);
      expect(removeSpy).toHaveBeenCalledTimes(0);
      expect(rootStyleMutations).toBe(0);
      expect(coveredOf(document.documentElement)).toEqual(['', '']);
      expect(coveredOf(modal)).toEqual(['', '']);
    } finally {
      obs.disconnect();
    }
  });

  it('deduplicates unchanged rounded values so steady scroll/resize frames perform zero style writes', () => {
    const settings = mountOverlay('div', { class: 'iris-settings-surface' });
    const setSpy = vi.spyOn(settings.style, 'setProperty');
    const removeSpy = vi.spyOn(settings.style, 'removeProperty');
    const view = follow();

    // Unchanged closed frames do zero writes.
    for (let i = 0; i < 10; i++) {
      view.change({ height: 844, offsetTop: 0 }, 'scroll');
    }
    expect(setSpy).toHaveBeenCalledTimes(0);
    expect(removeSpy).toHaveBeenCalledTimes(0);

    // Open keyboard: only --iris-covered-bottom changes (top stays 0).
    view.change({ height: 500, offsetTop: 0 });
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(setSpy).toHaveBeenCalledWith('--iris-covered-bottom', '344px');
    expect(removeSpy).toHaveBeenCalledTimes(0);

    // Identical and subpixel-equivalent scroll/resize frames do zero writes.
    for (const patch of [
      { height: 500, offsetTop: 0 },
      { height: 500.2, offsetTop: 0.2 },
      { height: 500.1, offsetTop: -0.3 },
    ]) {
      view.change(patch, 'scroll');
      view.change(patch, 'resize');
    }
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledTimes(0);

    // Moving only bottom does not touch --iris-covered-top.
    view.change({ height: 544, offsetTop: 0 });
    expect(setSpy).toHaveBeenCalledTimes(2);
    expect(removeSpy).toHaveBeenCalledTimes(0);
  });

  it('scopes updates away from sidebar backdrop buttons, docked rail, and chat DOM', () => {
    const modal = mountOverlay('div', { class: 'iris-modal-backdrop' });
    const drawerBackdrop = mountOverlay('button', { class: 'iris-modal-backdrop' });
    const dockedRail = mountOverlay('div', { 'data-right-rail': 'docked' });
    const chat = mountOverlay('main', { 'data-transcript-scroll': '' });
    const view = follow();

    view.change({ height: 500, offsetTop: 100 }, 'scroll');
    expect(coveredOf(modal)).toEqual(['100px', '244px']);
    expect(coveredOf(drawerBackdrop)).toEqual(['', '']);
    expect(coveredOf(dockedRail)).toEqual(['', '']);
    expect(coveredOf(chat)).toEqual(['', '']);
  });

  it('immediately syncs overlays that mount while the keyboard is already open, and cleans up on unmount', async () => {
    const view = follow();
    view.change({ height: 500, offsetTop: 40 });

    // Direct mount on body (e.g. portaled dialog) and nested mount inside a wrapper.
    const portaled = mountOverlay('div', { class: 'iris-modal-backdrop' });
    const wrapper = document.createElement('div');
    const nested = document.createElement('div');
    nested.className = 'iris-settings-surface';
    wrapper.appendChild(nested);
    document.body.appendChild(wrapper);
    await flushMicrotasks();

    expect(coveredOf(portaled)).toEqual(['40px', '304px']);
    expect(coveredOf(nested)).toEqual(['40px', '304px']);

    // Subsequent resizes update both newly mounted overlays.
    view.change({ height: 544, offsetTop: 20 });
    expect(coveredOf(portaled)).toEqual(['20px', '280px']);
    expect(coveredOf(nested)).toEqual(['20px', '280px']);

    // Removing an overlay clears its inline vars and stops future writes to it.
    const detachedSpy = vi.spyOn(portaled.style, 'setProperty');
    portaled.remove();
    await flushMicrotasks();
    expect(coveredOf(portaled)).toEqual(['', '']);

    view.change({ height: 480, offsetTop: 10 });
    expect(detachedSpy).toHaveBeenCalledTimes(0);
    expect(coveredOf(nested)).toEqual(['10px', '354px']);
  });

  it('syncs when an existing element transitions between docked and overlay right-rail modes', async () => {
    const rail = mountOverlay('div', { 'data-right-rail': 'docked' });
    const view = follow();
    view.change({ height: 500 });
    expect(coveredOf(rail)).toEqual(['', '']);

    rail.setAttribute('data-right-rail', 'overlay');
    await flushMicrotasks();
    expect(coveredOf(rail)).toEqual(['', '344px']);

    rail.setAttribute('data-right-rail', 'docked');
    await flushMicrotasks();
    expect(coveredOf(rail)).toEqual(['', '']);
  });

  it('applies insets on startup when the keyboard is already open before followKeyboardInset runs', () => {
    const settings = mountOverlay('div', { class: 'iris-settings-surface' });
    follow({ height: 500, offsetTop: 25 });
    expect(coveredOf(settings)).toEqual(['25px', '319px']);
  });

  it('ignores a page that is zoomed in and restores insets on unzoom', () => {
    const modal = mountOverlay('div', { class: 'iris-modal-backdrop' });
    const view = follow();
    view.change({ height: 500 });
    expect(coveredOf(modal)).toEqual(['', '344px']);

    view.change({ height: 422, offsetTop: 50, scale: 2 });
    expect(coveredOf(modal)).toEqual(['', '']);

    view.change({ height: 500, offsetTop: 0, scale: 1 });
    expect(coveredOf(modal)).toEqual(['', '344px']);
  });

  it('clamps Safari/iOS negative rubber-banding and non-finite viewport values to zero', () => {
    const modal = mountOverlay('div', { class: 'iris-modal-backdrop' });
    const setSpy = vi.spyOn(modal.style, 'setProperty');
    const view = follow();

    view.change({ height: 900, offsetTop: -24 }, 'scroll');
    view.change({ height: 860, offsetTop: -5 }, 'scroll');
    view.change({ height: Number.NaN, offsetTop: Number.NaN }, 'resize');
    expect(coveredOf(modal)).toEqual(['', '']);
    expect(setSpy).toHaveBeenCalledTimes(0);

    // Positive top with negative bottom clamps only bottom to 0.
    view.change({ height: 844, offsetTop: 30 }, 'scroll');
    expect(coveredOf(modal)).toEqual(['30px', '']);
  });

  it('leaves nothing behind when it stops, and does without a visual viewport', () => {
    const modal = mountOverlay('div', { class: 'iris-modal-backdrop' });
    const view = follow();
    view.change({ height: 500 });
    expect(coveredOf(modal)).toEqual(['', '344px']);

    stop();
    expect(coveredOf(modal)).toEqual(['', '']);
    view.change({ height: 400 });
    expect(coveredOf(modal)).toEqual(['', '']);
    expect(() => followKeyboardInset(null)()).not.toThrow();
  });

  it('covers every selector in theme/phone.css that reads --iris-covered-*', async () => {
    const fsId = 'node:fs';
    const pathId = 'node:path';
    const procId = 'node:process';
    const fs = (await import(/* @vite-ignore */ fsId)) as { readFileSync: (p: string, enc: 'utf8') => string };
    const path = (await import(/* @vite-ignore */ pathId)) as { resolve: (...parts: string[]) => string };
    const proc = (await import(/* @vite-ignore */ procId)) as { cwd: () => string };
    const phoneCss = fs.readFileSync(path.resolve(proc.cwd(), 'src/theme/phone.css'), 'utf8');
    const clean = phoneCss.replace(/\/\*[\s\S]*?\*\//g, '');
    const stack: Array<{ prelude: string; hasCovered: boolean }> = [];
    const cssSelectors: string[] = [];
    let buf = '';
    for (const ch of clean) {
      if (ch === '{') {
        const prelude = buf.trim();
        if (stack.length > 0 && /--iris-covered-(?:top|bottom)/.test(buf)) {
          stack[stack.length - 1].hasCovered = true;
        }
        stack.push({ prelude, hasCovered: false });
        buf = '';
      } else if (ch === '}') {
        const frame = stack.pop();
        if (frame && (frame.hasCovered || /--iris-covered-(?:top|bottom)/.test(buf)) && !frame.prelude.startsWith('@')) {
          for (const sel of frame.prelude.split(',')) {
            const trimmed = sel.trim();
            if (trimmed) cssSelectors.push(trimmed);
          }
        }
        buf = '';
      } else if (ch === ';') {
        if (stack.length > 0 && /--iris-covered-(?:top|bottom)/.test(buf)) {
          stack[stack.length - 1].hasCovered = true;
        }
        buf = '';
      } else {
        buf += ch;
      }
    }
    expect(cssSelectors).toEqual([
      '.iris-modal-backdrop:not(button)',
      '.iris-settings-surface',
      "[data-right-rail='overlay']",
    ]);
    const tracked = new Set(KEYBOARD_INSET_SELECTOR.split(',').map((s) => s.trim()));
    for (const sel of cssSelectors) {
      expect(tracked.has(sel), `missing selector in KEYBOARD_INSET_SELECTOR: ${sel}`).toBe(true);
    }
  });
});
