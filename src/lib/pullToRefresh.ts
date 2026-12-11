/**
 * Pull down to refresh, for touch screens. Iris's lists scroll inside the window, so the
 * browser's own pull-to-refresh never fires, and an installed web app has no reload button.
 * `pullToRefresh` is a Svelte action for a scrolling element: a one-finger drag downwards
 * that starts while the element is scrolled to its top shows an indicator and, released past
 * the threshold, calls `onRefresh`. Mouse and pen input are ignored. The distance rules are
 * plain functions; tests in `pullToRefresh.test.ts`.
 */

/** Finger travel, in pixels, at which releasing refreshes. */
export const PULL_THRESHOLD_PX = 72;
/** The indicator never travels further than this. */
export const PULL_MAX_PX = 110;
/** Travel before a touch counts as a pull, so a tap or a small wobble does nothing. */
export const PULL_SLOP_PX = 8;

/** How far the indicator moves for a finger travel of `dy`: slower than the finger, capped. */
export function pullDistance(dy: number): number {
  if (!(dy > PULL_SLOP_PX)) return 0;
  return Math.min(PULL_MAX_PX, (dy - PULL_SLOP_PX) * 0.6);
}

/** Whether releasing at indicator distance `distance` refreshes. */
export function pullReleases(distance: number): boolean {
  return distance >= PULL_THRESHOLD_PX * 0.6;
}

export interface PullToRefreshOptions {
  onRefresh: () => void | Promise<void>;
  /** False turns the gesture off, for example while a drag of another kind is under way. */
  enabled?: boolean;
}

const INDICATOR_SIZE_PX = 28;

function buildIndicator(doc: Document): HTMLElement {
  const el = doc.createElement('div');
  el.setAttribute('aria-hidden', 'true');
  el.dataset.pullIndicator = '';
  Object.assign(el.style, {
    position: 'absolute',
    top: '0',
    left: '50%',
    width: `${INDICATOR_SIZE_PX}px`,
    height: `${INDICATOR_SIZE_PX}px`,
    marginLeft: `-${INDICATOR_SIZE_PX / 2}px`,
    borderRadius: '9999px',
    border: '2px solid var(--info, currentColor)',
    borderTopColor: 'transparent',
    background: 'var(--surface-raised, transparent)',
    pointerEvents: 'none',
    opacity: '0',
    zIndex: '30',
    transform: `translateY(-${INDICATOR_SIZE_PX}px)`,
  } satisfies Partial<CSSStyleDeclaration>);
  return el;
}

export function pullToRefresh(node: HTMLElement, initial: PullToRefreshOptions) {
  let options = initial;
  let startY: number | null = null;
  let distance = 0;
  let refreshing = false;
  let indicator: HTMLElement | null = null;

  function host(): HTMLElement {
    return node.parentElement ?? node;
  }

  function show(px: number, armed: boolean) {
    if (!indicator) {
      indicator = buildIndicator(node.ownerDocument);
      const parent = host();
      if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative';
      parent.appendChild(indicator);
    }
    const top = node.offsetTop;
    indicator.style.opacity = String(Math.min(1, px / (PULL_THRESHOLD_PX * 0.6)));
    indicator.style.transform = `translateY(${top + px - INDICATOR_SIZE_PX}px) rotate(${px * 4}deg)`;
    indicator.style.borderTopColor = armed ? 'var(--info, currentColor)' : 'transparent';
  }

  function hide() {
    indicator?.remove();
    indicator = null;
    distance = 0;
  }

  function onTouchStart(e: TouchEvent) {
    startY = null;
    if (refreshing || options.enabled === false) return;
    if (e.touches.length !== 1 || node.scrollTop > 0) return;
    startY = e.touches[0].clientY;
  }

  function onTouchMove(e: TouchEvent) {
    if (startY === null) return;
    if (e.touches.length !== 1 || node.scrollTop > 0) {
      startY = null;
      hide();
      return;
    }
    distance = pullDistance(e.touches[0].clientY - startY);
    if (distance <= 0) {
      if (indicator) hide();
      return;
    }
    // The list is at its top and the finger is moving down: nothing else should scroll.
    if (e.cancelable) e.preventDefault();
    show(distance, pullReleases(distance));
  }

  async function onTouchEnd() {
    if (startY === null) return;
    startY = null;
    if (!pullReleases(distance)) {
      hide();
      return;
    }
    refreshing = true;
    show(PULL_THRESHOLD_PX * 0.6, true);
    indicator?.animate([{ rotate: '0deg' }, { rotate: '360deg' }], {
      duration: 700,
      iterations: Infinity,
    });
    try {
      await options.onRefresh();
    } catch {
      // The refresh reports its own errors where the list shows them.
    } finally {
      refreshing = false;
      hide();
    }
  }

  function onTouchCancel() {
    startY = null;
    if (!refreshing) hide();
  }

  node.addEventListener('touchstart', onTouchStart, { passive: true });
  node.addEventListener('touchmove', onTouchMove, { passive: false });
  node.addEventListener('touchend', onTouchEnd);
  node.addEventListener('touchcancel', onTouchCancel);

  return {
    update(next: PullToRefreshOptions) {
      options = next;
    },
    destroy() {
      node.removeEventListener('touchstart', onTouchStart);
      node.removeEventListener('touchmove', onTouchMove);
      node.removeEventListener('touchend', onTouchEnd);
      node.removeEventListener('touchcancel', onTouchCancel);
      hide();
    },
  };
}
