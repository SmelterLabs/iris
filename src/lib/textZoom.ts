/**
 * Text size ("zoom") of the three regions that can be sized independently: the chat area,
 * the session sidebar, and the rest of the app (top bar, status bar, workspace rail,
 * Settings, dialogs and menus).
 *
 * A size is a whole percentage. It reaches CSS as the unitless custom property
 * `--iris-text-scale` on the region's root element, which also carries the class
 * `iris-text-scale` (see `app.css`): inside that element every font size, spacing step,
 * row height and icon is derived from the property, so the region grows and shrinks in
 * proportion. Nothing here uses the webview's own page zoom.
 *
 * The app region's scale is placed on `document.documentElement` (`<html>`) while
 * `<body>` carries `.iris-text-scale` and `data-zoom-region="app"`, so `1rem` stays 16px
 * (never double-scaling) and every portal, dialog and menu inherits the app size, while
 * the chat and sidebar roots override `--iris-text-scale` with their own saved sizes.
 *
 * The first half of this file is plain logic with no DOM dependency (limits, stepping,
 * wheel accumulation, scroll anchoring arithmetic). The second half wires that logic to
 * window events.
 */

export type ZoomRegion = 'chat' | 'sidebar' | 'app';

export const ZOOM_REGIONS: readonly ZoomRegion[] = ['chat', 'sidebar', 'app'];

export const TEXT_ZOOM_DEFAULT = 100;
export const TEXT_ZOOM_MIN = 70;
export const TEXT_ZOOM_MAX = 200;
/** Percentage points added or removed by one wheel notch, key press or button. */
export const TEXT_ZOOM_STEP = 10;

/** Name of the custom property a region's sizes derive from. */
export const TEXT_SCALE_PROPERTY = '--iris-text-scale';
/** Attribute that marks a region's root element; its value is the `ZoomRegion`. */
export const ZOOM_REGION_ATTRIBUTE = 'data-zoom-region';
/** Storage key holding the last app text size so `index.html` applies it before first paint. */
export const APP_TEXT_SIZE_STORAGE_KEY = 'iris.appTextSize';

const REGION_LABELS: Record<ZoomRegion, string> = { chat: 'Chat', sidebar: 'Sidebar', app: 'App' };

export function zoomRegionLabel(region: ZoomRegion): string {
  return REGION_LABELS[region];
}

/** Clamp to the allowed range and snap to a whole step. */
export function clampTextZoom(percent: number): number {
  const snapped = Math.round(percent / TEXT_ZOOM_STEP) * TEXT_ZOOM_STEP;
  return Math.max(TEXT_ZOOM_MIN, Math.min(TEXT_ZOOM_MAX, snapped));
}

/** Read a stored value; anything that is not a finite number becomes 100. */
export function parseTextZoom(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return TEXT_ZOOM_DEFAULT;
  return clampTextZoom(raw);
}

/** The size `steps` steps away from `percent` (negative steps shrink), within the limits. */
export function stepTextZoom(percent: number, steps: number): number {
  return clampTextZoom(clampTextZoom(percent) + steps * TEXT_ZOOM_STEP);
}

export function formatTextZoom(percent: number): string {
  return `${clampTextZoom(percent)}%`;
}

/** Text of the indicator shown while a size changes, e.g. `Chat 110%`. */
export function textZoomIndicatorLabel(region: ZoomRegion, percent: number): string {
  return `${zoomRegionLabel(region)} ${formatTextZoom(percent)}`;
}

/** Inline style for a region root that hands the scale to everything inside it. */
export function textScaleStyle(percent: number): string {
  return `${TEXT_SCALE_PROPERTY}: ${clampTextZoom(percent) / 100};`;
}

/** The three sizes as stored in the `ui` section of the config file. */
export interface TextZoomLevels {
  chatTextSize: number;
  sidebarTextSize: number;
  appTextSize: number;
}

