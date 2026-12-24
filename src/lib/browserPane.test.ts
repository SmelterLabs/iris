// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  BLANK_URL,
  BROWSER_NEEDS_DESKTOP_APP,
  CLOSED_PANE,
  PANE_MIN_EDGE,
  PANE_OVERLAY_CLASSES,
  PANE_OVERLAY_MARGIN,
  SEARCH_URL,
  addressFieldText,
  browserUnavailable,
  describeNotice,
  isStartPage,
  normalizeAddress,
  overlayElements,
  paneBounds,
  paneHideReason,
  rectsTouch,
  sameRect,
  type PaneRect,
  type PaneVisibilityInput,
} from './browserPane';

const PANE: PaneRect = { x: 700, y: 120, width: 400, height: 600 };

function visibility(overrides: Partial<PaneVisibilityInput> = {}): PaneVisibilityInput {
  return {
    active: true,
    documentVisible: true,
    inert: false,
    resizing: false,
    covered: false,
    pane: PANE,
    overlays: [],
    ...overrides,
  };
}

describe('where the page sits', () => {
  it('uses the placeholder rectangle as whole pixels, never reaching past it', () => {
    expect(paneBounds({ x: 700, y: 120, width: 400, height: 600 })).toEqual(PANE);
    expect(paneBounds({ x: 700.4, y: 120.6, width: 399.2, height: 600.1 })).toEqual({
      x: 701,
      y: 121,
      width: 398,
      height: 599,
    });
  });

  it('never reports a negative position or size', () => {
    expect(paneBounds({ x: -12, y: -4, width: 100, height: 50 })).toEqual({
      x: 0,
      y: 0,
      width: 88,
      height: 46,
    });
    expect(paneBounds({ x: 10, y: 10, width: 0.2, height: 0.2 })).toEqual({
      x: 10,
      y: 10,
      width: 0,
      height: 0,
    });
  });

  it('compares rectangles by value', () => {
    expect(sameRect(PANE, { ...PANE })).toBe(true);
    expect(sameRect(PANE, { ...PANE, width: 401 })).toBe(false);
    expect(sameRect(null, null)).toBe(true);
    expect(sameRect(PANE, null)).toBe(false);
  });
});

describe('when the page is on screen', () => {
  it('shows the page when the tab is on screen and nothing is over it', () => {
    expect(paneHideReason(visibility())).toBeNull();
  });

  it('hides it while another tab of the rail is showing', () => {
    expect(paneHideReason(visibility({ active: false }))).toBe('tab');
  });

  it('hides it while the window is not visible', () => {
    expect(paneHideReason(visibility({ documentVisible: false }))).toBe('window');
  });

  it('hides it while the rail is inert, which is what Settings does', () => {
    expect(paneHideReason(visibility({ inert: true }))).toBe('inert');
  });

  it('hides it while the rail is being resized', () => {
    expect(paneHideReason(visibility({ resizing: true }))).toBe('resizing');
  });

  it('hides it while the tab shows its start screen in its place', () => {
    expect(paneHideReason(visibility({ covered: true }))).toBe('cover');
  });

  it('hides it until the placeholder has a usable size', () => {
    expect(paneHideReason(visibility({ pane: null }))).toBe('size');
    expect(paneHideReason(visibility({ pane: { ...PANE, width: PANE_MIN_EDGE - 1 } }))).toBe('size');
    expect(paneHideReason(visibility({ pane: { ...PANE, height: 0 } }))).toBe('size');
    expect(paneHideReason(visibility({ pane: { ...PANE, width: PANE_MIN_EDGE } }))).toBeNull();
  });

  it('hides it for a menu or dialog that reaches the page', () => {
    // A menu that opens from the chat and spills over the rail's left edge.
    const menu: PaneRect = { x: 560, y: 300, width: 220, height: 180 };
    expect(paneHideReason(visibility({ overlays: [menu] }))).toBe('overlay');
    // A modal backdrop covers the whole window.
    const backdrop: PaneRect = { x: 0, y: 0, width: 1280, height: 800 };
    expect(paneHideReason(visibility({ overlays: [backdrop] }))).toBe('overlay');
  });

  it('keeps it for a menu that stays clear of the page', () => {
    const menu: PaneRect = { x: 40, y: 300, width: 220, height: 180 };
    expect(paneHideReason(visibility({ overlays: [menu] }))).toBeNull();
  });

  it('counts a menu that ends just short of the page, for its shadow', () => {
    const edge = PANE.x - PANE_OVERLAY_MARGIN;
    const near: PaneRect = { x: edge - 200 + 1, y: 300, width: 200, height: 100 };
    const clear: PaneRect = { x: edge - 200, y: 300, width: 200, height: 100 };
    expect(paneHideReason(visibility({ overlays: [near] }))).toBe('overlay');
    expect(paneHideReason(visibility({ overlays: [clear] }))).toBeNull();
  });

  it('holds at every rail width: a page that reaches further left meets the same menu', () => {
    const menu: PaneRect = { x: 380, y: 200, width: 240, height: 160 };
    for (const width of [320, 420, 600, 900]) {
      const pane: PaneRect = { x: 1280 - width, y: 120, width, height: 600 };
      const touches = 1280 - width < menu.x + menu.width + PANE_OVERLAY_MARGIN;
      expect(paneHideReason(visibility({ pane, overlays: [menu] }))).toBe(touches ? 'overlay' : null);
    }
  });

  it('ignores an overlay without a size', () => {
    expect(rectsTouch(PANE, { x: 800, y: 200, width: 0, height: 0 }, PANE_OVERLAY_MARGIN)).toBe(false);
    expect(paneHideReason(visibility({ overlays: [{ x: 800, y: 200, width: 0, height: 40 }] }))).toBeNull();
  });

  it('gives the reason that costs least to know first', () => {
    const everything = visibility({
      active: false,
      documentVisible: false,
      inert: true,
      resizing: true,
      covered: true,
      pane: null,
    });
    expect(paneHideReason(everything)).toBe('tab');
    expect(paneHideReason({ ...everything, active: true })).toBe('window');
    expect(paneHideReason({ ...everything, active: true, documentVisible: true })).toBe('inert');
  });
});

