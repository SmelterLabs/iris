/**
 * Artifacts: the files shown in the Artifacts tab of the right rail.
 *
 * This module holds which format a file is shown as, the shelf of open artifacts of each chat
 * session, and `openInArtifacts`, the one function the chat and the other rail tabs call to
 * show a file. Plain TypeScript with no Svelte or DOM dependency. It is small and imported by
 * the app itself; the viewer and everything heavy it needs are imported on demand
 * (`rightRailTabs.ts`).
 *
 * Only the list of open artifacts lives here. A file's content is read when its pill is
 * shown and dropped when another one is.
 */
import { formatMediaSize, isLocalMediaTarget, mediaBasename } from './inlineMedia';
import { trimEndSlashes } from './sessions';

// --- Formats ----------------------------------------------------------------------------

export type ArtifactKind = 'markdown' | 'html' | 'image' | 'pdf' | 'code' | 'unsupported';

export interface ArtifactFormat {
  kind: ArtifactKind;
  /** highlight.js language for the source view; `text` means no highlighting. */
  language: string;
  /** Short name on the language badge and in the details line. */
  label: string;
  /** False when the extension is not one Iris knows: the file is then tried as plain text. */
  known: boolean;
}

function format(kind: ArtifactKind, language: string, label: string): ArtifactFormat {
  return { kind, language, label, known: true };
}

const IMAGE_FORMAT = (label: string) => format('image', 'text', label);

const FORMATS_BY_EXTENSION: Record<string, ArtifactFormat> = {
  md: format('markdown', 'markdown', 'Markdown'),
  markdown: format('markdown', 'markdown', 'Markdown'),
  html: format('html', 'xml', 'HTML'),
  htm: format('html', 'xml', 'HTML'),
  svg: IMAGE_FORMAT('SVG'),
  png: IMAGE_FORMAT('PNG'),
  jpg: IMAGE_FORMAT('JPEG'),
  jpeg: IMAGE_FORMAT('JPEG'),
  webp: IMAGE_FORMAT('WebP'),
  gif: IMAGE_FORMAT('GIF'),
  bmp: IMAGE_FORMAT('BMP'),
  avif: IMAGE_FORMAT('AVIF'),
  ico: IMAGE_FORMAT('Icon'),
  pdf: format('pdf', 'text', 'PDF'),
  ts: format('code', 'typescript', 'TypeScript'),
  mts: format('code', 'typescript', 'TypeScript'),
  cts: format('code', 'typescript', 'TypeScript'),
  tsx: format('code', 'typescript', 'TSX'),
  js: format('code', 'javascript', 'JavaScript'),
  mjs: format('code', 'javascript', 'JavaScript'),
  cjs: format('code', 'javascript', 'JavaScript'),
  jsx: format('code', 'javascript', 'JSX'),
  json: format('code', 'json', 'JSON'),
  jsonc: format('code', 'json', 'JSON'),
  jsonl: format('code', 'json', 'JSON Lines'),
  rs: format('code', 'rust', 'Rust'),
  py: format('code', 'python', 'Python'),
  go: format('code', 'go', 'Go'),
  css: format('code', 'css', 'CSS'),
  scss: format('code', 'scss', 'SCSS'),
  sql: format('code', 'sql', 'SQL'),
  sh: format('code', 'bash', 'Shell'),
  bash: format('code', 'bash', 'Shell'),
  zsh: format('code', 'bash', 'Shell'),
  ps1: format('code', 'powershell', 'PowerShell'),
  psm1: format('code', 'powershell', 'PowerShell'),
  yaml: format('code', 'yaml', 'YAML'),
  yml: format('code', 'yaml', 'YAML'),
  toml: format('code', 'ini', 'TOML'),
  ini: format('code', 'ini', 'INI'),
  cfg: format('code', 'ini', 'Config'),
  conf: format('code', 'ini', 'Config'),
  xml: format('code', 'xml', 'XML'),
  svelte: format('code', 'xml', 'Svelte'),
  vue: format('code', 'xml', 'Vue'),
  diff: format('code', 'diff', 'Diff'),
  patch: format('code', 'diff', 'Diff'),
  c: format('code', 'c', 'C'),
  h: format('code', 'c', 'C header'),
  cpp: format('code', 'cpp', 'C++'),
  cc: format('code', 'cpp', 'C++'),
  hpp: format('code', 'cpp', 'C++ header'),
  java: format('code', 'java', 'Java'),
  kt: format('code', 'kotlin', 'Kotlin'),
  cs: format('code', 'csharp', 'C#'),
  rb: format('code', 'ruby', 'Ruby'),
  php: format('code', 'php', 'PHP'),
  swift: format('code', 'swift', 'Swift'),
  lua: format('code', 'lua', 'Lua'),
  txt: format('code', 'text', 'Text'),
  log: format('code', 'text', 'Log'),
  csv: format('code', 'text', 'CSV'),
  tsv: format('code', 'text', 'TSV'),
  lock: format('code', 'text', 'Lock file'),
};

