/**
 * Structured, human-readable details for an opened tool step — shared between the chat
 * activity stream (`ActivityLine.svelte`) and sub-agent streams (`SubagentStreamPane.svelte`).
 *
 * Pure TypeScript with no Svelte or DOM dependency. Called only when a step is opened so
 * closed steps pay zero parsing or diffing cost, and strictly bounded so oversized,
 * truncated or binary payloads never freeze the UI.
 */
import { parseFileDiff, type DiffRow, type ParsedDiff } from './diffLines';
import { cleanToolPath, extractTargetsFromToolCall } from './sessionChanges';
import { isToolResultError } from './transcript';

// --- Display & safety bounds ------------------------------------------------------------

/** Payloads larger than this are inspected from their head instead of full `JSON.parse`. */
export const STEP_PARSE_MAX_CHARS = 512_000;
/** Most lines shown inline for a newly written file (`write_file` / V4A `Add File`). */
export const STEP_WRITE_MAX_LINES = 120;
/** Most characters shown inline for a newly written file. */
export const STEP_WRITE_MAX_CHARS = 12_000;
/** Most diff rows shown inline for a single file edit. */
export const STEP_DIFF_MAX_ROWS = 300;
/** Most total characters across rows of a single file edit. */
export const STEP_DIFF_MAX_CHARS = 30_000;
/** Most lines shown inline for command, read, search, or generic output. */
export const STEP_OUTPUT_MAX_LINES = 160;
/** Most characters shown inline for command, read, search, or generic output. */
export const STEP_OUTPUT_MAX_CHARS = 12_000;
/** Most argument entries shown in the generic key-value fallback. */
export const STEP_KV_MAX_ENTRIES = 24;
/** Most characters per value in the generic key-value fallback. */
export const STEP_KV_VALUE_MAX_CHARS = 600;
/** Maximum product of changed old×new line counts for LCS line diffing in replace mode. */
const MAX_LCS_CELLS = 40_000;
/** Maximum lines per side fed into replace-mode diffing before direct capping. */
const MAX_REPLACE_SPLIT_LINES = 1_500;
/** Unchanged context lines kept on each side of a replace-mode change. */
const REPLACE_CONTEXT_LINES = 3;

// --- Public types -----------------------------------------------------------------------

export type ToolStepKind = 'edit' | 'write' | 'file_op' | 'command' | 'read' | 'search' | 'generic';

export interface ToolStepInput {
  name: string;
  args: string | null;
  result: string | null;
  state: 'running' | 'done' | 'error' | 'unknown';
  summary?: string;
}

export interface ToolStepFileAction {
  /** Path as recorded in the step (for display). */
  path: string;
  /** Earlier path for a move or rename, if known. */
  oldPath?: string | null;
  /** Cleaned path suitable for `openInArtifacts` and Changes matching, or null if unusable. */
  cleanPath: string | null;
  /** False for deleted files, uncreated failed writes, or invalid paths. */
  canOpen: boolean;
}

export interface ToolStepDiffSection {
  file: ToolStepFileAction;
  action: 'edited' | 'created' | 'written' | 'deleted' | 'moved';
  /** Parsed diff passed straight to `DiffView.svelte`, or null when no diff lines apply. */
  diff: ParsedDiff | null;
  /** True when at least one row carries an old or new line number. */
  hasLineNumbers: boolean;
  addedCount: number;
  removedCount: number;
  /** Quiet note shown when there is no diff or extra context (binary, empty, all occurrences). */
  note: string | null;
  truncated: boolean;
  omittedLines: number;
  omittedChars: number;
  totalLines: number | null;
}

export interface ToolStepKvEntry {
  key: string;
  value: string;
  multiline: boolean;
}

export interface ToolStepOutputBlock {
  label: string;
  meta: string | null;
  text: string;
  truncated: boolean;
  omittedLines: number;
  omittedChars: number;
  binary: boolean;
  tone: 'normal' | 'error';
}

export interface ToolStepDetail {
  kind: ToolStepKind;
  failed: boolean;
  /** Plain headline for a failed or refused file mutation (e.g. `Change not made`). */
  notMadeTitle: string | null;
  errorMessage: string | null;
  notice: string | null;
  diffs: ToolStepDiffSection[];
  file: ToolStepFileAction | null;
  meta: string[];
  command: string | null;
  search: {
    pattern: string | null;
    path: string | null;
    glob: string | null;
    target: string | null;
  } | null;
  entries: ToolStepKvEntry[];
  output: ToolStepOutputBlock | null;
  hasRaw: boolean;
}

// --- Tool classification ----------------------------------------------------------------

const EDIT_TOOLS = new Set([
  'patch',
  'apply_patch',
  'apply_diff',
  'edit_file',
  'edit',
  'replace_file_content',
  'multi_replace_file_content',
  'str_replace',
  'str_replace_editor',
  'insert_text',
  'update_file',
  'modify_file',
  'append_file',
  'multi_edit',
  'replace_in_file',
]);

const WRITE_TOOLS = new Set([
  'write_file',
  'create_file',
  'write_to_file',
  'save_file',
  'create_or_update_file',
  'overwrite_file',
  'write',
]);

const DELETE_TOOLS = new Set(['delete_file', 'remove_file', 'unlink_file', 'rm_file']);
const MOVE_TOOLS = new Set(['move_file', 'rename_file']);

const COMMAND_TOOLS = new Set([
  'terminal',
  'bash',
  'shell',
  'run_command',
  'execute_command',
  'run_terminal_cmd',
  'run_shell',
  'powershell',
  'exec',
  'execute_code',
]);

const READ_TOOLS = new Set(['read_file', 'view_file', 'cat', 'open_file', 'read']);

const SEARCH_TOOLS = new Set([
  'search_files',
  'grep',
  'grep_search',
  'ripgrep',
  'rg',
  'find_files',
  'find_by_name',
  'glob',
  'find',
  'list_files',
  'list_dir',
  'ls',
  'web_search',
]);

const PATH_KEYS = [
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

const CONTENT_KEYS = ['content', 'text', 'file_text', 'body', 'contents'] as const;
const OLD_STRING_KEYS = ['old_string', 'old_text', 'old_str', 'search', 'target', 'old'] as const;
const NEW_STRING_KEYS = ['new_string', 'new_text', 'new_str', 'replace', 'replacement', 'new'] as const;
const PATCH_TEXT_KEYS = ['patch', 'diff', 'unified_diff', 'patch_text', 'content'] as const;
const MOVE_SRC_KEYS = ['source', 'src', 'old_path', 'from', 'from_path', 'path'] as const;
const MOVE_DEST_KEYS = ['destination', 'dest', 'new_path', 'to', 'to_path', 'target'] as const;

function normalizeToolName(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';
  const mcpSplit = trimmed.lastIndexOf('__');
  const afterMcp = mcpSplit >= 0 ? trimmed.slice(mcpSplit + 2) : trimmed;
  const lastSep = Math.max(afterMcp.lastIndexOf('.'), afterMcp.lastIndexOf(':'), afterMcp.lastIndexOf('/'));
  return lastSep >= 0 ? afterMcp.slice(lastSep + 1) : afterMcp;
}

// --- Safe parsing, binary detection & bounded slicing -----------------------------------

export function looksBinary(text: string): boolean {
  if (!text) return false;
  const sampleLen = Math.min(text.length, 4096);
  let controlCount = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0) return true;
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d && code !== 0x0c) {
      controlCount += 1;
    }
  }
  return sampleLen >= 16 && controlCount / sampleLen > 0.1;
}

