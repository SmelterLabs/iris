/**
 * New sessions that have not been created on the gateway yet, and the rules for when an
 * empty one is discarded.
 *
 * A new session exists only in Iris until its first message is sent. While it is "pending" nothing has been written to the gateway, so an empty one can
 * be dropped by simply forgetting it. Plain TypeScript, no Svelte or DOM dependency.
 */
import { chipsToStore, parseStoredChips } from './attachments';
import { parseReasoningEffort } from './reasoningEffort';
import { deriveSessionProject, isWritableApiSession } from './sessions';
import { parseTitleRecords } from './sessionTitles';
import type {
  AgentConfig,
  ChatAttachment,
  CreateSessionRequest,
  LocalSessionState,
  PendingSessionRecord,
  ProjectConfig,
  SessionDraftRecord,
  SessionRef,
  SessionSummary,
} from './types';

/** Title the backend gives a session that has neither a title nor a first message. */
export const UNTITLED_SESSION_TITLE = 'Untitled session';

export const PENDING_ID_PREFIX = 'pending-';

export const EMPTY_LOCAL_SESSION_STATE: LocalSessionState = {
  version: 1,
  pendingSessions: [],
  orphanedSessions: [],
  leftoverCleanupAgents: [],
  titleRecords: {},
};

/** A new session that only exists in Iris so far. */
export interface PendingSession {
  id: string;
  agentId: string;
  /** What will be sent to the gateway when the first message goes out. */
  request: CreateSessionRequest;
  /** Unix seconds. */
  createdAt: number;
  pinned: boolean;
  /**
   * Reasoning effort picked with the model, applied once the session exists. Absent until
   * a level is picked; a session with a model then starts on the usual level (`startingEffort`
   * in `sessionSetup.ts`).
   */
  reasoningEffort?: string;
  fast?: boolean;
  /**
   * True while the folder was not chosen for this session: `request.cwd` is then the agent's
   * default folder (or absent), and follows the agent when another one is chosen.
   */
  folderAuto?: boolean;
  /**
   * True once the user decided the model, including "the agent's own default". Until then the
   * saved default model is applied whenever the agent's gateway offers it.
   */
  modelChosen?: boolean;
}

export function sessionKeyOf(s: { agentId: string; id: string }): string {
  return `${s.agentId}:${s.id}`;
}

export function newPendingSessionId(
  nowMs: number = Date.now(),
  random: () => number = Math.random,
): string {
  return `${PENDING_ID_PREFIX}${nowMs.toString(36)}-${random().toString(36).slice(2, 10)}`;
}

/** Draft text or queued attachments: something the user would lose. Whitespace is nothing. */
export function hasComposerContent(
  draft: string | null | undefined,
  attachments: readonly ChatAttachment[] | null | undefined,
): boolean {
  return (draft ?? '').trim().length > 0 || (attachments?.length ?? 0) > 0;
}

/** The sidebar and chat row for a pending session. */
export function buildPendingSummary(
  pending: PendingSession,
  agents: readonly AgentConfig[],
  projects: ProjectConfig[],
): SessionSummary | null {
  const agent = agents.find((a) => a.id === pending.agentId);
  if (!agent) return null;
  const cwd = pending.request.cwd?.trim() || null;
  const project = deriveSessionProject(
    { cwd, agentDefaultProject: agent.defaultProject },
    projects,
  );
  return {
    id: pending.id,
    title: pending.request.title?.trim() || UNTITLED_SESSION_TITLE,
    preview: '',
    hostId: agent.hostId,
    agentId: agent.id,
    agentName: agent.name,
    agentColor: agent.color,
    projectName: project.projectName,
    projectInferred: project.projectInferred,
    cwd,
    gitBranch: null,
    model: pending.request.model ?? null,
    provider: pending.request.provider ?? null,
    fast: pending.fast,
    status: 'idle',
    pinned: pending.pinned,
    archived: false,
    createdAt: pending.createdAt,
    updatedAt: pending.createdAt,
    messageCount: 0,
    source: null,
    localOnly: true,
  };
}

export interface LeaveState {
  pending: PendingSession[];
  drafts: Record<string, string>;
  attachments: Record<string, ChatAttachment[]>;
  /** Keys of pending sessions whose first message is being sent right now. */
  sending: ReadonlySet<string>;
}

