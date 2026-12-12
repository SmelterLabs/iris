// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHECK_SESSION } from '../../dev/chatWidthFixtures';
import ChatWorkspace from './ChatWorkspace.svelte';

// jsdom supplies the textarea and selection API. Supply the dimensions and line
// rectangles the browser would measure after the edit, including fractional line heights.
let chat: ReturnType<typeof mount>;
let box: HTMLTextAreaElement;
let height: number;

beforeEach(() => {
  vi.useFakeTimers();
  const noop = vi.fn();
  const props = $state({
    session: { ...CHECK_SESSION, localOnly: true }, hostName: 'Host',
    historyVersion: 0, activeRun: null, lastUsage: null, draft: '',
    skills: [], attachments: [], hosts: [], agents: [], projects: [], favoriteModels: [],
    loadingSkills: false, modelOptions: null, loadingModelOptions: false,
    onDraftChange: (text: string) => { props.draft = text; },
    onAttachmentsPatch: noop, onSelectAgent: noop, onSelectFolder: noop, onSend: noop,
    onSteer: noop, onStop: noop, onApprove: noop, onDismissRun: noop, onSelectModel: noop,
    onRefreshModels: noop, onToggleFavoriteModel: noop, onNewSession: noop,
    onForkSession: noop, onRenameSession: noop,
  });
  chat = mount(ChatWorkspace, { target: document.body, props });
  flushSync();
  box = document.querySelector('[data-composer] textarea')!;
  box.style.cssText = 'line-height: 19.5px; padding: 4px 8px';
  height = 47;
  Object.defineProperties(box, {
    clientHeight: { get: () => height },
    clientWidth: { value: 220 },
    scrollHeight: { value: 203 },
  });
  box.focus();
});

afterEach(async () => {
  await unmount(chat);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function newline() {
  box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
  flushSync();
  vi.advanceTimersToNextFrame();
}

describe('composer scrolling after an edit', () => {
  it.each([31, 47, 125])('uses the current height (%i) for a wrapped insertion', (size) => {
    box.value = 'wrapped text '.repeat(30);
    box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
    height = size;
    flushSync();
    vi.advanceTimersToNextFrame();
    expect(box.scrollTop).toBe(203 - size);
    box.scrollTop = 8;
    box.dispatchEvent(new Event('scroll'));
    vi.advanceTimersToNextFrame();
    expect(box.scrollTop).toBe(8);
  });

  it.each(['1. item', '- item', '2. ', '- '])('reveals a continuation or exit for "%s"', (item) => {
    box.value = 'line\n'.repeat(9) + item;
    newline();
    expect(box.scrollTop).toBe(156);
    expect(box.selectionStart).toBe(box.value.length);
  });

  it('uses the restored caret above the renumbered tail and moves only to the nearest edge', () => {
    box.value = '1. first\n2. second\n3. third\n4. fourth\n5. fifth';
    box.setSelectionRange(18, 18);
    const rects = vi.spyOn(HTMLSpanElement.prototype, 'getClientRects').mockImplementation(function (
      this: HTMLSpanElement,
    ) {
      expect(this.previousSibling?.textContent).toBe('1. first\n2. second\n3. ');
      return [new DOMRect(0, 45, 0, 15)] as unknown as DOMRectList;
    });
    newline();
    expect(rects).toHaveBeenCalledOnce();
    expect(box.scrollTop).toBe(20);
    expect(box.value).toContain('3. \n4. third');
    for (const [before, after] of [[32, 32], [100, 39]]) {
      box.scrollTop = before;
      box.dispatchEvent(new InputEvent('input', { bubbles: true }));
      vi.advanceTimersToNextFrame();
      expect(box.scrollTop).toBe(after);
    }
  });

  it('leaves composition, selections and a manual scroll alone', () => {
    box.value = 'line\n'.repeat(10);
    box.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    vi.advanceTimersToNextFrame();
    expect(box.scrollTop).toBe(0);
    box.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    vi.advanceTimersToNextFrame();
    expect(box.scrollTop).toBe(156);
    box.scrollTop = 7;
    box.dispatchEvent(new InputEvent('input', { bubbles: true }));
    box.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
    vi.advanceTimersToNextFrame();
    expect(box.scrollTop).toBe(7);
    box.dispatchEvent(new InputEvent('input', { bubbles: true }));
    box.setSelectionRange(2, 7, 'backward');
    vi.advanceTimersToNextFrame();
    expect(box.scrollTop).toBe(7);
    expect(box.selectionDirection).toBe('backward');
  });
});
