/**
 * Progressive preview windowing for large Markdown and source-code artifacts.
 *
 * Small and typical files bypass windowing completely so their rendered DOM stays
 * identical to full rendering. Large files slice on safe structural boundaries
 * (top-level Markdown blocks outside fences/tables/lists, or exact source line ranges)
 * and preserve reference-style link definitions across every Markdown chunk.
 *
 * Plain TypeScript with no Svelte or DOM dependency.
 */
import { locateText, type FileComment } from './fileComments';

/** Markdown files at or below this size render whole in one pass. */
export const MARKDOWN_PROGRESSIVE_MIN_CHARS = 64 * 1024;
/** Target size of the initial Markdown preview slice. */
export const MARKDOWN_INITIAL_CHUNK_CHARS = 36 * 1024;
/** Target size of each additional Markdown chunk appended on scroll or click. */
export const MARKDOWN_NEXT_CHUNK_CHARS = 48 * 1024;
/** Remaining Markdown tail smaller than this is absorbed into the current chunk. */
const MARKDOWN_MIN_TAIL_CHARS = 8 * 1024;
/** Extra scan allowance past the target to avoid splitting a loose list or blockquote. */
const MARKDOWN_PREFERRED_LOOKAHEAD_CHARS = 16 * 1024;

/** Source files at or below this many lines render whole in one pass. */
export const SOURCE_PROGRESSIVE_MIN_LINES = 500;
/** Lines shown initially for large source files. */
export const SOURCE_INITIAL_LINES = 400;
/** Lines added per progressive step for large source files. */
export const SOURCE_NEXT_LINES = 400;

const FENCE_OPEN = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const ATX_HEADING = /^[ ]{0,3}#{1,6}(?:[ \t]|$)/;
const LIST_ITEM = /^[ ]{0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const BLOCKQUOTE = /^[ ]{0,3}>/;
const INDENTED = /^(?: {2,}|\t)/;
const LINK_DEF_HEAD = /^[ ]{0,3}\[([^\]\r\n]{1,1000})\]:[ \t]*(.*)$/;
const LINK_TITLE_ONLY = /^(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\))[ \t]*$/;

export interface SourceLineIndex {
  lineCount: number;
  /** Start character offset of each 0-based line, with `text.length` as final sentinel. */
  starts: Int32Array;
}

export interface MarkdownPreviewPlan {
  totalChars: number;
  firstEnd: number;
  referenceDefs: string;
}

/** Whether a Markdown document is large enough to benefit from progressive preview. */
export function shouldProgressiveMarkdown(text: string): boolean {
  return text.length > MARKDOWN_PROGRESSIVE_MIN_CHARS;
}

function stripTrailingCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

function nextLineEnd(text: string, pos: number): number {
  const nl = text.indexOf('\n', pos);
  return nl < 0 ? text.length : nl + 1;
}

function lineContent(text: string, start: number, end: number): string {
  const raw = end > start && text.charCodeAt(end - 1) === 10 ? text.slice(start, end - 1) : text.slice(start, end);
  return stripTrailingCr(raw);
}

function isBlank(line: string): boolean {
  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charCodeAt(i);
    if (ch !== 32 && ch !== 9) return false;
  }
  return true;
}

/**
 * Advances fenced-code state for one line. Returns true if the line opened, continued, or
 * closed a fenced code block (CommonMark rules: 0-3 leading spaces, >=3 backticks or tildes).
 */
function stepFence(
  line: string,
  fence: { char: string; len: number },
): boolean {
  if (fence.len === 0) {
    const open = FENCE_OPEN.exec(line);
    if (!open) return false;
    const marker = open[1];
    const info = open[2];
    // Backtick info strings cannot contain backticks in CommonMark.
    if (marker[0] === '`' && info.includes('`')) return false;
    fence.char = marker[0];
    fence.len = marker.length;
    return true;
  }
  // Closing fence: 0-3 spaces, at least `fence.len` copies of `fence.char`, optional trailing spaces.
  let spaces = 0;
  while (spaces < line.length && spaces < 4 && line.charCodeAt(spaces) === 32) spaces += 1;
  if (spaces <= 3) {
    let count = 0;
    while (spaces + count < line.length && line[spaces + count] === fence.char) count += 1;
    if (count >= fence.len && isBlank(line.slice(spaces + count))) {
      fence.char = '';
      fence.len = 0;
      return true;
    }
  }
  return true;
}

function isValidLinkDestAndTitle(rest: string): boolean {
  const trimmed = rest.trim();
  if (!trimmed) return false;
  let afterDest = '';
  if (trimmed.startsWith('<')) {
    const close = trimmed.indexOf('>');
    if (close < 0) return false;
    afterDest = trimmed.slice(close + 1).trim();
  } else {
    let i = 0;
    while (i < trimmed.length && trimmed.charCodeAt(i) > 32) i += 1;
    afterDest = trimmed.slice(i).trim();
  }
  return afterDest === '' || LINK_TITLE_ONLY.test(afterDest);
}

function normalizeLinkLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Extracts top-level CommonMark reference-style link definitions outside fenced code blocks.
 * First definition per normalized label wins. Returns `''` when none exist (fast-pathed).
 */
export function extractMarkdownLinkDefinitions(text: string): string {
  if (text.indexOf(']:') < 0) return '';
  const fence = { char: '', len: 0 };
  const seen = new Set<string>();
  const defs: string[] = [];
  let pos = 0;
  let prevCanStartDef = true;

  while (pos < text.length) {
    const end = nextLineEnd(text, pos);
    const line = lineContent(text, pos, end);
    if (stepFence(line, fence)) {
      prevCanStartDef = fence.len === 0;
      pos = end;
      continue;
    }
    if (isBlank(line)) {
      prevCanStartDef = true;
      pos = end;
      continue;
    }
    if (prevCanStartDef) {
      const match = LINK_DEF_HEAD.exec(line);
      if (match) {
        const label = normalizeLinkLabel(match[1]);
        const rest = match[2].trim();
        let consumedEnd = end;
        let defText = '';
        if (rest && isValidLinkDestAndTitle(rest)) {
          defText = line;
          // Optional title on the following line when not already present on the first line.
          const hasInlineTitle =
            (rest.startsWith('<') && rest.indexOf('>') >= 0 && rest.slice(rest.indexOf('>') + 1).trim() !== '') ||
            (!rest.startsWith('<') && /\s/.test(rest));
          if (!hasInlineTitle && end < text.length) {
            const nextEnd = nextLineEnd(text, end);
            const nextLine = lineContent(text, end, nextEnd).trim();
            if (nextLine && LINK_TITLE_ONLY.test(nextLine)) {
              defText = `${line}\n${lineContent(text, end, nextEnd)}`;
              consumedEnd = nextEnd;
            }
          }
        } else if (!rest && end < text.length) {
          // Multi-line definition: destination on the next line.
          const destEnd = nextLineEnd(text, end);
          const destLine = lineContent(text, end, destEnd);
          if (destLine.trim() && isValidLinkDestAndTitle(destLine)) {
            defText = `${line}\n${destLine}`;
            consumedEnd = destEnd;
            const destTrim = destLine.trim();
            const hasInlineTitle =
              (destTrim.startsWith('<') && destTrim.indexOf('>') >= 0 && destTrim.slice(destTrim.indexOf('>') + 1).trim() !== '') ||
              (!destTrim.startsWith('<') && /\s/.test(destTrim));
            if (!hasInlineTitle && destEnd < text.length) {
              const titleEnd = nextLineEnd(text, destEnd);
              const titleLine = lineContent(text, destEnd, titleEnd).trim();
              if (titleLine && LINK_TITLE_ONLY.test(titleLine)) {
                defText = `${defText}\n${lineContent(text, destEnd, titleEnd)}`;
                consumedEnd = titleEnd;
              }
            }
          }
        }
        if (defText && label) {
          if (!seen.has(label)) {
            seen.add(label);
            defs.push(defText);
          }
          pos = consumedEnd;
          prevCanStartDef = true;
          continue;
        }
      }
    }
    prevCanStartDef = ATX_HEADING.test(line);
    pos = end;
  }
  return defs.join('\n');
}

/** Appends document link definitions to a partial Markdown slice without adding visible output. */
export function withMarkdownLinkDefinitions(slice: string, referenceDefs: string): string {
  if (!referenceDefs) return slice;
  const sep = slice.endsWith('\n\n') ? '' : slice.endsWith('\n') ? '\n' : '\n\n';
  return `${slice}${sep}${referenceDefs}\n`;
}

/**
 * Finds a safe block-aligned end offset for a Markdown slice starting at `from`.
 * Never splits inside a fenced code block, table, Setext heading, or indented continuation.
 */
