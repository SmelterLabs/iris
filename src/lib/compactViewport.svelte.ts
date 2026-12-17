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

const read = () => isCompactViewport(window.innerWidth, window.innerHeight);
let lastRead = false;

// Readers are told only when the answer changes, not on every pixel of a resize.
const subscribe = createSubscriber((update) => {
  const onResize = () => {
    if (read() !== lastRead) update();
  };
  window.addEventListener('resize', onResize);
  return () => window.removeEventListener('resize', onResize);
});

export const viewport = {
  /** Reactive: read it in markup, `$derived` or `$effect` and it follows the window. */
  get compact(): boolean {
    subscribe();
    lastRead = read();
    return lastRead;
  },
};
