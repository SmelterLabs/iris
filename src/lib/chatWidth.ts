/**
 * Chat width modes.
 *
 * The transcript column is sized relative to the chat area's own box,
 * never the window: each mode is a `max-width` on a column that is otherwise 100% wide and
 * centered. When the chat area is narrower than the limit (small window, wide sidebar, or
 * a side panel next to the chat), every mode simply uses the available width.
 *
 * The limit reaches CSS through the `--iris-chat-max-width` custom property set on the
 * chat area root (`ChatArea.svelte`) and is consumed by the `.iris-chat-column` class.
 */
import type { ChatWidthMode } from './types';

export type { ChatWidthMode };

export interface ChatWidthOption {
  id: ChatWidthMode;
  label: string;
  description: string;
  /** Column limit in rem, independent of the chat text zoom. */
  maxWidth: `${number}rem`;
}

export const DEFAULT_CHAT_WIDTH: ChatWidthMode = 'comfortable';

/** Name of the custom property the chat column reads its limit from. */
export const CHAT_MAX_WIDTH_PROPERTY = '--iris-chat-max-width';

export const CHAT_WIDTH_OPTIONS: readonly ChatWidthOption[] = [
  {
    id: 'narrow',
    label: 'Narrow',
    description: 'A short line length that is easy to read.',
    maxWidth: '40rem',
  },
  {
    id: 'comfortable',
    label: 'Comfortable',
    description: 'The standard width.',
    maxWidth: '48rem',
  },
  {
    id: 'wide',
    label: 'Wide',
    description: 'More room for tables, code and tool output.',
    // 30rem more than 64rem gives even an 82% bubble over 384px more at 16px/rem.
    maxWidth: '94rem',
  },
  {
    id: 'full',
    label: 'Full',
    description: 'The widest column, with balanced margins on large screens.',
    maxWidth: '110rem',
  },
];

/** Read a stored value; anything unknown (or missing) becomes the default mode. */
export function parseChatWidth(value: unknown): ChatWidthMode {
  const match = CHAT_WIDTH_OPTIONS.find((option) => option.id === value);
  return match ? match.id : DEFAULT_CHAT_WIDTH;
}

export function chatWidthOption(mode: ChatWidthMode): ChatWidthOption {
  return CHAT_WIDTH_OPTIONS.find((option) => option.id === mode) ?? CHAT_WIDTH_OPTIONS[1];
}

/** CSS `max-width` of the chat column for a mode. */
export function chatWidthMaxWidth(mode: ChatWidthMode): string {
  return chatWidthOption(mode).maxWidth;
}

/** Inline style for the chat area root that hands the limit to `.iris-chat-column`. */
export function chatAreaStyle(mode: ChatWidthMode): string {
  return `${CHAT_MAX_WIDTH_PROPERTY}: ${chatWidthMaxWidth(mode)};`;
}

/** The mode after `mode`, wrapping from Full back to Narrow (used by the cycle shortcut). */
export function nextChatWidth(mode: ChatWidthMode): ChatWidthMode {
  const index = CHAT_WIDTH_OPTIONS.findIndex((option) => option.id === mode);
  return CHAT_WIDTH_OPTIONS[(index + 1) % CHAT_WIDTH_OPTIONS.length].id;
}

/**
 * Width in pixels the chat column takes when `availablePx` is free inside the chat area
 * (its width minus the gutters). This mirrors the CSS (`width: 100%` capped by
 * `max-width`) and is what the layout check in `dev-checks/chat-width.html` compares the
 * rendered column against.
 */
export function resolveChatColumnWidth(
  mode: ChatWidthMode,
  availablePx: number,
  remPx = 16,
): number {
  const available = Math.max(0, availablePx);
  const limit = chatWidthMaxWidth(mode);
  return Math.min(available, Number.parseFloat(limit) * remPx);
}
