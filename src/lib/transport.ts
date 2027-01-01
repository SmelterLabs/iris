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
/** True when the browser reached `iris-web` over HTTP/2 or HTTP/3 (no 6-connection pool cap). */
let browserMultiplexed = false;

function detectMultiplexedProtocol(): boolean {
  if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') {
    return false;
  }
  const entries = performance.getEntriesByType('resource');
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i] as PerformanceResourceTiming;
    if (!entry.name.endsWith('/api/health')) continue;
    const proto = (entry.nextHopProtocol ?? '').toLowerCase();
    return proto === 'h2' || proto === 'h2c' || proto.startsWith('h3');
  }
  return false;
}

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
    const outcome = classifyHealthProbe(resp.status, await resp.text());
    if (outcome === 'web') {
      browserMultiplexed = detectMultiplexedProtocol();
    }
    return outcome;
  } catch {
    // No answer at all says nothing about what is mounted here.
    return 'unknown';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * True when this bundle was built specifically as a static public Preview demo
 * (`VITE_IRIS_FORCE_PREVIEW=1`). Always false in normal desktop/web builds so the
 * strict `/api/health` probe rules stay untouched.
 */
export function isForcedPreviewBuild(): boolean {
  const raw = import.meta.env.VITE_IRIS_FORCE_PREVIEW;
  return raw === '1' || raw === 'true';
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
  if (isForcedPreviewBuild()) {
    browserBackend = 'preview';
    return Promise.resolve('preview');
  }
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
  return isBrowserPage() && (browserBackend === 'preview' || isForcedPreviewBuild());
}

export function isWebBackendRuntime(): boolean {
  return isBrowserPage() && browserBackend !== 'preview' && !isForcedPreviewBuild();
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

// --- HTTP/1.1 browser connection-pool scheduler -----------------------------------------------
// Browsers allow at most 6 concurrent HTTP/1.1 connections per origin, and `/api/events` holds
// one of them permanently. Without per-host limits, repeated calls to a hung gateway fill the
// remaining 5 sockets and stall unrelated local commands and healthy hosts for 20+ seconds.

type CommandPriority = 'urgent' | 'interactive' | 'background';

const PRIORITY_RANK: Record<CommandPriority, number> = {
  urgent: 0,
  interactive: 1,
  background: 2,
};

const LOCAL_HOST_BUCKET = 'host:__local__';
const MULTI_HOST_BUCKET = '__multi__';
const EXTERNAL_BUCKET = '__external__';

/** Leaves at least 1 of the 5 non-SSE HTTP/1.1 sockets free for server-local and urgent calls. */
const MAX_GATEWAY_INFLIGHT = 4;
const MAX_TOTAL_GATEWAY_INFLIGHT = 5;

/** Commands that carry `hostId`/`agentId` only as a local config or state key (no gateway I/O). */
const LOCAL_ONLY_COMMANDS = new Set([
  'set_host_secret',
  'delete_host_secret',
  'check_host_secret',
  'settings_update_host',
  'settings_remove_host',
  'settings_set_host_token',
  'settings_clear_host_token',
  'settings_list_host_profiles',
  'settings_restore_project',
  'settings_update_agent',
  'settings_remove_agent',
  'get_folder_start_dir',
  'remember_folder_start_dir',
  'set_active_session_hint',
  'unsubscribe_run_events',
]);

/** Commands that target the local/default gateway when `agentId` is omitted or null. */
const LOCAL_HOST_DEFAULT_COMMANDS = new Set([
  'get_deploy_status',
  'get_connection_readiness',
  'restart_local_gateway',
  'install_local_bridge_plugin',
  'interrupt_gateway_restart',
  'check_app_updates',
  'apply_app_update',
  'get_account_pool',
  'set_account_pool_priority',
  'reset_account_pool_cooldowns',
  'rename_account_pool_credential',
  'reorder_account_pool_credentials',
]);

/** Commands that fan out across every configured host on the server. */
const MULTI_HOST_COMMANDS = new Set([
  'list_all_sessions',
  'get_hosts_health',
  'list_pending_approvals',
  'run_restart_resume',
  'list_all_jobs',
  'list_running_sessions',
  'list_all_background_tasks',
]);

/** Commands that contact external URLs (sandbox tests, unconfigured host tests). */
const EXTERNAL_COMMANDS = new Set([
  'sandboxes_test_connection',
  'settings_test_host_connection',
]);

/** User-triggered run/approval control commands that jump ahead of queued traffic. */
const URGENT_COMMANDS = new Set([
  'stop_run',
  'approve_run',
  'respond_pending_approval',
  'answer_run_question',
  'steer_run',
  'stop_subagent',
  'steer_subagent',
  'continue_subagent',
  'control_background_task',
  'interrupt_gateway_restart',
]);

/**
 * Idempotent background probes/polls. Limited to 1 concurrent request per host so interactive
 * commands always keep a slot, and identical in-flight calls coalesce onto one HTTP request.
 */
const BACKGROUND_READ_COMMANDS = new Set([
  'list_skills',
  'get_model_options',
  'get_account_pool',
  'get_account_usage',
  'attachments_capabilities',
  'attachments_model_vision',
  'get_delegation_routing',
  'get_host_gpus',
  'get_hermes_update',
  'get_title_capabilities',
  'get_deploy_status',
  'get_connection_readiness',
  'check_app_updates',
  'get_session_metrics',
  'get_session_model_events',
  'get_provider_auth',
  'get_agent_fallback_chain',
  'get_agent_delegation_defaults',
  'get_agent_tool_routes',
  'list_background_tasks',
  'list_all_background_tasks',
  'list_session_subagents',
  'list_agent_jobs',
  'list_all_jobs',
  'list_running_sessions',
  'watch_session',
]);

const LOOPBACK_URL_RE = /^https?:\/\/(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\]|::1)(:|\/|$)/i;

const agentHostMap = new Map<string, string>();
let localHostId: string | null = null;

interface BucketUsage {
  total: number;
  bg: number;
}

interface QueueWaiter {
  bucket: string;
  priority: CommandPriority;
  grant: () => void;
}

const bucketUsage = new Map<string, BucketUsage>();
let totalGatewayInflight = 0;
const queueWaiters: QueueWaiter[] = [];
const inflightReads = new Map<string, { bucket: string; promise: Promise<unknown>; shared: boolean }>();

function syncHostTopology(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const root = payload as Record<string, unknown>;
  const cfg =
    root.config && typeof root.config === 'object'
      ? (root.config as Record<string, unknown>)
      : root;
  const hosts = Array.isArray(cfg.hosts) ? cfg.hosts : null;
  const agents = Array.isArray(cfg.agents) ? cfg.agents : null;
  if (!hosts && !agents) return;

  if (hosts) {
    let loopbackId: string | null = null;
    let firstId: string | null = null;
    for (const entry of hosts) {
      if (!entry || typeof entry !== 'object') continue;
      const h = entry as { id?: unknown; baseUrl?: unknown };
      if (typeof h.id !== 'string' || !h.id) continue;
      firstId ??= h.id;
      if (!loopbackId && typeof h.baseUrl === 'string' && LOOPBACK_URL_RE.test(h.baseUrl.trim())) {
        loopbackId = h.id;
      }
    }
    localHostId = loopbackId ?? firstId;
  }
  if (agents) {
    agentHostMap.clear();
    for (const entry of agents) {
      if (!entry || typeof entry !== 'object') continue;
      const a = entry as { id?: unknown; hostId?: unknown };
      if (typeof a.id === 'string' && a.id && typeof a.hostId === 'string' && a.hostId) {
        agentHostMap.set(a.id, a.hostId);
      }
    }
  }
}

function hostBucketFor(hostId: string): string {
  return hostId === localHostId ? LOCAL_HOST_BUCKET : `host:${hostId}`;
}

function classifyWebCommand(
  cmd: string,
  args: Record<string, unknown>,
): { bucket: string | null; priority: CommandPriority } {
  const priority: CommandPriority = URGENT_COMMANDS.has(cmd)
    ? 'urgent'
    : BACKGROUND_READ_COMMANDS.has(cmd)
      ? 'background'
      : 'interactive';

  if (LOCAL_ONLY_COMMANDS.has(cmd)) {
    return { bucket: null, priority };
  }
  const rawHostId = typeof args.hostId === 'string' && args.hostId.length > 0 ? args.hostId : null;
  if (rawHostId) {
    return { bucket: hostBucketFor(rawHostId), priority };
  }
  const rawAgentId = typeof args.agentId === 'string' && args.agentId.length > 0 ? args.agentId : null;
  if (rawAgentId) {
    const resolvedHost = agentHostMap.get(rawAgentId);
    return { bucket: resolvedHost ? hostBucketFor(resolvedHost) : `agent:${rawAgentId}`, priority };
  }
  if (LOCAL_HOST_DEFAULT_COMMANDS.has(cmd)) {
    return { bucket: LOCAL_HOST_BUCKET, priority };
  }
  if (MULTI_HOST_COMMANDS.has(cmd)) {
    return { bucket: MULTI_HOST_BUCKET, priority };
  }
  if (EXTERNAL_COMMANDS.has(cmd)) {
    return { bucket: EXTERNAL_BUCKET, priority };
  }
  return { bucket: null, priority };
}

function bucketLimits(bucket: string): { maxTotal: number; maxBg: number } {
  if (bucket === EXTERNAL_BUCKET) return { maxTotal: 1, maxBg: 1 };
  if (bucket === MULTI_HOST_BUCKET) return { maxTotal: 3, maxBg: 1 };
  return { maxTotal: 2, maxBg: 1 };
}

function canStartInBucket(bucket: string, priority: CommandPriority): boolean {
  const globalLimit = priority === 'urgent' ? MAX_TOTAL_GATEWAY_INFLIGHT : MAX_GATEWAY_INFLIGHT;
  if (totalGatewayInflight >= globalLimit) return false;
  const usage = bucketUsage.get(bucket);
  if (!usage) return true;
  const limits = bucketLimits(bucket);
  if (usage.total >= limits.maxTotal) return false;
  if (priority === 'background' && usage.bg >= limits.maxBg) return false;
  return true;
}

function takeSlot(bucket: string, priority: CommandPriority): void {
  totalGatewayInflight += 1;
  const usage = bucketUsage.get(bucket);
  const bgInc = priority === 'background' ? 1 : 0;
  if (usage) {
    usage.total += 1;
    usage.bg += bgInc;
  } else {
    bucketUsage.set(bucket, { total: 1, bg: bgInc });
  }
}

function pumpCommandQueue(): void {
  for (let tier = 0; tier <= 2; tier += 1) {
    for (let i = 0; i < queueWaiters.length; ) {
      const waiter = queueWaiters[i];
      if (PRIORITY_RANK[waiter.priority] !== tier || !canStartInBucket(waiter.bucket, waiter.priority)) {
        i += 1;
        continue;
      }
      queueWaiters.splice(i, 1);
      takeSlot(waiter.bucket, waiter.priority);
      waiter.grant();
    }
  }
}

function acquireCommandSlot(bucket: string, priority: CommandPriority): Promise<void> | null {
  if (canStartInBucket(bucket, priority)) {
    takeSlot(bucket, priority);
    return null;
  }
  return new Promise<void>((resolve) => {
    queueWaiters.push({ bucket, priority, grant: resolve });
  });
}

function releaseCommandSlot(bucket: string, priority: CommandPriority): void {
  totalGatewayInflight = Math.max(0, totalGatewayInflight - 1);
  const usage = bucketUsage.get(bucket);
  if (usage) {
    usage.total = Math.max(0, usage.total - 1);
    if (priority === 'background') {
      usage.bg = Math.max(0, usage.bg - 1);
    }
    if (usage.total === 0) {
      bucketUsage.delete(bucket);
    }
  }
  pumpCommandQueue();
}

function invalidateInflightReads(bucket: string): void {
  for (const [key, entry] of inflightReads) {
    if (entry.bucket === bucket || entry.bucket === MULTI_HOST_BUCKET) {
      inflightReads.delete(key);
    }
  }
}

function cloneCommandResult<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  return structuredClone(value);
}

