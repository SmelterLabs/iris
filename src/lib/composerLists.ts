/**
 * List continuation for the chat composer: what a new line does while the caret is in a
 * Markdown list item.
 *
 * `continueList` and `minimalEdit` are pure text functions. `continueListInTextarea` is the
 * only part that touches the DOM; it applies the result as one native edit so the text box
 * keeps its undo history.
 */

export interface ListContinuation {
  /** The whole text after the new line was inserted. */
  text: string;
  /** Where the caret belongs in `text`. */
  caret: number;
}

/** One replacement that turns a text into another: `[start, end)` becomes `insert`. */
export interface TextEdit {
  start: number;
  end: number;
  insert: string;
}

/** Indentation, a number of up to nine digits, `.` or `)`, one space. */
const NUMBERED_ITEM = /^([ \t]*)(\d{1,9})([.)]) /;
/** Indentation, `-`, `*` or `+`, one space, and optionally a task checkbox with its space. */
const BULLET_ITEM = /^([ \t]*)([-*+]) (\[[ xX]\] )?/;
const FENCE = /^[ \t]*(`{3,}|~{3,})(.*)$/;

interface ListMarker {
  indent: string;
  /** Length of indentation plus marker, where the item's own text starts. */
  length: number;
  /** The marker the next item gets, without indentation. */
  next: string;
  /** Set for numbered items only. */
  number?: number;
  delimiter?: string;
}

function parseMarker(line: string): ListMarker | null {
  const numbered = NUMBERED_ITEM.exec(line);
  if (numbered) {
    const [whole, indent, digits, delimiter] = numbered;
    const number = Number(digits);
    return { indent, length: whole.length, next: `${number + 1}${delimiter} `, number, delimiter };
  }
  const bullet = BULLET_ITEM.exec(line);
  if (bullet) {
    const [whole, indent, char, checkbox] = bullet;
    return { indent, length: whole.length, next: `${char} ${checkbox ? '[ ] ' : ''}` };
  }
  return null;
}

/** Whether the line that starts after `lines` sits inside an open fenced code block. */
function endsInsideFence(lines: readonly string[]): boolean {
  let open: { char: string; length: number } | null = null;
  for (const line of lines) {
    const fence = FENCE.exec(line);
    if (!fence) continue;
    const [, run, rest] = fence;
    if (!open) {
      open = { char: run[0], length: run.length };
    } else if (run[0] === open.char && run.length >= open.length && rest.trim() === '') {
      open = null;
    }
  }
  return open !== null;
}

/**
 * Renumber the items that follow a newly inserted numbered item.
 *
 * Only the contiguous block is touched: items at the same indentation with the same
 * delimiter whose numbers carried on from the item the caret was in. Deeper-indented lines
 * (nested items, wrapped text) are passed over; a blank line, a shallower line or a number
 * that does not follow on ends the block.
 */
function renumberFollowing(lines: string[], marker: ListMarker, inserted: number): void {
  let expected = inserted;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') return;
    const item = NUMBERED_ITEM.exec(line);
    if (item && item[1] === marker.indent) {
      if (item[3] !== marker.delimiter || Number(item[2]) !== expected) return;
      expected += 1;
      lines[i] = `${item[1]}${expected}${item[3]} ${line.slice(item[0].length)}`;
      continue;
    }
    const indent = /^[ \t]*/.exec(line)![0];
    if (indent.length <= marker.indent.length || !indent.startsWith(marker.indent)) return;
  }
}

/**
 * What inserting a new line does when the caret is in a list item.
 *
 * Returns `null` when no list handling applies (not a list line, caret inside the marker,
 * inside a fenced code block); the caller then lets the text box insert its plain new line.
 * A selection is replaced, as a plain new line would replace it.
 */
export function continueList(
  text: string,
  selectionStart: number,
  selectionEnd: number = selectionStart,
): ListContinuation | null {
  const start = Math.max(0, Math.min(selectionStart, selectionEnd, text.length));
  const end = Math.min(text.length, Math.max(selectionStart, selectionEnd));
  const before = text.slice(0, start);
  const after = text.slice(end);

  const lineStart = before.lastIndexOf('\n') + 1;
  const nextBreak = after.indexOf('\n');
  const head = before.slice(lineStart);
  const tail = nextBreak === -1 ? after : after.slice(0, nextBreak);
  const rest = nextBreak === -1 ? '' : after.slice(nextBreak);

  const marker = parseMarker(head + tail);
  if (!marker || head.length < marker.length) return null;
  const linesBefore = lineStart === 0 ? [] : before.slice(0, lineStart - 1).split('\n');
  if (endsInsideFence(linesBefore)) return null;

  // An item with no text of its own: the new line ends the list instead of extending it.
  if ((head + tail).slice(marker.length).trim() === '') {
    return { text: before.slice(0, lineStart) + rest, caret: lineStart };
  }

  const newItem = `${marker.indent}${marker.next}`;
  let following = rest;
  if (marker.number !== undefined && rest !== '') {
    const lines = rest.slice(1).split('\n');
    renumberFollowing(lines, marker, marker.number + 1);
    following = `\n${lines.join('\n')}`;
  }
  const caret = before.length + 1 + newItem.length;
  return { text: `${before}\n${newItem}${tail.replace(/^[ \t]+/, '')}${following}`, caret };
}

/** The smallest single replacement that turns `before` into `after`. */
export function minimalEdit(before: string, after: string): TextEdit {
  const shortest = Math.min(before.length, after.length);
  let start = 0;
  while (start < shortest && before[start] === after[start]) start += 1;
  let same = 0;
  while (
    same < shortest - start &&
    before[before.length - 1 - same] === after[after.length - 1 - same]
  ) {
    same += 1;
  }
  return { start, end: before.length - same, insert: after.slice(start, after.length - same) };
}

/**
 * Apply `continueList` to a text box at its current selection. Returns `false`, leaving the
 * text box untouched, when no list handling applies.
 *
 * The change is made as one edit through the editing commands of the web view, which fire
 * the usual `input` event and put a single step on the text box's own undo stack. Where the
 * commands are unavailable the text is replaced directly and `input` is dispatched by hand.
 */
export function continueListInTextarea(el: HTMLTextAreaElement): boolean {
  const result = continueList(el.value, el.selectionStart, el.selectionEnd);
  if (!result) return false;
  const edit = minimalEdit(el.value, result.text);
  const scrollTop = el.scrollTop;

  el.focus();
  el.setSelectionRange(edit.start, edit.end);
  const doc = el.ownerDocument;
  if (typeof doc.execCommand === 'function') {
    if (edit.insert !== '') doc.execCommand('insertText', false, edit.insert);
    else if (edit.end > edit.start) doc.execCommand('delete');
  }
  if (el.value !== result.text) {
    el.setRangeText(edit.insert, edit.start, edit.end, 'end');
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  el.setSelectionRange(result.caret, result.caret);
  // Replacing a run of numbers can temporarily shrink the draft and clamp its scroll
  // position. Restore the viewport before the composer reveals the final caret.
  if (el.scrollTop !== scrollTop) el.scrollTop = scrollTop;
  return true;
}
