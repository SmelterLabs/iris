// @vitest-environment jsdom
/** Unit tests for single-pass text indexing, mark wrapping, line placement, and cleanup. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearCommentMarks,
  indexText,
  markText,
  placeAfterBlock,
  placeAfterLine,
  selectedText,
} from './commentAnchors';

function makeEl(html: string): HTMLElement {
  const el = document.createElement('div');
  el.innerHTML = html;
  document.body.append(el);
  return el;
}

afterEach(() => {
  document.body.innerHTML = '';
  window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
});

describe('indexText', () => {
  it('tracks block boundaries, skips controls/media/mermaid, and avoids per-node closest() walks', () => {
    const root = makeEl(
      [
        '<h1>Title</h1>',
        '<p>Hello <strong>bold</strong> <code>code</code> tail.</p>',
        '<table><tr><td>Cell A</td><td>Cell B</td></tr></table>',
        '<ul><li>One</li><li>Two</li></ul>',
        '<blockquote><p>Quoted</p></blockquote>',
        '<div data-comment-card>Ignored card</div>',
        '<button>Copy</button>',
        '<svg><text>SVG</text></svg>',
        '<div class="iris-code-header">ts</div>',
        '<div class="iris-media-slot">img</div>',
        '<div class="iris-artifact-diagram">diag</div>',
        '<div class="iris-code-block"><pre><code class="language-mermaid">graph TD; A--&gt;B;</code></pre></div>',
        '<div class="iris-code-block"><pre><code class="language-ts">const x = 1;</code></pre></div>',
        ...Array.from({ length: 120 }, (_, i) => `<p>Row <span>${i}</span></p>`),
      ].join(''),
    );

    const closestSpy = vi.spyOn(Element.prototype, 'closest');
    const walkerSpy = vi.spyOn(document, 'createTreeWalker');
    const indexed = indexText(root);

    // Count-based win guard: only one root.closest(BLOCK) call regardless of DOM size.
    expect(closestSpy).toHaveBeenCalledTimes(1);
    expect(walkerSpy).toHaveBeenCalledTimes(0);

    expect(indexed.text).toContain('Title\nHello bold code tail.\nCell A\nCell B\nOne\nTwo\nQuoted');
    expect(indexed.text).toContain('const x = 1;');
    expect(indexed.text).not.toContain('Ignored card');
    expect(indexed.text).not.toContain('Copy');
    expect(indexed.text).not.toContain('SVG');
    expect(indexed.text).not.toContain('graph TD');
    expect(indexed.text).not.toContain('diag');
  });

  it('computes accurate selection anchors even across existing marks', () => {
    const root = makeEl('<p>Alpha <strong>beta gamma</strong> delta</p>');
    const idx = indexText(root);
    const bStart = idx.text.indexOf('beta');
    markText(root, bStart, bStart + 4, idx);

    const markTextNode = root.querySelector('mark')!.firstChild as Text;
    const deltaNode = root.querySelector('p')!.lastChild as Text;
    window.getSelection()!.setBaseAndExtent(markTextNode, 0, deltaNode, deltaNode.data.length);
    const anchor = selectedText(root, window.getSelection());
    expect(anchor).toEqual({
      kind: 'text',
      quote: 'beta gamma delta',
      start: 6,
      before: 'Alpha ',
      after: '',
    });
  });
});

describe('single-pass markText and placeAfterLine', () => {
  it('handles adjacent, overlapping, nested, and identical ranges in the same text node using one index', () => {
    const root = makeEl('<p>abcdefghij one two three four same</p>');
    const originalText = root.textContent!;
    const idx = indexText(root);

    // Adjacent in same text node
    const m1 = markText(root, 0, 5, idx); // abcde
    const m2 = markText(root, 5, 10, idx); // fghij
    // Overlapping
    const ov1Start = idx.text.indexOf('one two three');
    const ov2Start = idx.text.indexOf('two three four');
    const m3 = markText(root, ov1Start, ov1Start + 'one two three'.length, idx);
    const m4 = markText(root, ov2Start, ov2Start + 'two three four'.length, idx);
    // Nested inside overlap
    const nestStart = idx.text.indexOf('three');
    const m5 = markText(root, nestStart, nestStart + 'three'.length, idx);
    // Identical range twice
    const sameStart = idx.text.indexOf('same');
    const m6 = markText(root, sameStart, sameStart + 4, idx);
    const m7 = markText(root, sameStart, sameStart + 4, idx);

    expect([m1, m2, m3, m4, m5, m6, m7].every(Boolean)).toBe(true);
    expect(root.textContent).toBe(originalText);
    expect(indexText(root).text).toBe(originalText);
    expect([...root.querySelectorAll('mark[data-comment-mark]')].map((m) => m.textContent)).toEqual([
      'abcde',
      'fghij',
      'one two three',
      'two three',
      'three',
      ' four',
      'same',
      'same',
    ]);

    clearCommentMarks(root);
    expect(root.querySelectorAll('mark')).toHaveLength(0);
    expect(root.textContent).toBe(originalText);
    // Split text nodes are merged back into a single text child.
    expect(root.querySelector('p')!.childNodes).toHaveLength(1);
  });

  it('wraps quotes spanning multiple inline elements and places cards in ascending order', () => {
    const root = makeEl('<p>Start <strong>bold <code>mid</code></strong> <span>end</span> tail.</p>');
    const idx = indexText(root);
    const s1 = idx.text.indexOf('Start');
    const e1 = idx.text.indexOf('end') + 3;
    const s2 = idx.text.indexOf('tail');
    const e2 = s2 + 4;

    const m1 = markText(root, s1, e1, idx)!;
    const c1 = document.createElement('div');
    c1.dataset.commentCard = '';
    c1.textContent = 'first';
    placeAfterBlock(root, m1, c1);

    const m2 = markText(root, s2, e2, idx)!;
    const c2 = document.createElement('div');
    c2.dataset.commentCard = '';
    c2.textContent = 'second';
    placeAfterBlock(root, m2, c2);

    expect([...root.querySelectorAll('mark')].map((m) => m.textContent)).toEqual([
      'Start ',
      'bold ',
      'mid',
      'end',
      'tail',
    ]);
    expect([...root.querySelectorAll('[data-comment-card]')].map((c) => c.textContent)).toEqual(['first', 'second']);
  });

  it('places multiple source comments across shared text nodes and lines using one index', () => {
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.innerHTML =
      '<span class="hljs-keyword">const</span> a = 1; // one\n' +
      'plain line two words\n' +
      'last line without newline';
    pre.append(code);
    document.body.append(pre);
    const original = code.textContent!;
    const idx = indexText(code);

    const card = (label: string) => {
      const el = document.createElement('div');
      el.dataset.commentCard = '';
      el.textContent = label;
      return el;
    };

    // Two comments on line 1 (ascending order must hold)
    const p1a = idx.text.indexOf('const');
    markText(code, p1a, p1a + 5, idx);
    const l1a = placeAfterLine(code, p1a + 5, card('c1a'), idx);

    const p1b = idx.text.indexOf('one');
    markText(code, p1b, p1b + 3, idx);
    const l1b = placeAfterLine(code, p1b + 3, card('c1b'), idx);

    // Line 2 lives in the same text node that line 1's placeAfterLine just split!
    const p2 = idx.text.indexOf('two words');
    markText(code, p2, p2 + 9, idx);
    const l2 = placeAfterLine(code, p2 + 9, card('c2'), idx);

    // Last line with no trailing newline
    const p3 = idx.text.indexOf('without newline');
    markText(code, p3, p3 + 15, idx);
    const l3 = placeAfterLine(code, p3 + 15, card('c3'), idx);

    expect([l1a, l1b, l2, l3]).toEqual([1, 1, 2, 3]);
    expect([...code.querySelectorAll('mark')].map((m) => m.textContent)).toEqual([
      'const',
      'one',
      'two words',
      'without newline',
    ]);
    expect([...code.querySelectorAll('[data-comment-card]')].map((c) => c.textContent)).toEqual([
      'c1a',
      'c1b',
      'c2',
      'c3',
    ]);

    const normalizeSpy = vi.spyOn(Node.prototype, 'normalize');
    clearCommentMarks(code);
    expect(normalizeSpy).toHaveBeenCalledTimes(0);
    expect(code.querySelectorAll('mark, [data-comment-card]')).toHaveLength(0);
    expect(code.textContent).toBe(original);
    expect(indexText(code).text).toBe(original);
  });

  it('is a no-op in clearCommentMarks when nothing is marked', () => {
    const root = makeEl('<p>clean</p>');
    const normalizeSpy = vi.spyOn(Node.prototype, 'normalize');
    clearCommentMarks(root);
    expect(normalizeSpy).toHaveBeenCalledTimes(0);
  });
});
