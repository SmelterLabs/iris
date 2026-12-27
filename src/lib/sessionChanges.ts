/**
 * Session-specific changed files: extracts files created, edited, patched, moved or deleted
 * during the currently open session from persisted transcript messages and live run tool calls,
 * and cross-references them with repository-wide git `SessionChanges`.
 *
 * Plain TypeScript with no Svelte or DOM dependency (tests in `sessionChanges.test.ts`).
 */
import type { ChangeBadge, ChangedFile, SessionChanges } from './changes';
import { isToolResultError } from './transcript';
import {
  createCommitTracker,
  isCommitted,
  mergeSessionCommits,
  type SessionCommits,
} from './sessionCommits';
import type { ActiveRunState, PersistedMessage, RunToolCall } from './types';

export type ChangesScope = 'session' | 'repo';

export type SessionFileAction = 'created' | 'edited' | 'deleted' | 'moved';

/** One file mutated by tool calls during a session (deduplicated across edits). */
export interface SessionTouchedFile {
  /** Cleaned path as observed from tool calls (forward slashes, normalized `.` / `..`). */
  rawPath: string;
  /** Earlier path when renamed or moved, if known. */
  oldRawPath: string | null;
  /** Latest mutation kind applied to this file in the session. */
  action: SessionFileAction;
  /** Number of successful (or in-flight) mutating tool calls that touched this file. */
  editCount: number;
  /** Monotonic order of the latest touch. */
  lastOrder: number;
  /** True while the latest tool call touching this file is still running. */
  inProgress: boolean;
  /** The chat itself is known to have committed the file after its latest touch. */
  committed?: boolean;
}

/** One row rendered in `This session` mode of the Changes tab. */
export type SessionChangeRow =
  | {
      /** Display path (repo-relative when inside the git root). */
      path: string;
      /** Path passed to `openInArtifacts` for file preview fallback. */
      openPath: string;
      /** Base directory for `openPath` (null when `openPath` is absolute). */
      openBase: string | null;
      gitFile: ChangedFile;
      action: SessionFileAction;
      editCount: number;
      inProgress: boolean;
      source: 'git';
    }
  | {
      /** Display path (repo-relative, cwd-relative, or normalized full path). */
      path: string;
      /** Path passed to `openInArtifacts` when opening the file preview. */
      openPath: string;
      /** Base directory for `openPath` (null when `openPath` is absolute). */
      openBase: string | null;
      gitFile: null;
      action: SessionFileAction;
      editCount: number;
      inProgress: boolean;
      /**
       * Inside a git repository, for a file that git lists no change for: `'committed'` when a
       * commit of it is confirmed (`sessionCommits.ts`), else `'unchanged'` (undone, or
       * committed in a way the chat does not show). `'file'` for non-git folders, paths outside
       * the repository root, and files that a shortened git list may have left out.
       */
      source: 'committed' | 'unchanged' | 'file';
    };

export interface ExtractedSessionFiles {
  files: SessionTouchedFile[];
  /** Tool call ids already accounted for in persisted messages, to avoid double counting live runs. */
  callIds: ReadonlySet<string>;
  /** Commits the messages prove, for files that were touched in earlier messages. */
  commits?: SessionCommits;
}

// --- Tool classification ----------------------------------------------------------------

type MutatingCategory = 'create' | 'edit' | 'delete' | 'move' | 'patch';

const CREATE_TOOLS = new Set([
  'write_file',
  'create_file',
  'write_to_file',
  'save_file',
  'create_or_update_file',
  'overwrite_file',
]);

const EDIT_TOOLS = new Set([
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'str_replace',
  'str_replace_editor',
  'insert_text',
  'update_file',
  'modify_file',
  'append_file',
]);

const DELETE_TOOLS = new Set(['delete_file', 'remove_file', 'unlink_file', 'rm_file']);

const MOVE_TOOLS = new Set(['move_file', 'rename_file']);

const PATCH_TOOLS = new Set(['patch', 'apply_patch', 'apply_diff']);

const SHELL_TOOLS = new Set([
  'terminal',
  'bash',
  'shell',
  'run_command',
  'execute_command',
  'run_terminal_cmd',
  'powershell',
]);

const SINGLE_PATH_KEYS = [
  'path',
  'file_path',
  'target_file',
  'filepath',
  'filename',
  'file',
  'target_path',
  'TargetFile',
  'Path',
  'AbsolutePath',
] as const;

const MOVE_DEST_KEYS = [
  'new_path',
  'destination',
  'dest',
  'dst',
  'to',
  'target_path',
  'target',
  'new_file_path',
  'dest_path',
] as const;

const MOVE_SRC_KEYS = [
  'old_path',
  'source',
  'src',
  'from',
  'path',
  'file_path',
  'source_path',
  'old_file_path',
] as const;

const PATCH_TEXT_KEYS = ['patch', 'diff', 'input', 'content', 'patch_text', 'unified_diff'] as const;

function baseToolName(rawName: string): string {
  const lower = rawName.trim().toLowerCase();
  if (!lower) return '';
  if (lower.includes('__')) {
    const parts = lower.split('__').filter(Boolean);
    return parts[parts.length - 1] ?? lower;
  }
  const cut = Math.max(lower.lastIndexOf('.'), lower.lastIndexOf(':'), lower.lastIndexOf('/'));
  return cut >= 0 ? lower.slice(cut + 1) : lower;
}

function classifyToolBase(name: string): MutatingCategory | null {
  if (!name) return null;
  if (CREATE_TOOLS.has(name)) return 'create';
  if (EDIT_TOOLS.has(name)) return 'edit';
  if (DELETE_TOOLS.has(name)) return 'delete';
  if (MOVE_TOOLS.has(name)) return 'move';
  if (PATCH_TOOLS.has(name)) return 'patch';
  return null;
}

function classifyTool(rawName: string): MutatingCategory | null {
  return classifyToolBase(baseToolName(rawName));
}

/** Whether a tool name represents a file-mutating tool. */
export function isFileMutatingTool(toolName: string): boolean {
  return classifyTool(toolName) !== null;
}

// --- Path normalization & matching ------------------------------------------------------

/** True when a path starts with a Windows drive letter (`C:/` or `C:\`). */
export function isWindowsDrivePath(path: string | null | undefined): boolean {
  return Boolean(path && /^[A-Za-z]:[/\\]/.test(path.trim()));
}

/** True when a path is absolute (POSIX `/`, Windows drive `C:\`, or `~/`). */
export function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || isWindowsDrivePath(path) || path.startsWith('~/');
}

/**
 * Cleans a raw file path string: trims quotes/whitespace, decodes `file://`, turns backslashes
 * into forward slashes, and resolves `.` and `..` segments. Returns null for empty, invalid,
 * or non-file URL inputs.
 */