const LEVEL_KEYS: Record<ZoomRegion, keyof TextZoomLevels> = {
  chat: 'chatTextSize',
  sidebar: 'sidebarTextSize',
  app: 'appTextSize',
};

/** Config field that stores a region's size. */
export function textZoomKey(region: ZoomRegion): keyof TextZoomLevels {
  return LEVEL_KEYS[region];
}

/** Read all three stored sizes; each falls back to 100 on its own. */
export function parseTextZoomLevels(ui: {
  chatTextSize?: unknown;
  sidebarTextSize?: unknown;
  appTextSize?: unknown;
}): TextZoomLevels {
  return {
    chatTextSize: parseTextZoom(ui.chatTextSize),
    sidebarTextSize: parseTextZoom(ui.sidebarTextSize),
    appTextSize: parseTextZoom(ui.appTextSize),
  };
}

/** The app text size this webview was last given, until the saved preferences have been read. */
export function rememberedAppTextSize(): number {
  try {
    const raw = localStorage.getItem(APP_TEXT_SIZE_STORAGE_KEY);
    if (raw === null || raw === '') return TEXT_ZOOM_DEFAULT;
    return parseTextZoom(Number(raw));
  } catch {
    return TEXT_ZOOM_DEFAULT;
  }
}

/** Apply the app text size to the document root and remember it for the next startup paint. */
export function applyAppTextSize(percent: number): void {
  const clamped = clampTextZoom(percent);
  try {
    if (clamped === TEXT_ZOOM_DEFAULT) {
      localStorage.removeItem(APP_TEXT_SIZE_STORAGE_KEY);
    } else {
      localStorage.setItem(APP_TEXT_SIZE_STORAGE_KEY, String(clamped));
    }
  } catch {
    // No storage: next startup starts at 100% until preferences are read.
  }
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    if (clamped === TEXT_ZOOM_DEFAULT) {
      root.style.removeProperty(TEXT_SCALE_PROPERTY);
    } else {
      root.style.setProperty(TEXT_SCALE_PROPERTY, String(clamped / 100));
    }
  }
}

/** What a zoom action asks for. */
export type TextZoomAction = { kind: 'step'; steps: number } | { kind: 'reset' } | { kind: 'set'; percent: number };

/** The size a region ends up with after an action. */
export function resolveTextZoom(current: number, action: TextZoomAction): number {
  switch (action.kind) {
    case 'step':
      return stepTextZoom(current, action.steps);
    case 'reset':
      return TEXT_ZOOM_DEFAULT;
    case 'set':
      return clampTextZoom(action.percent);
  }
}

/** Apply an action to one region; the other region's size is never touched. */
export function applyTextZoomAction(
  levels: TextZoomLevels,
  region: ZoomRegion,
  action: TextZoomAction,
): TextZoomLevels {
  const key = textZoomKey(region);
  return { ...levels, [key]: resolveTextZoom(levels[key], action) };
}

// ---------------------------------------------------------------------------------------
// Region targeting
// ---------------------------------------------------------------------------------------

/** The part of `Element` region lookup needs; lets tests pass plain objects. */
export interface RegionLookupTarget {
  closest(selector: string): { getAttribute(name: string): string | null } | null;
}

export function parseZoomRegion(raw: unknown): ZoomRegion | null {
  return raw === 'chat' || raw === 'sidebar' || raw === 'app' ? raw : null;
}

/**
 * The region an event target lies in, or null when it is outside any marked region.
 * A target that is not an element counts as outside.
 */
export function zoomRegionOf(target: unknown): ZoomRegion | null {
  const candidate = target as Partial<RegionLookupTarget> | null | undefined;
  if (!candidate || typeof candidate.closest !== 'function') return null;
  const root = candidate.closest(`[${ZOOM_REGION_ATTRIBUTE}]`);
  return root ? parseZoomRegion(root.getAttribute(ZOOM_REGION_ATTRIBUTE)) : null;
}

/**
 * Remembers which region the user last pointed at or focused; the keyboard shortcuts act
 * on it. Whichever of the two happened most recently wins, and leaving both regions keeps
 * the last one.
 */
