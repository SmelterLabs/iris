/** Reads the whole stored transcript of a chat for an export, single-query first with paged fallback. */
import { parseSessionMessagesPage, SESSION_MESSAGES_PAGE_LIMIT } from './changesIpc';
import type { PersistedMessage } from './types';

/**
 * Largest page size stock Hermes gateways accept for `/api/sessions/{id}/messages` (`min(limit, 500)`).
 * Used for paged export fallback when the single-query bridge export route is absent.
 */
export const EXPORT_FALLBACK_PAGE_LIMIT = 500;

export interface ReadWholeTranscriptOptions {
  /**
   * Optional single-query whole-transcript loader (e.g. `exportSessionMessages` via
   * `iris-gateway-bridge`). Returning `null` or `undefined` falls back transparently to `loadPage`.
   * Any thrown error propagates immediately.
   */
  loadWhole?: () => Promise<unknown | null | undefined>;
  /** Page size requested by `loadPage` when paging (defaults to `SESSION_MESSAGES_PAGE_LIMIT`). */
  pageLimit?: number;
}

/** Whether an answer without a usable cursor may still have older messages behind it. */
function mayHoldOlder(raw: unknown, returned: number, pageLimit: number): boolean {
  const page = (raw && typeof raw === 'object' ? raw : {}) as {
    hasMore?: unknown;
    pagination?: { has_more?: unknown } | null;
  };
  const hasMore = page.pagination?.has_more ?? page.hasMore;
  if (typeof hasMore === 'boolean') return hasMore;
  // A gateway that says nothing about paging: a page filled to the limit may have been cut.
  return returned === pageLimit || returned === SESSION_MESSAGES_PAGE_LIMIT;
}

function hasMessageArray(raw: unknown): boolean {
  if (Array.isArray(raw)) return true;
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as { data?: unknown; messages?: unknown };
  return Array.isArray(obj.data) || Array.isArray(obj.messages);
}

function dedupeMessages(messages: PersistedMessage[]): PersistedMessage[] {
  const ids = new Set<string | number>();
  const out: PersistedMessage[] = [];
  for (const message of messages) {
    if (message.id != null) {
      if (ids.has(message.id)) continue;
      ids.add(message.id);
    }
    out.push(message);
  }
  return out;
}

/**
 * Every stored message, oldest first. When `options.loadWhole` is provided, tries the single-query
 * export route first and degrades transparently to `loadPage` if it returns `null`/`undefined`
 * (bridge absent or response over single-shot limit). `loadPage` answers with the newest page for
 * `null` and with the page before a cursor otherwise. Rejects when a read fails or the gateway
 * cannot hand over the rest, never resolving to part of a chat.
 */
export async function readWholeTranscript(
  loadPage: (beforeCursor: string | null) => Promise<unknown>,
  onProgress?: (count: number) => void,
  options?: ReadWholeTranscriptOptions,
): Promise<PersistedMessage[]> {
  if (options?.loadWhole) {
    const whole = await options.loadWhole();
    if (whole != null && hasMessageArray(whole)) {
      const parsed = parseSessionMessagesPage(whole);
      if (!parsed.hasMore && !parsed.nextCursor) {
        const deduped = dedupeMessages(parsed.messages);
        onProgress?.(deduped.length);
        return deduped;
      }
    }
  }

  const pageLimit = options?.pageLimit ?? SESSION_MESSAGES_PAGE_LIMIT;
  const pages: PersistedMessage[][] = [];
  const ids = new Set<string | number>();
  const cursors = new Set<string>();
  let count = 0;
  let cursor: string | null = null;
  for (;;) {
    const raw = await loadPage(cursor);
    const page = parseSessionMessagesPage(raw);
    const fresh = page.messages.filter((message) => message.id == null || !ids.has(message.id));
    for (const message of fresh) if (message.id != null) ids.add(message.id);
    pages.push(fresh);
    count += fresh.length;
    onProgress?.(count);
    if (!page.hasMore) {
      if (!page.nextCursor && mayHoldOlder(raw, page.messages.length, pageLimit)) break;
      return pages.reverse().flat();
    }
    if (!page.nextCursor || cursors.has(page.nextCursor)) break;
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  throw new Error('The gateway did not hand over the older messages of this chat.');
}
