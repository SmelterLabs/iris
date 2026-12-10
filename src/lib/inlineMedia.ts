/**
 * Inline media parsing, classification, and bounded caching for assistant replies.
 *
 * Recognizes Hermes `MEDIA:<path>` directives (images, audio, video, and files) as well as
 * local/host file paths inside Markdown image tags (`![alt](C:\...)`, `![alt](/path/...)`,
 * `![alt](file:///...)`). Plain TypeScript with no DOM or Svelte dependency.
 */

export type InlineMediaKind = 'image' | 'audio' | 'video' | 'file';

export type InlineMediaMode = 'inline' | 'full';

export interface InlineMediaResult {
  status: 'ok' | 'unavailable';
  kind: InlineMediaKind;
  name: string;
  mime: string | null;
  size: number | null;
  width: number | null;
  height: number | null;
  dataUrl: string | null;
  local: boolean;
  reason: string | null;
}

export interface ParsedMediaDirective {
  /** Exact matched slice of the input string (consumed by the Markdown tokenizer). */
  raw: string;
  /** Cleaned target path or URL without surrounding quotes/backticks. */
  path: string;
  kind: InlineMediaKind;
}

const IMAGE_EXTS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'avif',
  'ico',
  'svg',
]);

const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'flac']);

const VIDEO_EXTS = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'ogv']);

const FILE_EXTS = new Set([
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'csv',
  'tsv',
  'txt',
  'md',
  'json',
  'yaml',
  'yml',
  'xml',
  'html',
  'htm',
  'zip',
  'tar',
  'gz',
  'tgz',
  '7z',
  'rar',
  'rtf',
  'epub',
]);

const ALL_DELIVERABLE_EXTS = [
  ...IMAGE_EXTS,
  ...AUDIO_EXTS,
  ...VIDEO_EXTS,
  ...FILE_EXTS,
].join('|');