export function cleanToolPath(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  let text = raw.trim();
  if (!text) return null;
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'")) ||
    (text.startsWith('`') && text.endsWith('`'))
  ) {
    text = text.slice(1, -1).trim();
  }
  if (!text || text.includes('\0') || /[\r\n]/.test(text)) return null;

  const fileUrl = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(text);
  if (fileUrl) {
    try {
      text = decodeURIComponent(fileUrl[1]);
    } catch {
      text = fileUrl[1];
    }
    if (/^\/[A-Za-z]:/.test(text)) text = text.slice(1);
  } else if (/^[a-z][a-z0-9+.-]+:/i.test(text)) {
    // Reject http:, https:, mailto:, etc.; single-letter Windows drive paths pass.
    return null;
  }

  text = text.replace(/\\/g, '/');
  const drive = /^[A-Za-z]:/.exec(text)?.[0] ?? '';
  const afterDrive = text.slice(drive.length);
  const rooted = afterDrive.startsWith('/');
  const homePrefix = !drive && !rooted && (afterDrive === '~' || afterDrive.startsWith('~/'));
  const body = homePrefix ? afterDrive.slice(1) : afterDrive;

  const parts: string[] = [];
  for (const part of body.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') {
        parts.pop();
      } else if (!rooted && !homePrefix) {
        parts.push('..');
      }
      continue;
    }
    parts.push(part);
  }

  if (homePrefix) {
    return parts.length > 0 ? `~/${parts.join('/')}` : null;
  }
  if (parts.length === 0) return null;
  return `${drive}${rooted ? '/' : ''}${parts.join('/')}`;
}

/** Normalizes a directory path (forward slashes, no trailing slash except root). */
export function normalizeDirPath(dir: string | null | undefined): string | null {
  if (typeof dir !== 'string') return null;
  let text = dir.trim();
  if (!text) return null;
  text = text.replace(/\\/g, '/');
  const drive = /^[A-Za-z]:/.exec(text)?.[0] ?? '';
  const afterDrive = text.slice(drive.length);
  const rooted = afterDrive.startsWith('/');
  const homePrefix = !drive && !rooted && (afterDrive === '~' || afterDrive.startsWith('~/'));
  const body = homePrefix ? afterDrive.slice(1) : afterDrive;
  const parts: string[] = [];
  for (const part of body.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
      else if (!rooted && !homePrefix) parts.push('..');
      continue;
    }
    parts.push(part);
  }
  if (homePrefix) return parts.length > 0 ? `~/${parts.join('/')}` : '~';
  if (parts.length === 0) return rooted ? `${drive}/` : null;
  return `${drive}${rooted ? '/' : ''}${parts.join('/')}`;
}

/** Resolves a normalized path against `baseDir` when the path is relative. */
export function resolvePathAgainst(path: string, baseDir: string | null | undefined): string {
  const cleaned = cleanToolPath(path);
  if (!cleaned) return path;
  if (isAbsolutePath(cleaned)) return cleaned;
  const base = normalizeDirPath(baseDir);
  if (!base) return cleaned;
  const joined = base.endsWith('/') ? `${base}${cleaned}` : `${base}/${cleaned}`;
  return cleanToolPath(joined) ?? joined;
}

/** Case-insensitive comparison key on Windows paths, exact on POSIX paths. */
export function pathMatchKey(resolvedPath: string, caseInsensitive: boolean): string {
  const lower = caseInsensitive || isWindowsDrivePath(resolvedPath);
  return lower ? resolvedPath.toLowerCase() : resolvedPath;
}

/**
 * Returns `resolvedPath` relative to `rootDir` (with forward slashes) when it sits inside
 * `rootDir`, or null otherwise.
 */
export function relativeToDirectory(
  resolvedPath: string,
  rootDir: string | null | undefined,
  caseInsensitive: boolean,
): string | null {
  const root = normalizeDirPath(rootDir);
  if (!root) return null;
  const prefix = root.endsWith('/') ? root : `${root}/`;
  const ci = caseInsensitive || isWindowsDrivePath(root) || isWindowsDrivePath(resolvedPath);
  const left = ci ? resolvedPath.toLowerCase() : resolvedPath;
  const right = ci ? prefix.toLowerCase() : prefix;
  if (!left.startsWith(right)) return null;
  const rel = resolvedPath.slice(prefix.length);
  return rel || null;
}

// --- Argument & patch parsing -----------------------------------------------------------

interface ExtractedTarget {
  path: string;
  oldPath: string | null;
  action: SessionFileAction;
}

/**
 * Payloads above this character length use the single-pass top-level JSON scanner instead of
 * `JSON.parse`, avoiding full allocation of multi-hundred-KB file contents or tool outputs.
 */
const FAST_JSON_THRESHOLD = 4096;
const FAST_JSON_MAX_WANTED_STRING = 4096;
const JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

const SINGLE_PATH_ARG_KEYS: ReadonlySet<string> = new Set([...SINGLE_PATH_KEYS, 'command']);
const BATCH_ABORT_KEYS: ReadonlySet<string> = new Set(['paths', 'files']);
const MOVE_ARG_KEYS: ReadonlySet<string> = new Set([...MOVE_DEST_KEYS, ...MOVE_SRC_KEYS]);
const PATCH_ARG_KEYS: ReadonlySet<string> = new Set([...SINGLE_PATH_KEYS, 'mode']);
const PATCH_TEXT_KEY_SET: ReadonlySet<string> = new Set(PATCH_TEXT_KEYS);
const SHELL_ARG_KEYS: ReadonlySet<string> = new Set(['command', 'cmd', 'CommandLine', 'workdir', 'cwd', 'Cwd']);
const FAILED_RESULT_KEYS: ReadonlySet<string> = new Set(['exit_code', 'success', 'error', 'message', 'ok', 'status']);

function isJsonWs(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function hasNonWhitespace(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c > 32 && c < 127) return true;
    if (c >= 127) return text.trim().length > 0;
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 11 && c !== 12) return true;
  }
  return false;
}

function scanJsonStringEnd(raw: string, openQuote: number, limit: number): number {
  let p = openQuote + 1;
  while (p < limit) {
    const q = raw.indexOf('"', p);
    if (q < 0 || q >= limit) return -1;
    let bs = 0;
    while (q - 1 - bs > openQuote && raw.charCodeAt(q - 1 - bs) === 92) bs += 1;
    if ((bs & 1) === 0) return q;
    p = q + 1;
  }
  return -1;
}

function decodeShortJsonString(raw: string, openQuote: number, closeQuote: number): string | null {
  let hasBackslash = false;
  for (let i = openQuote + 1; i < closeQuote; i += 1) {
    const c = raw.charCodeAt(i);
    if (c < 32) return null;
    if (c === 92) hasBackslash = true;
  }
  if (!hasBackslash) return raw.slice(openQuote + 1, closeQuote);
  try {
    return JSON.parse(raw.slice(openQuote, closeQuote + 1)) as string;
  } catch {
    return null;
  }
}

/**
 * Scans top-level properties of a large JSON object string without allocating skipped string
 * or container values. Returns `null` when `raw` is definitely not a `{...}` object, `'fallback'`
 * when exact `JSON.parse` is needed (malformed syntax, abort key, or complex/oversized wanted
 * value), or a null-prototype record containing only the top-level keys from `wantedKeys`.
 */