export function createRegionTracker(initial: ZoomRegion = 'chat') {
  let current = initial;
  return {
    /** Note that the pointer or the focus is now on `target`. */
    note(target: unknown): void {
      const region = zoomRegionOf(target);
      if (region) current = region;
    },
    get region(): ZoomRegion {
      return current;
    },
  };
}

// ---------------------------------------------------------------------------------------
// Wheel accumulation
// ---------------------------------------------------------------------------------------

/** Scroll distance, in pixels, that makes one step. One notch of a classic wheel. */
export const WHEEL_NOTCH_PX = 100;
/**
 * A single event at least this large is a whole notch of a stepped wheel, which reports
 * less than 100 pixels per notch on a scaled display.
 */
export const WHEEL_NOTCH_MIN_PX = 50;
/** A pause this long ends a gesture; what was accumulated before it is dropped. */
export const WHEEL_IDLE_RESET_MS = 250;
/** Steps are never closer together than this, however fast the events arrive. */
export const WHEEL_MIN_STEP_INTERVAL_MS = 50;

const WHEEL_LINE_PX = 40;
const WHEEL_PAGE_PX = 800;

export interface WheelSample {
  deltaY: number;
  /** `WheelEvent.deltaMode`: 0 pixels, 1 lines, 2 pages. */
  deltaMode?: number;
  /** Milliseconds on any monotonic clock, e.g. `Event.timeStamp`. */
  timeStamp: number;
}

/** Wheel distance of one event in pixels, whatever unit the device reports. */
export function wheelDeltaPixels(sample: Pick<WheelSample, 'deltaY' | 'deltaMode'>): number {
  if (!Number.isFinite(sample.deltaY)) return 0;
  if (sample.deltaMode === 1) return sample.deltaY * WHEEL_LINE_PX;
  if (sample.deltaMode === 2) return sample.deltaY * WHEEL_PAGE_PX;
  return sample.deltaY;
}

/**
 * Turns a stream of Ctrl+wheel events into whole steps.
 *
 * A stepped mouse wheel sends one large event per notch: each makes one step. A trackpad
 * pinch or a high-resolution wheel sends many small events: their distance is added up
 * and a step is made each time it reaches one notch, so a single gesture moves the size
 * by about as much as the same distance on a stepped wheel instead of once per event.
 * Accumulated distance is dropped when the direction reverses, when the pointer moves to
 * the other region, and after a pause.
 */
export function createWheelZoomAccumulator() {
  let total = 0;
  let lastRegion: ZoomRegion | null = null;
  let lastTime = Number.NEGATIVE_INFINITY;
  let lastStepTime = Number.NEGATIVE_INFINITY;

  return {
    /** Feed one event. Returns +1 (larger), -1 (smaller) or 0 (no step yet). */
    push(region: ZoomRegion, sample: WheelSample): number {
      const pixels = wheelDeltaPixels(sample);
      if (pixels === 0) return 0;

      const reversed = total !== 0 && Math.sign(total) !== Math.sign(pixels);
      const idle = sample.timeStamp - lastTime > WHEEL_IDLE_RESET_MS;
      if (reversed || idle || region !== lastRegion) total = 0;
      lastRegion = region;
      lastTime = sample.timeStamp;

      const magnitude = Math.abs(pixels);
      total +=
        Math.sign(pixels) * (magnitude >= WHEEL_NOTCH_MIN_PX ? Math.max(magnitude, WHEEL_NOTCH_PX) : magnitude);
      if (Math.abs(total) < WHEEL_NOTCH_PX) return 0;

      total = 0;
      if (sample.timeStamp - lastStepTime < WHEEL_MIN_STEP_INTERVAL_MS) return 0;
      lastStepTime = sample.timeStamp;
      // Wheel up (negative delta) enlarges, like page zoom in a browser.
      return pixels < 0 ? 1 : -1;
    },
    reset(): void {
      total = 0;
      lastRegion = null;
    },
  };
}

