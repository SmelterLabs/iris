// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_HIGHLIGHT_CHARS,
  MAX_SOURCE_CHARS,
  countLines,
  findMermaidBlocks,
  highlightSource,
  highlightSourceSlice,
  prepareSourceText,
  renderMermaidBlocks,
} from './artifactRender';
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

  it('highlights a slice with an offset starting line number and preserves line endings', () => {
    const prepared = prepareSourceText('const a = 1;\r\nconst b = 2;\r\n');
    expect(prepared).toEqual({ text: 'const a = 1;\nconst b = 2;\n', shortened: false });
    const slice = highlightSourceSlice(prepared.text, 'typescript', 401, 2, false);
    expect(slice.highlighted).toBe(true);
    expect(slice.gutter).toBe('401\n402');
    expect(slice.lineCount).toBe(2);
    const el = document.createElement('code');
    el.innerHTML = slice.html;
    expect(el.textContent).toBe('const a = 1;\nconst b = 2;\n');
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
