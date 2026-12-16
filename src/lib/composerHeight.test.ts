// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  COMPOSER_DEFAULT_HEIGHT_PX,
  COMPOSER_MAX_HEIGHT_PX,
  COMPOSER_MIN_TRANSCRIPT_PX,
  applyComposerHeight,
  computeComposerHeight,
  computeDragFloorHeight,
  computeMaxComposerHeight,
  computePaletteMaxHeight,
  measureComposerRestingHeight,
  measureWorkspaceOverhead,
} from './composerHeight';

describe('computeMaxComposerHeight', () => {
  it('reaches the full 672px cap on tall desktop windows', () => {
    expect(
      computeMaxComposerHeight({
        containerHeight: 1000,
        overheadHeight: 112,
        minHeight: 47,
      }),
    ).toBe(COMPOSER_MAX_HEIGHT_PX);
  });

  it('clamps below 672px on shorter windows while preserving overhead and transcript space', () => {
    expect(
      computeMaxComposerHeight({
        containerHeight: 560,
        overheadHeight: 112,
        minHeight: 47,
      }),
    ).toBe(560 - 112 - COMPOSER_MIN_TRANSCRIPT_PX);
  });

  it('never drops below the resting 2-line minimum on very small windows', () => {
    expect(
      computeMaxComposerHeight({
        containerHeight: 240,
        overheadHeight: 160,
        minHeight: 47,
      }),
    ).toBe(47);
  });

  it('falls back to the 672px cap when container height is unmeasured', () => {
    expect(
      computeMaxComposerHeight({
        containerHeight: 0,
        overheadHeight: 0,
        minHeight: 47,
      }),
    ).toBe(COMPOSER_MAX_HEIGHT_PX);
  });
});

describe('computeComposerHeight', () => {
  it('stays resting at the default 2-line height for empty or short content', () => {
    expect(
      computeComposerHeight({
        contentHeight: 28,
        minHeight: 47,
        maxHeight: 672,
        manualFloorHeight: null,
      }),
    ).toEqual({ height: 47, overflow: false, resting: true });

    expect(
      computeComposerHeight({
        contentHeight: 47,
        minHeight: 47,
        maxHeight: 672,
        manualFloorHeight: null,
      }),
    ).toEqual({ height: 47, overflow: false, resting: true });
  });

  it('auto-grows with content up to maxHeight and enables overflow beyond it', () => {
    expect(
      computeComposerHeight({
        contentHeight: 260,
        minHeight: 47,
        maxHeight: 672,
        manualFloorHeight: null,
      }),
    ).toEqual({ height: 260, overflow: false, resting: false });

    expect(
      computeComposerHeight({
        contentHeight: 920,
        minHeight: 47,
        maxHeight: 672,
        manualFloorHeight: null,
      }),
    ).toEqual({ height: 672, overflow: true, resting: false });
  });

  it('treats a manual drag height as the active floor while still allowing auto-grow above it', () => {
    expect(
      computeComposerHeight({
        contentHeight: 47,
        minHeight: 47,
        maxHeight: 672,
        manualFloorHeight: 240,
      }),
    ).toEqual({ height: 240, overflow: false, resting: false });

    expect(
      computeComposerHeight({
        contentHeight: 420,
        minHeight: 47,
        maxHeight: 672,
        manualFloorHeight: 240,
      }),
    ).toEqual({ height: 420, overflow: false, resting: false });

    // Clamps the manual floor if the viewport shrinks below it.
    expect(
      computeComposerHeight({
        contentHeight: 47,
        minHeight: 47,
        maxHeight: 300,
        manualFloorHeight: 500,
      }),
    ).toEqual({ height: 300, overflow: false, resting: false });
  });
});

