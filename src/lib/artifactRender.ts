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
/** Leading characters kept from each elided embedded-data run so its prefix stays readable. */
const DATA_PREFIX_CHARS = 32;
const IS_DATA_CHAR = new Uint8Array(128);
for (let code = 48; code <= 57; code += 1) IS_DATA_CHAR[code] = 1;
for (let code = 65; code <= 90; code += 1) IS_DATA_CHAR[code] = 1;
for (let code = 97; code <= 122; code += 1) IS_DATA_CHAR[code] = 1;
IS_DATA_CHAR[43] = 1; // +
IS_DATA_CHAR[47] = 1; // /
IS_DATA_CHAR[61] = 1; // =
/** Single-character negated class (no quantifier or backtracking) to find the end of a confirmed run. */
const NON_DATA_CHAR_RE = /[^A-Za-z0-9+/=]/g;
const TRUNCATED_NOTICE = '\n… [the rest of this file is not shown]';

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
 *
 * Probes every `MIN_DATA_CHARS` characters so non-data text is skipped in O(limit / 1024) probes,
 * and stops as soon as the emitted text reaches `maxChars` instead of scanning the whole file.
 */
export function shortenSource(source: string, maxChars = MAX_SOURCE_CHARS): string {
  const len = source.length;
  const parts: string[] = [];
  let outLen = 0;
  let copied = 0;
  let pos = 0;

  while (pos < len) {
    const cut = copied + (maxChars - outLen);
    // Any run starting at or after `cut - DATA_PREFIX_CHARS` keeps at least `cut - copied`
    // verbatim characters before its note, so output up to `maxChars` is already determined.
    if (pos >= cut - DATA_PREFIX_CHARS) break;
    const probe = pos + MIN_DATA_CHARS - 1;
    if (probe >= len) break;
    const code = source.charCodeAt(probe);
    if (code >= 128 || IS_DATA_CHAR[code] === 0) {
      pos = probe + 1;
      continue;
    }

    let runStart = probe;
    while (runStart > pos) {
      const prev = source.charCodeAt(runStart - 1);
      if (prev >= 128 || IS_DATA_CHAR[prev] === 0) break;
      runStart -= 1;
    }
    if (runStart >= cut - DATA_PREFIX_CHARS) break;

    const needEnd = runStart + MIN_DATA_CHARS;
    const checkEnd = needEnd < len ? needEnd : len;
    let runEnd = probe + 1;
    while (runEnd < checkEnd) {
      const next = source.charCodeAt(runEnd);
      if (next >= 128 || IS_DATA_CHAR[next] === 0) break;
      runEnd += 1;
    }

    if (runEnd === needEnd) {
      if (runEnd < len) {
        NON_DATA_CHAR_RE.lastIndex = runEnd;
        const match = NON_DATA_CHAR_RE.exec(source);
        runEnd = match ? match.index : len;
      }
      const prefixEnd = runStart + DATA_PREFIX_CHARS;
      const placeholder = `… [${formatMediaSize(runEnd - runStart)} of embedded data not shown] …`;
      parts.push(source.slice(copied, prefixEnd));
      outLen += prefixEnd - copied;
      if (outLen + placeholder.length > maxChars) {
        parts.push(placeholder.slice(0, maxChars - outLen));
        return `${parts.join('')}${TRUNCATED_NOTICE}`;
      }
      parts.push(placeholder);
      outLen += placeholder.length;
      copied = runEnd;
    }
    pos = runEnd + 1;
  }

  const cut = copied + (maxChars - outLen);
  if (len <= cut) {
    if (parts.length === 0) return source;
    parts.push(source.slice(copied));
    return parts.join('');
  }
  if (parts.length === 0) {
    return `${source.slice(0, cut)}${TRUNCATED_NOTICE}`;
  }
  parts.push(source.slice(copied, cut));
  return `${parts.join('')}${TRUNCATED_NOTICE}`;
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

function addDiagramNote(block: HTMLElement, text: string): void {
  if (!block.isConnected || block.querySelector('.iris-artifact-diagram-note')) return;
  const note = document.createElement('div');
  note.className = 'iris-artifact-diagram-note';
  note.textContent = text;
  block.append(note);
}

/**
 * Draw the Mermaid code blocks of a rendered document in place. A document without one
 * never loads Mermaid. A diagram that cannot be drawn keeps its source, with a note.
 * `isCurrent` says whether the document is still the one on screen.
 */
export async function renderMermaidBlocks(
  root: HTMLElement,
  isCurrent: () => boolean = () => true,
  load: () => Promise<Pick<Mermaid, 'render'>> = loadMermaid,
): Promise<number> {
  const blocks = findMermaidBlocks(root);
  if (blocks.length === 0) return 0;
  let mermaid: Pick<Mermaid, 'render'>;
  try {
    mermaid = await load();
  } catch {
    return 0;
  }
  let drawn = 0;
  for (const block of blocks) {
    if (!isCurrent() || !block.isConnected) break;
    const source = block.querySelector('code.language-mermaid')?.textContent ?? '';
    if (diagramReachesOut(source)) {
      addDiagramNote(block, 'This diagram loads files or styles from outside it, so its source is shown instead.');
      continue;
    }
    try {
      // A name the document cannot know: its links and styles would otherwise find the drawing.
      const id = `iris-diagram-${crypto.getRandomValues(new Uint32Array(3)).join('-')}`;
      const { svg } = await mermaid.render(id, source);
      if (!isCurrent() || !block.isConnected) break;
      const figure = document.createElement('div');
      figure.className = 'iris-artifact-diagram';
      figure.dataset.diagram = 'mermaid';
      // Mermaid sanitizes the SVG itself at the strict security level.
      figure.append(...diagramNodes(svg));
      block.replaceWith(figure);
      drawn += 1;
    } catch {
      addDiagramNote(block, 'This diagram could not be drawn. Its source is shown instead.');
    }
  }
  return drawn;
}
