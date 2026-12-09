// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  captureReadingPosition,
  installTextZoomInput,
  type TextZoomInput,
  type ZoomRegion,
} from './textZoom';

/**
 * The window wiring of the text size feature: which Ctrl+wheel events change a size, and
 * that the page's own zoom is cancelled everywhere while ordinary scrolling is left alone.
 */

let input: TextZoomInput;
let steps: Array<[ZoomRegion, number]>;
let clock = 0;

function wheel(target: Element, init: WheelEventInit & { gap?: number } = {}): WheelEvent {
  clock += init.gap ?? 200;
  const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -100, ...init });
  Object.defineProperty(event, 'timeStamp', { value: clock });
  target.dispatchEvent(event);
  return event;
}

function key(type: 'keydown' | 'keyup', name: string) {
  window.dispatchEvent(new KeyboardEvent(type, { key: name, bubbles: true }));
}

beforeEach(() => {
  document.body.innerHTML = `
    <header id="topbar"><button id="gear">Settings</button></header>
    <aside data-zoom-region="sidebar"><div id="row" tabindex="0">A session</div></aside>
    <main data-zoom-region="chat">
      <div id="transcript"><p id="message">Hello</p></div>
      <textarea id="composer"></textarea>
    </main>
    <div id="modal"><p id="modal-text">A dialog</p></div>
  `;
  steps = [];
  clock = 0;
  input = installTextZoomInput(window, { onStep: (region, direction) => steps.push([region, direction]) });
});

afterEach(() => {
  input.destroy();
  document.body.innerHTML = '';
});

const el = (id: string) => document.getElementById(id)!;

describe('Ctrl+wheel', () => {
  it('changes the chat size over the chat and the sidebar size over the sidebar', () => {
    wheel(el('message'), { ctrlKey: true });
    wheel(el('composer'), { ctrlKey: true, deltaY: 100 });
    wheel(el('row'), { ctrlKey: true });
    expect(steps).toEqual([
      ['chat', 1],
      ['chat', -1],
      ['sidebar', 1],
    ]);
  });

  it('does nothing over the top bar or a dialog', () => {
    wheel(el('gear'), { ctrlKey: true });
    wheel(el('modal-text'), { ctrlKey: true });
    expect(steps).toEqual([]);
  });

  it('leaves a wheel turn without Ctrl alone', () => {
    const event = wheel(el('message'));
    expect(steps).toEqual([]);
    expect(event.defaultPrevented).toBe(false);
  });

  it('treats Cmd like Ctrl', () => {
    wheel(el('message'), { metaKey: true });
    expect(steps).toEqual([['chat', 1]]);
  });
});

describe('cancelling the page zoom', () => {
  it('cancels Ctrl+wheel everywhere while Ctrl is held, including outside both regions', () => {
    key('keydown', 'Control');
    for (const id of ['message', 'row', 'gear', 'modal-text']) {
      expect(wheel(el(id), { ctrlKey: true }).defaultPrevented, id).toBe(true);
    }
  });

  it('never cancels ordinary scrolling, even while Ctrl was pressed and released', () => {
    key('keydown', 'Control');
    key('keyup', 'Control');
    expect(wheel(el('message')).defaultPrevented).toBe(false);
    expect(wheel(el('row')).defaultPrevented).toBe(false);
  });

  it('attaches the non-passive wheel listener only while Ctrl is held', () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const blocking = (calls: unknown[][]) =>
      calls.filter(([type, , options]) => type === 'wheel' && (options as AddEventListenerOptions).passive === false);

    expect(blocking(add.mock.calls)).toHaveLength(0);
    key('keydown', 'Control');
    key('keydown', 'Control'); // key repeat
    expect(blocking(add.mock.calls)).toHaveLength(1);
    key('keyup', 'Control');
    expect(blocking(remove.mock.calls)).toHaveLength(1);

    key('keydown', 'Control');
    window.dispatchEvent(new Event('blur'));
    expect(blocking(remove.mock.calls)).toHaveLength(2);
    add.mockRestore();
    remove.mockRestore();
  });

  it('arms itself from the first event of a pinch, which comes without a key press', () => {
    const first = wheel(el('gear'), { ctrlKey: true, deltaY: -4 });
    const second = wheel(el('gear'), { ctrlKey: true, deltaY: -4, gap: 16 });
    expect(first.defaultPrevented).toBe(false);
    expect(second.defaultPrevented).toBe(true);
    // The next ordinary wheel turn is not held up.
    expect(wheel(el('message')).defaultPrevented).toBe(false);
  });

  it('stops listening after destroy()', () => {
    input.destroy();
    key('keydown', 'Control');
    const event = wheel(el('message'), { ctrlKey: true });
    expect(event.defaultPrevented).toBe(false);
    expect(steps).toEqual([]);
  });
});

