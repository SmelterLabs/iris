/**
 * Rendering helpers of the Artifacts viewer: source highlighting with the extra languages a
 * file viewer needs, object URLs for images and PDF files, and Mermaid diagrams.
 *
 * This module is imported only by `ArtifactViewerTab.svelte`, which is itself imported on
 * demand, so nothing here is loaded until the Artifacts tab is first shown. Mermaid is larger
 * than the rest of Iris put together and is imported one step later still: the first time a
 * document that contains a diagram is shown.
 */
import hljs from 'highlight.js/lib/core';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import kotlin from 'highlight.js/lib/languages/kotlin';
import lua from 'highlight.js/lib/languages/lua';
import makefile from 'highlight.js/lib/languages/makefile';
import php from 'highlight.js/lib/languages/php';
import ruby from 'highlight.js/lib/languages/ruby';
import scss from 'highlight.js/lib/languages/scss';
import swift from 'highlight.js/lib/languages/swift';
import { formatMediaSize } from './inlineMedia';
import { activeTheme, type ThemeName } from './theme.svelte';

// The languages of chat code blocks are registered by `markdown.ts` on the same instance.
const EXTRA_LANGUAGES = {
  c,
  cpp,
  csharp,
  dockerfile,
  ini,
  java,
  kotlin,
  lua,
  makefile,
  php,
  ruby,
  scss,
  swift,
};
for (const [name, language] of Object.entries(EXTRA_LANGUAGES)) {
  if (!hljs.getLanguage(name)) hljs.registerLanguage(name, language);
}

/** Above this many characters a file is shown without colours, to keep the viewer responsive. */
export const MAX_HIGHLIGHT_CHARS = 400_000;
/**
 * Above this many characters a source is shown shortened. Text files are read up to 2 MB, so
 * only a web page, which may be 25 MB, gets here: laid out whole it would freeze the window.
 */
export const MAX_SOURCE_CHARS = 2 * 1024 * 1024;
/** A run of base64 characters at least this long is embedded data, not something to read. */
const MIN_DATA_CHARS = 1024;
const IS_DATA_CHAR = Array.from({ length: 128 }, (_, code) =>
  /[A-Za-z0-9+/=]/.test(String.fromCharCode(code)),
);

function escapeHtml(raw: string): string {
  return raw.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export interface HighlightedSource {
  /** Escaped HTML of the source, with highlight.js spans when it was highlighted. */
  html: string;
  /** `1\n2\n3…`, one number per line of the source. */
  gutter: string;
  lineCount: number;
  highlighted: boolean;
  /** Embedded data was left out, or the end was cut, to keep the viewer responsive. */
  shortened: boolean;
}

/** Number of lines a source has; a final line break does not start another line. */
export function countLines(source: string): number {
  if (!source) return 1;
  let count = 1;
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) count += 1;
  }
  return source.endsWith('\n') ? count - 1 : count;
}

/**
 * The readable part of a large self-contained page: each long run of base64 (a picture, a
 * font) becomes a note of its size, on the line it was on, and what is still too long is cut.
 */
function shortenSource(source: string): string {
  let text = '';
  let copied = 0;
  let runStart = 0;
  for (let i = 0; i <= source.length; i += 1) {
    if (IS_DATA_CHAR[source.charCodeAt(i)]) continue;
    if (i - runStart >= MIN_DATA_CHARS) {
      const size = formatMediaSize(i - runStart);
      text += `${source.slice(copied, runStart + 32)}… [${size} of embedded data not shown] …`;
      copied = i;
    }
    runStart = i + 1;
  }
  text += source.slice(copied);
  if (text.length <= MAX_SOURCE_CHARS) return text;
  return `${text.slice(0, MAX_SOURCE_CHARS)}\n… [the rest of this file is not shown]`;
}

export function highlightSource(source: string, language: string): HighlightedSource {
  const shortened = source.length > MAX_SOURCE_CHARS;
  const text = (shortened ? shortenSource(source) : source).replace(/\r\n?/g, '\n');
  const lineCount = countLines(text);
  const gutter = Array.from({ length: lineCount }, (_, index) => index + 1).join('\n');
  const canHighlight =
    language !== 'text' && text.length <= MAX_HIGHLIGHT_CHARS && Boolean(hljs.getLanguage(language));
  if (!canHighlight) {
    return { html: escapeHtml(text), gutter, lineCount, highlighted: false, shortened };
  }
  try {
    const html = hljs.highlight(text, { language, ignoreIllegals: true }).value;
    return { html, gutter, lineCount, highlighted: true, shortened };
  } catch {
    return { html: escapeHtml(text), gutter, lineCount, highlighted: false, shortened };
  }
}

