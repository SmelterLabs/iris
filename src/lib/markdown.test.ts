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

  it('renders remote HTTP media directives as clickable image, audio, or video elements', () => {
    expect(renderMarkdown('MEDIA:https://example.com/a.png')).toContain('data-media-preview-url="https://example.com/a.png"');
    expect(renderMarkdown('MEDIA:https://example.com/voice.mp3')).toContain('<audio controls');
    expect(renderMarkdown('MEDIA:https://example.com/clip.mp4')).toContain('<video controls');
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
      '<code>&lt;b&gt;&amp;&quot;x&quot;&lt;/b&gt;</code>',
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
});
