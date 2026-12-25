/** Reads the whole stored transcript of a chat, page by page, for an export. */
import { parseSessionMessagesPage, SESSION_MESSAGES_PAGE_LIMIT } from './changesIpc';
import type { PersistedMessage } from './types';

/** Whether an answer without a usable cursor may still have older messages behind it. */
function mayHoldOlder(raw: unknown, returned: number): boolean {
  const page = (raw && typeof raw === 'object' ? raw : {}) as {
    hasMore?: unknown;
    pagination?: { has_more?: unknown } | null;
  };
  const hasMore = page.pagination?.has_more ?? page.hasMore;
  if (typeof hasMore === 'boolean') return hasMore;
  // A gateway that says nothing about paging: a page filled to the limit may have been cut.
  return returned === SESSION_MESSAGES_PAGE_LIMIT;
}

/**
 * Every stored message, oldest first. `loadPage` answers with the newest page for `null` and
 * with the page before a cursor otherwise. Rejects when a page fails or the gateway cannot
 * hand over the rest, never resolving to part of a chat.
 */
export async function readWholeTranscript(
  loadPage: (beforeCursor: string | null) => Promise<unknown>,
  onProgress?: (count: number) => void,
): Promise<PersistedMessage[]> {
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
      if (!page.nextCursor && mayHoldOlder(raw, page.messages.length)) break;
      return pages.reverse().flat();
    }
    if (!page.nextCursor || cursors.has(page.nextCursor)) break;
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  throw new Error('The gateway did not hand over the older messages of this chat.');
}