function scanTopLevelJsonObject(
  raw: string,
  wantedKeys: ReadonlySet<string>,
  abortKeys: ReadonlySet<string> | null = null,
): Record<string, unknown> | 'fallback' | null {
  const len = raw.length;
  let start = 0;
  while (start < len && isJsonWs(raw.charCodeAt(start))) start += 1;
  if (start >= len) return null;
  const first = raw.charCodeAt(start);
  if (first === 11 || first === 12 || first > 127) return 'fallback';
  if (first !== 123 /* '{' */) return null;

  let end = len - 1;
  while (end > start && isJsonWs(raw.charCodeAt(end))) end -= 1;
  const last = raw.charCodeAt(end);
  if (last === 11 || last === 12 || last > 127) return 'fallback';
  if (last !== 125 /* '}' */) return null;

  let i = start + 1;
  while (i < end && isJsonWs(raw.charCodeAt(i))) i += 1;
  if (i >= end) return Object.create(null) as Record<string, unknown>;

  let nextNl = raw.indexOf('\n', start + 1);
  let nextCr = raw.indexOf('\r', start + 1);
  const hasLineBreakInString = (sStart: number, sEnd: number): boolean => {
    if (nextNl >= 0) {
      if (nextNl <= sStart) nextNl = raw.indexOf('\n', sStart + 1);
      if (nextNl >= 0 && nextNl < sEnd) return true;
    }
    if (nextCr >= 0) {
      if (nextCr <= sStart) nextCr = raw.indexOf('\r', sStart + 1);
      if (nextCr >= 0 && nextCr < sEnd) return true;
    }
    return false;
  };
  const isTopDelimiter = (pos: number): boolean => {
    if (pos >= end) return true;
    const c = raw.charCodeAt(pos);
    return isJsonWs(c) || c === 44 /* ',' */ || c === 125 /* '}' */;
  };

  const skipValue = (): boolean => {
    if (i >= end) return false;
    const c = raw.charCodeAt(i);
    if (c === 34 /* '"' */) {
      const close = scanJsonStringEnd(raw, i, end);
      if (close < 0 || hasLineBreakInString(i, close)) return false;
      i = close + 1;
      return true;
    }
    if (c === 123 /* '{' */ || c === 91 /* '[' */) {
      const stack: number[] = [c === 123 ? 125 : 93];
      i += 1;
      while (i < end && stack.length > 0) {
        const ch = raw.charCodeAt(i);
        if (ch === 34) {
          const close = scanJsonStringEnd(raw, i, end);
          if (close < 0 || hasLineBreakInString(i, close)) return false;
          i = close + 1;
          continue;
        }
        if (ch === 123) stack.push(125);
        else if (ch === 91) stack.push(93);
        else if (ch === 125 || ch === 93) {
          if (stack.pop() !== ch) return false;
        }
        i += 1;
      }
      return stack.length === 0;
    }
    if (c === 116 /* 't' */) {
      if (!raw.startsWith('true', i) || !isTopDelimiter(i + 4)) return false;
      i += 4;
      return true;
    }
    if (c === 102 /* 'f' */) {
      if (!raw.startsWith('false', i) || !isTopDelimiter(i + 5)) return false;
      i += 5;
      return true;
    }
    if (c === 110 /* 'n' */) {
      if (!raw.startsWith('null', i) || !isTopDelimiter(i + 4)) return false;
      i += 4;
      return true;
    }
    if (c === 45 /* '-' */ || (c >= 48 && c <= 57)) {
      const numStart = i;
      i += 1;
      while (i < end && !isTopDelimiter(i)) i += 1;
      return JSON_NUMBER_RE.test(raw.slice(numStart, i));
    }
    return false;
  };

  const out = Object.create(null) as Record<string, unknown>;
  while (i < end) {
    if (raw.charCodeAt(i) !== 34 /* '"' */) return 'fallback';
    const keyEnd = scanJsonStringEnd(raw, i, end);
    if (keyEnd < 0 || hasLineBreakInString(i, keyEnd)) return 'fallback';
    let key: string | null = null;
    if (keyEnd - i <= 128) {
      key = decodeShortJsonString(raw, i, keyEnd);
      if (key === null) return 'fallback';
    }
    i = keyEnd + 1;

    while (i < end && isJsonWs(raw.charCodeAt(i))) i += 1;
    if (i >= end || raw.charCodeAt(i) !== 58 /* ':' */) return 'fallback';
    i += 1;
    while (i < end && isJsonWs(raw.charCodeAt(i))) i += 1;
    if (i >= end) return 'fallback';

    if (key !== null && abortKeys?.has(key)) return 'fallback';

    if (key !== null && wantedKeys.has(key)) {
      const vc = raw.charCodeAt(i);
      if (vc === 34 /* '"' */) {
        const vEnd = scanJsonStringEnd(raw, i, end);
        if (vEnd < 0 || vEnd - i > FAST_JSON_MAX_WANTED_STRING) return 'fallback';
        const decoded = decodeShortJsonString(raw, i, vEnd);
        if (decoded === null) return 'fallback';
        out[key] = decoded;
        i = vEnd + 1;
      } else if (vc === 116 && raw.startsWith('true', i) && isTopDelimiter(i + 4)) {
        out[key] = true;
        i += 4;
      } else if (vc === 102 && raw.startsWith('false', i) && isTopDelimiter(i + 5)) {
        out[key] = false;
        i += 5;
      } else if (vc === 110 && raw.startsWith('null', i) && isTopDelimiter(i + 4)) {
        out[key] = null;
        i += 4;
      } else if (vc === 45 || (vc >= 48 && vc <= 57)) {
        const numStart = i;
        i += 1;
        while (i < end && !isTopDelimiter(i)) i += 1;
        const tok = raw.slice(numStart, i);
        if (!JSON_NUMBER_RE.test(tok)) return 'fallback';
        out[key] = Number(tok);
      } else {
        return 'fallback';
      }
    } else if (!skipValue()) {
      return 'fallback';
    }

    while (i < end && isJsonWs(raw.charCodeAt(i))) i += 1;
    if (i >= end) break;
    if (raw.charCodeAt(i) !== 44 /* ',' */) return 'fallback';
    i += 1;
    while (i < end && isJsonWs(raw.charCodeAt(i))) i += 1;
    if (i >= end) return 'fallback';
  }
  return out;
}

