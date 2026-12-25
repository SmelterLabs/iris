/** Maximum editor height (~7 inches at 96 CSS px/in: previous 192px + 480px). */
export const COMPOSER_MAX_HEIGHT_PX = 672;

/** Fallback resting 2-line editor height at 100% text scale (`calc(2lh + 2 * var(--spacing))`). */
export const COMPOSER_DEFAULT_HEIGHT_PX = 47;

/** Minimum vertical space reserved for the transcript above the composer on shorter windows. */
export const COMPOSER_MIN_TRANSCRIPT_PX = 160;

/** Lines the message box rests at: in a chat, and in an empty new chat. */
export const COMPOSER_LINES = 2;
export const COMPOSER_NEW_CHAT_LINES = 3;
/** On a phone, in a chat, until the box is tapped. */
export const COMPOSER_ONE_LINE = 1;

/** Height delta applied per ArrowUp / ArrowDown press on the top-edge resize handle. */
export const COMPOSER_KEY_STEP_PX = 24;

/** Maximum and minimum heights for palettes floating above the composer. */
export const COMPOSER_PALETTE_MAX_PX = 288;
export const COMPOSER_PALETTE_MIN_PX = 96;

/**
 * Compute the natural resting height (`lines` lines) for a composer editor element from its
 * computed typography and vertical padding, so regional text zoom scales it automatically.
 */
export function measureComposerRestingHeight(el: HTMLElement, lines = COMPOSER_LINES): number {
  const style = getComputedStyle(el);
  const lineHeight = Number.parseFloat(style.lineHeight);
  const paddingTop = Number.parseFloat(style.paddingTop) || 0;
  const paddingBottom = Number.parseFloat(style.paddingBottom) || 0;
  if (Number.isFinite(lineHeight) && lineHeight > 0) {
    return Math.ceil(lines * lineHeight + paddingTop + paddingBottom);
  }
  return COMPOSER_DEFAULT_HEIGHT_PX;
}

/**
 * Clamp the composer editor's maximum height to `COMPOSER_MAX_HEIGHT_PX` and the available
 * workspace height so the header, overlays above the composer, and a usable transcript slice
 * remain visible on shorter windows.
 */
export function computeMaxComposerHeight(input: {
  containerHeight: number;
  overheadHeight: number;
  minHeight: number;
  maxCap?: number;
  minTranscriptHeight?: number;
}): number {
  const min = Math.max(1, Math.ceil(input.minHeight));
  const cap = Math.max(min, Math.floor(input.maxCap ?? COMPOSER_MAX_HEIGHT_PX));
  if (!Number.isFinite(input.containerHeight) || input.containerHeight <= 0) {
    return cap;
  }
  const reserve = Math.max(0, input.minTranscriptHeight ?? COMPOSER_MIN_TRANSCRIPT_PX);
  const overhead = Math.max(0, input.overheadHeight);
  const available = Math.floor(input.containerHeight - overhead - reserve);
  return Math.max(min, Math.min(cap, available));
}

export interface ComposerHeightResult {
  /** Pixel height to apply to the editor. */
  height: number;
  /** True when the content exceeds the clamped height and needs internal scrolling. */
  overflow: boolean;
  /** True when no manual floor is active and content fits within the default 2-line height. */
  resting: boolean;
}

/**
 * Resolve the editor height from its measured content height, resting minimum, viewport-clamped
 * maximum, and optional manual drag floor.
 */
export function computeComposerHeight(input: {
  contentHeight: number;
  minHeight: number;
  maxHeight: number;
  manualFloorHeight: number | null;
}): ComposerHeightResult {
  const min = Math.max(1, Math.ceil(input.minHeight));
  const max = Math.max(min, Math.floor(input.maxHeight));
  const content = Math.max(0, Math.ceil(input.contentHeight));
  const floor = input.manualFloorHeight !== null ? Math.max(min, Math.round(input.manualFloorHeight)) : min;
  const desired = Math.max(floor, content);
  const height = Math.max(min, Math.min(max, desired));
  return {
    height,
    overflow: content > height,
    resting: input.manualFloorHeight === null && content <= min,
  };
}

/**
 * Compute the updated manual drag floor during a top-edge pointer drag.
 * Dragging up (`clientY < startY`) increases height; dragging down decreases it.
 * Dragging down to or below `minHeight` clears the manual floor (`null`) and returns to
 * automatic sizing. Dragging down on an already auto-sized composer never locks in a floor.
 */
