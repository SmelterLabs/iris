// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHECK_SESSION } from '../../dev/chatWidthFixtures';
import {
  COMPOSER_DEFAULT_HEIGHT_PX,
  COMPOSER_KEY_STEP_PX,
  COMPOSER_MAX_HEIGHT_PX,
  COMPOSER_MIN_TRANSCRIPT_PX,
} from '../composerHeight';
import ChatWorkspace from './ChatWorkspace.svelte';

const LINE_HEIGHT = 19.5;
const VERTICAL_PADDING = 8;

function linesHeight(text: string): number {
  const lines = Math.max(2, text.split('\n').length);
  return Math.ceil(lines * LINE_HEIGHT + VERTICAL_PADDING);
}

function pointerEvent(type: string, init: { clientY: number; button?: number; pointerId?: number }): PointerEvent {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: init.button ?? 0,
    clientY: init.clientY,
  }) as PointerEvent;
  Object.defineProperty(event, 'pointerId', { value: init.pointerId ?? 1 });
  return event;
}

let chat: ReturnType<typeof mount>;
let props: {
  session: typeof CHECK_SESSION & { localOnly?: boolean };
  draft: string;
  onSend: () => Promise<void>;
};
let workspace: HTMLElement;
let textarea: HTMLTextAreaElement;
let mentionEl: HTMLDivElement;
let handle: HTMLElement;
let workspaceHeight: number;
let headerHeight: number;
let composerChromeHeight: number;
let sendMock: ReturnType<typeof vi.fn<() => Promise<void>>>;

function currentEditorHeight(el: HTMLElement): number {
  const inlinePx = Number.parseFloat(el.style.height);
  return Number.isFinite(inlinePx) && inlinePx > 0 ? inlinePx : 47;
}

function installLayoutMocks() {
  workspace = document.querySelector<HTMLElement>('[data-folder-drop="chat"]')!;
  textarea = document.querySelector<HTMLTextAreaElement>('[data-composer] textarea')!;
  mentionEl = document.querySelector<HTMLDivElement>('[data-composer] [contenteditable="plaintext-only"]')!;
  handle = document.querySelector<HTMLElement>('[data-composer-resize]')!;

  const header = workspace.querySelector<HTMLElement>('[data-chat-header]')!;
  const composerArea = workspace.querySelector<HTMLElement>('.iris-chat-static-gutter:not([data-task-room-probe])')!;

  textarea.style.lineHeight = `${LINE_HEIGHT}px`;
  textarea.style.paddingTop = '4px';
  textarea.style.paddingBottom = '4px';
  mentionEl.style.lineHeight = `${LINE_HEIGHT}px`;
  mentionEl.style.paddingTop = '4px';
  mentionEl.style.paddingBottom = '4px';

  Object.defineProperty(workspace, 'clientHeight', {
    configurable: true,
    get: () => workspaceHeight,
  });
  Object.defineProperty(header, 'offsetHeight', {
    configurable: true,
    get: () => headerHeight,
  });
  Object.defineProperty(composerArea, 'offsetHeight', {
    configurable: true,
    get: () => {
      const active = mentionEl.hidden ? textarea : mentionEl;
      return composerChromeHeight + currentEditorHeight(active);
    },
  });

  Object.defineProperties(textarea, {
    scrollHeight: {
      configurable: true,
      get: () => linesHeight(textarea.value),
    },
    clientHeight: {
      configurable: true,
      get: () => currentEditorHeight(textarea),
    },
    offsetHeight: {
      configurable: true,
      get: () => currentEditorHeight(textarea),
    },
  });
  textarea.getBoundingClientRect = () => new DOMRect(0, 0, 600, currentEditorHeight(textarea));

  Object.defineProperties(mentionEl, {
    scrollHeight: {
      configurable: true,
      get: () => linesHeight(mentionEl.textContent ?? ''),
    },
    clientHeight: {
      configurable: true,
      get: () => currentEditorHeight(mentionEl),
    },
    offsetHeight: {
      configurable: true,
      get: () => currentEditorHeight(mentionEl),
    },
  });
  mentionEl.getBoundingClientRect = () => new DOMRect(0, 0, 600, currentEditorHeight(mentionEl));
}