function parseJsonRecord(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseJsonRecordForKeys(
  raw: string,
  wantedKeys: ReadonlySet<string>,
  abortKeys: ReadonlySet<string> | null = null,
): Record<string, unknown> | null {
  if (raw.length > FAST_JSON_THRESHOLD) {
    const scanned = scanTopLevelJsonObject(raw, wantedKeys, abortKeys);
    if (scanned === null) return null;
    if (scanned !== 'fallback') return scanned;
  }
  return parseJsonRecord(raw);
}

function firstStringValue(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

function stripDiffPath(raw: string, stripPrefix: 'a/' | 'b/'): string | null {
  let text = raw.trim();
  // Unified diff lines often carry a trailing tab + timestamp (`a/src/app.ts\t2026-01-01...`).
  const tab = text.indexOf('\t');
  if (tab >= 0) text = text.slice(0, tab).trim();
  if (text === '/dev/null' || text === 'dev/null') return '/dev/null';
  if (text.startsWith('"') && text.endsWith('"')) {
    text = text.slice(1, -1).trim();
  }
  if (text.startsWith(stripPrefix)) {
    text = text.slice(stripPrefix.length);
  }
  return cleanToolPath(text);
}

/**
 * Extracts file targets from V4A (`*** Update File:`, `*** Add File:`, `*** Delete File:`,
 * `*** Move to:`) and unified diff (`--- a/...` / `+++ b/...`) patch text.
 */
export function parsePatchTargets(patchText: string): ExtractedTarget[] {
  const targets: ExtractedTarget[] = [];
  if (!patchText) return targets;

  const lines = patchText.split(/\r?\n/);
  let lastV4aIndex = -1;
  let pendingMinus: string | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();

    // V4A headers
    const v4aUpdate = /^\*\*\*\s+Update File:\s*(.+)$/.exec(line);
    if (v4aUpdate) {
      const cleaned = cleanToolPath(v4aUpdate[1]);
      if (cleaned) {
        lastV4aIndex = targets.length;
        targets.push({ path: cleaned, oldPath: null, action: 'edited' });
      }
      pendingMinus = null;
      continue;
    }
    const v4aAdd = /^\*\*\*\s+Add File:\s*(.+)$/.exec(line);
    if (v4aAdd) {
      const cleaned = cleanToolPath(v4aAdd[1]);
      if (cleaned) {
        lastV4aIndex = targets.length;
        targets.push({ path: cleaned, oldPath: null, action: 'created' });
      }
      pendingMinus = null;
      continue;
    }
    const v4aDelete = /^\*\*\*\s+Delete File:\s*(.+)$/.exec(line);
    if (v4aDelete) {
      const cleaned = cleanToolPath(v4aDelete[1]);
      if (cleaned) {
        lastV4aIndex = targets.length;
        targets.push({ path: cleaned, oldPath: null, action: 'deleted' });
      }
      pendingMinus = null;
      continue;
    }
    const v4aMove = /^\*\*\*\s+Move to:\s*(.+)$/.exec(line);
    if (v4aMove) {
      const cleaned = cleanToolPath(v4aMove[1]);
      if (cleaned) {
        if (lastV4aIndex >= 0 && targets[lastV4aIndex]) {
          const prev = targets[lastV4aIndex];
          targets[lastV4aIndex] = { path: cleaned, oldPath: prev.path, action: 'moved' };
        } else {
          targets.push({ path: cleaned, oldPath: null, action: 'moved' });
        }
      }
      lastV4aIndex = -1;
      pendingMinus = null;
      continue;
    }

    // Unified diff headers
    if (line.startsWith('--- ')) {
      pendingMinus = stripDiffPath(line.slice(4), 'a/');
      lastV4aIndex = -1;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const plus = stripDiffPath(line.slice(4), 'b/');
      if (plus === '/dev/null') {
        if (pendingMinus && pendingMinus !== '/dev/null') {
          targets.push({ path: pendingMinus, oldPath: null, action: 'deleted' });
        }
      } else if (plus) {
        if (pendingMinus === '/dev/null') {
          targets.push({ path: plus, oldPath: null, action: 'created' });
        } else if (pendingMinus && pendingMinus !== plus) {
          targets.push({ path: plus, oldPath: pendingMinus, action: 'moved' });
        } else {
          targets.push({ path: plus, oldPath: null, action: 'edited' });
        }
      }
      pendingMinus = null;
      lastV4aIndex = -1;
      continue;
    }

    // Reset V4A move pairing once hunk content begins.
    if (line.startsWith('@@') || line.startsWith('*** End Patch')) {
      lastV4aIndex = -1;
    }
  }

  return targets;
}

function dedupeWithinCall(targets: ExtractedTarget[]): ExtractedTarget[] {
  const seen = new Map<string, number>();
  const out: ExtractedTarget[] = [];
  for (const target of targets) {
    const key = pathMatchKey(target.path, false);
    const existingIdx = seen.get(key);
    if (existingIdx !== undefined) {
      // Prefer richer info (e.g. moved with oldPath, or patch header action over generic edit).
      const prev = out[existingIdx];
      if (!prev.oldPath && target.oldPath) {
        out[existingIdx] = target;
      }
      continue;
    }
    seen.set(key, out.length);
    out.push(target);
  }
  return out;
}

function extractPathsFromRecord(
  category: MutatingCategory,
  toolBase: string,
  args: Record<string, unknown>,
): ExtractedTarget[] {
  // `str_replace_editor` with `command: "view"` is read-only.
  if (toolBase === 'str_replace_editor') {
    const cmd = typeof args.command === 'string' ? args.command.trim().toLowerCase() : '';
    if (cmd === 'view' || cmd === 'read') return [];
    const target = cleanToolPath(firstStringValue(args, SINGLE_PATH_KEYS));
    if (!target) return [];
    return [{ path: target, oldPath: null, action: cmd === 'create' ? 'created' : 'edited' }];
  }

  if (category === 'move') {
    const dest = cleanToolPath(firstStringValue(args, MOVE_DEST_KEYS));
    const src = cleanToolPath(firstStringValue(args, MOVE_SRC_KEYS));
    if (dest) {
      return [{ path: dest, oldPath: src && src !== dest ? src : null, action: 'moved' }];
    }
    if (src) {
      return [{ path: src, oldPath: null, action: 'moved' }];
    }
    return [];
  }

  if (category === 'patch') {
    const found: ExtractedTarget[] = [];
    const explicitPath = cleanToolPath(firstStringValue(args, SINGLE_PATH_KEYS));
    if (explicitPath) {
      const mode = typeof args.mode === 'string' ? args.mode.trim().toLowerCase() : '';
      const action: SessionFileAction =
        mode === 'delete' || mode === 'remove'
          ? 'deleted'
          : mode === 'add' || mode === 'create'
            ? 'created'
            : 'edited';
      found.push({ path: explicitPath, oldPath: null, action });
    }
    for (const key of PATCH_TEXT_KEYS) {
      const val = args[key];
      if (typeof val === 'string' && val.trim()) {
        found.push(...parsePatchTargets(val));
      }
    }
    return dedupeWithinCall(found);
  }

  const action: SessionFileAction =
    category === 'create' ? 'created' : category === 'delete' ? 'deleted' : 'edited';
  const found: ExtractedTarget[] = [];

  const primary = cleanToolPath(firstStringValue(args, SINGLE_PATH_KEYS));
  if (primary) found.push({ path: primary, oldPath: null, action });

  // Some batch file tools accept `paths: string[]` or `files: Array<string | { path }>`.
  for (const listKey of ['paths', 'files'] as const) {
    const list = args[listKey];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string') {
        const cleaned = cleanToolPath(item);
        if (cleaned) found.push({ path: cleaned, oldPath: null, action });
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        const cleaned = cleanToolPath(firstStringValue(item as Record<string, unknown>, SINGLE_PATH_KEYS));
        if (cleaned) found.push({ path: cleaned, oldPath: null, action });
      }
    }
  }

  return dedupeWithinCall(found);
}

/** Longest part of a preview's line that is read: a path is never longer. */
const MAX_PREVIEW_LINE_CHARS = 4096;

function firstPreviewLine(preview: string): string {
  return (preview.split(/\r?\n/, 1)[0] ?? '').slice(0, MAX_PREVIEW_LINE_CHARS);
}