export function computeDragFloorHeight(input: {
  startHeight: number;
  startY: number;
  clientY: number;
  minHeight: number;
  maxHeight: number;
  contentHeight: number;
  currentFloorHeight: number | null;
}): number | null {
  const min = Math.max(1, Math.ceil(input.minHeight));
  const max = Math.max(min, Math.floor(input.maxHeight));
  const delta = input.startY - input.clientY;
  const raw = Math.round(input.startHeight + delta);
  if (raw <= min) return null;
  if (input.currentFloorHeight === null && raw <= Math.max(min, Math.ceil(input.contentHeight))) {
    return null;
  }
  return Math.max(min, Math.min(max, raw));
}

/**
 * Measure total vertical height inside the chat workspace occupied by fixed elements other
 * than the transcript stage and the active composer editor (header, banners, approval/question
 * cards, attachment chips, composer padding and action bar).
 */
export function measureWorkspaceOverhead(
  workspaceEl: HTMLElement | null,
  activeEditor: HTMLElement | null,
): number {
  if (!workspaceEl) return 0;
  let fixedSiblings = 0;
  for (const child of Array.from(workspaceEl.children)) {
    if (!(child instanceof HTMLElement)) continue;
    if (child.hasAttribute('data-chat-stage') || child.hasAttribute('data-new-chat-extras') || child.hasAttribute('data-chat-drop-overlay')) {
      continue;
    }
    fixedSiblings += child.offsetHeight;
  }
  const editorHeight = activeEditor
    ? Math.max(activeEditor.offsetHeight, Math.round(activeEditor.getBoundingClientRect().height))
    : 0;
  return Math.max(0, fixedSiblings - editorHeight);
}

/**
 * Compute the maximum height available above the composer column for floating palettes
 * (`SlashPalette` / `MentionPalette`), keeping them clear of the chat header.
 */
export function computePaletteMaxHeight(
  stageEl: HTMLElement | null,
  composerColumnEl: HTMLElement | null,
): number | null {
  if (!stageEl || !composerColumnEl) return null;
  const stageTop = stageEl.getBoundingClientRect().top;
  const columnTop = composerColumnEl.getBoundingClientRect().top;
  const available = Math.floor(columnTop - stageTop - 12);
  if (!Number.isFinite(available) || available <= 0) return null;
  return Math.max(COMPOSER_PALETTE_MIN_PX, Math.min(COMPOSER_PALETTE_MAX_PX, available));
}

/** The same below the message box, where the palettes open in a new chat. */
export function computePaletteMaxHeightBelow(
  workspaceEl: HTMLElement | null,
  composerColumnEl: HTMLElement | null,
): number | null {
  if (!workspaceEl || !composerColumnEl) return null;
  const available = Math.floor(
    workspaceEl.getBoundingClientRect().bottom - composerColumnEl.getBoundingClientRect().bottom - 12,
  );
  if (!Number.isFinite(available) || available <= 0) return null;
  return Math.max(COMPOSER_PALETTE_MIN_PX, Math.min(COMPOSER_PALETTE_MAX_PX, available));
}

/**
 * Measure the editor's current content height and apply the resolved auto-grown / floor height
 * in a single synchronous pass, preserving scroll position when scrollable.
 */
export function applyComposerHeight(
  el: HTMLElement,
  opts: { minHeight: number; maxHeight: number; manualFloorHeight: number | null },
): ComposerHeightResult & { contentHeight: number } {
  const prevScrollTop = el.scrollTop;
  el.style.height = '0px';
  el.style.overflowY = 'hidden';
  const contentHeight = el.scrollHeight;
  const result = computeComposerHeight({
    contentHeight,
    minHeight: opts.minHeight,
    maxHeight: opts.maxHeight,
    manualFloorHeight: opts.manualFloorHeight,
  });
  // Leave inline height unset when resting at the default 2-line height so CSS text-scale
  // updates resize the empty composer automatically.
  el.style.height = result.resting ? '' : `${result.height}px`;
  el.style.overflowY = result.overflow ? 'auto' : 'hidden';
  if (!result.overflow && el.scrollHeight <= el.clientHeight) {
    el.scrollTop = 0;
  } else if (el.scrollTop !== prevScrollTop) {
    el.scrollTop = prevScrollTop;
  }
  return { ...result, contentHeight };
}
