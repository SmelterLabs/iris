/**
 * Progressive turn windowing for opening dense chats.
 *
 * Rendering every loaded turn synchronously before the first paint freezes the main thread
 * on chats filled with long replies. This module chooses the newest suffix of turns to mount
 * for frame 1, sizes each older backfill chunk, anchors the window start by turn ID across
 * live updates, and computes the scrollTop adjustment that prevents visible jumps as older
 * turns mount above the viewport.
 *
 * Plain TypeScript, no Svelte or DOM dependency (tests in `turnWindow.test.ts`).
 */
import type { Turn } from './transcript';

/** Chats with at most this many turns always mount in one pass. */
export const PROGRESSIVE_MIN_TURNS = 6;

/** Typical short chats below both limits bypass progressive mounting entirely. */
export const SHORT_CHAT_MAX_TURNS = 20;
export const SHORT_CHAT_MAX_WEIGHT = 24_000;

/** Initial visible tail budget: fills the viewport immediately without blocking frame 1. */
export const INITIAL_MIN_TURNS = 3;
export const INITIAL_MAX_TURNS = 20;
export const INITIAL_WEIGHT_BUDGET = 8_000;

/** Older backfill chunk budget: keeps each frame responsive between chunks. */
export const CHUNK_WEIGHT_BUDGET = 12_000;
export const CHUNK_MAX_TURNS = 20;

/** Distance from the top of mounted turns that triggers immediate mounting on scroll-up. */
export const EARLY_MOUNT_THRESHOLD_PX = 480;

/** Quiet period after wheel, touch-end, or transcript selection changes before idle backfill writes scrollTop. */
export const INTERACTION_DEFER_MS = 180;

/** Estimated DOM/Markdown render weight of one turn (characters plus per-block overhead). */
export function turnRenderWeight(turn: Turn): number {
  let weight = 0;
  for (const block of turn.blocks) {
    if (block.kind === 'reply') {
      weight += block.text.length + 200;
    } else if (block.kind === 'user') {
      weight += Math.min(block.text.length, 2000) + 80;
    } else {
      weight += 80 + block.items.length * 4;
    }
  }
  return weight;
}

/**
 * First turn index to mount on frame 1 when opening a chat.
 * Returns `0` when all turns should mount immediately (short chats or <= 1 older turn left).
 */
export function initialWindowStart(turns: readonly Turn[]): number {
  const count = turns.length;
  if (count <= PROGRESSIVE_MIN_TURNS) return 0;

  if (count <= SHORT_CHAT_MAX_TURNS) {
    let total = 0;
    for (let i = 0; i < count; i += 1) {
      total += turnRenderWeight(turns[i]);
      if (total > SHORT_CHAT_MAX_WEIGHT) break;
    }
    if (total <= SHORT_CHAT_MAX_WEIGHT) return 0;
  }

  let taken = 0;
  let weight = 0;
  let start = count;
  for (let i = count - 1; i >= 0; i -= 1) {
    taken += 1;
    weight += turnRenderWeight(turns[i]);
    start = i;
    if ((taken >= INITIAL_MIN_TURNS && weight >= INITIAL_WEIGHT_BUDGET) || taken >= INITIAL_MAX_TURNS) {
      break;
    }
  }
  return start <= 1 ? 0 : start;
}

/**
 * Next (earlier) start index for one backfill chunk above `currentStart`.
 * Returns `0` when the chunk reaches the start of the loaded transcript.
 */
export function nextWindowStart(turns: readonly Turn[], currentStart: number): number {
  if (currentStart <= 1) return 0;
  let taken = 0;
  let weight = 0;
  let start = currentStart;
  for (let i = currentStart - 1; i >= 0; i -= 1) {
    taken += 1;
    weight += turnRenderWeight(turns[i]);
    start = i;
    if (weight >= CHUNK_WEIGHT_BUDGET || taken >= CHUNK_MAX_TURNS) {
      break;
    }
  }
  return start <= 1 ? 0 : start;
}

/** Locate the anchored start turn ID in `turns`, falling back to `0` if absent. */
export function findWindowStartIndex(turns: readonly Turn[], startId: string | null): number {
  if (!startId) return 0;
  for (let i = 0; i < turns.length; i += 1) {
    if (turns[i].id === startId) return i;
  }
  return 0;
}

export interface ScrollMetrics {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}

/**
 * Compute the `scrollTop` that keeps visible content pixel-pinned after older turns mount
 * above the viewport. Returns `null` when no scroll adjustment is needed.
 */
export function anchoredScrollTop(
  before: ScrollMetrics,
  afterScrollHeight: number,
  pinnedToBottom: boolean,
): number | null {
  if (pinnedToBottom) {
    const bottomGap = before.scrollHeight - before.scrollTop - before.clientHeight;
    if (before.scrollHeight <= before.clientHeight || bottomGap <= 2) {
      return afterScrollHeight > before.clientHeight ? afterScrollHeight : null;
    }
  }
  const delta = afterScrollHeight - before.scrollHeight;
  if (delta <= 0) return null;
  return before.scrollTop + delta;
}

export interface TurnWindowKeyEvent {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey?: boolean;
}

/** Whether a keydown event invokes browser/webview find-in-page (Ctrl/Cmd+F, Ctrl/Cmd+G, F3). */
export function isFindInPageKey(e: TurnWindowKeyEvent): boolean {
  if (e.key === 'F3') return true;
  const lower = e.key.toLowerCase();
  return (e.ctrlKey || e.metaKey) && !e.altKey && (lower === 'f' || lower === 'g');
}

export type TurnWindowKeyAction = 'flush' | 'chunk' | null;

/**
 * Decide whether a keydown needs unmounted older turns before the browser handles it.
 * - Find-in-page shortcuts flush all loaded turns regardless of focus.
 * - Jump-to-top (Home / Cmd+ArrowUp) and transcript Select All (Ctrl/Cmd+A) flush all turns.
 * - PageUp mounts an older chunk when near the top of the mounted window.
 */
export function transcriptKeyFlushAction(
  e: TurnWindowKeyEvent,
  ctx: { inEditable: boolean; inTranscript: boolean; hasModal: boolean },
): TurnWindowKeyAction {
  if (isFindInPageKey(e)) return 'flush';
  if (ctx.hasModal || ctx.inEditable) return null;
  if (e.key === 'Home' && !e.altKey) return 'flush';
  if (e.metaKey && !e.ctrlKey && !e.altKey && e.key === 'ArrowUp') return 'flush';
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'a' && ctx.inTranscript) {
    return 'flush';
  }
  if (e.key === 'PageUp' && !e.altKey && !e.ctrlKey && !e.metaKey) return 'chunk';
  return null;
}
