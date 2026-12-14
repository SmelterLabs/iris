/**
 * Inline media parsing, classification, and byte-bounded caching for assistant replies.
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
  streamUrl?: string | null;
  local: boolean;
  openable: boolean;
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
  'log',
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
// - Supports spaces inside filenames up to a known deliverable extension, NEVER crossing another `MEDIA:`
// - Also supports whitespace-bounded bare paths with any simple extension (e.g. `.log`, `.py`, `.rs`)
// - Stops cleanly before whitespace, punctuation, CJK terminators, or another glued `MEDIA:`
const CJK_TERMINATORS = '（）〈〉《》：，。；！？、\u201c\u201d\u2018\u2019【】';
const CJK_CLASS = CJK_TERMINATORS.split('')
  .map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
  .join('');
const PATH_ANCHOR = `(?:https?:\\/\\/|file:\\/\\/|~[/\\\\]|\\/(?!\\/)|[A-Za-z]:[/\\\\])`;
const BOUNDARY_LOOKAHEAD = `(?=[\\s\`"'*_,;:)\\]}\\[]|${CJK_CLASS}|MEDIA:|\\.(?:\\s|$)|$)`;

const MEDIA_DIRECTIVE_START_RE = new RegExp(
  `^([\`"'*_]{0,2})MEDIA:\\s*(` +
    `\`[^\`\\n]+?\`` +
    `|"[^"\\n]+?"` +
    `|'[^'\\n]+?'` +
    `|${PATH_ANCHOR}(?:(?!MEDIA:)\\S)+?(?:[^\\S\\n]+(?:(?!MEDIA:)\\S)+?)*?\\.(?:${ALL_DELIVERABLE_EXTS})` +
    `|${PATH_ANCHOR}(?:(?!MEDIA:)[^\\s\`"'*_,;:)\\]}\\[]|${CJK_CLASS})+?\\.[A-Za-z0-9]{1,10}` +
    `)${BOUNDARY_LOOKAHEAD}([\`"'*_]{0,2})`,
  'i',
);

const MEDIA_WIDE_TEST_RE = new RegExp(`MEDIA:\\s*[\`"']?${PATH_ANCHOR}`, 'i');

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

interface CacheEntry {
  value: InlineMediaResult;
  bytes: number;
}

function estimateResultBytes(result: InlineMediaResult): number {
  return result.dataUrl ? result.dataUrl.length : 128;
}

/**
 * Bounded LRU cache (by both entry count and payload byte budget) with in-flight deduplication
 * and a concurrency cap. Only successful (`status === 'ok'`) results are cached so transient
 * failures (offline gateway, file still being written) recover automatically on the next render.
 */
export class InlineMediaCache {
  private readonly limit: number;
  private readonly maxBytes: number;
  private readonly maxConcurrent: number;
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<InlineMediaResult>>();
  private totalBytes = 0;
  private activeLoads = 0;
  private readonly waitQueue: Array<() => void> = [];

  constructor(limit = 120, maxBytes = 48 * 1024 * 1024, maxConcurrent = 4) {
    this.limit = Math.max(1, limit);
    this.maxBytes = Math.max(1024, maxBytes);
    this.maxConcurrent = Math.max(1, maxConcurrent);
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
      return hit.value;
    }
    return undefined;
  }

  set(agentId: string, path: string, mode: InlineMediaMode, value: InlineMediaResult): void {
    if (value.status !== 'ok') return;
    const bytes = estimateResultBytes(value);
    if (bytes > this.maxBytes) return;

    const k = this.key(agentId, path, mode);
    const prev = this.entries.get(k);
    if (prev) {
      this.totalBytes -= prev.bytes;
      this.entries.delete(k);
    }
    this.entries.set(k, { value, bytes });
    this.totalBytes += bytes;

    while (this.entries.size > this.limit || this.totalBytes > this.maxBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      if (oldest) this.totalBytes -= oldest.bytes;
      this.entries.delete(oldestKey);
    }
  }

  private acquireSlot(): Promise<void> {
    if (this.activeLoads < this.maxConcurrent) {
      this.activeLoads += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waitQueue.push(() => {
        this.activeLoads += 1;
        resolve();
      });
    });
  }

  private releaseSlot(): void {
    this.activeLoads = Math.max(0, this.activeLoads - 1);
    const next = this.waitQueue.shift();
    if (next) next();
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

    const promise: Promise<InlineMediaResult> = (async () => {
      await this.acquireSlot();
      try {
        const result = await loader();
        if (result.status === 'ok' && this.inflight.get(k) === promise!) {
          this.set(agentId, path, mode, result);
        }
        return result;
      } finally {
        this.releaseSlot();
        if (this.inflight.get(k) === promise!) this.inflight.delete(k);
      }
    })();

    this.inflight.set(k, promise);
    return promise;
  }

  delete(agentId: string, path: string, mode: InlineMediaMode = 'inline'): void {
    const k = this.key(agentId, path, mode);
    const prev = this.entries.get(k);
    if (prev) {
      this.totalBytes -= prev.bytes;
      this.entries.delete(k);
    }
  }

  clearStreams(): void {
    for (const [key, entry] of this.entries) {
      if (entry.value.streamUrl) {
        this.entries.delete(key);
        this.totalBytes -= entry.bytes;
      }
    }
    this.inflight.clear();
  }

  clear(): void {
    this.entries.clear();
    this.inflight.clear();
    this.totalBytes = 0;
  }
}

/** Shared bounded cache for inline media thumbnails and full previews across chat turns. */
export const inlineMediaCache = new InlineMediaCache(120, 48 * 1024 * 1024, 4);