describe('the region the keyboard shortcuts act on', () => {
  it('starts with the chat', () => {
    expect(input.activeRegion()).toBe('chat');
  });

  it('follows the pointer', () => {
    el('row').dispatchEvent(new Event('pointerover', { bubbles: true }));
    expect(input.activeRegion()).toBe('sidebar');
    el('gear').dispatchEvent(new Event('pointerover', { bubbles: true }));
    expect(input.activeRegion()).toBe('sidebar');
    el('message').dispatchEvent(new Event('pointerover', { bubbles: true }));
    expect(input.activeRegion()).toBe('chat');
  });

  it('follows the focus, and the most recent of pointer and focus wins', () => {
    el('row').focus();
    expect(input.activeRegion()).toBe('sidebar');
    el('composer').focus();
    expect(input.activeRegion()).toBe('chat');
    el('row').dispatchEvent(new Event('pointerover', { bubbles: true }));
    expect(input.activeRegion()).toBe('sidebar');
  });
});

describe('captureReadingPosition', () => {
  /** jsdom does no layout, so the geometry is supplied by hand. */
  function layout(node: Element, read: () => { top: number; height: number }) {
    node.getBoundingClientRect = () => {
      const { top, height } = read();
      return { top, height, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON() {} };
    };
  }

  const BLOCKS = ['m0', 'm1', 'm2', 'm3', 'm4', 'm5'];

  function buildTranscript(follow: boolean) {
    el('transcript').outerHTML = `
      <div id="transcript" data-zoom-scroll="${follow ? 'follow' : ''}">
        <div data-zoom-anchors>${BLOCKS.map((id) => `<div id="${id}"></div>`).join('')}</div>
      </div>`;
    const scroller = el('transcript');
    let blockHeight = 200;
    const viewport = 300;
    let scrollTop = 0;
    Object.defineProperties(scroller, {
      scrollTop: { get: () => scrollTop, set: (v: number) => (scrollTop = v) },
      scrollHeight: { get: () => blockHeight * BLOCKS.length },
      clientHeight: { get: () => viewport },
    });
    layout(scroller, () => ({ top: 50, height: viewport }));
    BLOCKS.forEach((id, i) =>
      layout(el(id), () => ({ top: 50 + i * blockHeight - scrollTop, height: blockHeight })),
    );
    return {
      scroller,
      resize: (height: number) => (blockHeight = height),
    };
  }

  it('keeps the message under the top edge in place when the text grows', () => {
    const t = buildTranscript(true);
    t.scroller.scrollTop = 250; // a quarter into the second message, far from the end
    const restore = captureReadingPosition(document, 'chat');
    t.resize(300);
    restore();
    expect(t.scroller.scrollTop).toBe(375);
  });

  it('stays at the end of a transcript that was following new content', () => {
    const t = buildTranscript(true);
    t.scroller.scrollTop = 900; // 1200 tall, 300 visible: at the end
    const restore = captureReadingPosition(document, 'chat');
    t.resize(300);
    restore();
    expect(t.scroller.scrollTop).toBe(1800);
  });

  it('only touches scrollers of the region that changed', () => {
    const t = buildTranscript(false);
    t.scroller.scrollTop = 250;
    const restore = captureReadingPosition(document, 'sidebar');
    t.resize(300);
    restore();
    expect(t.scroller.scrollTop).toBe(250);
  });
});
