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

/** The language a fence names, as its header shows it: short and plain, so it cannot pass for code. */
function codeLabel(lang: string): string {
  const plain = lang.replace(/[^\x21-\x7e]/g, '');
  return plain.length > CODE_LABEL_MAX ? `${plain.slice(0, CODE_LABEL_MAX - 1)}…` : plain || 'text';
}

/**
 * How many links are being rendered around the current inline text. A file path written as
 * inline code inside a link must stay plain code so only the outer destination is actionable.
 */
let linkDepth = 0;

const markedInstance = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    code(token: Tokens.Code): string {
      const lang = (token.lang ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? '';
      let highlighted: string;
      const displayLang = codeLabel(lang);
      // Marks that make a line read in another order than it runs.
      const code = token.text.replace(/[\u202a-\u202e\u2066-\u2069]/g, '\ufffd');
      if (lang && hljs.getLanguage(lang)) {
        highlighted = hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
      } else {
        highlighted = escapeHtml(code);
      }
      // Copy and the menu read the code that is on screen (`codeBlock.ts`), so it is not repeated here.
      return slots.place(
        `<div class="iris-code-block"><div class="iris-code-header"><span class="iris-code-lang">${escapeHtml(displayLang)}</span><button type="button" class="iris-code-copy">Copy</button></div><pre><code class="hljs language-${escapeHtml(displayLang)}">${highlighted}</code></pre></div>`,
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

const RENDER_CACHE_LIMIT = 400;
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

function renderUncached(source: string): string {
  // Sanitizing needs a document. Without one nothing is trusted to be HTML.
  if (typeof window === 'undefined') return `<p>${escapeHtml(source)}</p>`;
  const text = showControls(source);
  slots = new ReplySlots();
  const html = sanitizeReplyHtml(markedInstance.parse(text, { async: false }) as string, slots);
  return html ?? `<p style="white-space:pre-wrap">${escapeHtml(text)}</p>`;
}

/**
 * Renders Markdown to sanitized HTML. Results are kept in a small bounded cache so
 * re-rendering an unchanged message or block (history reloads, session switches,
 * settled blocks of a streaming reply) costs a map lookup. Pass `cache: false` for
 * text that is still growing, so intermediate states do not fill the cache.
 */
export function renderMarkdown(source: string, options: { cache?: boolean } = {}): string {
  if (!source) return '';
  if (options.cache === false) return renderUncached(source);
  const hit = renderCache.get(source);
  if (hit !== undefined) {
    // Refresh recency so long-lived entries survive eviction.
    renderCache.delete(source);
    renderCache.set(source, hit);
    return hit;
  }
  const html = renderUncached(source);
  renderCache.set(source, html);
  if (renderCache.size > RENDER_CACHE_LIMIT) {
    const oldest = renderCache.keys().next().value;
    if (oldest !== undefined) renderCache.delete(oldest);
  }
  return html;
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
