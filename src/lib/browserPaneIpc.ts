/**
 * Backend calls of the Browser tab. The page is a native webview of the desktop app, so
 * every call goes straight to Tauri; a browser client served by `iris-web` has no Browser
 * tab and none of these commands.
 */
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { PaneNotice, PaneRect, PaneSnapshot } from './browserPane';
import { isTauriRuntime } from './transport';

export interface BrowserSupport {
  available: boolean;
  /** Why not, when `available` is false. */
  reason: string | null;
  /** Folder that holds the page's cookies, storage and cache. */
  dataDir: string;
}

/** Whether Iris runs as the desktop app, the only place the Browser tab can exist. */
export function browserDesktopRuntime(): boolean {
  return isTauriRuntime();
}

export function browserSupport(): Promise<BrowserSupport> {
  return invoke<BrowserSupport>('browser_support');
}

/** Create the page (or take over the one that exists) at `bounds`. */
export function browserOpen(bounds: PaneRect, visible: boolean): Promise<PaneSnapshot> {
  return invoke<PaneSnapshot>('browser_open', { bounds, visible });
}

/** Destroy the page and its engine. */
export function browserClose(): Promise<void> {
  return invoke<void>('browser_close');
}

/** Move, show or hide the page. `bounds: null` keeps where it is. */
export function browserPlace(bounds: PaneRect | null, visible: boolean): Promise<void> {
  return invoke<void>('browser_place', { bounds, visible });
}

export function browserNavigate(url: string): Promise<void> {
  return invoke<void>('browser_navigate', { url });
}

export function browserBack(): Promise<void> {
  return invoke<void>('browser_back');
}

export function browserForward(): Promise<void> {
  return invoke<void>('browser_forward');
}

export function browserStop(): Promise<void> {
  return invoke<void>('browser_stop');
}

export function browserReload(): Promise<void> {
  return invoke<void>('browser_reload');
}

/** Open the page on screen, or `url`, in the system browser. */
export function browserOpenExternal(url?: string): Promise<void> {
  return invoke<void>('browser_open_external', { url: url ?? null });
}

/** Delete cookies, site storage and cache of the page: every site is signed out. */
export function browserClearData(): Promise<void> {
  return invoke<void>('browser_clear_data');
}

export function onBrowserState(handler: (snapshot: PaneSnapshot) => void): Promise<UnlistenFn> {
  return listen<PaneSnapshot>('iris://browser-state', (event) => handler(event.payload));
}

export function onBrowserNotice(handler: (notice: PaneNotice) => void): Promise<UnlistenFn> {
  return listen<PaneNotice>('iris://browser-notice', (event) => handler(event.payload));
}

/** The message of a rejected command, which arrives as a string. */
export function browserErrorText(err: unknown, fallback: string): string {
  if (typeof err === 'string' && err.trim()) return err;
  if (err instanceof Error && err.message.trim()) return err.message;
  return fallback;
}
