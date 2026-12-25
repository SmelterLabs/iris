import { describe, expect, it, vi } from 'vitest';
import { readWholeTranscript } from './sessionTranscript';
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
});
