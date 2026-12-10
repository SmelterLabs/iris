/**
 * Decisions of a single-row strip that scrolls sideways when its items do not fit
 * (`components/OverflowRow.svelte`): which edges hide items, what a mouse wheel does, and
 * where to scroll so one item is in view. Plain functions over numbers, no DOM.
 */

/** The scroll figures of the row, as the scrolling element reports them. */
export interface RowMetrics {
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
}

export interface OverflowEdges {
  /** Items are hidden past the left edge. */
  left: boolean;
  /** Items are hidden past the right edge. */
  right: boolean;
}

/** Sub-pixel layouts report positions that are off by a fraction; ignore less than this. */
const EDGE_TOLERANCE_PX = 1;

/** Pixels one wheel "line" scrolls, for wheels that report lines instead of pixels. */
const WHEEL_LINE_PX = 16;

function maxScrollLeft(m: RowMetrics): number {
  return Math.max(0, m.scrollWidth - m.clientWidth);
}

function clampScrollLeft(m: RowMetrics, left: number): number {
  return Math.min(maxScrollLeft(m), Math.max(0, left));
}

export function overflowEdges(m: RowMetrics): OverflowEdges {
  const max = maxScrollLeft(m);
  return {
    left: m.scrollLeft > EDGE_TOLERANCE_PX,
    right: m.scrollLeft < max - EDGE_TOLERANCE_PX,
  };
}

/** The parts of a wheel event the row looks at. */
export interface WheelInput {
  deltaX: number;
  deltaY: number;
  /** 0 pixels, 1 lines, 2 pages (`WheelEvent.deltaMode`). */
  deltaMode: number;
  ctrlKey: boolean;
}

/**
 * Where a vertical wheel movement scrolls the row to, or null when the row leaves the event
 * alone so it reaches whatever is around the row: the row has nothing hidden, it is already
 * at the end the wheel points to, the movement is sideways (which scrolls natively), or
 * Ctrl is held (which changes the text size).
 */
export function wheelScrollTarget(input: WheelInput, m: RowMetrics): number | null {
  if (input.ctrlKey) return null;
  if (input.deltaY === 0 || Math.abs(input.deltaX) >= Math.abs(input.deltaY)) return null;
  const unit = input.deltaMode === 1 ? WHEEL_LINE_PX : input.deltaMode === 2 ? m.clientWidth : 1;
  const target = clampScrollLeft(m, m.scrollLeft + input.deltaY * unit);
  return Math.abs(target - m.scrollLeft) < EDGE_TOLERANCE_PX ? null : target;
}

/** Share of the visible width one click on an arrow button scrolls. */
const ARROW_STEP_SHARE = 0.7;

/** Where an arrow button scrolls the row to. */
export function arrowScrollTarget(direction: -1 | 1, m: RowMetrics): number {
  return clampScrollLeft(m, m.scrollLeft + direction * m.clientWidth * ARROW_STEP_SHARE);
}

/**
 * Where to scroll so the item at `start` (measured from the start of the row's content) of
 * width `size` is fully in view with `margin` to spare on the side it was hidden on, so it
 * does not sit under the edge fade. Returns the current position when it already is.
 */
export function revealScrollTarget(
  m: RowMetrics,
  item: { start: number; size: number },
  margin: number,
): number {
  const end = item.start + item.size;
  if (item.start < m.scrollLeft) return clampScrollLeft(m, item.start - margin);
  if (end > m.scrollLeft + m.clientWidth) return clampScrollLeft(m, end + margin - m.clientWidth);
  return m.scrollLeft;
}
