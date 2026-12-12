// @vitest-environment jsdom
/**
 * Settings → Browser → Extensions: the list, adding from a folder or a `.zip`, switching on
 * and off, removing after a confirmation, and what is said about the page reloading. The
 * backend is replaced by a stand-in that keeps a list.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserExtension, BrowserExtensionChange, ExtensionPaneOutcome } from '../browserExtensions';

function extension(id: string, name: string, overrides: Partial<BrowserExtension> = {}): BrowserExtension {
  return {
    id,
    name,
    version: '1.4.2',
    description: null,
    enabled: true,
    hasPopup: true,
    hasOptions: false,
    problem: null,
    ...overrides,
  };
}

const backend = vi.hoisted(() => ({
  list: [] as unknown[],
  listFailure: null as string | null,
  /** What the system dialog returns: an extension to add, or null when it was cancelled. */
  picked: null as unknown,
  pane: 'reloaded' as string,
  notLoaded: [] as string[],
  folderLeft: false,
  paneError: null as string | null,
  loadUnconfirmed: false,
  /** What reading the list says about the engine's answer. */
  loadPending: false,
  lists: 0,
  /** Reads of the list that fail before one succeeds again. */
  listFailsNext: 0,
  /** While set, reads of the list and additions wait for it. */
  hold: null as Promise<void> | null,
  failure: null as string | null,
  adds: [] as string[],
  toggles: [] as Array<{ id: string; enabled: boolean }>,
  removes: [] as string[],
  answer: true,
  asked: [] as Array<{ title: string; message: string; detail?: string; destructive?: boolean }>,
}));

function changed(subject: BrowserExtension | null): BrowserExtensionChange {
  return {
    extensions: backend.list as BrowserExtension[],
    pane: backend.pane as ExtensionPaneOutcome,
    subject,
    notLoaded: backend.notLoaded,
    folderLeft: backend.folderLeft,
    paneError: backend.paneError,
    // As the backend does: the engine's state when the change answers.
    loadUnconfirmed: backend.loadUnconfirmed || backend.loadPending,
  };
}

vi.mock('../browserExtensionsIpc', () => ({
  listBrowserExtensions: async () => {
    backend.lists += 1;
    if (backend.hold) await backend.hold;
    if (backend.listFailsNext > 0) {
      backend.listFailsNext -= 1;
      throw 'The list of extensions could not be read.';
    }
    if (backend.listFailure) throw backend.listFailure;
    return { extensions: backend.list, loadPending: backend.loadPending };
  },
  addBrowserExtension: async (source: string) => {
    backend.adds.push(source);
    if (backend.hold) await backend.hold;
    if (backend.failure) throw backend.failure;
    if (!backend.picked) return null;
    const added = backend.picked as BrowserExtension;
    backend.list = [...backend.list, added];
    return changed(added);
  },
  setBrowserExtensionEnabled: async (id: string, enabled: boolean) => {
    backend.toggles.push({ id, enabled });
    if (backend.failure) throw backend.failure;
    backend.list = (backend.list as BrowserExtension[]).map((item) =>
      item.id === id ? { ...item, enabled } : item,
    );
    return changed((backend.list as BrowserExtension[]).find((item) => item.id === id) ?? null);
  },
  removeBrowserExtension: async (id: string) => {
    backend.removes.push(id);
    if (backend.failure) throw backend.failure;
    const removed = (backend.list as BrowserExtension[]).find((item) => item.id === id) ?? null;
    backend.list = (backend.list as BrowserExtension[]).filter((item) => item.id !== id);
    return changed(removed);
  },
}));

vi.mock('../browserPaneIpc', () => ({
  browserErrorText: (err: unknown, fallback: string) =>
    typeof err === 'string' && err.trim() ? err : fallback,
}));

vi.mock('../confirmDialog.svelte', () => ({
  confirmDialog: async (options: { title: string; message: string; detail?: string; destructive?: boolean }) => {
    backend.asked.push(options);
    return backend.answer;
  },
  quoteSubject: (name: string) => `“${name}”`,
}));

import BrowserExtensionsSection from './BrowserExtensionsSection.svelte';

