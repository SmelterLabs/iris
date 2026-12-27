/**
 * Unified backend transport for Iris.
 *
 * - Inside the native Tauri desktop app (`__TAURI_INTERNALS__` present), calls
 *   Tauri's `invoke` and `listen` directly.
 * - Inside a browser / PWA served by `iris-web`, sends commands to
 *   `POST /api/cmd/{name}` and multiplexes server-sent events from
 *   `GET /api/events`.
 * - Inside a browser where no `iris-web` API is mounted at the page's origin (a bare
 *   `pnpm run dev` Vite server, or the built files on a plain static server), switches to
 *   standalone Preview mode: commands are answered from in-memory sample data
 *   (`preview/backend.ts`) and nothing reaches a config file or a gateway.
 * - In jsdom / unit tests without a Tauri mock or browser EventSource, reports
 *   `hasBackendRuntime() === false` so the callers' own fallbacks keep working.
 */

import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { SIGN_IN_HEADER, _resetSignInForTest, eventStreamUrl, needsSignIn, sessionHeaders, signIn, signedFetch, whenSignedIn } from './deviceSignIn';

export type TransportUnlistenFn = UnlistenFn;

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** A browser page that could talk to an `iris-web` server: http(s) with an event stream. */
function isBrowserPage(): boolean {
  if (typeof window === 'undefined' || isTauriRuntime()) return false;
  if (typeof EventSource === 'undefined') return false;
  const proto = window.location?.protocol ?? '';
  return proto === 'http:' || proto === 'https:';
}

/**
 * What answers commands for a browser page: an `iris-web` server (`web`) or the standalone
 * sample data (`preview`). Null until the first command or listener asks (see
 * `resolveBrowserBackend`).
 */
export type BrowserBackend = 'web' | 'preview';
let browserBackend: BrowserBackend | null = null;
let browserBackendProbe: Promise<BrowserBackend> | null = null;

const HEALTH_PROBE_TIMEOUT_MS = 5_000;

/**
 * Read the answer to `GET /api/health`. Preview is chosen only when the answer shows that no
 * API is mounted at this origin: a 404/405 that is not a JSON API error, or a page (a dev
 * server's or static host's `index.html` fallback) where JSON belongs. Anything else that is
 * not a healthy answer (a 5xx, a sign-in wall, a proxy with its target down) is `unknown`:
 * the page then keeps talking to the server and shows its real errors. A redirect never
 * gets here (see `probeBrowserBackend`).
 */
export function classifyHealthProbe(status: number, body: string): BrowserBackend | 'unknown' {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    json = undefined;
  }
  const isJsonObject = typeof json === 'object' && json !== null;
  if (status >= 200 && status < 300) return isJsonObject ? 'web' : 'preview';
  if (status === 404 || status === 405) return isJsonObject ? 'web' : 'preview';
  return 'unknown';
}

/** Whether the server said that its pages sign in (device pairing is on). */
let signsIn = false;