async function postWebCommand<T>(cmd: string, body: string): Promise<T> {
  const resp = await signedFetch(`/api/cmd/${encodeURIComponent(cmd)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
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
  if (cmd === 'get_app_bootstrap' || cmd.startsWith('settings_')) {
    syncHostTopology(parsed);
  }
  return parsed as T;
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
  const payload = args ?? {};
  const body = JSON.stringify(payload);
  if (browserMultiplexed) {
    return postWebCommand<T>(cmd, body);
  }
  const { bucket, priority } = classifyWebCommand(cmd, payload);
  if (!bucket) {
    return postWebCommand<T>(cmd, body);
  }
  if (priority === 'background') {
    const dedupeKey = `${cmd}\0${body}`;
    const existing = inflightReads.get(dedupeKey);
    if (existing) {
      existing.shared = true;
      return existing.promise.then((value) => cloneCommandResult(value as T));
    }
    let entry: { bucket: string; promise: Promise<unknown>; shared: boolean } | undefined;
    const run = (async (): Promise<T> => {
      const wait = acquireCommandSlot(bucket, priority);
      if (wait) await wait;
      try {
        return await postWebCommand<T>(cmd, body);
      } finally {
        if (inflightReads.get(dedupeKey) === entry) {
          inflightReads.delete(dedupeKey);
        }
        releaseCommandSlot(bucket, priority);
      }
    })();
    entry = { bucket, promise: run, shared: false };
    inflightReads.set(dedupeKey, entry);
    return run.then((value) => (entry?.shared ? cloneCommandResult(value) : value));
  }
  invalidateInflightReads(bucket);
  const wait = acquireCommandSlot(bucket, priority);
  if (wait) await wait;
  try {
    return await postWebCommand<T>(cmd, body);
  } finally {
    releaseCommandSlot(bucket, priority);
  }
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
    if (eventName === 'iris://config-changed') {
      syncHostTopology(payload);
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
  browserMultiplexed = false;
  agentHostMap.clear();
  localHostId = null;
  bucketUsage.clear();
  totalGatewayInflight = 0;
  queueWaiters.length = 0;
  inflightReads.clear();
  _resetSignInForTest();
}
