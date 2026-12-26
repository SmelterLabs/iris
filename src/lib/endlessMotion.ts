/**
 * Endless animations (status symbols, the light on a working title, spinners, the halo of a
 * working model) move in steps instead of once per frame of the screen.
 *
 * They run for as long as a session works, which can be hours. Left to the browser, a single
 * one makes the page and the graphics process draw the window again for every frame, 144
 * times a second on a 144 Hz screen. That is also true of an animation of only `transform`
 * and `opacity`, and close to true of `steps()` timing. So the browser starts each of them
 * from its CSS as usual, and here it is paused and moved forward by one shared timer. How it
 * looks at any moment is still up to the CSS alone.
 *
 * Transitions and animations that end are left alone. Under `prefers-reduced-motion` the CSS
 * starts no endless animation, so there is nothing to move and no timer.
 */

/** Smooth enough for a slow light and a spinner; the cost of the motion follows this number. */
const STEPS_PER_SECOND = 10;

/** Call once, before anything is drawn. */
export function stepEndlessAnimations(): void {
  let moving: Animation[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  let last = 0;

  function step() {
    const now = performance.now();
    moving = moving.filter((animation) => animation.playState === 'paused');
    // Every time is read before the first one is set: a read after a write makes the browser
    // work out the styles again.
    const times = moving.map((animation) => Number(animation.currentTime) + now - last);
    moving.forEach((animation, i) => (animation.currentTime = times[i]));
    last = now;
    if (moving.length === 0) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  document.addEventListener('animationstart', (event) => {
    // The subtree is asked because `::before` and `::after` only count as part of it.
    for (const animation of (event.target as Element).getAnimations({ subtree: true })) {
      if (animation.playState !== 'running') continue;
      if (animation.effect?.getComputedTiming().iterations !== Infinity) continue;
      animation.pause();
      moving.push(animation);
    }
    if (moving.length > 0 && timer === undefined) {
      last = performance.now();
      timer = setInterval(step, 1000 / STEPS_PER_SECOND);
    }
  });
}
