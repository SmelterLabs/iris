/**
 * Durable per-session composer drafts and safe key-level local state persistence.
 *
 * Existing-chat unsent drafts are kept device-local in `localStorage` under a dedicated
 * prefix (`iris.sessionDraft:<agentId>:<sessionId>`), completely separate from queued
 * "Send when done" messages (`iris.heldMessage:` in `heldMessages.ts`). They never auto-send
 * on restore and are cleared immediately upon send or manual clear.
 *
 * Shared local session state (`session-state.json`) is updated through key-level patches
 * (`LocalStatePatch`) so desktop Iris and paired web/phone devices editing different sessions
 * never overwrite each other's saved entries.
 *
 * Plain TypeScript, no Svelte dependency.
 */
import { PENDING_ID_PREFIX, sessionKeyOf } from './pendingSessions';
import type {
  LocalSessionState,
  LocalStatePatch,
  PendingSessionRecord,
  SessionDraftRecord,
  SessionRef,
  TitleRecords,
} from './types';

/** Storage prefix for unsent existing-chat drafts (separate from `iris.heldMessage:`). */
export const EXISTING_DRAFT_STORAGE_PREFIX = 'iris.sessionDraft:';

/** Default debounce before persisting non-empty draft edits to storage. */
export const DRAFT_SAVE_DEBOUNCE_MS = 250;

export interface DraftWriteResult {
  ok: boolean;
  error?: string;
}

/** True when `key` identifies an existing gateway session (`<agentId>:<sessionId>`), not a pending draft. */
export function isExistingSessionKey(key: string): boolean {
  const sep = key.indexOf(':');
  if (sep <= 0) return false;
  const sessionId = key.slice(sep + 1);
  return sessionId.length > 0 && !sessionId.startsWith(PENDING_ID_PREFIX);
}

/** Extract the agent id prefix from a `<agentId>:<sessionId>` session key. */
export function agentIdFromSessionKey(key: string): string {
  const sep = key.indexOf(':');
  return sep > 0 ? key.slice(0, sep) : '';
}

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function formatError(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  const text = String(err ?? '').trim();
  return text || 'Storage write failed.';
}

/** Parse one raw `localStorage` value into a `SessionDraftRecord`, or null if empty/corrupt. */
export function parseStoredSessionDraft(raw: string | null): SessionDraftRecord | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const text = typeof obj.text === 'string' ? obj.text : '';
  if (!text.trim()) return null;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt >= 0
      ? obj.updatedAt
      : 0;
  return { text, updatedAt };
}

/** Load all persisted unsent existing-chat drafts for the configured `agentIds`. */
export function loadExistingSessionDrafts(
  agentIds: ReadonlySet<string>,
  storage: Storage | null = defaultStorage(),
): Record<string, SessionDraftRecord> {
  const found: Record<string, SessionDraftRecord> = {};
  if (!storage) return found;
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const name = storage.key(i);
      if (!name?.startsWith(EXISTING_DRAFT_STORAGE_PREFIX)) continue;
      const key = name.slice(EXISTING_DRAFT_STORAGE_PREFIX.length);
      if (!isExistingSessionKey(key)) continue;
      if (!agentIds.has(agentIdFromSessionKey(key))) continue;
      const draft = parseStoredSessionDraft(storage.getItem(name));
      if (draft) found[key] = draft;
    }
  } catch {
    // Unreadable storage leaves existing chats with empty composers; never throws at startup.
  }
  return found;
}

/**
 * Persist or remove one existing-chat draft synchronously. Whitespace-only or empty text clears
 * the stored entry. Returns `{ ok: false, error }` instead of swallowing storage errors silently.
 */
export function writeExistingSessionDraft(
  key: string,
  text: string,
  updatedAt: number = Date.now(),
  storage: Storage | null = defaultStorage(),
): DraftWriteResult {
  if (!isExistingSessionKey(key) || !storage) return { ok: true };
  const storageKey = EXISTING_DRAFT_STORAGE_PREFIX + key;
  try {
    if (!text.trim()) {
      storage.removeItem(storageKey);
    } else {
      const record: SessionDraftRecord = { text, updatedAt };
      storage.setItem(storageKey, JSON.stringify(record));
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: formatError(err) };
  }
}

