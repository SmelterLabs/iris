/**
 * The one answer to "is this a phone-sized window?".
 *
 * A window is compact when it is narrower than a tablet in portrait, or too short to hold
 * the three-pane workspace (a phone on its side). In a compact window the sidebar is a
 * drawer, the workspace rail covers the chat, and the top bar keeps only what fits.
 *
 * `app.css` declares the same rule as the `compact:` Tailwind variant; keep the two in step.
 */
import { createSubscriber } from 'svelte/reactivity';

export const COMPACT_BELOW_WIDTH = 768;
export const COMPACT_BELOW_HEIGHT = 500;

export function isCompactViewport(width: number, height: number): boolean {
  return (width > 0 && width < COMPACT_BELOW_WIDTH) || (height > 0 && height < COMPACT_BELOW_HEIGHT);
}

/** Readers are told only when the answer changes, not on every pixel of a resize. */
function follow(read: () => boolean): () => boolean {
  let value = false;
  let listening = false;
  const subscribe = createSubscriber((update) => {
    listening = true;
    value = read();
    const onResize = () => {
      const next = read();
      if (next !== value) {
        value = next;
        update();
      }
    };
    window.addEventListener('resize', onResize);
    return () => {
      listening = false;
      window.removeEventListener('resize', onResize);
    };
  });
  return () => {
    subscribe();
    return listening ? value : read();
  };
}

const compact = follow(() => isCompactViewport(window.innerWidth, window.innerHeight));
const narrow = follow(() => window.innerWidth > 0 && window.innerWidth < COMPACT_BELOW_WIDTH);
const short = follow(() => window.innerHeight > 0 && window.innerHeight < COMPACT_BELOW_HEIGHT);

const coarse = () => typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
const subscribeTouch = createSubscriber((update) => {
  const query = typeof window.matchMedia === 'function' ? window.matchMedia('(pointer: coarse)') : null;
  query?.addEventListener?.('change', update);
  return () => query?.removeEventListener?.('change', update);
});

export const viewport = {
  /** Reactive: read it in markup, `$derived` or `$effect` and it follows the window. */
  get compact(): boolean {
    return compact();
  },
  /** Reactive as well: no width to spare, as on a phone held upright. Always compact too. */
  get narrow(): boolean {
    return narrow();
  },
  /** Reactive as well: no height to spare, as on a phone on its side. Always compact too. */
  get short(): boolean {
    return short();
  },
  /** Reactive: the main pointer is a finger (`pointer-coarse:`), whatever the window's size. */
  get touch(): boolean {
    subscribeTouch();
    return coarse();
  },
};
