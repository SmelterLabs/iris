/**
 * Comments in the text on screen: which words are selected, where commented words are, and
 * where the comment goes. Works on the DOM of a rendered document or a source view.
 */
import { ANCHOR_CONTEXT_CHARS, type TextAnchor } from './fileComments';

const CARD = '[data-comment-card]';
const MARK = 'mark[data-comment-mark]';
/** Controls and media: their text changes on its own (Copy, a picture that loads). */
const SKIPPED = [
  CARD, 'button', 'svg', 'style', 'script', '.iris-code-header', '.iris-media-slot',
  '.iris-media-block', '.iris-artifact-diagram', '.iris-artifact-diagram-note',
].join(', ');
const BLOCK = 'p, li, td, th, h1, h2, h3, h4, h5, h6, pre, blockquote';

interface TextIndex {
  text: string;
  nodes: { node: Text; start: number }[];
}

function skipped(element: Element): boolean {
  if (element.matches(SKIPPED)) return true;
  // Drawn as a diagram a moment later.
  return (
    element.classList.contains('iris-code-block') &&
    element.querySelector('code.language-mermaid') !== null
  );
}

/** The readable text under `root`, with a line break between blocks that touch (table cells). */
export function indexText(root: HTMLElement): TextIndex {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      return skipped(node as Element) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
    },
  });
  const nodes: TextIndex['nodes'] = [];
  const parts: string[] = [];
  let length = 0;
  let last = '';
  let lastBlock: Element | null = null;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (!node.data) continue;
    const block = node.parentElement?.closest(BLOCK) ?? null;
    if (last && block !== lastBlock && !/\s$/.test(last) && !/^\s/.test(node.data)) {
      parts.push('\n');
      length += 1;
    }
    nodes.push({ node, start: length });
    parts.push(node.data);
    length += node.data.length;
    last = node.data;
    lastBlock = block;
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

/** Take the highlights and the comments out again, leaving the text as it was rendered. */
export function clearCommentMarks(root: HTMLElement): void {
  for (const card of root.querySelectorAll(CARD)) card.remove();
  for (const mark of root.querySelectorAll(MARK)) mark.replaceWith(...mark.childNodes);
  root.normalize();
}

/** Highlight a stretch of the text. Returns the last piece, or null when there is none. */
export function markText(root: HTMLElement, start: number, end: number): HTMLElement | null {
  let last: HTMLElement | null = null;
  for (const { node, start: at } of indexText(root).nodes) {
    const from = Math.max(0, start - at);
    const to = Math.min(node.data.length, end - at);
    if (from >= to || !node.data.slice(from, to).trim()) continue;
    const piece = from > 0 ? node.splitText(from) : node;
    if (to - from < piece.data.length) piece.splitText(to - from);
    const mark = document.createElement('mark');
    mark.dataset.commentMark = '';
    mark.className = 'iris-comment-mark';
    piece.replaceWith(mark);
    mark.append(piece);
    last = mark;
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
export function placeAfterLine(root: HTMLElement, end: number, card: HTMLElement): number {
  const { text, nodes } = indexText(root);
  const lineEnd = text.indexOf('\n', end);
  const line = text.slice(0, end).split('\n').length;
  const holder = nodes.filter(({ start }) => start <= lineEnd).at(-1);
  if (lineEnd < 0 || !holder) {
    root.append(card);
    return line;
  }
  const cut = lineEnd - holder.start + 1;
  if (cut < holder.node.data.length) holder.node.splitText(cut);
  insertAfter(holder.node, card);
  return line;
}
