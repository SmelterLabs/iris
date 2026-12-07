import { describe, expect, it } from 'vitest';
import { renderMarkdown } from './markdown';

describe('renderMarkdown', () => {
  it('renders GFM tables inside a scrollable wrapper and highlights fenced code blocks', () => {
    const md = [
      '| Name | Value |',
      '| --- | --- |',
      '| Iris | Fast |',
      '',
      '```ts',
      'const x: number = 42;',
      '```',
    ].join('\n');

    const html = renderMarkdown(md);
    expect(html).toContain('iris-table-wrap');
    expect(html).toContain('<td>Iris</td>');
    expect(html).toContain('iris-code-block');
    expect(html).toContain('data-copy-code=');
    expect(html).toContain('hljs-keyword');
  });

  it('adds rel=noopener noreferrer on rendered links', () => {
    const html = renderMarkdown('[Docs](https://example.com)');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });
});