/** Immediately remove one existing-chat draft from storage. */
export function clearExistingSessionDraft(
  key: string,
  storage: Storage | null = defaultStorage(),
): DraftWriteResult {
  return writeExistingSessionDraft(key, '', 0, storage);
}

export interface PruneExistingDraftsScope {
  /** Currently configured agent ids; drafts for unknown agents are removed. */
  agentIds: ReadonlySet<string>;
  /** Agents whose complete (un-truncated) session list was just fetched. */
  completeAgentIds?: ReadonlySet<string>;
  /** Live session keys returned across the latest session list. */
  liveKeys?: ReadonlySet<string>;
  /** Session keys to keep regardless (e.g. currently open chat). */
  excludeKeys?: ReadonlySet<string>;
}

/**
 * Prune `iris.sessionDraft:*` keys for removed agents or sessions confirmed gone by a complete
 * listing from their agent. Agents that did not answer (offline) or returned a truncated page
 * are never pruned. Returns the list of pruned session keys.
 */
export function pruneExistingSessionDrafts(
  scope: PruneExistingDraftsScope,
  storage: Storage | null = defaultStorage(),
): string[] {
  if (!storage) return [];
  const toRemove: string[] = [];
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const name = storage.key(i);
      if (!name?.startsWith(EXISTING_DRAFT_STORAGE_PREFIX)) continue;
      const key = name.slice(EXISTING_DRAFT_STORAGE_PREFIX.length);
      if (!isExistingSessionKey(key)) {
        toRemove.push(name);
        continue;
      }
      if (scope.excludeKeys?.has(key)) continue;
      const agentId = agentIdFromSessionKey(key);
      if (!scope.agentIds.has(agentId)) {
        toRemove.push(name);
        continue;
      }
      if (scope.completeAgentIds?.has(agentId) && !scope.liveKeys?.has(key)) {
        toRemove.push(name);
      }
    }
    for (const storageKey of toRemove) {
      storage.removeItem(storageKey);
    }
  } catch {
    // Storage pruning is best-effort.
  }
  return toRemove.map((name) => name.slice(EXISTING_DRAFT_STORAGE_PREFIX.length));
}

/**
 * Update a draft entry in an immutable session-key map. Empty strings remove the key so
 * cleared chats leave no stale entries behind. Returns the same object when unchanged.
 */
export function setSessionDraft(
  drafts: Record<string, string>,
  key: string,
  text: string,
): Record<string, string> {
  if (!key) return drafts;
  if (text === '') {
    if (!(key in drafts)) return drafts;
    const next = { ...drafts };
    delete next[key];
    return next;
  }
  if (drafts[key] === text) return drafts;
  return { ...drafts, [key]: text };
}

/** Clear one session key from an immutable draft map. */
export function clearSessionDraft(
  drafts: Record<string, string>,
  key: string,
): Record<string, string> {
  return setSessionDraft(drafts, key, '');
}

/**
 * Merge restored existing-chat drafts into `current` without clobbering anything the user
 * already typed during startup. When both device-local (`localDrafts`) and desktop state
 * (`stateDrafts`) have a draft for the same session, the newer `updatedAt` wins (ties favor
 * device-local storage). Never triggers a send.
 */
export function mergeRestoredExistingDrafts(
  current: Record<string, string>,
  localDrafts: Record<string, SessionDraftRecord>,
  stateDrafts?: Record<string, SessionDraftRecord>,
): Record<string, string> {
  const keys = new Set<string>([
    ...Object.keys(localDrafts),
    ...Object.keys(stateDrafts ?? {}),
  ]);
  if (keys.size === 0) return current;
  let next: Record<string, string> | null = null;
  for (const key of keys) {
    if (!isExistingSessionKey(key)) continue;
    if ((current[key] ?? '').trim().length > 0) continue;
    const local = localDrafts[key];
    const remote = stateDrafts?.[key];
    const chosen =
      local && remote
        ? remote.updatedAt > local.updatedAt
          ? remote
          : local
        : (local ?? remote);
    if (!chosen || !chosen.text.trim()) continue;
    if (!next) next = { ...current };
    next[key] = chosen.text;
  }
  return next ?? current;
}

export interface ExistingDraftStoreOptions {
  storage?: Storage | null;
  debounceMs?: number;
  now?: () => number;
  /** Optional mirror hook (e.g. desktop `session-state.json` patch) invoked on flush/clear. */
  onPersist?: (key: string, text: string, updatedAt: number) => void;
  /** Surfaces storage write errors to the UI and clears them with `null` on next success. */
  onError?: (message: string | null) => void;
}