export function findMarkdownSliceEnd(text: string, from: number, targetChars: number): number {
  if (from >= text.length) return text.length;
  const targetPos = from + targetChars;
  if (targetPos >= text.length - MARKDOWN_MIN_TAIL_CHARS) return text.length;

  const maxPreferredPos = targetPos + MARKDOWN_PREFERRED_LOOKAHEAD_CHARS;
  const fence = { char: '', len: 0 };
  let pos = from;
  let fallbackCut = -1;
  let prevLineWasPipe = false;

  while (pos < text.length) {
    const end = nextLineEnd(text, pos);
    const line = lineContent(text, pos, end);
    if (stepFence(line, fence)) {
      prevLineWasPipe = false;
      pos = end;
      continue;
    }
    if (isBlank(line)) {
      prevLineWasPipe = false;
      // Advance past any consecutive blank lines to inspect what starts the next block.
      let afterBlanks = end;
      while (afterBlanks < text.length) {
        const peekEnd = nextLineEnd(text, afterBlanks);
        if (!isBlank(lineContent(text, afterBlanks, peekEnd))) break;
        afterBlanks = peekEnd;
      }
      if (afterBlanks >= text.length) return text.length;
      if (afterBlanks >= targetPos) {
        const nextEnd = nextLineEnd(text, afterBlanks);
        const nextLine = lineContent(text, afterBlanks, nextEnd);
        const indented = INDENTED.test(nextLine);
        if (!indented) {
          const continuesComposite = LIST_ITEM.test(nextLine) || BLOCKQUOTE.test(nextLine);
          if (!continuesComposite) {
            return text.length - afterBlanks <= MARKDOWN_MIN_TAIL_CHARS ? text.length : afterBlanks;
          }
          if (fallbackCut < 0) fallbackCut = afterBlanks;
        }
      }
      pos = afterBlanks;
      continue;
    }

    // If a huge document has no blank lines at all, allow splitting right before a top-level heading.
    if (pos >= targetPos && !prevLineWasPipe && ATX_HEADING.test(line)) {
      return text.length - pos <= MARKDOWN_MIN_TAIL_CHARS ? text.length : pos;
    }
    if (fallbackCut >= 0 && pos >= maxPreferredPos) {
      return text.length - fallbackCut <= MARKDOWN_MIN_TAIL_CHARS ? text.length : fallbackCut;
    }

    prevLineWasPipe = line.includes('|');
    pos = end;
  }

  if (fallbackCut >= 0) {
    return text.length - fallbackCut <= MARKDOWN_MIN_TAIL_CHARS ? text.length : fallbackCut;
  }
  return text.length;
}

/** Builds a progressive preview plan for a Markdown artifact, or null when small enough to render whole. */
export function planMarkdownPreview(text: string): MarkdownPreviewPlan | null {
  if (!shouldProgressiveMarkdown(text)) return null;
  const firstEnd = findMarkdownSliceEnd(text, 0, MARKDOWN_INITIAL_CHUNK_CHARS);
  if (firstEnd >= text.length) return null;
  return {
    totalChars: text.length,
    firstEnd,
    referenceDefs: extractMarkdownLinkDefinitions(text),
  };
}

/**
 * Builds a compact O(1)-slice line start index for normalized (`\n`) source text.
 * Matches `countLines`: a trailing newline does not add an extra empty line.
 */
export function buildSourceLineIndex(text: string): SourceLineIndex {
  if (!text) return { lineCount: 1, starts: new Int32Array([0, 0]) };
  const offsets: number[] = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10 && i + 1 < text.length) {
      offsets.push(i + 1);
    }
  }
  const lineCount = offsets.length;
  const starts = new Int32Array(lineCount + 1);
  for (let i = 0; i < lineCount; i += 1) starts[i] = offsets[i];
  starts[lineCount] = text.length;
  return { lineCount, starts };
}

/** Extracts `[startLine, endLine)` (0-based) verbatim, preserving exact line breaks. */
export function sliceSourceLines(
  text: string,
  index: SourceLineIndex,
  startLine: number,
  endLine: number,
): string {
  const from = Math.max(0, Math.min(startLine, index.lineCount));
  const to = Math.max(from, Math.min(endLine, index.lineCount));
  return text.slice(index.starts[from], index.starts[to]);
}

/** Builds `startLine\nstartLine+1\n...` for `lineCount` consecutive 1-based lines. */
export function buildSourceGutter(startLine: number, lineCount: number): string {
  if (lineCount <= 0) return '';
  const parts = new Array<string>(lineCount);
  for (let i = 0; i < lineCount; i += 1) parts[i] = String(startLine + i);
  return parts.join('\n');
}

/** Whether a keydown event invokes browser find-in-page (`Ctrl/Cmd+F` or `F3`). */
export function isFindShortcut(event: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): boolean {
  if (event.key === 'F3') return !event.altKey;
  return (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f';
}

/**
 * Returns true when any active text comment cannot be located within the currently rendered
 * text slice, meaning the full artifact must be rendered so no comment is missed.
 */
export function commentsNeedExpansion(comments: readonly FileComment[], renderedText: string): boolean {
  if (comments.length === 0) return false;
  for (const comment of comments) {
    if (comment.anchor.kind !== 'text') continue;
    if (!locateText(renderedText, comment.anchor)) return true;
  }
  return false;
}

/**
 * Fast pre-render check for Markdown comments: if any comment anchor starts beyond the raw
 * slice end (an upper bound on rendered text length), bypass progressive mode immediately.
 */
export function commentsExceedRawMarkdownSlice(comments: readonly FileComment[], sliceEnd: number): boolean {
  if (comments.length === 0) return false;
  for (const comment of comments) {
    if (comment.anchor.kind !== 'text') continue;
    if (comment.anchor.start + comment.anchor.quote.length > sliceEnd) return true;
  }
  return false;
}
