/**
 * Register the Iris web service worker outside the native Tauri desktop app, and reload once
 * when a newer worker replaces an already-active controller. On a first visit there is no
 * prior controller, so claiming the freshly loaded page does not trigger a second load.
 */
export interface ServiceWorkerContainerLike {
  readonly controller: unknown;
  addEventListener(type: 'controllerchange', listener: () => void): void;
  register(scriptURL: string): Promise<unknown>;
}

export interface RegisterServiceWorkerOptions {
  container?: ServiceWorkerContainerLike | null;
  reload?: () => void;
  isDesktop?: boolean;
  scriptUrl?: string;
}

export function registerServiceWorker(options: RegisterServiceWorkerOptions = {}): void {
  const isDesktop =
    options.isDesktop ?? (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window);
  if (isDesktop) return;

  const container =
    options.container !== undefined
      ? options.container
      : typeof navigator !== 'undefined' && 'serviceWorker' in navigator
        ? navigator.serviceWorker
        : null;
  if (!container) return;

  const reload = options.reload ?? (() => window.location.reload());
  const scriptUrl = options.scriptUrl ?? '/sw.js';

  let hadController = Boolean(container.controller);
  let reloading = false;
  container.addEventListener('controllerchange', () => {
    if (!hadController) {
      hadController = true;
      return;
    }
    if (reloading) return;
    reloading = true;
    reload();
  });

  const start = () => {
    void container.register(scriptUrl).catch(() => {});
  };
  if (typeof window === 'undefined' || typeof document === 'undefined' || document.readyState === 'complete') {
    start();
  } else {
    window.addEventListener('load', start, { once: true });
  }
}
