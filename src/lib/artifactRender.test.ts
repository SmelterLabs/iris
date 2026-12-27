// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_HIGHLIGHT_CHARS,
  MAX_SOURCE_CHARS,
  countLines,
  findMermaidBlocks,
  highlightSource,
  renderMermaidBlocks,
  shortenSource,
} from './artifactRender';
import * as inlineMedia from './inlineMedia';
import { renderMarkdown } from './markdown';

describe('highlightSource', () => {
  it('counts lines the way an editor does', () => {
    expect(countLines('')).toBe(1);
    expect(countLines('one')).toBe(1);
    expect(countLines('one\n')).toBe(1);
    expect(countLines('one\ntwo')).toBe(2);
    expect(countLines('one\n\nthree\n')).toBe(3);
  });

  it('highlights a known language and numbers every line', () => {
    const result = highlightSource('fn main() {\r\n    let x = 1;\r\n}\r\n', 'rust');
    expect(result.highlighted).toBe(true);
    expect(result.lineCount).toBe(3);
    expect(result.gutter).toBe('1\n2\n3');
    expect(result.html).toContain('hljs-keyword');
    expect(result.html).not.toContain('\r');
  });

  it('highlights the languages only the viewer registers', () => {
    expect(highlightSource('[package]\nname = "demo-app"\n', 'ini').html).toContain('hljs-section');
    expect(highlightSource('FROM scratch\n', 'dockerfile').highlighted).toBe(true);
  });

  it('escapes plain text and unknown languages instead of highlighting', () => {
    const plain = highlightSource('<script>run("x") & more</script>', 'text');
    expect(plain.highlighted).toBe(false);
    expect(plain.html).toBe('&lt;script&gt;run("x") &amp; more&lt;/script&gt;');
    expect(highlightSource('<b>', 'no-such-language').html).toBe('&lt;b&gt;');
  });

  it('shows a very long file without colours', () => {
    const long = 'const a = 1;\n'.repeat(Math.ceil(MAX_HIGHLIGHT_CHARS / 13) + 1);
    const result = highlightSource(long, 'typescript');
    expect(result.highlighted).toBe(false);
    expect(result.lineCount).toBe(Math.ceil(MAX_HIGHLIGHT_CHARS / 13) + 1);
    expect(result.shortened).toBe(false);
  });

  it('leaves the embedded data of a 25 MB page out, and keeps its markup, lines and colours', () => {
    const picture = `iVBORw0KGgo${'Ab+/'.repeat(3 * 1024 * 1024)}==`;
    const icon = `data:image/png;base64,${'Q'.repeat(400)}`;
    const page =
      `<!doctype html>\r\n<img alt="chart" src="data:image/png;base64,${picture}">\r\n` +
      `<img src="${icon}">\r\n<script>const font = '${picture}';</script>\r\n<p>The end</p>\r\n`;
    expect(page.length).toBeGreaterThan(24 * 1024 * 1024);

    const result = highlightSource(page, 'xml');
    expect(result.shortened).toBe(true);
    expect(result.highlighted).toBe(true);
    expect(result.gutter).toBe('1\n2\n3\n4\n5');
    expect(result.html.length).toBeLessThan(4000);
    const shown = document.createElement('code');
    shown.innerHTML = result.html;
    expect(shown.textContent).toContain(
      `src="data:image/png;base64,${picture.slice(0, 32)}… [12.0 MB of embedded data not shown] …">`,
    );
    expect(shown.textContent).toContain(`const font = '${picture.slice(0, 32)}… [12.0 MB`);
    // A small picture is readable enough to stay.
    expect(shown.textContent).toContain(icon);
    expect(shown.textContent).toContain('<p>The end</p>');
  });

  it('cuts a page that is still too long without its embedded data', () => {
    const row = '<tr><td>cell</td></tr>\n';
    const page = row.repeat(Math.ceil((3 * MAX_SOURCE_CHARS) / row.length));
    const result = highlightSource(page, 'xml');
    expect(result.shortened).toBe(true);
    expect(result.html).toContain('[the rest of this file is not shown]');
    expect(result.lineCount).toBeLessThan(MAX_SOURCE_CHARS / row.length + 3);
    // A file at the limit of the other text formats is shown whole.
    const whole = highlightSource('x'.repeat(MAX_SOURCE_CHARS), 'text');
    expect(whole).toMatchObject({ shortened: false, html: 'x'.repeat(MAX_SOURCE_CHARS) });
  });
});

