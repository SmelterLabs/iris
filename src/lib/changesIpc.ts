/**
 * IPC wrappers for the Changes tab: the changed files of a session's repository, the diff of
 * one of them, and the scratchpad note of a project. The backend asks git on this computer
 * for a local agent and the optional gateway plugin for an agent on another one; notes are
 * always kept in the config folder of the computer Iris runs on.
 */
import {
  failedChanges,
  type ChangeDiff,
  type ChangedFile,
  type SessionChanges,
} from './changes';
import { getSessionChangeMessages, getSessionMessages } from './ipc';
import { hasBackendRuntime, invokeCommand } from './transport';
import type { PersistedMessage } from './types';

export interface SessionMessagesPage {
  messages: PersistedMessage[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface SessionChangeMessagesResult {
  messages: PersistedMessage[];
  hasMore: boolean;
}

export interface ChangesApi {
  loadChanges(agentId: string, cwd: string | null): Promise<SessionChanges>;
  loadDiff(agentId: string, root: string, file: ChangedFile): Promise<ChangeDiff>;
  /**
   * Reads one page of persisted session messages (newest first when `beforeCursor` is omitted)
   * to extract session-touched files on demand. Callers/tests may return either a flat
   * `PersistedMessage[]` or a paginated `SessionMessagesPage`.
   */
  loadSessionMessages?(
    agentId: string,
    sessionId: string,
    options?: { beforeCursor?: string | null },
  ): Promise<PersistedMessage[] | SessionMessagesPage>;
  /**
   * Optional single-query compacted change-history backfill via `iris-gateway-bridge`.
   * Returns `null` when unavailable so the feed falls back to paged `loadSessionMessages`.
   */
  loadSessionChangeMessages?(
    agentId: string,
    sessionId: string,
    options?: { beforeCursor?: string | null; limit?: number },
  ): Promise<SessionChangeMessagesResult | null>;
  /** The note's text; empty for a note that was never written. Rejects when it cannot be read. */
  loadNote(projectId: string): Promise<string>;
  saveNote(projectId: string, text: string): Promise<void>;
}

const NO_BACKEND = 'This needs the Iris app or an Iris web server.';
export const SESSION_MESSAGES_PAGE_LIMIT = 200;

export function parseSessionMessagesPage(raw: unknown): SessionMessagesPage {
  if (Array.isArray(raw)) {
    return { messages: raw as PersistedMessage[], hasMore: false, nextCursor: null };
  }
  if (!raw || typeof raw !== 'object') {
    return { messages: [], hasMore: false, nextCursor: null };
  }
  const obj = raw as {
    data?: unknown;
    messages?: unknown;
    hasMore?: unknown;
    nextCursor?: unknown;
    next_cursor?: unknown;
    pagination?: { has_more?: unknown; next_cursor?: unknown } | null;
  };
  const messages = Array.isArray(obj.data)
    ? (obj.data as PersistedMessage[])
    : Array.isArray(obj.messages)
      ? (obj.messages as PersistedMessage[])
      : [];
  const rawCursor = obj.pagination?.next_cursor ?? obj.next_cursor ?? obj.nextCursor ?? null;
  const nextCursor =
    typeof rawCursor === 'string' && rawCursor.trim().length > 0 ? rawCursor.trim() : null;
  const rawHasMore = obj.pagination?.has_more ?? obj.hasMore;
  const hasMore = nextCursor !== null && (typeof rawHasMore === 'boolean' ? rawHasMore : true);
  return { messages, hasMore, nextCursor };
}

export function parseSessionChangeMessages(raw: unknown): SessionChangeMessagesResult | null {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as {
    data?: unknown;
    messages?: unknown;
    hasMore?: unknown;
    pagination?: { has_more?: unknown } | null;
  };
  const messages = Array.isArray(obj.data)
    ? (obj.data as PersistedMessage[])
    : Array.isArray(obj.messages)
      ? (obj.messages as PersistedMessage[])
      : null;
  if (!messages) return null;
  const rawHasMore = obj.pagination?.has_more ?? obj.hasMore;
  return { messages, hasMore: rawHasMore === true };
}

export function errorText(err: unknown, fallback: string): string {
  const text = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
  return text.trim() || fallback;
}

export const changesApi: ChangesApi = {
  async loadChanges(agentId, cwd) {
    if (!hasBackendRuntime()) return failedChanges('error', NO_BACKEND);
    try {
      return await invokeCommand<SessionChanges>('get_session_changes', { agentId, cwd });
    } catch (err) {
      return failedChanges('error', errorText(err, 'Something went wrong while asking git for the changes.'));
    }
  },

  async loadDiff(agentId, root, file) {
    const failed = (reason: string): ChangeDiff => ({
      status: 'error',
      path: file.path,
      diff: null,
      reason,
    });
    if (!hasBackendRuntime()) return failed(NO_BACKEND);
    try {
      return await invokeCommand<ChangeDiff>('get_session_change_diff', {
        agentId,
        root,
        path: file.path,
        oldPath: file.oldPath,
        untracked: file.kind === 'untracked',
      });
    } catch (err) {
      return failed(errorText(err, 'This diff could not be read.'));
    }
  },

  async loadSessionMessages(agentId, sessionId, options) {
    if (!hasBackendRuntime()) return { messages: [], hasMore: false, nextCursor: null };
    const raw = await getSessionMessages(
      agentId,
      sessionId,
      SESSION_MESSAGES_PAGE_LIMIT,
      undefined,
      options?.beforeCursor ?? null,
    );
    return parseSessionMessagesPage(raw);
  },

  async loadSessionChangeMessages(agentId, sessionId, options) {
    if (!hasBackendRuntime()) return null;
    const raw = await getSessionChangeMessages(
      agentId,
      sessionId,
      options?.beforeCursor ?? null,
      options?.limit,
    );
    return parseSessionChangeMessages(raw);
  },

  async loadNote(projectId) {
    if (!hasBackendRuntime()) throw new Error(NO_BACKEND);
    return invokeCommand<string>('get_project_note', { projectId });
  },

  async saveNote(projectId, text) {
    if (!hasBackendRuntime()) throw new Error(NO_BACKEND);
    await invokeCommand<null>('save_project_note', { projectId, text });
  },
};