interface ParsedPayload {
  obj: Record<string, unknown> | null;
  tooLarge: boolean;
  incompleteJson: boolean;
  binary: boolean;
}

function parseBoundedJson(raw: string | null): ParsedPayload {
  if (!raw) return { obj: null, tooLarge: false, incompleteJson: false, binary: false };
  if (looksBinary(raw)) {
    return { obj: null, tooLarge: false, incompleteJson: false, binary: true };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { obj: null, tooLarge: false, incompleteJson: false, binary: false };
  if (raw.length > STEP_PARSE_MAX_CHARS) {
    return { obj: null, tooLarge: true, incompleteJson: false, binary: false };
  }
  if (!trimmed.startsWith('{')) {
    return { obj: null, tooLarge: false, incompleteJson: false, binary: false };
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { obj: parsed as Record<string, unknown>, tooLarge: false, incompleteJson: false, binary: false };
    }
    return { obj: null, tooLarge: false, incompleteJson: false, binary: false };
  } catch {
    return { obj: null, tooLarge: false, incompleteJson: true, binary: false };
  }
}

/**
 * Extracts a top-level string field from the beginning of an oversized or truncated JSON
 * object without parsing the whole payload.
 */
export function extractHeadStringField(raw: string | null, keys: readonly string[]): string | null {
  if (!raw || keys.length === 0) return null;
  const head = raw.slice(0, 16_384);
  const wanted = new Set(keys);
  const found = new Map<string, string>();
  // Match complete `"name": "string"` pairs and standalone strings in token order so escaped
  // `"key": "val"` text inside a string value (including an unterminated tail) is skipped.
  const re = /"((?:[^"\\]|\\.)*)"(?:\s*:\s*"((?:[^"\\]|\\.)*)")?|"(?:[^"\\]|\\.)*\\?$/gs;
  let match: RegExpExecArray | null;
  while ((match = re.exec(head)) !== null) {
    const key = match[1];
    const rawValue = match[2];
    if (key === undefined || rawValue === undefined) continue;
    if (!wanted.has(key) || found.has(key)) continue;
    let decoded: string;
    try {
      decoded = JSON.parse(`"${rawValue}"`) as string;
    } catch {
      decoded = rawValue;
    }
    if (decoded.trim()) {
      found.set(key, decoded);
    }
  }
  for (const key of keys) {
    const value = found.get(key);
    if (value !== undefined) return value;
  }
  return null;
}

function firstString(obj: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val;
  }
  return null;
}

function firstStringRaw(obj: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string') return val;
  }
  return null;
}

function countLinesFast(text: string): number {
  if (!text) return 0;
  let count = 1;
  let pos = -1;
  while ((pos = text.indexOf('\n', pos + 1)) !== -1) {
    count += 1;
  }
  // A single trailing newline does not add an extra logical line.
  if (text.endsWith('\n') && count > 1) count -= 1;
  return count;
}

interface CappedLines {
  lines: string[];
  truncated: boolean;
  omittedLines: number;
  omittedChars: number;
  totalLines: number;
}

function takeLinesCapped(text: string, maxLines: number, maxChars: number): CappedLines {
  if (!text) {
    return { lines: [], truncated: false, omittedLines: 0, omittedChars: 0, totalLines: 0 };
  }
  const normalized = text.endsWith('\n') ? text.slice(0, -1) : text;
  const totalLines = countLinesFast(text);
  const lines: string[] = [];
  let charBudget = 0;
  let pos = 0;
  let truncated = false;
  let cutByChars = false;
  let consumedChars = 0;

  while (pos <= normalized.length) {
    if (lines.length >= maxLines) {
      truncated = true;
      break;
    }
    const nl = normalized.indexOf('\n', pos);
    const end = nl === -1 ? normalized.length : nl;
    let line = normalized.slice(pos, end);
    if (line.endsWith('\r')) line = line.slice(0, -1);

    const addition = line.length + (lines.length > 0 ? 1 : 0);
    if (charBudget + addition > maxChars) {
      if (lines.length === 0) {
        lines.push(line.slice(0, maxChars));
        consumedChars = maxChars;
      }
      truncated = true;
      cutByChars = true;
      break;
    }
    lines.push(line);
    charBudget += addition;
    consumedChars = end + (nl === -1 ? 0 : 1);
    if (nl === -1) break;
    pos = nl + 1;
  }

  const omittedLines = Math.max(0, totalLines - lines.length);
  const omittedChars = truncated && cutByChars ? Math.max(0, normalized.length - consumedChars) : 0;
  return { lines, truncated, omittedLines, omittedChars, totalLines };
}

function formatTruncationNote(omittedLines: number, omittedChars: number, totalLines?: number | null): string {
  if (omittedLines > 0) {
    const unit = omittedLines === 1 ? 'line' : 'lines';
    const total =
      totalLines && totalLines > omittedLines
        ? ` (${totalLines.toLocaleString('en-US')} lines total)`
        : '';
    return `… ${omittedLines.toLocaleString('en-US')} more ${unit} not shown${total}`;
  }
  if (omittedChars > 0) {
    const unit = omittedChars === 1 ? 'character' : 'characters';
    return `… ${omittedChars.toLocaleString('en-US')} more ${unit} not shown`;
  }
  return '… output truncated';
}

function makeFileAction(
  path: string | null,
  opts: { oldPath?: string | null; canOpen?: boolean } = {},
): ToolStepFileAction {
  const trimmed = typeof path === 'string' ? path.trim() : '';
  if (!trimmed) {
    return {
      path: '',
      oldPath: null,
      cleanPath: null,
      canOpen: false,
    };
  }
  const cleaned = cleanToolPath(trimmed);
  return {
    path: cleaned ?? trimmed,
    oldPath: opts.oldPath ? (cleanToolPath(opts.oldPath) ?? opts.oldPath.trim()) : null,
    cleanPath: cleaned,
    canOpen: Boolean(cleaned) && (opts.canOpen ?? true),
  };
}

/**
 * Extracts a target file path from plain-text live previews (`args`) or live sub-agent
 * summaries (`summary`) when arguments are not a JSON object.
 */
function extractFallbackFileTarget(
  input: ToolStepInput,
  baseName: string,
): { path: string; oldPath: string | null } | null {
  for (const raw of [input.args, input.summary]) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const direct = extractTargetsFromToolCall(input.name, trimmed);
    if (direct.length > 0 && direct[0].path) {
      return { path: direct[0].path, oldPath: direct[0].oldPath };
    }
    const prefix = `${baseName} `;
    if (trimmed.toLowerCase().startsWith(prefix)) {
      const stripped = extractTargetsFromToolCall(input.name, trimmed.slice(prefix.length));
      if (stripped.length > 0 && stripped[0].path) {
        return { path: stripped[0].path, oldPath: stripped[0].oldPath };
      }
    }
  }
  return null;
}

/** True only when the tool result explicitly says the file was newly created. */
function resultIndicatesCreated(
  resultObj: Record<string, unknown> | null,
  rawResult: string | null,
): boolean {
  if (resultObj) {
    if (resultObj.created === true || resultObj.is_new === true || resultObj.existed === false) {
      return true;
    }
    const action = typeof resultObj.action === 'string' ? resultObj.action.trim().toLowerCase() : '';
    const status = typeof resultObj.status === 'string' ? resultObj.status.trim().toLowerCase() : '';
    if (action === 'created' || action === 'create' || status === 'created') return true;
    const msg = typeof resultObj.message === 'string' ? resultObj.message : '';
    if (/\bcreated\b/i.test(msg)) return true;
    return false;
  }
  if (typeof rawResult === 'string' && /^\s*created\b/i.test(rawResult)) {
    return true;
  }
  return false;
}