describe('shortenSource', () => {
  const REF_DATA_CHAR = Array.from({ length: 128 }, (_, code) =>
    /[A-Za-z0-9+/=]/.test(String.fromCharCode(code)),
  );

  /** Simple char-by-char reference matching the original full-string scanner. */
  function shortenReference(source: string, maxChars: number): string {
    let text = '';
    let copied = 0;
    let runStart = 0;
    for (let i = 0; i <= source.length; i += 1) {
      if (REF_DATA_CHAR[source.charCodeAt(i)]) continue;
      if (i - runStart >= 1024) {
        const size = inlineMedia.formatMediaSize(i - runStart);
        text += `${source.slice(copied, runStart + 32)}… [${size} of embedded data not shown] …`;
        copied = i;
      }
      runStart = i + 1;
    }
    text += source.slice(copied);
    if (text.length <= maxChars) return text;
    return `${text.slice(0, maxChars)}\n… [the rest of this file is not shown]`;
  }

  it('matches the reference scanner on exact boundaries, base64 runs, surrogates, and CRLF', () => {
    const cases: Array<[string, number]> = [
      ['', 0],
      ['', 100],
      ['!@#'.repeat(10), 30],
      [' '.repeat(99), 100],
      [' '.repeat(100), 100],
      [' '.repeat(101), 100],
      ['A'.repeat(1023), 2000],
      ['A'.repeat(1024), 2000],
      ['A'.repeat(1025), 2000],
      ['A'.repeat(1024), 31],
      ['A'.repeat(1024), 32],
      ['A'.repeat(1024), 33],
      ['A'.repeat(1024), 70],
      // Placeholder ends exactly at maxChars: no notice at EOF, notice when followed by text.
      ['A'.repeat(1024), 71],
      ['A'.repeat(1024) + '!', 71],
      // Run starts right around maxChars - 32 and extends past maxChars.
      [' '.repeat(67) + 'Z'.repeat(1024), 100],
      [' '.repeat(68) + 'Z'.repeat(1024), 100],
      [' '.repeat(69) + 'Z'.repeat(1024), 100],
      [' '.repeat(99) + 'Z'.repeat(1024) + 'tail', 100],
      // Consecutive base64 runs separated by CRLF, LF, quotes, and non-BMP emoji.
      ['A'.repeat(1024) + '\r\n' + 'B'.repeat(1024) + '\n' + 'C'.repeat(1024), 200],
      ['A'.repeat(1024) + '😀' + 'B'.repeat(1024), 144],
      // Surrogate pairs straddling maxChars (even and odd UTF-16 code unit boundaries).
      ['😀'.repeat(60), 99],
      ['😀'.repeat(60), 100],
      ['x' + '😀'.repeat(60), 100],
      ['😀'.repeat(30) + 'Q'.repeat(1024) + '🚀', 95],
    ];
    for (const [src, maxChars] of cases) {
      expect(shortenSource(src, maxChars)).toBe(shortenReference(src, maxChars));
    }
  });

  it('matches the reference scanner across 1,000 deterministic randomized fuzz inputs', () => {
    let seed = 0x51a7e123;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const randInt = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
    const b64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
    const glue = [
      ' ', '\n', '\r\n', '"', "'", '<img src="data:image/png;base64,', '">',
      '{"k":', '}', '😀', '🚀✨', '日本語', '…', '\u0000',
    ];

    for (let trial = 0; trial < 1000; trial += 1) {
      const segs: string[] = [];
      const count = randInt(1, 20);
      for (let s = 0; s < count; s += 1) {
        const pick = randInt(0, 5);
        if (pick === 0) {
          segs.push(b64[randInt(0, b64.length - 1)].repeat(randInt(0, 500)));
        } else if (pick === 1) {
          const n = randInt(1020, 1030);
          segs.push('Ab+/'.repeat(Math.ceil(n / 4)).slice(0, n));
        } else if (pick === 2) {
          const n = randInt(1024, 3000);
          segs.push('Xy09+/='.repeat(Math.ceil(n / 7)).slice(0, n));
        } else {
          segs.push(glue[randInt(0, glue.length - 1)].repeat(randInt(1, 15)));
        }
      }
      const src = segs.join('');
      const maxChars =
        rand() < 0.3
          ? randInt(0, 200)
          : rand() < 0.65
            ? Math.max(0, randInt(Math.max(0, src.length - 120), src.length + 40))
            : randInt(200, 4000);
      expect(shortenSource(src, maxChars)).toBe(shortenReference(src, maxChars));
    }
  });

  it('handles a 25 MB contiguous base64 run without stack overflow', () => {
    const huge = 'A'.repeat(25 * 1024 * 1024);
    expect(shortenSource(huge)).toBe(
      `${'A'.repeat(32)}… [25.0 MB of embedded data not shown] …`,
    );
  });

  it('stops scanning once output reaches the limit instead of processing runs past the cut', () => {
    const spy = vi.spyOn(inlineMedia, 'formatMediaSize');
    try {
      const plainHead = '<p>visible content row</p>\n'.repeat(
        Math.ceil((MAX_SOURCE_CHARS + 4096) / 27),
      );
      const trailingRuns = ('<img src="' + 'A'.repeat(4096) + '">\n').repeat(50);
      const cutOnly = highlightSource(plainHead + trailingRuns, 'xml');
      expect(cutOnly.shortened).toBe(true);
      expect(cutOnly.html).toContain('[the rest of this file is not shown]');
      expect(spy).toHaveBeenCalledTimes(0);

      spy.mockClear();
      const twoLeadingRuns =
        '<img src="' + 'B'.repeat(2048) + '">\n<img src="' + 'C'.repeat(2048) + '">\n';
      const mixed = highlightSource(twoLeadingRuns + plainHead + trailingRuns, 'xml');
      expect(mixed.shortened).toBe(true);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('renderMermaidBlocks', () => {
  function documentWith(markdown: string): HTMLElement {
    const root = document.createElement('div');
    root.innerHTML = renderMarkdown(markdown, { cache: false });
    document.body.replaceChildren(root);
    return root;
  }

  it('never loads Mermaid for a document without a diagram', async () => {
    const load = vi.fn();
    const root = documentWith('# Title\n\n```ts\nconst a = 1;\n```\n');
    expect(findMermaidBlocks(root)).toHaveLength(0);
    expect(await renderMermaidBlocks(root, () => true, load)).toBe(0);
    expect(load).not.toHaveBeenCalled();
  });

  it('replaces each diagram block with the drawing', async () => {
    const render = vi.fn(async (id: string, source: string) => ({
      svg: `<svg data-id="${id}"><text>${source.trim().length}</text></svg>`,
      diagramType: 'flowchart',
    }));
    const root = documentWith('```mermaid\ngraph TD; A-->B;\n```\n\ntext\n\n```mermaid\ngraph LR; C-->D;\n```\n');
    const drawn = await renderMermaidBlocks(root, () => true, async () => ({ render }) as never);

    expect(drawn).toBe(2);
    expect(render.mock.calls.map((call) => call[1].trim())).toEqual(['graph TD; A-->B;', 'graph LR; C-->D;']);
    expect(new Set(render.mock.calls.map((call) => call[0])).size).toBe(2);
    expect(root.querySelectorAll('.iris-artifact-diagram svg')).toHaveLength(2);
    expect(root.querySelector('.iris-code-block')).toBeNull();
  });

  it('keeps the source of a diagram that cannot be drawn, with a note', async () => {
    const render = vi.fn(async () => {
      throw new Error('parse error');
    });
    const root = documentWith('```mermaid\nnot a diagram\n```\n');
    expect(await renderMermaidBlocks(root, () => true, async () => ({ render }) as never)).toBe(0);
    expect(root.querySelector('code.language-mermaid')?.textContent).toContain('not a diagram');
    expect(root.querySelector('.iris-artifact-diagram-note')?.textContent).toContain('could not be drawn');
  });

  it('leaves the document alone when Mermaid cannot be loaded or the view moved on', async () => {
    const root = documentWith('```mermaid\ngraph TD; A-->B;\n```\n');
    const failing = async () => {
      throw new Error('offline');
    };
    expect(await renderMermaidBlocks(root, () => true, failing)).toBe(0);

    const render = vi.fn(async () => ({ svg: '<svg></svg>', diagramType: 'flowchart' }));
    expect(await renderMermaidBlocks(root, () => false, async () => ({ render }) as never)).toBe(0);
    expect(render).not.toHaveBeenCalled();
    expect(root.querySelector('.iris-code-block')).not.toBeNull();
  });

  it.each([
    ['a picture node', 'flowchart TD\n  A@{ img: "https://example.com/a.png" }'],
    ['a picture in a label', 'graph TD; A["<img src=https://example.com/a.png>"]'],
    ['a style with an address', 'graph TD; A-->B\nstyle A fill:url(https://example.com/a.png)'],
    ['a style that ends its own rule', 'graph TD; A-->B\nclassDef x fill:red} body{opacity:0'],
  ])('does not draw a diagram with %s', async (_name, source) => {
    const render = vi.fn(async () => ({ svg: '<svg></svg>', diagramType: 'flowchart' }));
    const root = documentWith('```mermaid\n' + source + '\n```\n');
    expect(await renderMermaidBlocks(root, () => true, async () => ({ render }) as never)).toBe(0);
    expect(render).not.toHaveBeenCalled();
    expect(root.querySelector('code.language-mermaid')?.textContent).toBe(source);
    expect(root.querySelector('.iris-artifact-diagram-note')?.textContent).toContain('from outside it');
  });

  it('draws an ordinary styled diagram, without anything in it that loads a file', async () => {
    const render = vi.fn(async (_id: string, _source: string) => ({
      svg: '<svg><image href="https://example.com/a.png"/><a href="https://example.com/x"><text>x</text></a></svg>',
      diagramType: 'flowchart',
    }));
    const source = 'graph TD; A-->B{Ready?}\nclassDef big fill:#f96,stroke:#333,stroke-width:4px\nclass A big';
    const root = documentWith('```mermaid\n' + source + '\n```\n');
    expect(await renderMermaidBlocks(root, () => true, async () => ({ render }) as never)).toBe(1);
    expect(root.querySelector('image')).toBeNull();
    expect(root.querySelector('svg a')?.getAttribute('target')).toBe('_blank');
    expect(render.mock.calls[0][0]).toMatch(/^iris-diagram-\d+-\d+-\d+$/);
  });
});
