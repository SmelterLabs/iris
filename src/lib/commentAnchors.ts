/**
 * Comments in the text on screen: which words are selected, where commented words are, and
 * where the comment goes. Works on the DOM of a rendered document or a source view.
 */
import { ANCHOR_CONTEXT_CHARS, type TextAnchor } from './fileComments';

const CARD = '[data-comment-card]';
const MARK = 'mark[data-comment-mark]';
/** Controls and media: their text changes on its own (Copy, a picture that loads). */
const SKIPPED_TAGS = new Set(['button', 'svg', 'style', 'script']);
const SKIPPED_CLASSES = [
  'iris-code-header',
  'iris-media-slot',
  'iris-media-block',
  'iris-artifact-diagram',
  'iris-artifact-diagram-note',
];
const BLOCK = 'p, li, td, th, h1, h2, h3, h4, h5, h6, pre, blockquote';
const BLOCK_TAGS = new Set(['p', 'li', 'td', 'th', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'blockquote']);

interface TextSpan {
  node: Text;
  start: number;
  end: number;
}

export interface TextIndex {
  text: string;
  nodes: TextSpan[];
  /** Sub-spans for slots split by `markText` or `placeAfterLine`, so one index serves all comments. */
  splits?: Map<number, TextSpan[]>;
}

function skipped(element: Element): boolean {
  if (SKIPPED_TAGS.has(element.localName) || element.hasAttribute('data-comment-card')) return true;
  const cls = element.className;
  if (typeof cls !== 'string' || !cls.includes('iris-')) return false;
  const classes = element.classList;
  for (let i = 0; i < SKIPPED_CLASSES.length; i += 1) {
    if (classes.contains(SKIPPED_CLASSES[i])) return true;
  }
  // Drawn as a diagram a moment later.
  return classes.contains('iris-code-block') && element.querySelector('code.language-mermaid') !== null;
}

/** The readable text under `root`, with a line break between blocks that touch (table cells). */
export function indexText(root: HTMLElement): TextIndex {
  const nodes: TextSpan[] = [];
  const parts: string[] = [];
  let length = 0;
  let last = '';
  let lastBlock: Element | null = null;
  const blockStack: (Element | null)[] = [root.closest(BLOCK)];
  let cur: Node | null = root.firstChild;
  while (cur) {
    if (cur.nodeType === Node.TEXT_NODE) {
      const data = (cur as Text).data;
      if (data) {
        const block = blockStack[blockStack.length - 1];
        if (last && block !== lastBlock && !/\s$/.test(last) && !/^\s/.test(data)) {
          parts.push('\n');
          length += 1;
        }
        const start = length;
        length += data.length;
        nodes.push({ node: cur as Text, start, end: length });
        parts.push(data);
        last = data;
        lastBlock = block;
      }
    } else if (cur.nodeType === Node.ELEMENT_NODE) {
      const el = cur as Element;
      if (!skipped(el) && el.firstChild) {
        blockStack.push(BLOCK_TAGS.has(el.localName) ? el : blockStack[blockStack.length - 1]);
        cur = el.firstChild;
        continue;
      }
    }
    let next: Node | null = null;
    while (cur && cur !== root) {
      next = cur.nextSibling;
      if (next) break;
      cur = cur.parentNode;
      if (cur && cur !== root) blockStack.pop();
    }
    cur = next;
  }
  return { text: parts.join(''), nodes };
}

/** The selected words of the text under `root`, or null when nothing in it is selected. */
export function selectedText(root: HTMLElement, selection: Selection | null): TextAnchor | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const from = selection.anchorNode;
  if (!from || !root.contains(from)) return null;
  const within = from instanceof Element ? from : from.parentElement;
  if (within?.closest(CARD)) return null;
  const range = selection.getRangeAt(0);
  const { text, nodes } = indexText(root);
  let start = -1;
  let end = -1;
  for (const { node, start: at } of nodes) {
    if (!range.intersectsNode(node)) continue;
    const first = node === range.startContainer ? range.startOffset : 0;
    const last = node === range.endContainer ? range.endOffset : node.data.length;
    if (first >= last) continue;
    if (start < 0) start = at + first;
    end = at + last;
  }
  if (start < 0) return null;
  while (start < end && /\s/.test(text[start])) start += 1;
  while (end > start && /\s/.test(text[end - 1])) end -= 1;
  if (start === end) return null;
  return {
    kind: 'text',
    quote: text.slice(start, end),
    start,
    before: text.slice(Math.max(0, start - ANCHOR_CONTEXT_CHARS), start),
    after: text.slice(end, end + ANCHOR_CONTEXT_CHARS),
  };
}

function mergeAdjacentText(first: Node | null, last: Node | null): void {
  let cur = first;
  while (cur) {
    const next = cur.nextSibling;
    if (cur.nodeType === Node.TEXT_NODE && next?.nodeType === Node.TEXT_NODE) {
      (cur as Text).appendData((next as Text).data);
      next.remove();
      if (next === last) break;
      continue;
    }
    if (cur === last) break;
    cur = next;
  }
}