// --- Failure / refusal detection --------------------------------------------------------

const REFUSAL_PATTERNS =
  /\b(denied|refused|rejected|blocked|not approved|disallowed|permission denied|approval denied|user denied)\b/i;

function isRefusalText(text: string | null): boolean {
  if (!text) return false;
  return REFUSAL_PATTERNS.test(text);
}

function extractFailureInfo(
  input: ToolStepInput,
  resultObj: Record<string, unknown> | null,
): { failed: boolean; errorMessage: string | null; refused: boolean } {
  let failed = input.state === 'error' || isToolResultError(input.result);
  let errorMessage: string | null = null;

  if (resultObj) {
    if (
      resultObj.success === false ||
      resultObj.ok === false ||
      resultObj.applied === false ||
      resultObj.denied === true ||
      resultObj.refused === true ||
      resultObj.blocked === true
    ) {
      failed = true;
    }
    const err = resultObj.error;
    if (typeof err === 'string' && err.trim()) {
      failed = true;
      errorMessage = err.trim();
    } else if (failed) {
      const msg = resultObj.message ?? resultObj.reason ?? resultObj.detail;
      if (typeof msg === 'string' && msg.trim()) {
        errorMessage = msg.trim();
      }
    }
  } else if (typeof input.result === 'string' && input.result.trim()) {
    const trimmed = input.result.trim();
    if (/^(?:BLOCKED|DENIED|REFUSED|ERROR)\s*:/i.test(trimmed)) {
      failed = true;
      errorMessage = trimmed;
    } else if (failed) {
      errorMessage = trimmed;
    }
  }

  const refused =
    Boolean(resultObj?.denied === true || resultObj?.refused === true || resultObj?.blocked === true) ||
    isRefusalText(errorMessage);

  return { failed, errorMessage, refused };
}

// --- Diff builders ----------------------------------------------------------------------

function stripDiffHeaderPath(raw: string, prefix: 'a/' | 'b/'): string | null {
  let text = raw.trim();
  const tab = text.indexOf('\t');
  if (tab >= 0) text = text.slice(0, tab).trim();
  if (text === '/dev/null' || text === 'dev/null') return '/dev/null';
  if (text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1).trim();
  if (text.startsWith(prefix)) text = text.slice(prefix.length);
  return cleanToolPath(text) ?? (text || null);
}

function finalizeDiffSection(
  file: ToolStepFileAction,
  action: ToolStepDiffSection['action'],
  rawRows: DiffRow[],
  extraNote: string | null = null,
): ToolStepDiffSection {
  const rows: DiffRow[] = [];
  let charBudget = 0;
  let addedCount = 0;
  let removedCount = 0;
  let hasLineNumbers = false;
  let truncated = false;
  let omittedRows = 0;

  for (let i = 0; i < rawRows.length; i += 1) {
    const row = rawRows[i];
    if (row.kind === 'added') addedCount += 1;
    else if (row.kind === 'removed') removedCount += 1;
    if (row.oldLine !== null || row.newLine !== null) hasLineNumbers = true;

    if (truncated) {
      omittedRows += 1;
      continue;
    }
    const rowChars = row.text.length + 1;
    if (rows.length >= STEP_DIFF_MAX_ROWS || (rows.length > 0 && charBudget + rowChars > STEP_DIFF_MAX_CHARS)) {
      truncated = true;
      omittedRows += 1;
      continue;
    }
    rows.push(row);
    charBudget += rowChars;
  }

  if (truncated && omittedRows > 0) {
    rows.push({
      kind: 'note',
      oldLine: null,
      newLine: null,
      text: `… ${omittedRows.toLocaleString('en-US')} more diff ${omittedRows === 1 ? 'line' : 'lines'} not shown`,
    });
  }

  return {
    file,
    action,
    diff: rows.length > 0 ? { rows, note: '' } : null,
    hasLineNumbers,
    addedCount,
    removedCount,
    note: extraNote,
    truncated,
    omittedLines: omittedRows,
    omittedChars: 0,
    totalLines: rawRows.length,
  };
}

/**
 * Splits a single-file or multi-file unified diff string into per-file sections and parses
 * each one through Iris's existing `parseFileDiff`.
 */
function parseUnifiedDiffSections(
  diffText: string,
  fallbackPath: string | null,
): ToolStepDiffSection[] {
  if (!diffText.trim()) return [];
  if (looksBinary(diffText)) {
    const target = fallbackPath ?? 'file';
    return [
      {
        file: makeFileAction(target),
        action: 'edited',
        diff: null,
        hasLineNumbers: false,
        addedCount: 0,
        removedCount: 0,
        note: 'Binary diff (not shown as text).',
        truncated: false,
        omittedLines: 0,
        omittedChars: 0,
        totalLines: null,
      },
    ];
  }

  const lines = diffText.split(/\r?\n/);
  const chunks: Array<{
    oldPath: string | null;
    newPath: string | null;
    lines: string[];
  }> = [];

  let current: { oldPath: string | null; newPath: string | null; lines: string[] } | null = null;
  let hasAnyDiffContent = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith('diff --git ')) {
      current = { oldPath: null, newPath: null, lines: [line] };
      chunks.push(current);
      continue;
    }
    if (line.startsWith('--- ') && i + 1 < lines.length && lines[i + 1].startsWith('+++ ')) {
      const minusPath = stripDiffHeaderPath(line.slice(4), 'a/');
      const plusPath = stripDiffHeaderPath(lines[i + 1].slice(4), 'b/');
      if (!current || current.oldPath !== null || current.newPath !== null) {
        current = { oldPath: minusPath, newPath: plusPath, lines: [] };
        chunks.push(current);
      } else {
        current.oldPath = minusPath;
        current.newPath = plusPath;
      }
      current.lines.push(line, lines[i + 1]);
      i += 1;
      hasAnyDiffContent = true;
      continue;
    }
    if (!current) {
      if (line.startsWith('@@ ') || line.startsWith('+') || line.startsWith('-')) {
        current = { oldPath: fallbackPath, newPath: fallbackPath, lines: [] };
        chunks.push(current);
      } else {
        continue;
      }
    }
    if (line.startsWith('@@ ') || line.startsWith('+') || line.startsWith('-')) {
      hasAnyDiffContent = true;
    }
    current.lines.push(line);
  }

  if (!hasAnyDiffContent || chunks.length === 0) return [];

  const sections: ToolStepDiffSection[] = [];
  for (const chunk of chunks) {
    const parsed = parseFileDiff(chunk.lines.join('\n'));
    if (!parsed) continue;
    const minus = chunk.oldPath;
    const plus = chunk.newPath;

    let action: ToolStepDiffSection['action'] = 'edited';
    let targetPath: string | null =
      plus && plus !== '/dev/null' ? plus : minus && minus !== '/dev/null' ? minus : fallbackPath;
    let oldPath: string | null = null;

    if (minus === '/dev/null' && plus && plus !== '/dev/null') {
      action = 'created';
      targetPath = plus;
    } else if (plus === '/dev/null' && minus && minus !== '/dev/null') {
      action = 'deleted';
      targetPath = minus;
    } else if (minus && plus && minus !== '/dev/null' && plus !== '/dev/null' && minus !== plus) {
      action = 'moved';
      targetPath = plus;
      oldPath = minus;
    }

    const file = makeFileAction(targetPath, { oldPath, canOpen: action !== 'deleted' });
    if (parsed.rows.length === 0 && parsed.note) {
      sections.push({
        file,
        action,
        diff: null,
        hasLineNumbers: false,
        addedCount: 0,
        removedCount: 0,
        note: parsed.note,
        truncated: false,
        omittedLines: 0,
        omittedChars: 0,
        totalLines: null,
      });
    } else if (parsed.rows.length > 0) {
      sections.push(finalizeDiffSection(file, action, parsed.rows, parsed.note || null));
    }
  }
  return sections;
}

