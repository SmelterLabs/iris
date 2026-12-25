// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { rangesOf } from './findInPage';

function page(html: string): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = html;
  return root;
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