/** Take the highlights and the comments out again, leaving the text as it was rendered. */
export function clearCommentMarks(root: HTMLElement): void {
  const cards = root.querySelectorAll(CARD);
  const marks = root.querySelectorAll(MARK);
  if (cards.length === 0 && marks.length === 0) return;
  for (const card of cards) {
    const prev = card.previousSibling;
    const next = card.nextSibling;
    card.remove();
    if (prev?.nodeType === Node.TEXT_NODE && next?.nodeType === Node.TEXT_NODE) {
      (prev as Text).appendData((next as Text).data);
      next.remove();
    }
  }
  for (const mark of marks) {
    if (!mark.parentNode) continue;
    const prev = mark.previousSibling;
    const next = mark.nextSibling;
    const firstChild = mark.firstChild;
    const lastChild = mark.lastChild;
    mark.replaceWith(...mark.childNodes);
    mergeAdjacentText(prev ?? firstChild, next ?? lastChild);
  }
}

/** Highlight a stretch of the text. Returns the last piece, or null when there is none. */
export function markText(
  root: HTMLElement,
  start: number,
  end: number,
  index: TextIndex = indexText(root),
): HTMLElement | null {
  const { nodes } = index;
  if (nodes.length === 0 || start >= end) return null;
  let lo = 0;
  let hi = nodes.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (nodes[mid].end <= start) lo = mid + 1;
    else hi = mid;
  }
  let last: HTMLElement | null = null;
  for (let i = lo; i < nodes.length && nodes[i].start < end; i += 1) {
    const current = index.splits?.get(i) ?? [nodes[i]];
    let next: TextSpan[] | null = null;
    for (let j = 0; j < current.length; j += 1) {
      const span = current[j];
      const { node, start: at } = span;
      const from = Math.max(0, start - at);
      const to = Math.min(node.data.length, end - at);
      if (from >= to || !node.data.slice(from, to).trim()) {
        if (next) next.push(span);
        continue;
      }
      const splitsBefore = from > 0;
      const piece = splitsBefore ? node.splitText(from) : node;
      const splitsAfter = to - from < piece.data.length;
      const after = splitsAfter ? piece.splitText(to - from) : null;
      const mark = document.createElement('mark');
      mark.dataset.commentMark = '';
      mark.className = 'iris-comment-mark';
      piece.replaceWith(mark);
      mark.append(piece);
      last = mark;
      if (splitsBefore || splitsAfter) {
        if (!next) next = current.slice(0, j);
        if (splitsBefore) next.push({ node, start: at, end: at + from });
        next.push({ node: piece, start: at + from, end: at + to });
        if (after) next.push({ node: after, start: at + to, end: span.end });
      } else if (next) {
        next.push(span);
      }
    }
    if (next) (index.splits ??= new Map()).set(i, next);
  }
  return last;
}

const isCard = (node: Node | null) => node instanceof Element && node.matches(CARD);

function insertAfter(node: Node, card: HTMLElement): void {
  let last = node;
  while (isCard(last.nextSibling)) last = last.nextSibling!;
  last.parentNode!.insertBefore(card, last.nextSibling);
}

/** Put a comment under the paragraph, list item, table or code block that holds `node`. */
export function placeAfterBlock(root: HTMLElement, node: Node, card: HTMLElement): void {
  let spot = node;
  for (let up: Node | null = node; up && up !== root; up = up.parentNode) {
    if (up instanceof Element && up.matches('table, pre')) spot = up;
  }
  while (spot.parentNode !== root && !(spot.parentNode as Element).matches('li, blockquote')) {
    spot = spot.parentNode!;
  }
  // The words of a list item can go on after a link or bold text.
  const startsBlock = (next: Node) =>
    next instanceof Element && next.matches('ul, ol, p, pre, div, table, blockquote');
  if (spot.parentNode !== root && !startsBlock(spot)) {
    while (spot.nextSibling && !startsBlock(spot.nextSibling)) spot = spot.nextSibling;
  }
  insertAfter(spot, card);
}

/** Put a comment under the source line that ends the stretch. Returns that line's number. */
export function placeAfterLine(
  root: HTMLElement,
  end: number,
  card: HTMLElement,
  index: TextIndex = indexText(root),
): number {
  const { text, nodes } = index;
  const lineEnd = text.indexOf('\n', end);
  let line = 1;
  for (let at = text.indexOf('\n'); at >= 0 && at < end; at = text.indexOf('\n', at + 1)) {
    line += 1;
  }
  if (lineEnd < 0 || nodes.length === 0 || nodes[0].start > lineEnd) {
    root.append(card);
    return line;
  }
  let lo = 0;
  let hi = nodes.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (nodes[mid].start <= lineEnd) lo = mid;
    else hi = mid - 1;
  }
  const current = index.splits?.get(lo) ?? [nodes[lo]];
  let j = current.length - 1;
  while (j > 0 && current[j].start > lineEnd) j -= 1;
  const holder = current[j];
  const cut = lineEnd - holder.start + 1;
  if (cut < holder.node.data.length) {
    const after = holder.node.splitText(cut);
    const next = current.slice();
    const splitAt = holder.start + cut;
    next.splice(
      j,
      1,
      { node: holder.node, start: holder.start, end: splitAt },
      { node: after, start: splitAt, end: holder.end },
    );
    (index.splits ??= new Map()).set(lo, next);
  }
  insertAfter(holder.node, card);
  return line;
}
