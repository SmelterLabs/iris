import { applyRunStreamPayload } from './runs';
import type { ActiveRunState, RunStreamPayload } from './types';

/**
 * High-frequency streaming delta event names safe to coalesce within one animation frame.
 * Every non-delta event (tool start/end, approvals, questions, errors, closes, terminal
 * completion/failure/cancellation) flushes buffered deltas synchronously before applying
 * itself so ordering and user-visible latency for state transitions stay unchanged.
 */
const COALESCABLE_DELTA_EVENTS = new Set([
  'message.delta',
  'assistant.delta',
  'reasoning.delta',
  'tool.delta',
  'tool.output.delta',
]);

/**
 * Fallback flush interval when `requestAnimationFrame` is paused (hidden browser tab,
 * minimised desktop window, or non-DOM environment). Long enough that visible frames
 * always win via rAF (<= 16 ms), short enough that hidden tabs never stall.
 */
export const HIDDEN_FLUSH_FALLBACK_MS = 80;

/**
 * Minimum interval (ms) between consecutive coalesced delta commits (~60 Hz).
 * Prevents cascading overdue-rAF thrashing when a heavy render exceeds one display
 * frame interval (e.g. on 144 Hz displays, large code blocks, or slow CPUs), ensuring
 * queued burst tokens merge into one commit and user input never starves.
 */
export const MIN_FRAME_INTERVAL_MS = 16;

export interface QueuedRunEvent {
  payload: RunStreamPayload;
  receivedAt: number;
}

export interface StreamCoalescerOptions {
  /** Commit a non-empty, in-order batch of buffered deltas for one session key. */
  onFlush: (key: string, events: readonly QueuedRunEvent[]) => void;
  /** Fallback timer delay (ms) when rAF is paused or unavailable. Default: 80 ms. */
  fallbackDelayMs?: number;
  /** Minimum spacing (ms) between consecutive delta flushes. Default: 16 ms (~60 fps). */
  minFrameIntervalMs?: number;
  now?: () => number;
  isHidden?: () => boolean;
  scheduleFrame?: (cb: () => void) => number;
  cancelFrame?: (id: number) => void;
  scheduleTimer?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancelTimer?: (id: ReturnType<typeof setTimeout>) => void;
  onVisibilityChange?: (cb: () => void) => () => void;
}

export interface StreamCoalescer {
  /** Queue a coalescable delta for `key` to commit on the next animation frame (or fallback). */
  enqueue(key: string, payload: RunStreamPayload): void;
  /** Synchronously commit any buffered deltas for `key` in arrival order. */
  flushKey(key: string): void;
  /** Synchronously commit all buffered deltas across all keys in insertion order. */
  flush(): void;
  /** Discard buffered deltas for `key` without committing (e.g. run replaced or dismissed). */
  dropKey(key: string): void;
  /** Total buffered delta events across all keys. */
  pendingCount(): number;
  /** Cancel pending frames, timers, and listeners and clear queued deltas on unmount. */
  destroy(): void;
}

function extractStreamEventName(payload: RunStreamPayload): string {
  if (payload.kind !== 'frame' || !payload.frame) return '';
  const raw = payload.frame.json;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const ev = (raw as Record<string, unknown>).event;
    if (typeof ev === 'string' && ev.length > 0) return ev;
  }
  return payload.frame.event ?? '';
}

/** True only for high-frequency text/reasoning/tool-output delta frames. */
export function isCoalescableStreamDelta(payload: RunStreamPayload): boolean {
  return COALESCABLE_DELTA_EVENTS.has(extractStreamEventName(payload));
}

/**
 * Fold a batch of coalesced delta events onto a run state in exact arrival order,
 * preserving each event's arrival timestamp, sequence deduplication, live-run cap,
 * approval expiry checks, and turn timing.
 */
export function applyCoalescedRunEvents(
  prev: ActiveRunState,
  events: readonly QueuedRunEvent[],
): ActiveRunState {
  let state = prev;
  for (const entry of events) {
    state = applyRunStreamPayload(state, entry.payload, entry.receivedAt);
  }
  return state;
}

function defaultIsHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function defaultOnVisibilityChange(cb: () => void): () => void {
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
    return () => {};
  }
  document.addEventListener('visibilitychange', cb);
  return () => document.removeEventListener('visibilitychange', cb);
}

/**
 * Coalesces high-frequency streaming delta events per session key so reactive state
 * commits at most once per animation frame while visible, falls back to a short timer
 * when hidden/minimised so background runs never stall, and flushes synchronously before
 * any non-delta or terminal event.
 */