/** Extracts a path from a plain-text tool preview (e.g. live SSE `tool.started` preview). */
function extractFromPlainPreview(category: MutatingCategory, preview: string): ExtractedTarget[] {
  const trimmed = preview.trim();
  if (!trimmed) return [];

  if (category === 'patch') {
    const fromHeaders = parsePatchTargets(trimmed);
    if (fromHeaders.length > 0) return dedupeWithinCall(fromHeaders);
  }

  if (category === 'move') {
    const arrow = /^(.+?)\s*(?:->|→)\s*(.+)$/.exec(firstPreviewLine(trimmed));
    if (arrow) {
      const src = cleanPreviewToken(arrow[1]);
      const dest = cleanPreviewToken(arrow[2]);
      if (dest) return [{ path: dest, oldPath: src && src !== dest ? src : null, action: 'moved' }];
    }
  }

  const firstLine = firstPreviewLine(trimmed).trim();
  if (!firstLine) return [];
  const cleaned = cleanPreviewToken(firstLine);
  if (!cleaned) return [];

  const action: SessionFileAction =
    category === 'create'
      ? 'created'
      : category === 'delete'
        ? 'deleted'
        : category === 'move'
          ? 'moved'
          : 'edited';
  return [{ path: cleaned, oldPath: null, action }];
}

