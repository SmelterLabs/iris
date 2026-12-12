// @vitest-environment jsdom
/**
 * The Browser tab of the right rail: where it says it is not available, when the page is
 * created and destroyed, where it is placed, and when it is taken off screen. The page
 * itself is a native webview, so the backend is replaced by a stand-in that records what
 * the tab asks for.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaneNotice, PaneRect, PaneSnapshot } from '../browserPane';
import type { RightRailContext } from '../rightRailTabs';

const backend = vi.hoisted(() => ({
  desktop: true,
  support: { available: true, reason: null as string | null, dataDir: '/data/iris/browser/profile' },
  supportCalls: 0,
  openFailure: null as string | null,
  navigateFailure: null as string | null,
  opens: [] as Array<{ bounds: unknown; visible: boolean }>,
  places: [] as Array<{ bounds: unknown; visible: boolean }>,
  closes: 0,
  navigations: [] as string[],
  actions: [] as string[],
  externals: [] as Array<string | undefined>,
  onState: null as ((snapshot: unknown) => void) | null,
  onNotice: null as ((notice: unknown) => void) | null,
  unlistened: 0,
  menuCalls: 0,
  /** While set, reading the extensions menu waits for it. */
  menuHold: null as Promise<void> | null,
}));

vi.mock('../browserExtensionsIpc', () => ({
  browserExtensionsMenu: async () => {
    backend.menuCalls += 1;
    if (backend.menuHold) await backend.menuHold;
    return {
      entries: [{ id: 'aaaaaaaaaaaaaaaa', name: 'Demo Notes', hasPopup: true, hasOptions: false, loaded: true }],
      loadPending: false,
    };
  },
  openBrowserExtensionPage: async () => {},
}));

vi.mock('../browserPaneIpc', () => ({
  browserDesktopRuntime: () => backend.desktop,
  browserSupport: async () => {
    backend.supportCalls += 1;
    return backend.support;
  },
  browserOpen: async (bounds: unknown, visible: boolean) => {
    backend.opens.push({ bounds, visible });
    if (backend.openFailure) throw backend.openFailure;
    return { open: true, url: 'about:blank', title: '', loading: false, canGoBack: false, canGoForward: false };
  },
  browserClose: async () => {
    backend.closes += 1;
  },
  browserPlace: async (bounds: unknown, visible: boolean) => {
    backend.places.push({ bounds, visible });
  },
  browserNavigate: async (url: string) => {
    if (backend.navigateFailure) throw backend.navigateFailure;
    backend.navigations.push(url);
  },
  browserBack: async () => {
    backend.actions.push('back');
  },
  browserForward: async () => {
    backend.actions.push('forward');
  },
  browserStop: async () => {
    backend.actions.push('stop');
  },
  browserReload: async () => {
    backend.actions.push('reload');
  },
  browserOpenExternal: async (url?: string) => {
    backend.externals.push(url);
  },
  onBrowserState: async (handler: (snapshot: unknown) => void) => {
    backend.onState = handler;
    return () => {
      backend.unlistened += 1;
    };
  },
  onBrowserNotice: async (handler: (notice: unknown) => void) => {
    backend.onNotice = handler;
    return () => {
      backend.unlistened += 1;
    };
  },
  browserErrorText: (err: unknown, fallback: string) =>
    typeof err === 'string' && err.trim() ? err : fallback,
}));

import BrowserTab from './BrowserTab.svelte';

/** Where the placeholder is in the window, as the layout would put it. */
const PLACEHOLDER: PaneRect = { x: 860, y: 117, width: 416, height: 640 };
const PAGE = 'https://example.com/';

/** Rectangles of the elements the test places; everything else has no size. */
const rects = new Map<Element, PaneRect>();
/** Frames the tab asked for and has not cancelled. */
let frames = new Map<number, FrameRequestCallback>();
let nextFrame = 1;
let mounted: Record<string, unknown> | null = null;

function box(rect: PaneRect): DOMRect {
  return {
    ...rect,
    left: rect.x,
    top: rect.y,
    right: rect.x + rect.width,
    bottom: rect.y + rect.height,
    toJSON: () => rect,
  } as DOMRect;
}

