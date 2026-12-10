/**
 * Scroll rules of the activity window: the capped list of lines of one activity block
 * (`ActivityStream.svelte`). Plain TypeScript with no Svelte or DOM dependency, so the
 * rules are tested without layout.
 */
import { isNearScrollEnd } from './textZoom';

/**
 * Within this distance of its end, the activity window counts as being at its end. Much
 * smaller than the transcript's gap, because the whole window is only a few rows tall.
 */
export const ACTIVITY_FOLLOW_GAP_PX = 12;

/**
 * How long after the wheel last scrolled the window a wheel event still belongs to the
 * same gesture. The webview keeps such a gesture on the element it started on, so at the
 * window's end it would scroll nothing; those events are handed to the transcript.
 */
export const WHEEL_GESTURE_MS = 450;

/** Fallback sizes for wheel events that report lines or pages instead of pixels. */
const WHEEL_LINE_PX = 20;

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface ScrollEdges {
  /** The content is taller than the window, so the window scrolls. */
  scrollable: boolean;
  /** Lines are hidden above the top edge. */
  above: boolean;
  /** Lines are hidden below the bottom edge. */
  below: boolean;
}

/** Whether the window scrolls, and on which sides content is out of view. */
export function scrollEdges(m: ScrollMetrics): ScrollEdges {
  const range = m.scrollHeight - m.clientHeight;
  if (range <= 1) return { scrollable: false, above: false, below: false };
  return { scrollable: true, above: m.scrollTop > 1, below: range - m.scrollTop > 1 };
}

/** The stick-to-end test of the transcript, with the activity window's smaller gap. */
export function isAtActivityEnd(m: ScrollMetrics): boolean {
  return isNearScrollEnd(m.scrollHeight, m.scrollTop, m.clientHeight, ACTIVITY_FOLLOW_GAP_PX);
}

/**
 * Whether the window keeps following its newest line after a scroll event.
 *
 * At the end it follows. Away from the end it stops only when the position moved up since
 * the last event, which is what a user scrolling back does; content growing underneath
 * (a new line that has not been scrolled to yet) moves nothing up and changes nothing.
 * A window that does not scroll always follows.
 */
export function nextFollowing(following: boolean, m: ScrollMetrics, previousScrollTop: number): boolean {
  if (!scrollEdges(m).scrollable) return true;
  if (isAtActivityEnd(m)) return true;
  if (m.scrollTop < previousScrollTop - 0.5) return false;
  return following;
}

/** Whether the window itself can still scroll in the direction of a wheel movement. */
export function canScrollBy(m: ScrollMetrics, deltaY: number): boolean {
  if (deltaY < 0) return m.scrollTop > 0.5;
  if (deltaY > 0) return m.scrollHeight - m.clientHeight - m.scrollTop > 0.5;
  return false;
}

/** A wheel distance in pixels, whatever unit the event reports. */
export function wheelDeltaPx(deltaY: number, deltaMode: number, pageHeight: number): number {
  if (deltaMode === 1) return deltaY * WHEEL_LINE_PX;
  if (deltaMode === 2) return deltaY * pageHeight;
  return deltaY;
}

/** Position of one line relative to the top edge of the window's visible part. */
export interface LineBox {
  top: number;
  height: number;
}

export interface HiddenLines {
  /** Indexes (into the given list) of lines entirely above the visible part, in order. */
  above: number[];
  /** Indexes of lines entirely below the visible part, in order. */
  below: number[];
}

/**
 * Which of the given lines are scrolled out of view. A line counts as hidden once less
 * than `minVisible` pixels of it are inside the window.
 */
export function hiddenLines(boxes: readonly LineBox[], clientHeight: number, minVisible = 4): HiddenLines {
  const above: number[] = [];
  const below: number[] = [];
  boxes.forEach((box, index) => {
    if (box.top + box.height < minVisible) above.push(index);
    else if (box.top > clientHeight - minVisible) below.push(index);
  });
  return { above, below };
}

/** Label of the indicator for failed lines that are scrolled out of view. */
export function hiddenErrorsLabel(count: number, side: 'above' | 'below'): string {
  return `${count} ${count === 1 ? 'error' : 'errors'} ${side}`;
}
