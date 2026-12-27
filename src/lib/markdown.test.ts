// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { renderMarkdown, StreamingTable, type StreamingTableView } from './markdown';
import * as replyHtml from './replyHtml';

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
});

function assembleTable(view: StreamingTableView): string {
  return `${view.prefixHtml}<div class="iris-table-wrap"><table><thead>${view.headRowHtml}</thead><tbody>${view.completedRows.join('')}${view.pendingRowHtml}</tbody></table></div>`;
}

describe('StreamingTable', () => {
  it('matches renderMarkdown byte-for-byte across GFM alignments, escaped pipes, code pipes, ragged cells, CRLF, and partial rows', () => {
    const stream = new StreamingTable();
    const deltas = [
      '### Summary\r\n\r\nIntro text with `src/lib/artifacts.ts:8`.\r\n\r\n',
      '| Left | Center | Right | Plain |\r\n',
      '| :--- | :---: | ---: | --- |\r\n',
      '| a \| b | `c\|d` | **bold** | [Docs](https://example.com) |\r\n',
      '| `e|f` | only two',
      ' cells |\r\n',
      '| 1 | 2 | 3 | 4 | extra5 | extra6 |\r\n',
      '| solo |\r\n',
      '| partial\|pipe | *italic*',
      ' end | `src/app.ts` | ok |\x0d',
      '\n',
    ];
    let text = '';
    let latchedCount = 0;
    for (const delta of deltas) {
      text += delta;
      const view = stream.update(text);
      if (view) {
        latchedCount += 1;
        expect(assembleTable(view)).toBe(renderMarkdown(text, { cache: false }));
      }
    }
    expect(latchedCount).toBe(8);

    // Splitting a CRLF right before the first latch still latches once \n arrives.
    const splitCrStream = new StreamingTable();
    const cr = '\x0d';
    const partialCr = `| A | B |${cr}\n| --- | --- |${cr}\n| 1 | 2 |${cr}`;
    expect(splitCrStream.update(partialCr)).toBeNull();
    const splitCrView = splitCrStream.update(`${partialCr}\n`);
    expect(splitCrView).not.toBeNull();
    expect(assembleTable(splitCrView!)).toBe(renderMarkdown(`${partialCr}\n`, { cache: false }));
  });

  it('sanitizes XSS payloads and remote media inside incremental rows identically to renderMarkdown', () => {
    const stream = new StreamingTable();
    const steps = [
      '| Col | Aligned |\n| --- | :---: |\n| safe | ok |\n',
      '| <img src=x onerror=xss(1)> | [bad](javascript:xss(1)) |\n',
      '| <script>xss(1)</script><div style="position:fixed;color:red">hi</div> | <span data-iris-slot="0" class="iris-code-block">spoof</span> |\n',
      '| <sup><sup><sup><sup>high</sup></sup></sup></sup> | ![pic](https://example.com/a.png) |\n',
    ];
    let text = '';
    for (const step of steps) {
      text += step;
      const view = stream.update(text);
      expect(view).not.toBeNull();
      const html = assembleTable(view!);
      expect(html).toBe(renderMarkdown(text, { cache: false }));
      expect(html).not.toContain('onerror');
      expect(html).not.toContain('<script');
      expect(html).not.toContain('javascript:');
      expect(html).not.toContain('position:fixed');
      expect(html).not.toContain('iris-code-block');
      expect(html).not.toContain('data-iris-slot');
    }
  });

  it('fails closed on table close, interrupting blocks, non-append edits, link definitions, raw prefix HTML, and breakout HTML', () => {
    const closeCases = [
      '\n',
      '   \n',
      '# Heading\n',
      '- list item\n',
      '```ts\nconst a = 1;\n```\n',
      '> blockquote\n',
      '---\n',
      '    indented code\n',
      '<div>raw block</div>\n',
      '[ref]: https://example.com\n',
      '[^1]: footnote def\n',
      '| </table><p>escaped</p> | b |\n',
      '| </tr><tr><td>injected</td> | b |\n',
    ];
    const base = '| A | B |\n| --- | --- |\n| 1 | 2 |\n';
    for (const closer of closeCases) {
      const stream = new StreamingTable();
      expect(stream.update(base), closer).not.toBeNull();
      expect(stream.update(base + closer), closer).toBeNull();
    }

    // Non-append prefix rewrite fails closed.
    const editStream = new StreamingTable();
    expect(editStream.update(base)).not.toBeNull();
    expect(editStream.update('Edited\n\n' + base)).toBeNull();

    // Link definition in prefix prevents latching.
    const defStream = new StreamingTable();
    expect(defStream.update('[ref]: https://example.com\n\n' + base)).toBeNull();

    // Raw HTML in prefix prevents latching.
    const htmlPrefixStream = new StreamingTable();
    expect(htmlPrefixStream.update('<div style="color:red">open\n\n' + base)).toBeNull();

    // Table inside a fenced code block never latches.
    const fencedStream = new StreamingTable();
    const fenced = '```markdown\n' + base;
    expect(fencedStream.update(fenced)).toBeNull();
    expect(fencedStream.update(fenced + '| 3 | 4 |\n')).toBeNull();
  });

  it('handles multiple tables separated by prose and code blocks with exact HTML parity', () => {
    const stream = new StreamingTable();
    let text = '| A | B |\n| --- | --- |\n| 1 | 2 |\n';
    const first = stream.update(text);
    expect(first).not.toBeNull();
    const firstId = first!.id;

    text += '| 3 | 4 |\n';
    const firstNext = stream.update(text);
    expect(firstNext?.id).toBe(firstId);
    expect(assembleTable(firstNext!)).toBe(renderMarkdown(text, { cache: false }));

    // Closing table 1 fails closed cleanly.
    text += '\nBetween tables.\n\n```js\nconst x = 1;\n```\n\n';
    expect(stream.update(text)).toBeNull();

    // Second table latches with a new id and includes table 1 + code in prefixHtml.
    text += '| X | Y |\n| :--- | ---: |\n| p | q |\n';
    const second = stream.update(text);
    expect(second).not.toBeNull();
    expect(second!.id).toBeGreaterThan(firstId);
    expect(assembleTable(second!)).toBe(renderMarkdown(text, { cache: false }));

    text += '| r | s |\n';
    const secondNext = stream.update(text);
    expect(secondNext?.id).toBe(second!.id);
    expect(assembleTable(secondNext!)).toBe(renderMarkdown(text, { cache: false }));
  });

  it('sanitizes O(N) HTML bytes instead of O(N^2) while streaming tables and adds zero sanitizer calls for non-table replies', () => {
    const header = '| ' + Array.from({ length: 8 }, (_, i) => `Col_${i}`).join(' | ') + ' |\n';
    const sep = '| ' + Array.from({ length: 8 }, () => '---').join(' | ') + ' |\n';
    const rows = Array.from(
      { length: 100 },
      (_, r) => `| \`row_${r}\` | **Item ${r}** | ${r}.0 ms | ${r}% | mod_${r}/file.ts | PASS | sha_${r} | Note ${r} |\n`,
    );

    const spy = vi.spyOn(replyHtml, 'sanitizeReplyHtml');
    try {
      // Baseline O(N^2): full renderMarkdown per row.
      let baselineBytes = 0;
      let md = header + sep;
      for (const row of rows) {
        md += row;
        renderMarkdown(md, { cache: false });
      }
      for (const [html] of spy.mock.calls) baselineBytes += html.length;
      spy.mockClear();

      // Incremental O(N): StreamingTable per row.
      const stream = new StreamingTable();
      let incBytes = 0;
      let incMd = header + sep;
      let lastView: StreamingTableView | null = null;
      for (const row of rows) {
        incMd += row;
        lastView = stream.update(incMd);
      }
      for (const [html] of spy.mock.calls) incBytes += html.length;
      expect(lastView).not.toBeNull();
      expect(assembleTable(lastView!)).toBe(renderMarkdown(incMd, { cache: false }));
      // 100 rows: O(N^2) sanitizes ~50x more bytes than O(N) incremental rows.
      expect(baselineBytes / incBytes).toBeGreaterThan(20);

      // Normal non-table reply: 20 paragraphs produce zero StreamingTable sanitizer calls.
      spy.mockClear();
      const proseStream = new StreamingTable();
      let prose = '';
      for (let p = 0; p < 20; p++) {
        prose += `Paragraph ${p} with **formatting** and a sentence.\n\n`;
        expect(proseStream.update(prose)).toBeNull();
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