beforeEach(() => {
  workspaceHeight = 1000;
  headerHeight = 38;
  composerChromeHeight = 74;
  sendMock = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const noop = vi.fn();
  const stateProps = $state({
    session: { ...CHECK_SESSION, localOnly: true },
    hostName: 'Host',
    historyVersion: 0,
    activeRun: null,
    draft: '',
    skills: [],
    attachments: [],
    hosts: [],
    agents: [],
    projects: [],
    favoriteModels: [],
    // Something was said here: the box has the size it has in a chat, not in an empty new one.
    spokenLines: [{ id: 1, chat: '', speaker: 'voice' as const, text: 'Hello', at: 1 }],
    loadingSkills: false,
    modelOptions: null,
    loadingModelOptions: false,
    onDraftChange: (text: string) => {
      stateProps.draft = text;
    },
    onAttachmentsPatch: noop,
    onSelectAgent: noop,
    onSelectFolder: noop,
    onSend: sendMock,
    onSteer: noop,
    onStop: noop,
    onApprove: noop,
    onDismissRun: noop,
    onSelectModel: noop,
    onRefreshModels: noop,
    onToggleFavoriteModel: noop,
    onNewSession: noop,
    onForkSession: noop,
    onRenameSession: noop,
  });
  props = stateProps;
  chat = mount(ChatWorkspace, { target: document.body, props: stateProps });
  flushSync();
  installLayoutMocks();
});

afterEach(async () => {
  await unmount(chat);
  vi.restoreAllMocks();
});

