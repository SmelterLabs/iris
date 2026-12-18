import { describe, expect, it } from 'vitest';
import { installAdvice, type InstallSituation } from './installPrompt.svelte';

const CHROME_ANDROID =
  'Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';
const SAMSUNG =
  'Mozilla/5.0 (Linux; Android 16; SM-S000U) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/30.0 Chrome/135.0.0.0 Mobile Safari/537.36';
const FIREFOX_ANDROID = 'Mozilla/5.0 (Android 16; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0';
const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15';
const DESKTOP_CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const on = (userAgent: string, over: Partial<InstallSituation> = {}) =>
  installAdvice({ userAgent, canPrompt: false, standalone: false, touchPoints: 0, ...over });

const SCAN_NOTE = 'If Google Play Protect asks about the app, choose Scan app, then Install.';

describe('install advice', () => {
  it('offers nothing once Iris runs as an installed app', () => {
    for (const ua of [CHROME_ANDROID, SAMSUNG, IPHONE, DESKTOP_CHROME]) {
      expect(on(ua, { standalone: true, canPrompt: true })).toBeNull();
    }
  });

  it('is one button wherever the browser offered to install', () => {
    expect(on(CHROME_ANDROID, { canPrompt: true })).toEqual({ how: 'button', note: null });
    expect(on(DESKTOP_CHROME, { canPrompt: true })).toEqual({ how: 'button', note: null });
  });

  it("warns about the question Samsung's browser leads to, with the button or without", () => {
    expect(on(SAMSUNG, { canPrompt: true })).toEqual({ how: 'button', note: SCAN_NOTE });
    expect(on(SAMSUNG)).toEqual({
      how: 'steps',
      steps: 'Tap the install arrow in the address bar, then Add.',
      note: SCAN_NOTE,
    });
  });

  it('gives the steps where a page cannot install by itself', () => {
    const share = { how: 'steps', steps: 'Tap the Share button, then Add to Home Screen.', note: null };
    expect(on(IPHONE)).toEqual(share);
    // An iPad says it is a Mac; a Mac has no touch screen.
    expect(on(MAC, { touchPoints: 5 })).toEqual(share);
    expect(on(FIREFOX_ANDROID)).toEqual({
      how: 'steps',
      steps: "Open your browser's menu and choose Install or Add to Home screen.",
      note: null,
    });
  });

  it("stays quiet in a computer's browser that did not offer to install", () => {
    expect(on(DESKTOP_CHROME)).toBeNull();
    expect(on(MAC)).toBeNull();
  });
});