describe('finding what the interface draws over the page', () => {
  it('finds every floating surface, backdrop and drop target once', () => {
    document.body.innerHTML = `
      <div id="rail"><div id="placeholder"></div></div>
      <div class="iris-float" id="menu"></div>
      <div class="iris-modal-backdrop iris-float" id="dialog"></div>
      <div class="iris-drag-overlay" id="drop"></div>
      <div class="unrelated"></div>`;
    const placeholder = document.getElementById('placeholder')!;
    const ids = overlayElements(placeholder).map((element) => element.id);
    expect(ids.sort()).toEqual(['dialog', 'drop', 'menu']);
    expect(PANE_OVERLAY_CLASSES).toContain('iris-float');
  });

  it('leaves out a surface the placeholder is inside of', () => {
    // In a narrow window the rail itself floats over the workspace.
    document.body.innerHTML = `
      <aside class="iris-float" id="rail"><div id="placeholder"></div></aside>
      <div class="iris-float" id="menu"></div>`;
    const placeholder = document.getElementById('placeholder')!;
    expect(overlayElements(placeholder).map((element) => element.id)).toEqual(['menu']);
  });
});

describe('address field', () => {
  it('uses a full web address as it is', () => {
    expect(normalizeAddress('https://example.com/docs?q=1#top')).toEqual({
      kind: 'url',
      url: 'https://example.com/docs?q=1#top',
    });
    expect(normalizeAddress('  http://example.com  ')).toEqual({ kind: 'url', url: 'http://example.com/' });
    expect(normalizeAddress('HTTPS://Example.com')).toEqual({ kind: 'url', url: 'https://example.com/' });
  });

  it('puts https:// in front of a site name', () => {
    expect(normalizeAddress('example.com')).toEqual({ kind: 'url', url: 'https://example.com/' });
    expect(normalizeAddress('docs.example.com/guide/start')).toEqual({
      kind: 'url',
      url: 'https://docs.example.com/guide/start',
    });
    expect(normalizeAddress('example.com:8443/app')).toEqual({
      kind: 'url',
      url: 'https://example.com:8443/app',
    });
  });

  it('uses http:// for this computer and private network addresses', () => {
    expect(normalizeAddress('localhost:3000')).toEqual({ kind: 'url', url: 'http://localhost:3000/' });
    expect(normalizeAddress('localhost')).toEqual({ kind: 'url', url: 'http://localhost/' });
    expect(normalizeAddress('127.0.0.1:8080/health')).toEqual({
      kind: 'url',
      url: 'http://127.0.0.1:8080/health',
    });
    expect(normalizeAddress('192.168.1.20')).toEqual({ kind: 'url', url: 'http://192.168.1.20/' });
    expect(normalizeAddress('10.0.0.5:9000')).toEqual({ kind: 'url', url: 'http://10.0.0.5:9000/' });
    expect(normalizeAddress('203.0.113.7')).toEqual({ kind: 'url', url: 'https://203.0.113.7/' });
    expect(normalizeAddress('172.16.0.5')).toEqual({ kind: 'url', url: 'http://172.16.0.5/' });
    // Short and hex spellings of an IPv4 address, which the URL parser writes out in full.
    expect(normalizeAddress('10.0.10')).toEqual({ kind: 'url', url: 'http://10.0.0.10/' });
    expect(normalizeAddress('10.0.0.0x10')).toEqual({ kind: 'url', url: 'http://10.0.0.16/' });
  });

  it('uses https:// for a site name that only begins like a private address', () => {
    for (const host of [
      '10.example.com',
      '127.example.com',
      '192.168.example.com',
      '172.16.example.com',
      '10.0.0.5.example.com',
      '127.0.0.1.example.com',
    ]) {
      expect(normalizeAddress(host), host).toEqual({ kind: 'url', url: `https://${host}/` });
    }
    expect(normalizeAddress('10.example.com:8080/login')).toEqual({
      kind: 'url',
      url: 'https://10.example.com:8080/login',
    });
  });

  it('searches for anything that is not an address', () => {
    expect(normalizeAddress('svelte runes')).toEqual({
      kind: 'search',
      url: `${SEARCH_URL}svelte%20runes`,
    });
    expect(normalizeAddress('weather')).toEqual({ kind: 'search', url: `${SEARCH_URL}weather` });
    expect(normalizeAddress('what is 2+2?')).toEqual({
      kind: 'search',
      url: `${SEARCH_URL}what%20is%202%2B2%3F`,
    });
  });

  it('refuses every scheme but http and https', () => {
    for (const text of [
      'file:///etc/hosts',
      'javascript:void(0)',
      'data:text/html,<p>hi</p>',
      'about:blank',
      'chrome://settings',
      'edge://flags',
      'tauri://localhost',
      'ftp://example.com/file',
      'mailto:someone@example.com',
    ]) {
      expect(normalizeAddress(text).kind, text).toBe('refused');
    }
  });

  it('refuses a web address without a site', () => {
    expect(normalizeAddress('https://').kind).toBe('refused');
    expect(normalizeAddress('http:///path').kind).not.toBe('search');
  });

  it('does nothing for an empty field', () => {
    expect(normalizeAddress('')).toEqual({ kind: 'empty' });
    expect(normalizeAddress('   ')).toEqual({ kind: 'empty' });
  });

  it('shows nothing in the field for the blank page', () => {
    expect(addressFieldText(BLANK_URL)).toBe('');
    expect(addressFieldText('https://example.com/')).toBe('https://example.com/');
    expect(isStartPage(CLOSED_PANE)).toBe(true);
    expect(isStartPage({ ...CLOSED_PANE, open: true, url: BLANK_URL })).toBe(true);
    expect(isStartPage({ ...CLOSED_PANE, open: true, url: 'https://example.com/' })).toBe(false);
  });
});

