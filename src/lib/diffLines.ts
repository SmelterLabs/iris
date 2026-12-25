/**
 * A file's unified diff as lines with the file's own line numbers, without git's header.
 */
import type { LineAnchor } from './fileComments';

export interface DiffRow {
  /** `gap` stands between two stretches of the file, `note` is git's word on a missing line end. */
  kind: 'same' | 'added' | 'removed' | 'gap' | 'note';
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface ParsedDiff {
  rows: DiffRow[];
  /** What the hidden header says beyond the file's name: `new file`, `renamed from …`. */
  note: string;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

function headerNote(header: readonly string[]): string {
  const notes: string[] = [];
  for (const line of header) {
    if (line.startsWith('new file mode')) notes.push('new file');
    else if (line.startsWith('deleted file mode')) notes.push('deleted file');
    else if (line.startsWith('rename from ')) notes.push(`renamed from ${line.slice(12)}`);
    else if (line.startsWith('copy from ')) notes.push(`copied from ${line.slice(10)}`);
    else if (line.startsWith('new mode ')) notes.push('file mode changed');
  }
  return notes.join(' · ');
}

/**
 * The lines of a diff of one file. Null for anything else (no changed lines, several files, a
 * merge conflict's combined diff): that is shown as it was written.
 */
export function parseFileDiff(diff: string): ParsedDiff | null {
  const lines = diff.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const rows: DiffRow[] = [];
  const header: string[] = [];
  let oldLine = 0;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;
  let hunks = 0;
  for (const line of lines) {
    const hunk = HUNK.exec(line);
    if (hunk) {
      if (hunks > 0) rows.push({ kind: 'gap', oldLine: null, newLine: null, text: hunk[5] });
      hunks += 1;
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[3]);
      oldLeft = Number(hunk[2] ?? 1);
      newLeft = Number(hunk[4] ?? 1);
    } else if (hunks > 0 && line.startsWith('\\')) {
      rows.push({ kind: 'note', oldLine: null, newLine: null, text: 'No line break at the end of the file' });
    } else if (newLeft > 0 && line.startsWith('+')) {
      rows.push({ kind: 'added', oldLine: null, newLine: newLine++, text: line.slice(1) });
      newLeft -= 1;
    } else if (oldLeft > 0 && line.startsWith('-')) {
      rows.push({ kind: 'removed', oldLine: oldLine++, newLine: null, text: line.slice(1) });
      oldLeft -= 1;
    } else if (oldLeft > 0 && newLeft > 0 && (line.startsWith(' ') || line === '')) {
      rows.push({ kind: 'same', oldLine: oldLine++, newLine: newLine++, text: line.slice(1) });
      oldLeft -= 1;
      newLeft -= 1;
    } else if (hunks === 0) {
      header.push(line);
    } else {
      return null;
    }
  }
  return hunks > 0 ? { rows, note: headerNote(header) } : null;
}

/** The place of a comment on a row, or null for a row that is not a line of the file. */
export function rowAnchor(row: DiffRow): LineAnchor | null {
  if (row.newLine !== null) return { kind: 'line', side: 'new', line: row.newLine, quote: row.text };
  if (row.oldLine !== null) return { kind: 'line', side: 'old', line: row.oldLine, quote: row.text };
  return null;
}

/** The row a commented line is now, or -1. A line that moved is found by its text. */
export function locateLine(rows: readonly DiffRow[], anchor: LineAnchor): number {
  let best = -1;
  let distance = Infinity;
  rows.forEach((row, index) => {
    const line = anchor.side === 'new' ? row.newLine : row.oldLine;
    if (line === null || row.text !== anchor.quote) return;
    const moved = Math.abs(line - anchor.line);
    if (moved > 0 && !anchor.quote.trim()) return;
    if (moved < distance) {
      best = index;
      distance = moved;
    }
  });
  return best;
}
