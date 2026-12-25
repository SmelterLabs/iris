// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { followKeyboardInset } from './keyboardInset';

class FakeView extends EventTarget {
  height = 844;
  offsetTop = 0;
  scale = 1;
  change(patch: Partial<Pick<FakeView, 'height' | 'offsetTop' | 'scale'>>, event = 'resize') {
    Object.assign(this, patch);
    this.dispatchEvent(new Event(event));
  }
}

const covered = () =>
  ['--iris-covered-top', '--iris-covered-bottom'].map((name) => document.documentElement.style.getPropertyValue(name));

let stop = () => {};
function follow() {
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });
  const view = new FakeView();
  stop = followKeyboardInset(view as unknown as VisualViewport);
  return view;
}
afterEach(() => stop());

describe('what the on-screen keyboard covers', () => {
  it('is nothing until the keyboard opens, and nothing again when it closes', () => {
    const view = follow();
    expect(covered()).toEqual(['', '']);
    view.change({ height: 500 });
    expect(covered()).toEqual(['', '344px']);
    view.change({ height: 844 });
    expect(covered()).toEqual(['', '']);
  });

  it('follows a page the browser pushed up to show the field', () => {
    const view = follow();
    view.change({ height: 500, offsetTop: 100 }, 'scroll');
    expect(covered()).toEqual(['100px', '244px']);
  });

  it('ignores a page that is zoomed in', () => {
    follow().change({ height: 422, offsetTop: 50, scale: 2 });
    expect(covered()).toEqual(['', '']);
  });

  it('leaves nothing behind when it stops, and does without a visual viewport', () => {
    const view = follow();
    view.change({ height: 500 });
    stop();
    expect(covered()).toEqual(['', '']);
    view.change({ height: 400 });
    expect(covered()).toEqual(['', '']);
    expect(() => followKeyboardInset(null)()).not.toThrow();
  });
});
