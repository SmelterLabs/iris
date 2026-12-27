// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { rangesOf } from './findInPage';
import { squash } from './messageSearch';

function page(html: string): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = html;
  return root;
}

/** Reference char-by-char oracle matching the original `rangesOf` algorithm. */
function oracleRangesOf(root: HTMLElement, phrase: string): Range[] {
  const needle = squash(phrase);
  if (!needle) return [];
  let text = '';
  const at: { node: Text; offset: number }[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    for (let offset = 0; offset < node.data.length; offset += 1) {
      const char = squash(node.data[offset]);
      for (const part of char) {
        text += part;
        for (let unit = 0; unit < part.length; unit += 1) at.push({ node, offset });
      }
    }
  }
  const ranges: Range[] = [];
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + needle.length)) {
    const range = document.createRange();
    const [start, end] = [at[i], at[i + needle.length - 1]];
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset + 1);
    ranges.push(range);
  }
  return ranges;
}

function assertRangesParity(root: HTMLElement, phrase: string): Range[] {
  const actual = rangesOf(root, phrase);
  const expected = oracleRangesOf(root, phrase);
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < expected.length; i += 1) {
    expect(actual[i].startContainer).toBe(expected[i].startContainer);
    expect(actual[i].startOffset).toBe(expected[i].startOffset);
    expect(actual[i].endContainer).toBe(expected[i].endContainer);
    expect(actual[i].endOffset).toBe(expected[i].endOffset);
    expect(actual[i].toString()).toBe(expected[i].toString());
  }
  return actual;
}

it('finds words that run across elements and line breaks', () => {
  const root = page('<p>A <strong>White</strong>\n  flash, then a white <em>fl</em>ash.</p>');
  expect(rangesOf(root, 'white flash').map((r) => r.toString().replace(/\s+/g, ' '))).toEqual([
    'White flash',
    'white flash',
  ]);
});

it('stays on the right letters after one with a longer lower-case form', () => {
  expect(rangesOf(page('İİ flash'), 'flash').map(String)).toEqual(['flash']);
});

it('finds nothing for nothing', () => {
  expect(rangesOf(page('text'), ' ')).toEqual([]);
});

describe('rangesOf parity and edge cases', () => {
  it('matches exact Range endpoints across multi-node, whitespace, Unicode, emoji, and expanding case cases', () => {
    const cases: Array<[string, string]> = [
      ['<p>A <strong>White</strong>\n  flash, then a white <em>fl</em>ash.</p>', 'white flash'],
      ['  \t\n\r\f\v  leading   and   trailing  \u00a0\u2003  ', 'leading and trailing'],
      ['<p>a   <span>   </span>  <b>  </b>  b</p>', 'ab'],
      ['<p><span></span><span>foo</span><span></span><span>bar</span></p>', 'foobar'],
      ['aaaaaaa', 'aa'],
      ['İİ flash', 'flash'],
      ['İİ flash', 'İ'],
      ['İİ flash', 'i'],
      ['İİ flash', '\u0307'],
      ['<p>İ<b>İ</b>  İ  flash  İ  flash</p>', 'flash'],
      ['<p>Straße <span>ß</span> and CAFÉ naïve</p>', 'straße ß and café'],
      ['<p>Launch 🚀 <b>to 🌍</b> and <em>🎉</em> 🚀</p>', '🚀 to 🌍'],
      ['<p>Family 👨‍👩‍👧‍👦 test 👨‍👩‍👧‍👦 end</p>', '👨‍👩‍👧‍👦 test'],
      ['<p>One\u00a0two\u1680three\u2000four\u200afive\u2028six\u2029seven\u202feight\u205fnine\u3000ten\ufeffend</p>', 'onetwothreefourfivesixseveneightninetenend'],
      ['', 'anything'],
      ['   \n\t  ', 'a'],
      ['short', 'longer than text'],
      ['no hits here', 'absent'],
    ];
    for (const [html, phrase] of cases) {
      assertRangesParity(page(html), phrase);
    }
  });

  it('skips every BMP code unit matched by /\\s/ with exact offset alignment', () => {
    const spaces: string[] = [];
    for (let code = 0; code <= 0xffff; code += 1) {
      const ch = String.fromCharCode(code);
      if (/\s/.test(ch)) spaces.push(ch);
    }
    const root = page('');
    root.appendChild(document.createTextNode(`${spaces.join('')}MATCH${spaces.join('')}END`));
    const hits = assertRangesParity(root, 'matchend');
    expect(hits).toHaveLength(1);
    expect(hits[0].startOffset).toBe(spaces.length);
    expect(hits[0].endOffset).toBe(spaces.length * 2 + 8);
  });

  it('matches across multiple hits inside one large Text node without per-character regex calls', () => {
    const root = page('');
    for (let i = 0; i < 3; i += 1) {
      const p = document.createElement('p');
      p.textContent = `${'alpha beta gamma '.repeat(120)}NEEDLE_${i} ${'delta '.repeat(50)}`;
      root.appendChild(p);
    }
    const replaceSpy = vi.spyOn(String.prototype, 'replace');
    try {
      const hits = rangesOf(root, 'needle_1');
      expect(hits).toHaveLength(1);
      expect(hits[0].toString()).toBe('NEEDLE_1');
      // 1 call for phrase + 1 call per Text node (3), never per character (~7,000+).
      expect(replaceSpy.mock.calls.length).toBeLessThanOrEqual(10);
    } finally {
      replaceSpy.mockRestore();
    }
  });
});