// ---------------------------------------------------------------------------------------
// Keeping the reading position
// ---------------------------------------------------------------------------------------

/** Within this distance of the end, a scroller that follows new content stays at the end. */
export const FOLLOW_BOTTOM_GAP_PX = 96;

/** Position of one block of content, relative to the top edge of its scroller. */
export interface AnchorBox {
  top: number;
  height: number;
}

export interface ScrollAnchor {
  /** Index of the block the top edge of the scroller cuts through. */
  index: number;
  /** How far into that block the top edge lies, 0 (its start) to 1 (its end). */
  ratio: number;
  /** Distance from the scroller's top edge to that point; above 0 only for leading space. */
  offset: number;
}

/**
 * Choose what to hold still while the content is resized: the first block that reaches
 * below the top edge of the scroller, and the point inside it that sits on that edge.
 */
export function pickScrollAnchor(boxes: readonly AnchorBox[]): ScrollAnchor | null {
  for (let index = 0; index < boxes.length; index += 1) {
    const box = boxes[index];
    if (box.height <= 0 || box.top + box.height <= 0) continue;
    const ratio = Math.max(0, Math.min(1, -box.top / box.height));
    return { index, ratio, offset: box.top + ratio * box.height };
  }
  return null;
}

/**
 * How much to add to `scrollTop` after the resize so the anchored point is back where it
 * was. `box` is the anchored block's new position.
 */
export function scrollAnchorDelta(anchor: ScrollAnchor, box: AnchorBox): number {
  return box.top + anchor.ratio * box.height - anchor.offset;
}

/**
 * Whether a scroller is close enough to its end to count as following new content. This
 * is the one stick-to-end test: the transcript uses the default gap, the activity window
 * of a turn a smaller one (`activityScroll.ts`).
 */
export function isNearScrollEnd(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
  gap: number = FOLLOW_BOTTOM_GAP_PX,
): boolean {
  return scrollHeight - scrollTop - clientHeight < gap;
}

// ---------------------------------------------------------------------------------------
// DOM wiring
// ---------------------------------------------------------------------------------------

/**
 * Attribute on a scroller inside a region whose reading position is kept when the size
 * changes. The value `follow` marks a scroller that sticks to its end while it is there
 * (the transcript); any other value keeps the top edge in place.
 */
export const ZOOM_SCROLL_ATTRIBUTE = 'data-zoom-scroll';
/** Optional attribute on the element inside a scroller whose children are the blocks. */
export const ZOOM_ANCHORS_ATTRIBUTE = 'data-zoom-anchors';

function boxWithin(scrollerTop: number, el: Element): AnchorBox {
  const rect = el.getBoundingClientRect();
  return { top: rect.top - scrollerTop, height: rect.height };
}

/**
 * Record the reading position of every marked scroller in a region. Call the returned
 * function once the new size has been laid out to put each scroller back.
 */
export function captureReadingPosition(root: ParentNode, region: ZoomRegion): () => void {
  const scrollers = root.querySelectorAll<HTMLElement>(
    `[${ZOOM_REGION_ATTRIBUTE}="${region}"] [${ZOOM_SCROLL_ATTRIBUTE}]`,
  );
  const restores: Array<() => void> = [];

  for (const scroller of scrollers) {
    // `app` wraps `chat` and `sidebar` via `<body>`, so skip scrollers owned by an inner region.
    if (zoomRegionOf(scroller) !== region) continue;
    const follows = scroller.getAttribute(ZOOM_SCROLL_ATTRIBUTE) === 'follow';
    if (follows && isNearScrollEnd(scroller.scrollHeight, scroller.scrollTop, scroller.clientHeight)) {
      restores.push(() => {
        scroller.scrollTop = scroller.scrollHeight;
      });
      continue;
    }
    const holder = scroller.querySelector(`[${ZOOM_ANCHORS_ATTRIBUTE}]`) ?? scroller;
    const blocks = Array.from(holder.children);
    const top = scroller.getBoundingClientRect().top;
    const anchor = pickScrollAnchor(blocks.map((block) => boxWithin(top, block)));
    if (!anchor) continue;
    const block = blocks[anchor.index];
    restores.push(() => {
      if (!block.isConnected) return;
      const delta = scrollAnchorDelta(anchor, boxWithin(scroller.getBoundingClientRect().top, block));
      if (Math.abs(delta) >= 0.5) scroller.scrollTop += delta;
    });
  }

  return () => {
    for (const restore of restores) restore();
  };
}

