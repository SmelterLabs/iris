/**
 * The Browser tab of the right rail: the rules its page follows, as plain TypeScript.
 *
 * The page is a native webview laid over the Iris window, not an element of the interface.
 * It is therefore drawn above everything the interface draws. Two things follow, and both
 * are decided here so they can be tested without a window:
 *
 * - where the page sits: the rectangle of a placeholder element in the tab body
 *   (`paneBounds`);
 * - when it must not be on screen at all: whenever the tab is not showing, or anything the
 *   interface draws would have to appear over it (`paneHideReason`).
 */

/** A rectangle in the window, in CSS pixels. */
export interface PaneRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What the engine reports about the page; mirrors `PaneSnapshot` in `browser.rs`. */
export interface PaneSnapshot {
  open: boolean;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /**
   * On a closed snapshot: why the page was closed for good (its engine could not be
   * brought up as asked). A page that is closed only to be started again has none.
   */
  failure?: string | null;
}

/** Something the page was refused; mirrors `PaneNotice` in `browser.rs`. */
export interface PaneNotice {
  kind: 'download_blocked' | 'scheme_blocked' | 'own_address_blocked';
  url: string;
}

export const CLOSED_PANE: PaneSnapshot = {
  open: false,
  url: '',
  title: '',
  loading: false,
  canGoBack: false,
  canGoForward: false,
};

/** What the page shows before an address was entered. */
export const BLANK_URL = 'about:blank';

/**
 * Elements the interface draws over other content. Every floating surface carries
 * `iris-float` (menus, popovers, dialog panels, notes), a modal dialog also has
 * `iris-modal-backdrop`, and a drop target shows `iris-drag-overlay`.
 */
export const PANE_OVERLAY_CLASSES = ['iris-float', 'iris-modal-backdrop', 'iris-drag-overlay'] as const;

/** Space kept free around the page when testing whether an overlay touches it (shadows). */
export const PANE_OVERLAY_MARGIN = 8;

/** Smallest placeholder the page is shown in; below it the tab is too small to be of use. */
export const PANE_MIN_EDGE = 40;

/**
 * The placeholder's rectangle as whole pixels. Edges are rounded, not sizes, so the page
 * never reaches past the placeholder by a rounding step.
 */
export function paneBounds(rect: PaneRect): PaneRect {
  const left = Math.ceil(rect.x);
  const top = Math.ceil(rect.y);
  const right = Math.floor(rect.x + rect.width);
  const bottom = Math.floor(rect.y + rect.height);
  return {
    x: Math.max(0, left),
    y: Math.max(0, top),
    width: Math.max(0, right - Math.max(0, left)),
    height: Math.max(0, bottom - Math.max(0, top)),
  };
}

export function sameRect(a: PaneRect | null, b: PaneRect | null): boolean {
  if (!a || !b) return a === b;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** Whether two rectangles overlap, or come within `margin` pixels of each other. */
export function rectsTouch(a: PaneRect, b: PaneRect, margin: number = 0): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false;
  return (
    a.x < b.x + b.width + margin &&
    b.x < a.x + a.width + margin &&
    a.y < b.y + b.height + margin &&
    b.y < a.y + a.height + margin
  );
}

/** Why the page is not on screen. */
export type PaneHideReason =
  /** Another tab of the rail is showing. */
  | 'tab'
  /** The window is minimised or otherwise not visible. */
  | 'window'
  /** The part of the window the rail is in does not take input (Settings is open). */
  | 'inert'
  /** The rail is being resized. */
  | 'resizing'
  /** A menu, popover, dialog or drop target is over the rail. */
  | 'overlay'
  /** The tab shows something of its own in place of the page (start screen, a message). */
  | 'cover'
  /** The placeholder has no usable size. */
  | 'size';

export interface PaneVisibilityInput {
  /** Whether the Browser tab is the tab on screen. */
  active: boolean;
  /** Whether the document is visible (`document.visibilityState`). */
  documentVisible: boolean;
  /** Whether the placeholder is inside an `inert` part of the window. */
  inert: boolean;
  /** Whether the rail's width is being dragged. */
  resizing: boolean;
  /** Whether the tab shows its own content in place of the page. */
  covered: boolean;
  /** The placeholder's rectangle, or null before it was measured. */
  pane: PaneRect | null;
  /** Rectangles of everything the interface currently draws over other content. */
  overlays: readonly PaneRect[];
}

/**
 * The first reason the page must not be on screen, or null when it may be shown. The order
 * is the order of cost: reasons that need no geometry come first.
 */
export function paneHideReason(input: PaneVisibilityInput): PaneHideReason | null {
  if (!input.active) return 'tab';
  if (!input.documentVisible) return 'window';
  if (input.inert) return 'inert';
  if (input.resizing) return 'resizing';
  if (input.covered) return 'cover';
  const pane = input.pane;
  if (!pane || pane.width < PANE_MIN_EDGE || pane.height < PANE_MIN_EDGE) return 'size';
  if (input.overlays.some((overlay) => rectsTouch(pane, overlay, PANE_OVERLAY_MARGIN))) {
    return 'overlay';
  }
  return null;
}