/** Files known by their whole name, lower case. */
const FORMATS_BY_NAME: Record<string, ArtifactFormat> = {
  dockerfile: format('code', 'dockerfile', 'Dockerfile'),
  makefile: format('code', 'makefile', 'Makefile'),
  license: format('code', 'text', 'Text'),
  readme: format('code', 'text', 'Text'),
  changelog: format('code', 'text', 'Text'),
  '.gitignore': format('code', 'text', 'Git ignore'),
  '.gitattributes': format('code', 'text', 'Git attributes'),
  '.dockerignore': format('code', 'text', 'Docker ignore'),
  '.editorconfig': format('code', 'ini', 'EditorConfig'),
};

/** Known binary formats the viewer cannot draw. The backend refuses the same list. */
const UNSUPPORTED_EXTENSIONS = new Set(
  (
    'zip tar gz tgz bz2 xz 7z rar exe dll so dylib bin msi dmg iso class jar wasm o obj lib a pyc ' +
    'doc docx xls xlsx ppt pptx odt ods odp epub mp3 wav ogg oga opus m4a aac flac mp4 m4v mov ' +
    'webm mkv ogv avi ttf otf woff woff2 psd sqlite db tif tiff heic'
  ).split(' '),
);

/** The extension of a path or file name, lower case and without the dot; `''` when none. */
export function artifactExtension(path: string): string {
  const name = mediaBasename(path);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/**
 * How a file is shown, from its name. A file with an extension Iris does not know is shown
 * as plain text (`known: false`); the backend refuses it if it turns out not to be text.
 */
export function detectArtifactFormat(path: string): ArtifactFormat {
  const name = mediaBasename(path).toLowerCase();
  const byName = FORMATS_BY_NAME[name];
  if (byName) return byName;
  const extension = artifactExtension(path);
  const byExtension = FORMATS_BY_EXTENSION[extension];
  if (byExtension) return byExtension;
  if (UNSUPPORTED_EXTENSIONS.has(extension)) {
    return { kind: 'unsupported', language: 'text', label: extension.toUpperCase(), known: true };
  }
  return {
    kind: 'code',
    language: 'text',
    label: extension ? extension.toUpperCase() : 'Text',
    known: false,
  };
}

/** Whether a path names a file in a format the Artifacts tab is known to show. */
export function isArtifactPreviewable(path: string): boolean {
  const detected = detectArtifactFormat(path);
  return detected.known && detected.kind !== 'unsupported';
}

// --- Paths ------------------------------------------------------------------------------

const MAX_TARGET_CHARS = 1024;

/** Whether a cleaned target is absolute: a drive path, a POSIX path, a home path or `file://`. */
export function isAbsoluteArtifactPath(path: string): boolean {
  return isLocalMediaTarget(path);
}

/**
 * The file path a link target or a piece of text stands for, or null when it is not a file
 * path. A line reference (`src/app.ts:12:3`, `notes.md#L10`) is dropped; web and other links
 * are refused.
 */
export function cleanArtifactTarget(raw: string | null | undefined): string | null {
  let text = (raw ?? '').trim();
  if (text.startsWith('<') && text.endsWith('>')) text = text.slice(1, -1).trim();
  if (!text || text.length > MAX_TARGET_CHARS || text.startsWith('#') || text.startsWith('//')) {
    return null;
  }
  const isFileUrl = /^file:\/\//i.test(text);
  text = text.replace(/#L\d+(?:[-:,]L?\d+)*$/i, '').replace(/:\d+(?::\d+)?$/, '');
  // Any other scheme is not a file. One letter before the colon is a Windows drive.
  if (!isFileUrl && /^[a-z][a-z0-9+.-]+:/i.test(text)) return null;
  if (!isFileUrl && /%[0-9a-f]{2}/i.test(text)) {
    try {
      text = decodeURIComponent(text);
    } catch {
      // Not percent-encoded after all.
    }
  }
  if (!text || text.includes('\0') || /[\r\n]/.test(text)) return null;
  return text;
}

/**
 * The file a Markdown link points at, when it is a file the Artifacts tab shows: an absolute
 * or relative path with a known format. Null for everything else, which stays a normal link.
 */
export function artifactLinkTarget(href: string | null | undefined): string | null {
  const target = cleanArtifactTarget(href);
  return target && isArtifactPreviewable(target) ? target : null;
}

/** Office files have no viewer. The tab then offers to save the file or to show it in its folder. */
const OFFICE = /\.(?:docx?|xlsx?|pptx?)$/i;
/** Code, products and sites that end like a file name: `console.log`, `response.json`, `Node.js`, `docs.rs`. */
const NO_FILE_NAME =
  /^(?:this|self|args|window|document|process|console|math|np|numpy|torch|mock|axios|requests?|req|res|resp|response)\.|^(?:node|next|nuxt|vue|three)\.js$|^(?:docs|rustup)\.rs$|^(?:bun|brew|astral|vercel)\.sh$/i;

/** Whether a path is only a file's name, so that the file can be in any folder of the project. */
export function isBareFileName(path: string): boolean {
  return !/[/\\]/.test(path);
}

/**
 * The file a piece of inline code names, when it reads like one: no spaces, a known format, and
 * an absolute path, a path with a folder, or a file name such as `config.json`. A name without
 * an extension is a word, other than the few that only files have.
 */
export function artifactPathFromCode(text: string | null | undefined): string | null {
  const raw = (text ?? '').trim();
  if (!raw || raw.length > 400 || /[\s<>|"*?(){}=;,$`]/.test(raw)) return null;
  const target = cleanArtifactTarget(raw);
  if (!target || !(isArtifactPreviewable(target) || OFFICE.test(target))) return null;
  if (isAbsoluteArtifactPath(target)) return target;
  if (target.startsWith('-')) return null;
  if (!isBareFileName(target)) return target;
  // `C:main.ts` and `&mu.lock`: a drive without a folder, or an expression.
  if (/[:&!]/.test(target)) return null;
  return /\.|^(?:Dockerfile|Makefile|LICENSE)$/.test(target) && !NO_FILE_NAME.test(target) ? target : null;
}

/** The folder a path is in, with the separators the path uses; null at a root or for a bare name. */
export function artifactDirname(path: string): string | null {
  const trimmed = trimEndSlashes(path, '/\\');
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (cut < 0) return null;
  if (cut === 0) return trimmed.slice(0, 1);
  const parent = trimmed.slice(0, cut);
  return /^[A-Za-z]:$/.test(parent) ? `${parent}${trimmed[cut]}` : parent;
}

// --- Shelf ------------------------------------------------------------------------------

export interface ArtifactItem {
  id: string;
  name: string;
  format: ArtifactFormat;
  /** The agent whose host the file is read on. Empty for an artifact made of text. */
  agentId: string;
  /** The path as it was asked for. Empty for an artifact made of text. */
  path: string;
  /** Folder a relative `path` is looked up in. */
  base: string | null;
  /** Content handed over by the caller (a diff, say) instead of a file to read. */
  text: string | null;
  /** The file change `text` is about. */
  change?: ArtifactChange;
}

/** What is needed to comment on a file's change that another tab handed over as text. */
export interface ArtifactChange {
  /** The changed file, as its repository names it. */
  path: string;
  /** The change as it is now: empty when there is none any more, null when that is not known. */
  reread: () => Promise<string | null>;
}

export interface ArtifactShelf {
  items: ArtifactItem[];
  activeId: string | null;
}

/** Most artifacts one session keeps on its shelf; the oldest one makes room for a new one. */
export const ARTIFACT_SHELF_LIMIT = 12;
/** Most sessions whose shelves are kept. */
export const ARTIFACT_SESSION_LIMIT = 24;

export const EMPTY_SHELF: ArtifactShelf = Object.freeze({ items: [], activeId: null });

/** A file on an agent's host. */
export interface ArtifactFileRequest {
  path: string;
  /** Defaults to the agent of the session open in the chat. */
  agentId?: string;
  /** Folder a relative path is looked up in. Defaults to the session's project folder. */
  base?: string | null;
  /** Shelf to put it on. Defaults to the session open in the chat. */
  sessionKey?: string;
}

/** Text the caller already has, such as a diff. */
export interface ArtifactTextRequest {
  title: string;
  text: string;
  /** A file name or extension to pick the format from, such as `diff`. Defaults to the title. */
  formatHint?: string;
  /** Opening the same id again replaces the text. Defaults to the title. */
  id?: string;
  sessionKey?: string;
  /** The file change the text is about. */
  change?: ArtifactChange;
}

export type ArtifactRequest = ArtifactFileRequest | ArtifactTextRequest;

function isTextRequest(request: ArtifactRequest): request is ArtifactTextRequest {
  return typeof (request as ArtifactTextRequest).text === 'string';
}

/**
 * A file's full path: joined to its base folder, with one kind of slash and `.` and `..`
 * worked out. Still relative when there is no base to join it to.
 */
export function absoluteArtifactPath(path: string, base: string | null): string {
  let text = path;
  const fileUrl = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(text);
  if (fileUrl) {
    try {
      text = decodeURIComponent(fileUrl[1]);
    } catch {
      text = fileUrl[1];
    }
    if (/^\/[A-Za-z]:/.test(text)) text = text.slice(1);
  }
  if (!isAbsoluteArtifactPath(text) && base) text = `${base}/${text}`;
  text = text.replace(/\\/g, '/');
  const drive = /^[A-Za-z]:/.exec(text)?.[0] ?? '';
  const rooted = text.slice(drive.length).startsWith('/');
  const parts: string[] = [];
  for (const part of text.slice(drive.length).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
      else if (!rooted) parts.push(part);
      continue;
    }
    parts.push(part);
  }
  return `${drive}${rooted ? '/' : ''}${parts.join('/')}`;
}

/**
 * A file's path as it is compared, never shown or read: its full path, with a Windows drive
 * path in lower case. It makes `docs/../README.md` and a full path to the same file one artifact.
 */
export function artifactIdentityPath(path: string, base: string | null): string {
  const full = absoluteArtifactPath(path, base);
  return /^[A-Za-z]:/.test(full) ? full.toLowerCase() : full;
}

export function fileArtifactId(agentId: string, path: string, base: string | null): string {
  return `file\n${agentId}\n${artifactIdentityPath(path, base)}`;
}

export interface ArtifactDefaults {
  agentId: string | null;
  cwd: string | null;
}

/** The shelf item a request stands for, or null when it names nothing that can be shown. */
export function artifactItemFor(
  request: ArtifactRequest,
  defaults: ArtifactDefaults = { agentId: null, cwd: null },
): ArtifactItem | null {
  if (isTextRequest(request)) {
    const title = request.title.trim();
    if (!title) return null;
    const hint = request.formatHint?.trim();
    const detected = detectArtifactFormat(hint ? (hint.includes('.') ? hint : `x.${hint}`) : title);
    return {
      id: `text\n${request.id?.trim() || title}`,
      name: title,
      // Text is never drawn as an image or a PDF, whatever its title looks like.
      format:
        detected.kind === 'markdown' || detected.kind === 'html' || detected.kind === 'code'
          ? detected
          : { kind: 'code', language: 'text', label: 'Text', known: true },
      agentId: '',
      path: '',
      base: null,
      text: request.text,
      ...(request.change ? { change: request.change } : {}),
    };
  }
  const path = cleanArtifactTarget(request.path);
  const agentId = (request.agentId ?? defaults.agentId ?? '').trim();
  if (!path || !agentId) return null;
  const base = (request.base === undefined ? defaults.cwd : request.base)?.trim() || null;
  return {
    id: fileArtifactId(agentId, path, base),
    name: mediaBasename(path),
    format: detectArtifactFormat(path),
    agentId,
    path,
    base,
    text: null,
  };
}

/**
 * Put an item on a shelf and show it. An item that is already there keeps its place (and
 * takes the new text, for an artifact made of text). Past the limit the oldest other item
 * is dropped.
 */
export function shelfOpen(
  shelf: ArtifactShelf,
  item: ArtifactItem,
  limit: number = ARTIFACT_SHELF_LIMIT,
): ArtifactShelf {
  const index = shelf.items.findIndex((existing) => existing.id === item.id);
  if (index >= 0) {
    const items = shelf.items.slice();
    items[index] = item;
    return { items, activeId: item.id };
  }
  const items = [...shelf.items, item];
  while (items.length > Math.max(1, limit)) items.shift();
  return { items, activeId: item.id };
}

/** Show an item that is on the shelf; anything else leaves the shelf as it is. */
export function shelfSelect(shelf: ArtifactShelf, id: string): ArtifactShelf {
  if (shelf.activeId === id || !shelf.items.some((item) => item.id === id)) return shelf;
  return { items: shelf.items, activeId: id };
}

/**
 * Take an item off the shelf. When it was the one shown, the item after it is shown, or the
 * one before it when it was the last.
 */
export function shelfClose(shelf: ArtifactShelf, id: string): ArtifactShelf {
  const index = shelf.items.findIndex((item) => item.id === id);
  if (index < 0) return shelf;
  const items = shelf.items.filter((item) => item.id !== id);
  if (shelf.activeId !== id) return { items, activeId: shelf.activeId };
  const next = items[index] ?? items[index - 1] ?? null;
  return { items, activeId: next?.id ?? null };
}

export function activeArtifact(shelf: ArtifactShelf): ArtifactItem | null {
  return shelf.items.find((item) => item.id === shelf.activeId) ?? null;
}

// --- Store ------------------------------------------------------------------------------

export interface ArtifactsState {
  /** Shelves by session key, least recently used first. */
  shelves: Record<string, ArtifactShelf>;
}

/** What the app tells this module about the session open in the chat. */
export interface ArtifactSession {
  sessionKey: string;
  agentId: string | null;
  cwd: string | null;
}

/** The shelf key of a session: its agent and its id, or `''` when no session is open. */
export function artifactSessionKey(
  session: { id: string; agentId: string } | null | undefined,
): string {
  return session ? `${session.agentId}:${session.id}` : '';
}

let state: ArtifactsState = { shelves: {} };
let currentSession: ArtifactSession = { sessionKey: '', agentId: null, cwd: null };
let showRail: (() => void) | null = null;
const subscribers = new Set<(value: ArtifactsState) => void>();

function publish(next: ArtifactsState) {
  state = next;
  for (const run of subscribers) run(state);
}

function writeShelf(sessionKey: string, shelf: ArtifactShelf) {
  const shelves = { ...state.shelves };
  // Re-inserting moves the session to the most recently used end.
  delete shelves[sessionKey];
  if (shelf.items.length > 0) shelves[sessionKey] = shelf;
  const keys = Object.keys(shelves);
  for (const key of keys.slice(0, Math.max(0, keys.length - ARTIFACT_SESSION_LIMIT))) {
    if (key !== sessionKey && key !== currentSession.sessionKey) delete shelves[key];
  }
  publish({ shelves });
}

/** The open artifacts, as a store: `$artifacts` in a component, or `subscribe` elsewhere. */
export const artifacts = {
  subscribe(run: (value: ArtifactsState) => void): () => void {
    subscribers.add(run);
    run(state);
    return () => {
      subscribers.delete(run);
    };
  },
};

export function shelfFor(value: ArtifactsState, sessionKey: string): ArtifactShelf {
  return value.shelves[sessionKey] ?? EMPTY_SHELF;
}

/** Called by the app whenever the session open in the chat changes. */
export function setArtifactSession(session: ArtifactSession | null): void {
  currentSession = session ?? { sessionKey: '', agentId: null, cwd: null };
}

/**
 * Called once by the app with the function that opens the right rail on the Artifacts tab.
 * Returns a function that takes it back.
 */
export function registerArtifactRail(open: () => void): () => void {
  showRail = open;
  return () => {
    if (showRail === open) showRail = null;
  };
}

/**
 * Show a file, or text the caller already has, in the Artifacts tab, opening the rail when
 * it is closed. This is the one way in for the chat and for the other tabs of the rail.
 * Returns false when the request names nothing that can be shown: an empty path, or a file
 * with no agent to read it through.
 */
export function openInArtifacts(request: ArtifactRequest): boolean {
  const item = artifactItemFor(request, currentSession);
  if (!item) return false;
  const sessionKey = request.sessionKey ?? currentSession.sessionKey;
  writeShelf(sessionKey, shelfOpen(shelfFor(state, sessionKey), item));
  showRail?.();
  return true;
}

export function selectArtifact(sessionKey: string, id: string): void {
  const shelf = shelfFor(state, sessionKey);
  const next = shelfSelect(shelf, id);
  if (next !== shelf) writeShelf(sessionKey, next);
}

export function closeArtifact(sessionKey: string, id: string): void {
  const shelf = shelfFor(state, sessionKey);
  const next = shelfClose(shelf, id);
  if (next !== shelf) writeShelf(sessionKey, next);
}

/**
 * Put a file in the place of an item, such as the one that only a name stood for. Nothing happens
 * when the item was closed meanwhile, and the rail stays as it is.
 */
export function replaceArtifactFile(sessionKey: string, id: string, request: ArtifactFileRequest): void {
  const shelf = shelfFor(state, sessionKey);
  const file = artifactItemFor(request);
  if (!file || !shelf.items.some((item) => item.id === id)) return;
  const items = shelf.items
    .filter((item) => item.id === id || item.id !== file.id)
    .map((item) => (item.id === id ? file : item));
  writeShelf(sessionKey, { items, activeId: shelf.activeId === id ? file.id : shelf.activeId });
}

/** Show the newer text of an artifact made of text. Nothing is opened or selected. */
export function replaceArtifactText(sessionKey: string, id: string, text: string): void {
  const shelf = shelfFor(state, sessionKey);
  if (!shelf.items.some((item) => item.id === id && item.text !== null)) return;
  const items = shelf.items.map((item) => (item.id === id ? { ...item, text } : item));
  writeShelf(sessionKey, { ...shelf, items });
}

/** Forget every shelf and registration. For tests. */
export function resetArtifacts(): void {
  currentSession = { sessionKey: '', agentId: null, cwd: null };
  showRail = null;
  publish({ shelves: {} });
}

// --- Reading a file ---------------------------------------------------------------------

export type FilePreviewStatus =
  | 'ok'
  | 'missing'
  | 'too_large'
  | 'unsupported'
  | 'denied'
  | 'invalid'
  | 'no_bridge'
  | 'unreachable'
  | 'error';

/** The backend's answer to a preview request (`workspace_files.rs`). */
export interface FilePreview {
  status: FilePreviewStatus;
  name: string;
  /** The file that was read, as an absolute path where the backend knows it. */
  path: string;
  size: number | null;
  limit: number | null;
  encoding: 'text' | 'base64' | null;
  content: string | null;
  mime: string | null;
  /** True when the file is on the computer Iris runs on. */
  local: boolean;
  reason: string | null;
}

export interface ArtifactProblem {
  title: string;
  detail: string;
  /** Whether asking again can give another answer. */
  retry: boolean;
}

/** A preview answer that only says why there is nothing to show. */
export function failedPreview(
  status: Exclude<FilePreviewStatus, 'ok'>,
  item: Pick<ArtifactItem, 'name' | 'path'>,
  reason: string,
): FilePreview {
  return {
    status,
    name: item.name,
    path: item.path,
    size: null,
    limit: null,
    encoding: null,
    content: null,
    mime: null,
    local: false,
    reason,
  };
}

/** The words of an error state, for an answer that is not `ok`. */
export function describePreviewProblem(preview: FilePreview): ArtifactProblem {
  const reason = preview.reason?.trim() || '';
  switch (preview.status) {
    case 'missing':
      return {
        title: 'File not found',
        detail: reason || 'This file was not found. It may have been moved, renamed or deleted.',
        retry: true,
      };
    case 'too_large': {
      const size = formatMediaSize(preview.size);
      const limit = formatMediaSize(preview.limit);
      const detail =
        size && limit
          ? `This file is ${size}. A preview reads up to ${limit}.`
          : limit
            ? `This file is larger than the ${limit} a preview reads.`
            : reason || 'This file is larger than a preview reads.';
      return { title: 'File too large to preview', detail, retry: false };
    }
    case 'unsupported':
      return {
        title: 'No preview for this kind of file',
        detail: reason || 'Iris has no viewer for this kind of file.',
        retry: false,
      };
    case 'denied':
      return {
        title: 'This file is not opened here',
        detail: reason || 'Iris does not open files that usually hold passwords or keys.',
        retry: false,
      };
    case 'invalid':
      return {
        title: 'This path cannot be opened',
        detail: reason || 'This is not a valid file path.',
        retry: false,
      };
    case 'no_bridge':
      return {
        title: 'This host cannot show files yet',
        detail:
          reason ||
          "This host's gateway does not offer file previews. Install or update the optional iris-gateway-bridge plugin on that host to read its files here.",
        retry: true,
      };
    case 'unreachable':
      return {
        title: 'Host not reachable',
        detail: reason || 'The host could not be reached. Check that its gateway is running.',
        retry: true,
      };
    default:
      return {
        title: 'Could not read this file',
        detail: reason || 'Something went wrong while reading this file.',
        retry: true,
      };
  }
}

/** `Markdown · 12.4 KB`, for the line under the file name. */
export function artifactDetails(item: ArtifactItem, preview: FilePreview | null): string {
  const size = item.text === null ? formatMediaSize(preview?.size) : null;
  return [item.format.label, size].filter(Boolean).join(' · ');
}

/**
 * Whether an HTML page names files beside it (style sheets, scripts, pictures, other pages). The
 * preview holds the page alone, so those are missing from it.
 */
export function usesOtherFiles(html: string): boolean {
  const page = new DOMParser().parseFromString(html, 'text/html');
  return [...page.querySelectorAll('link[href], script[src], img[src], a[href], source[src], iframe[src]')].some((el) => {
    const target = (el.getAttribute('src') ?? el.getAttribute('href') ?? '').trim();
    return target !== '' && !/^(#|[a-z][a-z0-9+.-]*:|\/\/)/i.test(target);
  });
}
