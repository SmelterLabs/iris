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
import { closedHtml, ReplySlots, sanitizeReplyHtml } from './replyHtml';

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
      const lang = (token.lang ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? '';
      let highlighted: string;
      let pendingAttr = '';
      const displayLang = codeLabel(lang);
      // Marks that make a line read in another order than it runs.
      const code = token.text.replace(/[\u202a-\u202e\u2066-\u2069]/g, '\ufffd');
      if (lang && hljs.getLanguage(lang) && canHighlightBlock(code)) {
        if (renderStreaming && isUnclosedFence(token)) {
          highlighted = escapeHtml(code);
        } else if (highlightedChars === 0 || highlightedChars + code.length <= MAX_SYNC_HIGHLIGHT_CHARS) {
          highlighted = hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
          highlightedChars += code.length;
        } else {
          highlighted = escapeHtml(code);
          pendingAttr = ` data-hljs-pending="${escapeHtml(lang)}"`;
        }
      } else {
        highlighted = escapeHtml(code);
      }
      // Copy and the menu read the code that is on screen (`codeBlock.ts`), so it is not repeated here.
      return slots.place(
        `<div class="iris-code-block"><div class="iris-code-header"><span class="iris-code-lang">${escapeHtml(displayLang)}</span><button type="button" class="iris-code-copy">Copy</button></div><pre><code class="hljs language-${escapeHtml(displayLang)}"${pendingAttr}>${highlighted}</code></pre></div>`,
        'div',
      );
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
  el.innerHTML = hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
  return true;
}

/**
 * Splits Markdown into its top-level blocks (paragraphs, lists, fenced code, tables,
 * and so on), each returned as source text. While a reply streams, only the last
 * block can still change, so rendering block by block keeps the work per update
 * proportional to that block instead of the whole reply.
 *
 * Sources with reference-style link definitions are returned as a single block,
 * because a definition can apply to any other block.
 */
export function splitMarkdownBlocks(source: string): string[] {
  if (!source) return [];
  const tokens = markedInstance.lexer(source);
  const blocks: string[] = [];
  for (const token of tokens) {
    if (token.type === 'def') return [source];
    if (token.type === 'space') {
      if (blocks.length > 0) blocks[blocks.length - 1] += token.raw;
      continue;
    }
    blocks.push(token.raw);
  }
  return blocks;
}