beforeEach(() => {
  Object.assign(backend, {
    desktop: true,
    support: { available: true, reason: null, dataDir: '/data/iris/browser/profile' },
    supportCalls: 0,
    openFailure: null,
    navigateFailure: null,
    opens: [],
    places: [],
    closes: 0,
    navigations: [],
    actions: [],
    externals: [],
    onState: null,
    onNotice: null,
    unlistened: 0,
    menuCalls: 0,
    menuHold: null,
  });
  rects.clear();
  frames = new Map();
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.hasAttribute('data-browser-placeholder')) return box(PLACEHOLDER);
    return box(rects.get(this) ?? { x: 0, y: 0, width: 0, height: 0 });
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('matchMedia', () => ({ addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frames.set(nextFrame, cb);
    return nextFrame++;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
});

afterEach(() => {
  if (mounted) void unmount(mounted);
  mounted = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

/** Run the frame the tab asked for, as the window would. */
async function frame() {
  const due = [...frames.values()];
  frames = new Map();
  for (const cb of due) cb(0);
  await settle();
}

async function render(
  initial: Partial<{ active: boolean; resizing: boolean; context: RightRailContext }> = {},
  parent: HTMLElement = document.body,
) {
  const props = $state({
    active: true,
    resizing: false,
    context: { session: null } as RightRailContext,
    ...initial,
  });
  mounted = mount(BrowserTab, { target: parent, props });
  await settle();
  return props;
}

function snapshot(overrides: Partial<PaneSnapshot> = {}): PaneSnapshot {
  return {
    open: true,
    url: PAGE,
    title: 'Example',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    ...overrides,
  };
}

/** The engine reports a page, as it does after a navigation. */
async function report(overrides: Partial<PaneSnapshot> = {}) {
  backend.onState?.(snapshot(overrides));
  await settle();
}

/** A tab with a page on screen. */
async function renderWithPage(initial: Parameters<typeof render>[0] = {}, parent?: HTMLElement) {
  const props = await render(initial, parent);
  await report();
  return props;
}

const view = () => document.querySelector<HTMLElement>('[data-browser-view]')?.dataset.browserView;
const placeholder = () => document.querySelector<HTMLElement>('[data-browser-placeholder]')!;
const hidden = () => placeholder().dataset.paneHidden ?? null;
const lastPlace = () => backend.places[backend.places.length - 1];
const address = () => document.querySelector<HTMLInputElement>('[data-browser-address]')!;
const action = (name: string) =>
  document.querySelector<HTMLButtonElement>(`[data-browser-action="${name}"]`);

async function enter(text: string) {
  const input = address();
  input.focus();
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await settle();
}

function overlay(className: string, rect: PaneRect): HTMLElement {
  const element = document.createElement('div');
  element.className = className;
  rects.set(element, rect);
  document.body.appendChild(element);
  return element;
}

it('takes a chat link after opening and does not replay it on later pane updates', async () => {
  const taken = vi.fn();
  const props = await render({ context: { session: null, pendingBrowserUrl: PAGE, onBrowserUrlTaken: taken } });
  expect(taken).toHaveBeenCalledOnce();
  expect(backend.navigations).toEqual([PAGE]);
  props.context.pendingBrowserUrl = null;
  await report();
  expect(backend.navigations).toEqual([PAGE]);
  props.context.pendingBrowserUrl = PAGE;
  await settle();
  expect(backend.navigations).toEqual([PAGE, PAGE]);
});

describe('where the Browser tab is not available', () => {
  it('says so in the web app and asks the backend for nothing', async () => {
    backend.desktop = false;
    await render();
    expect(view()).toBe('unavailable');
    expect(document.body.textContent).toContain('The Browser tab is part of the desktop app');
    expect(document.querySelector('[data-browser-toolbar]')).toBeNull();
    expect(document.querySelector('[data-browser-placeholder]')).toBeNull();
    expect(backend.supportCalls).toBe(0);
    expect(backend.opens).toEqual([]);
    void unmount(mounted!);
    mounted = null;
    expect(backend.closes).toBe(0);
  });

  it('gives the reason on a desktop build without it, and creates no page', async () => {
    backend.support = {
      available: false,
      reason: 'The Browser tab is available in Iris for Windows. It is not available on Linux yet.',
      dataDir: '',
    };
    await render();
    expect(view()).toBe('unavailable');
    expect(document.body.textContent).toContain('The Browser tab is not available here yet');
    expect(document.body.textContent).toContain('It is not available on Linux yet.');
    expect(backend.opens).toEqual([]);
    void unmount(mounted!);
    mounted = null;
    expect(backend.closes).toBe(0);
  });
});

describe('the page', () => {
  it('is created off screen at the placeholder, and the tab shows its start screen', async () => {
    await render();
    expect(backend.opens).toEqual([{ bounds: PLACEHOLDER, visible: false }]);
    expect(view()).toBe('start');
    expect(document.querySelector('[data-browser-start]')).not.toBeNull();
    expect(hidden()).toBe('cover');
    expect(backend.places.some((call) => call.visible)).toBe(false);
    expect(address().value).toBe('');
    expect(action('reload')?.disabled).toBe(true);
    expect(action('external')?.disabled).toBe(true);
  });

  it('is not created while the tab has never been shown', async () => {
    const props = await render({ active: false });
    expect(backend.opens).toEqual([]);
    props.active = true;
    await settle();
    expect(backend.opens.length).toBe(1);
  });

  it('is shown at the placeholder once it has a page', async () => {
    await renderWithPage();
    expect(view()).toBe('page');
    expect(hidden()).toBeNull();
    expect(lastPlace()).toEqual({ bounds: PLACEHOLDER, visible: true });
    expect(address().value).toBe(PAGE);
    expect(action('external')?.disabled).toBe(false);
  });

  it('does not offer the system browser for a page of an extension, which only this engine can open', async () => {
    await renderWithPage();
    for (const url of [
      'chrome-extension://abcdefghijklmnop/popup.html',
      'chrome-extension://abcdefghijklmnop/options.html',
    ]) {
      await report({ url });
      expect(view()).toBe('page');
      expect(action('external')?.disabled).toBe(true);
      // The page itself can still be reloaded.
      expect(action('reload')?.disabled).toBe(false);
    }
    // Back on a web page the control is there again.
    await report({ url: PAGE });
    expect(action('external')?.disabled).toBe(false);
  });

  it('is destroyed, and its events dropped, when the rail closes', async () => {
    await renderWithPage();
    void unmount(mounted!);
    mounted = null;
    expect(backend.closes).toBe(1);
    expect(backend.unlistened).toBe(2);
  });

  it('offers another try when it could not be started', async () => {
    backend.openFailure = 'The browser engine could not be started.';
    await render();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'The browser engine could not be started.',
    );
    backend.openFailure = null;
    const retry = [...document.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Try again',
    );
    retry!.click();
    await settle();
    expect(backend.opens.length).toBe(2);
    expect(view()).toBe('start');
  });

  it('keeps its controls through an ordinary restart, which closes the page for a moment', async () => {
    await renderWithPage();
    backend.onState?.({ ...snapshot(), open: false, url: '', title: '' });
    await settle();
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(address().disabled).toBe(false);
    expect(backend.opens.length).toBe(1);
    await report();
    expect(view()).toBe('page');
  });

  it('says why and offers another try when the page was closed for good', async () => {
    await renderWithPage();
    expect(address().disabled).toBe(false);
    // A restart after a change of extensions failed: the engine is closed and stays closed.
    backend.onState?.({
      open: false,
      url: '',
      title: '',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      failure: 'The page was closed: an extension that is switched off could not be removed.',
    });
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'an extension that is switched off could not be removed',
    );
    // Nothing looks usable, and nothing is started behind the message.
    expect(view()).toBe('start');
    expect(address().disabled).toBe(true);
    expect(action('reload')?.disabled).toBe(true);
    expect(action('extensions')?.disabled).toBe(true);
    expect(backend.opens.length).toBe(1);
    const retry = [...document.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Try again',
    );
    retry!.click();
    await settle();
    expect(backend.opens.length).toBe(2);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(address().disabled).toBe(false);
  });
});

describe('the extensions menu when Settings takes over', () => {
  const menu = () => document.querySelector('[data-browser-extensions-menu]');

  it('does not open over Settings that was opened from the keyboard while its list was read', async () => {
    const shell = document.createElement('div');
    document.body.appendChild(shell);
    await renderWithPage({}, shell);
    let release = () => {};
    backend.menuHold = new Promise<void>((resolve) => (release = resolve));
    action('extensions')!.click();
    await settle();
    expect(backend.menuCalls).toBe(1);
    expect(menu()).toBeNull();

    // Ctrl+, opens Settings: no press, no loss of focus, the workspace just goes inert.
    shell.setAttribute('inert', '');
    await settle();
    backend.menuHold = null;
    release();
    await settle();
    expect(menu()).toBeNull();

    // Settings is closed again: the button works as before.
    shell.removeAttribute('inert');
    await settle();
    action('extensions')!.click();
    await settle();
    expect(menu()).not.toBeNull();
  });

  it('closes an open menu when Settings is opened from the keyboard', async () => {
    const shell = document.createElement('div');
    document.body.appendChild(shell);
    await renderWithPage({}, shell);
    action('extensions')!.click();
    await settle();
    expect(menu()).not.toBeNull();
    shell.setAttribute('inert', '');
    await settle();
    expect(menu()).toBeNull();
  });
});

describe('taking the page off screen', () => {
  it('hides it while another tab is showing and shows it again after', async () => {
    const props = await renderWithPage();
    props.active = false;
    await settle();
    expect(hidden()).toBe('tab');
    expect(lastPlace()).toEqual({ bounds: null, visible: false });
    props.active = true;
    await settle();
    expect(hidden()).toBeNull();
    expect(lastPlace()).toEqual({ bounds: PLACEHOLDER, visible: true });
  });

  it('hides it from the press on the resize handle until the release', async () => {
    const props = await renderWithPage();
    props.resizing = true;
    await settle();
    expect(hidden()).toBe('resizing');
    expect(lastPlace().visible).toBe(false);
    expect(document.querySelector('[data-browser-hidden-hint]')).not.toBeNull();
    props.resizing = false;
    await settle();
    expect(lastPlace()).toEqual({ bounds: PLACEHOLDER, visible: true });
  });

  it('hides it for a menu that reaches the rail, and brings it back when the menu closes', async () => {
    await renderWithPage();
    const menu = overlay('iris-float', { x: 700, y: 300, width: 240, height: 200 });
    await settle();
    expect(hidden()).toBe('overlay');
    expect(lastPlace()).toEqual({ bounds: null, visible: false });
    expect(document.querySelector('[data-browser-hidden-hint]')?.textContent).toContain(
      'hidden while a menu or dialog is open',
    );
    menu.remove();
    await settle();
    expect(hidden()).toBeNull();
    expect(lastPlace()).toEqual({ bounds: PLACEHOLDER, visible: true });
  });

  it('hides it for a dialog and for a drop target', async () => {
    await renderWithPage();
    for (const name of ['iris-modal-backdrop', 'iris-drag-overlay']) {
      const cover = overlay(name, { x: 0, y: 0, width: 1280, height: 800 });
      await settle();
      expect(hidden(), name).toBe('overlay');
      expect(lastPlace().visible, name).toBe(false);
      cover.remove();
      await settle();
      expect(lastPlace().visible, name).toBe(true);
    }
  });

  it('leaves it on screen for a menu that stays clear of the rail', async () => {
    await renderWithPage();
    const before = backend.places.length;
    overlay('iris-float', { x: 40, y: 300, width: 240, height: 200 });
    await settle();
    expect(hidden()).toBeNull();
    expect(backend.places.length).toBe(before);
  });

  it('follows a menu that grows over the rail after it opened', async () => {
    await renderWithPage();
    const menu = overlay('iris-float', { x: 40, y: 300, width: 240, height: 200 });
    await settle();
    expect(hidden()).toBeNull();
    rects.set(menu, { x: 40, y: 300, width: 900, height: 200 });
    await frame();
    expect(hidden()).toBe('overlay');
    expect(lastPlace().visible).toBe(false);
  });

  it('watches frames only while something floats', async () => {
    await renderWithPage();
    expect(frames.size).toBe(0);
    const menu = overlay('iris-float', { x: 40, y: 300, width: 240, height: 200 });
    await settle();
    expect(frames.size).toBe(1);
    menu.remove();
    await settle();
    await frame();
    expect(frames.size).toBe(0);
  });

  it('hides it while the rail is inert, which is what Settings does', async () => {
    const shell = document.createElement('div');
    document.body.appendChild(shell);
    await renderWithPage({}, shell);
    shell.setAttribute('inert', '');
    await settle();
    expect(hidden()).toBe('inert');
    expect(lastPlace()).toEqual({ bounds: null, visible: false });
    shell.removeAttribute('inert');
    await settle();
    expect(lastPlace()).toEqual({ bounds: PLACEHOLDER, visible: true });
  });

  it('does not repeat a placement that has not changed', async () => {
    await renderWithPage();
    const before = backend.places.length;
    await report({ title: 'Example, again' });
    window.dispatchEvent(new Event('resize'));
    await settle();
    expect(backend.places.length).toBe(before);
  });
});

describe('toolbar', () => {
  it('opens what is typed into the address field', async () => {
    await render();
    await enter('example.com/docs');
    expect(backend.navigations).toEqual(['https://example.com/docs']);
    await enter('localhost:3000');
    expect(backend.navigations[1]).toBe('http://localhost:3000/');
    await enter('svelte runes');
    expect(backend.navigations[2]).toBe('https://duckduckgo.com/?q=svelte%20runes');
  });

  it('refuses an address that is not a web page, and says why', async () => {
    await render();
    await enter('file:///etc/hosts');
    expect(backend.navigations).toEqual([]);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'http:// and https:// addresses only',
    );
  });

  it('shows what the backend refused', async () => {
    backend.navigateFailure = 'That address belongs to Iris itself and cannot be opened here.';
    await render();
    await enter('example.com');
    expect(backend.navigations).toEqual([]);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('belongs to Iris itself');
  });

  it('goes back and forward only where the page has history', async () => {
    await renderWithPage();
    expect(action('back')?.disabled).toBe(true);
    expect(action('forward')?.disabled).toBe(true);
    await report({ canGoBack: true, canGoForward: true });
    action('back')!.click();
    action('forward')!.click();
    await settle();
    expect(backend.actions).toEqual(['back', 'forward']);
  });

  it('reloads a loaded page and stops a loading one', async () => {
    await renderWithPage();
    action('reload')!.click();
    await report({ loading: true });
    expect(action('reload')).toBeNull();
    action('stop')!.click();
    await settle();
    expect(backend.actions).toEqual(['reload', 'stop']);
  });

  it('opens the page on screen in the system browser', async () => {
    await renderWithPage();
    action('external')!.click();
    await settle();
    expect(backend.externals).toEqual([undefined]);
  });

  it('keeps what is being typed when the page reports a new address', async () => {
    await renderWithPage();
    const input = address();
    input.focus();
    input.value = 'exam';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await report({ url: 'https://example.com/next' });
    expect(input.value).toBe('exam');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await settle();
    expect(input.value).toBe('https://example.com/next');
  });
});

describe('what the page was refused', () => {
  async function notify(notice: PaneNotice) {
    backend.onNotice?.(notice);
    await settle();
  }
  const banner = () => document.querySelector<HTMLElement>('[data-browser-notice]');

  it('says a download was cancelled and offers the system browser', async () => {
    await renderWithPage();
    await notify({ kind: 'download_blocked', url: 'https://example.com/files/report.pdf' });
    expect(banner()?.dataset.browserNotice).toBe('download_blocked');
    expect(banner()?.textContent).toContain('this download was cancelled');
    expect(banner()?.textContent).toContain('https://example.com/files/report.pdf');
    document.querySelector<HTMLButtonElement>('[data-browser-notice-open]')!.click();
    await settle();
    expect(backend.externals).toEqual(['https://example.com/files/report.pdf']);
  });

  it('names a link it does not open, without offering to open it', async () => {
    await renderWithPage();
    await notify({ kind: 'scheme_blocked', url: 'demo-app://open/thing' });
    expect(banner()?.textContent).toContain('"demo-app:"');
    expect(document.querySelector('[data-browser-notice-open]')).toBeNull();
    document.querySelector<HTMLButtonElement>('[data-browser-notice-dismiss]')!.click();
    await settle();
    expect(banner()).toBeNull();
  });

  it('moves the page down with the placeholder while the notice is shown', async () => {
    // The notice sits above the placeholder, so it is never under the page.
    await renderWithPage();
    await notify({ kind: 'download_blocked', url: 'https://example.com/a.zip' });
    const order = banner()!.compareDocumentPosition(placeholder());
    expect(order & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
