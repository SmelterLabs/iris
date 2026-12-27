// @vitest-environment jsdom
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

  it('preserves exact HTML parity for MEDIA: across wrapper combinations, case variants, and constructs', async () => {
    const { splitMarkdownBlocks } = await import('./markdown');
    const sentinel = '\n\nmedia:not-a-path';
    const sentinelHtml = '<p>media:not-a-path</p>\n';

    const upperCases = [
      'MEDIA:/workspace/demo.png',
      '`MEDIA:/workspace/demo.png`',
      '``MEDIA:/workspace/demo.png``',
      'Before MEDIA:/workspace/demo.png after',
      'Before `MEDIA:/workspace/demo.png` after',
      'Before ``MEDIA:/workspace/demo.png`` after',
      "Before 'MEDIA:/workspace/demo.png' after",
      "Before ''MEDIA:/workspace/demo.png'' after",
      'Before "MEDIA:/workspace/demo.png" after',
      'Before ""MEDIA:/workspace/demo.png"" after',
      'Before *MEDIA:/workspace/demo.png* after',
      'Before **MEDIA:/workspace/demo.png** after',
      'Before _MEDIA:/workspace/demo.png_ after',
      'Before __MEDIA:/workspace/demo.png__ after',
      'Before ***MEDIA:/workspace/demo.png*** after',
      'Before *_MEDIA:/workspace/demo.png_* after',
      'Before `"MEDIA:/workspace/demo.png"` after',
      'Literal MEDIA:not-a-path then MEDIA:/workspace/a.png and **MEDIA:/workspace/b.jpg**',
      'See [docs](https://example.com) and <span>tag</span> then MEDIA:/workspace/a.png',
      'Code span `foo MEDIA:/workspace/literal.png` then MEDIA:/workspace/real.png',
      '```text\nMEDIA:/workspace/fenced.png\n```\n\nParagraph MEDIA:/workspace/outside.png',
      '# Heading MEDIA:/workspace/head.png\n\n> Quote MEDIA:/workspace/quote.png\n\n- Item MEDIA:/workspace/item.png',
      '| Col |\n| --- |\n| MEDIA:/workspace/cell.png |',
    ];

    for (const sample of upperCases) {
      const fastHtml = renderMarkdown(sample, { cache: false });
      const fallbackFull = renderMarkdown(`${sample}${sentinel}`, { cache: false });
      expect(fallbackFull.endsWith(sentinelHtml)).toBe(true);
      const fallbackHtml = fallbackFull.slice(0, -sentinelHtml.length);
      expect(fastHtml).toBe(fallbackHtml);
      expect(fastHtml).toContain('class="iris-media-slot"');
    }

    // Fenced code and non-matching code spans stay literal without slots.
    const literalOnly = '```text\nmedia:/workspace/fenced.png\n```\n\nInline `prefix MEDIA:/workspace/code.png`';
    const literalHtml = renderMarkdown(literalOnly, { cache: false });
    expect(literalHtml).not.toContain('iris-media-slot');

    // Mixed-case directives and uppercase+lowercase in the same block both render.
    const mixedCases = [
      'Lower media:/workspace/lower.png here',
      'Title Media:/workspace/title.png here',
      'Mixed **mEdIa:/workspace/mixed.png** here',
      'Both MEDIA:/workspace/upper.png and media:/workspace/lower.png together',
    ];
    for (const sample of mixedCases) {
      const html = renderMarkdown(sample, { cache: false });
      expect(html).toContain('class="iris-media-slot"');
    }
    const bothHtml = renderMarkdown(mixedCases[3], { cache: false });
    expect(bothHtml).toContain(`data-media-path="${encodeURIComponent('/workspace/upper.png')}"`);
    expect(bothHtml).toContain(`data-media-path="${encodeURIComponent('/workspace/lower.png')}"`);

    // Block splitting preserves blocks with no MEDIA:, uppercase MEDIA:, and mixed-case media:.
    const multi = 'First **para**\n\nSecond MEDIA:/workspace/a.png\n\nThird media:/workspace/b.png';
    expect(splitMarkdownBlocks(multi)).toHaveLength(3);

    // Re-entrant calls with different scan tiers do not clobber each other's mode.
    const origExec = RegExp.prototype.exec;
    let reentered = false;
    let innerSplit: string[] = [];
    let innerNoMedia = '';
    RegExp.prototype.exec = function (str: string) {
      if (!reentered && this.source.includes('MEDIA:')) {
        reentered = true;
        innerSplit = splitMarkdownBlocks('Nested media:/workspace/nested.png\n\nTail');
        innerNoMedia = renderMarkdown('Plain **nested** text', { cache: false });
      }
      return origExec.call(this, str);
    };
    let outerHtml = '';
    try {
      outerHtml = renderMarkdown('Outer MEDIA:/workspace/outer.png and **bold**', { cache: false });
    } finally {
      RegExp.prototype.exec = origExec;
    }
    expect(reentered).toBe(true);
    expect(innerSplit).toHaveLength(2);
    expect(innerNoMedia).toContain('<strong>nested</strong>');
    expect(outerHtml).toContain(`data-media-path="${encodeURIComponent('/workspace/outer.png')}"`);
    expect(outerHtml).toContain('<strong>bold</strong>');
  });

  it('avoids O(K) full-tail MEDIA: regex scans on large inline-heavy blocks', async () => {
    const { splitMarkdownBlocks } = await import('./markdown');
    const largeInline = Array.from(
      { length: 400 },
      (_, i) => `See [doc ${i}](https://example.com/item/${i}) with **bold ${i}** and *em ${i}* and \`k_${i}\`.`,
    ).join(' ');
    const withUpperMedia = `${largeInline} MEDIA:/workspace/chart.png`;

    const origExec = RegExp.prototype.exec;
    let startRegexCalls = 0;
    let anyMediaRegexCalls = 0;
    RegExp.prototype.exec = function (str: string) {
      if (this.source.includes('MEDIA:')) {
        anyMediaRegexCalls += 1;
        if (this.source.includes('{0,2}') && !this.source.startsWith('^')) {
          startRegexCalls += 1;
        }
      }
      return origExec.call(this, str);
    };
    try {
      const blocks = splitMarkdownBlocks(largeInline);
      const html = renderMarkdown(largeInline, { cache: false });
      expect(blocks).toHaveLength(1);
      expect(html).toContain('https://example.com/item/399');
      expect(startRegexCalls).toBe(0);
      expect(anyMediaRegexCalls).toBeLessThanOrEqual(4);

      startRegexCalls = 0;
      anyMediaRegexCalls = 0;
      const mediaBlocks = splitMarkdownBlocks(withUpperMedia);
      const mediaHtml = renderMarkdown(withUpperMedia, { cache: false });
      expect(mediaBlocks).toHaveLength(1);
      expect(mediaHtml).toContain(`data-media-path="${encodeURIComponent('/workspace/chart.png')}"`);
      expect(startRegexCalls).toBe(0);
    } finally {
      RegExp.prototype.exec = origExec;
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
});
