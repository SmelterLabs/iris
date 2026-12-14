import DOMPurify from 'dompurify';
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

function renderClickableImage(src: string, alt: string, title?: string | null): string {
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
  const safeAlt = escapeHtml(alt || 'Image');
  const safeSrc = escapeHtml(src);
  return `<img src="${safeSrc}" alt="${safeAlt}" loading="lazy" class="iris-md-img" data-media-preview-url="${safeSrc}"${titleAttr} />`;
}

/**
 * Native buttons form atomic boxes, and even a focusable inline wrapper can
 * swallow drag selection at a label's edges in Chromium. Keep the label in
 * text flow. The empty button provides keyboard activation without adding
 * anything to the text copied from the message.
 */
function renderArtifactLink(target: string, labelHtml: string): string {
  const action = `Open ${escapeHtml(target)} in Artifacts`;
  return `<span class="iris-artifact-link" data-artifact-path="${encodeURIComponent(target)}" title="${action}"><button type="button" class="sr-only" aria-label="${action}"></button>${labelHtml}</span>`;
}

// Preserve local destinations that have no Artifacts viewer. The sanitizer removes
// relative hrefs, and the link label need not name the file or folder it points at.
function revealAttribute(raw: string, inline = false): string {
  const path = cleanArtifactTarget(raw);
  if (!path || /^(?:[/\\]{2}|[?#])/.test(path)) return '';
  if (inline && (!/[/\\]/.test(path) || /^-|\s+[/\\]|[<>|"*?{}=;$]/.test(path))) return '';
  return ` data-reveal-path="${encodeURIComponent(path)}"`;
}

function decodeMarkdownLocalHref(href: string): string {
  if (/^file:\/\//i.test(href)) return href;
  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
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
      let displayLang = lang || 'text';
      if (lang && hljs.getLanguage(lang)) {
        highlighted = hljs.highlight(token.text, { language: lang, ignoreIllegals: true }).value;
      } else {
        highlighted = escapeHtml(token.text);
      }
      const encodedRaw = encodeURIComponent(token.text);
      return `<div class="iris-code-block"><div class="iris-code-header"><span class="iris-code-lang">${escapeHtml(displayLang)}</span><button type="button" class="iris-code-copy" data-copy-code="${encodedRaw}">Copy</button></div><pre><code class="hljs language-${escapeHtml(displayLang)}">${highlighted}</code></pre></div>`;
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
      return `<div class="iris-table-wrap"><table><thead><tr>${headerCells}</tr></thead><tbody>${bodyRows}</tbody></table></div>`;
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
        return renderMediaSlot(decodeMarkdownLocalHref(href), 'image', alt);
      }
      return renderClickableImage(href, alt, token.title);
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
        if (isRemoteHttpUrl(media.path)) {
          const name = mediaBasename(media.path);
          if (media.kind === 'image') {
            return `<span class="iris-media-block">${renderClickableImage(media.path, name)}</span>`;
          }
          if (media.kind === 'audio') {
            return `<span class="iris-media-block iris-media-audio-card"><span class="iris-media-caption">${escapeHtml(name)}</span><audio controls preload="metadata" src="${escapeHtml(media.path)}"></audio></span>`;
          }
          if (media.kind === 'video') {
            return `<span class="iris-media-block iris-media-video-card"><video controls preload="metadata" src="${escapeHtml(media.path)}"></video><span class="iris-media-caption">${escapeHtml(name)}</span></span>`;
          }
          return `<a href="${escapeHtml(media.path)}" target="_blank" rel="noopener noreferrer">${escapeHtml(name)}</a>`;
        }
        return renderMediaSlot(media.path, media.kind);
      },
    },
  ],
});

const ALLOWED_URI_REGEXP = /^(?:(?:https?|mailto|file):|data:image\/(?:png|jpeg|jpg|gif|webp);base64,)/i;

const RENDER_CACHE_LIMIT = 400;
const renderCache = new Map<string, string>();

function renderUncached(source: string): string {
  const rawHtml = markedInstance.parse(source, { async: false }) as string;
  if (typeof window === 'undefined' || typeof DOMPurify.sanitize !== 'function') {
    return rawHtml;
  }
  return DOMPurify.sanitize(rawHtml, {
    ADD_TAGS: ['audio', 'video'],
    ADD_ATTR: [
      'target',
      'rel',
      'data-copy-code',
      'data-artifact-path',
      'data-reveal-path',
      'data-media-kind',
      'data-media-path',
      'data-media-name',
      'data-media-alt',
      'data-media-preview-url',
      'loading',
      'controls',
      'preload',
    ],
    ALLOWED_URI_REGEXP,
  });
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