async function probeBrowserBackend(): Promise<BrowserBackend | 'unknown'> {
  const controller = typeof AbortController === 'undefined' ? null : new AbortController();
  const timer = controller ? setTimeout(() => controller.abort(), HEALTH_PROBE_TIMEOUT_MS) : null;
  try {
    const resp = await fetch('/api/health', {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      // A sign-in proxy in front of the server answers an expired session with a redirect to
      // its login page. Followed, that page would read as "a page where JSON belongs".
      redirect: 'manual',
      signal: controller?.signal,
    });
    if (resp.type === 'opaqueredirect' || resp.redirected) return 'unknown';
    signsIn = resp.headers.has(SIGN_IN_HEADER);
    return classifyHealthProbe(resp.status, await resp.text());
  } catch {
    // No answer at all says nothing about what is mounted here.
    return 'unknown';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Decide once per page load what answers commands. An inconclusive probe is remembered as
 * `web`: a dev server or static host without an API answers at once with a 404 or its page,
 * so an error, a redirect or silence means something is there, and asking again before every
 * startup listener would only add requests (or waits) in front of the first command. The
 * page therefore never switches to sample data after its first decision.
 */
function resolveBrowserBackend(): Promise<BrowserBackend> {
  if (browserBackend) return Promise.resolve(browserBackend);
  browserBackendProbe ??= probeBrowserBackend().then(async (outcome) => {
    // Before the first command, so none is refused first. When this fails, the first command
    // tries again and shows why.
    if (signsIn) await signIn().catch(() => {});
    browserBackendProbe = null;
    browserBackend ??= outcome === 'unknown' ? 'web' : outcome;
    return browserBackend;
  });
  return browserBackendProbe;
}

/** True once the page has switched to standalone sample data. Never true in the desktop app. */
export function isPreviewRuntime(): boolean {
  return browserBackend === 'preview' && isBrowserPage();
}

export function isWebBackendRuntime(): boolean {
  return isBrowserPage() && browserBackend !== 'preview';
}

export function hasBackendRuntime(): boolean {
  return isTauriRuntime() || isBrowserPage();
}

type PreviewBackend = typeof import('./preview/backend');
let previewBackend: Promise<PreviewBackend> | null = null;

/** The sample-data backend is loaded on first use, so a real session never downloads it. */
function loadPreviewBackend(): Promise<PreviewBackend> {
  previewBackend ??= import('./preview/backend').then((mod) => {
    mod.connectPreviewEvents(emitLocalEvent);
    return mod;
  });
  return previewBackend;
}

export async function invokeCommand<T>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  if (isTauriRuntime()) {
    return invoke<T>(cmd, args);
  }
  if (!isBrowserPage()) {
    throw new Error(`No Iris backend runtime available for '${cmd}'.`);
  }
  if ((await resolveBrowserBackend()) === 'preview') {
    const backend = await loadPreviewBackend();
    return backend.handlePreviewCommand(cmd, args ?? {}) as Promise<T>;
  }
  const resp = await signedFetch(`/api/cmd/${encodeURIComponent(cmd)}`, {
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
    leaveIfUnpaired(resp.status, parsed);
    const errMsg =
      parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error?: unknown }).error === 'string'
        ? (parsed as { error: string }).error
        : typeof parsed === 'string' && parsed.trim().length > 0
          ? parsed
          : `Request failed (${resp.status})`;
    throw errMsg;
  }
  // A command the server answered settles it: this origin has an Iris API.
  browserBackend ??= 'web';
  return parsed as T;
}

/**
 * A server with device pairing answers a browser it does not know (never paired, or removed
 * since) with 401 and `pairing: "required"`. The page then has nothing to show: loading the
 * address again brings up the server's pairing page. An ordinary 401 from something else in
 * front of the server is left to surface as an error.
 */
function leaveIfUnpaired(status: number, answer: unknown): void {
  if (status !== 401 || (answer as { pairing?: unknown } | null)?.pairing !== 'required') return;
  reloadPage();
}

let reloadPage = (): void => window.location.reload();

/** Test-only helper: a test page cannot be reloaded, so a test watches for the attempt. */
export function _setReloadPageForTest(reload: () => void): void {
  reloadPage = reload;
}

/**
 * A command that refuses with an object (a message and the fields it is about) arrives as that
 * object in the app, and as its JSON text over HTTP.
 */
export function readCommandError(err: unknown): unknown {
  if (typeof err !== 'string') return err;
  try {
    const parsed: unknown = JSON.parse(err);
    return parsed && typeof parsed === 'object' ? parsed : err;
  } catch {
    return err;
  }
}

type EventHandler = (event: { payload: unknown }) => void;

let sharedEventSource: EventSource | null = null;
/** The base stream address (without cursor params), for detecting a new sign-in session. */
let streamBaseUrl = '';
/** Whether the stream has ended, or was opened to replace one that did, and is not back yet. */
let streamIsDown = false;
const eventListeners = new Map<string, Set<EventHandler>>();
const attachedTypes = new Set<string>();

/** The server sends this event on a timer, so a silent stream can be told from a dead one. */
export const HEARTBEAT_EVENT = 'iris://heartbeat';
/** The server sends this event in place of those this page was too slow to receive. */
export const EVENTS_MISSED_EVENT = 'iris://events-missed';
/** The server sends this event after any replayed frames to confirm cursor catch-up. */
export const SYNC_EVENT = 'iris://sync';
/** With a heartbeat every 10 s, this long without any event means the stream is dead. */
export const STREAM_STALE_MS = 35_000;
/** Hidden for at least this long without a live heartbeat/event, the stream is replaced on return. */
export const HIDDEN_RECONNECT_MS = 5_000;
const WATCHDOG_INTERVAL_MS = 10_000;
/** Fail-closed ceiling when waiting for `iris://sync` after a cursor reconnect opens. */
export const SYNC_TIMEOUT_MS = 2_000;

let lastEventAt = 0;
let lastEpoch: string | null = null;
let lastSeq = 0;
let awaitingSync = false;
let syncTimer: ReturnType<typeof setTimeout> | null = null;
let hiddenSince: number | null = null;
let watchdog: ReturnType<typeof setInterval> | null = null;
let lifecycleAttached = false;

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseEventId(lastEventId: string | undefined): { epoch: string; seq: number } | null {
  if (!lastEventId) return null;
  const sep = lastEventId.lastIndexOf(':');
  if (sep <= 0) return null;
  const epoch = lastEventId.slice(0, sep);
  const seq = Number(lastEventId.slice(sep + 1));
  if (!Number.isSafeInteger(seq) || seq < 0) return null;
  return { epoch, seq };
}