export interface ExistingDraftStore {
  /** Schedule debounced persistence for a non-empty edit, or clear immediately when empty. */
  set: (key: string, text: string) => void;
  /** Clear immediately from storage and cancel any pending debounced write. */
  clear: (key: string) => void;
  /** Move a persisted or pending draft from one session key to another (e.g. on fork). */
  rekey: (fromKey: string, toKey: string, text?: string) => void;
  /** Synchronously flush all debounced writes (call on `pagehide`, `visibilitychange`, `beforeunload`). */
  flush: () => void;
  /** Flush pending writes and cancel timers. */
  dispose: () => void;
}

/**
 * Debounced per-session persistence controller for existing-chat drafts.
 *
 * Non-empty edits coalesce cleanly (`debounceMs`), while empty/cleared edits flush immediately
 * so a sent message is never resurrected on reload. `flush()` writes all pending edits
 * synchronously so browser refreshes and mobile tab eviction do not lose unsent text.
 */
export function createExistingDraftStore(
  options: ExistingDraftStoreOptions = {},
): ExistingDraftStore {
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const debounceMs = options.debounceMs ?? DRAFT_SAVE_DEBOUNCE_MS;
  const now = options.now ?? (() => Date.now());
  const pending = new Map<string, { text: string; updatedAt: number }>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  function commitKey(key: string, text: string, updatedAt: number): boolean {
    if (!isExistingSessionKey(key)) return true;
    const result = writeExistingSessionDraft(key, text, updatedAt, storage);
    if (!result.ok) {
      options.onError?.(result.error ?? 'Could not save draft in browser storage.');
      return false;
    }
    options.onError?.(null);
    options.onPersist?.(key, text, updatedAt);
    return true;
  }

  function flush(): void {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (pending.size === 0) return;
    const entries = [...pending.entries()];
    pending.clear();
    for (const [key, entry] of entries) {
      commitKey(key, entry.text, entry.updatedAt);
    }
  }

  function schedule(): void {
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, debounceMs);
  }

  return {
    set(key: string, text: string): void {
      if (!isExistingSessionKey(key)) return;
      const updatedAt = now();
      if (!text.trim()) {
        pending.delete(key);
        commitKey(key, '', updatedAt);
        return;
      }
      pending.set(key, { text, updatedAt });
      schedule();
    },

    clear(key: string): void {
      if (!isExistingSessionKey(key)) return;
      pending.delete(key);
      commitKey(key, '', now());
    },

    rekey(fromKey: string, toKey: string, text?: string): void {
      if (fromKey === toKey) return;
      const queued = pending.get(fromKey);
      pending.delete(fromKey);
      const fromStored =
        isExistingSessionKey(fromKey) && storage
          ? parseStoredSessionDraft(storage.getItem(EXISTING_DRAFT_STORAGE_PREFIX + fromKey))
          : null;
      const resolvedText = text !== undefined ? text : (queued?.text ?? fromStored?.text ?? '');
      const updatedAt = now();
      if (isExistingSessionKey(fromKey)) {
        commitKey(fromKey, '', updatedAt);
      }
      if (isExistingSessionKey(toKey) && resolvedText.trim()) {
        commitKey(toKey, resolvedText, updatedAt);
      }
    },

    flush,

    dispose(): void {
      flush();
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

// --- Safe key-level local state patch diffing & serialized queue -------------------------------

function orphanKey(ref: SessionRef): string {
  return `${ref.agentId}:${ref.sessionId}`;
}

function pendingRecordComparable(rec: PendingSessionRecord): string {
  const { updatedAt: _ignored, ...rest } = rec;
  return JSON.stringify(rest);
}

/** True when a patch makes no changes at all. */
export function isLocalStatePatchEmpty(patch: LocalStatePatch): boolean {
  return (
    (patch.upsertPendingSessions?.length ?? 0) === 0 &&
    (patch.removePendingSessions?.length ?? 0) === 0 &&
    Object.keys(patch.upsertSessionDrafts ?? {}).length === 0 &&
    (patch.removeSessionDrafts?.length ?? 0) === 0 &&
    (patch.addOrphanedSessions?.length ?? 0) === 0 &&
    (patch.removeOrphanedSessions?.length ?? 0) === 0 &&
    (patch.addLeftoverCleanupAgents?.length ?? 0) === 0 &&
    Object.keys(patch.upsertTitleRecords ?? {}).length === 0 &&
    (patch.removeTitleRecords?.length ?? 0) === 0 &&
    patch.usualReasoningEffort === undefined
  );
}

/**
 * Compute the minimal key-level patch from `previous` to `next`.
 *
 * Only keys added, modified, or removed by this client are included, so another client or
 * paired device editing unrelated sessions is never clobbered when merged on disk.
 */
export function diffLocalSessionState(
  previous: LocalSessionState,
  next: LocalSessionState,
  nowMs: number = Date.now(),
): LocalStatePatch {
  const patch: LocalStatePatch = {};

  // 1. Pending sessions
  const prevPending = new Map<string, PendingSessionRecord>();
  for (const rec of previous.pendingSessions) prevPending.set(sessionKeyOf(rec), rec);
  const nextPending = new Map<string, PendingSessionRecord>();
  for (const rec of next.pendingSessions) nextPending.set(sessionKeyOf(rec), rec);

  const upsertPending: PendingSessionRecord[] = [];
  for (const [key, rec] of nextPending) {
    const old = prevPending.get(key);
    if (!old || pendingRecordComparable(old) !== pendingRecordComparable(rec)) {
      upsertPending.push({ ...rec, updatedAt: rec.updatedAt ?? nowMs });
    }
  }
  const removePending: string[] = [];
  for (const key of prevPending.keys()) {
    if (!nextPending.has(key)) removePending.push(key);
  }
  if (upsertPending.length > 0) patch.upsertPendingSessions = upsertPending;
  if (removePending.length > 0) patch.removePendingSessions = removePending;

  // 2. Existing-session drafts (when tracked in LocalSessionState)
  const prevDrafts = previous.sessionDrafts ?? {};
  const nextDrafts = next.sessionDrafts ?? {};
  const upsertDrafts: Record<string, SessionDraftRecord> = {};
  const removeDrafts: string[] = [];
  for (const [key, rec] of Object.entries(nextDrafts)) {
    const old = prevDrafts[key];
    if (!old || old.text !== rec.text || old.updatedAt !== rec.updatedAt) {
      upsertDrafts[key] = rec;
    }
  }
  for (const key of Object.keys(prevDrafts)) {
    if (!(key in nextDrafts)) removeDrafts.push(key);
  }
  if (Object.keys(upsertDrafts).length > 0) patch.upsertSessionDrafts = upsertDrafts;
  if (removeDrafts.length > 0) patch.removeSessionDrafts = removeDrafts;

  // 3. Orphaned sessions
  const prevOrphans = new Map<string, SessionRef>();
  for (const ref of previous.orphanedSessions) prevOrphans.set(orphanKey(ref), ref);
  const nextOrphans = new Map<string, SessionRef>();
  for (const ref of next.orphanedSessions) nextOrphans.set(orphanKey(ref), ref);
  const addOrphans: SessionRef[] = [];
  for (const [key, ref] of nextOrphans) {
    if (!prevOrphans.has(key)) addOrphans.push(ref);
  }
  const removeOrphans: SessionRef[] = [];
  for (const [key, ref] of prevOrphans) {
    if (!nextOrphans.has(key)) removeOrphans.push(ref);
  }
  if (addOrphans.length > 0) patch.addOrphanedSessions = addOrphans;
  if (removeOrphans.length > 0) patch.removeOrphanedSessions = removeOrphans;

  // 4. Leftover cleanup agents (monotonic additions)
  const prevCleanup = new Set(previous.leftoverCleanupAgents);
  const addCleanup = next.leftoverCleanupAgents.filter((id) => !prevCleanup.has(id));
  if (addCleanup.length > 0) patch.addLeftoverCleanupAgents = addCleanup;

  // 5. Title records
  const prevTitles = previous.titleRecords ?? {};
  const nextTitles = next.titleRecords ?? {};
  const upsertTitles: TitleRecords = {};
  const removeTitles: string[] = [];
  for (const [key, rec] of Object.entries(nextTitles)) {
    const old = prevTitles[key];
    if (!old || JSON.stringify(old) !== JSON.stringify(rec)) {
      upsertTitles[key] = rec;
    }
  }
  for (const key of Object.keys(prevTitles)) {
    if (!(key in nextTitles)) removeTitles.push(key);
  }
  if (Object.keys(upsertTitles).length > 0) patch.upsertTitleRecords = upsertTitles;
  if (removeTitles.length > 0) patch.removeTitleRecords = removeTitles;

  // 6. Usual reasoning effort
  const prevEffort = previous.usualReasoningEffort ?? null;
  const nextEffort = next.usualReasoningEffort ?? null;
  if (prevEffort !== nextEffort) {
    patch.usualReasoningEffort = nextEffort;
  }

  return patch;
}

/**
 * Build a removal-only `LocalStatePatch` for stored entries that were discarded during startup
 * restore (for example pending sessions, orphaned refs, or title records belonging to agents
 * that are no longer configured). Never emits upserts or modifies unrelated keys.
 */
export function buildStartupPrunePatch(
  stored: LocalSessionState,
  restored: LocalSessionState,
): LocalStatePatch {
  const patch: LocalStatePatch = {};

  const keptPending = new Set(restored.pendingSessions.map(sessionKeyOf));
  const removePending = stored.pendingSessions
    .map(sessionKeyOf)
    .filter((key) => !keptPending.has(key));
  if (removePending.length > 0) patch.removePendingSessions = removePending;

  const keptOrphans = new Set(restored.orphanedSessions.map(orphanKey));
  const removeOrphans = stored.orphanedSessions.filter((ref) => !keptOrphans.has(orphanKey(ref)));
  if (removeOrphans.length > 0) patch.removeOrphanedSessions = removeOrphans;

  const keptTitles = new Set(Object.keys(restored.titleRecords ?? {}));
  const removeTitles = Object.keys(stored.titleRecords ?? {}).filter((key) => !keptTitles.has(key));
  if (removeTitles.length > 0) patch.removeTitleRecords = removeTitles;

  return patch;
}

/**
 * Coalesce two patches where `later` happened after `earlier`. A later upsert supersedes an
 * earlier remove for the same key, and a later remove supersedes an earlier upsert.
 */
export function mergeLocalStatePatches(
  earlier: LocalStatePatch,
  later: LocalStatePatch,
): LocalStatePatch {
  const merged: LocalStatePatch = {};

  // Pending sessions
  const pendingUpserts = new Map<string, PendingSessionRecord>();
  const pendingRemoves = new Set<string>(earlier.removePendingSessions ?? []);
  for (const rec of earlier.upsertPendingSessions ?? []) {
    const key = sessionKeyOf(rec);
    pendingRemoves.delete(key);
    pendingUpserts.set(key, rec);
  }
  for (const key of later.removePendingSessions ?? []) {
    pendingUpserts.delete(key);
    pendingRemoves.add(key);
  }
  for (const rec of later.upsertPendingSessions ?? []) {
    const key = sessionKeyOf(rec);
    pendingRemoves.delete(key);
    pendingUpserts.set(key, rec);
  }
  if (pendingUpserts.size > 0) merged.upsertPendingSessions = [...pendingUpserts.values()];
  if (pendingRemoves.size > 0) merged.removePendingSessions = [...pendingRemoves];

  // Existing-session drafts
  const draftUpserts: Record<string, SessionDraftRecord> = { ...(earlier.upsertSessionDrafts ?? {}) };
  const draftRemoves = new Set<string>(earlier.removeSessionDrafts ?? []);
  for (const key of Object.keys(draftUpserts)) draftRemoves.delete(key);
  for (const key of later.removeSessionDrafts ?? []) {
    delete draftUpserts[key];
    draftRemoves.add(key);
  }
  for (const [key, rec] of Object.entries(later.upsertSessionDrafts ?? {})) {
    draftRemoves.delete(key);
    draftUpserts[key] = rec;
  }
  if (Object.keys(draftUpserts).length > 0) merged.upsertSessionDrafts = draftUpserts;
  if (draftRemoves.size > 0) merged.removeSessionDrafts = [...draftRemoves];

  // Orphaned sessions
  const orphanAdds = new Map<string, SessionRef>();
  const orphanRemoves = new Map<string, SessionRef>();
  for (const ref of earlier.removeOrphanedSessions ?? []) orphanRemoves.set(orphanKey(ref), ref);
  for (const ref of earlier.addOrphanedSessions ?? []) {
    const k = orphanKey(ref);
    orphanRemoves.delete(k);
    orphanAdds.set(k, ref);
  }
  for (const ref of later.removeOrphanedSessions ?? []) {
    const k = orphanKey(ref);
    orphanAdds.delete(k);
    orphanRemoves.set(k, ref);
  }
  for (const ref of later.addOrphanedSessions ?? []) {
    const k = orphanKey(ref);
    orphanRemoves.delete(k);
    orphanAdds.set(k, ref);
  }
  if (orphanAdds.size > 0) merged.addOrphanedSessions = [...orphanAdds.values()];
  if (orphanRemoves.size > 0) merged.removeOrphanedSessions = [...orphanRemoves.values()];

  // Leftover cleanup agents
  const cleanup = new Set<string>([
    ...(earlier.addLeftoverCleanupAgents ?? []),
    ...(later.addLeftoverCleanupAgents ?? []),
  ]);
  if (cleanup.size > 0) merged.addLeftoverCleanupAgents = [...cleanup];

  // Title records
  const titleUpserts: TitleRecords = { ...(earlier.upsertTitleRecords ?? {}) };
  const titleRemoves = new Set<string>(earlier.removeTitleRecords ?? []);
  for (const key of Object.keys(titleUpserts)) titleRemoves.delete(key);
  for (const key of later.removeTitleRecords ?? []) {
    delete titleUpserts[key];
    titleRemoves.add(key);
  }
  for (const [key, rec] of Object.entries(later.upsertTitleRecords ?? {})) {
    titleRemoves.delete(key);
    titleUpserts[key] = rec;
  }
  if (Object.keys(titleUpserts).length > 0) merged.upsertTitleRecords = titleUpserts;
  if (titleRemoves.size > 0) merged.removeTitleRecords = [...titleRemoves];

  // Usual reasoning effort
  if (later.usualReasoningEffort !== undefined) {
    merged.usualReasoningEffort = later.usualReasoningEffort;
  } else if (earlier.usualReasoningEffort !== undefined) {
    merged.usualReasoningEffort = earlier.usualReasoningEffort;
  }

  return merged;
}

export interface LocalStatePatchQueueOptions {
  send: (patch: LocalStatePatch) => Promise<unknown>;
  onError?: (message: string | null) => void;
}

export interface LocalStatePatchQueue {
  enqueue: (patch: LocalStatePatch) => Promise<void>;
  retry: () => Promise<void>;
  hasPending: () => boolean;
}

/**
 * Serializes key-level `patchLocalSessionState` writes so rapid edits from one window never
 * overtake each other on the wire, failed writes stay queued for retry, and save errors are
 * surfaced cleanly to the UI instead of being dropped silently.
 */
export function createLocalStatePatchQueue(
  options: LocalStatePatchQueueOptions,
): LocalStatePatchQueue {
  let queued: LocalStatePatch = {};
  let inFlight: Promise<void> | null = null;
  let pausedOnError = false;

  async function pump(): Promise<void> {
    if (inFlight) return inFlight;
    const run = (async () => {
      while (!isLocalStatePatchEmpty(queued)) {
        const batch = queued;
        queued = {};
        try {
          await options.send(batch);
          pausedOnError = false;
          options.onError?.(null);
        } catch (err) {
          // Put the failed batch back ahead of any edits typed while it was in flight.
          queued = mergeLocalStatePatches(batch, queued);
          pausedOnError = true;
          options.onError?.(formatError(err));
          break;
        }
      }
    })();
    inFlight = run;
    try {
      await run;
    } finally {
      if (inFlight === run) inFlight = null;
      if (!pausedOnError && !isLocalStatePatchEmpty(queued)) {
        void pump();
      }
    }
  }

  return {
    enqueue(patch: LocalStatePatch): Promise<void> {
      if (isLocalStatePatchEmpty(patch)) return Promise.resolve();
      queued = mergeLocalStatePatches(queued, patch);
      pausedOnError = false;
      return pump();
    },

    retry(): Promise<void> {
      if (isLocalStatePatchEmpty(queued)) {
        options.onError?.(null);
        return Promise.resolve();
      }
      pausedOnError = false;
      return pump();
    },

    hasPending(): boolean {
      return inFlight !== null || !isLocalStatePatchEmpty(queued);
    },
  };
}

/**
 * Pure TypeScript mirror of Rust's `merge_local_state`: applies a key-level `LocalStatePatch`
 * onto a `LocalSessionState` snapshot without clobbering unrelated keys. Used by Preview mode
 * and integration tests to exercise the exact same key-level merge semantics as the backend.
 */
export function applyLocalStatePatch(
  base: LocalSessionState | null | undefined,
  patch: LocalStatePatch,
): LocalSessionState {
  const next: LocalSessionState = {
    version: base?.version ?? 1,
    revision: (base?.revision ?? 0) + 1,
    pendingSessions: [...(base?.pendingSessions ?? [])],
    ...(base?.sessionDrafts ? { sessionDrafts: { ...base.sessionDrafts } } : {}),
    orphanedSessions: [...(base?.orphanedSessions ?? [])],
    leftoverCleanupAgents: [...(base?.leftoverCleanupAgents ?? [])],
    titleRecords: { ...(base?.titleRecords ?? {}) },
    ...(base?.usualReasoningEffort ? { usualReasoningEffort: base.usualReasoningEffort } : {}),
  };

  if (patch.upsertPendingSessions?.length || patch.removePendingSessions?.length) {
    const removed = new Set(patch.removePendingSessions ?? []);
    const list = next.pendingSessions.filter(
      (p) => !removed.has(sessionKeyOf(p)) && !removed.has(p.id),
    );
    for (const incoming of patch.upsertPendingSessions ?? []) {
      const key = sessionKeyOf(incoming);
      const idx = list.findIndex((p) => sessionKeyOf(p) === key);
      if (idx >= 0) {
        const existingTs = list[idx].updatedAt ?? 0;
        const incomingTs = incoming.updatedAt ?? 0;
        if (existingTs > 0 && incomingTs > 0 && incomingTs < existingTs) continue;
        list[idx] = { ...incoming };
      } else {
        list.push({ ...incoming });
      }
    }
    next.pendingSessions = list;
  }

  if (patch.upsertSessionDrafts || patch.removeSessionDrafts?.length) {
    const drafts: Record<string, SessionDraftRecord> = { ...(next.sessionDrafts ?? {}) };
    for (const key of patch.removeSessionDrafts ?? []) delete drafts[key];
    for (const [key, rec] of Object.entries(patch.upsertSessionDrafts ?? {})) {
      if (!rec.text.trim()) {
        delete drafts[key];
        continue;
      }
      const existing = drafts[key];
      if (existing && existing.updatedAt > 0 && rec.updatedAt > 0 && rec.updatedAt < existing.updatedAt) {
        continue;
      }
      drafts[key] = { ...rec };
    }
    if (Object.keys(drafts).length > 0) next.sessionDrafts = drafts;
    else delete next.sessionDrafts;
  }

  if (patch.addOrphanedSessions?.length || patch.removeOrphanedSessions?.length) {
    const removed = new Set((patch.removeOrphanedSessions ?? []).map(orphanKey));
    const list = next.orphanedSessions.filter((r) => !removed.has(orphanKey(r)));
    for (const ref of patch.addOrphanedSessions ?? []) {
      if (!list.some((r) => orphanKey(r) === orphanKey(ref))) list.push({ ...ref });
    }
    next.orphanedSessions = list;
  }

  if (patch.addLeftoverCleanupAgents?.length) {
    const seen = new Set(next.leftoverCleanupAgents);
    for (const id of patch.addLeftoverCleanupAgents) {
      if (id && !seen.has(id)) {
        seen.add(id);
        next.leftoverCleanupAgents.push(id);
      }
    }
  }

  if (patch.upsertTitleRecords || patch.removeTitleRecords?.length) {
    const titles: TitleRecords = { ...(next.titleRecords ?? {}) };
    for (const key of patch.removeTitleRecords ?? []) delete titles[key];
    for (const [key, val] of Object.entries(patch.upsertTitleRecords ?? {})) {
      titles[key] = { ...val };
    }
    next.titleRecords = titles;
  }

  if (patch.usualReasoningEffort !== undefined) {
    if (patch.usualReasoningEffort && patch.usualReasoningEffort.trim()) {
      next.usualReasoningEffort = patch.usualReasoningEffort.trim();
    } else {
      delete next.usualReasoningEffort;
    }
  }

  return next;
}
