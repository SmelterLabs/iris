// @vitest-environment jsdom
/**
 * The extensions menu of the Browser tab's toolbar: one group per extension that is switched
 * on, its pop-up and options page opened as pages, and what it shows when there is nothing
 * to open. The backend is replaced by a stand-in.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PANE_OVERLAY_CLASSES } from '../browserPane';
import type { ExtensionMenuEntry } from '../browserExtensions';

const backend = vi.hoisted(() => ({
  entries: [] as unknown[],
  menuFailure: null as string | null,
  openFailure: null as string | null,
  menuCalls: 0,
  opened: [] as Array<{ id: string; page: string }>,
}));

vi.mock('../browserExtensionsIpc', () => ({
  browserExtensionsMenu: async () => {
    backend.menuCalls += 1;
    if (backend.menuFailure) throw backend.menuFailure;
    return backend.entries;
  },
  openBrowserExtensionPage: async (id: string, page: string) => {
    if (backend.openFailure) throw backend.openFailure;
    backend.opened.push({ id, page });
  },
}));

vi.mock('../browserPaneIpc', () => ({
  browserErrorText: (err: unknown, fallback: string) =>
    typeof err === 'string' && err.trim() ? err : fallback,
}));

import BrowserExtensionsMenu from './BrowserExtensionsMenu.svelte';

const NOTES: ExtensionMenuEntry = { id: 'aaaaaaaaaaaaaaaa', name: 'Demo Notes', hasPopup: true, hasOptions: true, loaded: true };
const VAULT: ExtensionMenuEntry = { id: 'bbbbbbbbbbbbbbbb', name: 'Demo Vault', hasPopup: true, hasOptions: false, loaded: true };

let mounted: Record<string, unknown> | null = null;
let errors: Array<string | null> = [];
let managed = 0;

beforeEach(() => {
  Object.assign(backend, { entries: [], menuFailure: null, openFailure: null, menuCalls: 0, opened: [] });
  errors = [];
  managed = 0;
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

async function render(props: { disabled?: boolean; manage?: boolean } = {}) {
  mounted = mount(BrowserExtensionsMenu, {
    target: document.body,
    props: {
      disabled: props.disabled ?? false,
      onManage: props.manage === false ? undefined : () => (managed += 1),
      onError: (message: string | null) => errors.push(message),
    },
  });
  await settle();
}

const trigger = () => document.querySelector<HTMLButtonElement>('[data-browser-action="extensions"]')!;
const menu = () => document.querySelector<HTMLElement>('[data-browser-extensions-menu]');
const group = (id: string) =>
  document.querySelector<HTMLElement>(`[data-browser-extensions-menu-entry="${id}"]`)!;
const pageItem = (id: string, page: 'popup' | 'options') =>
  group(id).querySelector<HTMLButtonElement>(`[data-browser-extension-page="${page}"]`);

async function openMenu() {
  trigger().click();
  await settle();
}

describe('the extensions menu of the Browser tab', () => {
  it('asks for nothing until it is opened', async () => {
    backend.entries = [NOTES];
    await render();
    expect(trigger().getAttribute('aria-label')).toBe('Extensions');
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    expect(menu()).toBeNull();
    expect(backend.menuCalls).toBe(0);
  });

  it('lists one group per extension, with its pop-up and its options page', async () => {
    backend.entries = [NOTES, VAULT];
    await render();
    await openMenu();
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(menu()?.getAttribute('role')).toBe('menu');
    expect(group(NOTES.id).getAttribute('aria-label')).toBe('Demo Notes');
    expect(pageItem(NOTES.id, 'popup')?.textContent).toContain('Demo Notes');
    expect(pageItem(NOTES.id, 'options')?.textContent).toContain('Options');
    expect(pageItem(VAULT.id, 'popup')).not.toBeNull();
    expect(pageItem(VAULT.id, 'options')).toBeNull();
    // The first entry has the keyboard focus.
    expect(document.activeElement).toBe(pageItem(NOTES.id, 'popup'));
  });

  it('is a floating surface, so the page steps aside while it is open', async () => {
    backend.entries = [NOTES];
    await render();
    await openMenu();
    expect(PANE_OVERLAY_CLASSES.some((name) => menu()!.classList.contains(name))).toBe(true);
    expect(menu()!.classList.contains('iris-float')).toBe(true);
    // Rendered under <body>, not inside the toolbar.
    expect(menu()!.parentElement).toBe(document.body);
  });

  it('opens the pop-up as a page and closes', async () => {
    backend.entries = [NOTES];
    await render();
    await openMenu();
    pageItem(NOTES.id, 'popup')!.click();
    await settle();
    expect(backend.opened).toEqual([{ id: NOTES.id, page: 'popup' }]);
    expect(menu()).toBeNull();
    expect(errors).toEqual([null]);
  });

  it('opens the options page', async () => {
    backend.entries = [NOTES];
    await render();
    await openMenu();
    pageItem(NOTES.id, 'options')!.click();
    await settle();
    expect(backend.opened).toEqual([{ id: NOTES.id, page: 'options' }]);
  });

  it('reports a page that could not be opened', async () => {
    backend.entries = [NOTES];
    backend.openFailure = 'The Browser tab is not open.';
    await render();
    await openMenu();
    pageItem(NOTES.id, 'popup')!.click();
    await settle();
    expect(errors).toEqual(['The Browser tab is not open.']);
  });

  it('offers no page for an extension the engine did not load', async () => {
    backend.entries = [{ ...NOTES, loaded: false }];
    await render();
    await openMenu();
    expect(pageItem(NOTES.id, 'popup')).toBeNull();
    expect(pageItem(NOTES.id, 'options')).toBeNull();
    expect(group(NOTES.id).textContent).toContain('Demo Notes');
    expect(group(NOTES.id).querySelector('[data-browser-extensions-menu-note]')?.textContent).toContain(
      'did not load this extension',
    );
  });

  it('names an extension without pages and says it has none', async () => {
    backend.entries = [{ ...VAULT, hasPopup: false }];
    await render();
    await openMenu();
    expect(pageItem(VAULT.id, 'popup')).toBeNull();
    expect(group(VAULT.id).textContent).toContain('This extension has no page to open.');
  });

  it('says where to add one when none is switched on, and leads to Settings', async () => {
    await render();
    await openMenu();
    expect(document.querySelector('[data-browser-extensions-menu-empty]')?.textContent).toContain(
      'Add your own in Settings → Browser',
    );
    document.querySelector<HTMLButtonElement>('[data-browser-extensions-manage]')!.click();
    await settle();
    expect(managed).toBe(1);
    expect(menu()).toBeNull();
  });

  it('has no Settings entry where there is no Settings', async () => {
    await render({ manage: false });
    await openMenu();
    expect(document.querySelector('[data-browser-extensions-manage]')).toBeNull();
  });

  it('reads the list again each time it opens', async () => {
    await render();
    await openMenu();
    expect(document.querySelector('[data-browser-extensions-menu-empty]')).not.toBeNull();
    trigger().click();
    await settle();
    expect(menu()).toBeNull();

    backend.entries = [VAULT];
    await openMenu();
    expect(backend.menuCalls).toBe(2);
    expect(pageItem(VAULT.id, 'popup')).not.toBeNull();
  });

  it('closes on Escape and gives the focus back to its button', async () => {
    backend.entries = [NOTES];
    await render();
    await openMenu();
    menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await settle();
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it('moves between entries with the arrow keys', async () => {
    backend.entries = [NOTES, VAULT];
    await render();
    await openMenu();
    const press = (key: string) =>
      menu()!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    press('ArrowDown');
    expect(document.activeElement).toBe(pageItem(NOTES.id, 'options'));
    press('ArrowDown');
    expect(document.activeElement).toBe(pageItem(VAULT.id, 'popup'));
    press('End');
    expect(document.activeElement).toBe(document.querySelector('[data-browser-extensions-manage]'));
  });

  it('closes when something else is pressed', async () => {
    backend.entries = [NOTES];
    await render();
    await openMenu();
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await settle();
    expect(menu()).toBeNull();
  });

  it('shows the reason when the list could not be read', async () => {
    backend.menuFailure = 'Extensions are not available in this build.';
    await render();
    await openMenu();
    expect(menu()?.textContent).toContain('Extensions are not available in this build.');
  });

  it('cannot be opened before the page exists', async () => {
    await render({ disabled: true });
    expect(trigger().disabled).toBe(true);
    await openMenu();
    expect(menu()).toBeNull();
    expect(backend.menuCalls).toBe(0);
  });
});
