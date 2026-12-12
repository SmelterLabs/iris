// @vitest-environment jsdom
/**
 * Import sign-ins: the entry in Settings → Browser and its dialog, against a stand-in
 * backend that records what the dialog asks for. The stand-in never has a cookie to give:
 * like the real backend, it answers with site names and counts only.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { overlayElements } from '../browserPane';
import type { ImportListing, ImportSources, ImportSummary } from '../browserImport';

const SOURCES: ImportSources = {
  available: true,
  reason: null,
  sources: [
    { id: 'demo', name: 'Demo Browser', kind: 'chromium', debuggingAddress: 'demo://inspect/#remote-debugging' },
    { id: 'firefox-0a1b2c3d4e5f6071', name: 'Firefox', kind: 'firefox', debuggingAddress: null },
  ],
};

const LISTING: ImportListing = {
  token: 7,
  sourceName: 'Demo Browser',
  sites: [
    { site: 'harbor-bank.example', label: 'banking', cookies: 4 },
    { site: 'postbox.example', label: 'email', cookies: 2 },
    { site: 'one-login.example', label: 'signIn', cookies: 1 },
    { site: 'maple-forum.example', label: null, cookies: 7 },
    { site: 'zebra-news.example', label: null, cookies: 3 },
  ],
  cookies: 17,
  skipped: 2,
  validForSeconds: 600,
};

const backend = vi.hoisted(() => ({
  sources: null as unknown,
  sourceCalls: 0,
  reads: [] as string[],
  /** Request numbers handed out so far, and a gate that holds the next one back. */
  issued: 0,
  beginGate: null as null | Promise<void>,
  /** The request id of each read, in order. */
  requests: [] as number[],
  /** As the backend tracks it: the read in progress, and the list it holds cookies for. */
  current: null as null | number,
  held: null as null | { token: number; requestId: number },
  /** The unanswered calls, by request id: what the dialog is still waiting on. */
  pending: new Map<number, { resolve: (listing: unknown) => void; reject: (err: unknown) => void }>(),
  /** The backend finishes a read and holds its cookies; the answer is not delivered yet. */
  publish(requestId: number, listing: { token: number }) {
    if (this.current !== requestId) return;
    this.current = null;
    this.held = { token: listing.token, requestId };
  },
  /** Settles the latest read, as the browser's prompt would: published and delivered. */
  settleRead: null as null | { resolve: (listing: unknown) => void; reject: (err: unknown) => void },
  writes: [] as Array<{ token: number; sites: string[] }>,
  writeAnswer: null as unknown,
  writeFailure: null as unknown,
  cancels: 0,
  cancelled: [] as number[],
  drops: [] as number[],
  /** A backend whose read still answers after it was cancelled. */
  answersLate: false,
}));

vi.mock('../browserImportIpc', () => ({
  browserImportSources: async () => {
    backend.sourceCalls += 1;
    return backend.sources;
  },
  browserImportBegin: async () => {
    if (backend.beginGate) await backend.beginGate;
    backend.issued += 1;
    return backend.issued;
  },
  browserImportRead: (sourceId: string, requestId: number) => {
    backend.reads.push(sourceId);
    backend.requests.push(requestId);
    // As the backend does: a new read drops what the last one left.
    backend.current = requestId;
    backend.held = null;
    return new Promise((resolve, reject) => {
      backend.pending.set(requestId, { resolve, reject });
      backend.settleRead = {
        resolve: (listing) => {
          backend.publish(requestId, listing as { token: number });
          resolve(listing);
        },
        reject,
      };
    });
  },
  browserImportWrite: async (token: number, sites: string[]) => {
    // As the backend does: only the held list can be written, and only once.
    if (backend.held?.token !== token) {
      backend.held = null;
      throw { kind: 'expired', message: 'The site list is no longer held. Read the sign-ins again; nothing was imported.' };
    }
    backend.held = null;
    backend.writes.push({ token, sites });
    if (backend.writeFailure) throw backend.writeFailure;
    return backend.writeAnswer;
  },
  // As the backend does: a cancel covers that request and every older one, in progress or
  // held, and touches no later one.
  browserImportCancel: async (requestId: number) => {
    backend.cancels += 1;
    backend.cancelled.push(requestId);
    if (requestId < 1 || requestId > backend.issued) return;
    if (backend.held !== null && backend.held.requestId <= requestId) backend.held = null;
    const current = backend.current;
    if (current !== null && current <= requestId) {
      backend.current = null;
      if (backend.answersLate) return;
      backend.pending.get(current)?.reject({ kind: 'cancelled', message: 'The import was cancelled. Nothing was read.' });
      backend.pending.delete(current);
    }
  },
  browserImportDrop: async (token: number) => {
    backend.drops.push(token);
    if (backend.held?.token === token) backend.held = null;
  },
}));

