import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import go from 'highlight.js/lib/languages/go';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdownLang from 'highlight.js/lib/languages/markdown';
import powershell from 'highlight.js/lib/languages/powershell';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { Marked, type Token, type Tokens } from 'marked';
import { artifactLinkTarget, artifactPathFromCode, cleanArtifactTarget, isBareFileName } from './artifacts';
import { fileIcon } from './fileIcons';
import {
  isLocalMediaTarget,
  isRemoteHttpUrl,
  mediaBasename,
  parseMediaDirectiveAt,
  type InlineMediaKind,
} from './inlineMedia';
import { remoteAddress, remoteMediaButton, type RemoteMedia } from './remoteMedia.svelte';
import { closedHtml, ReplySlots, sanitizeCodeHtml, sanitizeReplyHtml } from './replyHtml';

hljs.registerLanguage('bash', bash);
hljs.registerLanguage('sh', bash);
hljs.registerLanguage('shell', bash);
hljs.registerLanguage('css', css);
hljs.registerLanguage('diff', diff);
hljs.registerLanguage('go', go);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('js', javascript);
hljs.registerLanguage('json', json);
hljs.registerLanguage('markdown', markdownLang);
hljs.registerLanguage('md', markdownLang);
hljs.registerLanguage('powershell', powershell);
hljs.registerLanguage('ps1', powershell);
hljs.registerLanguage('pwsh', powershell);
hljs.registerLanguage('python', python);
hljs.registerLanguage('py', python);
hljs.registerLanguage('rust', rust);
hljs.registerLanguage('rs', rust);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('ts', typescript);
hljs.registerLanguage('html', xml);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('svelte', xml);
hljs.registerLanguage('yaml', yaml);
hljs.registerLanguage('yml', yaml);

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

interface IrisMediaToken extends Tokens.Generic {
  type: 'irisMedia';
  raw: string;
  path: string;
  kind: InlineMediaKind;
}

function renderMediaSlot(path: string, kind: InlineMediaKind, alt = ''): string {
  const name = mediaBasename(path);
  const encodedPath = encodeURIComponent(path);
  const altAttr = alt ? ` data-media-alt="${escapeHtml(alt)}"` : '';
  return `<span class="iris-media-slot" data-media-kind="${kind}" data-media-path="${encodedPath}" data-media-name="${escapeHtml(name)}"${altAttr}><span class="iris-media-loading">${escapeHtml(alt || name)}</span></span>`;
}

/** A picture, audio or video from the web: a button that loads it (see `remoteMedia.svelte.ts`). */
function renderRemoteMedia(media: RemoteMedia): string {
  return remoteMediaButton(document, media).outerHTML;
}

/** A picture the reply carries itself, or one the Artifacts tab reads from beside its document. */
function renderClickableImage(src: string, alt: string, title?: string | null): string {
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
  const safeSrc = escapeHtml(src);
  const srcAttr = EMBEDDED_IMAGE.test(src) ? ` src="${safeSrc}"` : '';
  const preview = /^[/\\]{2}/.test(src) ? '' : ` data-media-preview-url="${safeSrc}"`;
  return `<img${srcAttr} alt="${escapeHtml(alt || 'Image')}" loading="lazy" class="iris-md-img"${preview}${titleAttr} />`;
}

const EMBEDDED_IMAGE = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i;

/** The controls of the text being rendered (`replyHtml.ts`). */
let slots = new ReplySlots();

/** Up to this length a file name or a command stays on one line; a longer one may need two. */
const UNBROKEN_CHARS = 28;

function unbroken(text: string): Record<string, string> {
  return text.length <= UNBROKEN_CHARS ? { 'data-unbroken': '' } : {};
}

/**
 * Native buttons form atomic boxes, and even a focusable inline wrapper can
 * swallow drag selection at a label's edges in Chromium. Keep the label in
 * text flow. The empty button provides keyboard activation without adding
 * anything to the text copied from the message.
 */
function renderArtifactLink(target: string, labelHtml: string, label: string, byName = false): string {
  const action = `Open ${target} in Artifacts`;
  const attributes = {
    class: 'iris-artifact-link',
    'data-artifact-path': encodeURIComponent(target),
    title: action,
    'data-file-icon': fileIcon(target),
    ...unbroken(label),
    // Named without its folder, so that it may not be where the path says.
    ...(byName ? { 'data-by-name': '' } : {}),
  };
  const mark = slots.mark(attributes, `<button type="button" aria-label="${escapeHtml(action)}"></button>`);
  return `<span ${mark}>${labelHtml}</span>`;
}

