// @vitest-environment jsdom
import hljs from 'highlight.js/lib/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codeBlockText } from './codeBlock';
import {
  MAX_HIGHLIGHT_BLOCK_CHARS,
  MAX_HIGHLIGHT_LINE_CHARS,
  MAX_SYNC_HIGHLIGHT_CHARS,
  highlightPendingCodeElement,
  renderMarkdown,
} from './markdown';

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
    expect(html).toContain('class="iris-code-copy"');
    expect(html).toContain('hljs-keyword');
  });

  it('adds rel=noopener noreferrer on rendered links', () => {
    const html = renderMarkdown('[Docs](https://example.com)');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it('turns Hermes MEDIA: directives and local markdown images into inline media slots', () => {
    const md = [
      '1. Desk Bot',
      '   MEDIA:C:\\demo\\cache\\bot-1.jpg',
      '2. Chart',
      '   ![Metrics](/home/demo/my%20chart.png)',
    ].join('\n');

    const html = renderMarkdown(md);
    expect(html).toContain('class="iris-media-slot"');
    expect(html).toContain('data-media-kind="image"');
    expect(html).toContain(`data-media-path="${encodeURIComponent('C:\\demo\\cache\\bot-1.jpg')}"`);
    expect(html).toContain(`data-media-path="${encodeURIComponent('/home/demo/my chart.png')}"`);
    expect(html).toContain('data-media-alt="Metrics"');
  });

  it('keeps MEDIA: text literal inside fenced code blocks', () => {
    const md = '```text\nMEDIA:C:\\demo\\literal.png\n```';
    const html = renderMarkdown(md);
    expect(html).not.toContain('iris-media-slot');
    expect(html).toContain('MEDIA:C:\\demo\\literal.png');
  });

  it('offers remote media directives as buttons that load them', () => {
    for (const [file, kind] of [['a.png', 'image'], ['voice.mp3', 'audio'], ['clip.mp4', 'video']]) {
      const html = renderMarkdown(`MEDIA:https://example.com/${file}`);
      expect(html).toContain(`Load ${kind} from example.com`);
      expect(html).not.toContain(' src=');
    }
  });

  it('turns links to local files into buttons that open in the Artifacts tab', () => {
    const html = renderMarkdown(
      'See [the guide](docs/guide.md), [the report](/workspace/demo-app/report.pdf) and [the site](https://example.com/guide.md).',
    );
    expect(html).toContain(
      `<span class="iris-artifact-link" data-artifact-path="${encodeURIComponent('docs/guide.md')}"`,
    );
    expect(html).toContain(`data-artifact-path="${encodeURIComponent('/workspace/demo-app/report.pdf')}"`);
    expect(html).toContain('title="Open docs/guide.md in Artifacts"');
    expect(html).toContain('>the guide</span>');
    // A web address stays a link, whatever it ends in.
    expect(html).toContain('href="https://example.com/guide.md"');
    expect(html.match(/data-artifact-path=/g)).toHaveLength(2);
  });

  it('links a file path written as inline code, without its line reference', () => {
    const html = renderMarkdown(
      'Changed `src/lib/artifacts.ts:42` and `C:\\workspace\\demo-app\\notes.md`; run `pnpm run test` and keep `config.json`.',
    );
    expect(html).toContain(
      `data-artifact-path="${encodeURIComponent('src/lib/artifacts.ts')}" title="Open src/lib/artifacts.ts in Artifacts"`,
    );
    expect(html).toContain('<code>src/<wbr>lib/<wbr>artifacts.ts:42</code></span>');
    expect(html).toContain(`data-artifact-path="${encodeURIComponent('C:\\workspace\\demo-app\\notes.md')}"`);
    expect(html).toContain('<code>pnpm run test</code>');
    expect(html).toContain('<code>config.json</code>');
    expect(html.match(/data-artifact-path=/g)).toHaveLength(2);
  });

  it('escapes inline code and keeps paths inside fenced code literal', () => {
    expect(renderMarkdown('`<b>&"x"</b>`')).toContain(
      '<code>&lt;b&gt;&amp;"x"&lt;/b&gt;</code>',
    );
    const fenced = renderMarkdown('```text\nsrc/lib/artifacts.ts\n```');
    expect(fenced).not.toContain('data-artifact-path');
  });

  it('keeps a code-formatted path inside a link as plain code, so the link decides what opens', () => {
    const web = renderMarkdown(
      '[`src/lib/artifacts.ts`](https://example.com/repo/blob/main/src/lib/artifacts.ts)',
      { cache: false },
    );
    expect(web).not.toContain('data-artifact-path');
    expect(web).toContain(
      '<a href="https://example.com/repo/blob/main/src/lib/artifacts.ts" target="_blank" rel="noopener noreferrer"><code>src/lib/artifacts.ts</code></a>',
    );

    const file = renderMarkdown('[`src/app.ts`](/workspace/demo-app/src/app.ts)', { cache: false });
    expect(file.match(/<button/g)).toHaveLength(1);
    expect(file).toContain(
      `data-artifact-path="${encodeURIComponent('/workspace/demo-app/src/app.ts')}" title="Open /workspace/demo-app/src/app.ts in Artifacts"`,
    );
    expect(file).toContain('<code>src/app.ts</code></span>');

    // Code after a link is linked again.
    const after = renderMarkdown('[`a/b.ts`](https://example.com/x) then `src/c.ts`', { cache: false });
    expect(after.match(/data-artifact-path=/g)).toHaveLength(1);
    expect(after).toContain(`data-artifact-path="${encodeURIComponent('src/c.ts')}"`);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('caps syntax highlighting on huge blocks and oversized single lines while escaping HTML safely', () => {
    const spy = vi.spyOn(hljs, 'highlight');
    const xss = `<script>window.__xss=1</script><img src=x onerror="window.__xss=2"> & "q'`;
    const hugeBody = `${xss}\n${'const n: number = 1;\n'.repeat(Math.ceil(MAX_HIGHLIGHT_BLOCK_CHARS / 21) + 5)}`;
    expect(hugeBody.length).toBeGreaterThan(MAX_HIGHLIGHT_BLOCK_CHARS);

    const hugeRoot = document.createElement('div');
    hugeRoot.innerHTML = renderMarkdown('```ts\n' + hugeBody + '```', { cache: false });
    expect(spy).toHaveBeenCalledTimes(0);
    expect(hugeRoot.querySelector('script, img')).toBeNull();
    expect(hugeRoot.querySelector('code[data-hljs-pending]')).toBeNull();
    expect(codeBlockText(hugeRoot.querySelector('.iris-code-block'))).toContain(xss);

    // A single minified line under the total cap still skips highlighting.
    const minified = `{"xss":"${xss}","data":"${'a'.repeat(MAX_HIGHLIGHT_LINE_CHARS + 50)}"}`;
    expect(minified.length).toBeLessThan(MAX_HIGHLIGHT_BLOCK_CHARS);
    const minRoot = document.createElement('div');
    minRoot.innerHTML = renderMarkdown('```json\n' + minified + '\n```', { cache: false });
    expect(spy).toHaveBeenCalledTimes(0);
    expect(minRoot.querySelector('script, img')).toBeNull();
    expect(codeBlockText(minRoot.querySelector('.iris-code-block'))).toBe(minified);
  });

  it('defers highlighting on unclosed streaming fences until closed or settled, without polluting cache', () => {
    const spy = vi.spyOn(hljs, 'highlight');
    const xss = '<script>boom()</script>';
    const unclosedSamples = [
      `\`\`\`ts\nconst s = "${xss}";\nconst a = 1;`,
      `~~~ts\nconst b = 2;`,
      `\`\`\`\`ts\nconst c = 3;\n\`\`\`\nconst d = 4;`,
    ];
    for (const sample of unclosedSamples) {
      const html = renderMarkdown(sample, { streaming: true });
      const root = document.createElement('div');
      root.innerHTML = html;
      expect(root.querySelector('script')).toBeNull();
      expect(root.querySelector('span[class^="hljs-"]')).toBeNull();
      expect(root.querySelector('code[data-hljs-pending]')).toBeNull();
    }
    expect(spy).toHaveBeenCalledTimes(0);

    // A closed fence earlier in a streaming reply still highlights while a trailing unclosed fence defers.
    const mixedHtml = renderMarkdown('```ts\nconst done = 1;\n```\n\n```ts\nconst wip = 2;', { streaming: true });
    expect(spy).toHaveBeenCalledTimes(1);
    const mixedRoot = document.createElement('div');
    mixedRoot.innerHTML = mixedHtml;
    const blocks = mixedRoot.querySelectorAll('.iris-code-block');
    expect(blocks[0]?.querySelector('.hljs-keyword')).not.toBeNull();
    expect(blocks[1]?.querySelector('.hljs-keyword')).toBeNull();

    // Settling an unclosed fence (streaming: false) highlights and does not hit any stale cache.
    const settledHtml = renderMarkdown(unclosedSamples[0]);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(settledHtml).toContain('hljs-keyword');
    const settledRoot = document.createElement('div');
    settledRoot.innerHTML = settledHtml;
    expect(settledRoot.querySelector('script')).toBeNull();
    expect(codeBlockText(settledRoot.querySelector('.iris-code-block'))).toContain(xss);
  });

  it('bounds synchronous highlighting across many code blocks and supports lazy highlighting', () => {
    const spy = vi.spyOn(hljs, 'highlight');
    const blockBody = Array.from({ length: 30 }, (_, i) => `export const v_${i}: number = ${i} * 2 + 1;`).join('\n');
    const md = Array.from({ length: 50 }, (_, i) => `### Block ${i}\n\n\`\`\`ts\n${blockBody}\n\`\`\``).join('\n\n');

    const root = document.createElement('div');
    root.innerHTML = renderMarkdown(md, { cache: false });
    const expectedSync = Math.max(1, Math.floor(MAX_SYNC_HIGHLIGHT_CHARS / blockBody.length));
    expect(spy).toHaveBeenCalledTimes(expectedSync);

    const pending = root.querySelectorAll<HTMLElement>('code[data-hljs-pending="ts"]');
    expect(pending).toHaveLength(50 - expectedSync);

    const target = pending[pending.length - 1];
    const beforeText = codeBlockText(target.closest('.iris-code-block'));
    expect(highlightPendingCodeElement(target)).toBe(true);
    expect(spy).toHaveBeenCalledTimes(expectedSync + 1);
    expect(target.dataset.hljsPending).toBeUndefined();
    expect(target.querySelector('.hljs-keyword')).not.toBeNull();
    expect(codeBlockText(target.closest('.iris-code-block'))).toBe(beforeText);
    // Second call is a no-op.
    expect(highlightPendingCodeElement(target)).toBe(false);
    expect(spy).toHaveBeenCalledTimes(expectedSync + 1);
  });
});