describe('where the Browser tab is not available', () => {
  it('says so in the web app, whatever the backend would answer', () => {
    expect(browserUnavailable(false, null)).toBe(BROWSER_NEEDS_DESKTOP_APP);
    expect(browserUnavailable(false, { available: true, reason: null })).toBe(BROWSER_NEEDS_DESKTOP_APP);
    expect(BROWSER_NEEDS_DESKTOP_APP.detail).toContain('web app');
  });

  it('says nothing in the desktop app while the backend has not answered, or where it works', () => {
    expect(browserUnavailable(true, null)).toBeNull();
    expect(browserUnavailable(true, { available: true, reason: null })).toBeNull();
  });

  it('gives the reason of a desktop build without it', () => {
    const reason = 'The Browser tab is available in Iris for Windows. It is not available on Linux yet.';
    expect(browserUnavailable(true, { available: false, reason })).toEqual({
      title: 'The Browser tab is not available here yet',
      detail: reason,
    });
    const fallback = browserUnavailable(true, { available: false, reason: '  ' });
    expect(fallback?.detail).toContain('Windows');
  });
});

describe('what the page was refused', () => {
  it('says a download was cancelled and where to get it', () => {
    const text = describeNotice({ kind: 'download_blocked', url: 'https://example.com/report.pdf' });
    expect(text).toContain('download was cancelled');
    expect(text).toContain('system browser');
  });

  it('names the kind of link that was not opened', () => {
    expect(describeNotice({ kind: 'scheme_blocked', url: 'mailto:someone@example.com' })).toContain(
      '"mailto:"',
    );
    expect(describeNotice({ kind: 'scheme_blocked', url: 'not an address' })).toContain(
      'something the Browser tab does not open',
    );
  });

  it('says an address of Iris itself is not opened', () => {
    expect(
      describeNotice({ kind: 'own_address_blocked', url: 'http://tauri.localhost/' }),
    ).toContain('belongs to Iris itself');
  });
});
