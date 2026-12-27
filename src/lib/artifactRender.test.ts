// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_HIGHLIGHT_CHARS,
  MAX_SOURCE_CHARS,
  base64ToObjectUrl,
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

describe('base64ToObjectUrl', () => {
  type NativeBase64Ctor = typeof Uint8Array & {
    fromBase64?: (value: string) => Uint8Array<ArrayBuffer>;
  };
  const ctor = Uint8Array as NativeBase64Ctor;
  const origFromBase64 = Object.getOwnPropertyDescriptor(Uint8Array, 'fromBase64');

  function setFromBase64(fn: NativeBase64Ctor['fromBase64']): void {
    Object.defineProperty(Uint8Array, 'fromBase64', {
      value: fn,
      configurable: true,
      writable: true,
    });
  }

  function referenceDecode(b64: string): Uint8Array<ArrayBuffer> {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  async function decodeViaObjectUrl(base64: string, mime: string): Promise<{ bytes: Uint8Array; type: string; url: string }> {
    let captured: Blob | null = null;
    const spy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj) => {
      captured = obj as Blob;
      return 'blob:test-artifact';
    });
    try {
      const url = base64ToObjectUrl(base64, mime);
      expect(captured).toBeInstanceOf(Blob);
      const bytes = new Uint8Array(await captured!.arrayBuffer());
      return { bytes, type: captured!.type, url };
    } finally {
      spy.mockRestore();
    }
  }

  afterEach(() => {
    vi.restoreAllMocks();
    if (origFromBase64) {
      Object.defineProperty(Uint8Array, 'fromBase64', origFromBase64);
    } else {
      delete ctor.fromBase64;
    }
  });

  it('uses Uint8Array.fromBase64 without calling atob when available', async () => {
    const expected = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const fromSpy = vi.fn(() => expected);
    setFromBase64(fromSpy);
    const atobSpy = vi.spyOn(globalThis, 'atob');

    const result = await decodeViaObjectUrl('JVBERg==', 'application/pdf');

    expect(fromSpy).toHaveBeenCalledTimes(1);
    expect(fromSpy).toHaveBeenCalledWith('JVBERg==');
    expect(atobSpy).toHaveBeenCalledTimes(0);
    expect(result.url).toBe('blob:test-artifact');
    expect(result.type).toBe('application/pdf');
    expect(result.bytes).toEqual(expected);
  });

  it('falls back to atob when Uint8Array.fromBase64 is unavailable', async () => {
    setFromBase64(undefined);
    const atobSpy = vi.spyOn(globalThis, 'atob');

    const result = await decodeViaObjectUrl('JVBERg==', 'application/pdf');

    expect(atobSpy).toHaveBeenCalledTimes(1);
    expect(result.type).toBe('application/pdf');
    expect(result.bytes).toEqual(new Uint8Array([0x25, 0x50, 0x44, 0x46]));
  });

  it('produces byte-for-byte identical Blobs on native and fallback paths across edge cases', async () => {
    const all256 = Uint8Array.from({ length: 256 }, (_, i) => i);
    const all256B64 = btoa(String.fromCharCode(...all256));
    const cases: Array<[string, string, Uint8Array]> = [
      ['empty', '', new Uint8Array(0)],
      ['1-byte padded', 'AA==', new Uint8Array([0])],
      ['1-byte unpadded', 'AA', new Uint8Array([0])],
      ['2-byte padded', 'AQI=', new Uint8Array([1, 2])],
      ['2-byte unpadded', 'AQI', new Uint8Array([1, 2])],
      ['3-byte', 'AQID', new Uint8Array([1, 2, 3])],
      ['whitespace-wrapped', '  AQ\r\nID\t \f', new Uint8Array([1, 2, 3])],
      ['all 256 byte values', all256B64, all256],
    ];

    for (const [_label, input, expected] of cases) {
      setFromBase64(undefined);
      const fallback = await decodeViaObjectUrl(input, 'image/png');
      expect(fallback.bytes).toEqual(expected);
      expect(fallback.type).toBe('image/png');

      setFromBase64((value) => referenceDecode(value));
      const native = await decodeViaObjectUrl(input, 'image/png');
      expect(native.bytes).toEqual(expected);
      expect(native.bytes).toEqual(fallback.bytes);
      expect(native.type).toBe('image/png');
    }
  });

  it('throws on invalid base64 on both native and fallback paths', () => {
    const invalid = ['A', 'AQ!D', 'A=AA', 'AA===', 'AA='];

    setFromBase64(undefined);
    for (const bad of invalid) {
      expect(() => base64ToObjectUrl(bad, 'application/pdf')).toThrow();
    }

    setFromBase64(() => {
      throw new SyntaxError('invalid base64');
    });
    for (const bad of invalid) {
      expect(() => base64ToObjectUrl(bad, 'application/pdf')).toThrow();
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
