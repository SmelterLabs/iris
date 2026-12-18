/**
 * Offering to install Iris as an app, for a person who opened it in a browser tab.
 *
 * In a tab, Iris sits under the browser's address bar and above its toolbar. Installed, it
 * opens from its own icon, full screen. A browser that can install with one tap says so
 * with a `beforeinstallprompt` event; the others need the person to use their own menu, and
 * `installAdvice` says which words that menu uses.
 */

/** How to install from the browser this is: one tap, or the steps to follow by hand. */
export type InstallAdvice =
  | { how: 'button'; note: string | null }
  | { how: 'steps'; steps: string; note: string | null };

export interface InstallSituation {
  userAgent: string;
  /** The browser offered a one-tap install (`beforeinstallprompt` fired). */
  canPrompt: boolean;
  /** Already running as an installed app. */
  standalone: boolean;
  /** An iPad that says it is a Mac: touch points tell it apart. */
  touchPoints: number;
}

/**
 * What to tell the person, or `null` when there is nothing to offer: Iris is already
 * installed, or this is a computer's browser that did not offer to install it.
 */
export function installAdvice(situation: InstallSituation): InstallAdvice | null {
  if (situation.standalone) return null;
  const ua = situation.userAgent;
  // Samsung's browser builds the app on the phone itself, and Google Play Protect asks
  // about an app it has not seen before. Declining that question fails the install.
  const note = /SamsungBrowser/i.test(ua)
    ? 'If Google Play Protect asks about the app, choose Scan app, then Install.'
    : null;
  if (situation.canPrompt) return { how: 'button', note };

  const ios = /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && situation.touchPoints > 1);
  if (ios) {
    return { how: 'steps', steps: 'Tap the Share button, then Add to Home Screen.', note: null };
  }
  if (/SamsungBrowser/i.test(ua)) {
    return { how: 'steps', steps: 'Tap the install arrow in the address bar, then Add.', note };
  }
  if (/Android/i.test(ua)) {
    return { how: 'steps', steps: "Open your browser's menu and choose Install or Add to Home screen.", note: null };
  }
  return null;
}

/** The part of `BeforeInstallPromptEvent` used here; the type is not in the DOM library. */
interface InstallOffer extends Event {
  prompt: () => Promise<unknown>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

const DISMISSED_KEY = 'iris.installPromptDismissed';

let offer = $state.raw<InstallOffer | null>(null);
let installed = $state(false);
let dismissed = $state(false);

// The browser makes its offer once, shortly after the page loads, so it is caught here and
// kept until the person asks for it. Nothing runs in the desktop app or outside a browser.
if (typeof window !== 'undefined' && !('__TAURI_INTERNALS__' in window)) {
  try {
    dismissed = localStorage.getItem(DISMISSED_KEY) === '1';
  } catch {
    // Without storage the choice lasts for this visit.
  }
  window.addEventListener('beforeinstallprompt', (event) => {
    // Keeps the browser's own small banner away; Iris shows the offer in its own words.
    event.preventDefault();
    offer = event as InstallOffer;
  });
  window.addEventListener('appinstalled', () => {
    installed = true;
    offer = null;
  });
}

export const installPrompt = {
  /** What to show now, or `null`. Reactive. */
  get advice(): InstallAdvice | null {
    if (installed || dismissed || typeof window === 'undefined') return null;
    return installAdvice({
      userAgent: navigator.userAgent,
      canPrompt: offer !== null,
      standalone:
        window.matchMedia?.('(display-mode: standalone)').matches === true ||
        (navigator as { standalone?: boolean }).standalone === true,
      touchPoints: navigator.maxTouchPoints ?? 0,
    });
  },

  /** Show the browser's install dialog. The offer is good for one use. */
  async install(): Promise<void> {
    const asked = offer;
    if (!asked) return;
    offer = null;
    await asked.prompt();
    if ((await asked.userChoice).outcome === 'accepted') installed = true;
  },

  /** Stop offering on this device. */
  dismiss(): void {
    dismissed = true;
    try {
      localStorage.setItem(DISMISSED_KEY, '1');
    } catch {
      // Without storage the choice lasts for this visit.
    }
  },
};
