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

function ensureEventSource(): EventSource | null {
  if (!isWebBackendRuntime()) return null;
  if (sharedEventSource) return sharedEventSource;
  const es = new EventSource('/api/events');
  sharedEventSource = es;
  // The browser reconnects an event stream by itself, but events sent while it was down are
  // gone (the server keeps no replay). Tell the app, so it can ask for what it missed.
  let dropped = false;
  es.addEventListener('error', () => {
    dropped = true;
  });
  es.addEventListener('open', () => {
    if (!dropped) return;
    dropped = false;
    for (const fn of [...reconnectListeners]) {
      try {
        fn();
      } catch {
        // One listener failing must not stop the others.
      }
    }
  });
  for (const eventName of eventListeners.keys()) {
    attachEventType(es, eventName);
  }
  return es;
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
}
