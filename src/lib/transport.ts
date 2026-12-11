/**
 * Unified backend transport for Iris.
 *
 * - Inside the native Tauri desktop app (`__TAURI_INTERNALS__` present), calls
 *   Tauri's `invoke` and `listen` directly.
 * - Inside a browser / PWA served by `iris-web`, sends commands to
 *   `POST /api/cmd/{name}` and multiplexes server-sent events from
 *   `GET /api/events`.
 * - In jsdom / unit tests without a Tauri mock or browser EventSource, reports
 *   `hasBackendRuntime() === false` so preview fallbacks keep working.
 */

import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export type TransportUnlistenFn = UnlistenFn;

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function isWebBackendRuntime(): boolean {
  if (typeof window === 'undefined' || isTauriRuntime()) return false;
  if (typeof EventSource === 'undefined') return false;
  const proto = window.location?.protocol ?? '';
  return proto === 'http:' || proto === 'https:';
}

export function hasBackendRuntime(): boolean {
  return isTauriRuntime() || isWebBackendRuntime();
}

export async function invokeCommand<T>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  if (isTauriRuntime()) {
    return invoke<T>(cmd, args);
  }
  if (!isWebBackendRuntime()) {
    throw new Error(`No Iris backend runtime available for '${cmd}'.`);
  }
  const resp = await fetch(`/api/cmd/${encodeURIComponent(cmd)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(args ?? {}),
  });
  const text = await resp.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!resp.ok) {
    const errMsg =
      parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error?: unknown }).error === 'string'
        ? (parsed as { error: string }).error
        : typeof parsed === 'string' && parsed.trim().length > 0
          ? parsed
          : `Request failed (${resp.status})`;
    throw errMsg;
  }
  return parsed as T;
}

type EventHandler = (event: { payload: unknown }) => void;

let sharedEventSource: EventSource | null = null;
const eventListeners = new Map<string, Set<EventHandler>>();
const attachedTypes = new Set<string>();

/** The server sends this event on a timer, so a silent stream can be told from a dead one. */
export const HEARTBEAT_EVENT = 'iris://heartbeat';
/** With a heartbeat every 10 s, this long without any event means the stream is dead. */
export const STREAM_STALE_MS = 35_000;
/** Hidden for at least this long, the stream is replaced on return without asking. */
export const HIDDEN_RECONNECT_MS = 5_000;
const WATCHDOG_INTERVAL_MS = 10_000;

let lastEventAt = 0;
let hiddenSince: number | null = null;
let watchdog: ReturnType<typeof setInterval> | null = null;
let lifecycleAttached = false;

function notifyReconnected(): void {
  for (const fn of [...reconnectListeners]) {
    try {
      fn();
    } catch {
      // One listener failing must not stop the others.
    }
  }
}

function openEventSource(replacement: boolean): EventSource {
  const es = new EventSource('/api/events');
  sharedEventSource = es;
  lastEventAt = Date.now();
  // The browser reconnects an event stream by itself, but events sent while it was down are
  // gone (the server keeps no replay). Tell the app, so it can ask for what it missed. A
  // stream opened to replace a dead one counts as a reconnect from its first `open`.
  let dropped = replacement;
  es.addEventListener('error', () => {
    dropped = true;
  });
  es.addEventListener('open', () => {
    lastEventAt = Date.now();
    if (!dropped) return;
    dropped = false;
    notifyReconnected();
  });
  es.addEventListener(HEARTBEAT_EVENT, () => {
    lastEventAt = Date.now();
  });
  for (const eventName of eventListeners.keys()) {
    attachEventType(es, eventName);
  }
  return es;
}

function ensureEventSource(): EventSource | null {
  if (!isWebBackendRuntime()) return null;
  if (sharedEventSource) return sharedEventSource;
  const es = openEventSource(false);
  attachLifecycle();
  return es;
}

/**
 * Throw the stream away and open a new one. A phone or tablet freezes a page in the
 * background and kills its connections; back in the foreground the old stream often still
 * reads as open, raises no error and never delivers another event, so waiting for the
 * browser's own reconnect is waiting for nothing.
 */
function replaceEventSource(): void {
  if (!sharedEventSource) return;
  sharedEventSource.close();
  sharedEventSource = null;
  attachedTypes.clear();
  openEventSource(true);
}

function streamIsStale(now: number): boolean {
  return now - lastEventAt > STREAM_STALE_MS;
}

function handleReturn(): void {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  const now = Date.now();
  const hiddenFor = hiddenSince === null ? 0 : now - hiddenSince;
  hiddenSince = null;
  if (!sharedEventSource) return;
  if (hiddenFor >= HIDDEN_RECONNECT_MS || streamIsStale(now)) replaceEventSource();
}

function handleVisibility(): void {
  if (document.visibilityState === 'hidden') {
    if (hiddenSince === null) hiddenSince = Date.now();
    return;
  }
  handleReturn();
}

function handleOnline(): void {
  // The network changed under the stream: the old connection belongs to the old network.
  if (sharedEventSource) replaceEventSource();
}

function attachLifecycle(): void {
  if (lifecycleAttached || typeof document === 'undefined' || typeof window === 'undefined') return;
  lifecycleAttached = true;
  document.addEventListener('visibilitychange', handleVisibility);
  // `resume` follows a frozen page; `pageshow` a page restored from the back/forward cache.
  document.addEventListener('resume', handleReturn);
  window.addEventListener('pageshow', handleReturn);
  window.addEventListener('online', handleOnline);
  // Timers do not run while a page is frozen, so this only ever fires for a page on screen:
  // a stream that died without the page having been hidden.
  watchdog = setInterval(() => {
    if (document.visibilityState === 'hidden' || !sharedEventSource) return;
    if (streamIsStale(Date.now())) replaceEventSource();
  }, WATCHDOG_INTERVAL_MS);
}

function detachLifecycle(): void {
  if (!lifecycleAttached) return;
  lifecycleAttached = false;
  document.removeEventListener('visibilitychange', handleVisibility);
  document.removeEventListener('resume', handleReturn);
  window.removeEventListener('pageshow', handleReturn);
  window.removeEventListener('online', handleOnline);
  if (watchdog) clearInterval(watchdog);
  watchdog = null;
  hiddenSince = null;
}

const reconnectListeners = new Set<() => void>();

/**
 * Called each time the web event stream comes back after a drop (the server restarted, the
 * network blinked, a tablet woke up). Never called in the desktop app, whose events do not
 * travel over a connection that can drop.
 */
export function onEventStreamReconnected(handler: () => void): () => void {
  reconnectListeners.add(handler);
  return () => reconnectListeners.delete(handler);
}

function attachEventType(es: EventSource, eventName: string): void {
  if (attachedTypes.has(eventName)) return;
  attachedTypes.add(eventName);
  es.addEventListener(eventName, (ev: Event) => {
    const msg = ev as MessageEvent<string>;
    let payload: unknown = null;
    if (typeof msg.data === 'string' && msg.data.length > 0) {
      try {
        payload = JSON.parse(msg.data);
      } catch {
        payload = msg.data;
      }
    }
    const set = eventListeners.get(eventName);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn({ payload });
      } catch {
        // Isolate listener failures so other subscribers still receive events.
      }
    }
  });
}

function maybeCloseEventSource(): void {
  if (eventListeners.size > 0 || !sharedEventSource) return;
  sharedEventSource.close();
  sharedEventSource = null;
  attachedTypes.clear();
  detachLifecycle();
}

export async function listenEvent<T>(
  eventName: string,
  handler: (event: { payload: T }) => void,
): Promise<TransportUnlistenFn> {
  if (isTauriRuntime()) {
    return listen<T>(eventName, handler);
  }
  if (!isWebBackendRuntime()) {
    return () => {};
  }
  let set = eventListeners.get(eventName);
  if (!set) {
    set = new Set();
    eventListeners.set(eventName, set);
  }
  const wrapped = handler as EventHandler;
  set.add(wrapped);
  const es = ensureEventSource();
  if (es) attachEventType(es, eventName);

  return () => {
    const current = eventListeners.get(eventName);
    if (current) {
      current.delete(wrapped);
      if (current.size === 0) {
        eventListeners.delete(eventName);
      }
    }
    maybeCloseEventSource();
  };
}

/** Test-only helper to tear down any shared EventSource between unit tests. */
export function _resetWebEventSourceForTest(): void {
  if (sharedEventSource) {
    sharedEventSource.close();
    sharedEventSource = null;
  }
  eventListeners.clear();
  attachedTypes.clear();
  reconnectListeners.clear();
  detachLifecycle();
}