import BrowserImportEntry from '../settings/BrowserImportEntry.svelte';

let mounted: Record<string, unknown> | null = null;

beforeEach(() => {
  Object.assign(backend, {
    sources: SOURCES,
    sourceCalls: 0,
    reads: [],
    issued: 0,
    beginGate: null,
    requests: [],
    current: null,
    held: null,
    pending: new Map(),
    settleRead: null,
    writes: [],
    writeAnswer: {
      sites: [
        { site: 'maple-forum.example', cookies: 7, failed: 0, skipped: 0 },
        { site: 'zebra-news.example', cookies: 2, failed: 1, skipped: 0 },
      ],
      cookies: 9,
      failed: 1,
      sessionCookies: 1,
      expired: 0,
      needsOpenTab: 0,
    } satisfies ImportSummary,
    writeFailure: null,
    cancels: 0,
    cancelled: [],
    drops: [],
    answersLate: false,
  });
});

afterEach(() => {
  if (mounted) void unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

const find = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const dialog = () => find('[data-browser-import-dialog]');
const phase = () => dialog()?.dataset.browserImportDialog;
const openButton = () => find<HTMLButtonElement>('[data-browser-import-open]')!;
const siteBox = (site: string) => find<HTMLInputElement>(`[data-import-site="${site}"]`)!;
const listedSites = () =>
  [...document.querySelectorAll<HTMLInputElement>('[data-import-site]')].map((box) => box.dataset.importSite);

async function render() {
  mounted = mount(BrowserImportEntry, { target: document.body, props: {} });
  await settle();
}

async function openDialog() {
  await render();
  openButton().click();
  await settle();
}

async function readSites(listing: ImportListing = LISTING) {
  await openDialog();
  find('[data-import-read]')!.click();
  await settle();
  backend.settleRead!.resolve(listing);
  backend.settleRead = null;
  await settle();
}

function press(key: string) {
  window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

describe('the Import sign-ins entry', () => {
  it('asks the backend nothing until it is opened', async () => {
    await render();
    expect(openButton().textContent).toContain('Import sign-ins');
    expect(dialog()).toBeNull();
    expect(backend.sourceCalls).toBe(0);
    expect(backend.cancels).toBe(0);
  });

  it('opens a modal dialog that the Browser tab page steps aside for', async () => {
    await openDialog();
    const panel = find('[role="dialog"]')!;
    expect(panel.getAttribute('aria-modal')).toBe('true');
    expect(panel.classList.contains('iris-float')).toBe(true);
    expect(dialog()!.classList.contains('iris-modal-backdrop')).toBe(true);
    // The rule the Browser tab hides its native page by finds both surfaces.
    const placeholder = document.createElement('div');
    document.body.appendChild(placeholder);
    const overlays = overlayElements(placeholder);
    expect(overlays).toContain(dialog());
    expect(overlays).toContain(panel);
  });

  it('lists the browsers found and shows the steps for the one selected', async () => {
    await openDialog();
    expect(phase()).toBe('choose');
    expect(find('[data-import-source="demo"]')!.getAttribute('aria-checked')).toBe('true');
    const steps = () => find('[data-import-steps]')!.textContent ?? '';
    expect(steps()).toContain('demo://inspect/#remote-debugging');
    expect(steps()).toContain('Iris does not turn it on');
    expect(steps()).toContain('Choose Allow');

    find('[data-import-source="firefox-0a1b2c3d4e5f6071"]')!.click();
    await settle();
    expect(steps()).toContain('nothing to switch on');
    expect(steps()).not.toContain('remote debugging');
    expect(backend.reads).toEqual([]);
  });

  it('says so when no browser was found', async () => {
    backend.sources = { available: true, reason: null, sources: [] };
    await openDialog();
    expect(find('[data-import-empty]')!.textContent).toContain('No browser Iris can import from was found');
    expect(find('[data-import-read]')).toBeNull();
  });

  it('says it is not available yet on another system', async () => {
    backend.sources = {
      available: false,
      reason: 'Importing sign-ins is available in Iris for Windows. It is not available on macOS and Linux yet.',
      sources: [],
    };
    await openDialog();
    expect(find('[data-import-unavailable]')!.textContent).toContain('not available on macOS and Linux yet');
    expect(find('[data-import-read]')).toBeNull();
  });
});

describe('reading', () => {
  it('waits for the browser and can be cancelled without a message', async () => {
    await openDialog();
    find('[data-import-read]')!.click();
    await settle();
    expect(phase()).toBe('reading');
    expect(backend.reads).toEqual(['demo']);
    expect(find('[data-import-waiting]')!.textContent).toContain('Accept its "Allow remote debugging?" prompt');

    find('[data-import-cancel-read]')!.click();
    await settle();
    // The cancel names the read it is for.
    expect(backend.requests).toEqual([1]);
    expect(backend.cancelled).toEqual([1]);
    expect(phase()).toBe('choose');
    expect(find('[data-import-error]')).toBeNull();
    // One read was asked for: nothing connects again on its own.
    expect(backend.reads).toEqual(['demo']);
  });

  it('never asks for a read that was cancelled before its request number arrived', async () => {
    let open: () => void = () => {};
    backend.beginGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    await openDialog();
    find('[data-import-read]')!.click();
    await settle();
    expect(phase()).toBe('reading');
    expect(backend.reads).toEqual([]);
    find('[data-import-cancel-read]')!.click();
    await settle();
    expect(phase()).toBe('choose');

    // The number arrives late. No read is sent under it, and nothing is cancelled with it.
    backend.beginGate = null;
    open();
    await settle();
    expect(backend.reads).toEqual([]);
    expect(backend.cancelled).toEqual([]);
    expect(phase()).toBe('choose');

    // The next read is its own request and goes through.
    find('[data-import-read]')!.click();
    await settle();
    expect(backend.requests).toEqual([2]);
    backend.settleRead!.resolve(LISTING);
    await settle();
    expect(phase()).toBe('sites');
  });

  it('keeps a retried import when the cancelled attempt gets its request number afterwards', async () => {
    let open: () => void = () => {};
    backend.beginGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    await openDialog();
    // First attempt: cancelled while its request number is still on the way.
    find('[data-import-read]')!.click();
    await settle();
    find('[data-import-cancel-read]')!.click();
    await settle();
    // Retry: gets its number at once, is read, and its site list is on screen.
    backend.beginGate = null;
    find('[data-import-read]')!.click();
    await settle();
    expect(backend.requests).toEqual([1]);
    backend.settleRead!.resolve(LISTING);
    await settle();
    expect(phase()).toBe('sites');
    expect(backend.held).toEqual({ token: LISTING.token, requestId: 1 });

    // Now the first attempt's number arrives, and it is the higher one. A cancel sent with
    // it would take the retry's cookies along; none is sent.
    open();
    await settle();
    expect(backend.issued).toBe(2);
    expect(backend.cancelled).toEqual([]);
    expect(backend.held).toEqual({ token: LISTING.token, requestId: 1 });
    expect(phase()).toBe('sites');

    find('[data-import-write]')!.click();
    await settle();
    expect(phase()).toBe('done');
    expect(find('[data-import-error]')).toBeNull();
    expect(backend.writes).toHaveLength(1);
  });

  it('ignores an answer that arrives after Cancel, and has it dropped', async () => {
    backend.answersLate = true;
    await openDialog();
    find('[data-import-read]')!.click();
    await settle();
    find('[data-import-cancel-read]')!.click();
    await settle();
    expect(phase()).toBe('choose');
    expect(backend.cancels).toBe(1);

    // The browser answered just as the person cancelled.
    backend.settleRead!.resolve(LISTING);
    backend.settleRead = null;
    await settle();
    expect(phase()).toBe('choose');
    expect(find('[data-import-sites]')).toBeNull();
    expect(find('[data-import-error]')).toBeNull();
    // The stale list is dropped by its own token. No second, sweeping cancel is sent.
    expect(backend.cancels).toBe(1);
    expect(backend.drops).toEqual([LISTING.token]);
    expect(backend.writes).toEqual([]);
  });

  /** Read A finishes in the backend, is cancelled before its answer arrives, and read B starts. */
  async function cancelledReadThenNewRead() {
    await openDialog();
    find('[data-import-read]')!.click();
    await settle();
    const first = backend.requests[0];
    backend.publish(first, LISTING);
    expect(backend.held).toEqual({ token: LISTING.token, requestId: first });
    find('[data-import-cancel-read]')!.click();
    await settle();
    expect(backend.held).toBeNull();
    find('[data-import-read]')!.click();
    await settle();
    const second = backend.requests[1];
    expect(second).not.toBe(first);
    expect(backend.current).toBe(second);
    return { first, second, lateAnswer: () => backend.pending.get(first)!.resolve(LISTING) };
  }

  const SECOND_LISTING: ImportListing = { ...LISTING, token: 42 };

  it('lets a new read finish and be written when the cancelled read answers while it waits', async () => {
    const { second, lateAnswer } = await cancelledReadThenNewRead();
    lateAnswer();
    await settle();
    // The late answer cancelled nothing: the new read is still the one waiting.
    expect(phase()).toBe('reading');
    expect(backend.current).toBe(second);
    expect(backend.cancelled).not.toContain(second);

    backend.settleRead!.resolve(SECOND_LISTING);
    await settle();
    expect(phase()).toBe('sites');
    find('[data-import-write]')!.click();
    await settle();
    expect(phase()).toBe('done');
    expect(backend.writes).toHaveLength(1);
    expect(backend.writes[0].token).toBe(42);
  });

  it('keeps the cookies of a new read when the cancelled read answers after it', async () => {
    const { second, lateAnswer } = await cancelledReadThenNewRead();
    backend.settleRead!.resolve(SECOND_LISTING);
    await settle();
    expect(phase()).toBe('sites');
    lateAnswer();
    await settle();
    // The list on screen still has its cookies behind it.
    expect(phase()).toBe('sites');
    expect(backend.held).toEqual({ token: 42, requestId: second });
    find('[data-import-write]')!.click();
    await settle();
    expect(phase()).toBe('done');
    expect(find('[data-import-error]')).toBeNull();
    expect(backend.writes[0].token).toBe(42);
  });

  it('ignores the late answer of a cancelled read when a new read is already waiting', async () => {
    backend.answersLate = true;
    await openDialog();
    find('[data-import-read]')!.click();
    await settle();
    const first = backend.settleRead!;
    press('Escape');
    await settle();
    expect(phase()).toBe('choose');
    find('[data-import-read]')!.click();
    await settle();
    expect(phase()).toBe('reading');
    first.resolve(LISTING);
    await settle();
    expect(phase()).toBe('reading');
    expect(find('[data-import-sites]')).toBeNull();
  });

  it.each([
    ['debugging_off', 'Demo Browser is not accepting a debugging connection.'],
    ['declined', 'Demo Browser refused the connection.'],
    ['not_running', 'Demo Browser is not running.'],
    ['timed_out', 'Demo Browser did not answer in time.'],
    ['no_cookies', 'Demo Browser has no cookies that can be imported.'],
  ])('shows the %s error and lets the person try again', async (kind, message) => {
    await openDialog();
    find('[data-import-read]')!.click();
    await settle();
    backend.settleRead!.reject({ kind, message });
    backend.settleRead = null;
    await settle();
    expect(phase()).toBe('choose');
    const error = find('[data-import-error]')!;
    expect(error.dataset.importError).toBe(kind);
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toContain(message);
    expect(find('[data-import-read]')).not.toBeNull();
    // An error is not retried behind the person's back.
    expect(backend.reads).toHaveLength(1);
  });
});

describe('choosing sites', () => {
  it('lists every site selected, labelled ones first, and copies nothing yet', async () => {
    await readSites();
    expect(phase()).toBe('sites');
    expect(listedSites()).toEqual(LISTING.sites.map((entry) => entry.site));
    expect(LISTING.sites.every((entry) => siteBox(entry.site).checked)).toBe(true);
    expect(find('[data-import-label="banking"]')!.textContent?.trim()).toBe('Banking');
    expect(find('[data-import-label="email"]')!.textContent?.trim()).toBe('Email');
    expect(find('[data-import-label="signIn"]')!.textContent?.trim()).toBe('Sign-in service');
    expect(find('[data-import-listing]')!.textContent).toContain('Nothing has been copied yet');
    expect(find('[data-import-count]')!.textContent?.trim()).toBe('5 of 5 sites selected');
    expect(find('[data-import-note]')!.textContent).toContain('2 cookies were left out');
    expect(backend.writes).toEqual([]);
  });

  it('sends only the sites left selected, with the token of the list', async () => {
    await readSites();
    for (const site of ['harbor-bank.example', 'postbox.example', 'one-login.example']) {
      siteBox(site).click();
    }
    await settle();
    expect(find('[data-import-count]')!.textContent?.trim()).toBe('2 of 5 sites selected');
    expect(find('[data-import-write]')!.textContent?.trim()).toBe('Import 2 sites');
    find('[data-import-write]')!.click();
    await settle();
    expect(backend.writes).toEqual([{ token: 7, sites: ['maple-forum.example', 'zebra-news.example'] }]);
    expect(phase()).toBe('done');
  });

  it('keeps a selection through the filter and applies Select none to the rows shown', async () => {
    await readSites();
    const filter = find<HTMLInputElement>('[data-import-filter]')!;
    filter.value = 'maple';
    filter.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    expect(listedSites()).toEqual(['maple-forum.example']);
    find('[data-import-select-none]')!.click();
    await settle();
    expect(find('[data-import-count]')!.textContent?.trim()).toBe('4 of 5 sites selected');
    filter.value = '';
    filter.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    expect(siteBox('maple-forum.example').checked).toBe(false);
    expect(siteBox('harbor-bank.example').checked).toBe(true);
  });

  it('cannot import with nothing selected', async () => {
    await readSites();
    find('[data-import-select-none]')!.click();
    await settle();
    const write = find<HTMLButtonElement>('[data-import-write]')!;
    expect(write.disabled).toBe(true);
    write.click();
    await settle();
    expect(backend.writes).toEqual([]);
  });

  it('drops what was read when the person goes back', async () => {
    await readSites();
    find('[data-import-back]')!.click();
    await settle();
    expect(backend.drops).toEqual([LISTING.token]);
    expect(backend.held).toBeNull();
    expect(phase()).toBe('choose');
    expect(backend.writes).toEqual([]);
  });

  it('drops what was read when the dialog is closed with Escape', async () => {
    await readSites();
    press('Escape');
    await settle();
    expect(dialog()).toBeNull();
    expect(backend.drops).toEqual([LISTING.token]);
    expect(backend.held).toBeNull();
    expect(backend.writes).toEqual([]);
    expect(document.activeElement).toBe(openButton());
  });

  it('goes back to the browsers with the reason when the import failed', async () => {
    backend.writeFailure = {
      kind: 'expired',
      message: 'The site list is no longer held. Read the sign-ins again; nothing was imported.',
    };
    await readSites();
    find('[data-import-write]')!.click();
    await settle();
    expect(phase()).toBe('choose');
    expect(find('[data-import-error]')!.dataset.importError).toBe('expired');
    expect(find('[data-import-error]')!.textContent).toContain('nothing was imported');
  });
});

describe('the result', () => {
  it('names the sites that were copied and does not claim they are signed in', async () => {
    await readSites();
    find('[data-import-write]')!.click();
    await settle();
    expect(find('[data-import-headline]')!.textContent?.trim()).toBe(
      '9 cookies of 2 sites were copied into the Browser tab.',
    );
    expect(find('[data-import-result="maple-forum.example"]')!.textContent).toContain('7 cookies copied');
    expect(find('[data-import-result="zebra-news.example"]')!.textContent).toContain('2 cookies copied, 1 not accepted');
    const text = dialog()!.textContent ?? '';
    expect(text).toContain('Copied does not always mean signed in');
    expect(text).not.toMatch(/you are (now )?signed in/i);

    find('[data-import-done]')!.click();
    await settle();
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(openButton());
  });

  it('shows no cookie name or value anywhere, only sites and counts', async () => {
    await readSites();
    // What the dialog was given holds no cookie, so there is none it could show.
    expect(Object.keys(LISTING.sites[0]).sort()).toEqual(['cookies', 'label', 'site']);
    find('[data-import-write]')!.click();
    await settle();
    expect(Object.keys(backend.writes[0]).sort()).toEqual(['sites', 'token']);
  });
});
