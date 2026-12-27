import { describe, expect, it, vi } from 'vitest';
import { EXPORT_FALLBACK_PAGE_LIMIT, readWholeTranscript } from './sessionTranscript';
import type { PersistedMessage } from './types';

const rows = (from: number, to: number): PersistedMessage[] =>
  Array.from({ length: to - from + 1 }, (_, i) => ({ id: from + i, role: 'user', content: `m${from + i}` }));

describe('readWholeTranscript', () => {
  it('follows the cursor past an empty page and leaves out rows two pages share', async () => {
    const pages: Record<string, unknown> = {
      newest: { messages: rows(5, 6), pagination: { has_more: true, next_cursor: 'a' } },
      a: { messages: [], pagination: { has_more: true, next_cursor: 'b' } },
      b: { data: rows(1, 5), pagination: { has_more: false, next_cursor: null } },
    };
    const progress = vi.fn();
    const all = await readWholeTranscript(async (cursor) => pages[cursor ?? 'newest'], progress);
    expect(all.map((m) => m.id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(progress.mock.calls.map(([n]) => n)).toEqual([2, 2, 6]);
  });

  it('keeps every row without an id', async () => {
    const row = { role: 'tool', content: 'ok' };
    expect(await readWholeTranscript(async () => ({ data: [row, row] }))).toHaveLength(2);
  });

  it.each([
    ['more messages but no cursor', { data: rows(1, 200), pagination: { has_more: true, next_cursor: null } }],
    ['a cursor that never moves', { data: rows(1, 200), pagination: { has_more: true, next_cursor: 'a' } }],
    ['a full page and no word on paging', { data: rows(1, 200) }],
  ])('rejects on %s', async (_name, answer) => {
    await expect(readWholeTranscript(async () => answer)).rejects.toThrow(/older messages/);
  });

  it('takes an answer that ignored the limit as the whole chat', async () => {
    expect(await readWholeTranscript(async () => rows(1, 500))).toHaveLength(500);
  });

  it('uses single-query loadWhole in 1 call and skips paged loadPage entirely', async () => {
    const loadPage = vi.fn();
    const progress = vi.fn();
    const expected = rows(1, 650);
    const loadWhole = vi.fn(async () => ({
      bridge: { version: 1 },
      object: 'list',
      session_id: 'sess-1',
      data: expected,
      pagination: { limit: null, offset: 0, order: 'oldest', returned: 650, has_more: false, next_cursor: null },
    }));

    const all = await readWholeTranscript(loadPage, progress, {
      loadWhole,
      pageLimit: EXPORT_FALLBACK_PAGE_LIMIT,
    });

    expect(all).toEqual(expected);
    expect(loadWhole).toHaveBeenCalledTimes(1);
    expect(loadPage).toHaveBeenCalledTimes(0);
    expect(progress.mock.calls.map(([n]) => n)).toEqual([650]);
  });

  it('dedupes ids while keeping id-less rows on single-query loadWhole', async () => {
    const idless = { role: 'tool', content: 'out' };
    const loadPage = vi.fn();
    const all = await readWholeTranscript(loadPage, undefined, {
      loadWhole: async () => ({
        data: [{ id: 1, role: 'user', content: 'a' }, idless, { id: 1, role: 'user', content: 'a' }, idless],
        pagination: { has_more: false, next_cursor: null },
      }),
    });
    expect(all).toHaveLength(3);
    expect(loadPage).not.toHaveBeenCalled();
  });

  it('falls back transparently to paged loadPage when loadWhole returns null (bridge absent)', async () => {
    const allRows = rows(1, 1200);
    const loadWhole = vi.fn(async () => null);
    const loadPage = vi.fn(async (cursor: string | null) => {
      const end = cursor ? Number(cursor) : allRows.length;
      const start = Math.max(0, end - EXPORT_FALLBACK_PAGE_LIMIT);
      return {
        data: allRows.slice(start, end),
        pagination: { has_more: start > 0, next_cursor: start > 0 ? String(start) : null },
      };
    });

    const exported = await readWholeTranscript(loadPage, undefined, {
      loadWhole,
      pageLimit: EXPORT_FALLBACK_PAGE_LIMIT,
    });

    expect(exported).toEqual(allRows);
    expect(loadWhole).toHaveBeenCalledTimes(1);
    expect(loadPage).toHaveBeenCalledTimes(3);
  });

  it('falls back to loadPage if loadWhole unexpectedly reports has_more', async () => {
    const loadPage = vi.fn(async () => ({
      data: rows(1, 3),
      pagination: { has_more: false, next_cursor: null },
    }));
    const exported = await readWholeTranscript(loadPage, undefined, {
      loadWhole: async () => ({ data: rows(2, 3), pagination: { has_more: true, next_cursor: '2' } }),
    });
    expect(exported.map((m) => m.id)).toEqual([1, 2, 3]);
    expect(loadPage).toHaveBeenCalledTimes(1);
  });

  it('propagates errors from loadWhole (404 unknown session or dropped connection) without paging', async () => {
    const loadPage = vi.fn();
    await expect(
      readWholeTranscript(loadPage, undefined, {
        loadWhole: async () => {
          throw new Error('gateway returned HTTP 404: Session not found: missing');
        },
      }),
    ).rejects.toThrow(/Session not found/);
    expect(loadPage).not.toHaveBeenCalled();
  });

  it('guards full unpaginated 500-row fallback pages against silent truncation', async () => {
    await expect(
      readWholeTranscript(async () => ({ data: rows(1, EXPORT_FALLBACK_PAGE_LIMIT) }), undefined, {
        pageLimit: EXPORT_FALLBACK_PAGE_LIMIT,
      }),
    ).rejects.toThrow(/older messages/);
  });
});
