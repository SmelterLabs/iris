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

function classifyTool(rawName: string): MutatingCategory | null {
  const name = baseToolName(rawName);
  if (!name) return null;
  if (CREATE_TOOLS.has(name)) return 'create';
  if (EDIT_TOOLS.has(name)) return 'edit';
  if (DELETE_TOOLS.has(name)) return 'delete';
  if (MOVE_TOOLS.has(name)) return 'move';
  if (PATCH_TOOLS.has(name)) return 'patch';
  return null;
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

/** Extracts mutated file targets from a tool call's name and raw arguments/preview. */
export function extractTargetsFromToolCall(
  toolName: string,
  rawArgs: unknown,
  fallbackResult?: string | null,
): ExtractedTarget[] {
  const category = classifyTool(toolName);
  if (!category) return [];
  const base = baseToolName(toolName);

  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return extractPathsFromRecord(category, base, rawArgs as Record<string, unknown>);
  }

  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    const parsed = parseJsonRecord(rawArgs);
    if (parsed) {
      return extractPathsFromRecord(category, base, parsed);
    }
    const fromPlain = extractFromPlainPreview(category, rawArgs);
    if (fromPlain.length > 0) return fromPlain;
  }

  // Fallback for orphan tool results that carry JSON `{ path }` without an args preview.
  if (typeof fallbackResult === 'string' && fallbackResult.trim()) {
    const parsed = parseJsonRecord(fallbackResult);
    if (parsed) {
      return extractPathsFromRecord(category, base, parsed);
    }
  }

  return [];
}

// --- Error detection for tool results ---------------------------------------------------

const PLAIN_ERROR_PREFIX =
  /^(?:error|failed|exception|traceback|permission denied|access denied|enoent|eacces|file not found)\s*:/i;

function isFailedToolResult(raw: string | null | undefined): boolean {
  if (!raw) return false;
  if (isToolResultError(raw)) return true;
  const parsed = parseJsonRecord(raw);
  if (parsed) {
    if (parsed.ok === false) return true;
    const status = typeof parsed.status === 'string' ? parsed.status.trim().toLowerCase() : '';
    if (status === 'error' || status === 'failed') return true;
    return false;
  }
  const trimmed = raw.trim();
  return PLAIN_ERROR_PREFIX.test(trimmed);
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

/** The command of a shell tool call and the folder it names, or null for any other call. */
function shellCommand(toolName: string, rawArgs: unknown): { command: string; dir: string | null } | null {
  if (!SHELL_TOOLS.has(baseToolName(toolName))) return null;
  const args =
    typeof rawArgs === 'string'
      ? parseJsonRecord(rawArgs)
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
    toolName: string;
    rawArgs: unknown;
    failed: boolean;
    result: string | null;
  }

  const calls: PendingCall[] = [];
  const pendingById = new Map<string, PendingCall>();
  const unmatched: PendingCall[] = [];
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
        const entry: PendingCall = { id, toolName, rawArgs, failed: false, result: null };
        calls.push(entry);
        if (id) pendingById.set(id, entry);
        unmatched.push(entry);
      }
      continue;
    }

    if (msg.role === 'tool') {
      const resultText = textFromMessageContent(msg.content);
      const id = typeof msg.tool_call_id === 'string' && msg.tool_call_id ? msg.tool_call_id : null;
      let target = id ? pendingById.get(id) : undefined;
      if (target && id) {
        pendingById.delete(id);
        const idx = unmatched.indexOf(target);
        if (idx >= 0) unmatched.splice(idx, 1);
      } else {
        const idx = unmatched.findIndex(
          (c) => !msg.tool_name || baseToolName(c.toolName) === baseToolName(msg.tool_name),
        );
        if (idx >= 0) {
          target = unmatched.splice(idx, 1)[0];
          if (target.id) pendingById.delete(target.id);
        }
      }
      if (target) {
        target.result = resultText;
        target.failed = isFailedToolResult(resultText);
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
    const shell = shellCommand(call.toolName, call.rawArgs);
    if (shell) {
      // A failed call counts too: the commit may have worked and what came after it not.
      tracker.ran(shell.command, shellOutput(call.result ?? ''), shell.dir && keyOf(shell.dir));
      continue;
    }
    if (call.failed) continue;
    const targets = extractTargetsFromToolCall(call.toolName, call.rawArgs, call.result);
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

/**
 * Quiet hint about uncommitted files of the repository that are not in the session's list:
 * changes made by a command (`rm`, a build) cannot be told from someone else's.
 */
export function repoUncommittedHint(
  changes: SessionChanges | null,
  listed: readonly SessionChangeRow[] = [],
): string | null {
  if (!changes || changes.status !== 'ok') return null;
  const shown = new Set(listed.map((row) => row.path));
  const count = changes.files.filter((file) => !shown.has(file.path)).length;
  if (count === 0) return null;
  const suffix = changes.truncated ? '+' : '';
  const files = `${listed.length > 0 ? 'more ' : ''}uncommitted ${count === 1 ? 'file' : 'files'}`;
  return `${count}${suffix} ${files} in repo`;
}

/**
 * Normalized match keys for every file currently in the chat's list of changes, so opened
 * tool steps can offer "See in Changes" only when the file is actually listed there.
 */
export function sessionChangedFileKeys(
  files: readonly SessionTouchedFile[],
  baseDir: string | null | undefined,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const file of files) {
    const resolved = resolvePathAgainst(file.rawPath, baseDir);
    keys.add(pathMatchKey(resolved, false));
    if (file.oldRawPath) {
      const oldResolved = resolvePathAgainst(file.oldRawPath, baseDir);
      keys.add(pathMatchKey(oldResolved, false));
    }
  }
  return keys;
}

/** Whether `path` matches one of the files currently in the chat's list of changes. */
export function isPathInSessionChanges(
  path: string | null | undefined,
  baseDir: string | null | undefined,
  changedKeys: ReadonlySet<string> | null | undefined,
): boolean {
  if (!path || !changedKeys || changedKeys.size === 0) return false;
  const cleaned = cleanToolPath(path);
  if (!cleaned) return false;
  const resolved = resolvePathAgainst(cleaned, baseDir);
  return changedKeys.has(pathMatchKey(resolved, false));
}