/**
 * The overlay elements that could cover `placeholder`: every element carrying one of
 * `PANE_OVERLAY_CLASSES`, except those the placeholder is inside of (in a narrow window the
 * rail itself is a floating surface).
 */
export function overlayElements(placeholder: Element, root: Document = document): Element[] {
  const found: Element[] = [];
  for (const name of PANE_OVERLAY_CLASSES) {
    for (const element of root.getElementsByClassName(name)) {
      if (!element.contains(placeholder) && !found.includes(element)) found.push(element);
    }
  }
  return found;
}

// --- Address field --------------------------------------------------------------------------

/** Where a search for words typed into the address field goes. */
export const SEARCH_URL = 'https://duckduckgo.com/?q=';

export type AddressResult =
  | { kind: 'url'; url: string }
  | { kind: 'search'; url: string }
  | { kind: 'empty' }
  | { kind: 'refused'; message: string };

const HOST_PATTERN = /^(localhost|\[[0-9a-f:.]+\]|(\d{1,3}\.){3}\d{1,3}|([a-z0-9-]+\.)+[a-z0-9-]{2,})(:\d{1,5})?$/i;

function isLocalHost(host: string): boolean {
  const name = host.replace(/:\d+$/, '').toLowerCase();
  if (name === 'localhost' || name === '[::1]') return true;
  // A host is an IPv4 address only when its last part is a number (decimal or hex, as the
  // URL parser reads it). Without this, a public name such as `10.example.com` would pass.
  if (!/\.(\d+|0x[\da-f]*)$/.test(name)) return false;
  return /^127\.|^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./.test(name);
}

/**
 * Turn what was typed into the address field into the address to open.
 *
 * - An `http://` or `https://` address is used as it is.
 * - Any other scheme is refused: the page shows web pages only.
 * - Something that reads as a site name, with or without a path, gets `https://` in front
 *   (`http://` for this computer and private network addresses, which rarely have a
 *   certificate).
 * - Anything else is searched for.
 */
export function normalizeAddress(input: string): AddressResult {
  const text = input.trim();
  if (!text) return { kind: 'empty' };

  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text)?.[1]?.toLowerCase();
  // `localhost:3000` and `example.com:8080` start like a scheme but are a host and a port.
  const hostWithPort = /^[^/\s]+:\d{1,5}(\/|$)/.test(text);
  if (scheme && !hostWithPort) {
    if (scheme !== 'http' && scheme !== 'https') {
      return { kind: 'refused', message: 'The Browser tab opens http:// and https:// addresses only.' };
    }
    try {
      const url = new URL(text);
      if (!url.hostname) return { kind: 'refused', message: 'That address has no site name.' };
      return { kind: 'url', url: url.href };
    } catch {
      return { kind: 'refused', message: 'That is not a web address.' };
    }
  }

  if (!/\s/.test(text)) {
    const host = text.split(/[/?#]/, 1)[0];
    if (HOST_PATTERN.test(host)) {
      try {
        return { kind: 'url', url: new URL(`${isLocalHost(host) ? 'http' : 'https'}://${text}`).href };
      } catch {
        // Falls through to a search.
      }
    }
  }
  return { kind: 'search', url: `${SEARCH_URL}${encodeURIComponent(text)}` };
}

/** The text the address field shows for the page on screen: nothing for the blank page. */
export function addressFieldText(url: string): string {
  return url === BLANK_URL ? '' : url;
}

/** Whether the pane is on the blank page it starts with, so the tab shows its start screen. */
export function isStartPage(snapshot: PaneSnapshot): boolean {
  return !snapshot.url || snapshot.url === BLANK_URL;
}

// --- Availability ---------------------------------------------------------------------------

/** What the tab says where it cannot show a page. */
export interface BrowserUnavailable {
  title: string;
  detail: string;
}

export const BROWSER_NEEDS_DESKTOP_APP: BrowserUnavailable = {
  title: 'The Browser tab is part of the desktop app',
  detail:
    'A page here runs in a browser engine inside the Iris window, which the web app does not have. ' +
    'Open the page in a tab of this browser instead.',
};

/**
 * The message for a build without the Browser tab, or null where it works. `desktop` is
 * whether Iris runs as the desktop app; `support` is the backend's answer there (null while
 * it has not answered).
 */
export function browserUnavailable(
  desktop: boolean,
  support: { available: boolean; reason: string | null } | null,
): BrowserUnavailable | null {
  if (!desktop) return BROWSER_NEEDS_DESKTOP_APP;
  if (!support || support.available) return null;
  return {
    title: 'The Browser tab is not available here yet',
    detail:
      support.reason?.trim() ||
      'The Browser tab is available in Iris for Windows. It is not available on macOS and Linux yet.',
  };
}

/** The sentence shown for something the page was refused. */
export function describeNotice(notice: PaneNotice): string {
  if (notice.kind === 'download_blocked') {
    return 'The Browser tab does not save files, so this download was cancelled. Open it in your system browser to download it.';
  }
  if (notice.kind === 'own_address_blocked') {
    return 'The page asked to open an address that belongs to Iris itself, which the Browser tab does not open.';
  }
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(notice.url)?.[1]?.toLowerCase();
  return scheme
    ? `The page asked to open a "${scheme}:" link, which the Browser tab does not open.`
    : 'The page asked to open something the Browser tab does not open.';
}