/**
 * Builds a line-level `ParsedDiff` between `oldText` and `newText` (for `patch` replace mode
 * and `edit_file` / `str_replace`). Trims common prefix/suffix lines into bounded context and
 * uses bounded LCS DP for small hunks so unchanged lines stay plain while removed (`−`) and
 * added (`+`) lines are clearly marked.
 */
function buildReplaceRows(oldText: string, newText: string): { rows: DiffRow[]; note: string | null } {
  if (oldText === newText) {
    return {
      rows: [{ kind: 'note', oldLine: null, newLine: null, text: 'No text differences' }],
      note: null,
    };
  }

  const splitCapped = (text: string): { lines: string[]; cut: boolean } => {
    const out: string[] = [];
    let pos = 0;
    const body = text.endsWith('\n') ? text.slice(0, -1) : text;
    if (text === '') return { lines: [], cut: false };
    while (pos <= body.length) {
      if (out.length >= MAX_REPLACE_SPLIT_LINES) {
        return { lines: out, cut: true };
      }
      const nl = body.indexOf('\n', pos);
      const end = nl === -1 ? body.length : nl;
      let line = body.slice(pos, end);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      out.push(line);
      if (nl === -1) break;
      pos = nl + 1;
    }
    return { lines: out, cut: false };
  };

  const aSplit = splitCapped(oldText);
  const bSplit = splitCapped(newText);
  const a = aSplit.lines;
  const b = bSplit.lines;

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const rows: DiffRow[] = [];

  if (prefix > 0) {
    const skipped = Math.max(0, prefix - REPLACE_CONTEXT_LINES);
    if (skipped > 0) {
      rows.push({
        kind: 'gap',
        oldLine: null,
        newLine: null,
        text: `${skipped} unchanged ${skipped === 1 ? 'line' : 'lines'}`,
      });
    }
    for (let i = skipped; i < prefix; i += 1) {
      rows.push({ kind: 'same', oldLine: null, newLine: null, text: a[i] });
    }
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  if (aMid.length > 0 && bMid.length > 0 && aMid.length * bMid.length <= MAX_LCS_CELLS) {
    const m = aMid.length;
    const n = bMid.length;
    const dp = new Uint16Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (aMid[i] === bMid[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * stride + j];
          const right = dp[i * stride + (j + 1)];
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        rows.push({ kind: 'same', oldLine: null, newLine: null, text: aMid[i] });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        rows.push({ kind: 'removed', oldLine: null, newLine: null, text: aMid[i] });
        i += 1;
      } else {
        rows.push({ kind: 'added', oldLine: null, newLine: null, text: bMid[j] });
        j += 1;
      }
    }
    while (i < m) {
      rows.push({ kind: 'removed', oldLine: null, newLine: null, text: aMid[i++] });
    }
    while (j < n) {
      rows.push({ kind: 'added', oldLine: null, newLine: null, text: bMid[j++] });
    }
  } else {
    for (const line of aMid) {
      rows.push({ kind: 'removed', oldLine: null, newLine: null, text: line });
    }
    for (const line of bMid) {
      rows.push({ kind: 'added', oldLine: null, newLine: null, text: line });
    }
  }

  if (suffix > 0) {
    const kept = Math.min(suffix, REPLACE_CONTEXT_LINES);
    const start = a.length - suffix;
    for (let i = 0; i < kept; i += 1) {
      rows.push({ kind: 'same', oldLine: null, newLine: null, text: a[start + i] });
    }
    const skipped = suffix - kept;
    if (skipped > 0) {
      rows.push({
        kind: 'gap',
        oldLine: null,
        newLine: null,
        text: `${skipped} unchanged ${skipped === 1 ? 'line' : 'lines'}`,
      });
    }
  }

  const cutNote = aSplit.cut || bSplit.cut ? 'Large edit preview truncated.' : null;
  return { rows, note: cutNote };
}

/** Builds a written/added-file diff (`write_file` or V4A `*** Add File:`) with every line marked `+`. */
function buildAddedFileSection(
  path: string | null,
  content: string,
  opts: { bytesWritten?: number | null; action?: 'created' | 'written' } = {},
): ToolStepDiffSection {
  const action = opts.action ?? 'created';
  const file = makeFileAction(path);
  if (looksBinary(content)) {
    return {
      file,
      action,
      diff: null,
      hasLineNumbers: false,
      addedCount: 0,
      removedCount: 0,
      note: 'Binary content (not shown as text).',
      truncated: false,
      omittedLines: 0,
      omittedChars: 0,
      totalLines: null,
    };
  }
  if (content === '') {
    return {
      file,
      action,
      diff: { rows: [{ kind: 'note', oldLine: null, newLine: null, text: 'Empty file' }], note: '' },
      hasLineNumbers: false,
      addedCount: 0,
      removedCount: 0,
      note: null,
      truncated: false,
      omittedLines: 0,
      omittedChars: 0,
      totalLines: 0,
    };
  }

  const capped = takeLinesCapped(content, STEP_WRITE_MAX_LINES, STEP_WRITE_MAX_CHARS);
  const rows: DiffRow[] = capped.lines.map((line, i) => ({
    kind: 'added',
    oldLine: null,
    newLine: i + 1,
    text: line,
  }));
  if (capped.truncated) {
    rows.push({
      kind: 'note',
      oldLine: null,
      newLine: null,
      text: formatTruncationNote(capped.omittedLines, capped.omittedChars, capped.totalLines),
    });
  }
  const note =
    opts.bytesWritten && opts.bytesWritten > 0 && capped.truncated
      ? `${opts.bytesWritten.toLocaleString('en-US')} bytes written`
      : null;

  return {
    file,
    action,
    diff: { rows, note: '' },
    hasLineNumbers: true,
    addedCount: capped.totalLines,
    removedCount: 0,
    note,
    truncated: capped.truncated,
    omittedLines: capped.omittedLines,
    omittedChars: capped.omittedChars,
    totalLines: capped.totalLines,
  };
}