/** Classify a path or URL by its file extension. */
export function classifyMediaExtension(target: string): InlineMediaKind {
  const withoutQuery = target.split(/[?#]/, 1)[0] ?? target;
  const dot = withoutQuery.lastIndexOf('.');
  if (dot < 0) return 'file';
  const ext = withoutQuery.slice(dot + 1).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (VIDEO_EXTS.has(ext)) return 'video';
  return 'file';
}

export function isRemoteHttpUrl(target: string): boolean {
  return /^https?:\/\//i.test(target.trim());
}

/**
 * True when `target` looks like a local or remote-host filesystem path (Windows drive path,
 * POSIX absolute path, `~/...` home path, or `file://` URL) rather than an HTTP(S) or `data:` URL.
 */
export function isLocalMediaTarget(target: string): boolean {
  const trimmed = target.trim();
  if (!trimmed) return false;
  if (/^(?:https?|data|mailto|blob):/i.test(trimmed)) return false;
  if (/^file:\/\//i.test(trimmed)) return true;
  if (/^[A-Za-z]:[/\\]/.test(trimmed)) return true;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return true;
  // POSIX absolute path, excluding protocol-relative URLs (`//example.com/...`)
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  return false;
}

/** Extract a displayable filename from a Windows path, POSIX path, or URL. */
export function mediaBasename(target: string): string {
  const withoutQuery = target.trim().split(/[?#]/, 1)[0] ?? target;
  const parts = withoutQuery.split(/[/\\]/).filter(Boolean);
  const last = parts[parts.length - 1] ?? 'media';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/** Format byte size compactly for inline captions and preview details. */
export function formatMediaSize(bytes: number | null | undefined): string | null {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Anchored `MEDIA:<path>` matcher modeled on Hermes's `MEDIA_TAG_CLEANUP_RE`:
// - Allows optional wrapping quotes or backticks around the whole directive or just the path
// - Supports Windows (`C:\...`, `C:/...`), POSIX (`/...`), home (`~/...`), `file://...`, and `https?://...`
// - Supports spaces inside filenames up to a known deliverable extension
// - Stops cleanly before whitespace, punctuation, CJK terminators, or another glued `MEDIA:`
const CJK_TERMINATORS = '（）〈〉《》：，。；！？、\u201c\u201d\u2018\u2019【】';

const MEDIA_DIRECTIVE_START_RE = new RegExp(
  `^([\`"'*_]{0,2})MEDIA:\\s*(` +
    `\`[^\`\\n]+?\`` +
    `|"[^"\\n]+?"` +
    `|'[^'\\n]+?'` +
    `|(?:https?:\\/\\/|file:\\/\\/|~[/\\\\]|\\/(?!\\/)|[A-Za-z]:[/\\\\])\\S+?(?:[^\\S\\n]+\\S+?)*?\\.(?:${ALL_DELIVERABLE_EXTS})` +
    `)(?=[\\s\`"'*_,;:)\\]}\\[]|${CJK_TERMINATORS.split('').map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('|')}|MEDIA:|\\.(?:\\s|$)|$)([\`"'*_]{0,2})`,
  'i',
);

const MEDIA_WIDE_TEST_RE = new RegExp(
  `MEDIA:\\s*[\`"']?(?:https?:\\/\\/|file:\\/\\/|~[/\\\\]|\\/(?!\\/)|[A-Za-z]:[/\\\\])`,
  'i',
);

function stripWrappingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('`') && trimmed.endsWith('`')))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * If `src` begins with a Hermes `MEDIA:<path>` directive, returns the matched raw slice,
 * cleaned path, and media kind; otherwise returns `null`.
 */
export function parseMediaDirectiveAt(src: string): ParsedMediaDirective | null {
  const match = MEDIA_DIRECTIVE_START_RE.exec(src);
  if (!match) return null;
  const leading = match[1] ?? '';
  const rawPath = match[2] ?? '';
  const trailing = match[3] ?? '';
  const cleaned = stripWrappingQuotes(rawPath);
  if (!cleaned || (!isLocalMediaTarget(cleaned) && !isRemoteHttpUrl(cleaned))) {
    return null;
  }
  // Only consume matching closing wrapper markers when an opening wrapper was present.
  const consumedTrailing = leading ? trailing : '';
  const raw = src.slice(0, match[0].length - trailing.length + consumedTrailing.length);
  return {
    raw,
    path: cleaned,
    kind: classifyMediaExtension(cleaned),
  };
}

/** Fast check for whether Markdown text contains a `MEDIA:` directive (for bubble sizing). */
export function hasInlineMediaDirective(markdown: string | null | undefined): boolean {
  if (!markdown || !/MEDIA:/i.test(markdown)) return false;
  return MEDIA_WIDE_TEST_RE.test(markdown);
}

/**
 * Bounded LRU cache for resolved inline media results + in-flight request deduplication.
 * Keeps memory bounded even across long multi-session histories with many images.
 */
export class InlineMediaCache {
  private readonly limit: number;
  private readonly entries = new Map<string, InlineMediaResult>();
  private readonly inflight = new Map<string, Promise<InlineMediaResult>>();

  constructor(limit = 120) {
    this.limit = Math.max(1, limit);
  }

  private key(agentId: string, path: string, mode: InlineMediaMode): string {
    return `${agentId}|${mode}|${path}`;
  }

  get(agentId: string, path: string, mode: InlineMediaMode = 'inline'): InlineMediaResult | undefined {
    const k = this.key(agentId, path, mode);
    const hit = this.entries.get(k);
    if (hit !== undefined) {
      this.entries.delete(k);
      this.entries.set(k, hit);
    }
    return hit;
  }

  set(agentId: string, path: string, mode: InlineMediaMode, value: InlineMediaResult): void {
    const k = this.key(agentId, path, mode);
    this.entries.delete(k);
    this.entries.set(k, value);
    if (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }

  /** Return a cached result or deduplicate concurrent loads for the same `(agentId, path, mode)`. */
  async getOrLoad(
    agentId: string,
    path: string,
    mode: InlineMediaMode,
    loader: () => Promise<InlineMediaResult>,
  ): Promise<InlineMediaResult> {
    const cached = this.get(agentId, path, mode);
    if (cached) return cached;
    const k = this.key(agentId, path, mode);
    const pending = this.inflight.get(k);
    if (pending) return pending;

    const promise = loader()
      .then((result) => {
        // Cache successful media and definitive unavailable states so scrolling doesn't re-hit disk.
        this.set(agentId, path, mode, result);
        return result;
      })
      .finally(() => {
        this.inflight.delete(k);
      });
    this.inflight.set(k, promise);
    return promise;
  }

  clear(): void {
    this.entries.clear();
    this.inflight.clear();
  }
}

/** Shared bounded cache for inline media thumbnails and full previews across chat turns. */
export const inlineMediaCache = new InlineMediaCache(120);