const NOTES = extension('aaaaaaaaaaaaaaaa', 'Demo Notes', { hasOptions: true });
const VAULT = extension('bbbbbbbbbbbbbbbb', 'Demo Vault', { version: '2026.1.0', description: 'Fills sign-in forms.' });

let mounted: Record<string, unknown> | null = null;

beforeEach(() => {
  Object.assign(backend, {
    list: [],
    listFailure: null,
    picked: null,
    pane: 'reloaded',
    notLoaded: [],
    folderLeft: false,
    paneError: null,
    loadUnconfirmed: false,
    loadPending: false,
    lists: 0,
    listFailsNext: 0,
    hold: null,
    failure: null,
    adds: [],
    toggles: [],
    removes: [],
    answer: true,
    asked: [],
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

async function render() {
  mounted = mount(BrowserExtensionsSection, { target: document.body, props: {} });
  await settle();
}

const loadingNote = () => document.querySelector<HTMLElement>('[data-browser-extensions-loading]');
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-browser-extension]')];
const row = (id: string) => document.querySelector<HTMLElement>(`[data-browser-extension="${id}"]`)!;
const addButton = (source: 'folder' | 'zip') =>
  document.querySelector<HTMLButtonElement>(`[data-browser-extension-add="${source}"]`)!;
const toggleOf = (id: string) => row(id).querySelector<HTMLButtonElement>('[data-browser-extension-toggle]')!;
const removeOf = (id: string) => row(id).querySelector<HTMLButtonElement>('[data-browser-extension-remove]')!;
const result = () => document.querySelector<HTMLElement>('[data-browser-extensions-result]');

describe('Settings → Browser → Extensions', () => {
  it('is empty until an extension is added, and says the page will reload', async () => {
    await render();
    expect(rows()).toEqual([]);
    expect(document.querySelector('[data-browser-extensions-empty]')?.textContent).toContain(
      'No extensions added.',
    );
    expect(document.querySelector('[data-browser-extensions-reload-note]')?.textContent).toContain(
      'restarts the page that is open in the Browser tab',
    );
    expect(document.body.textContent).toContain('Iris never downloads one');
    expect(addButton('folder').disabled).toBe(false);
    expect(addButton('zip').disabled).toBe(false);
  });

  it('lists each extension with its name and version', async () => {
    backend.list = [NOTES, { ...VAULT, enabled: false }];
    await render();
    expect(rows().map((item) => item.dataset.browserExtension)).toEqual([NOTES.id, VAULT.id]);
    expect(row(NOTES.id).querySelector('[data-browser-extension-name]')?.textContent?.trim()).toBe('Demo Notes');
    expect(row(NOTES.id).querySelector('[data-browser-extension-version]')?.textContent?.trim()).toBe('1.4.2');
    expect(row(NOTES.id).textContent).toContain('pop-up and options page');
    expect(row(VAULT.id).querySelector('[data-browser-extension-version]')?.textContent?.trim()).toBe('2026.1.0');
    expect(row(VAULT.id).textContent).toContain('Fills sign-in forms.');
    expect(toggleOf(NOTES.id).getAttribute('aria-checked')).toBe('true');
    expect(toggleOf(VAULT.id).getAttribute('aria-checked')).toBe('false');
    expect(toggleOf(VAULT.id).textContent?.trim()).toBe('Off');
    expect(document.querySelector('[data-browser-extensions-empty]')).toBeNull();
  });

  it('adds an extension from a folder and says the page was reloaded', async () => {
    backend.picked = NOTES;
    await render();
    addButton('folder').click();
    await settle();
    expect(backend.adds).toEqual(['folder']);
    expect(rows().length).toBe(1);
    expect(result()?.dataset.browserExtensionsResult).toBe('ok');
    expect(result()?.textContent).toContain('Added “Demo Notes”. The page in the Browser tab was reloaded to load it.');
  });

  it('adds an extension from a .zip while the Browser tab is closed', async () => {
    backend.picked = VAULT;
    backend.pane = 'next_open';
    await render();
    addButton('zip').click();
    await settle();
    expect(backend.adds).toEqual(['zip']);
    expect(row(VAULT.id)).not.toBeNull();
    expect(result()?.textContent).toContain('It loads the next time the Browser tab is opened.');
  });

  it('changes nothing when the dialog is cancelled', async () => {
    backend.list = [NOTES];
    await render();
    addButton('folder').click();
    await settle();
    expect(backend.adds).toEqual(['folder']);
    expect(rows().length).toBe(1);
    expect(result()).toBeNull();
    expect(addButton('folder').disabled).toBe(false);
  });

  it('shows why an invalid extension was refused', async () => {
    backend.failure = 'This is not an extension: there is no manifest.json at its top level.';
    await render();
    addButton('folder').click();
    await settle();
    expect(result()?.dataset.browserExtensionsResult).toBe('error');
    expect(result()?.getAttribute('role')).toBe('alert');
    expect(result()?.textContent).toContain('there is no manifest.json');
    expect(rows()).toEqual([]);
    expect(addButton('folder').disabled).toBe(false);
  });

  it('switches an extension off and on', async () => {
    backend.list = [NOTES];
    await render();
    toggleOf(NOTES.id).click();
    await settle();
    expect(backend.toggles).toEqual([{ id: NOTES.id, enabled: false }]);
    expect(toggleOf(NOTES.id).getAttribute('aria-checked')).toBe('false');
    expect(result()?.textContent).toContain('“Demo Notes” is off. The page in the Browser tab was reloaded without it.');

    toggleOf(NOTES.id).click();
    await settle();
    expect(backend.toggles[1]).toEqual({ id: NOTES.id, enabled: true });
    expect(toggleOf(NOTES.id).getAttribute('aria-checked')).toBe('true');
    expect(result()?.textContent).toContain('“Demo Notes” is on.');
  });

  it('asks before removing, and keeps the extension when the answer is no', async () => {
    backend.list = [NOTES];
    backend.answer = false;
    await render();
    removeOf(NOTES.id).click();
    await settle();
    expect(backend.asked.length).toBe(1);
    expect(backend.asked[0]).toMatchObject({ title: 'Remove extension?', destructive: true });
    expect(backend.asked[0].message).toContain('“Demo Notes”');
    expect(backend.asked[0].detail).toContain('copy of it in the Iris data directory is deleted');
    // What the extension saved in the pane's profile is not promised to be gone.
    expect(backend.asked[0].detail).toContain('may stay there');
    expect(backend.asked[0].detail).not.toContain('anything the extension stored');
    expect(backend.asked[0].detail).toContain('restarts, which ends sign-ins that only last until the browser closes');
    expect(backend.removes).toEqual([]);
    expect(rows().length).toBe(1);
  });

  it('does not announce a reload for an extension that is switched off', async () => {
    backend.list = [{ ...NOTES, enabled: false }];
    backend.answer = false;
    await render();
    removeOf(NOTES.id).click();
    await settle();
    expect(backend.asked[0].detail).toContain('copy of it in the Iris data directory is deleted');
    expect(backend.asked[0].detail).not.toContain('restarts, which ends sign-ins that only last until the browser closes');
  });

  it('removes an extension and says its folder was deleted', async () => {
    backend.list = [NOTES, VAULT];
    await render();
    removeOf(NOTES.id).click();
    await settle();
    expect(backend.removes).toEqual([NOTES.id]);
    expect(rows().map((item) => item.dataset.browserExtension)).toEqual([VAULT.id]);
    expect(result()?.dataset.browserExtensionsResult).toBe('ok');
    expect(result()?.textContent).toContain('Removed “Demo Notes” and deleted its folder.');
  });

  it('is empty again after the last extension is removed', async () => {
    backend.list = [NOTES];
    await render();
    removeOf(NOTES.id).click();
    await settle();
    expect(rows()).toEqual([]);
    expect(document.querySelector('[data-browser-extensions-empty]')).not.toBeNull();
  });

  it('warns when the engine refused an extension or a folder could not be deleted', async () => {
    backend.picked = NOTES;
    backend.notLoaded = ['Demo Notes'];
    await render();
    addButton('folder').click();
    await settle();
    expect(result()?.dataset.browserExtensionsResult).toBe('warn');
    expect(result()?.textContent).toContain('The browser engine did not load: Demo Notes.');

    backend.notLoaded = [];
    backend.folderLeft = true;
    removeOf(NOTES.id).click();
    await settle();
    expect(result()?.dataset.browserExtensionsResult).toBe('warn');
    expect(result()?.textContent).toContain('deleted the next time Iris starts');
  });

  it('warns when the engine has not finished loading the extensions', async () => {
    backend.picked = NOTES;
    backend.loadUnconfirmed = true;
    await render();
    addButton('folder').click();
    await settle();
    expect(result()?.dataset.browserExtensionsResult).toBe('warn');
    expect(loadingNote()?.textContent).toContain('it is not known yet whether each one loaded');
  });

  it('keeps the loading warning when Settings is reopened before the engine has answered', async () => {
    const unmountSection = async () => {
      if (mounted) await unmount(mounted);
      mounted = null;
    };
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const reopen = async () => {
      await unmountSection();
      mounted = mount(BrowserExtensionsSection, { target: document.body, props: { pollMs: 15 } });
      await settle();
    };

    // A change brought the page back before the engine had answered for every extension.
    backend.picked = NOTES;
    backend.loadUnconfirmed = true;
    backend.loadPending = true;
    await reopen();
    addButton('folder').click();
    await settle();
    expect(loadingNote()).not.toBeNull();

    // Settings is closed and opened again while the engine still loads: the warning is
    // there again, and the row does not pass for a loaded extension without it.
    await reopen();
    expect(rows().map((item) => item.dataset.browserExtension)).toEqual([NOTES.id]);
    expect(loadingNote()?.textContent).toContain('still loading the extensions');
    await reopen();
    expect(loadingNote()).not.toBeNull();

    // The delayed answer arrives while Settings is open: the list catches up by itself.
    backend.list = [{ ...NOTES, problem: 'The browser engine did not load this extension.' }];
    backend.loadPending = false;
    await wait(60);
    await settle();
    expect(loadingNote()).toBeNull();
    expect(row(NOTES.id).textContent).toContain('did not load this extension');
    // Nothing is read any more once the answer is in.
    const reads = backend.lists;
    await wait(60);
    expect(backend.lists).toBe(reads);

    // Opened once more after the result: no warning, and the refusal is on the row.
    await reopen();
    expect(loadingNote()).toBeNull();
    expect(row(NOTES.id).textContent).toContain('did not load this extension');
    expect(backend.lists).toBe(reads + 1);
  });

  const REFUSED = { ...NOTES, problem: 'The browser engine did not load this extension.' };
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const openPolling = async (pollMs = 15) => {
    mounted = mount(BrowserExtensionsSection, { target: document.body, props: { pollMs } });
    await settle();
  };

  it('keeps the loading warning when an extension that is switched off is removed', async () => {
    // The engine still answers for the extension that is on; the other one is not loaded,
    // so removing it leaves the engine alone.
    backend.list = [NOTES, { ...VAULT, enabled: false }];
    backend.loadPending = true;
    backend.pane = 'unchanged';
    await openPolling();
    expect(loadingNote()).not.toBeNull();

    removeOf(VAULT.id).click();
    await settle();
    expect(backend.removes).toEqual([VAULT.id]);
    expect(rows().map((item) => item.dataset.browserExtension)).toEqual([NOTES.id]);
    expect(loadingNote()).not.toBeNull();

    // The delayed refusal still reaches the row that stayed.
    backend.list = [REFUSED];
    backend.loadPending = false;
    await pause(80);
    await settle();
    expect(loadingNote()).toBeNull();
    expect(row(NOTES.id).textContent).toContain('did not load this extension');
  });

  it('keeps the warning and reads again after a read of the list failed', async () => {
    backend.list = [NOTES];
    backend.loadPending = true;
    // Reads 200 ms apart, and 400 ms after one that failed: wide enough to look in between.
    await openPolling(200);
    const before = backend.lists;

    // The next read fails. The warning stays, says so, and the reads go on.
    backend.listFailsNext = 1;
    backend.list = [REFUSED];
    backend.loadPending = false;
    await pause(250);
    await settle();
    expect(backend.lists).toBe(before + 1);
    expect(loadingNote()).not.toBeNull();
    expect(
      document.querySelector('[data-browser-extensions-loading-error]')?.textContent?.replace(/\s+/g, ' '),
    ).toContain('Reading the list again failed (The list of extensions could not be read). Iris keeps trying.');
    expect(rows().length).toBe(1);

    // The read after that succeeds and has the refusal.
    await pause(450);
    await settle();
    expect(backend.lists).toBe(before + 2);
    expect(loadingNote()).toBeNull();
    expect(row(NOTES.id).textContent).toContain('did not load this extension');
  });

  it('spaces out the reads while they keep failing', async () => {
    backend.list = [NOTES];
    backend.loadPending = true;
    await openPolling();
    const before = backend.lists;
    backend.listFailsNext = 1000;
    // Fifteen, thirty, sixty, a hundred and twenty milliseconds apart: four reads at most.
    await pause(200);
    await settle();
    expect(backend.lists - before).toBeGreaterThanOrEqual(2);
    expect(backend.lists - before).toBeLessThanOrEqual(4);
    expect(loadingNote()).not.toBeNull();
  });

  it('starts no further reads when Settings is closed while a read is still answering', async () => {
    backend.list = [NOTES];
    backend.loadPending = true;
    await openPolling();
    // The next read is under way and does not answer yet.
    let release = () => {};
    backend.hold = new Promise<void>((resolve) => (release = resolve));
    const before = backend.lists;
    await pause(40);
    expect(backend.lists).toBe(before + 1);

    await unmount(mounted!);
    mounted = null;
    backend.hold = null;
    release();
    await pause(250);
    expect(backend.lists).toBe(before + 1);
  });

  it('starts no reads when Settings is closed while a change is still answering', async () => {
    await openPolling();
    let release = () => {};
    backend.hold = new Promise<void>((resolve) => (release = resolve));
    backend.picked = NOTES;
    backend.loadUnconfirmed = true;
    backend.loadPending = true;
    addButton('folder').click();
    await settle();
    expect(backend.adds).toEqual(['folder']);
    const before = backend.lists;

    await unmount(mounted!);
    mounted = null;
    backend.hold = null;
    release();
    await pause(250);
    expect(backend.lists).toBe(before);
  });

  it('stops reading the list when Settings is closed while the engine still loads', async () => {
    backend.list = [NOTES];
    backend.loadPending = true;
    mounted = mount(BrowserExtensionsSection, { target: document.body, props: { pollMs: 15 } });
    await settle();
    expect(loadingNote()).not.toBeNull();
    await unmount(mounted);
    mounted = null;
    const reads = backend.lists;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(backend.lists).toBe(reads);
  });

  it('shows the saved list when the page could not be started again after a change', async () => {
    backend.picked = NOTES;
    backend.pane = 'failed';
    backend.paneError = 'The browser engine did not start';
    await render();
    addButton('folder').click();
    await settle();
    // The extension is on the list, so a second click would not add another copy unseen.
    expect(rows().map((item) => item.dataset.browserExtension)).toEqual([NOTES.id]);
    expect(result()?.dataset.browserExtensionsResult).toBe('warn');
    expect(result()?.textContent).toContain('Added “Demo Notes”.');
    expect(result()?.textContent).toContain(
      'could not start its page again: The browser engine did not start. Close the workspace rail',
    );

    removeOf(NOTES.id).click();
    await settle();
    expect(rows()).toEqual([]);
    expect(result()?.dataset.browserExtensionsResult).toBe('warn');
    expect(result()?.textContent).toContain('Removed “Demo Notes”');
  });

  it('marks a damaged extension and still lets it be removed', async () => {
    backend.list = [
      extension('cccccccccccccccc', 'Damaged extension', {
        version: '',
        hasPopup: false,
        problem: 'Its folder is no longer a valid extension. Remove it and add it again.',
      }),
    ];
    await render();
    const damaged = row('cccccccccccccccc');
    expect(damaged.querySelector('[data-browser-extension-status="problem"]')?.textContent).toContain(
      'no longer a valid extension',
    );
    expect(damaged.querySelector('[data-browser-extension-version]')).toBeNull();
    expect(removeOf('cccccccccccccccc').disabled).toBe(false);
  });

  it('says so when the list could not be read, and offers nothing to add to', async () => {
    backend.listFailure = 'The list of extensions is damaged and could not be read.';
    await render();
    expect(document.querySelector('[data-browser-extensions-load-error]')?.textContent).toContain('damaged');
    expect(addButton('folder').disabled).toBe(true);
    expect(document.querySelector('[data-browser-extensions-empty]')).toBeNull();
  });
});