/** An object URL for bytes sent as base64. The caller revokes it when the view goes away. */
export function base64ToObjectUrl(base64: string, mime: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: mime }));
}

// --- Mermaid ------------------------------------------------------------------------------

type Mermaid = (typeof import('mermaid'))['default'];

let mermaidLoad: Promise<Mermaid> | null = null;
/** The theme Mermaid was last given its colours for. */
let mermaidTheme: ThemeName | null = null;

/** A theme token as Mermaid can use it: a six-digit hex colour, or undefined. */
function hexToken(styles: CSSStyleDeclaration, name: string): string | undefined {
  const value = styles.getPropertyValue(name).trim();
  return /^#[0-9a-f]{6}$/i.test(value) ? value : undefined;
}

/**
 * Mermaid's colours, read from the theme tokens of the running app so diagrams follow the
 * theme without a colour being written here. Mermaid derives the rest from these.
 */
function mermaidThemeVariables(): Record<string, string> {
  const styles = getComputedStyle(document.documentElement);
  const picked: Record<string, string | undefined> = {
    background: hexToken(styles, '--bg'),
    primaryColor: hexToken(styles, '--glass-option-bg'),
    primaryTextColor: hexToken(styles, '--text'),
    primaryBorderColor: hexToken(styles, '--accent'),
    lineColor: hexToken(styles, '--text-dim'),
    textColor: hexToken(styles, '--text'),
    secondaryColor: hexToken(styles, '--bg'),
    tertiaryColor: hexToken(styles, '--glass-option-bg'),
  };
  return Object.fromEntries(
    Object.entries(picked).filter((entry): entry is [string, string] => Boolean(entry[1])),
  );
}

function loadMermaid(): Promise<Mermaid> {
  mermaidLoad ??= import('mermaid')
    .then((module) => module.default)
    .catch((err) => {
      mermaidLoad = null;
      throw err;
    });
  return mermaidLoad.then((mermaid) => {
    if (mermaidTheme !== activeTheme.name) {
      const variables = mermaidThemeVariables();
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        suppressErrorRendering: true,
        // What a diagram may not change about its own drawing.
        secure: [
          'secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'suppressErrorRendering', 'maxEdges',
          'themeCSS', 'fontFamily', 'altFontFamily', 'dompurifyConfig',
        ],
        dompurifyConfig: { FORBID_TAGS: ['style', 'img', 'form', 'input', 'button', 'select', 'textarea'] },
        // With every token found, Mermaid builds its palette from them; otherwise its own
        // dark theme is the closest match.
        theme: variables.background && variables.primaryColor ? 'base' : 'dark',
        themeVariables: variables,
        fontFamily: 'inherit',
      });
      mermaidTheme = activeTheme.name;
    }
    return mermaid;
  });
}

/** The Mermaid code blocks of a rendered Markdown document. */
export function findMermaidBlocks(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>('.iris-code-block')).filter((block) =>
    Boolean(block.querySelector('code.language-mermaid')),
  );
}

/**
 * Whether drawing a diagram would load a file from an address in it, or let its styles reach
 * beyond the drawing. Mermaid builds the drawing in the page, so this is known from the source.
 */
