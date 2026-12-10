// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_HIGHLIGHT_CHARS,
  countLines,
  findMermaidBlocks,
  highlightSource,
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
});