function clearSyncWait(): void {
  awaitingSync = false;
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
}

function failClosedMissed(): void {
  clearSyncWait();
  if (!streamIsDown) return;
  streamIsDown = false;
  lastEpoch = null;
  lastSeq = 0;
  notifyMissed();
}

function buildEventStreamUrl(withCursor: boolean): string {
  const base = eventStreamUrl();
  if (!withCursor || lastEpoch === null) return base;
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}after_seq=${lastSeq}&epoch=${encodeURIComponent(lastEpoch)}`;
}

function notifyMissed(): void {
  for (const fn of [...missedListeners]) {
    try {
      fn();
    } catch {
      // One listener failing must not stop the others.
    }
  }
}

async function askWhyEnded(es: EventSource): Promise<void> {
  const resp = await fetch('/api/device', { headers: sessionHeaders() });
  const answer: unknown = await resp.json();
  // A request may have signed in meanwhile, which has replaced this stream.
  if (sharedEventSource !== es) return;
  if (!needsSignIn(resp.status, answer)) return leaveIfUnpaired(resp.status, answer);
  await signIn();
}

/**
 * Open a stream that ended again when this page has signed in since it was opened: the
 * browser would only go back to the old address, which is refused. A stream that still runs is
 * left alone.
 */
function followNewSession(): boolean {
  if (!sharedEventSource || !streamIsDown || streamBaseUrl === eventStreamUrl()) return false;
  replaceEventSource();
  return true;
}
whenSignedIn(followNewSession);

function openEventSource(replacement: boolean): EventSource {
  streamBaseUrl = eventStreamUrl();
  const url = buildEventStreamUrl(replacement);
  const es = new EventSource(url);
  sharedEventSource = es;
  lastEventAt = Date.now();
  // A stream opened to replace a dead or suspended one counts as a reconnect from its first
  // `open`. When the server supports cursor replay (`iris://sync`), `caughtUp: true` proves
  // zero gap (or complete in-ring replay); any mismatch, overflow, or older server fails closed
  // into `notifyMissed()`.
  streamIsDown = replacement;
  es.addEventListener('error', () => {
    if (sharedEventSource !== es) return;
    clearSyncWait();
    streamIsDown = true;
    if (followNewSession()) return;
    // The stream also ends when this device is removed on the computer, and is refused after
    // Iris was started again, which ends every session. A stream cannot say why it ended, so
    // ask; a server that is merely away does not answer at all.
    void askWhyEnded(es).catch(() => {});
  });
  es.addEventListener('open', () => {
    if (sharedEventSource !== es) return;
    lastEventAt = Date.now();
    if (!streamIsDown) return;
    if (lastEpoch !== null) {
      awaitingSync = true;
      if (syncTimer) clearTimeout(syncTimer);
      syncTimer = setTimeout(() => {
        if (sharedEventSource === es && awaitingSync) failClosedMissed();
      }, SYNC_TIMEOUT_MS);
      return;
    }
    streamIsDown = false;
    notifyMissed();
  });
  es.addEventListener(SYNC_EVENT, (ev: Event) => {
    if (sharedEventSource !== es) return;
    lastEventAt = Date.now();
    const msg = ev as MessageEvent<string>;
    const data = parseJsonObject(msg.data);
    const epoch = typeof data?.epoch === 'string' && data.epoch.length > 0 ? data.epoch : null;
    const seq = typeof data?.seq === 'number' && Number.isSafeInteger(data.seq) && data.seq >= 0 ? data.seq : null;
    const caughtUp = data?.caughtUp === true;
    if (epoch && seq !== null) {
      lastEpoch = epoch;
      lastSeq = seq;
    } else {
      lastEpoch = null;
      lastSeq = 0;
    }
    if (awaitingSync) {
      clearSyncWait();
      streamIsDown = false;
      if (!caughtUp) notifyMissed();
      return;
    }
    if (streamIsDown) {
      streamIsDown = false;
      if (!caughtUp) notifyMissed();
    }
  });
  es.addEventListener(HEARTBEAT_EVENT, (ev: Event) => {
    if (sharedEventSource !== es) return;
    lastEventAt = Date.now();
    const msg = ev as MessageEvent<string>;
    const data = parseJsonObject(msg.data);
    const epoch = typeof data?.epoch === 'string' && data.epoch.length > 0 ? data.epoch : null;
    const seq = typeof data?.seq === 'number' && Number.isSafeInteger(data.seq) && data.seq >= 0 ? data.seq : null;
    if (epoch && seq !== null && lastEpoch === epoch && seq > lastSeq) {
      lastSeq = seq;
    } else if (awaitingSync && (!epoch || seq === null)) {
      failClosedMissed();
    }
  });
  es.addEventListener(EVENTS_MISSED_EVENT, () => {
    if (sharedEventSource !== es) return;
    lastEventAt = Date.now();
    clearSyncWait();
    streamIsDown = false;
    notifyMissed();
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
  clearSyncWait();
  sharedEventSource.close();
  sharedEventSource = null;
  attachedTypes.clear();
  openEventSource(true);
}

function streamIsStale(now: number): boolean {
  return now - lastEventAt > STREAM_STALE_MS;
}

function streamIsOpen(es: EventSource): boolean {
  return !streamIsDown && (typeof es.readyState !== 'number' || es.readyState === 1);
}

function handleReturn(): void {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  const now = Date.now();
  const hiddenAt = hiddenSince;
  const hiddenFor = hiddenAt === null ? 0 : now - hiddenAt;
  hiddenSince = null;
  if (!sharedEventSource) return;
  if (streamIsStale(now) || !streamIsOpen(sharedEventSource)) {
    replaceEventSource();
    return;
  }
  if (hiddenFor >= HIDDEN_RECONNECT_MS) {
    // If the live stream delivered a heartbeat or event while hidden, the socket stayed open.
    if (hiddenAt !== null && lastEventAt > hiddenAt) return;
    replaceEventSource();
  }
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

const missedListeners = new Set<() => void>();

/** Deliver an event made on this page (Preview mode) to its listeners. */
function emitLocalEvent(eventName: string, payload: unknown): void {
  const set = eventListeners.get(eventName);
  if (!set) return;
  for (const fn of [...set]) {
    try {
      fn({ payload });
    } catch {
      // Isolate listener failures so other subscribers still receive events.
    }
  }
}

/**
 * Called each time this page has missed events: the web event stream came back after a drop
 * (the server restarted, the network blinked, a tablet woke up), or the server says that the
 * page fell too far behind. The call comes after the last event before the gap and before the
 * first one after it. Never called in the desktop app, whose events cannot get lost this way.
 */
export function onEventsMissed(handler: () => void): () => void {
  missedListeners.add(handler);
  return () => missedListeners.delete(handler);
}

function attachEventType(es: EventSource, eventName: string): void {
  if (attachedTypes.has(eventName)) return;
  attachedTypes.add(eventName);
  es.addEventListener(eventName, (ev: Event) => {
    if (sharedEventSource !== es) return;
    const msg = ev as MessageEvent<string>;
    lastEventAt = Date.now();
    const id = parseEventId(msg.lastEventId);
    if (id) {
      if (lastEpoch === id.epoch && id.seq <= lastSeq) return;
      if (lastEpoch === null || lastEpoch === id.epoch) {
        lastEpoch = id.epoch;
        lastSeq = id.seq;
      }
    } else if (awaitingSync) {
      failClosedMissed();
    }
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
  clearSyncWait();
  sharedEventSource.close();
  sharedEventSource = null;
  streamBaseUrl = '';
  streamIsDown = false;
  lastEpoch = null;
  lastSeq = 0;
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
  if (!isBrowserPage()) {
    return () => {};
  }
  let set = eventListeners.get(eventName);
  if (!set) {
    set = new Set();
    eventListeners.set(eventName, set);
  }
  const wrapped = handler as EventHandler;
  set.add(wrapped);
  // In Preview mode the events come from this page, so no stream is opened.
  if ((await resolveBrowserBackend()) === 'web' && eventListeners.get(eventName)?.has(wrapped)) {
    const es = ensureEventSource();
    if (es) attachEventType(es, eventName);
  }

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

/** Test-only helper: tear down the shared EventSource and forget which backend answers. */
export function _resetWebEventSourceForTest(): void {
  clearSyncWait();
  if (sharedEventSource) {
    sharedEventSource.close();
    sharedEventSource = null;
  }
  streamBaseUrl = '';
  streamIsDown = false;
  lastEventAt = 0;
  lastEpoch = null;
  lastSeq = 0;
  eventListeners.clear();
  attachedTypes.clear();
  missedListeners.clear();
  detachLifecycle();
  browserBackend = null;
  browserBackendProbe = null;
  previewBackend = null;
  signsIn = false;
  _resetSignInForTest();
}
