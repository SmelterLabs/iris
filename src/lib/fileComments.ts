/**
 * Comments a person writes on a document or a code change in the Artifacts tab, and the
 * message they become. Plain TypeScript with no Svelte or DOM dependency; the open comments
 * are kept by `fileCommentStore.svelte.ts`.
 */

/** Words of a rendered document or a source file. Offsets count the text on screen. */
export interface TextAnchor {
  kind: 'text';
  quote: string;
  start: number;
  /** The text around the words, to find them again in a changed file. */
  before: string;
  after: string;
}

/** One line of a change, by its number in the old or the new version of the file. */
export interface LineAnchor {
  kind: 'line';
  side: 'old' | 'new';
  line: number;
  quote: string;
}

export type CommentAnchor = TextAnchor | LineAnchor;

export interface FileComment {
  id: string;
  anchor: CommentAnchor;
  /** The saved text; empty while a new comment is still being written. */
  body: string;
  /** The text being typed, or null when the comment is not being edited. */
  draft: string | null;
  /** `contentVersion` of the text the comment was written on. */
  version: string;
}

/** Text kept on each side of commented words. */
export const ANCHOR_CONTEXT_CHARS = 32;
/** Longer quotes are shortened in the middle: they only have to say which words are meant. */
export const MAX_QUOTE_CHARS = 300;

/** A short mark of a file's text, to tell whether it changed. Not for security. */
export function contentVersion(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  }
  return `${text.length}:${(hash >>> 0).toString(36)}`;
}

/** Whether a comment has words that would go into a message. */
export function commentText(comment: Pick<FileComment, 'body' | 'draft'>): string {
  return comment.draft?.trim() || comment.body;
}

function sharedEnd(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n += 1;
  return n;
}

function sharedStart(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n += 1;
  return n;
}

/**
 * Where commented words are in a text now, or null when they are gone. Words that occur more
 * than once are told apart by the text around them, then by how far they moved.
 */
export function locateText(text: string, anchor: TextAnchor): { start: number; end: number } | null {
  const { quote, before, after, start } = anchor;
  if (!quote) return null;
  let best: { at: number; score: number } | null = null;
  let count = 0;
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) {
    count += 1;
    const end = at + quote.length;
    const score =
      sharedEnd(text.slice(Math.max(0, at - before.length), at), before) +
      sharedStart(text.slice(end, end + after.length), after);
    const closer = best && Math.abs(at - start) < Math.abs(best.at - start);
    if (!best || score > best.score || (score === best.score && closer)) best = { at, score };
  }
  if (!best) return null;
  const known = Math.min(8, before.length + after.length);
  if (count > 1 && best.score < known) return null;
  return { start: best.at, end: best.at + quote.length };
}

const NUMBER_WORDS = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];

export function commentCountLabel(count: number): string {
  return `${count} ${count === 1 ? 'comment' : 'comments'}`;
}

function shortQuote(quote: string): string {
  const text = quote.replace(/\s+/g, ' ').trim();
  if (text.length <= MAX_QUOTE_CHARS) return text;
  const half = Math.floor((MAX_QUOTE_CHARS - 3) / 2);
  return `${text.slice(0, half).trimEnd()} … ${text.slice(-half).trimStart()}`;
}

function quotedPlace(anchor: CommentAnchor): string {
  const quote = shortQuote(anchor.quote);
  if (anchor.kind === 'text') return `"${quote}"`;
  const line = `${anchor.side === 'old' ? 'Removed line' : 'Line'} ${anchor.line}`;
  return quote ? `${line}: "${quote}"` : `${line} (blank)`;
}

/** The file as an agent working in `folder` finds it: relative to it when it is inside. */
export function commentFileName(path: string, folder: string | null | undefined): string {
  const file = path.replace(/\\/g, '/');
  const root = (folder ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!root) return path;
  const windows = /^[A-Za-z]:/.test(root);
  const inside = windows
    ? file.toLowerCase().startsWith(`${root.toLowerCase()}/`)
    : file.startsWith(`${root}/`);
  return inside ? file.slice(root.length + 1) : path;
}

/** The comments as a numbered list with the quoted words, for the message box. */
export function commentsMessage(
  file: string,
  comments: readonly Pick<FileComment, 'anchor' | 'body' | 'draft'>[],
  changed = false,
): string {
  const count = comments.length;
  const heading = `${NUMBER_WORDS[count] ?? count} ${count === 1 ? 'comment' : 'comments'} on ${file}`;
  const note = changed ? ' (the file has changed since I commented)' : '';
  const entries = comments.map(
    (comment, index) => `${index + 1}. ${quotedPlace(comment.anchor)}\n${commentText(comment)}`,
  );
  return [`${heading}${note}:`, ...entries].join('\n\n');
}
