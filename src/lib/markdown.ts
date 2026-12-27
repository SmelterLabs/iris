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
import { artifactLinkTarget, artifactPathFromCode, cleanArtifactTarget } from './artifacts';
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

/**
 * Native buttons form atomic boxes, and even a focusable inline wrapper can
 * swallow drag selection at a label's edges in Chromium. Keep the label in
 * text flow. The empty button provides keyboard activation without adding
 * anything to the text copied from the message.
 */
function renderArtifactLink(target: string, labelHtml: string): string {
  const action = `Open ${target} in Artifacts`;
  const attributes = {
    class: 'iris-artifact-link',
    'data-artifact-path': encodeURIComponent(target),
    title: action,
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
    return { html: escapeHtml(code), complete: true };
  }
  const result = hljs.highlight(code, { language: lang, ignoreIllegals: true });
  return { html: sanitizeCodeHtml(result.value), complete: !result._top?.parent };
}

/** Copy and the menu read the code that is on screen (`codeBlock.ts`), so it is not repeated here. */
function codeBlock(label: string, codeHtml: string, pendingAttr = ''): string {
  return `<div class="iris-code-block"><div class="iris-code-header"><span class="iris-code-lang">${escapeHtml(label)}</span><button type="button" class="iris-code-copy">Copy</button></div><pre><code class="hljs language-${escapeHtml(label)}"${pendingAttr}>${codeHtml}</code></pre></div>`;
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
        highlighted = escapeHtml(code);
      }
      return slots.place(codeBlock(label, highlighted, pendingAttr), 'div');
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
      if (artifact) return renderArtifactLink(artifact, label);
      const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : '';
      return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"${titleAttr}${revealAttribute(href)}>${label}</a>`;
    },
    codespan(token: Tokens.Codespan): string {
      const artifact = linkDepth === 0 ? artifactPathFromCode(token.text) : null;
      const attr = artifact || linkDepth ? '' : revealAttribute(token.text, true);
      // Soft breaks preserve the text node contents used by selection and copy.
      const escaped = escapeHtml(token.text);
      const label = artifact || attr ? escaped.replace(/[/\\]/g, '$&<wbr>') : escaped;
      const code = `<code${attr}>${label}</code>`;
      return artifact ? renderArtifactLink(artifact, code) : code;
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

function renderUncached(source: string, streaming: boolean): string {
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
    return { frame: codeBlock(label, ''), lines: this.lines, rest };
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