export function diagramReachesOut(source: string): boolean {
  return (
    /(?:url|image|image-set|src)\s*\(|@import/i.test(source) ||
    /<\s*(?:img|image|picture|video|audio|source|iframe|object|embed|link|style)\b/i.test(source) ||
    source.split('}').some((part) => part.includes('@{') && /\bimg\b/i.test(part.slice(part.indexOf('@{')))) ||
    /^[^\S\r\n\u2028\u2029]*(?:classDef|style|linkStyle)\b.*[{}\\@<>]/im.test(source)
  );
}

const LOADING_ELEMENTS = 'script, iframe, object, embed, form, input, img, image, video, audio, link';

/** The drawing as nodes, parsed where nothing loads, without anything that would load a file. */
function diagramNodes(svg: string): Node[] {
  const { body } = new DOMParser().parseFromString(svg, 'text/html');
  for (const element of body.querySelectorAll(LOADING_ELEMENTS)) {
    const address = element.getAttribute('src') ?? element.getAttribute('href') ?? element.getAttribute('xlink:href');
    if (!/^data:image\//i.test(address ?? '')) element.remove();
  }
  for (const link of body.querySelectorAll('a')) {
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');
  }
  return [...body.childNodes];
}

export interface RenderMermaidOptions {
  /** Cancels lazy observation and queued renders when the document goes away. */
  signal?: AbortSignal;
  /** Margin around the scroll container where off-screen diagrams begin rendering. */
  rootMargin?: string;
  /** Whether to reuse rendered SVGs across renders for the same theme. Defaults on for Mermaid. */
  cache?: boolean;
}

const MERMAID_ROOT_MARGIN = '300px 0px';
export const MAX_MERMAID_CACHE = 64;
const MAX_CACHED_SVG_CHARS = 512 * 1024;

interface CachedDiagram {
  id: string;
  svg: string;
}

/** Bounded LRU cache of rendered Mermaid SVGs, keyed by theme and diagram source. */
const mermaidSvgCache = new Map<string, CachedDiagram>();

/** Clear cached Mermaid SVGs. Intended for tests. */
export function clearMermaidCache(): void {
  mermaidSvgCache.clear();
}

function mermaidCacheKey(theme: ThemeName, source: string): string {
  return `${theme}\0${source}`;
}

function getCachedDiagram(key: string): CachedDiagram | undefined {
  const entry = mermaidSvgCache.get(key);
  if (!entry) return undefined;
  mermaidSvgCache.delete(key);
  mermaidSvgCache.set(key, entry);
  return entry;
}

function putCachedDiagram(key: string, entry: CachedDiagram): void {
  if (entry.svg.length > MAX_CACHED_SVG_CHARS) return;
  mermaidSvgCache.delete(key);
  mermaidSvgCache.set(key, entry);
  if (mermaidSvgCache.size > MAX_MERMAID_CACHE) {
    const oldest = mermaidSvgCache.keys().next().value;
    if (oldest !== undefined) mermaidSvgCache.delete(oldest);
  }
}

function newDiagramId(): string {
  // A name the document cannot know: its links and styles would otherwise find the drawing.
  return `iris-diagram-${crypto.getRandomValues(new Uint32Array(3)).join('-')}`;
}

function mountDiagram(block: HTMLElement, svg: string): void {
  const figure = document.createElement('div');
  figure.className = 'iris-artifact-diagram';
  figure.dataset.diagram = 'mermaid';
  // Mermaid sanitizes the SVG itself at the strict security level.
  figure.append(...diagramNodes(svg));
  block.replaceWith(figure);
}

function findScrollRoot(root: HTMLElement): Element | null {
  for (
    let el = root.parentElement;
    el && el !== document.body && el !== document.documentElement;
    el = el.parentElement
  ) {
    const overflowY = getComputedStyle(el).overflowY;
    if (
      (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
      el.scrollHeight > el.clientHeight + 1
    ) {
      return el;
    }
  }
  return null;
}

function addDiagramNote(block: HTMLElement, text: string): void {
  if (!block.isConnected || block.querySelector('.iris-artifact-diagram-note')) return;
  const note = document.createElement('div');
  note.className = 'iris-artifact-diagram-note';
  note.textContent = text;
  block.append(note);
}

/**
 * Draw the Mermaid code blocks of a rendered document in place. A document without one
 * never loads Mermaid. When `IntersectionObserver` is available, only blocks near the
 * viewport render upfront; off-screen blocks render lazily as they approach view (or all
 * at once on `beforeprint`). A diagram that cannot be drawn keeps its source, with a note.
 * `isCurrent` and `options.signal` stop work and release listeners when the view moves on.
 */
export async function renderMermaidBlocks(
  root: HTMLElement,
  isCurrent: () => boolean = () => true,
  load: () => Promise<Pick<Mermaid, 'render'>> = loadMermaid,
  options: RenderMermaidOptions = {},
): Promise<number> {
  const signal = options.signal;
  const stillCurrent = () => !signal?.aborted && isCurrent() && root.isConnected;
  if (!stillCurrent()) return 0;

  const blocks = findMermaidBlocks(root);
  if (blocks.length === 0) return 0;

  const sources = new Map<HTMLElement, string>();
  const pending = new Set<HTMLElement>();
  for (const block of blocks) {
    if (!block.isConnected) continue;
    const source = block.querySelector('code.language-mermaid')?.textContent ?? '';
    if (diagramReachesOut(source)) {
      addDiagramNote(
        block,
        'This diagram loads files or styles from outside it, so its source is shown instead.',
      );
      continue;
    }
    sources.set(block, source);
    pending.add(block);
  }
  if (pending.size === 0) return 0;

  const useCache = options.cache ?? load === loadMermaid;
  const theme = activeTheme.name;
  let loadedMermaid: Promise<Pick<Mermaid, 'render'> | null> | null = null;
  const getMermaid = () => {
    loadedMermaid ??= load().catch(() => {
      loadedMermaid = null;
      return null;
    });
    return loadedMermaid;
  };

  const drawCached = (block: HTMLElement): boolean => {
    if (!useCache) return false;
    const source = sources.get(block);
    if (source === undefined) return false;
    const cached = getCachedDiagram(mermaidCacheKey(theme, source));
    if (!cached) return false;
    mountDiagram(block, cached.svg.replaceAll(cached.id, newDiagramId()));
    return true;
  };

  type DrawOutcome = 'drawn' | 'failed' | 'load-failed' | 'skipped' | 'aborted';
  const drawBlock = async (block: HTMLElement): Promise<DrawOutcome> => {
    if (!stillCurrent()) return 'aborted';
    if (!block.isConnected) return 'skipped';
    if (drawCached(block)) return 'drawn';
    const mermaid = await getMermaid();
    if (!mermaid) return 'load-failed';
    if (!stillCurrent()) return 'aborted';
    if (!block.isConnected) return 'skipped';
    const source = sources.get(block) ?? '';
    try {
      const id = newDiagramId();
      const { svg } = await mermaid.render(id, source);
      if (!stillCurrent()) return 'aborted';
      if (!block.isConnected) return 'skipped';
      if (useCache && activeTheme.name === theme) {
        putCachedDiagram(mermaidCacheKey(theme, source), { id, svg });
      }
      mountDiagram(block, svg);
      return 'drawn';
    } catch {
      if (stillCurrent()) {
        addDiagramNote(block, 'This diagram could not be drawn. Its source is shown instead.');
      }
      return 'failed';
    }
  };

  if (typeof IntersectionObserver !== 'function') {
    let drawn = 0;
    for (const block of pending) {
      const outcome = await drawBlock(block);
      if (outcome === 'drawn') drawn += 1;
      else if (outcome === 'aborted' || outcome === 'load-failed') break;
    }
    return drawn;
  }

  return await new Promise<number>((resolveInitial) => {
    let disposed = false;
    let initialSettled = false;
    let drawn = 0;
    const queue: HTMLElement[] = [];
    let draining: Promise<void> | null = null;

    const settleInitial = () => {
      if (initialSettled) return;
      initialSettled = true;
      resolveInitial(drawn);
    };

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      observer.disconnect();
      pending.clear();
      queue.length = 0;
      if (typeof window !== 'undefined') {
        window.removeEventListener('beforeprint', onBeforePrint);
      }
      signal?.removeEventListener('abort', dispose);
      settleInitial();
    };

    const drain = (): Promise<void> => {
      draining ??= (async () => {
        try {
          while (queue.length > 0) {
            if (disposed || !stillCurrent()) {
              dispose();
              return;
            }
            const block = queue.shift()!;
            const outcome = await drawBlock(block);
            if (outcome === 'drawn') {
              drawn += 1;
            } else if (outcome === 'aborted') {
              dispose();
              return;
            } else if (outcome === 'load-failed') {
              queue.length = 0;
              break;
            }
          }
        } finally {
          draining = null;
          if (!disposed && pending.size === 0 && queue.length === 0) {
            dispose();
          }
        }
      })();
      return draining;
    };

    const enqueue = (block: HTMLElement) => {
      if (disposed || !pending.delete(block)) return;
      observer.unobserve(block);
      queue.push(block);
    };

    const onBeforePrint = () => {
      if (disposed || !stillCurrent()) {
        dispose();
        return;
      }
      observer.disconnect();
      const toQueue: HTMLElement[] = [];
      for (const block of [...pending]) {
        pending.delete(block);
        if (!block.isConnected) continue;
        if (drawCached(block)) {
          drawn += 1;
        } else {
          toQueue.push(block);
        }
      }
      if (toQueue.length > 0) {
        queue.push(...toQueue);
        void drain().then(settleInitial);
      } else if (!draining && queue.length === 0) {
        dispose();
      }
    };

    const observer = new IntersectionObserver(
      (entries) => {
        if (disposed || !stillCurrent()) {
          dispose();
          return;
        }
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          enqueue(entry.target as HTMLElement);
        }
        if (queue.length > 0 || draining) {
          void drain().then(settleInitial);
        } else {
          settleInitial();
        }
      },
      {
        root: findScrollRoot(root),
        rootMargin: options.rootMargin ?? MERMAID_ROOT_MARGIN,
      },
    );

    if (typeof window !== 'undefined') {
      window.addEventListener('beforeprint', onBeforePrint);
    }
    signal?.addEventListener('abort', dispose, { once: true });

    for (const block of pending) {
      observer.observe(block);
    }
  });
}
