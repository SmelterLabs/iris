// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_HIGHLIGHT_CHARS,
  MAX_MERMAID_CACHE,
  MAX_SOURCE_CHARS,
  clearMermaidCache,
  countLines,
  findMermaidBlocks,
  highlightSource,
  renderMermaidBlocks,
} from './artifactRender';
import { renderMarkdown } from './markdown';
import { activeTheme } from './theme.svelte';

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

  describe('viewport-lazy IntersectionObserver rendering and cache', () => {
    const origIO = globalThis.IntersectionObserver;

    interface MockObserverRecord {
      observed: Set<Element>;
      unobserved: Element[];
      disconnected: boolean;
      options: IntersectionObserverInit | undefined;
      emit: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void;
    }

    function installMockIO(): MockObserverRecord[] {
      const instances: MockObserverRecord[] = [];
      class MockIntersectionObserver {
        observed = new Set<Element>();
        unobserved: Element[] = [];
        disconnected = false;
        options: IntersectionObserverInit | undefined;
        #callback: IntersectionObserverCallback;
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          this.#callback = callback;
          this.options = options;
          instances.push(this);
        }
        observe(target: Element) {
          this.observed.add(target);
        }
        unobserve(target: Element) {
          this.observed.delete(target);
          this.unobserved.push(target);
        }
        disconnect() {
          this.disconnected = true;
          this.observed.clear();
        }
        emit(entries: Array<{ target: Element; isIntersecting: boolean }>) {
          this.#callback(
            entries as IntersectionObserverEntry[],
            this as unknown as IntersectionObserver,
          );
        }
      }
      globalThis.IntersectionObserver =
        MockIntersectionObserver as unknown as typeof IntersectionObserver;
      return instances;
    }

    function multiDiagramMarkdown(count: number): string {
      return Array.from(
        { length: count },
        (_, i) => `## Section ${i}\n\n\`\`\`mermaid\nflowchart TD\n  n${i}_a --> n${i}_b\n\`\`\`\n`,
      ).join('\n');
    }

    async function flushAsync() {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    afterEach(() => {
      globalThis.IntersectionObserver = origIO;
      clearMermaidCache();
      activeTheme.name = 'dusk';
    });

    it('renders only visible blocks upfront (1 of 15) and lazily renders off-screen blocks sequentially', async () => {
      const observers = installMockIO();
      let inFlight = 0;
      let maxConcurrency = 0;
      const render = vi.fn(async (id: string, source: string) => {
        inFlight += 1;
        maxConcurrency = Math.max(maxConcurrency, inFlight);
        await Promise.resolve();
        inFlight -= 1;
        return { svg: `<svg id="${id}"><text>${source.trim()}</text></svg>`, diagramType: 'flowchart' };
      });
      const load = vi.fn(async () => ({ render }) as never);
      const root = documentWith(multiDiagramMarkdown(15));
      const controller = new AbortController();

      const initialPromise = renderMermaidBlocks(root, () => true, load, { signal: controller.signal });
      expect(observers).toHaveLength(1);
      const io = observers[0];
      expect(io.options?.rootMargin).toBe('300px 0px');
      const blocks = [...io.observed];
      expect(blocks).toHaveLength(15);
      // Mermaid is not even loaded until a block approaches the viewport.
      expect(load).not.toHaveBeenCalled();

      // Only block 0 is initially near the viewport.
      io.emit(blocks.map((target, idx) => ({ target, isIntersecting: idx === 0 })));
      expect(await initialPromise).toBe(1);
      expect(load).toHaveBeenCalledTimes(1);
      expect(render).toHaveBeenCalledTimes(1);
      expect(root.querySelectorAll('.iris-artifact-diagram svg')).toHaveLength(1);
      expect(root.querySelectorAll('code.language-mermaid')).toHaveLength(14);
      expect(io.disconnected).toBe(false);

      // Scrolling brings blocks 1 and 2 into view simultaneously; they render sequentially.
      io.emit([
        { target: blocks[1], isIntersecting: true },
        { target: blocks[2], isIntersecting: true },
      ]);
      await flushAsync();
      expect(render).toHaveBeenCalledTimes(3);
      expect(maxConcurrency).toBe(1);
      expect(root.querySelectorAll('.iris-artifact-diagram svg')).toHaveLength(3);
      expect(io.disconnected).toBe(false);

      // Remaining 12 blocks enter view; observer auto-disconnects once all are drawn.
      io.emit(blocks.slice(3).map((target) => ({ target, isIntersecting: true })));
      await flushAsync();
      expect(render).toHaveBeenCalledTimes(15);
      expect(root.querySelectorAll('.iris-artifact-diagram svg')).toHaveLength(15);
      expect(root.querySelectorAll('code.language-mermaid')).toHaveLength(0);
      expect(io.disconnected).toBe(true);
    });

    it('disconnects observer, removes beforeprint listener, and drops late DOM writes on abort', async () => {
      const observers = installMockIO();
      let resolveRender!: (value: { svg: string; diagramType: string }) => void;
      const render = vi.fn(
        () =>
          new Promise<{ svg: string; diagramType: string }>((resolve) => {
            resolveRender = resolve;
          }),
      );
      const root = documentWith(multiDiagramMarkdown(4));
      const controller = new AbortController();

      const pending = renderMermaidBlocks(root, () => true, async () => ({ render }) as never, {
        signal: controller.signal,
      });
      const io = observers[0];
      const blocks = [...io.observed];

      // Start rendering block 0 (stays in-flight).
      io.emit(blocks.map((target, idx) => ({ target, isIntersecting: idx === 0 })));
      await flushAsync();
      expect(render).toHaveBeenCalledTimes(1);

      // Abort while block 0 is mid-render and blocks 1..3 are still pending.
      controller.abort();
      expect(io.disconnected).toBe(true);
      expect(await pending).toBe(0);

      // Late completion of block 0 must not mutate the DOM.
      resolveRender({ svg: '<svg><text>late</text></svg>', diagramType: 'flowchart' });
      await flushAsync();
      expect(root.querySelectorAll('.iris-artifact-diagram')).toHaveLength(0);
      expect(root.querySelectorAll('code.language-mermaid')).toHaveLength(4);

      // beforeprint after abort must be a no-op (listener removed).
      window.dispatchEvent(new Event('beforeprint'));
      await flushAsync();
      expect(render).toHaveBeenCalledTimes(1);
    });

    it('flushes all remaining off-screen diagrams on beforeprint', async () => {
      const observers = installMockIO();
      const render = vi.fn(async (id: string) => ({
        svg: `<svg id="${id}"><text>ok</text></svg>`,
        diagramType: 'flowchart',
      }));
      const root = documentWith(multiDiagramMarkdown(4));
      const controller = new AbortController();

      const pending = renderMermaidBlocks(root, () => true, async () => ({ render }) as never, {
        signal: controller.signal,
      });
      const io = observers[0];
      const blocks = [...io.observed];
      io.emit(blocks.map((target, idx) => ({ target, isIntersecting: idx === 0 })));
      expect(await pending).toBe(1);
      expect(render).toHaveBeenCalledTimes(1);
      expect(io.disconnected).toBe(false);

      window.dispatchEvent(new Event('beforeprint'));
      await flushAsync();
      expect(render).toHaveBeenCalledTimes(4);
      expect(root.querySelectorAll('.iris-artifact-diagram svg')).toHaveLength(4);
      expect(root.querySelectorAll('code.language-mermaid')).toHaveLength(0);
      expect(io.disconnected).toBe(true);
    });

    it('falls back to immediate rendering when IntersectionObserver is unavailable', async () => {
      globalThis.IntersectionObserver = undefined as unknown as typeof IntersectionObserver;
      const render = vi.fn(async (id: string) => ({
        svg: `<svg id="${id}"><text>ok</text></svg>`,
        diagramType: 'flowchart',
      }));
      const root = documentWith(multiDiagramMarkdown(3));
      expect(await renderMermaidBlocks(root, () => true, async () => ({ render }) as never)).toBe(3);
      expect(render).toHaveBeenCalledTimes(3);
      expect(root.querySelectorAll('.iris-artifact-diagram svg')).toHaveLength(3);
    });

    it('handles diagram parse errors and load failures cleanly in lazy mode', async () => {
      const observers = installMockIO();
      const render = vi.fn(async (id: string, source: string) => {
        if (source.includes('bad_syntax')) throw new Error('syntax error');
        return { svg: `<svg id="${id}"><text>ok</text></svg>`, diagramType: 'flowchart' };
      });
      const md = [
        '```mermaid\nbad_syntax\n```',
        '```mermaid\nflowchart TD\n  A --> B\n```',
        '```mermaid\nflowchart TD\n  C --> D\n```',
      ].join('\n\n');
      const root = documentWith(md);
      const controller = new AbortController();
      const pending = renderMermaidBlocks(root, () => true, async () => ({ render }) as never, {
        signal: controller.signal,
      });
      const io = observers[0];
      const blocks = [...io.observed];
      io.emit([
        { target: blocks[0], isIntersecting: true },
        { target: blocks[1], isIntersecting: true },
        { target: blocks[2], isIntersecting: false },
      ]);
      expect(await pending).toBe(1);
      expect(root.querySelectorAll('.iris-artifact-diagram svg')).toHaveLength(1);
      expect(root.querySelector('.iris-artifact-diagram-note')?.textContent).toContain('could not be drawn');
      expect(root.querySelectorAll('code.language-mermaid')).toHaveLength(2);
      controller.abort();

      // Load failure leaves blocks as source without throwing.
      const rootFail = documentWith(multiDiagramMarkdown(2));
      const failPending = renderMermaidBlocks(
        rootFail,
        () => true,
        async () => {
          throw new Error('offline');
        },
      );
      const ioFail = observers[1];
      const failBlocks = [...ioFail.observed];
      ioFail.emit(failBlocks.map((target) => ({ target, isIntersecting: true })));
      expect(await failPending).toBe(0);
      expect(rootFail.querySelectorAll('code.language-mermaid')).toHaveLength(2);
    });

    it('caches SVGs per theme with fresh unique IDs and bounded LRU eviction', async () => {
      clearMermaidCache();
      activeTheme.name = 'dusk';
      const render = vi.fn(async (id: string, source: string) => ({
        svg: `<svg id="${id}"><style>#${id}{color:red}</style><text>${source.trim()}</text></svg>`,
        diagramType: 'flowchart',
      }));
      const load = async () => ({ render }) as never;

      // First render populates the dusk cache.
      const root1 = documentWith('```mermaid\nflowchart TD\n  X --> Y\n```\n');
      expect(await renderMermaidBlocks(root1, () => true, load, { cache: true })).toBe(1);
      const firstId = root1.querySelector('svg')?.getAttribute('id');
      expect(firstId).toMatch(/^iris-diagram-\d+-\d+-\d+$/);
      expect(render).toHaveBeenCalledTimes(1);

      // Second render in dusk hits cache (0 extra mermaid.render calls) with a fresh random SVG ID.
      const root2 = documentWith('```mermaid\nflowchart TD\n  X --> Y\n```\n');
      expect(await renderMermaidBlocks(root2, () => true, load, { cache: true })).toBe(1);
      const secondId = root2.querySelector('svg')?.getAttribute('id');
      expect(secondId).toMatch(/^iris-diagram-\d+-\d+-\d+$/);
      expect(secondId).not.toBe(firstId);
      expect(render).toHaveBeenCalledTimes(1);

      // Switching to morning misses dusk cache and re-renders for morning.
      activeTheme.name = 'morning';
      const root3 = documentWith('```mermaid\nflowchart TD\n  X --> Y\n```\n');
      expect(await renderMermaidBlocks(root3, () => true, load, { cache: true })).toBe(1);
      expect(render).toHaveBeenCalledTimes(2);

      // Bounded LRU eviction at MAX_MERMAID_CACHE (64): fill 64 entries, touch entry 1, add entry 64 -> entry 0 evicted.
      clearMermaidCache();
      render.mockClear();
      activeTheme.name = 'dusk';
      for (let i = 0; i < MAX_MERMAID_CACHE; i += 1) {
        const r = documentWith('```mermaid\nflowchart TD\n  k' + i + ' --> end\n```\n');
        await renderMermaidBlocks(r, () => true, load, { cache: true });
      }
      expect(render).toHaveBeenCalledTimes(MAX_MERMAID_CACHE);
      // Touch entry 1 so it becomes most-recently-used while entry 0 stays oldest.
      const touch1 = documentWith('```mermaid\nflowchart TD\n  k1 --> end\n```\n');
      await renderMermaidBlocks(touch1, () => true, load, { cache: true });
      expect(render).toHaveBeenCalledTimes(MAX_MERMAID_CACHE);
      // Insert one more entry -> evicts entry 0.
      const extra = documentWith('```mermaid\nflowchart TD\n  kExtra --> end\n```\n');
      await renderMermaidBlocks(extra, () => true, load, { cache: true });
      expect(render).toHaveBeenCalledTimes(MAX_MERMAID_CACHE + 1);
      // Entry 1 is still cached; entry 0 was evicted and re-renders.
      const check1 = documentWith('```mermaid\nflowchart TD\n  k1 --> end\n```\n');
      await renderMermaidBlocks(check1, () => true, load, { cache: true });
      expect(render).toHaveBeenCalledTimes(MAX_MERMAID_CACHE + 1);
      const check0 = documentWith('```mermaid\nflowchart TD\n  k0 --> end\n```\n');
      await renderMermaidBlocks(check0, () => true, load, { cache: true });
      expect(render).toHaveBeenCalledTimes(MAX_MERMAID_CACHE + 2);
    });
  });
});
