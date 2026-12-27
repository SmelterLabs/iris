/**
 * How much of the window the on-screen keyboard covers, as `--iris-covered-top` and
 * `--iris-covered-bottom` on the active overlay surfaces rather than `:root`.
 *
 * A phone's browser slides the keyboard over the page without telling the layout: what is
 * fixed to the bottom of the window is then behind it. `theme/phone.css` places dialogs,
 * Settings and the covering workspace rail inside what is left. Writing the properties
 * only to those mounted surfaces (and skipping unchanged frames) avoids invalidating CSS
 * variable inheritance across the chat transcript on every `visualViewport` resize/scroll.
 */

/** Selectors in `src/theme/phone.css` that read `--iris-covered-top` or `--iris-covered-bottom`. */
export const KEYBOARD_INSET_SELECTOR =
  ".iris-modal-backdrop:not(button), .iris-settings-surface, [data-right-rail='overlay']";

const COVERED_TOP = '--iris-covered-top';
const COVERED_BOTTOM = '--iris-covered-bottom';

function clampPx(px: number): number {
  const covered = Math.round(px);
  return covered > 0 ? covered : 0;
}

function setInsetProperty(style: CSSStyleDeclaration, name: string, px: number): void {
  if (px > 0) style.setProperty(name, `${px}px`);
  else style.removeProperty(name);
}

export function followKeyboardInset(view: VisualViewport | null = window.visualViewport ?? null): () => void {
  if (!view) return () => {};

  let top = 0;
  let bottom = 0;
  const targets = new Set<HTMLElement>();
  let observer: MutationObserver | null = null;

  const addTarget = (el: HTMLElement) => {
    if (targets.has(el)) return;
    targets.add(el);
    if (top > 0) el.style.setProperty(COVERED_TOP, `${top}px`);
    if (bottom > 0) el.style.setProperty(COVERED_BOTTOM, `${bottom}px`);
  };

  const removeTarget = (el: HTMLElement) => {
    if (!targets.delete(el)) return;
    el.style.removeProperty(COVERED_TOP);
    el.style.removeProperty(COVERED_BOTTOM);
  };

  const collectIn = (root: ParentNode) => {
    for (const el of root.querySelectorAll<HTMLElement>(KEYBOARD_INSET_SELECTOR)) {
      addTarget(el);
    }
  };

  const startObserving = () => {
    const root = document.body ?? document.documentElement;
    if (!root) return;
    collectIn(root);
    if (typeof MutationObserver === 'undefined') return;
    observer = new MutationObserver((records) => {
      let checkDisconnected = false;
      for (const record of records) {
        if (record.type === 'childList') {
          if (record.removedNodes.length > 0 && targets.size > 0) checkDisconnected = true;
          for (const node of record.addedNodes) {
            if (!(node instanceof HTMLElement)) continue;
            if (node.matches(KEYBOARD_INSET_SELECTOR)) addTarget(node);
            if (node.firstElementChild !== null) collectIn(node);
          }
        } else if (record.type === 'attributes' && record.target instanceof HTMLElement) {
          if (record.target.matches(KEYBOARD_INSET_SELECTOR)) addTarget(record.target);
          else removeTarget(record.target);
        }
      }
      if (checkDisconnected) {
        for (const el of targets) {
          if (!el.isConnected) removeTarget(el);
        }
      }
    });
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'data-right-rail'],
    });
  };

  const stopObserving = () => {
    observer?.disconnect();
    observer = null;
    for (const el of targets) {
      el.style.removeProperty(COVERED_TOP);
      el.style.removeProperty(COVERED_BOTTOM);
    }
    targets.clear();
  };

  const update = () => {
    // Zoomed in, the visible part is small because it was asked for, not because it is covered.
    const zoomed = view.scale > 1.01;
    const nextTop = zoomed ? 0 : clampPx(view.offsetTop);
    const nextBottom = zoomed ? 0 : clampPx(window.innerHeight - view.offsetTop - view.height);
    if (nextTop === top && nextBottom === bottom) return;

    const topChanged = nextTop !== top;
    const bottomChanged = nextBottom !== bottom;
    const wasCovered = top > 0 || bottom > 0;
    const isCovered = nextTop > 0 || nextBottom > 0;
    top = nextTop;
    bottom = nextBottom;

    if (!isCovered) {
      stopObserving();
      return;
    }

    if (!wasCovered) {
      startObserving();
      return;
    }

    for (const el of targets) {
      if (!el.isConnected) {
        removeTarget(el);
        continue;
      }
      if (topChanged) setInsetProperty(el.style, COVERED_TOP, top);
      if (bottomChanged) setInsetProperty(el.style, COVERED_BOTTOM, bottom);
    }
  };

  update();
  view.addEventListener('resize', update);
  view.addEventListener('scroll', update);
  return () => {
    view.removeEventListener('resize', update);
    view.removeEventListener('scroll', update);
    top = 0;
    bottom = 0;
    stopObserving();
  };
}