export function createStreamCoalescer(options: StreamCoalescerOptions): StreamCoalescer {
  const fallbackDelayMs = options.fallbackDelayMs ?? HIDDEN_FLUSH_FALLBACK_MS;
  const minFrameIntervalMs = options.minFrameIntervalMs ?? MIN_FRAME_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const isHidden = options.isHidden ?? defaultIsHidden;
  const scheduleFrame =
    options.scheduleFrame ??
    (typeof requestAnimationFrame === 'function' ? (cb: () => void) => requestAnimationFrame(cb) : null);
  const cancelFrame =
    options.cancelFrame ??
    (typeof cancelAnimationFrame === 'function' ? (id: number) => cancelAnimationFrame(id) : null);
  const scheduleTimer = options.scheduleTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const cancelTimer = options.cancelTimer ?? ((id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  const subscribeVisibility = options.onVisibilityChange ?? defaultOnVisibilityChange;

  const pending = new Map<string, QueuedRunEvent[]>();
  let rafId: number | null = null;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let postFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let renderInFlight = false;
  let lastFlushEndedAt: number | null = null;
  let destroyed = false;

  function clearSchedule() {
    if (rafId !== null) {
      cancelFrame?.(rafId);
      rafId = null;
    }
    if (fallbackTimer !== null) {
      cancelTimer(fallbackTimer);
      fallbackTimer = null;
    }
  }

  function clearPostFlush() {
    if (postFlushTimer !== null) {
      cancelTimer(postFlushTimer);
      postFlushTimer = null;
    }
    renderInFlight = false;
  }

  function ensureScheduled() {
    if (rafId !== null || fallbackTimer !== null) return;
    if (isHidden()) {
      fallbackTimer = scheduleTimer(() => {
        fallbackTimer = null;
        flush();
      }, fallbackDelayMs);
      return;
    }
    // After a delta commit triggers Svelte/DOM/paint work, wait at least one 60 Hz frame
    // interval from paint completion before committing again. Without this, any render
    // slower than the display refresh interval (e.g. 7 ms on 144 Hz, 50 KB code blocks,
    // or slow CPUs) makes Chromium treat the next rAF as immediately overdue and thrash
    // one render per queued token.
    if (minFrameIntervalMs > 0 && (renderInFlight || lastFlushEndedAt !== null)) {
      const remaining = renderInFlight
        ? minFrameIntervalMs
        : minFrameIntervalMs - (now() - lastFlushEndedAt!);
      if (remaining > 0) {
        fallbackTimer = scheduleTimer(() => {
          fallbackTimer = null;
          flush();
        }, remaining);
        return;
      }
    }
    if (scheduleFrame) {
      rafId = scheduleFrame(() => {
        rafId = null;
        flush();
      });
    }
    // Always arm the fallback timer alongside rAF: if the window is minimised or occluded
    // mid-frame and rAF pauses, the timer still flushes without stalling.
    fallbackTimer = scheduleTimer(() => {
      fallbackTimer = null;
      flush();
    }, fallbackDelayMs);
  }

  function flush() {
    if (destroyed) return;
    clearSchedule();
    if (pending.size === 0) return;
    const batches = [...pending.entries()];
    pending.clear();
    for (const [key, events] of batches) {
      if (destroyed) return;
      options.onFlush(key, events);
    }
    if (!destroyed && minFrameIntervalMs > 0) {
      clearPostFlush();
      renderInFlight = true;
      lastFlushEndedAt = now();
      // Runs in the first macrotask after Svelte microtasks and browser paint complete.
      postFlushTimer = scheduleTimer(() => {
        postFlushTimer = null;
        renderInFlight = false;
        lastFlushEndedAt = now();
      }, 0);
    }
  }

  function flushKey(key: string) {
    if (destroyed) return;
    const events = pending.get(key);
    if (!events) return;
    pending.delete(key);
    if (pending.size === 0) clearSchedule();
    options.onFlush(key, events);
  }

  function dropKey(key: string) {
    pending.delete(key);
    if (pending.size === 0) clearSchedule();
  }

  function enqueue(key: string, payload: RunStreamPayload) {
    if (destroyed) return;
    const list = pending.get(key);
    const entry: QueuedRunEvent = { payload, receivedAt: now() };
    if (list) list.push(entry);
    else pending.set(key, [entry]);
    ensureScheduled();
  }

  function pendingCount(): number {
    let total = 0;
    for (const list of pending.values()) total += list.length;
    return total;
  }

  const unlistenVisibility = subscribeVisibility(() => {
    if (!destroyed && !isHidden() && pending.size > 0) flush();
  });

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    pending.clear();
    clearSchedule();
    clearPostFlush();
    unlistenVisibility();
  }

  return { enqueue, flushKey, flush, dropKey, pendingCount, destroy };
}