function cleanPreviewToken(raw: string): string | null {
  let text = raw.trim();
  // Strip optional key prefixes (`path=src/app.ts`, `file: src/app.ts`) or mode verbs (`replace src/app.ts`).
  text = text.replace(/^(?:path|file_path|target_file|file)\s*[:=]\s*/i, '');
  text = text.replace(/^(?:replace|patch|update|write|create|edit|delete|remove|move|rename)\s+/i, '');
  text = text.trim();
  if (!text) return null;

  // Quoted path (may contain spaces).
  const quoted = /^["'`]([^"'`]+)["'`]/.exec(text);
  if (quoted) {
    return cleanToolPath(quoted[1]);
  }

  // Strip trailing parenthetical summaries (`src/app.ts (42 lines)`, `src/app.ts (+5 -2)`),
  // line numbers (`src/app.ts:10-20`), or em-dash notes (`src/app.ts — updated`).
  text = text
    .replace(/\s+\([^)]*\)\s*$/, '')
    .replace(/\s+[—–-]\s+.*$/, '')
    .replace(/:\d+(?:[-:]\d+)?$/, '')
    .trim();

  // If spaces remain, only take the full string if it looks like a real path with separators
  // or a filename extension (not prose like "Editing the theme file").
  if (/\s/.test(text)) {
    const first = text.split(/\s+/)[0] ?? '';
    const looksLikeSpacedPath =
      (text.includes('/') || text.includes('\\')) &&
      /\.[A-Za-z0-9]{1,8}$/.test(text) &&
      !/[{}\[\]<>|*?"]/.test(text);
    if (!looksLikeSpacedPath) text = first;
  }

  if (!text || /[{}\[\]<>|*?"]/.test(text)) return null;
  // Require at least a path separator, dot extension, or known extensionless filename to avoid prose.
  const looksLikeFile =
    text.includes('/') ||
    text.includes('\\') ||
    /\.[A-Za-z0-9_-]{1,12}$/.test(text) ||
    /^(?:Makefile|Dockerfile|LICENSE|README|CHANGELOG|Gemfile|Procfile)$/i.test(text);
  if (!looksLikeFile) return null;

  return cleanToolPath(text);
}

function parseCategoryRecord(category: MutatingCategory, raw: string): Record<string, unknown> | null {
  if (category === 'move') return parseJsonRecordForKeys(raw, MOVE_ARG_KEYS);
  if (category === 'patch') return parseJsonRecordForKeys(raw, PATCH_ARG_KEYS, PATCH_TEXT_KEY_SET);
  return parseJsonRecordForKeys(raw, SINGLE_PATH_ARG_KEYS, BATCH_ABORT_KEYS);
}

function extractTargetsForClassified(
  category: MutatingCategory,
  base: string,
  rawArgs: unknown,
  fallbackResult?: string | null,
): ExtractedTarget[] {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return extractPathsFromRecord(category, base, rawArgs as Record<string, unknown>);
  }

  if (typeof rawArgs === 'string' && hasNonWhitespace(rawArgs)) {
    const parsed = parseCategoryRecord(category, rawArgs);
    if (parsed) {
      return extractPathsFromRecord(category, base, parsed);
    }
    const fromPlain = extractFromPlainPreview(category, rawArgs);
    if (fromPlain.length > 0) return fromPlain;
  }

  // Fallback for orphan tool results that carry JSON `{ path }` without an args preview.
  if (typeof fallbackResult === 'string' && hasNonWhitespace(fallbackResult)) {
    const parsed = parseCategoryRecord(category, fallbackResult);
    if (parsed) {
      return extractPathsFromRecord(category, base, parsed);
    }
  }

  return [];
}

/** Extracts mutated file targets from a tool call's name and raw arguments/preview. */
export function extractTargetsFromToolCall(
  toolName: string,
  rawArgs: unknown,
  fallbackResult?: string | null,
): ExtractedTarget[] {
  const base = baseToolName(toolName);
  const category = classifyToolBase(base);
  if (!category) return [];
  return extractTargetsForClassified(category, base, rawArgs, fallbackResult);
}

// --- Error detection for tool results ---------------------------------------------------

const PLAIN_ERROR_PREFIX =
  /^(?:error|failed|exception|traceback|permission denied|access denied|enoent|eacces|file not found)\s*:/i;
const PLAIN_ERROR_HEAD_OPEN =
  /^(?:error|failed|exception|traceback|permission denied|access denied|enoent|eacces|file not found)\s+$/i;

function hasPlainErrorPrefix(raw: string): boolean {
  let start = 0;
  while (start < raw.length && isJsonWs(raw.charCodeAt(start))) start += 1;
  if (start >= raw.length) return false;
  const first = raw.charCodeAt(start);
  if (first === 11 || first === 12 || first > 127) {
    return PLAIN_ERROR_PREFIX.test(raw.trim());
  }
  const head = raw.slice(start, start + 64);
  if (PLAIN_ERROR_PREFIX.test(head)) return true;
  if (PLAIN_ERROR_HEAD_OPEN.test(head)) {
    return PLAIN_ERROR_PREFIX.test(raw.slice(start).trimStart());
  }
  return false;
}

function isFailedToolRecord(data: Record<string, unknown>): boolean {
  if (typeof data.exit_code === 'number' && data.exit_code !== 0) return true;
  const message = data.error ?? data.message;
  const hasMessage = typeof message === 'string' ? message.trim().length > 0 : Boolean(message);
  if (data.success === false && hasMessage) return true;
  if ('error' in data) {
    const err = data.error;
    if (typeof err === 'string' ? err.trim().length > 0 : Boolean(err)) return true;
  }
  if (data.ok === false) return true;
  const status = typeof data.status === 'string' ? data.status.trim().toLowerCase() : '';
  return status === 'error' || status === 'failed';
}

function isFailedToolResultFallback(raw: string): boolean {
  if (isToolResultError(raw)) return true;
  const parsed = parseJsonRecord(raw);
  if (parsed) {
    if (parsed.ok === false) return true;
    const status = typeof parsed.status === 'string' ? parsed.status.trim().toLowerCase() : '';
    return status === 'error' || status === 'failed';
  }
  return PLAIN_ERROR_PREFIX.test(raw.trim());
}

function isFailedToolResult(raw: string | null | undefined): boolean {
  if (!raw) return false;
  if (raw.length > FAST_JSON_THRESHOLD) {
    const scanned = scanTopLevelJsonObject(raw, FAILED_RESULT_KEYS);
    if (scanned === null) return hasPlainErrorPrefix(raw);
    if (scanned !== 'fallback') return isFailedToolRecord(scanned);
    return isFailedToolResultFallback(raw);
  }
  const parsed = parseJsonRecord(raw);
  if (parsed) return isFailedToolRecord(parsed);
  return PLAIN_ERROR_PREFIX.test(raw.trim());
}

function textFromMessageContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

const GIT_OUTPUT_WORD_RE = /git/i;
const GIT_OUTPUT_SUB_RE = /commit|status/;

/**
 * Whether `CommitTracker.ran` could possibly read `output` for this shell command.
 * Only `git commit` and `git status` inspect stdout; all other commands still run through
 * `tracker.ran(command, '', dir)` so staging/status invalidation stays exact without parsing
 * megabyte test or build outputs.
 */
function shellCommandNeedsOutput(command: string): boolean {
  if (GIT_OUTPUT_WORD_RE.test(command) && GIT_OUTPUT_SUB_RE.test(command)) return true;
  if (!command.includes('"') && !command.includes("'") && !command.includes('\\')) return false;
  if (!/[gG]/.test(command)) return false;
  const unquoted = command.replace(/["']|\\(?:\x0d\x0a?|\x0a)/g, '');
  return GIT_OUTPUT_WORD_RE.test(unquoted) && GIT_OUTPUT_SUB_RE.test(unquoted);
}

/** The command of a shell tool call and the folder it names, or null when missing. */
function shellCommandFromArgs(rawArgs: unknown): { command: string; dir: string | null } | null {
  const args =
    typeof rawArgs === 'string'
      ? parseJsonRecordForKeys(rawArgs, SHELL_ARG_KEYS)
      : rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : null;
  const command = args && firstStringValue(args, ['command', 'cmd', 'CommandLine']);
  return command ? { command, dir: firstStringValue(args, ['workdir', 'cwd', 'Cwd']) } : null;
}

/** What a shell command printed, from a plain answer or a JSON one. */
function shellOutput(raw: string): string {
  const parsed = parseJsonRecord(raw);
  if (!parsed) return raw;
  for (const key of ['output', 'stdout', 'result', 'content']) {
    if (typeof parsed[key] === 'string') return parsed[key] as string;
  }
  return '';
}

// --- Extraction from persisted messages & live runs -------------------------------------

interface MutableTouched extends SessionTouchedFile {
  resolvedKey: string;
}

function accumulateTargets(
  map: Map<string, MutableTouched>,
  targets: readonly ExtractedTarget[],
  baseDir: string | null,
  windowsMode: boolean,
  inProgress: boolean,
  orderRef: { value: number },
): void {
  for (const target of targets) {
    const resolved = resolvePathAgainst(target.path, baseDir);
    const key = pathMatchKey(resolved, windowsMode);

    if (target.action === 'moved' && target.oldPath) {
      const oldResolved = resolvePathAgainst(target.oldPath, baseDir);
      const oldKey = pathMatchKey(oldResolved, windowsMode);
      const prevOld = map.get(oldKey);
      if (prevOld && oldKey !== key) {
        map.delete(oldKey);
        const existingDest = map.get(key);
        map.set(key, {
          rawPath: target.path,
          oldRawPath: prevOld.oldRawPath ?? target.oldPath,
          action: 'moved',
          editCount: prevOld.editCount + (existingDest?.editCount ?? 0) + 1,
          lastOrder: ++orderRef.value,
          inProgress,
          resolvedKey: key,
        });
        continue;
      }
    }

    const existing = map.get(key);
    if (existing) {
      existing.action = target.action;
      if (target.oldPath) existing.oldRawPath = target.oldPath;
      existing.editCount += 1;
      existing.lastOrder = ++orderRef.value;
      existing.inProgress = inProgress;
      // Prefer a more specific (absolute or deeper) rawPath if earlier was bare/relative.
      if (!isAbsolutePath(existing.rawPath) && isAbsolutePath(target.path)) {
        existing.rawPath = target.path;
      }
    } else {
      map.set(key, {
        rawPath: target.path,
        oldRawPath: target.oldPath,
        action: target.action,
        editCount: 1,
        lastOrder: ++orderRef.value,
        inProgress,
        resolvedKey: key,
      });
    }
  }
}

function baseKeyOf(baseDir: string | null, windowsMode: boolean): string | null {
  const base = normalizeDirPath(baseDir);
  return base && pathMatchKey(base, windowsMode);
}

/**
 * Extracts deduplicated file mutations from persisted session messages.
 * Skips tool calls whose recorded tool result indicates an error, and optionally skips
 * tool calls whose ids are already in `skipCallIds`.
 */
export function extractSessionFilesFromMessages(
  messages: readonly PersistedMessage[],
  baseDir: string | null = null,
  skipCallIds?: ReadonlySet<string>,
): ExtractedSessionFiles {
  const windowsMode = isWindowsDrivePath(baseDir);

  interface PendingCall {
    id: string | null;
    baseName: string;
    isShell: boolean;
    category: MutatingCategory | null;
    rawArgs: unknown;
    matched: boolean;
    result: string | null;
  }

  const calls: PendingCall[] = [];
  const pendingById = new Map<string, PendingCall>();
  const unmatched: PendingCall[] = [];
  let unmatchedHead = 0;
  const callIds = new Set<string>();

  for (const msg of messages) {
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const call of msg.tool_calls) {
        const toolName = call.function?.name ?? call.name ?? '';
        const rawArgs =
          call.function?.arguments !== undefined
            ? call.function.arguments
            : call.arguments !== undefined
              ? call.arguments
              : null;
        const id = typeof call.id === 'string' && call.id ? call.id : null;
        if (id) callIds.add(id);
        const baseName = baseToolName(toolName);
        const isShell = SHELL_TOOLS.has(baseName);
        const category = isShell ? null : classifyToolBase(baseName);
        const entry: PendingCall = {
          id,
          baseName,
          isShell,
          category,
          rawArgs,
          matched: false,
          result: null,
        };
        calls.push(entry);
        if (id) pendingById.set(id, entry);
        unmatched.push(entry);
      }
      continue;
    }

    if (msg.role === 'tool') {
      const id = typeof msg.tool_call_id === 'string' && msg.tool_call_id ? msg.tool_call_id : null;
      let target = id ? pendingById.get(id) : undefined;
      if (target && id) {
        pendingById.delete(id);
        target.matched = true;
      } else {
        while (unmatchedHead < unmatched.length && unmatched[unmatchedHead].matched) {
          unmatchedHead += 1;
        }
        const hasToolName = Boolean(msg.tool_name);
        const msgBase = hasToolName ? baseToolName(msg.tool_name!) : '';
        for (let j = unmatchedHead; j < unmatched.length; j += 1) {
          const candidate = unmatched[j];
          if (candidate.matched) continue;
          if (!hasToolName || candidate.baseName === msgBase) {
            target = candidate;
            candidate.matched = true;
            if (target.id) pendingById.delete(target.id);
            break;
          }
        }
      }
      if (target && (target.isShell || target.category !== null) && !(target.id && skipCallIds?.has(target.id))) {
        target.result = textFromMessageContent(msg.content);
      }
    }
  }

  const map = new Map<string, MutableTouched>();
  const orderRef = { value: 0 };

  const keyOf = (path: string, dir: string | null = null) =>
    pathMatchKey(resolvePathAgainst(path, dir ?? baseDir), windowsMode);
  const baseKey = baseKeyOf(baseDir, windowsMode);
  const tracker = createCommitTracker(keyOf, baseKey);

  for (const call of calls) {
    if (call.id && skipCallIds?.has(call.id)) continue;
    if (call.isShell) {
      const shell = shellCommandFromArgs(call.rawArgs);
      if (shell) {
        // A failed call counts too: the commit may have worked and what came after it not.
        const output =
          call.result && shellCommandNeedsOutput(shell.command) ? shellOutput(call.result) : '';
        tracker.ran(shell.command, output, shell.dir && keyOf(shell.dir));
      }
      continue;
    }
    if (call.category === null) continue;
    if (isFailedToolResult(call.result)) continue;
    const targets = extractTargetsForClassified(call.category, call.baseName, call.rawArgs, call.result);
    if (targets.length === 0) continue;
    accumulateTargets(map, targets, baseDir, windowsMode, false, orderRef);
    tracker.touched(targets.flatMap((t) => (t.oldPath ? [keyOf(t.path), keyOf(t.oldPath)] : [keyOf(t.path)])));
  }

  const commits = tracker.result();
  const files: SessionTouchedFile[] = [...map.values()].map(({ resolvedKey, ...rest }) =>
    isCommitted(commits, resolvedKey, baseKey) ? { ...rest, committed: true } : rest,
  );
  return { files, callIds, commits };
}

/**
 * Merges a chronological sequence (oldest to newest) of extracted message-page summaries into
 * one deduplicated `ExtractedSessionFiles` without retaining raw messages.
 */
export function mergeExtractedSessionFiles(
  pagesOldestFirst: readonly ExtractedSessionFiles[],
  baseDir: string | null = null,
): ExtractedSessionFiles {
  if (pagesOldestFirst.length === 0) return { files: [], callIds: new Set() };
  if (pagesOldestFirst.length === 1) return pagesOldestFirst[0];

  let files: SessionTouchedFile[] = [];
  let commits: SessionCommits | undefined;
  const callIds = new Set<string>();
  const windowsMode = isWindowsDrivePath(baseDir);
  const keyOf = (path: string) => pathMatchKey(resolvePathAgainst(path, baseDir), windowsMode);
  const baseKey = baseKeyOf(baseDir, windowsMode);
  for (const page of pagesOldestFirst) {
    // A commit in this page may be of a file last edited in an earlier one.
    const earlier = files.map((file) => ({
      ...file,
      committed:
        isCommitted(page.commits, keyOf(file.rawPath), baseKey) ||
        (Boolean(file.committed) && !page.commits?.undone),
    }));
    files = mergeSessionTouchedFiles(earlier, page.files, baseDir);
    commits = mergeSessionCommits(
      commits,
      page.commits,
      page.files.map((file) => keyOf(file.rawPath)),
      baseKey,
    );
    for (const id of page.callIds) callIds.add(id);
  }
  return { files, callIds, commits };
}

/**
 * Extracts file mutations from an in-flight (or recently finished) `ActiveRunState`'s tool calls.
 * Skips tool calls with `status === 'error'` and any call whose id is already in `skipCallIds`.
 */
export function extractSessionFilesFromRun(
  run: Pick<ActiveRunState, 'toolCalls'> | null | undefined,
  baseDir: string | null = null,
  skipCallIds?: ReadonlySet<string>,
): SessionTouchedFile[] {
  if (!run || !Array.isArray(run.toolCalls) || run.toolCalls.length === 0) return [];
  const windowsMode = isWindowsDrivePath(baseDir);
  const map = new Map<string, MutableTouched>();
  const orderRef = { value: 0 };

  for (const call of run.toolCalls) {
    if (call.status === 'error') continue;
    if (skipCallIds?.has(call.id)) continue;
    const targets = extractTargetsFromToolCall(call.tool, call.preview, call.resultPreview);
    if (targets.length === 0) continue;
    accumulateTargets(map, targets, baseDir, windowsMode, call.status === 'running', orderRef);
  }

  return [...map.values()].map(({ resolvedKey: _k, ...rest }) => rest);
}

/**
 * Merges persisted session touched files with live run touched files into one deduplicated list.
 */
export function mergeSessionTouchedFiles(
  persisted: readonly SessionTouchedFile[],
  live: readonly SessionTouchedFile[],
  baseDir: string | null = null,
): SessionTouchedFile[] {
  if (live.length === 0) return [...persisted];
  if (persisted.length === 0) return [...live];

  const windowsMode = isWindowsDrivePath(baseDir);
  const map = new Map<string, MutableTouched>();
  let maxOrder = 0;

  for (const item of persisted) {
    const resolved = resolvePathAgainst(item.rawPath, baseDir);
    const key = pathMatchKey(resolved, windowsMode);
    maxOrder = Math.max(maxOrder, item.lastOrder);
    map.set(key, { ...item, resolvedKey: key });
  }

  for (const item of live) {
    const resolved = resolvePathAgainst(item.rawPath, baseDir);
    const key = pathMatchKey(resolved, windowsMode);

    if (item.action === 'moved' && item.oldRawPath) {
      const oldKey = pathMatchKey(resolvePathAgainst(item.oldRawPath, baseDir), windowsMode);
      const prevOld = map.get(oldKey);
      if (prevOld && oldKey !== key) {
        map.delete(oldKey);
        const existingDest = map.get(key);
        map.set(key, {
          rawPath: item.rawPath,
          oldRawPath: prevOld.oldRawPath ?? item.oldRawPath,
          action: 'moved',
          editCount: prevOld.editCount + (existingDest?.editCount ?? 0) + item.editCount,
          lastOrder: ++maxOrder,
          inProgress: item.inProgress,
          committed: item.committed,
          resolvedKey: key,
        });
        continue;
      }
    }

    const existing = map.get(key);
    if (existing) {
      existing.committed = item.committed;
      existing.action = item.action;
      if (item.oldRawPath) existing.oldRawPath = item.oldRawPath;
      existing.editCount += item.editCount;
      existing.lastOrder = ++maxOrder;
      existing.inProgress = item.inProgress;
    } else {
      map.set(key, {
        ...item,
        lastOrder: ++maxOrder,
        resolvedKey: key,
      });
    }
  }

  return [...map.values()].map(({ resolvedKey: _k, ...rest }) => rest);
}

/** Counts completed file-mutating tool calls in a live run, to trigger git refresh when they land. */
export function completedMutatingToolCount(run: Pick<ActiveRunState, 'toolCalls'> | null | undefined): number {
  if (!run || !Array.isArray(run.toolCalls)) return 0;
  let count = 0;
  for (const call of run.toolCalls as readonly RunToolCall[]) {
    if (call.status === 'completed' && isFileMutatingTool(call.tool)) count += 1;
  }
  return count;
}

// --- Cross-reference with git SessionChanges --------------------------------------------

/**
 * Reconciles session-touched files against repository git `SessionChanges`.
 *
 * - Files present in `gitChanges.files` carry their exact git `ChangedFile` (badge & line counts).
 * - Files absent from `gitChanges.files` stay listed, so they remain inspectable: as
 *   `'committed'` or `'unchanged'` when inside the git root, else as `'file'`.
 * - Unrelated dirty/untracked files in `gitChanges.files` are excluded.
 */
export function reconcileSessionChanges(
  touched: readonly SessionTouchedFile[],
  gitChanges: SessionChanges | null,
  sessionCwd: string | null,
): SessionChangeRow[] {
  if (touched.length === 0) return [];

  const gitOk = gitChanges?.status === 'ok';
  const repoRoot = gitOk ? normalizeDirPath(gitChanges.root) : null;
  const cwd = normalizeDirPath(sessionCwd);
  const baseDir = cwd ?? repoRoot;
  const windowsMode = isWindowsDrivePath(repoRoot) || isWindowsDrivePath(cwd);

  const byFullKey = new Map<string, ChangedFile>();
  const byRelKey = new Map<string, ChangedFile>();

  if (gitOk && gitChanges) {
    for (const file of gitChanges.files) {
      const normRel = cleanToolPath(file.path) ?? file.path.replace(/\\/g, '/');
      byRelKey.set(pathMatchKey(normRel, windowsMode), file);
      if (repoRoot) {
        const resolvedGit = resolvePathAgainst(normRel, repoRoot);
        byFullKey.set(pathMatchKey(resolvedGit, windowsMode), file);
      }
    }
  }

  const rowsByKey = new Map<string, SessionChangeRow>();

  for (const item of touched) {
    const resolved = resolvePathAgainst(item.rawPath, baseDir);
    const fullKey = pathMatchKey(resolved, windowsMode);

    let matchedGit: ChangedFile | undefined = byFullKey.get(fullKey);
    if (!matchedGit && repoRoot && !isAbsolutePath(item.rawPath)) {
      // Fallback for tool calls that passed repo-root-relative paths while cwd is a subfolder.
      const resolvedFromRoot = resolvePathAgainst(item.rawPath, repoRoot);
      matchedGit = byFullKey.get(pathMatchKey(resolvedFromRoot, windowsMode));
    }
    if (!matchedGit && !baseDir) {
      matchedGit = byRelKey.get(pathMatchKey(item.rawPath, windowsMode));
    }

    if (matchedGit) {
      const dedupeKey = `git:${pathMatchKey(matchedGit.path, windowsMode)}`;
      const existing = rowsByKey.get(dedupeKey);
      if (existing) {
        existing.editCount += item.editCount;
        existing.inProgress = existing.inProgress || item.inProgress;
        existing.action = item.action;
      } else {
        rowsByKey.set(dedupeKey, {
          path: matchedGit.path,
          openPath: repoRoot ? `${repoRoot}/${matchedGit.path}` : matchedGit.path,
          openBase: repoRoot ? null : baseDir,
          gitFile: matchedGit,
          action: item.action,
          editCount: item.editCount,
          inProgress: item.inProgress,
          source: 'git',
        });
      }
      continue;
    }

    // Not in git's dirty list: still show in `This session` without git's figures.
    const relToRepo = repoRoot ? relativeToDirectory(resolved, repoRoot, windowsMode) : null;
    const relToCwd = cwd ? relativeToDirectory(resolved, cwd, windowsMode) : null;
    const insideCleanRepo = Boolean(
      repoRoot && (relToRepo !== null || (!isAbsolutePath(item.rawPath) && !cwd)),
    );
    const displayPath = relToRepo ?? relToCwd ?? resolved;
    const absOpen = isAbsolutePath(resolved);
    const openPath = absOpen ? resolved : displayPath;
    const openBase = absOpen ? null : baseDir;
    const dedupeKey = `file:${pathMatchKey(resolved, windowsMode)}`;

    const existing = rowsByKey.get(dedupeKey);
    if (existing && existing.source !== 'git') {
      existing.editCount += item.editCount;
      existing.inProgress = existing.inProgress || item.inProgress;
      existing.action = item.action;
    } else if (!existing) {
      rowsByKey.set(dedupeKey, {
        path: displayPath,
        openPath,
        openBase,
        gitFile: null,
        action: item.action,
        editCount: item.editCount,
        inProgress: item.inProgress,
        source:
          !insideCleanRepo || gitChanges?.truncated
            ? 'file'
            : item.committed
              ? 'committed'
              : 'unchanged',
      });
    }
  }

  return [...rowsByKey.values()].sort((a, b) =>
    a.path.localeCompare(b.path, undefined, { sensitivity: 'base' }),
  );
}

// --- Display helpers --------------------------------------------------------------------

const SESSION_BADGES: Record<SessionFileAction, ChangeBadge> = {
  created: { letter: 'W', label: 'Created in this session', tone: 'ok' },
  edited: { letter: 'E', label: 'Edited in this session', tone: 'warn' },
  moved: { letter: 'R', label: 'Moved in this session', tone: 'info' },
  deleted: { letter: 'D', label: 'Deleted in this session', tone: 'err' },
};

/** Quiet badge for a session-touched file that is not in git's dirty list. */
export function sessionFileBadge(action: SessionFileAction): ChangeBadge {
  return SESSION_BADGES[action] ?? SESSION_BADGES.edited;
}

/** The quiet word at the end of a row that has no line counts. */
export function sessionRowTag(row: SessionChangeRow): string {
  if (row.inProgress) return 'updating…';
  if (row.source === 'git') return row.gitFile.binary ? 'binary' : '';
  if (row.action === 'deleted') return 'deleted';
  if (row.source === 'committed') return 'committed';
  return row.source === 'unchanged' ? 'no current change' : 'file';
}

/** Line totals computed strictly from the session's matched git files. */
export function sessionChangeTotals(rows: readonly SessionChangeRow[]): {
  added: number;
  deleted: number;
  hasCounts: boolean;
} {
  let added = 0;
  let deleted = 0;
  let hasCounts = false;
  for (const row of rows) {
    if (!row.gitFile) continue;
    if (row.gitFile.added !== null || row.gitFile.deleted !== null) {
      hasCounts = true;
      added += row.gitFile.added ?? 0;
      deleted += row.gitFile.deleted ?? 0;
    }
  }
  return { added, deleted, hasCounts };
}

/** `1 changed file` / `3 changed files` for the session file list. */
export function sessionCountLabel(count: number): string {
  return `${count} changed ${count === 1 ? 'file' : 'files'}`;
}

/** Quiet secondary hint when this session has no edits yet, but the repo has dirty files. */
export function repoUncommittedHint(changes: SessionChanges | null): string | null {
  if (!changes || changes.status !== 'ok' || changes.files.length === 0) return null;
  const count = changes.files.length;
  const suffix = changes.truncated ? '+' : '';
  return `${count}${suffix} uncommitted ${count === 1 ? 'file' : 'files'} in repo`;
}
