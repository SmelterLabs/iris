// @vitest-environment jsdom
/**
 * Settings → Browser: what it shows where the Browser tab exists and where it does not,
 * and that Clear browsing data asks first and reports what happened.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const backend = vi.hoisted(() => ({
  desktop: true,
  support: { available: true, reason: null as string | null, dataDir: '/data/iris/browser/profile' },
  supportCalls: 0,
  clears: 0,
  clearFailure: null as string | null,
  /** What the person answers in the confirmation dialog. */
  answer: true,
  asked: [] as Array<{ title: string; confirmLabel?: string; destructive?: boolean }>,
}));

vi.mock('../browserPaneIpc', () => ({
  browserDesktopRuntime: () => backend.desktop,
  browserSupport: async () => {
    backend.supportCalls += 1;
    return backend.support;
  },
  browserClearData: async () => {
    backend.clears += 1;
    if (backend.clearFailure) throw backend.clearFailure;
  },
  browserErrorText: (err: unknown, fallback: string) =>
    typeof err === 'string' && err.trim() ? err : fallback,
}));

vi.mock('../confirmDialog.svelte', () => ({
  confirmDialog: async (options: { title: string; confirmLabel?: string; destructive?: boolean }) => {
    backend.asked.push(options);
    return backend.answer;
  },
}));

vi.mock('../browserExtensionsIpc', () => ({
  listBrowserExtensions: async () => ({ extensions: [], loadPending: false }),
}));

import BrowserSection from './BrowserSection.svelte';

let mounted: Record<string, unknown> | null = null;

beforeEach(() => {
  Object.assign(backend, {
    desktop: true,
    support: { available: true, reason: null, dataDir: '/data/iris/browser/profile' },
    supportCalls: 0,
    clears: 0,
    clearFailure: null,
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
  mounted = mount(BrowserSection, { target: document.body, props: {} });
  await settle();
}

const clearButton = () => document.querySelector<HTMLButtonElement>('[data-browser-clear]');
const result = () => document.querySelector<HTMLElement>('[data-browser-clear-result]');

describe('Settings → Browser', () => {
  it('keeps import, clear and extension controls together after clearing site data', async () => {
    await render();
    const selectors = ['[data-browser-import-open]', '[data-browser-clear]', '[data-browser-extensions]'];
    const controls = () => Array.from(document.querySelectorAll(selectors.join(', ')));
    const before = selectors.map((selector) => document.querySelector(selector));
    expect(controls()).toEqual(before);
    clearButton()!.click();
    await settle();
    expect(backend.clears).toBe(1);
    expect(controls()).toEqual(before);
    expect(document.querySelector('[data-browser-extension-add="folder"]')).not.toBeNull();
  });

  it('shows where the Browser tab keeps its data', async () => {
    await render();
    expect(document.querySelector('[data-browser-data-dir]')?.textContent?.trim()).toBe(
      '/data/iris/browser/profile',
    );
    expect(clearButton()?.disabled).toBe(false);
    expect(document.body.textContent).toContain('Downloads are not saved');
  });

  it('asks before clearing, and does nothing when the answer is no', async () => {
    backend.answer = false;
    await render();
    clearButton()!.click();
    await settle();
    expect(backend.asked.length).toBe(1);
    expect(backend.asked[0]).toMatchObject({
      title: 'Clear browsing data?',
      confirmLabel: 'Clear browsing data',
      destructive: true,
    });
    expect(backend.clears).toBe(0);
    expect(result()).toBeNull();
  });

  it('clears and says every site is signed out', async () => {
    await render();
    clearButton()!.click();
    await settle();
    expect(backend.clears).toBe(1);
    expect(result()?.dataset.browserClearResult).toBe('ok');
    expect(result()?.textContent).toContain('Every site is signed out');
    expect(clearButton()?.disabled).toBe(false);
  });

  it('says so when clearing failed', async () => {
    backend.clearFailure = 'Browsing data could not be cleared: the engine did not answer.';
    await render();
    clearButton()!.click();
    await settle();
    expect(result()?.dataset.browserClearResult).toBe('error');
    expect(result()?.getAttribute('role')).toBe('alert');
    expect(result()?.textContent).toContain('the engine did not answer');
  });

  it('says what is missing in the web app, with nothing to clear', async () => {
    backend.desktop = false;
    await render();
    expect(document.querySelector('[data-browser-settings="unavailable"]')?.textContent).toContain(
      'The Browser tab is part of the desktop app',
    );
    expect(clearButton()).toBeNull();
    expect(backend.supportCalls).toBe(0);
  });

  it('says what is missing on a desktop build without the Browser tab', async () => {
    backend.support = {
      available: false,
      reason: 'The Browser tab is available in Iris for Windows. It is not available on macOS yet.',
      dataDir: '',
    };
    await render();
    expect(document.querySelector('[data-browser-settings="unavailable"]')?.textContent).toContain(
      'It is not available on macOS yet.',
    );
    expect(clearButton()).toBeNull();
  });
});