/** Parses V4A patch format (`*** Begin Patch` / `*** Update File:` / `*** Add File:` / etc.). */
function parseV4aPatchSections(patchText: string): ToolStepDiffSection[] {
  if (!patchText.trim()) return [];
  const lines = patchText.split(/\r?\n/);
  const sections: ToolStepDiffSection[] = [];

  type CurrentSection =
    | { kind: 'update'; path: string; newPath: string | null; rows: DiffRow[] }
    | { kind: 'add'; path: string; contentLines: string[] }
    | { kind: 'delete'; path: string; rows: DiffRow[] };

  let current: CurrentSection | null = null;

  const flush = () => {
    if (!current) return;
    if (current.kind === 'add') {
      sections.push(buildAddedFileSection(current.path, current.contentLines.join('\n')));
    } else if (current.kind === 'delete') {
      const file = makeFileAction(current.path, { canOpen: false });
      sections.push(
        current.rows.length > 0
          ? finalizeDiffSection(file, 'deleted', current.rows)
          : {
              file,
              action: 'deleted',
              diff: null,
              hasLineNumbers: false,
              addedCount: 0,
              removedCount: 0,
              note: 'File deleted',
              truncated: false,
              omittedLines: 0,
              omittedChars: 0,
              totalLines: null,
            },
      );
    } else {
      const isMove = Boolean(current.newPath && current.newPath !== current.path);
      const file = makeFileAction(current.newPath ?? current.path, {
        oldPath: isMove ? current.path : null,
      });
      sections.push(
        finalizeDiffSection(
          file,
          isMove ? 'moved' : 'edited',
          current.rows,
          isMove && current.rows.length === 0 ? `Moved from ${current.path}` : null,
        ),
      );
    }
    current = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (/^\*\*\*\s*Begin Patch\s*$/.test(line)) continue;
    if (/^\*\*\*\s*End Patch\s*$/.test(line)) {
      flush();
      continue;
    }

    const updateMatch = /^\*\*\*\s*Update File:\s*(.+)$/.exec(line);
    if (updateMatch) {
      flush();
      current = { kind: 'update', path: updateMatch[1].trim(), newPath: null, rows: [] };
      continue;
    }
    const addMatch = /^\*\*\*\s*Add File:\s*(.+)$/.exec(line);
    if (addMatch) {
      flush();
      current = { kind: 'add', path: addMatch[1].trim(), contentLines: [] };
      continue;
    }
    const delMatch = /^\*\*\*\s*Delete File:\s*(.+)$/.exec(line);
    if (delMatch) {
      flush();
      current = { kind: 'delete', path: delMatch[1].trim(), rows: [] };
      continue;
    }
    const moveFileMatch = /^\*\*\*\s*Move File:\s*(.+?)\s*->\s*(.+)$/.exec(line);
    if (moveFileMatch) {
      flush();
      const oldP = moveFileMatch[1].trim();
      const newP = moveFileMatch[2].trim();
      sections.push({
        file: makeFileAction(newP, { oldPath: oldP }),
        action: 'moved',
        diff: null,
        hasLineNumbers: false,
        addedCount: 0,
        removedCount: 0,
        note: `Moved from ${oldP}`,
        truncated: false,
        omittedLines: 0,
        omittedChars: 0,
        totalLines: null,
      });
      continue;
    }
    const moveToMatch = /^\*\*\*\s*Move to:\s*(.+)$/.exec(line);
    if (moveToMatch && current && current.kind === 'update') {
      current.newPath = moveToMatch[1].trim();
      continue;
    }
    if (line === '*** End of File') continue;

    if (!current) continue;
    if (current.kind === 'add') {
      current.contentLines.push(line.startsWith('+') ? line.slice(1) : line);
      continue;
    }
    if (line.startsWith('@@')) {
      const ctx = line.slice(2).trim();
      current.rows.push({ kind: 'gap', oldLine: null, newLine: null, text: ctx || 'hunk' });
    } else if (line.startsWith('+')) {
      current.rows.push({ kind: 'added', oldLine: null, newLine: null, text: line.slice(1) });
    } else if (line.startsWith('-')) {
      current.rows.push({ kind: 'removed', oldLine: null, newLine: null, text: line.slice(1) });
    } else if (line.startsWith(' ')) {
      current.rows.push({ kind: 'same', oldLine: null, newLine: null, text: line.slice(1) });
    }
  }
  flush();
  return sections;
}

function looksLikeV4aPatch(text: string): boolean {
  return /^\*\*\*\s*(?:Begin Patch|Update File:|Add File:|Delete File:|Move File:)/m.test(text);
}

function extractPatchTargetsForFailed(
  argsObj: Record<string, unknown> | null,
  rawArgs: string | null,
  fallbackPath: string | null,
  canOpen: boolean,
): ToolStepDiffSection[] {
  const path = firstString(argsObj, PATH_KEYS) ?? extractHeadStringField(rawArgs, PATH_KEYS) ?? fallbackPath;
  const patchText = firstString(argsObj, PATCH_TEXT_KEYS);
  if (patchText && looksLikeV4aPatch(patchText)) {
    const parsed = parseV4aPatchSections(patchText);
    if (parsed.length > 0) {
      return parsed.map((sec) => ({
        ...sec,
        file: { ...sec.file, canOpen: canOpen && sec.action !== 'created' && sec.action !== 'deleted' },
        diff: null,
        addedCount: 0,
        removedCount: 0,
        note: null,
        truncated: false,
        omittedLines: 0,
        omittedChars: 0,
        totalLines: null,
      }));
    }
  }
  if (!path) return [];
  return [
    {
      file: makeFileAction(path, { canOpen }),
      action: 'edited',
      diff: null,
      hasLineNumbers: false,
      addedCount: 0,
      removedCount: 0,
      note: null,
      truncated: false,
      omittedLines: 0,
      omittedChars: 0,
      totalLines: null,
    },
  ];
}

// --- Plain output formatting helpers ----------------------------------------------------

function buildOutputBlock(
  label: string,
  text: string,
  opts: { meta?: string | null; tone?: 'normal' | 'error'; binary?: boolean } = {},
): ToolStepOutputBlock {
  if (opts.binary || looksBinary(text)) {
    return {
      label,
      meta: opts.meta ?? null,
      text: 'Binary output (not shown as text).',
      truncated: false,
      omittedLines: 0,
      omittedChars: 0,
      binary: true,
      tone: opts.tone ?? 'normal',
    };
  }
  const capped = takeLinesCapped(text, STEP_OUTPUT_MAX_LINES, STEP_OUTPUT_MAX_CHARS);
  return {
    label,
    meta: opts.meta ?? null,
    text: capped.lines.join('\n'),
    truncated: capped.truncated,
    omittedLines: capped.omittedLines,
    omittedChars: capped.omittedChars,
    binary: false,
    tone: opts.tone ?? 'normal',
  };
}

function formatSearchResultText(resultObj: Record<string, unknown>): { text: string; meta: string[] } {
  const meta: string[] = [];
  if (typeof resultObj.total_count === 'number') {
    const n = resultObj.total_count;
    meta.push(`${n.toLocaleString('en-US')} ${n === 1 ? 'match' : 'matches'}`);
  }
  if (resultObj.truncated === true) meta.push('truncated');

  if (typeof resultObj.matches === 'string' && resultObj.matches.trim()) {
    return { text: resultObj.matches, meta };
  }
  if (Array.isArray(resultObj.matches)) {
    const lines: string[] = [];
    for (const item of resultObj.matches) {
      if (typeof item === 'string') {
        lines.push(item);
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const p = typeof rec.path === 'string' ? rec.path : typeof rec.file === 'string' ? rec.file : '';
        const ln = typeof rec.line_number === 'number' ? rec.line_number : typeof rec.line === 'number' ? rec.line : null;
        const c = typeof rec.content === 'string' ? rec.content.trimEnd() : typeof rec.text === 'string' ? rec.text.trimEnd() : '';
        const prefix = p ? (ln !== null ? `${p}:${ln}` : p) : ln !== null ? `:${ln}` : '';
        lines.push(prefix && c ? `${prefix}  ${c}` : prefix || c);
      }
      if (lines.length >= STEP_OUTPUT_MAX_LINES + 1) break;
    }
    if (lines.length > 0) return { text: lines.join('\n'), meta };
  }
  if (Array.isArray(resultObj.files)) {
    const files = resultObj.files.filter((f): f is string => typeof f === 'string');
    if (files.length > 0) {
      if (meta.length === 0) meta.push(`${files.length} ${files.length === 1 ? 'file' : 'files'}`);
      return { text: files.join('\n'), meta };
    }
  }
  if (resultObj.counts && typeof resultObj.counts === 'object' && !Array.isArray(resultObj.counts)) {
    const entries = Object.entries(resultObj.counts as Record<string, unknown>);
    if (entries.length > 0) {
      return {
        text: entries.map(([k, v]) => `${k}: ${String(v)}`).join('\n'),
        meta,
      };
    }
  }
  if (Array.isArray(resultObj.results)) {
    const lines: string[] = [];
    for (const item of resultObj.results) {
      if (typeof item === 'string') lines.push(item);
      else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const title = typeof rec.title === 'string' ? rec.title : '';
        const url = typeof rec.url === 'string' ? rec.url : '';
        const snippet = typeof rec.snippet === 'string' ? rec.snippet : typeof rec.description === 'string' ? rec.description : '';
        const head = [title, url].filter(Boolean).join(' — ');
        lines.push(snippet ? `${head}\n  ${snippet}` : head || JSON.stringify(rec));
      }
    }
    if (lines.length > 0) return { text: lines.join('\n'), meta };
  }
  const plain = firstString(resultObj, ['output', 'content', 'result', 'text', 'message']);
  if (plain) return { text: plain, meta };
  if (resultObj.total_count === 0) return { text: 'No matches.', meta };
  return { text: '', meta };
}