/**
 * Whether the session behind `key` goes away when the user leaves it.
 *
 * Only a pending session can: a session that exists on the gateway has, or may have, sent
 * messages. A pending session is kept when it holds a draft or attachments, when it is pinned,
 * or while its first message is on its way.
 */
export function shouldDiscardOnLeave(state: LeaveState, key: string): boolean {
  const pending = state.pending.find((p) => sessionKeyOf(p) === key);
  if (!pending) return false;
  if (pending.pinned) return false;
  if (state.sending.has(key)) return false;
  return !hasComposerContent(state.drafts[key], state.attachments[key]);
}

/** A new session nothing was typed into or attached to, with no first message on its way. */
export function isEmptyPendingSession(state: LeaveState, key: string): boolean {
  if (!state.pending.some((p) => sessionKeyOf(p) === key)) return false;
  if (state.sending.has(key)) return false;
  return !hasComposerContent(state.drafts[key], state.attachments[key]);
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

/**
 * Move a session's composer state to another key. A pending session's key holds its agent, so
 * choosing another agent changes the key; the draft and attachments go with it. Returns the
 * same records when there is nothing to move.
 */
export function rekeyComposerState(
  state: Pick<LeaveState, 'drafts' | 'attachments'>,
  fromKey: string,
  toKey: string,
): Pick<LeaveState, 'drafts' | 'attachments'> {
  if (fromKey === toKey) return state;
  const move = <T>(record: Record<string, T>): Record<string, T> => {
    if (!(fromKey in record)) return record;
    const next = { ...record, [toKey]: record[fromKey] };
    delete next[fromKey];
    return next;
  };
  return { drafts: move(state.drafts), attachments: move(state.attachments) };
}

/** Forget one pending session together with its composer state. */
export function removePendingSession(
  state: Pick<LeaveState, 'pending' | 'drafts' | 'attachments'>,
  key: string,
): Pick<LeaveState, 'pending' | 'drafts' | 'attachments'> {
  return {
    pending: state.pending.filter((p) => sessionKeyOf(p) !== key),
    drafts: withoutKey(state.drafts, key),
    attachments: withoutKey(state.attachments, key),
  };
}

/**
 * Apply "the user left the session behind `key`". Returns the state unchanged (same object)
 * when the session is kept.
 */
export function leaveSession<S extends LeaveState>(
  state: S,
  key: string | null,
): { state: S; discarded: boolean } {
  if (!key || !shouldDiscardOnLeave(state, key)) return { state, discarded: false };
  return { state: { ...state, ...removePendingSession(state, key) }, discarded: true };
}

/**
 * The pending sessions worth writing to disk: those with a draft or attachments, and pinned
 * ones. An empty pending session is never written, so closing the app is enough to make it
 * disappear. Attachments are stored as chips (id, name, size, thumbnail); the files themselves
 * stay in the staging folder.
 */
export function pendingRecordsToPersist(
  pending: readonly PendingSession[],
  drafts: Record<string, string>,
  attachments: Record<string, readonly ChatAttachment[]> = {},
): PendingSessionRecord[] {
  const records: PendingSessionRecord[] = [];
  for (const p of pending) {
    const draft = drafts[sessionKeyOf(p)] ?? '';
    const chips = attachments[sessionKeyOf(p)] ?? [];
    if (!draft.trim() && chips.length === 0 && !p.pinned) continue;
    records.push({
      id: p.id,
      agentId: p.agentId,
      request: p.request,
      createdAt: p.createdAt,
      draft,
      pinned: p.pinned,
      ...(p.reasoningEffort ? { reasoningEffort: p.reasoningEffort } : {}),
      ...(typeof p.fast === 'boolean' ? { fast: p.fast } : {}),
      ...(chips.length > 0 ? { attachments: chipsToStore(chips) } : {}),
      ...(p.folderAuto ? { folderAuto: true } : {}),
      ...(p.modelChosen ? { modelChosen: true } : {}),
    });
  }
  return records;
}

const EMPTY_PENDING_RECORDS: PendingSessionRecord[] = [];

/**
 * Memoizes `pendingRecordsToPersist` by the pending sessions and only their own drafts and
 * attachment lists, so edits to drafts or attachments of non-pending chats return the same
 * array reference and skip persistence work.
 */
export function createPendingRecordsSelector(): {
  empty: () => PendingSessionRecord[];
  select: (
    pending: readonly PendingSession[],
    drafts: Record<string, string>,
    attachments: Record<string, readonly ChatAttachment[]>,
  ) => PendingSessionRecord[];
} {
  let lastPending: PendingSession[] | null = null;
  let lastDrafts: (string | undefined)[] = [];
  let lastAttachments: (readonly ChatAttachment[] | undefined)[] = [];
  let lastRecords: PendingSessionRecord[] = EMPTY_PENDING_RECORDS;

  return {
    empty() {
      lastPending = null;
      lastDrafts = [];
      lastAttachments = [];
      lastRecords = EMPTY_PENDING_RECORDS;
      return EMPTY_PENDING_RECORDS;
    },
    select(pending, drafts, attachments) {
      if (pending.length === 0) return this.empty();
      if (
        lastPending !== null &&
        lastPending.length === pending.length &&
        pending.every((p, i) => {
          if (lastPending![i] !== p) return false;
          const key = sessionKeyOf(p);
          return lastDrafts[i] === drafts[key] && lastAttachments[i] === attachments[key];
        })
      ) {
        return lastRecords;
      }
      const nextPending = pending.slice();
      const nextDrafts = new Array<string | undefined>(pending.length);
      const nextAttachments = new Array<readonly ChatAttachment[] | undefined>(pending.length);
      for (let i = 0; i < pending.length; i += 1) {
        const key = sessionKeyOf(pending[i]);
        nextDrafts[i] = drafts[key];
        nextAttachments[i] = attachments[key];
      }
      const records = pendingRecordsToPersist(pending, drafts, attachments);
      lastPending = nextPending;
      lastDrafts = nextDrafts;
      lastAttachments = nextAttachments;
      lastRecords = records.length === 0 ? EMPTY_PENDING_RECORDS : records;
      return lastRecords;
    },
  };
}

function cleanString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function parseRequest(raw: unknown): CreateSessionRequest {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const request: CreateSessionRequest = {};
  for (const field of ['title', 'source', 'model', 'provider', 'cwd', 'systemPrompt'] as const) {
    const value = cleanString(obj[field]);
    if (value !== undefined) request[field] = value;
  }
  return request;
}

function parseSessionRefs(raw: unknown): SessionRef[] {
  if (!Array.isArray(raw)) return [];
  const refs: SessionRef[] = [];
  for (const item of raw) {
    const agentId = cleanString((item as SessionRef | null)?.agentId);
    const sessionId = cleanString((item as SessionRef | null)?.sessionId);
    if (agentId && sessionId) refs.push({ agentId, sessionId });
  }
  return refs;
}

function parseSessionDrafts(raw: unknown): Record<string, SessionDraftRecord> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, SessionDraftRecord> = {};
  for (const [key, item] of Object.entries(raw as Record<string, unknown>)) {
    const sep = key.indexOf(':');
    if (sep <= 0 || sep === key.length - 1) continue;
    if (key.slice(sep + 1).startsWith(PENDING_ID_PREFIX)) continue;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const text = typeof rec.text === 'string' ? rec.text : '';
    if (!text.trim()) continue;
    const updatedAt =
      typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) && rec.updatedAt >= 0
        ? rec.updatedAt
        : 0;
    result[key] = { text, updatedAt };
  }
  return result;
}