describe('composer auto-grow and top-edge drag resize', () => {
  it('keeps the default 2-line resting height on empty and short drafts with no native resize-y', () => {
    expect(textarea.style.height).toBe('');
    expect(textarea.style.overflowY).toBe('hidden');
    expect(textarea.className).toContain('resize-none');
    expect(textarea.className).not.toContain('resize-y');
    expect(mentionEl.className).toContain('resize-none');
    expect(mentionEl.className).not.toContain('resize-y');
    expect(handle).toBeTruthy();

    textarea.value = 'line 1\nline 2';
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSync();
    expect(textarea.style.height).toBe('');
    expect(textarea.style.overflowY).toBe('hidden');
  });

  it('auto-grows on multiline input up to 672px and enables internal scrolling past the cap', () => {
    const tenLines = Array.from({ length: 10 }, (_, i) => `Line ${i + 1}`).join('\n');
    textarea.value = tenLines;
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSync();

    expect(textarea.style.height).toBe(`${linesHeight(tenLines)}px`);
    expect(textarea.style.overflowY).toBe('hidden');

    const fiftyLines = Array.from({ length: 50 }, (_, i) => `Line ${i + 1}`).join('\n');
    textarea.value = fiftyLines;
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSync();

    expect(textarea.style.height).toBe(`${COMPOSER_MAX_HEIGHT_PX}px`);
    expect(textarea.style.overflowY).toBe('auto');
  });

  it('clamps max height dynamically on shorter viewports and responds to window resize', () => {
    workspaceHeight = 520;
    const expectedMax = 520 - headerHeight - composerChromeHeight - COMPOSER_MIN_TRANSCRIPT_PX;

    const fiftyLines = Array.from({ length: 50 }, (_, i) => `Line ${i + 1}`).join('\n');
    textarea.value = fiftyLines;
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSync();

    expect(textarea.style.height).toBe(`${expectedMax}px`);
    expect(textarea.style.overflowY).toBe('auto');

    // Expanding the window lets the composer grow all the way up to 672px.
    workspaceHeight = 1100;
    window.dispatchEvent(new Event('resize'));
    flushSync();

    expect(textarea.style.height).toBe(`${COMPOSER_MAX_HEIGHT_PX}px`);
    expect(textarea.style.overflowY).toBe('auto');
  });

  it('shrinks cleanly back to resting height on deletion and when sending a message', async () => {
    const twelveLines = Array.from({ length: 12 }, (_, i) => `Line ${i + 1}`).join('\n');
    textarea.value = twelveLines;
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSync();
    expect(textarea.style.height).toBe(`${linesHeight(twelveLines)}px`);

    // Delete back to a single line.
    textarea.value = 'short';
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSync();
    expect(textarea.style.height).toBe('');
    expect(textarea.style.overflowY).toBe('hidden');

    // Grow again, then send via Enter.
    textarea.value = twelveLines;
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSync();
    expect(textarea.style.height).toBe(`${linesHeight(twelveLines)}px`);

    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await Promise.resolve();
    flushSync();

    expect(sendMock).toHaveBeenCalledOnce();
    expect(props.draft).toBe('');
    expect(textarea.style.height).toBe('');
    expect(textarea.style.overflowY).toBe('hidden');
  });

  it('recomputes auto-grown height cleanly when switching sessions with different draft lengths', () => {
    const longDraft = Array.from({ length: 14 }, (_, i) => `Session A line ${i + 1}`).join('\n');
    props.draft = longDraft;
    flushSync();
    expect(textarea.style.height).toBe(`${linesHeight(longDraft)}px`);

    // Switch to another session with an empty draft.
    props.session = { ...CHECK_SESSION, id: 'session-b', localOnly: true };
    props.draft = '';
    flushSync();
    expect(textarea.style.height).toBe('');

    // Switch back to a session with a 6-line draft.
    const mediumDraft = Array.from({ length: 6 }, (_, i) => `Session C line ${i + 1}`).join('\n');
    props.session = { ...CHECK_SESSION, id: 'session-c', localOnly: true };
    props.draft = mediumDraft;
    flushSync();
    expect(textarea.style.height).toBe(`${linesHeight(mediumDraft)}px`);
  });

  it('supports top-edge pointer drag up/down, floor auto-grow, clamping, and double-click reset', () => {
    const capture = vi.fn();
    const release = vi.fn();
    handle.setPointerCapture = capture;
    handle.releasePointerCapture = release;
    handle.hasPointerCapture = vi.fn().mockReturnValue(true);

    // Drag upward by 200px from resting 47px -> 247px.
    handle.dispatchEvent(pointerEvent('pointerdown', { clientY: 600 }));
    flushSync();
    expect(capture).toHaveBeenCalledWith(1);
    expect(document.querySelector('[data-composer]')?.classList.contains('iris-composer-resizing')).toBe(true);

    handle.dispatchEvent(pointerEvent('pointermove', { clientY: 400 }));
    flushSync();
    expect(textarea.style.height).toBe('247px');

    // Drag upward far past the max -> clamps at 672px.
    handle.dispatchEvent(pointerEvent('pointermove', { clientY: -400 }));
    flushSync();
    expect(textarea.style.height).toBe(`${COMPOSER_MAX_HEIGHT_PX}px`);

    // Drag back to 247px and release.
    handle.dispatchEvent(pointerEvent('pointermove', { clientY: 400 }));
    handle.dispatchEvent(pointerEvent('pointerup', { clientY: 400 }));
    flushSync();
    expect(release).toHaveBeenCalledWith(1);
    expect(document.querySelector('[data-composer]')?.classList.contains('iris-composer-resizing')).toBe(false);
    expect(textarea.style.height).toBe('247px');

    // Manual drag height acts as active floor: taller content still auto-grows above it.
    const twentyLines = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join('\n');
    textarea.value = twentyLines;
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSync();
    expect(textarea.style.height).toBe(`${linesHeight(twentyLines)}px`);

    // Deleting back to empty shrinks to the manual drag floor (247px), not 47px.
    textarea.value = '';
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSync();
    expect(textarea.style.height).toBe('247px');

    // Double-clicking the handle clears the manual floor and returns to resting auto height.
    handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    flushSync();
    expect(textarea.style.height).toBe('');

    // Dragging up and then back down past the default height also clears the manual floor.
    handle.dispatchEvent(pointerEvent('pointerdown', { clientY: 600 }));
    handle.dispatchEvent(pointerEvent('pointermove', { clientY: 450 }));
    flushSync();
    expect(textarea.style.height).toBe('197px');

    handle.dispatchEvent(pointerEvent('pointermove', { clientY: 620 }));
    handle.dispatchEvent(pointerEvent('pointerup', { clientY: 620 }));
    flushSync();
    expect(textarea.style.height).toBe('');
  });

  it('keeps textarea and contenteditable mention editor in full height, drag, and scroll parity', () => {
    const token = '@model:google/gemini-4-neon';
    const multiPlain = Array.from({ length: 8 }, (_, i) => `Line ${i + 1}`).join('\n');
    props.draft = multiPlain;
    flushSync();

    const expectedEightLines = `${linesHeight(multiPlain)}px`;
    expect(textarea.hidden).toBe(false);
    expect(mentionEl.hidden).toBe(true);
    expect(textarea.style.height).toBe(expectedEightLines);

    // Inserting a recognised @model mention switches to mentionEl with identical height.
    const multiMention = `${token} ${multiPlain}`;
    props.draft = multiMention;
    flushSync();

    expect(textarea.hidden).toBe(true);
    expect(mentionEl.hidden).toBe(false);
    expect(mentionEl.style.height).toBe(expectedEightLines);

    // A late input event on the hidden textarea (scrollHeight === 0) must not clobber mentionEl.
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSync();
    expect(mentionEl.style.height).toBe(expectedEightLines);

    // Dragging the handle while mentionEl is active sets a manual floor for both editors.
    handle.setPointerCapture = vi.fn();
    handle.releasePointerCapture = vi.fn();
    handle.dispatchEvent(pointerEvent('pointerdown', { clientY: 500 }));
    handle.dispatchEvent(pointerEvent('pointermove', { clientY: 340 }));
    handle.dispatchEvent(pointerEvent('pointerup', { clientY: 340 }));
    flushSync();

    const draggedHeight = `${linesHeight(multiPlain) + 160}px`;
    expect(mentionEl.style.height).toBe(draggedHeight);
    expect(textarea.style.height).toBe(draggedHeight);

    // Adding enough lines in mentionEl past 672px caps and enables internal scroll.
    const fiftyMention = `${token}\n` + Array.from({ length: 49 }, (_, i) => `Detail ${i + 1}`).join('\n');
    props.draft = fiftyMention;
    flushSync();

    expect(mentionEl.style.height).toBe(`${COMPOSER_MAX_HEIGHT_PX}px`);
    expect(mentionEl.style.overflowY).toBe('auto');

    // Removing the @model mention returns to textarea with the exact same height and floor.
    props.draft = 'short plain text';
    flushSync();

    expect(textarea.hidden).toBe(false);
    expect(mentionEl.hidden).toBe(true);
    expect(textarea.style.height).toBe(draggedHeight);

    // Double-click reset returns textarea to resting height.
    handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    flushSync();
    expect(textarea.style.height).toBe('');
    expect(mentionEl.style.height).toBe('');
  });

  it('supports keyboard resize on the top-edge handle and bounds floating palette height', () => {
    const stage = workspace.querySelector<HTMLElement>('[data-chat-stage]')!;
    const column = workspace.querySelector<HTMLElement>('.iris-composer-column')!;
    stage.getBoundingClientRect = () => new DOMRect(0, 38, 800, 180);
    column.getBoundingClientRect = () => new DOMRect(0, 218, 800, 740);

    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    flushSync();
    expect(textarea.style.height).toBe(`${COMPOSER_DEFAULT_HEIGHT_PX + COMPOSER_KEY_STEP_PX}px`);
    expect(column.style.getPropertyValue('--iris-palette-max-h')).toBe('168px');

    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    flushSync();
    expect(textarea.style.height).toBe(`${COMPOSER_MAX_HEIGHT_PX}px`);

    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    flushSync();
    expect(textarea.style.height).toBe('');
  });

  it('syncs height at most once per keystroke without 0px collapses or palette geometry reads while palettes are closed', () => {
    const stage = workspace.querySelector<HTMLElement>('[data-chat-stage]')!;
    const column = workspace.querySelector<HTMLElement>('.iris-composer-column')!;
    const stageRect = vi.fn(() => new DOMRect(0, 38, 800, 600));
    const columnRect = vi.fn(() => new DOMRect(0, 638, 800, 120));
    stage.getBoundingClientRect = stageRect;
    column.getBoundingClientRect = columnRect;

    let scrollHeightReads = 0;
    Object.defineProperty(textarea, 'scrollHeight', {
      configurable: true,
      get: () => {
        scrollHeightReads += 1;
        return linesHeight(textarea.value);
      },
    });

    const styleHeightWrites: string[] = [];
    Object.defineProperty(textarea.style, 'height', {
      configurable: true,
      get: () => textarea.style.getPropertyValue('height'),
      set: (value: string) => {
        styleHeightWrites.push(value);
        if (value === '') textarea.style.removeProperty('height');
        else textarea.style.setProperty('height', value);
      },
    });

    try {
      let text = '';
      const lines = 10;
      let keystrokes = 0;
      for (let i = 0; i < lines; i += 1) {
        for (const ch of `line ${i}`) {
          text += ch;
          keystrokes += 1;
          textarea.value = text;
          textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
          flushSync();
        }
        if (i < lines - 1) {
          text += '\n';
          keystrokes += 1;
          textarea.value = text;
          textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertLineBreak' }));
          flushSync();
        }
      }

      // At most 1 scrollHeight read per keystroke (no double sync from $effect, no post-write re-read).
      expect(scrollHeightReads).toBeLessThanOrEqual(keystrokes);
      // Never collapses the live flex textarea to 0px while typing forward.
      expect(styleHeightWrites).not.toContain('0px');
      // Only writes style.height when the line count actually changes (lines 3..10 = 8 transitions).
      expect(styleHeightWrites.length).toBeLessThanOrEqual(lines);
      // Never measures palette geometry while both SlashPalette and MentionPalette are closed.
      expect(stageRect).not.toHaveBeenCalled();
      expect(columnRect).not.toHaveBeenCalled();
      expect(textarea.style.height).toBe(`${linesHeight(text)}px`);

      // Opening the slash palette measures palette max-height immediately.
      textarea.value = '/';
      textarea.selectionStart = 1;
      textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
      flushSync();
      expect(stageRect).toHaveBeenCalled();
      expect(columnRect).toHaveBeenCalled();
      expect(column.style.getPropertyValue('--iris-palette-max-h')).toBe('288px');
    } finally {
      delete (textarea.style as unknown as Record<string, unknown>).height;
    }
  });

  it('locks outer composer minHeight around 0px shrink probes and skips probing when cleared to empty or capped', () => {
    const composerBox = document.querySelector<HTMLElement>('[data-composer]')!;
    Object.defineProperty(composerBox, 'offsetHeight', { configurable: true, get: () => 280 });

    const twelveLines = Array.from({ length: 12 }, (_, i) => `Line ${i + 1}`).join('\n');
    textarea.value = twelveLines;
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    flushSync();
    expect(textarea.style.height).toBe(`${linesHeight(twelveLines)}px`);

    const minHeightsDuringZeroProbe: string[] = [];
    let zeroProbes = 0;
    Object.defineProperty(textarea.style, 'height', {
      configurable: true,
      get: () => textarea.style.getPropertyValue('height'),
      set: (value: string) => {
        if (value === '0px') {
          zeroProbes += 1;
          minHeightsDuringZeroProbe.push(composerBox.style.minHeight);
        }
        if (value === '') textarea.style.removeProperty('height');
        else textarea.style.setProperty('height', value);
      },
    });

    try {
      // Deleting back to 5 lines shrinks accurately while locking composerBox.style.minHeight.
      const fiveLines = Array.from({ length: 5 }, (_, i) => `Line ${i + 1}`).join('\n');
      textarea.value = fiveLines;
      textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
      flushSync();
      expect(textarea.style.height).toBe(`${linesHeight(fiveLines)}px`);
      expect(zeroProbes).toBe(1);
      expect(minHeightsDuringZeroProbe).toEqual(['280px']);
      expect(composerBox.style.minHeight).toBe('');

      // Clearing to empty resets to resting height without a 0px collapse probe.
      zeroProbes = 0;
      textarea.value = '';
      textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
      flushSync();
      expect(textarea.style.height).toBe('');
      expect(zeroProbes).toBe(0);

      // Once capped at maxHeight with overflow scroll, typing more lines skips scrollHeight probes.
      const fiftyLines = Array.from({ length: 50 }, (_, i) => `Line ${i + 1}`).join('\n');
      textarea.value = fiftyLines;
      textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
      flushSync();
      expect(textarea.style.height).toBe(`${COMPOSER_MAX_HEIGHT_PX}px`);
      expect(textarea.style.overflowY).toBe('auto');

      let cappedReads = 0;
      Object.defineProperty(textarea, 'scrollHeight', {
        configurable: true,
        get: () => {
          cappedReads += 1;
          return linesHeight(textarea.value);
        },
      });
      textarea.value = `${fiftyLines}\nLine 51`;
      textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
      flushSync();
      expect(cappedReads).toBe(0);
      expect(textarea.style.height).toBe(`${COMPOSER_MAX_HEIGHT_PX}px`);
    } finally {
      delete (textarea.style as unknown as Record<string, unknown>).height;
    }
  });

  it('invalidates cached resting height when chat text zoom scale changes', () => {
    const zoomHost = document.createElement('div');
    zoomHost.setAttribute('data-zoom-region', 'chat');
    zoomHost.style.setProperty('--iris-text-scale', '1');
    workspace.parentElement!.insertBefore(zoomHost, workspace);
    zoomHost.appendChild(workspace);

    textarea.value = 'a\nb';
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    flushSync();
    expect(textarea.style.height).toBe('');

    // Increase chat text zoom and scale typography.
    zoomHost.style.setProperty('--iris-text-scale', '1.5');
    textarea.style.lineHeight = '29.25px';
    textarea.style.paddingTop = '6px';
    textarea.style.paddingBottom = '6px';
    textarea.value = 'a\nb\nc';
    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, get: () => 100 });
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    flushSync();
    expect(textarea.style.height).toBe('100px');

    // Deleting back within the zoomed 2-line resting height (ceil(2*29.25 + 12) = 71px) returns to resting.
    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, get: () => 71 });
    textarea.value = 'a\nb';
    textarea.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    flushSync();
    expect(textarea.style.height).toBe('');
  });
});