export interface TextZoomInputHandlers {
  /** A Ctrl+wheel gesture over a region added up to one step: +1 larger, -1 smaller. */
  onStep: (region: ZoomRegion, direction: number) => void;
}

export interface TextZoomInput {
  /** The region the keyboard shortcuts act on. */
  activeRegion(): ZoomRegion;
  destroy(): void;
}

function isZoomModifier(e: { ctrlKey: boolean; metaKey: boolean }): boolean {
  return e.ctrlKey || e.metaKey;
}

/**
 * Listen for Ctrl+wheel anywhere in the window.
 *
 * Two wheel listeners share the work so that ordinary scrolling is never held up:
 *
 * - A passive one is always attached. It does the zooming and costs scrolling nothing.
 * - A non-passive one, the only kind that may cancel the webview's own page zoom, is
 *   attached just while Ctrl (or Cmd) is held, and removed when the key is released or
 *   the window loses focus. It cancels every Ctrl+wheel event wherever the pointer is.
 *
 * A trackpad pinch arrives as Ctrl+wheel without any key press; the first such event arms
 * the cancelling listener for the rest of the gesture.
 */
export function installTextZoomInput(win: Window, handlers: TextZoomInputHandlers): TextZoomInput {
  const accumulator = createWheelZoomAccumulator();
  const tracker = createRegionTracker();
  const passive: AddEventListenerOptions = { passive: true, capture: true };
  const blocking: AddEventListenerOptions = { passive: false, capture: true };
  let armed = false;

  function cancelPageZoom(e: WheelEvent) {
    if (isZoomModifier(e) && e.cancelable) e.preventDefault();
  }

  function arm() {
    if (armed) return;
    armed = true;
    win.addEventListener('wheel', cancelPageZoom, blocking);
  }

  function disarm() {
    if (!armed) return;
    armed = false;
    win.removeEventListener('wheel', cancelPageZoom, blocking);
  }

  function handleWheel(e: WheelEvent) {
    if (!isZoomModifier(e)) {
      disarm();
      return;
    }
    arm();
    const region = zoomRegionOf(e.target);
    if (!region) {
      accumulator.reset();
      return;
    }
    tracker.note(e.target);
    const direction = accumulator.push(region, e);
    if (direction !== 0) handlers.onStep(region, direction);
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Control' || e.key === 'Meta') arm();
  }

  function handleKeyup(e: KeyboardEvent) {
    if (e.key === 'Control' || e.key === 'Meta') disarm();
  }

  function handleBlur() {
    disarm();
    accumulator.reset();
  }

  function noteTarget(e: Event) {
    tracker.note(e.target);
  }

  win.addEventListener('wheel', handleWheel, passive);
  win.addEventListener('keydown', handleKeydown, true);
  win.addEventListener('keyup', handleKeyup, true);
  win.addEventListener('blur', handleBlur);
  win.addEventListener('pointerover', noteTarget, passive);
  win.addEventListener('focusin', noteTarget, true);

  return {
    activeRegion: () => tracker.region,
    destroy() {
      disarm();
      win.removeEventListener('wheel', handleWheel, passive);
      win.removeEventListener('keydown', handleKeydown, true);
      win.removeEventListener('keyup', handleKeyup, true);
      win.removeEventListener('blur', handleBlur);
      win.removeEventListener('pointerover', noteTarget, passive);
      win.removeEventListener('focusin', noteTarget, true);
    },
  };
}
