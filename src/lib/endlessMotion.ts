/**
 * Opt-in endless animations (status symbols, the light on a working title, spinners, the halo
 * of a working model) move in steps instead of once per frame of the screen.
 *
 * They run for as long as a session works, which can be hours. Left to the browser, a single
 * one makes the page and the graphics process draw the window again for every frame, 144
 * times a second on a 144 Hz screen. That is also true of an animation of only `transform`
 * and `opacity`, and close to true of `steps()` timing. So the browser starts each opted-in
 * animation (`data-step-motion`) from its CSS as usual, and here it is paused and moved
 * forward by one shared timer. How it looks at any moment is still up to the CSS alone.
 *
 * Only elements carrying `data-step-motion` (or inside one, unless a closer ancestor sets
 * `data-step-motion="off"`) are stepped. Unrelated infinite animations, transitions and
 * animations that end are left alone. Under `prefers-reduced-motion` the CSS starts no endless
 * animation, so there is nothing to move and no timer.
 *
 * While the page is hidden (`document.visibilityState === 'hidden'`) or the desktop window is
 * minimised or hidden to the tray (`iris://window-visible`), the shared timer stops so hidden
 * working chats spend no CPU redrawing an unseen window.
 */
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { isTauriRuntime } from './transport';

/** Smooth enough for a slow light and a spinner; the cost of the motion follows this number. */
const STEPS_PER_SECOND = 10;

/** Attribute that opts an element (and its subtree/pseudo-elements) into stepped motion. */
export const STEP_MOTION_ATTR = 'data-step-motion';

/** Event emitted by the desktop host when the main window hides/minimises or becomes visible. */
export const WINDOW_VISIBLE_EVENT = 'iris://window-visible';

function isOptedIn(el: Element | null): boolean {
  const host = el?.closest(`[${STEP_MOTION_ATTR}]`);
  return host != null && host.getAttribute(STEP_MOTION_ATTR) !== 'off';
}

function animationTarget(animation: Animation, fallback: Element): Element {
  const effect = animation.effect as KeyframeEffect | null;
  return effect?.target instanceof Element ? effect.target : fallback;
}

/** Call once, before anything is drawn. Returns a teardown function (primarily for tests). */
export function stepEndlessAnimations(): () => void {
  let moving: Animation[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  let last = 0;
  let windowHidden = false;
  let disposed = false;
  let unlistenWindow: (() => void) | undefined;

  const isHidden = () => document.visibilityState === 'hidden' || windowHidden;

  function stopTimer() {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  function syncTimer() {
    if (disposed || isHidden() || moving.length === 0) {
      stopTimer();
      return;
    }
    if (timer === undefined) {
      last = performance.now();
      timer = setInterval(step, 1000 / STEPS_PER_SECOND);
    }
  }

  function step() {
    if (isHidden()) {
      stopTimer();
      return;
    }
    const now = performance.now();
    moving = moving.filter((animation) => animation.playState === 'paused');
    // Every time is read before the first one is set: a read after a write makes the browser
    // work out the styles again.
    const times = moving.map((animation) => Number(animation.currentTime) + now - last);
    moving.forEach((animation, i) => (animation.currentTime = times[i]));
    last = now;
    if (moving.length === 0) stopTimer();
  }

  function onAnimationStart(event: Event) {
    const target = event.target;
    if (!(target instanceof Element) || !isOptedIn(target)) return;
    // The subtree is asked because `::before` and `::after` only count as part of it.
    for (const animation of target.getAnimations({ subtree: true })) {
      if (animation.playState !== 'running') continue;
      if (animation.effect?.getComputedTiming().iterations !== Infinity) continue;
      if (!isOptedIn(animationTarget(animation, target))) continue;
      animation.pause();
      moving.push(animation);
    }
    syncTimer();
  }

  function onVisibilityChange() {
    syncTimer();
  }

  document.addEventListener('animationstart', onAnimationStart);
  document.addEventListener('visibilitychange', onVisibilityChange);

  // Desktop WebView2 keeps `document.visibilityState === 'visible'` while minimised or hidden
  // in the tray; listen to the host's actual window visibility state.
  if (isTauriRuntime()) {
    let seenEvent = false;
    void listen<boolean>(WINDOW_VISIBLE_EVENT, (event) => {
      seenEvent = true;
      windowHidden = !event.payload;
      syncTimer();
    })
      .then((unlisten) => {
        if (disposed) {
          unlisten();
          return;
        }
        unlistenWindow = unlisten;
        const win = getCurrentWindow();
        return Promise.all([win.isVisible(), win.isMinimized()]).then(([visible, minimized]) => {
          if (disposed || seenEvent) return;
          windowHidden = !visible || minimized;
          syncTimer();
        });
      })
      .catch(() => {});
  }

  return () => {
    disposed = true;
    stopTimer();
    moving = [];
    document.removeEventListener('animationstart', onAnimationStart);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    unlistenWindow?.();
    unlistenWindow = undefined;
  };
}