function formatReadableValue(val: unknown): { value: string; multiline: boolean } {
  if (val === null) return { value: 'null', multiline: false };
  if (val === undefined) return { value: '—', multiline: false };
  if (typeof val === 'string') {
    if (looksBinary(val)) return { value: 'Binary data (not shown)', multiline: false };
    const clipped =
      val.length > STEP_KV_VALUE_MAX_CHARS
        ? `${val.slice(0, STEP_KV_VALUE_MAX_CHARS)}… (${(val.length - STEP_KV_VALUE_MAX_CHARS).toLocaleString('en-US')} more chars)`
        : val;
    return { value: clipped, multiline: clipped.includes('\n') || clipped.length > 120 };
  }
  if (typeof val === 'number' || typeof val === 'boolean') {
    return { value: String(val), multiline: false };
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return { value: '[]', multiline: false };
    if (val.every((v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) {
      const joined = val.map((v) => String(v)).join(', ');
      if (joined.length <= STEP_KV_VALUE_MAX_CHARS) {
        return { value: joined, multiline: joined.includes('\n') || joined.length > 120 };
      }
    }
  }
  try {
    const json = JSON.stringify(val, null, 2);
    const clipped =
      json.length > STEP_KV_VALUE_MAX_CHARS
        ? `${json.slice(0, STEP_KV_VALUE_MAX_CHARS)}… (${(json.length - STEP_KV_VALUE_MAX_CHARS).toLocaleString('en-US')} more chars)`
        : json;
    return { value: clipped, multiline: clipped.includes('\n') || clipped.length > 120 };
  } catch {
    return { value: String(val), multiline: false };
  }
}

function objectToKvEntries(obj: Record<string, unknown>): { entries: ToolStepKvEntry[]; omitted: number } {
  const keys = Object.keys(obj);
  const shown = keys.slice(0, STEP_KV_MAX_ENTRIES);
  const entries: ToolStepKvEntry[] = shown.map((key) => {
    const formatted = formatReadableValue(obj[key]);
    return { key, value: formatted.value, multiline: formatted.multiline };
  });
  return { entries, omitted: Math.max(0, keys.length - shown.length) };
}

function extractPlainResultText(
  rawResult: string | null,
  resultObj: Record<string, unknown> | null,
): string | null {
  if (!rawResult) return null;
  if (!resultObj) return rawResult;
  const parts: string[] = [];
  for (const key of ['output', 'stdout', 'stderr', 'content', 'result', 'text', 'message', 'error'] as const) {
    const val = resultObj[key];
    if (typeof val === 'string' && val.length > 0) {
      parts.push(key === 'stderr' || key === 'error' ? `[${key}]\n${val}` : val);
    }
  }
  if (parts.length > 0) return parts.join('\n\n');
  // Tidy key-value lines for a structured object with no single body key.
  const entries = Object.entries(resultObj).filter(([, v]) => v !== null && v !== undefined && v !== '');
  if (entries.length === 0) return null;
  return entries
    .slice(0, STEP_KV_MAX_ENTRIES)
    .map(([k, v]) => `${k}: ${formatReadableValue(v).value}`)
    .join('\n');
}

// --- Main entry point -------------------------------------------------------------------

export function buildToolStepDetail(input: ToolStepInput): ToolStepDetail {
  const baseName = normalizeToolName(input.name);
  const argsParsed = parseBoundedJson(input.args);
  const resultParsed = parseBoundedJson(input.result);
  const argsObj = argsParsed.obj;
  const resultObj = resultParsed.obj;

  const hasRaw = Boolean(
    (typeof input.args === 'string' && input.args.trim().length > 0) ||
      (typeof input.result === 'string' && input.result.trim().length > 0),
  );

  const { failed, errorMessage, refused } = extractFailureInfo(input, resultObj);

  let notice: string | null = null;
  if (argsParsed.tooLarge) {
    notice = 'Arguments are very large; showing a bounded preview.';
  } else if (argsParsed.incompleteJson) {
    notice = 'Arguments were cut off or incomplete.';
  } else if (argsParsed.binary) {
    notice = 'Arguments contain binary data.';
  }

  // Classify tool kind (str_replace_editor depends on its `command` argument).
  let kind: ToolStepKind = 'generic';
  if (baseName === 'str_replace_editor') {
    const cmd = typeof argsObj?.command === 'string' ? argsObj.command.trim().toLowerCase() : '';
    kind = cmd === 'view' || cmd === 'read' ? 'read' : cmd === 'create' ? 'write' : 'edit';
  } else if (EDIT_TOOLS.has(baseName)) {
    kind = 'edit';
  } else if (WRITE_TOOLS.has(baseName)) {
    kind = 'write';
  } else if (DELETE_TOOLS.has(baseName) || MOVE_TOOLS.has(baseName)) {
    kind = 'file_op';
  } else if (COMMAND_TOOLS.has(baseName)) {
    kind = 'command';
  } else if (READ_TOOLS.has(baseName)) {
    kind = 'read';
  } else if (SEARCH_TOOLS.has(baseName)) {
    kind = 'search';
  }

  const base: ToolStepDetail = {
    kind,
    failed,
    notMadeTitle: null,
    errorMessage,
    notice,
    diffs: [],
    file: null,
    meta: [],
    command: null,
    search: null,
    entries: [],
    output: null,
    hasRaw,
  };

  // --- 1. File edits (`patch`, `edit_file`, `str_replace`, ...) -------------------------
  if (kind === 'edit') {
    const fallbackTarget = argsObj ? null : extractFallbackFileTarget(input, baseName);
    const explicitPath =
      firstString(argsObj, PATH_KEYS) ??
      extractHeadStringField(input.args, PATH_KEYS) ??
      firstString(resultObj, ['resolved_path', 'path']) ??
      (Array.isArray(resultObj?.files_modified) && typeof resultObj.files_modified[0] === 'string'
        ? resultObj.files_modified[0]
        : null) ??
      fallbackTarget?.path ??
      null;

    if (failed) {
      base.notMadeTitle = refused ? 'Change refused — not made' : 'Change not made';
      const missingFile = Boolean(errorMessage && /not found|no such file|does not exist/i.test(errorMessage));
      base.diffs = extractPatchTargetsForFailed(argsObj, input.args, explicitPath, !missingFile);
      return base;
    }

    // No-op reported by Hermes (`no_change: true`).
    if (resultObj?.no_change === true) {
      const note = typeof resultObj.note === 'string' && resultObj.note.trim() ? resultObj.note.trim() : 'No change needed.';
      base.notice = note;
      if (explicitPath) {
        base.diffs = [
          {
            file: makeFileAction(explicitPath),
            action: 'edited',
            diff: null,
            hasLineNumbers: false,
            addedCount: 0,
            removedCount: 0,
            note,
            truncated: false,
            omittedLines: 0,
            omittedChars: 0,
            totalLines: null,
          },
        ];
      }
      return base;
    }

    // Priority 1: unified diff returned by the tool itself (has exact line numbers for this step).
    const resultDiff = typeof resultObj?.diff === 'string' && resultObj.diff.trim() ? resultObj.diff : null;
    if (resultDiff) {
      const fromResult = parseUnifiedDiffSections(resultDiff, explicitPath);
      if (fromResult.length > 0) {
        base.diffs = fromResult;
        return base;
      }
    }

    // Priority 2: build diff from the call's own arguments.
    const oldStr = firstStringRaw(argsObj, OLD_STRING_KEYS);
    const newStr = firstStringRaw(argsObj, NEW_STRING_KEYS);
    if (oldStr !== null && newStr !== null) {
      const file = makeFileAction(explicitPath);
      if (looksBinary(oldStr) || looksBinary(newStr)) {
        base.diffs = [
          {
            file,
            action: 'edited',
            diff: null,
            hasLineNumbers: false,
            addedCount: 0,
            removedCount: 0,
            note: 'Binary content (not shown as text).',
            truncated: false,
            omittedLines: 0,
            omittedChars: 0,
            totalLines: null,
          },
        ];
      } else {
        const built = buildReplaceRows(oldStr, newStr);
        const notes = [
          argsObj?.replace_all === true ? 'All occurrences' : null,
          built.note,
        ].filter((n): n is string => Boolean(n));
        base.diffs = [finalizeDiffSection(file, 'edited', built.rows, notes.join(' · ') || null)];
      }
      return base;
    }

    // Multi-edit array (`edits: [{ old_string, new_string }]` or `ReplacementChunks`).
    const editsList = Array.isArray(argsObj?.edits)
      ? argsObj.edits
      : Array.isArray(argsObj?.ReplacementChunks)
        ? argsObj.ReplacementChunks
        : null;
    if (editsList && editsList.length > 0) {
      const combinedRows: DiffRow[] = [];
      for (let i = 0; i < editsList.length; i += 1) {
        const entry = editsList[i];
        if (!entry || typeof entry !== 'object') continue;
        const rec = entry as Record<string, unknown>;
        const o = firstStringRaw(rec, [...OLD_STRING_KEYS, 'TargetContent']);
        const n = firstStringRaw(rec, [...NEW_STRING_KEYS, 'ReplacementContent']);
        if (o === null || n === null) continue;
        if (combinedRows.length > 0) {
          combinedRows.push({ kind: 'gap', oldLine: null, newLine: null, text: `edit ${i + 1}` });
        }
        combinedRows.push(...buildReplaceRows(o, n).rows);
      }
      if (combinedRows.length > 0) {
        base.diffs = [finalizeDiffSection(makeFileAction(explicitPath), 'edited', combinedRows)];
        return base;
      }
    }

    const patchText = firstString(argsObj, PATCH_TEXT_KEYS);
    if (patchText) {
      const fromV4a = looksLikeV4aPatch(patchText) ? parseV4aPatchSections(patchText) : [];
      if (fromV4a.length > 0) {
        base.diffs = fromV4a;
        return base;
      }
      const fromUnified = parseUnifiedDiffSections(patchText, explicitPath);
      if (fromUnified.length > 0) {
        base.diffs = fromUnified;
        return base;
      }
    }

    // Fallback when edit args were missing, plain-preview only, cut off, or too large.
    if (explicitPath) {
      base.diffs = [
        {
          file: makeFileAction(explicitPath),
          action: 'edited',
          diff: null,
          hasLineNumbers: false,
          addedCount: 0,
          removedCount: 0,
          note:
            notice ??
            (input.state === 'running' ? null : 'Edit details were not recorded in this step.'),
          truncated: false,
          omittedLines: 0,
          omittedChars: 0,
          totalLines: null,
        },
      ];
      base.notice = null;
    } else if (!base.notice && input.state !== 'running') {
      base.notice = 'Edit details were not recorded in this step.';
    }
    return base;
  }

  // --- 2. File write (`write_file`, `create_file`, ...) ---------------------------------
  if (kind === 'write') {
    const fallbackTarget = argsObj ? null : extractFallbackFileTarget(input, baseName);
    const path =
      firstString(argsObj, PATH_KEYS) ??
      extractHeadStringField(input.args, PATH_KEYS) ??
      firstString(resultObj, ['resolved_path', 'path']) ??
      fallbackTarget?.path ??
      null;
    const writeAction: 'created' | 'written' = resultIndicatesCreated(resultObj, input.result)
      ? 'created'
      : 'written';

    if (failed) {
      base.notMadeTitle = refused ? 'File not written — refused' : 'File not written';
      if (path) {
        base.diffs = [
          {
            file: makeFileAction(path, { canOpen: false }),
            action: writeAction,
            diff: null,
            hasLineNumbers: false,
            addedCount: 0,
            removedCount: 0,
            note: null,
            truncated: false,
            omittedLines: 0,
            omittedChars: 0,
            totalLines: null,
          },
        ];
      }
      return base;
    }

    const content = firstStringRaw(argsObj, CONTENT_KEYS);
    const bytesWritten = typeof resultObj?.bytes_written === 'number' ? resultObj.bytes_written : null;

    if (content !== null) {
      base.diffs = [buildAddedFileSection(path, content, { bytesWritten, action: writeAction })];
    } else {
      const noteParts: string[] = [];
      if (bytesWritten !== null) noteParts.push(`${bytesWritten.toLocaleString('en-US')} bytes written`);
      if (argsParsed.tooLarge) {
        noteParts.push('File content is too large to preview inline.');
      } else if (argsParsed.incompleteJson) {
        noteParts.push('File content was cut off in the recorded arguments.');
      } else if (input.state !== 'running') {
        noteParts.push('File content was not recorded in this step.');
      }
      base.diffs = [
        {
          file: makeFileAction(path),
          action: writeAction,
          diff: null,
          hasLineNumbers: false,
          addedCount: 0,
          removedCount: 0,
          note: noteParts.length > 0 ? noteParts.join(' · ') : null,
          truncated: argsParsed.tooLarge,
          omittedLines: 0,
          omittedChars: 0,
          totalLines: null,
        },
      ];
      base.notice = null;
    }
    return base;
  }

  // --- 3. Delete / move file ------------------------------------------------------------
  if (kind === 'file_op') {
    const fallbackTarget = argsObj ? null : extractFallbackFileTarget(input, baseName);
    const isDelete = DELETE_TOOLS.has(baseName);
    if (isDelete) {
      const path =
        firstString(argsObj, PATH_KEYS) ??
        extractHeadStringField(input.args, PATH_KEYS) ??
        fallbackTarget?.path ??
        null;
      if (failed) {
        base.notMadeTitle = refused ? 'File not deleted — refused' : 'File not deleted';
      }
      if (path) {
        base.diffs = [
          {
            file: makeFileAction(path, { canOpen: false }),
            action: 'deleted',
            diff: null,
            hasLineNumbers: false,
            addedCount: 0,
            removedCount: 0,
            note: !failed && input.state === 'done' ? 'File deleted' : null,
            truncated: false,
            omittedLines: 0,
            omittedChars: 0,
            totalLines: null,
          },
        ];
      }
      return base;
    }
    const src =
      firstString(argsObj, MOVE_SRC_KEYS) ??
      extractHeadStringField(input.args, MOVE_SRC_KEYS) ??
      fallbackTarget?.oldPath ??
      null;
    const dest =
      firstString(argsObj, MOVE_DEST_KEYS) ??
      extractHeadStringField(input.args, MOVE_DEST_KEYS) ??
      fallbackTarget?.path ??
      null;
    if (failed) {
      base.notMadeTitle = refused ? 'File not moved — refused' : 'File not moved';
    }
    const target = dest ?? src;
    if (target) {
      base.diffs = [
        {
          file: makeFileAction(target, { oldPath: dest && src && src !== dest ? src : null, canOpen: !failed }),
          action: 'moved',
          diff: null,
          hasLineNumbers: false,
          addedCount: 0,
          removedCount: 0,
          note: !failed && input.state === 'done' && src && dest ? `Moved from ${src}` : null,
          truncated: false,
          omittedLines: 0,
          omittedChars: 0,
          totalLines: null,
        },
      ];
    }
    return base;
  }

  // --- 4. Command steps (`terminal`, `bash`, `shell`, ...) ------------------------------
  if (kind === 'command') {
    const command =
      firstString(argsObj, ['command', 'cmd', 'script', 'code']) ??
      extractHeadStringField(input.args, ['command', 'cmd', 'script']) ??
      (input.summary?.trim() || null);
    base.command = command ? command.slice(0, STEP_OUTPUT_MAX_CHARS) : null;

    const cwd =
      firstString(argsObj, ['workdir', 'cwd', 'directory']) ??
      firstString(resultObj, ['cwd', 'workdir']);
    if (typeof resultObj?.exit_code === 'number') {
      base.meta.push(`exit ${resultObj.exit_code}`);
    }
    if (resultObj?.timed_out === true) base.meta.push('timed out');
    if (cwd) base.meta.push(cwd);

    if (resultParsed.binary) {
      base.output = buildOutputBlock('Output', '', { binary: true, tone: failed ? 'error' : 'normal' });
      return base;
    }

    const parts: string[] = [];
    if (resultObj) {
      for (const key of ['output', 'stdout', 'stderr', 'error', 'result'] as const) {
        const val = resultObj[key];
        if (typeof val === 'string' && val.length > 0) {
          parts.push(key === 'stderr' || key === 'error' ? `[${key}]\n${val}` : val);
        }
      }
    } else if (typeof input.result === 'string' && input.result.length > 0) {
      parts.push(input.result);
    }

    if (parts.length > 0) {
      base.output = buildOutputBlock('Output', parts.join('\n\n'), {
        tone: failed ? 'error' : 'normal',
      });
    }
    return base;
  }

  // --- 5. Read file (`read_file`, `view_file`, ...) -------------------------------------
  if (kind === 'read') {
    const path =
      firstString(argsObj, PATH_KEYS) ??
      extractHeadStringField(input.args, PATH_KEYS) ??
      (input.summary?.trim() || null);
    if (path) {
      base.file = makeFileAction(path);
    }

    const offset = typeof argsObj?.offset === 'number' ? argsObj.offset : typeof argsObj?.start_line === 'number' ? argsObj.start_line : null;
    const limit = typeof argsObj?.limit === 'number' ? argsObj.limit : null;
    const endLine = typeof argsObj?.end_line === 'number' ? argsObj.end_line : null;
    if (offset !== null && endLine !== null) {
      base.meta.push(`lines ${offset}–${endLine}`);
    } else if (offset !== null && limit !== null) {
      base.meta.push(`lines ${offset}–${offset + limit - 1}`);
    } else if (offset !== null) {
      base.meta.push(`from line ${offset}`);
    } else if (limit !== null) {
      base.meta.push(`limit ${limit} lines`);
    }
    if (typeof resultObj?.total_lines === 'number') {
      base.meta.push(`${resultObj.total_lines.toLocaleString('en-US')} lines total`);
    }
    if (resultObj?.truncated === true) base.meta.push('truncated');

    if (resultObj?.is_image === true) {
      const dims = typeof resultObj.dimensions === 'string' ? resultObj.dimensions : null;
      const mime = typeof resultObj.mime_type === 'string' ? resultObj.mime_type : null;
      const desc = ['Image', mime, dims].filter(Boolean).join(' · ');
      base.output = buildOutputBlock('Result', desc);
      return base;
    }
    if (resultObj?.is_binary === true || resultParsed.binary) {
      base.output = buildOutputBlock('Result', '', { binary: true });
      return base;
    }

    const body = extractPlainResultText(input.result, resultObj);
    if (body) {
      base.output = buildOutputBlock('Content', body, { tone: failed ? 'error' : 'normal' });
    }
    return base;
  }

  // --- 6. Search / list (`search_files`, `grep`, `glob`, `web_search`, ...) -------------
  if (kind === 'search') {
    const pattern =
      firstString(argsObj, ['pattern', 'query', 'q', 'regex', 'glob', 'text']) ??
      extractHeadStringField(input.args, ['pattern', 'query', 'glob']);
    const path = firstString(argsObj, ['path', 'dir', 'directory', 'root', 'SearchDirectory']);
    const glob = firstString(argsObj, ['file_glob', 'include', 'filter']);
    const target = firstString(argsObj, ['target', 'output_mode']);

    base.search = { pattern, path, glob, target };

    if (resultParsed.binary) {
      base.output = buildOutputBlock('Results', '', { binary: true });
      return base;
    }

    if (resultObj && !failed) {
      const formatted = formatSearchResultText(resultObj);
      base.meta.push(...formatted.meta);
      if (formatted.text) {
        base.output = buildOutputBlock('Results', formatted.text);
      }
    } else {
      const body = extractPlainResultText(input.result, resultObj);
      if (body) {
        base.output = buildOutputBlock('Results', body, { tone: failed ? 'error' : 'normal' });
      }
    }
    return base;
  }

  // --- 7. Generic / unknown tool fallback -----------------------------------------------
  if (argsObj) {
    const { entries, omitted } = objectToKvEntries(argsObj);
    base.entries = entries;
    if (omitted > 0) {
      base.notice = `${omitted} more ${omitted === 1 ? 'argument' : 'arguments'} not shown — open raw data to see all.`;
    }
  } else if (typeof input.args === 'string' && input.args.trim() && !argsParsed.binary) {
    const capped = takeLinesCapped(input.args.trim(), 12, 1_000);
    base.entries = [{ key: 'input', value: capped.lines.join('\n'), multiline: capped.lines.length > 1 }];
  }

  if (resultParsed.binary) {
    base.output = buildOutputBlock('Result', '', { binary: true, tone: failed ? 'error' : 'normal' });
  } else {
    const body = extractPlainResultText(input.result, resultObj);
    if (body) {
      base.output = buildOutputBlock('Result', body, { tone: failed ? 'error' : 'normal' });
    }
  }

  return base;
}
