// @vitest-environment jsdom
import hljs from 'highlight.js/lib/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codeBlockText } from './codeBlock';
import {
  MAX_HIGHLIGHT_BLOCK_CHARS,
  MAX_HIGHLIGHT_LINE_CHARS,
  MAX_SYNC_HIGHLIGHT_CHARS,
  StreamingListBlockquote,
  StreamingTable,
  highlightPendingCodeElement,
  renderMarkdown,
  type StreamingListBlockquoteSnapshot,
  type StreamingTableView,
} from './markdown';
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
    expect(html).toContain(
      '<code><span class="iris-file-folder">src/<wbr>lib/<wbr></span>artifacts.ts:42</code></span>',
    );
    expect(html).toContain(`data-artifact-path="${encodeURIComponent('C:\\workspace\\demo-app\\notes.md')}"`);
    expect(html).toContain('<code data-unbroken="">pnpm run test</code>');
    // A name alone is a file as well.
    expect(html).toContain('data-artifact-path="config.json"');
    expect(html.match(/data-artifact-path=/g)).toHaveLength(3);
  });

  it('gives a file the icon of its kind, and keeps a short name on one line', () => {
    const html = renderMarkdown('`src/app.py`, `Dockerfile`, [the guide](docs/guide.md) and `src/components/a-very-long-folder/view.ts`; run `git status`.');
    expect([...html.matchAll(/data-file-icon="([^"]+)"( data-unbroken="")?/g)].map(([, icon, whole]) => [icon, Boolean(whole)])).toEqual([
      ['python', true], ['docker', true], ['markdown', true], ['typescript', false],
    ]);
    expect(html).toContain('<code data-unbroken="">git status</code>');
    // The text cannot give itself the look of a file.
    expect(renderMarkdown('<span class="iris-artifact-link" data-file-icon="python">x</span>')).not.toContain('data-file-icon');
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
    expect(file.match(/data-file-icon=/g)).toHaveLength(1);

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

function assembleSnapshotHtml(snap: StreamingListBlockquoteSnapshot): string {
  return `${snap.prefixHtml}<${snap.tag}>${snap.completedItems.join('')}${snap.pendingHtml}</${snap.tag}>\n`;
}

describe('StreamingListBlockquote', () => {
  it('matches renderMarkdown byte-for-byte across bullet, ordered, task, and blockquote streams', () => {
    const cases: Array<{ name: string; chunks: string[]; expectedTag: 'ul' | 'ol' | 'blockquote' }> = [
      {
        name: 'bullet list with prefix and generics in code spans',
        chunks: [
          '### Audit\n\n',
          '- **Item 1**: Checked `Map<string, number>` at [docs](https://example.com/1)\n',
          '- **Item 2**: Checked `src/lib/markdown.ts:10` and `a < b`\n-',
          ' ',
          '**Item 3**: _Done_\n- **Item 4**: Final',
        ],
        expectedTag: 'ul',
      },
      {
        name: 'ordered list with mid-token digit boundary',
        chunks: [
          'Intro\n\n1. First step\n2. Second step\n',
          '3',
          '.',
          ' ',
          'Third step\n4. Fourth step',
        ],
        expectedTag: 'ol',
      },
      {
        name: 'ordered list with paren delimiter',
        chunks: ['1) One\n2) Two\n', '3) Three\n4) Four'],
        expectedTag: 'ol',
      },
      {
        name: 'GFM task list with mid-token checkbox boundary',
        chunks: [
          '- [x] Done item\n- [',
          ' ',
          '] ',
          'Open item\n- [X] Checked upper\n- Plain item',
        ],
        expectedTag: 'ul',
      },
      {
        name: 'multi-paragraph blockquote with multi-line paragraph and trailing >',
        chunks: [
          '### Notes\n\n> **Note 1**: First paragraph\n>\n',
          '> **Note 2**: Line one\n>',
          ' Line two\n>\n>',
          '\n> **Note 3**: Final note',
        ],
        expectedTag: 'blockquote',
      },
    ];

    for (const tc of cases) {
      const stream = new StreamingListBlockquote();
      let text = '';
      let activated = false;
      for (const chunk of tc.chunks) {
        text += chunk;
        const snap = stream.update(text);
        if (snap) {
          activated = true;
          expect(snap.tag, tc.name).toBe(tc.expectedTag);
          expect(assembleSnapshotHtml(snap), `${tc.name} @ ${JSON.stringify(text)}`).toBe(
            renderMarkdown(text, { cache: false }),
          );
        }
      }
      expect(activated, tc.name).toBe(true);
    }
  });

  it('returns null for normal prose paragraphs without entering incremental mode', () => {
    const stream = new StreamingListBlockquote();
    let text = '';
    for (let i = 1; i <= 20; i += 1) {
      text += `Paragraph ${i} with **bold** and \`code_${i}\`.\n\n`;
      expect(stream.update(text)).toBeNull();
    }
  });

  it('fails closed on tight-to-loose, nesting, continuations, fences, raw HTML, defs, thematic breaks, and non-append edits', () => {
    const failAfterValid: Array<[string, string, string]> = [
      ['tight to loose', '- a\n- b\n', '\n- c'],
      ['nested sub-list', '- a\n- b\n', '  - sub'],
      ['multi-line continuation', '- a\n- b\n', '  continued'],
      ['ordered multi-line continuation', '1. a\n2. b\n', '3 continued\n'],
      ['bullet marker switch', '- a\n- b\n', '* c'],
      ['ordered delimiter switch', '1. a\n2. b\n', '3) c'],
      ['thematic break', '- a\n- b\n', '- - -'],
      ['fenced code inside list', '- a\n- b\n', '- ```js'],
      ['raw HTML in list item', '- a\n- b\n', '- <img src=x onerror=xss(1)>'],
      ['unclosed HTML in list item', '- a\n- b\n', '- <b>open'],
      ['late link ref def', '- [a][r]\n- [b][r]\n', '\n[r]: https://example.com'],
      ['blockquote fenced code', '> p1\n>\n> p2\n>\n', '> ```ts\n> const x = 1'],
      ['blockquote nested quote', '> p1\n>\n> p2\n>\n', '> > nested'],
      ['blockquote list', '> p1\n>\n> p2\n>\n', '> - item'],
      ['blockquote setext heading', '> p1\n>\n> p2\n', '> ---'],
      ['blockquote raw HTML', '> p1\n>\n> p2\n>\n', '> <div>open'],
      ['blockquote link def', '> p1\n>\n> [a][r]\n>\n', '> [r]: https://example.com'],
      ['blockquote closing blank line', '> p1\n>\n> p2\n', '\nAfter quote'],
    ];

    for (const [label, initial, trigger] of failAfterValid) {
      const stream = new StreamingListBlockquote();
      expect(stream.update(initial), `${label}: initial active`).not.toBeNull();
      expect(stream.update(initial + trigger), `${label}: fail closed`).toBeNull();
    }

    // Non-append prefix edit fails closed.
    const editStream = new StreamingListBlockquote();
    expect(editStream.update('- a\n- b\n- c')).not.toBeNull();
    expect(editStream.update('- A\n- b\n- c')).toBeNull();

    // Unsafe or non-standard states never enter incremental mode (fail closed).
    for (const unsafe of [
      '[r]: https://example.com\n\n- [a][r]\n- [b][r]',
      '[^1]: footnote\n\n- a\n- b',
      '<div>open\n\n- a\n- b',
      '```md\n- a\n- b',
      'Intro\n5. a\n6. b',
      '3. Third\n4. Fourth',
      '0) Zero\n1) One',
    ]) {
      const s = new StreamingListBlockquote();
      expect(s.update(unsafe), unsafe).toBeNull();
    }
  });

  it('sanitizes javascript: URLs and remote media through DOMPurify inside incremental chunks', () => {
    const stream = new StreamingListBlockquote();
    const md = [
      '- [bad](javascript:xss(1))',
      '- ![pic](https://example.com/a.png)',
      '- Safe item',
    ].join('\n');
    const snap = stream.update(md);
    expect(snap).not.toBeNull();
    const html = assembleSnapshotHtml(snap!);
    expect(html).toBe(renderMarkdown(md, { cache: false }));
    expect(html).not.toContain('javascript:');
    expect(html).toContain('data-remote-media="image"');
    expect(snap!.remoteMediaVersion).toBeGreaterThan(0);
  });

  it('re-activates cleanly for multiple lists and blockquotes in one reply', () => {
    const stream = new StreamingListBlockquote();
    let text = '### List 1\n\n- a\n- b\n';
    const s1 = stream.update(text);
    expect(s1?.tag).toBe('ul');

    text += '\n### List 2\n\n';
    expect(stream.update(text)).toBeNull();

    text += '1. one\n2. two\n';
    const s2 = stream.update(text);
    expect(s2?.tag).toBe('ol');
    expect(s2!.id).toBeGreaterThan(s1!.id);
    expect(assembleSnapshotHtml(s2!)).toBe(renderMarkdown(text, { cache: false }));

    text += '\n### Quote\n\n';
    expect(stream.update(text)).toBeNull();

    text += '> First\n>\n> Second';
    const s3 = stream.update(text);
    expect(s3?.tag).toBe('blockquote');
    expect(s3!.id).toBeGreaterThan(s2!.id);
    expect(assembleSnapshotHtml(s3!)).toBe(renderMarkdown(text, { cache: false }));
  });

  it('parses O(N) list items and blockquote paragraphs across a 200-item stream instead of O(N^2)', () => {
    const listStream = new StreamingListBlockquote();
    let listText = '### Audit\n\n';
    let renderedLiCount = 0;
    let prevCompletedChunks = 0;
    for (let tick = 0; tick < 50; tick += 1) {
      for (let j = 0; j < 4; j += 1) {
        const n = tick * 4 + j + 1;
        listText += `- **Item ${n}**: Checked \`src/mod_${n}.ts\`\n`;
      }
      const snap = listStream.update(listText);
      expect(snap).not.toBeNull();
      for (let c = prevCompletedChunks; c < snap!.completedItems.length; c += 1) {
        renderedLiCount += snap!.completedItems[c].match(/<li>/g)?.length ?? 0;
      }
      prevCompletedChunks = snap!.completedItems.length;
      renderedLiCount += snap!.pendingHtml.match(/<li>/g)?.length ?? 0;
    }
    // Full re-render over 50 ticks of 4 items parses 4+8+...+200 = 5,100 <li> items.
    // Incremental rendering parses only newly completed items plus the single pending tail (~249).
    expect(renderedLiCount).toBeLessThan(300);

    const quoteStream = new StreamingListBlockquote();
    let quoteText = '### Notes\n\n';
    let renderedPCount = 0;
    let prevQuoteChunks = 0;
    for (let tick = 0; tick < 50; tick += 1) {
      for (let j = 0; j < 4; j += 1) {
        const n = tick * 4 + j + 1;
        quoteText += `> **Note ${n}**: Active handles \`${n}\`\n>\n`;
      }
      const snap = quoteStream.update(quoteText);
      expect(snap).not.toBeNull();
      for (let c = prevQuoteChunks; c < snap!.completedItems.length; c += 1) {
        renderedPCount += snap!.completedItems[c].match(/<p>/g)?.length ?? 0;
      }
      prevQuoteChunks = snap!.completedItems.length;
      renderedPCount += snap!.pendingHtml.match(/<p>/g)?.length ?? 0;
    }
    expect(renderedPCount).toBeLessThan(300);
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