// Preserve local destinations that have no Artifacts viewer. The sanitizer removes
// relative hrefs, and the link label need not name the file or folder it points at.
function revealAttribute(raw: string, inline = false): string {
  const path = cleanArtifactTarget(raw);
  if (!path || /^(?:[/\\]{2}|[?#])/.test(path)) return '';
  if (inline && (!/[/\\]/.test(path) || /^-|\s+[/\\]|[<>|"*?{}=;$]/.test(path))) return '';
  return ` ${slots.mark({ 'data-reveal-path': encodeURIComponent(path) })}`;
}

function decodeMarkdownLocalHref(href: string): string {
  if (/^file:\/\//i.test(href)) return href;
  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
}

/** Longest language name in the header of a code block. */
const CODE_LABEL_MAX = 40;

/** Above this many characters a chat code block stays plain escaped text so highlighting cannot stall the UI. */
export const MAX_HIGHLIGHT_BLOCK_CHARS = 32_000;
/** Above this many characters on a single line (e.g. minified JSON/JS) highlighting is skipped. */
export const MAX_HIGHLIGHT_LINE_CHARS = 2_000;
/**
 * Total characters highlighted synchronously in one `renderMarkdown` pass. Further highlightable
 * blocks keep escaped text with `data-hljs-pending` so `ReplyMarkdown` colours them near the viewport.
 */
export const MAX_SYNC_HIGHLIGHT_CHARS = 16_000;

/** The language a fence names, as its header shows it: short and plain, so it cannot pass for code. */
function codeLabel(lang: string): string {
  const plain = lang.replace(/[^\x21-\x7e]/g, '');
  return plain.length > CODE_LABEL_MAX ? `${plain.slice(0, CODE_LABEL_MAX - 1)}…` : plain || 'text';
}

/** How a language is written in the header; any other keeps the name the fence gives it. */
const LANGUAGE_NAMES = new Map(
  Object.entries({
    bash: 'Shell', sh: 'Shell', shell: 'Shell', css: 'CSS', diff: 'Diff', go: 'Go',
    javascript: 'JavaScript', js: 'JavaScript', json: 'JSON', markdown: 'Markdown', md: 'Markdown',
    mermaid: 'Mermaid', powershell: 'PowerShell', ps1: 'PowerShell', pwsh: 'PowerShell',
    python: 'Python', py: 'Python', rust: 'Rust', rs: 'Rust', sql: 'SQL', svelte: 'Svelte',
    typescript: 'TypeScript', ts: 'TypeScript', html: 'HTML', xml: 'XML', yaml: 'YAML', yml: 'YAML',
  }),
);
/** Fences that name no language: the header has nothing to say about them. */
const PLAIN_LABELS = new Set(['text', 'txt', 'plain', 'plaintext', 'ascii']);

/** The characters that draw lines and boxes, and with them the arrows between boxes. */
const LINE_ART = /[\u2500-\u257f]/;
const LINE_ART_RUN = /[\u2500-\u257f\u2190-\u2193\u25b2\u25b6\u25ba\u25bc\u25c0\u25c4]+/g;
/** The upper corners of a box. A file tree has none. */
const BOX_CORNER = /[\u250c-\u2513\u2552-\u2557\u256d\u256e]/;

/** What a code block is besides its code, as the attributes that show it. */
export interface CodeMarks {
  /** `diagram`: boxes drawn in text. `lines`: other line art, such as a file tree. */
  art: 'diagram' | 'lines' | null;
  /** The numbers beside the code, one per line; empty for none. */
  numbers: string;
}

let numberColumn = '1';
let numberCount = 1;
/** `1\n2\n3`: kept from one call to the next, because a block that is written asks at every delta. */
function lineNumbers(count: number): string {
  if (count < numberCount) {
    numberColumn = '1';
    numberCount = 1;
  }
  while (numberCount < count) numberColumn += `\n${++numberCount}`;
  return numberColumn;
}

/** The lines of a diff have numbers of their own, which these would be taken for. */
function isNumbered(label: string): boolean {
  return !PLAIN_LABELS.has(label) && label !== 'diff';
}

function codeMarks(label: string, code: string): CodeMarks {
  if (PLAIN_LABELS.has(label)) {
    const art = !LINE_ART.test(code) ? null : BOX_CORNER.test(code) ? 'diagram' : 'lines';
    return { art, numbers: '' };
  }
  let count = 1;
  if (isNumbered(label)) for (let at = code.indexOf('\n'); at >= 0; at = code.indexOf('\n', at + 1)) count += 1;
  return { art: null, numbers: count > 1 ? lineNumbers(count) : '' };
}

/** What the header calls a block. */
function codeTitle(label: string, art: CodeMarks['art']): string {
  return art === 'diagram' ? 'Diagram' : (LANGUAGE_NAMES.get(label) ?? label);
}

/** Brings the frame of a block that is still written up to date with its code. */
export function dressCodeBlock(block: Element, { art, numbers }: CodeMarks): void {
  if ((block.getAttribute('data-art') ?? null) !== art) {
    if (art) block.setAttribute('data-art', art);
    else block.removeAttribute('data-art');
    const title = block.querySelector('.iris-code-lang');
    if (title) title.textContent = codeTitle(block.getAttribute('data-language') ?? 'text', art);
  }
  const column = block.querySelector(':scope > pre > .iris-code-numbers');
  if (column && column.getAttribute('data-numbers') !== numbers) column.setAttribute('data-numbers', numbers);
}

/** Plain text, with its line art marked so that it can be drawn apart from the words. */
function plainHtml(code: string): string {
  const html = escapeHtml(code);
  if (!canHighlightBlock(code) || !LINE_ART.test(code)) return html;
  return html.replace(LINE_ART_RUN, (run) => `<span class="iris-code-art">${run}</span>`);
}

function hasOversizedLine(code: string): boolean {
  let start = 0;
  while (start < code.length) {
    const end = code.indexOf('\n', start);
    if (end < 0) return code.length - start > MAX_HIGHLIGHT_LINE_CHARS;
    if (end - start > MAX_HIGHLIGHT_LINE_CHARS) return true;
    start = end + 1;
  }
  return false;
}

function canHighlightBlock(code: string): boolean {
  return code.length > 0 && code.length <= MAX_HIGHLIGHT_BLOCK_CHARS && !hasOversizedLine(code);
}

/** True when a fenced code token has no matching closing fence yet (e.g. still streaming). */
function isUnclosedFence(token: Tokens.Code): boolean {
  if (token.codeBlockStyle === 'indented') return false;
  const open = /^ {0,3}(`{3,}|~{3,})/.exec(token.raw);
  if (!open) return false;
  const fence = open[1];
  const rest = token.raw.slice(open[0].length);
  const firstBreak = rest.indexOf('\n');
  if (firstBreak < 0) return true;
  const trimmed = rest.slice(firstBreak + 1).replace(/[\r\n]+$/, '');
  const lastBreak = trimmed.lastIndexOf('\n');
  const lastLine = (lastBreak < 0 ? trimmed : trimmed.slice(lastBreak + 1)).replace(/\r$/, '');
  const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lastLine);
  return !(close && close[1][0] === fence[0] && close[1].length >= fence.length);
}

/** The language a fence names, the header text for it, and the code as it is shown. */
function readFence(token: Tokens.Code): { lang: string; label: string; code: string } {
  const lang = (token.lang ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  // Marks that make a line read in another order than it runs.
  return { lang, label: codeLabel(lang), code: token.text.replace(/[\u202a-\u202e\u2066-\u2069]/g, '\ufffd') };
}

/** `complete`: nothing is open at the end of `code`, so what follows is highlighted on its own. */
function highlight(code: string, lang: string): { html: string; complete: boolean } {
  if (!lang || !hljs.getLanguage(lang) || !canHighlightBlock(code)) {
    return { html: PLAIN_LABELS.has(codeLabel(lang)) ? plainHtml(code) : escapeHtml(code), complete: true };
  }
  const result = hljs.highlight(code, { language: lang, ignoreIllegals: true });
  return { html: sanitizeCodeHtml(result.value), complete: !result._top?.parent };
}

/** Copy and the menu read the code that is on screen (`codeBlock.ts`), so it is not repeated here. */
function codeBlock(label: string, code: string, codeHtml: string, pendingAttr = ''): string {
  const { art, numbers } = codeMarks(label, code);
  const artAttr = art ? ` data-art="${art}"` : '';
  // The numbers are drawn from an attribute: they are no text, so no copy or selection takes them.
  const column = isNumbered(label)
    ? `<span class="iris-code-numbers" aria-hidden="true" data-numbers="${numbers}"></span>`
    : '';
  return `<div class="iris-code-block" data-language="${escapeHtml(label)}"${artAttr}><div class="iris-code-header"><span class="iris-code-lang">${escapeHtml(codeTitle(label, art))}</span><button type="button" class="iris-code-copy">Copy</button></div><pre>${column}<code class="hljs language-${escapeHtml(label)}"${pendingAttr}>${codeHtml}</code></pre></div>`;
}

/**
 * How many links are being rendered around the current inline text. A file path written as
 * inline code inside a link must stay plain code so only the outer destination is actionable.
 */
let linkDepth = 0;
/** Per-render state reset around every synchronous `markedInstance.parse` call. */
let renderStreaming = false;
let highlightedChars = 0;

const markedInstance = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    code(token: Tokens.Code): string {
      const { lang, label, code } = readFence(token);
      let highlighted: string;
      let pendingAttr = '';
      if (lang && hljs.getLanguage(lang) && canHighlightBlock(code)) {
        if (renderStreaming && isUnclosedFence(token)) {
          highlighted = escapeHtml(code);
        } else if (highlightedChars === 0 || highlightedChars + code.length <= MAX_SYNC_HIGHLIGHT_CHARS) {
          highlighted = highlight(code, lang).html;
          highlightedChars += code.length;
        } else {
          highlighted = escapeHtml(code);
          pendingAttr = ` data-hljs-pending="${escapeHtml(lang)}"`;
        }
      } else {
        highlighted = highlight(code, lang).html;
      }
      return slots.place(codeBlock(label, code, highlighted, pendingAttr), 'div');
    },
    html(token: Tokens.HTML | Tokens.Tag): string {
      return closedHtml(token.text);
    },
    checkbox({ checked }: Tokens.Checkbox): string {
      return `${slots.place(`<input ${checked ? 'checked="" ' : ''}disabled="" type="checkbox">`)} `;
    },
    table(token: Tokens.Table): string {
      const headerCells = token.header
        .map((cell, i) => {
          const align = token.align[i] ? ` style="text-align:${token.align[i]}"` : '';
          return `<th${align}>${this.parser.parseInline(cell.tokens)}</th>`;
        })
        .join('');
      const bodyRows = token.rows
        .map((row) => {
          const cells = row
            .map((cell, i) => {
              const align = token.align[i] ? ` style="text-align:${token.align[i]}"` : '';
              return `<td${align}>${this.parser.parseInline(cell.tokens)}</td>`;
            })
            .join('');
          return `<tr>${cells}</tr>`;
        })
        .join('');
      return `<div ${slots.mark({ class: 'iris-table-wrap' })}><table><thead><tr>${headerCells}</tr></thead><tbody>${bodyRows}</tbody></table></div>`;
    },
    link(token: Tokens.Link): string {
      const href = token.href ?? '';
      let label: string;
      linkDepth += 1;
      try {
        label = this.parser.parseInline(token.tokens);
      } finally {
        linkDepth -= 1;
      }
      const artifact = artifactLinkTarget(href);
      if (artifact) return renderArtifactLink(artifact, label, token.text);
      const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : '';
      return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"${titleAttr}${revealAttribute(href)}>${label}</a>`;
    },
    codespan(token: Tokens.Codespan): string {
      const artifact = linkDepth === 0 ? artifactPathFromCode(token.text) : null;
      // Soft breaks preserve the text node contents used by selection and copy.
      const breakable = (text: string) => escapeHtml(text).replace(/[/\\]/g, '$&<wbr>');
      if (artifact) {
        const name = Math.max(token.text.lastIndexOf('/'), token.text.lastIndexOf('\\')) + 1;
        const folder = name
          ? `<span ${slots.mark({ class: 'iris-file-folder' })}>${breakable(token.text.slice(0, name))}</span>`
          : '';
        const code = `<code>${folder}${escapeHtml(token.text.slice(name))}</code>`;
        return renderArtifactLink(artifact, code, token.text, isBareFileName(artifact));
      }
      const attr = linkDepth ? '' : revealAttribute(token.text, true);
      if (attr) return `<code${attr}>${breakable(token.text)}</code>`;
      // Only text with a place to end a line at needs to be kept on one.
      const whole = /[\s-]/.test(token.text) && token.text.length <= UNBROKEN_CHARS;
      return `<code${whole ? ` ${slots.mark(unbroken(token.text))}` : ''}>${escapeHtml(token.text)}</code>`;
    },
    image(token: Tokens.Image): string {
      const href = (token.href ?? '').trim();
      const alt = token.text ?? '';
      if (isLocalMediaTarget(href)) {
        return slots.place(renderMediaSlot(decodeMarkdownLocalHref(href), 'image', alt));
      }
      const url = remoteAddress(href);
      return slots.place(
        url
          ? renderRemoteMedia({ kind: 'image', url, label: alt, title: token.title ?? undefined })
          : renderClickableImage(href, alt, token.title),
      );
    },
  },
  extensions: [
    {
      name: 'irisMedia',
      level: 'inline',
      start(src: string) {
        const match = /[`"'*_]{0,2}MEDIA:/i.exec(src);
        return match ? match.index : undefined;
      },
      tokenizer(src: string): IrisMediaToken | undefined {
        const parsed = parseMediaDirectiveAt(src);
        if (!parsed) return undefined;
        return {
          type: 'irisMedia',
          raw: parsed.raw,
          path: parsed.path,
          kind: parsed.kind,
        };
      },
      renderer(token: Token): string {
        const media = token as IrisMediaToken;
        const url = isRemoteHttpUrl(media.path) ? remoteAddress(media.path) : null;
        if (url) {
          const name = mediaBasename(media.path);
          if (media.kind !== 'file') {
            const button = renderRemoteMedia({ kind: media.kind, url, label: name });
            return slots.place(`<span class="iris-media-block">${button}</span>`);
          }
          return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(name)}</a>`;
        }
        return slots.place(renderMediaSlot(media.path, media.kind));
      },
    },
  ],
});

const RENDER_CACHE_LIMIT = 2000;
const renderCache = new Map<string, string>();

/** Control characters other than tab and line ends: unseen on screen, and acted on by a terminal. */
const CONTROLS = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

/** Text with its control characters replaced by a sign for each, so that a copy holds what is seen. */
function showControls(source: string): string {
  return source.replace(CONTROLS, (char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 ? String.fromCharCode(0x2400 + code) : code === 0x7f ? '\u2421' : '\ufffd';
  });
}

function renderUncached(source: string, streaming = false): string {
  // Sanitizing needs a document. Without one nothing is trusted to be HTML.
  if (typeof window === 'undefined') return `<p>${escapeHtml(source)}</p>`;
  const text = showControls(source);
  slots = new ReplySlots();
  renderStreaming = streaming;
  highlightedChars = 0;
  let parsed: string;
  try {
    parsed = markedInstance.parse(text, { async: false }) as string;
  } finally {
    renderStreaming = false;
    highlightedChars = 0;
  }
  const html = sanitizeReplyHtml(parsed, slots);
  return html ?? `<p style="white-space:pre-wrap">${escapeHtml(text)}</p>`;
}

export interface RenderMarkdownOptions {
  cache?: boolean;
  /** True while the source is still arriving; skips highlighting unclosed fences until they close or settle. */
  streaming?: boolean;
}

/**
 * Renders Markdown to sanitized HTML. Results are kept in a small bounded cache so
 * re-rendering an unchanged message or block (history reloads, session switches,
 * settled blocks of a streaming reply) costs a map lookup. Pass `cache: false` for
 * text that is still growing, so intermediate states do not fill the cache.
 */
export function renderMarkdown(source: string, options: RenderMarkdownOptions = {}): string {
  if (!source) return '';
  const streaming = Boolean(options.streaming);
  if (options.cache === false || streaming) return renderUncached(source, streaming);
  const hit = renderCache.get(source);
  if (hit !== undefined) {
    // Refresh recency so long-lived entries survive eviction.
    renderCache.delete(source);
    renderCache.set(source, hit);
    return hit;
  }
  const html = renderUncached(source, false);
  renderCache.set(source, html);
  if (renderCache.size > RENDER_CACHE_LIMIT) {
    const oldest = renderCache.keys().next().value;
    if (oldest !== undefined) renderCache.delete(oldest);
  }
  return html;
}

/** Highlights a deferred `code[data-hljs-pending]` element emitted by `renderMarkdown` when it nears view. */
export function highlightPendingCodeElement(el: HTMLElement): boolean {
  const lang = el.dataset.hljsPending;
  if (!lang) return false;
  delete el.dataset.hljsPending;
  if (!hljs.getLanguage(lang)) return false;
  const code = el.textContent ?? '';
  if (!canHighlightBlock(code)) return false;
  el.innerHTML = sanitizeCodeHtml(hljs.highlight(code, { language: lang, ignoreIllegals: true }).value);
  return true;
}

/** A code block at the end of a growing reply, for `OpenCode.draw`. */
export interface OpenCodeHtml {
  /** The block without its code. */
  frame: string;
  /** HTML of the lines that stay as they are; the array only ever grows. */
  lines: string[];
  /** HTML of what follows them. */
  rest: string;
  /** What the frame shows about the code so far, for `dressCodeBlock`. */
  marks: CodeMarks;
}

/** From this many characters on, the first lines of an open code block are set aside. */
const OPEN_CODE_MAX = 1600;
/** How much code is looked at past a line before it is set aside. */
const OPEN_CODE_AHEAD = 600;

/** Highlights a code block while it is written, starting each time after the lines it is done with. */
class OpenCode {
  private blockStart = -1;
  private lang = '';
  private done = '';
  private lines: string[] = [];
  private tryAt = OPEN_CODE_MAX;

  reset(): void {
    this.blockStart = -1;
    this.lang = '';
    this.done = '';
    this.lines = [];
    this.tryAt = OPEN_CODE_MAX;
  }

  draw(token: Tokens.Code, start: number): OpenCodeHtml {
    const { lang, label, code } = readFence(token);
    if (start !== this.blockStart || lang !== this.lang || !code.startsWith(this.done)) {
      this.blockStart = start;
      this.lang = lang;
      this.done = '';
      this.lines = [];
      this.tryAt = OPEN_CODE_MAX;
    }
    const open = code.slice(this.done.length);
    let rest = highlight(open, lang).html;
    if (open.length > this.tryAt) {
      const cut = open.lastIndexOf('\n', open.length - OPEN_CODE_AHEAD) + 1;
      const before = highlight(open.slice(0, cut), lang);
      const after = highlight(open.slice(cut), lang);
      if (cut && before.complete && before.html + after.html === rest) {
        this.done += open.slice(0, cut);
        this.lines.push(before.html);
        this.tryAt = OPEN_CODE_MAX;
        rest = after.html;
      } else {
        // Inside a long comment or string: look again when there is a quarter more of it.
        this.tryAt = open.length * 1.25;
      }
    }
    return { frame: codeBlock(label, '', ''), lines: this.lines, rest, marks: codeMarks(label, code) };
  }
}

export type ReplyPiece = string | OpenCodeHtml;

/** The HTML of `pieces` once they are drawn. */
export function joinPieces(pieces: ReplyPiece[]): string {
  return pieces
    .map((piece) => {
      if (typeof piece === 'string') return piece;
      if (typeof document === 'undefined') return piece.frame;
      const block = document.createElement('template');
      block.innerHTML = piece.frame;
      const code = block.content.querySelector('code');
      if (!code) return piece.frame;
      code.innerHTML = piece.lines.join('') + piece.rest;
      dressCodeBlock(block.content.firstElementChild!, piece.marks);
      return block.innerHTML;
    })
    .join('');
}

/** One or more top-level blocks of a growing reply whose HTML no other block changes. */
interface Piece {
  /** How much of the reply it covers. */
  length: number;
  /** What the lexer read there. The same source can be read differently once more text follows. */
  read: string;
  /** Ends in a paragraph without a blank line after it: how the next line is read depends on it. */
  joins: boolean;
  html: ReplyPiece;
}

/** Tags that act on the whole document, wherever they are written. */
const DOCUMENT_TAG = /<\/?(?:html|head|body|frameset)\b/i;

/** The last HTML tag or block written inside `token`. */
function lastHtml(token: Token): Tokens.HTML | Tokens.Tag | undefined {
  let last: Tokens.HTML | Tokens.Tag | undefined;
  if (token.raw.includes('<')) {
    markedInstance.walkTokens([token], (inner) => {
      if (inner.type === 'html') last = inner as Tokens.HTML | Tokens.Tag;
    });
  }
  return last;
}

/**
 * Whether what comes after `tokens` ends up inside an element that HTML in them leaves open.
 * `follows` as in `sanitizeReplyHtml`.
 */
function leavesOpen(tokens: Token[], follows: boolean): boolean {
  slots = new ReplySlots();
  const next = '<iris-next>.</iris-next>';
  const page = `${follows ? '<p>.</p>' : ''}${markedInstance.parser(tokens)}${next}`;
  return new DOMParser().parseFromString(page, 'text/html').body.lastElementChild?.outerHTML !== next;
}

/**
 * The HTML of a reply that is still being written, in pieces. Joined they are what
 * `renderMarkdown` gives for the same text, and a finished block keeps its piece, so each update
 * parses, sanitizes and draws only the blocks at the end that more text can still change.
 *
 * Text that reaches across blocks stays together: HTML left open takes in what follows until it is
 * closed. A link definition, which any other block can refer to, makes the reply one piece.
 *
 * A code block at the end is one block however long it gets, so while it is written it comes as
 * `OpenCodeHtml`, of which only the end changes. Any other HTML is sanitized as in `renderMarkdown`.
 */
export class ReplyStream {
  /** The reply so far, as the lexer reads it. */
  private source = '';
  private pieces: Piece[] = [];
  /** How many pieces more text cannot change, and where the text after them starts. */
  private settled = 0;
  private settledAt = 0;
  /** HTML left open is known not to be closed before this place. */
  private openUntil = 0;
  private openCode = new OpenCode();
  private html: ReplyPiece[] = [];

  /** Clears all incremental state so the next `draw` starts fresh. */
  reset(): void {
    this.restart();
    this.html = [];
  }

  /** The pieces for `text`. The same array comes back when none of them changed. */
  draw(text: string, streaming: boolean): ReplyPiece[] {
    let html: ReplyPiece[];
    try {
      html = streaming || this.source ? this.grow(text) : [];
    } catch {
      this.restart();
      html = [renderMarkdown(text, { cache: !streaming })];
    }
    if (!streaming) {
      // The finished reply is always the whole text rendered at once.
      const whole = renderMarkdown(text);
      if (joinPieces(html) !== whole) {
        this.restart();
        html = [whole];
      }
    }
    if (html.length !== this.html.length || html.some((piece, i) => piece !== this.html[i])) this.html = html;
    return this.html;
  }

  private restart(): void {
    this.source = '';
    this.pieces = [];
    this.settled = this.settledAt = this.openUntil = 0;
    this.openCode.reset();
  }

  private grow(text: string): ReplyPiece[] {
    if (typeof window === 'undefined') return [renderMarkdown(text, { cache: false })];
    const source = showControls(text).replace(/\x0d\n?/g, '\n');
    if (!source.startsWith(this.source)) this.restart();
    this.source = source;
    // A line can still join the block before it until it and the next one are complete, as the
    // header of a table does. So more text changes no block that ends before the last two lines.
    const lastNewline = source.lastIndexOf('\n');
    const complete = lastNewline > 0 ? source.lastIndexOf('\n', lastNewline - 1) : -1;
    const tail = this.readTail(complete);
    if (!tail) {
      this.restart();
      return [renderMarkdown(text, { cache: false })];
    }
    this.pieces.splice(this.settled, Infinity, ...tail);
    let end = this.settledAt;
    for (const [i, piece] of this.pieces.entries()) {
      if (i < this.settled) continue;
      if (typeof piece.html !== 'string') break;
      end += piece.length;
      if (end > complete) break;
      if (piece.joins) continue;
      this.settledAt = end;
      this.settled = i + 1;
    }
    return this.pieces.map((piece) => piece.html);
  }

  /** The pieces after the settled ones; null when the reply can only be rendered whole. */
  private readTail(complete: number): Piece[] | null {
    const tokens = markedInstance.lexer(this.source.slice(this.settledAt));
    if (Object.keys(tokens.links).length > 0) return null;
    const pieces: Piece[] = [];
    let follows = this.pieces.slice(0, this.settled).some((piece) => piece.html);
    let end = this.settledAt;
    let usedOpenCode = false;
    for (let at = 0; at < tokens.length; ) {
      const group: Token[] = [];
      const start = end;
      let read = '';
      let open = false;
      do {
        const token = tokens[at++];
        group.push(token);
        read += `${token.type}\0${token.raw}\0${'text' in token ? token.text : ''}\0`;
        end += token.raw.length;
        const html = lastHtml(token);
        if (html) {
          if (DOCUMENT_TAG.test(token.raw)) return null;
          // An open `<a>` also changes how the lexer reads addresses further on.
          open = end <= this.openUntil || ('inLink' in html && html.inLink) || leavesOpen(group, follows);
          if (open && end <= complete) this.openUntil = end;
        }
      } while (at < tokens.length && (open || tokens[at].type === 'space'));

      let piece = this.pieces[this.settled + pieces.length];
      const lastCode = at === tokens.length && group[0].type === 'code';
      if (lastCode) usedOpenCode = true;
      if (lastCode || piece?.read !== read || typeof piece.html !== 'string') {
        slots = new ReplySlots();
        const html = lastCode
          ? this.openCode.draw(group[0] as Tokens.Code, start)
          : sanitizeReplyHtml(markedInstance.parser(group), slots, follows);
        if (html === null) return null;
        piece = { length: end - start, read, joins: group.at(-1)!.type === 'paragraph', html };
      }
      pieces.push(piece);
      follows ||= piece.html !== '';
    }
    if (!usedOpenCode) this.openCode.reset();
    return pieces;
  }
}

/**
 * Incremental state for a trailing Markdown list (`<ul>`/`<ol>`/task list) or
 * multi-paragraph `<blockquote>` while a reply is actively streaming.
 *
 * Every rendered chunk still runs through `renderUncached` (`markedInstance` +
 * `sanitizeReplyHtml` / DOMPurify) so sanitization and Iris controls match
 * `renderMarkdown` byte-for-byte. Any ambiguity (tight->loose transition, nested
 * sub-lists, multi-line list items, fenced code, raw HTML, link/footnote defs,
 * non-append edits) fails closed and returns `null` so the caller falls back to
 * full `renderMarkdown`.
 */
export interface StreamingListBlockquoteSnapshot {
  readonly id: number;
  readonly tag: 'ul' | 'ol' | 'blockquote';
  readonly prefixHtml: string;
  readonly completedItems: readonly string[];
  readonly pendingHtml: string;
  readonly remoteMediaVersion: number;
  readonly hasMediaSlots: boolean;
  readonly revision: number;
}

const BULLET_ITEM_RE = /^([-*+]) {1,3}(.*)$/;
const ORDERED_ITEM_RE = /^(\d{1,9})([.)]) {1,3}(.*)$/;
const THEMATIC_BREAK_RE = /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const TASK_PREFIX_RE = /^\[[ xX]\] /;
const UNSAFE_BLOCK_LINE_RE =
  /^(?: {4}|\t| {0,3}(?:`{3,}|~{3,}|>|#{1,6}(?:[ \t]|$)|[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|\||\[[^\]]+\]:|[-*_:=| \t]+$))/;
const FOOTNOTE_DEF_LINE_RE = /^ {0,3}\[\^[^\]]+\]:/m;
const FENCE_MARKER_RE = /(?:^|\n) {0,3}(?:`{3,}|~{3,})/;
const LIST_OPEN_RE = /^<(ul|ol)(?: start="\d+")?>(\n?)/;
const LIST_CLOSE_RE = /<\/(ul|ol)>\n?$/;

interface ParsedListLine {
  kind: 'ul' | 'ol';
  marker: string;
  start: number | null;
  content: string;
}

function parseListLine(line: string): ParsedListLine | null {
  if (!line || THEMATIC_BREAK_RE.test(line)) return null;
  const bullet = BULLET_ITEM_RE.exec(line);
  if (bullet) {
    return { kind: 'ul', marker: bullet[1], start: null, content: bullet[2] };
  }
  const ordered = ORDERED_ITEM_RE.exec(line);
  if (ordered) {
    return {
      kind: 'ol',
      marker: ordered[2],
      start: Number.parseInt(ordered[1], 10),
      content: ordered[3],
    };
  }
  return null;
}

/** Linear-time check for raw HTML tags/comments outside backtick code spans. */
function hasRawHtmlOutsideCode(line: string): boolean {
  if (!line.includes('<')) return false;
  let i = 0;
  const len = line.length;
  while (i < len) {
    const ch = line.charCodeAt(i);
    if (ch === 96 /* ` */) {
      let backslashes = 0;
      for (let b = i - 1; b >= 0 && line.charCodeAt(b) === 92; b -= 1) backslashes += 1;
      if (backslashes % 2 === 0) {
        let ticks = 1;
        while (i + ticks < len && line.charCodeAt(i + ticks) === 96) ticks += 1;
        const close = line.indexOf('`'.repeat(ticks), i + ticks);
        i = close < 0 ? i + ticks : close + ticks;
        continue;
      }
    }
    if (ch === 60 /* < */ && i + 1 < len) {
      const next = line.charCodeAt(i + 1);
      if (
        (next >= 65 && next <= 90) ||
        (next >= 97 && next <= 122) ||
        next === 33 ||
        next === 47
      ) {
        return true;
      }
    }
    i += 1;
  }
  return false;
}

function isSafeListItemContent(content: string, allowEmptyTaskTail: boolean): boolean {
  if (!content.trim()) return false;
  if (UNSAFE_BLOCK_LINE_RE.test(content)) return false;
  const task = TASK_PREFIX_RE.exec(content);
  if (task) {
    const rest = content.slice(task[0].length);
    if (!rest.trim()) {
      if (!allowEmptyTaskTail) return false;
    } else if (UNSAFE_BLOCK_LINE_RE.test(rest)) {
      return false;
    }
  }
  return !hasRawHtmlOutsideCode(content);
}

function isPartialListMarker(line: string, kind: 'ul' | 'ol', marker: string): boolean {
  if (!line) return false;
  if (kind === 'ul') {
    if (line === marker) return true;
    return line.startsWith(marker) && /^[-*+] {1,3}$/.test(line);
  }
  if (/^\d{1,9}$/.test(line)) return true;
  const m = /^\d{1,9}([.)]) {0,3}$/.exec(line);
  return m !== null && m[1] === marker;
}

function isSafeQuoteLine(stripped: string): boolean {
  if (UNSAFE_BLOCK_LINE_RE.test(stripped)) return false;
  return !hasRawHtmlOutsideCode(stripped);
}

function hasUnsafeAstToken(tokens: readonly Token[] | undefined): boolean {
  if (!tokens) return false;
  for (const token of tokens) {
    if (token.type === 'html' || token.type === 'def') return true;
    const nested = (token as { tokens?: Token[] }).tokens;
    if (nested && hasUnsafeAstToken(nested)) return true;
    if (token.type === 'list') {
      for (const item of (token as Tokens.List).items) {
        if (hasUnsafeAstToken(item.tokens)) return true;
      }
    } else if (token.type === 'table') {
      const table = token as Tokens.Table;
      for (const cell of table.header) {
        if (hasUnsafeAstToken(cell.tokens)) return true;
      }
      for (const row of table.rows) {
        for (const cell of row) {
          if (hasUnsafeAstToken(cell.tokens)) return true;
        }
      }
    }
  }
  return false;
}

function extractListInnerHtml(html: string, expectedTag: 'ul' | 'ol', keepLeadingNewline: boolean): string | null {
  const open = LIST_OPEN_RE.exec(html);
  const close = LIST_CLOSE_RE.exec(html);
  if (!open || !close || open[1] !== expectedTag || close[1] !== expectedTag) return null;
  const innerStart = open[0].length - (keepLeadingNewline ? open[2].length : 0);
  const innerEnd = close.index;
  if (innerEnd < innerStart) return null;
  const inner = html.slice(innerStart, innerEnd);
  if (inner.includes(`</${expectedTag}>`)) return null;
  return inner;
}

function renderBlockquoteParagraphs(paragraphs: string[], keepLeadingNewline: boolean): string | null {
  const md = paragraphs.join('\n\n');
  if (!md) return '';
  const html = renderUncached(md);
  if (!html.startsWith('<p>') || !html.endsWith('</p>\n')) return null;
  return keepLeadingNewline ? `\n${html}` : html;
}

/** O(tail-line) pre-check so non-list / non-blockquote replies skip `marked.lexer` entirely. */
function hasTrailingListOrBlockquoteTail(source: string): boolean {
  let end = source.length;
  if (end === 0) return false;
  if (source.charCodeAt(end - 1) === 10) end -= 1;
  if (end === 0) return false;
  const line2Start = source.lastIndexOf('\n', end - 1) + 1;
  if (line2Start === 0) return false;
  const line2 = source.slice(line2Start, end);
  if (!line2) return false;
  const c2 = line2.charCodeAt(0);
  const line1End = line2Start - 1;
  const line1Start = line1End > 0 ? source.lastIndexOf('\n', line1End - 1) + 1 : 0;
  const line1 = source.slice(line1Start, line1End);
  if (c2 === 62 /* > */) {
    if (!line1 || line1.charCodeAt(0) !== 62) return false;
    const s2 = (line2.charCodeAt(1) === 32 ? line2.slice(2) : line2.slice(1)).trim();
    const s1 = (line1.charCodeAt(1) === 32 ? line1.slice(2) : line1.slice(1)).trim();
    return s1 === '' || s2 === '';
  }
  if (c2 === 45 || c2 === 42 || c2 === 43 || (c2 >= 48 && c2 <= 57)) {
    const p2 = parseListLine(line2);
    if (!p2) return false;
    const p1 = parseListLine(line1);
    return p1 !== null && p1.kind === p2.kind && p1.marker === p2.marker;
  }
  return false;
}

/** Checks whether a newly appended delta introduced a non-list/non-quote boundary line. */
function deltaBreaksBlock(delta: string, kind: 'code' | 'list' | 'blockquote'): boolean {
  if (kind === 'code') return FENCE_MARKER_RE.test(delta);
  let pos = 0;
  while (pos < delta.length) {
    const nl = delta.indexOf('\n', pos);
    const line = nl < 0 ? delta.slice(pos) : delta.slice(pos, nl);
    pos = nl < 0 ? delta.length : nl + 1;
    if (!line.trim()) continue;
    if (kind === 'blockquote') {
      if (line.charCodeAt(0) !== 62) return true;
    } else {
      const c = line.charCodeAt(0);
      const indented = c === 32 || c === 9;
      if (!indented && !parseListLine(line)) return true;
    }
  }
  return false;
}

export class StreamingListBlockquote {
  private nextId = 0;
  private mode: 'idle' | 'list' | 'blockquote' = 'idle';
  private id = 0;
  private tag: 'ul' | 'ol' | 'blockquote' = 'ul';
  private markerChar = '';
  private prefixHtml = '';
  private cursor = 0;
  private completedItems: string[] = [];
  private pendingHtml = '';
  private remoteMediaVersion = 0;
  private hasMediaSlots = false;
  private revision = 0;
  private lastSource = '';
  private snapshot: StreamingListBlockquoteSnapshot | null = null;
  private blocked: 'code' | 'list' | 'blockquote' | null = null;
  private blockedCheckedTo = 0;

  reset(): void {
    this.mode = 'idle';
    this.prefixHtml = '';
    this.cursor = 0;
    this.completedItems = [];
    this.pendingHtml = '';
    this.remoteMediaVersion = 0;
    this.hasMediaSlots = false;
    this.revision = 0;
    this.lastSource = '';
    this.snapshot = null;
    this.blocked = null;
    this.blockedCheckedTo = 0;
  }

  update(source: string): StreamingListBlockquoteSnapshot | null {
    if (!source || typeof window === 'undefined' || source.includes('\r')) {
      this.reset();
      return null;
    }
    if (source === this.lastSource) return this.snapshot;

    const isAppend = this.lastSource.length > 0 && source.startsWith(this.lastSource);

    if (this.mode !== 'idle') {
      if (!isAppend) {
        this.reset();
        this.lastSource = source;
        return null;
      }
      const ok = this.mode === 'list' ? this.advanceList(source) : this.advanceBlockquote(source);
      if (!ok) {
        const prevMode = this.mode;
        const delta = source.slice(this.lastSource.length);
        this.reset();
        this.lastSource = source;
        if (!deltaBreaksBlock(delta, prevMode)) {
          this.blocked = prevMode;
          this.blockedCheckedTo = source.length;
        }
        return null;
      }
      this.lastSource = source;
      this.revision += 1;
      this.snapshot = this.buildSnapshot();
      return this.snapshot;
    }

    if (!isAppend) {
      this.blocked = null;
      this.blockedCheckedTo = 0;
    } else if (this.blocked !== null) {
      const delta = source.slice(this.blockedCheckedTo);
      this.blockedCheckedTo = source.length;
      if (!deltaBreaksBlock(delta, this.blocked)) {
        this.lastSource = source;
        return null;
      }
      this.blocked = null;
    }

    if (!hasTrailingListOrBlockquoteTail(source)) {
      this.lastSource = source;
      return null;
    }

    const entered = this.tryEnter(source);
    this.lastSource = source;
    return entered;
  }

  private recordMedia(html: string): void {
    if (!html) return;
    if (html.includes('iris-media-slot')) this.hasMediaSlots = true;
    if (html.includes('data-remote-media')) this.remoteMediaVersion += 1;
  }

  private buildSnapshot(): StreamingListBlockquoteSnapshot {
    return {
      id: this.id,
      tag: this.tag,
      prefixHtml: this.prefixHtml,
      completedItems: this.completedItems,
      pendingHtml: this.pendingHtml,
      remoteMediaVersion: this.remoteMediaVersion,
      hasMediaSlots: this.hasMediaSlots,
      revision: this.revision,
    };
  }

  private tryEnter(source: string): StreamingListBlockquoteSnapshot | null {
    const tokens = markedInstance.lexer(showControls(source));
    if (tokens.length === 0 || Object.keys(tokens.links).length > 0) return null;
    const last = tokens[tokens.length - 1];
    if (last.type === 'code') {
      this.blocked = 'code';
      this.blockedCheckedTo = source.length;
      return null;
    }
    if (last.type !== 'list' && last.type !== 'blockquote') return null;
    if (!source.endsWith(last.raw)) return null;
    if (hasUnsafeAstToken(tokens.slice(0, -1))) return null;

    const containerStart = source.length - last.raw.length;
    const prefix = source.slice(0, containerStart);
    if (prefix && FOOTNOTE_DEF_LINE_RE.test(prefix)) return null;

    if (last.type === 'list') {
      const list = last as Tokens.List;
      if (list.loose || list.items.length < 2 || (list.ordered && list.start !== 1)) {
        this.blocked = 'list';
        this.blockedCheckedTo = source.length;
        return null;
      }
      const nl = last.raw.indexOf('\n');
      const firstLine = nl < 0 ? last.raw : last.raw.slice(0, nl);
      const first = parseListLine(firstLine);
      if (!first || (first.kind === 'ol') !== list.ordered) {
        this.blocked = 'list';
        this.blockedCheckedTo = source.length;
        return null;
      }
      this.mode = 'list';
      this.tag = list.ordered ? 'ol' : 'ul';
      this.markerChar = first.marker;
      this.cursor = containerStart;
      this.completedItems = [];
      this.pendingHtml = '';
      this.remoteMediaVersion = 0;
      this.hasMediaSlots = false;
      if (!this.advanceList(source) || this.completedItems.length === 0) {
        this.reset();
        this.blocked = 'list';
        this.blockedCheckedTo = source.length;
        return null;
      }
    } else {
      const quote = last as Tokens.Blockquote;
      if (
        !quote.tokens.length ||
        quote.tokens.some((t) => t.type !== 'paragraph' && t.type !== 'space') ||
        hasUnsafeAstToken(quote.tokens)
      ) {
        this.blocked = 'blockquote';
        this.blockedCheckedTo = source.length;
        return null;
      }
      this.mode = 'blockquote';
      this.tag = 'blockquote';
      this.markerChar = '>';
      this.cursor = containerStart;
      this.completedItems = [];
      this.pendingHtml = '';
      this.remoteMediaVersion = 0;
      this.hasMediaSlots = false;
      if (!this.advanceBlockquote(source) || this.completedItems.length === 0) {
        this.reset();
        return null;
      }
    }

    this.prefixHtml = prefix ? renderUncached(prefix) : '';
    this.recordMedia(this.prefixHtml);
    this.id = ++this.nextId;
    this.revision = 1;
    this.snapshot = this.buildSnapshot();
    return this.snapshot;
  }

  private advanceList(source: string): boolean {
    const tail = source.slice(this.cursor);
    if (!tail) return false;
    const lines: Array<{ start: number; line: string; hasNl: boolean }> = [];
    let pos = 0;
    while (pos < tail.length) {
      const nl = tail.indexOf('\n', pos);
      const hasNl = nl >= 0;
      const lineEnd = hasNl ? nl : tail.length;
      lines.push({ start: pos, line: tail.slice(pos, lineEnd), hasNl });
      pos = hasNl ? nl + 1 : tail.length;
    }
    if (lines.length === 0) return false;

    const listTag = this.tag as 'ul' | 'ol';
    const lastIdx = lines.length - 1;
    for (let i = 0; i < lastIdx; i += 1) {
      const parsed = parseListLine(lines[i].line);
      if (
        !parsed ||
        parsed.kind !== listTag ||
        parsed.marker !== this.markerChar ||
        !isSafeListItemContent(parsed.content, false)
      ) {
        return false;
      }
    }

    const lastEntry = lines[lastIdx];
    const lastParsed = parseListLine(lastEntry.line);
    const lastValid =
      lastParsed !== null &&
      lastParsed.kind === listTag &&
      lastParsed.marker === this.markerChar &&
      isSafeListItemContent(lastParsed.content, !lastEntry.hasNl);

    let commitCount = 0;
    if (lastValid) {
      commitCount = lastIdx;
    } else if (
      !lastEntry.hasNl &&
      lastIdx >= 1 &&
      isPartialListMarker(lastEntry.line, listTag, this.markerChar)
    ) {
      commitCount = lastIdx - 1;
    } else {
      return false;
    }

    if (commitCount > 0 && lastValid) {
      // Single marked + DOMPurify pass for both newly committed items and the trailing pending item.
      const combined = extractListInnerHtml(
        renderUncached(tail),
        listTag,
        this.completedItems.length === 0,
      );
      if (combined === null) return false;
      const splitAt = combined.lastIndexOf('<li>');
      if (splitAt <= 0 || !combined.slice(0, splitAt).endsWith('</li>\n')) return false;
      const batchHtml = combined.slice(0, splitAt);
      const pendingHtml = combined.slice(splitAt);
      this.completedItems.push(batchHtml);
      this.recordMedia(batchHtml);
      this.cursor += lines[commitCount].start;
      this.pendingHtml = pendingHtml;
      this.recordMedia(pendingHtml);
      return true;
    }

    if (commitCount > 0) {
      const batchMd = lines
        .slice(0, commitCount)
        .map((entry) => entry.line)
        .join('\n');
      const batchHtml = extractListInnerHtml(
        renderUncached(batchMd),
        listTag,
        this.completedItems.length === 0,
      );
      if (batchHtml === null) return false;
      this.completedItems.push(batchHtml);
      this.recordMedia(batchHtml);
      this.cursor += lines[commitCount].start;
    }

    const pendingMd = source.slice(this.cursor);
    const pendingHtml = extractListInnerHtml(
      renderUncached(pendingMd),
      listTag,
      this.completedItems.length === 0,
    );
    if (pendingHtml === null) return false;
    this.pendingHtml = pendingHtml;
    this.recordMedia(pendingHtml);
    return true;
  }

  private advanceBlockquote(source: string): boolean {
    const tail = source.slice(this.cursor);
    if (!tail) {
      this.pendingHtml = '';
      return true;
    }
    const completedParas: string[] = [];
    let currentPara: string[] = [];
    let committedPos = 0;
    let pos = 0;

    while (pos < tail.length) {
      const nl = tail.indexOf('\n', pos);
      const hasNl = nl >= 0;
      const lineEnd = hasNl ? nl : tail.length;
      const nextPos = hasNl ? nl + 1 : tail.length;
      const line = tail.slice(pos, lineEnd);
      if (line.charCodeAt(0) !== 62 /* > */ || line.charCodeAt(1) === 9 /* \t */) return false;
      const stripped = line.charCodeAt(1) === 32 ? line.slice(2) : line.slice(1);
      if (stripped.trim() === '') {
        if (hasNl) {
          if (currentPara.length > 0) {
            completedParas.push(currentPara.join('\n'));
            currentPara = [];
          }
          committedPos = nextPos;
        }
      } else {
        if (!isSafeQuoteLine(stripped)) return false;
        currentPara.push(stripped);
      }
      pos = nextPos;
    }

    if (completedParas.length > 0 && currentPara.length > 0) {
      // Single marked + DOMPurify pass for both completed and pending blockquote paragraphs.
      const combined = renderBlockquoteParagraphs(
        [...completedParas, currentPara.join('\n')],
        this.completedItems.length === 0,
      );
      if (combined === null) return false;
      const splitAt = combined.lastIndexOf('<p>');
      if (splitAt <= 0 || !combined.slice(0, splitAt).endsWith('</p>\n')) return false;
      const batchHtml = combined.slice(0, splitAt);
      const pendingHtml = combined.slice(splitAt);
      this.completedItems.push(batchHtml);
      this.recordMedia(batchHtml);
      if (committedPos > 0) this.cursor += committedPos;
      this.pendingHtml = pendingHtml;
      this.recordMedia(pendingHtml);
      return true;
    }

    if (completedParas.length > 0) {
      const batchHtml = renderBlockquoteParagraphs(completedParas, this.completedItems.length === 0);
      if (batchHtml === null) return false;
      this.completedItems.push(batchHtml);
      this.recordMedia(batchHtml);
    }
    if (committedPos > 0) {
      this.cursor += committedPos;
    }

    if (currentPara.length > 0) {
      const pendingHtml = renderBlockquoteParagraphs(
        [currentPara.join('\n')],
        this.completedItems.length === 0,
      );
      if (pendingHtml === null) return false;
      this.pendingHtml = pendingHtml;
      this.recordMedia(pendingHtml);
    } else {
      this.pendingHtml = '';
    }
    return true;
  }
}

/** Sanitized state of an active trailing GFM table rendered incrementally by row while streaming. */
export interface StreamingTableView {
  /** Monotonic identifier that changes whenever a new table session latches. */
  readonly id: number;
  /** Sanitized HTML for all Markdown preceding the active table (constant while latched). */
  readonly prefixHtml: string;
  /** Sanitized `<tr>...</tr>` HTML for `<thead>` (constant while latched). */
  readonly headRowHtml: string;
  /** Sanitized `<tr>...</tr>` HTML chunks for completed newline-terminated body rows (append-only). */
  readonly completedRows: readonly string[];
  /** Sanitized `<tr>...</tr>` HTML for the trailing unterminated partial row, or empty string. */
  readonly pendingRowHtml: string;
  /** Bumps when new HTML introduces or uncovers an `.iris-media-slot`. */
  readonly mediaVersion: number;
  /** Bumps when new HTML introduces a `[data-remote-media]` button. */
  readonly remoteMediaVersion: number;
}

const TABLE_ALIGN_LINE = /^ {0,3}(?:\| *)?:?-+:? *(?:\| *:?-+:? *)*(?:\| *)?$/;
const TABLE_ALIGN_DELIM = /[:|]/;
const LINK_DEF_LINE = /^ {0,3}\[[^\]]+\]:/;
const BLANK_LINE = /^[ \t]*$/;

function hasHtmlToken(tokens: readonly Token[]): boolean {
  for (const token of tokens) {
    if (token.type === 'html') return true;
    if ('tokens' in token && Array.isArray(token.tokens) && hasHtmlToken(token.tokens)) return true;
    if (token.type === 'list') {
      for (const item of (token as Tokens.List).items) {
        if (hasHtmlToken(item.tokens)) return true;
      }
    } else if (token.type === 'table') {
      const tbl = token as Tokens.Table;
      for (const cell of tbl.header) {
        if (hasHtmlToken(cell.tokens)) return true;
      }
      for (const row of tbl.rows) {
        for (const cell of row) {
          if (hasHtmlToken(cell.tokens)) return true;
        }
      }
    }
  }
  return false;
}

function hasLinkDefLine(chunk: string): boolean {
  if (!chunk.includes(']:')) return false;
  for (const line of chunk.split('\n')) {
    if (LINK_DEF_LINE.test(line)) return true;
  }
  return false;
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) count += 1;
  return count;
}

function extractTableParts(
  sanitizedHtml: string,
  expectedRows: number,
): { headRowHtml: string; bodyRowsHtml: string } | null {
  const template = document.createElement('template');
  template.innerHTML = sanitizedHtml;
  const wrap = template.content.firstElementChild;
  if (
    template.content.childNodes.length !== 1 ||
    !wrap ||
    !wrap.matches('div.iris-table-wrap') ||
    wrap.childNodes.length !== 1 ||
    wrap.firstElementChild?.tagName !== 'TABLE'
  ) {
    return null;
  }
  const table = wrap.firstElementChild;
  const thead = table.querySelector(':scope > thead');
  const tbody = table.querySelector(':scope > tbody');
  if (
    table.childNodes.length !== 2 ||
    table.children[0] !== thead ||
    table.children[1] !== tbody ||
    !thead ||
    !tbody ||
    tbody.children.length !== expectedRows
  ) {
    return null;
  }
  for (const child of tbody.children) {
    if (child.tagName !== 'TR') return null;
  }
  return { headRowHtml: thead.innerHTML, bodyRowsHtml: tbody.innerHTML };
}

function renderIncrementalRows(syntheticHead: string, rowsText: string, expectedRows: number): string | null {
  const miniTokens = markedInstance.lexer(syntheticHead + rowsText);
  if (Object.keys(miniTokens.links).length > 0) return null;
  if (miniTokens.length !== 1 || miniTokens[0].type !== 'table') return null;
  const tableToken = miniTokens[0] as Tokens.Table;
  if (tableToken.rows.length !== expectedRows) return null;
  slots = new ReplySlots();
  const sanitized = sanitizeReplyHtml(markedInstance.parser(miniTokens), slots);
  if (sanitized === null) return null;
  const parts = extractTableParts(sanitized, expectedRows);
  return parts ? parts.bodyRowsHtml : null;
}

const CR = '\x0d';

function stripTrailingCr(line: string): string {
  return line.endsWith(CR) ? line.slice(0, -1) : line;
}

function normalizeChunk(chunk: string): string {
  const visible = showControls(chunk);
  return visible.includes(CR) ? visible.replace(/\x0d\n?/g, '\n') : visible;
}

/**
 * Cheaply checks whether newly completed lines since `afterNewline` include a GFM
 * table alignment row preceded by a non-blank header and followed by at least one
 * completed body row.
 */
function hasTrailingTableCandidate(source: string, afterNewline: number, lastNl: number): boolean {
  if (lastNl <= 0 || lastNl === afterNewline) return false;
  const prevNl = source.lastIndexOf('\n', lastNl - 1);
  if (prevNl < 0) return false;
  if (BLANK_LINE.test(stripTrailingCr(source.slice(prevNl + 1, lastNl)))) return false;

  let scanFrom = 0;
  if (afterNewline > 0) {
    const lineBefore = source.lastIndexOf('\n', afterNewline - 1);
    scanFrom = lineBefore >= 0 ? lineBefore + 1 : 0;
  }

  let pos = scanFrom;
  while (pos <= prevNl) {
    const end = source.indexOf('\n', pos);
    if (end < 0 || end > prevNl) break;
    const line = stripTrailingCr(source.slice(pos, end));
    if (pos > 0 && TABLE_ALIGN_DELIM.test(line) && TABLE_ALIGN_LINE.test(line)) {
      const headStart = source.lastIndexOf('\n', pos - 2) + 1;
      if (stripTrailingCr(source.slice(headStart, pos - 1)).trim().length > 0) return true;
    }
    pos = end + 1;
  }
  return false;
}

interface LatchedTable {
  id: number;
  prefixHtml: string;
  headRowHtml: string;
  syntheticHead: string;
  rawCompletedEnd: number;
  completedRows: string[];
  pendingRowHtml: string;
  mediaVersion: number;
  remoteMediaVersion: number;
  trailingMediaSlot: boolean;
  lastRawSource: string;
  view: StreamingTableView;
}

/**
 * Tracks an active trailing GFM table while a reply streams so each newly completed
 * row is lexed, parsed, and DOMPurify-sanitized once instead of re-rendering the
 * entire table on every delta. Fails closed (returns `null`) on table close,
 * non-append edits, link reference definitions, prefix raw HTML, or structural
 * sanitization mismatches so `ReplyMarkdown` falls back cleanly to `renderMarkdown`.
 */
export class StreamingTable {
  private nextId = 0;
  private state: LatchedTable | null = null;
  private lastRawSource = '';
  private lastCheckedNewline = -1;

  reset(): void {
    this.state = null;
    this.lastRawSource = '';
    this.lastCheckedNewline = -1;
  }

  update(source: string): StreamingTableView | null {
    if (!source || typeof window === 'undefined') {
      this.reset();
      return null;
    }
    if (this.state) return this.advance(source);

    const prevSource = this.lastRawSource;
    const isAppend = source.startsWith(prevSource);
    if (isAppend && source.indexOf('\n', prevSource.length) < 0) {
      this.lastRawSource = source;
      return null;
    }
    const prevChecked = isAppend ? this.lastCheckedNewline : -1;
    this.lastRawSource = source;
    if (source.endsWith(CR)) return null;
    const lastNl = source.lastIndexOf('\n');
    if (!hasTrailingTableCandidate(source, prevChecked, lastNl)) {
      this.lastCheckedNewline = lastNl;
      return null;
    }
    const latched = this.latch(source, lastNl);
    if (!latched) {
      this.lastCheckedNewline = lastNl;
      return null;
    }
    this.state = latched;
    return latched.view;
  }

  private failClosed(source: string): void {
    this.state = null;
    this.lastRawSource = source;
    this.lastCheckedNewline = source.lastIndexOf('\n');
  }

  private latch(source: string, lastRawNl: number): LatchedTable | null {
    if (source.endsWith(CR)) return null;
    const rawCompletedEnd = lastRawNl + 1;
    const normCompleted = normalizeChunk(source.slice(0, rawCompletedEnd));
    const pendingRaw = normalizeChunk(source.slice(rawCompletedEnd));
    if (pendingRaw.includes('\n')) return null;
    const normalized = normCompleted + pendingRaw;

    const tokens = markedInstance.lexer(normalized);
    if (Object.keys(tokens.links).length > 0 || tokens.length === 0) return null;
    const last = tokens[tokens.length - 1];
    if (last.type !== 'table') return null;
    const tbl = last as Tokens.Table;
    if (tbl.header.length === 0 || tbl.rows.length === 0) return null;

    const prefixTokens = tokens.slice(0, -1);
    if (hasHtmlToken(prefixTokens)) return null;

    let tableStart = 0;
    for (const token of prefixTokens) tableStart += token.raw.length;
    if (tableStart + tbl.raw.length !== normalized.length) return null;

    const headerEnd = normalized.indexOf('\n', tableStart);
    const alignEnd = headerEnd >= 0 ? normalized.indexOf('\n', headerEnd + 1) : -1;
    const bodyStart = alignEnd + 1;
    const completedEnd = normCompleted.length;
    if (headerEnd < 0 || alignEnd < 0 || completedEnd <= bodyStart) return null;

    const completedBody = normalized.slice(bodyStart, completedEnd);
    if (hasLinkDefLine(completedBody) || (pendingRaw && hasLinkDefLine(pendingRaw))) return null;

    const completedRowCount = countNewlines(completedBody);
    const hasPending = !BLANK_LINE.test(pendingRaw);
    if (tbl.rows.length !== completedRowCount + (hasPending ? 1 : 0)) return null;

    let prefixHtml = '';
    if (prefixTokens.length > 0) {
      slots = new ReplySlots();
      const sanitizedPrefix = sanitizeReplyHtml(markedInstance.parser(prefixTokens), slots);
      if (sanitizedPrefix === null) return null;
      prefixHtml = sanitizedPrefix;
    }

    const dummyHeader = `| ${'a | '.repeat(tbl.header.length).trimEnd()}`;
    const dummyAlign = `| ${tbl.align
      .map((a) => (a === 'left' ? ':---' : a === 'right' ? '---:' : a === 'center' ? ':---:' : '---'))
      .join(' | ')} |`;
    const syntheticHead = `${dummyHeader}\n${dummyAlign}\n`;

    const headAndCompleted: Tokens.Table = hasPending ? { ...tbl, rows: tbl.rows.slice(0, completedRowCount) } : tbl;
    slots = new ReplySlots();
    const sanitizedTable = sanitizeReplyHtml(markedInstance.parser([headAndCompleted]), slots);
    if (sanitizedTable === null) return null;
    const parts = extractTableParts(sanitizedTable, completedRowCount);
    if (!parts) return null;

    let pendingRowHtml = '';
    if (hasPending) {
      const pending = renderIncrementalRows(syntheticHead, pendingRaw, 1);
      if (pending === null) return null;
      pendingRowHtml = pending;
    }

    const bodyHasMedia = parts.bodyRowsHtml.includes('iris-media-slot');
    const pendingHasMedia = pendingRowHtml.includes('iris-media-slot');
    const mediaVersion =
      prefixHtml.includes('iris-media-slot') ||
      parts.headRowHtml.includes('iris-media-slot') ||
      bodyHasMedia ||
      pendingHasMedia
        ? 1
        : 0;
    const remoteMediaVersion =
      prefixHtml.includes('data-remote-media') ||
      parts.headRowHtml.includes('data-remote-media') ||
      parts.bodyRowsHtml.includes('data-remote-media') ||
      pendingRowHtml.includes('data-remote-media')
        ? 1
        : 0;

    const id = ++this.nextId;
    const completedRows = [parts.bodyRowsHtml];
    const view: StreamingTableView = {
      id,
      prefixHtml,
      headRowHtml: parts.headRowHtml,
      completedRows,
      pendingRowHtml,
      mediaVersion,
      remoteMediaVersion,
    };
    return {
      id,
      prefixHtml,
      headRowHtml: parts.headRowHtml,
      syntheticHead,
      rawCompletedEnd,
      completedRows,
      pendingRowHtml,
      mediaVersion,
      remoteMediaVersion,
      trailingMediaSlot: pendingHasMedia || (!hasPending && bodyHasMedia),
      lastRawSource: source,
      view,
    };
  }

  private advance(source: string): StreamingTableView | null {
    const state = this.state!;
    if (source === state.lastRawSource) return state.view;
    if (!source.startsWith(state.lastRawSource)) {
      this.failClosed(source);
      return null;
    }

    const rawTail = source.slice(state.rawCompletedEnd);
    let splitAt = rawTail.lastIndexOf('\n');
    if (rawTail.length > 1) {
      const lastCr = rawTail.lastIndexOf(CR, rawTail.length - 2);
      if (lastCr > splitAt) splitAt = lastCr;
    }
    let addedChunk = '';
    let nextPendingHtml = '';
    let hasPending = false;

    if (splitAt >= 0) {
      const newlyCompleted = normalizeChunk(rawTail.slice(0, splitAt + 1));
      const nextPendingRaw = normalizeChunk(rawTail.slice(splitAt + 1));
      if (hasLinkDefLine(newlyCompleted) || (nextPendingRaw && hasLinkDefLine(nextPendingRaw))) {
        this.failClosed(source);
        return null;
      }
      const expectedNewRows = countNewlines(newlyCompleted);
      const chunkHtml = renderIncrementalRows(state.syntheticHead, newlyCompleted, expectedNewRows);
      if (chunkHtml === null) {
        this.failClosed(source);
        return null;
      }
      addedChunk = chunkHtml;
      hasPending = !BLANK_LINE.test(nextPendingRaw);
      if (hasPending) {
        const pending = renderIncrementalRows(state.syntheticHead, nextPendingRaw, 1);
        if (pending === null) {
          this.failClosed(source);
          return null;
        }
        nextPendingHtml = pending;
      }
      state.completedRows.push(chunkHtml);
      state.rawCompletedEnd += splitAt + 1;
    } else {
      const normTail = normalizeChunk(rawTail);
      hasPending = !BLANK_LINE.test(normTail);
      if (hasPending) {
        if (hasLinkDefLine(normTail)) {
          this.failClosed(source);
          return null;
        }
        const pending = renderIncrementalRows(state.syntheticHead, normTail, 1);
        if (pending === null) {
          this.failClosed(source);
          return null;
        }
        nextPendingHtml = pending;
      }
    }

    const addedHasMedia = addedChunk.includes('iris-media-slot');
    const pendingHasMedia = nextPendingHtml.includes('iris-media-slot');
    if (addedHasMedia || pendingHasMedia || (state.trailingMediaSlot && (addedChunk !== '' || nextPendingHtml !== ''))) {
      state.mediaVersion += 1;
    }
    if (addedChunk !== '' || nextPendingHtml !== '') {
      state.trailingMediaSlot = pendingHasMedia || (!hasPending && addedHasMedia);
    }

    if (addedChunk.includes('data-remote-media') || nextPendingHtml.includes('data-remote-media')) {
      state.remoteMediaVersion += 1;
    }

    state.pendingRowHtml = nextPendingHtml;
    state.lastRawSource = source;
    state.view = {
      id: state.id,
      prefixHtml: state.prefixHtml,
      headRowHtml: state.headRowHtml,
      completedRows: state.completedRows,
      pendingRowHtml: state.pendingRowHtml,
      mediaVersion: state.mediaVersion,
      remoteMediaVersion: state.remoteMediaVersion,
    };
    return state.view;
  }
}
