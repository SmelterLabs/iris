// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ANDROID =
  'Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';

let mounted: Record<string, unknown> | null = null;
// The module is loaded afresh for each test, and Svelte with it: one copy must do both the
// mounting and the flushing.
let svelte: typeof import('svelte');
const flushSync = () => svelte.flushSync();

/** A fresh copy of the module and the banner, as after a page load in this browser. */
async function load(userAgent: string) {
  vi.resetModules();
  vi.stubGlobal('navigator', { userAgent, maxTouchPoints: 5 });
  svelte = await import('svelte');
  const { default: InstallBanner } = await import('./InstallBanner.svelte');
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted = svelte.mount(InstallBanner, { target });
  flushSync();
}

const banner = () => document.querySelector<HTMLElement>('[data-install-banner]');

function offerInstall(outcome: 'accepted' | 'dismissed') {
  const event = new Event('beforeinstallprompt', { cancelable: true }) as Event & Record<string, unknown>;
  event.prompt = vi.fn(async () => {});
  event.userChoice = Promise.resolve({ outcome });
  window.dispatchEvent(event);
  flushSync();
  return event;
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  if (mounted) void svelte.unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('InstallBanner', () => {
  it('gives the steps until the browser offers, then one button that installs', async () => {
    await load(ANDROID);
    expect(banner()?.dataset.installBanner).toBe('steps');
    expect(banner()?.textContent).toContain("Open your browser's menu and choose Install");
    expect(document.querySelector('[data-install-now]')).toBeNull();

    const offer = offerInstall('accepted');
    // Iris makes the offer in its own words; the browser's small banner stays away.
    expect(offer.defaultPrevented).toBe(true);
    expect(banner()?.dataset.installBanner).toBe('button');

    document.querySelector<HTMLButtonElement>('[data-install-now]')!.click();
    await Promise.resolve();
    await Promise.resolve();
    flushSync();
    expect(offer.prompt).toHaveBeenCalledTimes(1);
    expect(banner()).toBeNull();
  });

  it('goes away for good on this device when declined', async () => {
    await load(ANDROID);
    document.querySelector<HTMLButtonElement>('[data-install-dismiss]')!.click();
    flushSync();
    expect(banner()).toBeNull();
    void svelte.unmount(mounted!);
    mounted = null;
    await load(ANDROID);
    expect(banner()).toBeNull();
  });

  it('goes away when the app is installed from the browser itself', async () => {
    await load(ANDROID);
    window.dispatchEvent(new Event('appinstalled'));
    flushSync();
    expect(banner()).toBeNull();
  });

  it('shows nothing in a computer browser that made no offer', async () => {
    await load('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36');
    expect(banner()).toBeNull();
  });
});
