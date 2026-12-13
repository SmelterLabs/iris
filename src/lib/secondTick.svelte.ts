/**
 * One clock for every elapsed timer on screen.
 *
 * A surface that shows a running timer holds the tick for as long as something it shows is
 * running, and reads `secondTick.now`. However many surfaces hold it, there is one interval,
 * and it is cleared when the last holder lets go, so an idle app runs no timer at all.
 *
 * In a component:
 *
 *   $effect(() => {
 *     if (anythingRunning) return holdSecondTick();
 *   });
 */

const TICK_MS = 1000;

let now = $state(Date.now());
let holders = 0;
let timer: ReturnType<typeof setInterval> | null = null;

export const secondTick = {
  /** The current time in milliseconds, refreshed once a second while the tick is held. */
  get now(): number {
    return now;
  },
  /** Whether the interval is running; for tests. */
  get running(): boolean {
    return timer !== null;
  },
};

/** Keep the tick running until the returned function is called. Calling it twice is safe. */
export function holdSecondTick(): () => void {
  holders += 1;
  if (timer === null) {
    now = Date.now();
    timer = setInterval(() => {
      now = Date.now();
    }, TICK_MS);
  }
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    holders -= 1;
    if (holders === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}
