/**
 * Chat bubble alignment and width.
 *
 * Your messages are anchored to the right edge of the chat column and the agent's to the
 * left edge. Both shrink to their content, and both may grow to the same share of the
 * column (`BUBBLE_MAX_SHARE`), so long messages from the two sides overlap across the
 * middle and only the outer strip on each side belongs to one side alone.
 *
 * Like the chat width, everything is relative to the chat column's own box: the limit is
 * a percentage of the column, so it follows every chat width mode and any panel that
 * squeezes the chat area. In a column narrower than `BUBBLE_FULL_WIDTH_BELOW_REM` both
 * sides may use the full width.
 *
 * The two values reach CSS as custom properties set on the chat area root
 * (`ChatArea.svelte`) and are consumed by the `.iris-bubble` rules in `app.css`.
 */

import { hasInlineMediaDirective } from './inlineMedia';

/** Share of the chat column one bubble may take. The single dial for the overlap. */
export const BUBBLE_MAX_SHARE = 0.82;

/** A bubble may always be this wide (capped by the column), so small columns go full width. */
export const BUBBLE_FULL_WIDTH_BELOW_REM = 24;

export const BUBBLE_MAX_SHARE_PROPERTY = '--iris-bubble-max-share';
export const BUBBLE_FULL_WIDTH_BELOW_PROPERTY = '--iris-bubble-full-below';

export type BubbleSide = 'user' | 'assistant';

/** `fit` shrinks to the content; `wide` always takes the full allowed width. */
export type BubbleWidth = 'fit' | 'wide';

/** Inline style for the chat area root that hands both values to the `.iris-bubble` rules. */
export function bubbleAreaStyle(): string {
  const share = `${Math.round(BUBBLE_MAX_SHARE * 10000) / 100}%`;
  return (
    `${BUBBLE_MAX_SHARE_PROPERTY}: ${share}; ` +
    `${BUBBLE_FULL_WIDTH_BELOW_PROPERTY}: ${BUBBLE_FULL_WIDTH_BELOW_REM}rem;`
  );
}

/**
 * Width of the lane a timed bubble keeps free beside it for its timestamp, in rem at
 * chat text size 1. Mirrors `--iris-msg-time-lane` on `.iris-bubble-timed` in `app.css`.
 */
export const MESSAGE_TIME_LANE_REM = 4.5;

/**
 * Widest a bubble may be, in pixels, in a chat column of `columnPx`. Mirrors the CSS
 * `max-width: min(100%, max(share, floor))`; a timed bubble passes the width of its
 * timestamp lane (`lanePx`), which is taken off the 100%.
 */
export function resolveBubbleMaxWidth(columnPx: number, remPx = 16, lanePx = 0): number {
  const column = Math.max(0, columnPx);
  return Math.min(
    Math.max(0, column - lanePx),
    Math.max(column * BUBBLE_MAX_SHARE, BUBBLE_FULL_WIDTH_BELOW_REM * remPx),
  );
}

/** Class list that places a bubble on its side with the given width behaviour. */
export function bubbleClass(side: BubbleSide, width: BubbleWidth = 'fit'): string {
  return `iris-bubble iris-bubble-${side}${width === 'wide' ? ' iris-bubble-wide' : ''}`;
}

const FENCED_CODE = /^ {0,3}(```|~~~)/m;
/** The delimiter row under a table header, for example `|---|:--:|`. */
const TABLE_DELIMITER_ROW = /^\s*(\|\s*:?-+:?\s*\|?|:?-+:?\s*\|)(\s*:?-+:?\s*\|?)*\s*$/m;
const MARKDOWN_IMAGE = /!\[[^\]]*\]\(/;
const WIDE_HTML = /<(table|pre|img|details)\b/i;

/**
 * True when Markdown holds content that reads badly in a shrunken bubble or changes size
 * after it is drawn: fenced code, tables, images, and the matching raw HTML.
 */
export function hasWideContent(markdown: string | null | undefined): boolean {
  if (!markdown) return false;
  return (
    FENCED_CODE.test(markdown) ||
    TABLE_DELIMITER_ROW.test(markdown) ||
    MARKDOWN_IMAGE.test(markdown) ||
    WIDE_HTML.test(markdown) ||
    hasInlineMediaDirective(markdown)
  );
}

export interface AssistantBubbleInput {
  /** Markdown text of the reply. */
  text?: string | null;
  /** The reply is still streaming, or waiting to start. */
  streaming?: boolean;
  /** The bubble holds images. */
  hasImages?: boolean;
}

/**
 * Width behaviour of an agent bubble.
 *
 * A reply in a turn that is still running is always `wide`, so it has one width from the
 * first token to the last and never grows sideways while text arrives. A finished reply shrinks to fit only
 * when it is plain text; a long one still reaches the full allowed width by itself.
 */
export function assistantBubbleWidth(input: AssistantBubbleInput): BubbleWidth {
  if (input.streaming || input.hasImages) return 'wide';
  return hasWideContent(input.text) ? 'wide' : 'fit';
}
