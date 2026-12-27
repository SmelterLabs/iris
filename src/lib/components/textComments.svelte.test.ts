// @vitest-environment jsdom
/** Mounted TextComments tests: 0-comment bypass, single-pass indexing, edge cases, and transitions. */
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as commentAnchors from '../commentAnchors';
import { type FileComment, type TextAnchor } from '../fileComments';
import TextComments from './TextComments.svelte';

let mounted: Record<string, unknown> | null = null;
const resizeTriggers: (() => void)[] = [];

class FakeResizeObserver {
  constructor(cb: ResizeObserverCallback) {
    resizeTriggers.push(() => cb([], this as unknown as ResizeObserver));
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

function anchorFor(text: string, quote: string, from = 0): TextAnchor {
  const start = text.indexOf(quote, from);
  if (start < 0) throw new Error(`Quote not found: ${quote}`);
  const end = start + quote.length;
  return {
    kind: 'text',
    quote,
    start,
    before: text.slice(Math.max(0, start - 32), start),
    after: text.slice(end, end + 32),
  };
}

function makeComment(id: string, anchor: TextAnchor, body = `Note ${id}`): FileComment {
  return { id, anchor, body, draft: null, version: 'v1' };
}

async function settle() {
  flushSync();
  await tick();
  await Promise.resolve();
  await Promise.resolve();
  flushSync();
}

afterEach(() => {
  if (mounted) void unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('TextComments performance and single-pass invariants', () => {
  it('skips indexText and closest() completely when there are 0 comments', async () => {
    const doc = document.createElement('div');
    doc.innerHTML = Array.from({ length: 100 }, (_, i) => `<p>Paragraph <strong>${i}</strong> text</p>`).join('');
    const host = document.createElement('div');
    document.body.append(host, doc);

    const indexSpy = vi.spyOn(commentAnchors, 'indexText');
    const clearSpy = vi.spyOn(commentAnchors, 'clearCommentMarks');
    const closestSpy = vi.spyOn(Element.prototype, 'closest');

    const props = $state({
      root: doc as HTMLElement | null,
      kind: 'document' as const,
      comments: [] as FileComment[],
      version: 'v1',
      onStart: () => 'c-new',
    });
    mounted = mount(TextComments, { target: host, props });
    await settle();

    // Count-based regression guard: 0 comments must do zero DOM walks.
    expect(indexSpy).toHaveBeenCalledTimes(0);
    expect(clearSpy).toHaveBeenCalledTimes(0);
    expect(closestSpy).toHaveBeenCalledTimes(0);

    // Unmounting an unmarked root also avoids clearing.
    void unmount(mounted);
    mounted = null;
    expect(clearSpy).toHaveBeenCalledTimes(0);
  });

  it('runs indexText exactly once for 10 comments in both document and source modes', async () => {
    // Document mode
    {
      const doc = document.createElement('div');
      doc.innerHTML = Array.from({ length: 20 }, (_, i) => `<p>Item <strong>alpha-${i}</strong> tail</p>`).join('');
      const host = document.createElement('div');
      document.body.append(host, doc);
      const whole = commentAnchors.indexText(doc).text;
      const comments = Array.from({ length: 10 }, (_, i) =>
        makeComment(`d-${i}`, anchorFor(whole, `Item alpha-${i * 2}`)),
      );

      const indexSpy = vi.spyOn(commentAnchors, 'indexText');
      const props = $state({
        root: doc,
        kind: 'document' as const,
        comments,
        version: 'v1',
        onStart: () => 'c-new',
      });
      mounted = mount(TextComments, { target: host, props });
      await settle();

      // Count-based regression guard: 1 pass instead of 1 + 10 = 11 passes.
      expect(indexSpy).toHaveBeenCalledTimes(1);
      expect(doc.querySelectorAll('[data-comment-card]')).toHaveLength(10);
      expect(doc.querySelectorAll('mark[data-comment-mark]')).toHaveLength(20);
      void unmount(mounted);
      mounted = null;
      document.body.innerHTML = '';
      vi.restoreAllMocks();
    }

    // Source mode
    {
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.innerHTML = Array.from(
        { length: 20 },
        (_, i) => `<span class="hljs-keyword">const</span> line_${i} = ${i};\n`,
      ).join('');
      pre.append(code);
      const host = document.createElement('div');
      document.body.append(host, pre);
      const whole = commentAnchors.indexText(code).text;
      const comments = Array.from({ length: 10 }, (_, i) =>
        makeComment(`s-${i}`, anchorFor(whole, `const line_${i * 2}`)),
      );
      let gaps: { line: number; height: number }[] = [];

      const indexSpy = vi.spyOn(commentAnchors, 'indexText');
      const props = $state({
        root: code,
        kind: 'source' as const,
        comments,
        version: 'v1',
        onStart: () => 'c-new',
        onGaps: (next: { line: number; height: number }[]) => {
          gaps = next;
        },
      });
      mounted = mount(TextComments, { target: host, props });
      await settle();

      // Count-based regression guard: 1 pass instead of 1 + 2*10 = 21 passes.
      expect(indexSpy).toHaveBeenCalledTimes(1);
      expect(code.querySelectorAll('[data-comment-card]')).toHaveLength(10);
      expect(gaps.map((g) => g.line)).toEqual([1, 3, 5, 7, 9, 11, 13, 15, 17, 19]);
    }
  });
});

describe('TextComments edge cases and lifecycle transitions', () => {
  it('handles overlapping, adjacent, multi-tag, duplicate, and lost comments plus 0 -> N -> 0 transitions', async () => {
    const doc = document.createElement('div');
    doc.innerHTML = [
      '<p>Hello <strong>bold <code>inner</code></strong> abcdefghij duplicate word.</p>',
      '<p>Second duplicate word with overlap one two three four.</p>',
    ].join('');
    const host = document.createElement('div');
    document.body.append(host, doc);
    const whole = commentAnchors.indexText(doc).text;
    const secondDup = whole.indexOf('duplicate word', whole.indexOf('duplicate word') + 1);

    const allComments: FileComment[] = [
      makeComment('c-multi', anchorFor(whole, 'bold inner')),
      makeComment('c-adj1', anchorFor(whole, 'abcde')),
      makeComment('c-adj2', anchorFor(whole, 'fghij')),
      makeComment('c-dup2', anchorFor(whole, 'duplicate word', secondDup)),
      makeComment('c-ov1', anchorFor(whole, 'one two three')),
      makeComment('c-ov2', anchorFor(whole, 'two three four')),
      makeComment('c-lost', { kind: 'text', quote: 'gone forever', start: 0, before: '', after: '' }),
    ];

    const indexSpy = vi.spyOn(commentAnchors, 'indexText');
    const props = $state({
      root: doc,
      kind: 'document' as const,
      comments: [] as FileComment[],
      version: 'v1',
      onStart: () => 'c-new',
    });
    mounted = mount(TextComments, { target: host, props });
    await settle();
    expect(indexSpy).toHaveBeenCalledTimes(0);

    // 0 -> 1
    props.comments = [allComments[0]];
    await settle();
    expect(indexSpy).toHaveBeenCalledTimes(1);
    expect(doc.querySelectorAll('[data-comment-card]')).toHaveLength(1);

    // 1 -> all 7 (6 found + 1 lost)
    props.comments = allComments;
    await settle();
    expect(indexSpy).toHaveBeenCalledTimes(2);
    expect(doc.querySelectorAll('[data-comment-card]')).toHaveLength(6);
    expect(host.querySelectorAll('[data-comments-missing] [data-comment]')).toHaveLength(1);
    // Second duplicate was placed under second paragraph, not first.
    const dupCard = doc.querySelector('[data-comment="c-dup2"]')!.closest('[data-comment-card]')!;
    expect(dupCard.previousElementSibling?.textContent).toContain('Second duplicate word');

    // Delete one overlapping comment
    props.comments = allComments.filter((c) => c.id !== 'c-ov1');
    await settle();
    expect(indexSpy).toHaveBeenCalledTimes(3);
    expect(doc.querySelectorAll('[data-comment-card]')).toHaveLength(5);

    // Delete all remaining -> back to 0 without calling indexText again!
    props.comments = [];
    await settle();
    expect(indexSpy).toHaveBeenCalledTimes(3);
    expect(doc.querySelectorAll('mark[data-comment-mark]')).toHaveLength(0);
    expect(doc.querySelectorAll('[data-comment-card]')).toHaveLength(0);
    expect(host.querySelectorAll('[data-comments-missing] [data-comment]')).toHaveLength(0);
    expect(commentAnchors.indexText(doc).text).toBe(whole);
  });

  it('clears source gutter gaps on N -> 0 and when switching to a new unmarked root', async () => {
    const makeSource = (text: string) => {
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = text;
      pre.append(code);
      document.body.append(pre);
      return code;
    };

    const first = makeSource('alpha\nbeta\ngamma\n');
    const second = makeSource('delta\nepsilon\n');
    const host = document.createElement('div');
    document.body.append(host);
    const gapCalls: { line: number; height: number }[][] = [];
    const whole = commentAnchors.indexText(first).text;

    const indexSpy = vi.spyOn(commentAnchors, 'indexText');
    const props = $state({
      root: first,
      kind: 'source' as const,
      comments: [makeComment('s1', anchorFor(whole, 'beta'))],
      version: 'v1',
      onStart: () => 'c-new',
      onGaps: (next: { line: number; height: number }[]) => gapCalls.push(next),
    });
    mounted = mount(TextComments, { target: host, props });
    await settle();
    expect(indexSpy).toHaveBeenCalledTimes(1);
    expect(gapCalls.at(-1)?.map((g) => g.line)).toEqual([2]);

    // Switch to second root with 0 comments: clears previous root & gaps without indexing second root.
    props.root = second;
    props.comments = [];
    await settle();
    expect(indexSpy).toHaveBeenCalledTimes(1);
    expect(first.querySelectorAll('mark, [data-comment-card]')).toHaveLength(0);
    expect(gapCalls.at(-1)).toEqual([]);
  });

  it('recomputes source gutter gaps when a comment card resizes via ResizeObserver', async () => {
    resizeTriggers.length = 0;
    const origRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    try {
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = 'first line\nsecond line\n';
      pre.append(code);
      const host = document.createElement('div');
      document.body.append(host, pre);
      const whole = commentAnchors.indexText(code).text;
      const gapCalls: { line: number; height: number }[][] = [];
      const props = $state({
        root: code,
        kind: 'source' as const,
        comments: [makeComment('r1', anchorFor(whole, 'first line'))],
        version: 'v1',
        onStart: () => 'c-new',
        onGaps: (next: { line: number; height: number }[]) => gapCalls.push(next),
      });
      mounted = mount(TextComments, { target: host, props });
      await settle();
      const cardEl = code.querySelector<HTMLElement>('[data-comment-card]')!;
      Object.defineProperty(cardEl, 'offsetHeight', { configurable: true, value: 84 });
      for (const trigger of resizeTriggers) trigger();
      expect(gapCalls.at(-1)).toEqual([{ line: 1, height: 84 }]);
    } finally {
      globalThis.ResizeObserver = origRO;
    }
  });
});