describe('computeDragFloorHeight', () => {
  it('increases height when dragging upward and clamps at maxHeight', () => {
    expect(
      computeDragFloorHeight({
        startHeight: 47,
        startY: 500,
        clientY: 320,
        minHeight: 47,
        maxHeight: 672,
        contentHeight: 47,
        currentFloorHeight: null,
      }),
    ).toBe(227);

    expect(
      computeDragFloorHeight({
        startHeight: 47,
        startY: 900,
        clientY: 50,
        minHeight: 47,
        maxHeight: 672,
        contentHeight: 47,
        currentFloorHeight: null,
      }),
    ).toBe(672);
  });

  it('clears the manual floor when dragged down to or below minHeight', () => {
    expect(
      computeDragFloorHeight({
        startHeight: 240,
        startY: 300,
        clientY: 493,
        minHeight: 47,
        maxHeight: 672,
        contentHeight: 47,
        currentFloorHeight: 240,
      }),
    ).toBeNull();

    expect(
      computeDragFloorHeight({
        startHeight: 240,
        startY: 300,
        clientY: 600,
        minHeight: 47,
        maxHeight: 672,
        contentHeight: 47,
        currentFloorHeight: 240,
      }),
    ).toBeNull();
  });

  it('does not lock in a hidden floor when dragging down on an auto-grown composer', () => {
    expect(
      computeDragFloorHeight({
        startHeight: 220,
        startY: 400,
        clientY: 460,
        minHeight: 47,
        maxHeight: 672,
        contentHeight: 220,
        currentFloorHeight: null,
      }),
    ).toBeNull();
  });
});

describe('DOM measurement helpers', () => {
  it('computes 2-line resting height from computed line-height and padding, with fallback', () => {
    const el = document.createElement('textarea');
    document.body.append(el);
    expect(measureComposerRestingHeight(el)).toBe(COMPOSER_DEFAULT_HEIGHT_PX);

    el.style.lineHeight = '19.5px';
    el.style.paddingTop = '4px';
    el.style.paddingBottom = '4px';
    expect(measureComposerRestingHeight(el)).toBe(47);

    // Scales cleanly when chat text zoom increases line-height and padding.
    el.style.lineHeight = '23.4px';
    el.style.paddingTop = '4.8px';
    el.style.paddingBottom = '4.8px';
    expect(measureComposerRestingHeight(el)).toBe(57);
    el.remove();
  });

  it('measures non-stage, non-editor workspace overhead', () => {
    const workspace = document.createElement('div');
    const header = document.createElement('div');
    const stage = document.createElement('div');
    stage.setAttribute('data-chat-stage', '');
    const overlay = document.createElement('div');
    overlay.setAttribute('data-chat-drop-overlay', '');
    const composerArea = document.createElement('div');
    const editor = document.createElement('textarea');
    composerArea.append(editor);
    workspace.append(header, stage, overlay, composerArea);

    Object.defineProperty(header, 'offsetHeight', { value: 38 });
    Object.defineProperty(stage, 'offsetHeight', { value: 600 });
    Object.defineProperty(overlay, 'offsetHeight', { value: 800 });
    Object.defineProperty(composerArea, 'offsetHeight', { value: 121 });
    Object.defineProperty(editor, 'offsetHeight', { value: 47 });

    expect(measureWorkspaceOverhead(workspace, editor)).toBe(38 + (121 - 47));
  });

  it('bounds floating palette height to the available space above the composer column', () => {
    const stage = document.createElement('div');
    const col = document.createElement('div');
    stage.getBoundingClientRect = () => new DOMRect(0, 40, 800, 200);
    col.getBoundingClientRect = () => new DOMRect(0, 210, 800, 600);
    expect(computePaletteMaxHeight(stage, col)).toBe(158);

    // Respects the upper cap when plenty of vertical room is available.
    col.getBoundingClientRect = () => new DOMRect(0, 700, 800, 120);
    expect(computePaletteMaxHeight(stage, col)).toBe(288);
  });

  it('applies height and overflow while leaving resting inline height unset', () => {
    const el = document.createElement('textarea');
    let scrollHeight = 47;
    Object.defineProperty(el, 'scrollHeight', { get: () => scrollHeight });
    Object.defineProperty(el, 'clientHeight', { value: 47 });

    const resting = applyComposerHeight(el, { minHeight: 47, maxHeight: 672, manualFloorHeight: null });
    expect(resting).toEqual({ height: 47, contentHeight: 47, overflow: false, resting: true });
    expect(el.style.height).toBe('');
    expect(el.style.overflowY).toBe('hidden');

    scrollHeight = 820;
    const capped = applyComposerHeight(el, { minHeight: 47, maxHeight: 672, manualFloorHeight: null });
    expect(capped).toEqual({ height: 672, contentHeight: 820, overflow: true, resting: false });
    expect(el.style.height).toBe('672px');
    expect(el.style.overflowY).toBe('auto');
  });
});