/** Read the stored state defensively: anything malformed is dropped, never thrown. */
export function parseLocalSessionState(raw: unknown): LocalSessionState {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const pendingSessions: PendingSessionRecord[] = [];
  if (Array.isArray(obj.pendingSessions)) {
    for (const item of obj.pendingSessions) {
      const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : null;
      const id = cleanString(rec?.id);
      const agentId = cleanString(rec?.agentId);
      if (!rec || !id || !agentId || !id.startsWith(PENDING_ID_PREFIX)) continue;
      // A record without a level, or naming none Iris knows, reads as the default level.
      const reasoningEffort = parseReasoningEffort(rec.reasoningEffort);
      const request = parseRequest(rec.request);
      // A record written before the flag existed carries a model only if one was picked.
      const modelChosen =
        rec.modelChosen === true || (rec.modelChosen === undefined && Boolean(request.model));
      const attachments = parseStoredChips(rec.attachments);
      const updatedAt =
        typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0
          ? rec.updatedAt
          : undefined;
      pendingSessions.push({
        id,
        agentId,
        request,
        createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : 0,
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        draft: typeof rec.draft === 'string' ? rec.draft : '',
        pinned: rec.pinned === true,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(typeof rec.fast === 'boolean' ? { fast: rec.fast } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(rec.folderAuto === true ? { folderAuto: true } : {}),
        ...(modelChosen ? { modelChosen: true } : {}),
      });
    }
  }
  const usualReasoningEffort = parseReasoningEffort(obj.usualReasoningEffort);
  const sessionDrafts = parseSessionDrafts(obj.sessionDrafts);
  return {
    version: 1,
    pendingSessions,
    ...(Object.keys(sessionDrafts).length > 0 ? { sessionDrafts } : {}),
    orphanedSessions: parseSessionRefs(obj.orphanedSessions),
    leftoverCleanupAgents: Array.isArray(obj.leftoverCleanupAgents)
      ? obj.leftoverCleanupAgents.filter((a): a is string => typeof a === 'string' && a !== '')
      : [],
    titleRecords: parseTitleRecords(obj.titleRecords),
    ...(usualReasoningEffort ? { usualReasoningEffort } : {}),
  };
}

/**
 * Turn stored records back into pending sessions with their drafts and attachment chips. A
 * record is restored only if it still has content (a draft, attachments, or a pin) and its agent
 * still exists.
 */
export function restorePendingSessions(
  records: readonly PendingSessionRecord[],
  agents: readonly AgentConfig[],
): {
  pending: PendingSession[];
  drafts: Record<string, string>;
  attachments: Record<string, ChatAttachment[]>;
} {
  const agentIds = new Set(agents.map((a) => a.id));
  const pending: PendingSession[] = [];
  const drafts: Record<string, string> = {};
  const attachments: Record<string, ChatAttachment[]> = {};
  const seen = new Set<string>();
  for (const rec of records) {
    const key = sessionKeyOf(rec);
    if (seen.has(key) || !agentIds.has(rec.agentId)) continue;
    const hasDraft = rec.draft.trim().length > 0;
    const chips = rec.attachments ?? [];
    if (!hasDraft && chips.length === 0 && !rec.pinned) continue;
    seen.add(key);
    pending.push({
      id: rec.id,
      agentId: rec.agentId,
      request: rec.request,
      createdAt: rec.createdAt,
      pinned: rec.pinned,
      ...(rec.reasoningEffort ? { reasoningEffort: rec.reasoningEffort } : {}),
      ...(typeof rec.fast === 'boolean' ? { fast: rec.fast } : {}),
      ...(rec.folderAuto ? { folderAuto: true } : {}),
      ...(rec.modelChosen ? { modelChosen: true } : {}),
    });
    if (hasDraft) drafts[key] = rec.draft;
    if (chips.length > 0) attachments[key] = chips;
  }
  return { pending, drafts, attachments };
}

// --- Leftover empty sessions on the gateway ---------------------------------------------

/**
 * Number of messages in a `GET /api/sessions/{id}/messages` answer, or `null` when the answer
 * has a shape Iris does not recognise (which never counts as "empty").
 */
export function countMessagesInResponse(res: unknown): number | null {
  if (Array.isArray(res)) return res.length;
  if (!res || typeof res !== 'object') return null;
  const obj = res as { data?: unknown; messages?: unknown };
  if (Array.isArray(obj.data)) return obj.data.length;
  if (Array.isArray(obj.messages)) return obj.messages.length;
  return null;
}

export interface LeftoverContext {
  /** Agents whose one-time cleanup has already finished. */
  doneAgents: ReadonlySet<string>;
  /** Session keys that are in use right now: selected, with a draft, or with a turn in flight. */
  protectedKeys: ReadonlySet<string>;
}

/**
 * Sessions that look like abandoned empty new sessions: created through the gateway API,
 * no title, no preview, no messages, not pinned, not archived, nothing running. This is only
 * a shortlist; `cleanupEmptySessions` still confirms each one against its message history.
 */
export function selectLeftoverCandidates(
  sessions: readonly SessionSummary[],
  ctx: LeftoverContext,
): SessionSummary[] {
  return sessions.filter((s) => {
    if (s.localOnly) return false;
    if (ctx.doneAgents.has(s.agentId)) return false;
    if (ctx.protectedKeys.has(sessionKeyOf(s))) return false;
    if (s.pinned || s.archived) return false;
    if (s.status !== 'idle') return false;
    if (s.messageCount !== 0) return false;
    if (s.preview.trim() !== '') return false;
    // A session that was given a name, by anyone, is not an abandoned empty one. The title
    // text is compared as well for gateways whose answer does not say where it came from.
    if ((s.titleOrigin ?? 'none') !== 'none') return false;
    if (s.title.trim() !== UNTITLED_SESSION_TITLE) return false;
    const source = (s.source ?? '').trim().toLowerCase();
    return source !== 'bot_room' && isWritableApiSession(s);
  });
}

export interface CleanupDeps {
  /** Resolves with the raw messages answer; rejects when the gateway cannot be reached. */
  loadMessages: (agentId: string, sessionId: string) => Promise<unknown>;
  deleteSession: (agentId: string, sessionId: string) => Promise<void>;
  /**
   * Asked again right before a delete, after the history was loaded: return false when the
   * session has come into use meanwhile (selected, a draft typed, a turn started).
   */
  stillEligible?: (ref: SessionRef) => boolean;
}

export interface CleanupResult {
  /** Deleted on the gateway, or found to be gone already. */
  removed: SessionRef[];
  /** Confirmed to hold messages; left alone for good. */
  kept: SessionRef[];
  /** Could not be confirmed or deleted (for example the host is offline); try again later. */
  unresolved: SessionRef[];
}

/** The gateway answered that the session does not exist (HTTP 404). */
export function isSessionGoneError(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err ?? '');
  return /\bHTTP 404\b/.test(text);
}

/**
 * Delete each referenced session, but only after its message history was loaded and found
 * empty. A session whose history cannot be loaded is left alone and reported as unresolved.
 * Never throws.
 */
export async function cleanupEmptySessions(
  refs: readonly SessionRef[],
  deps: CleanupDeps,
): Promise<CleanupResult> {
  const result: CleanupResult = { removed: [], kept: [], unresolved: [] };
  for (const ref of refs) {
    let count: number | null;
    try {
      count = countMessagesInResponse(await deps.loadMessages(ref.agentId, ref.sessionId));
    } catch (err) {
      (isSessionGoneError(err) ? result.removed : result.unresolved).push(ref);
      continue;
    }
    if (count === null) {
      result.unresolved.push(ref);
    } else if (count > 0) {
      result.kept.push(ref);
    } else if (deps.stillEligible && !deps.stillEligible(ref)) {
      result.unresolved.push(ref);
    } else {
      try {
        await deps.deleteSession(ref.agentId, ref.sessionId);
        result.removed.push(ref);
      } catch (err) {
        (isSessionGoneError(err) ? result.removed : result.unresolved).push(ref);
      }
    }
  }
  return result;
}

/**
 * Agents whose one-time leftover cleanup is finished after this pass: their session list
 * loaded and none of their candidates is still unresolved.
 */
export function agentsDoneAfterCleanup(input: {
  agentIds: readonly string[];
  previouslyDone: readonly string[];
  /** Agents whose session list could not be loaded this time. */
  failedAgentIds: ReadonlySet<string>;
  unresolved: readonly SessionRef[];
}): string[] {
  const known = new Set(input.agentIds);
  const unresolvedAgents = new Set(input.unresolved.map((r) => r.agentId));
  const done = new Set(input.previouslyDone.filter((id) => known.has(id)));
  for (const id of input.agentIds) {
    if (!input.failedAgentIds.has(id) && !unresolvedAgents.has(id)) done.add(id);
  }
  return input.agentIds.filter((id) => done.has(id));
}
