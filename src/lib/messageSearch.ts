/**
 * Words inside messages: reading the line a gateway found, and finding that message again in
 * the transcript of its chat.
 *
 * Hermes names the chat of a hit but not the message, so the chat view looks for the message
 * that holds the line, reading older pages until it is there.
 *
 * Plain TypeScript, no Svelte or DOM dependency.
 */
import { buildHistoryTurns, extractMessageParts } from './transcript';
import type { PersistedMessage } from './types';

export interface SnippetPart {
  text: string;
  /** One of the words that were searched for. */
  match: boolean;
}

/** The message a search result stands for. */
export interface MessageTarget {
  /** The found line as the gateway sent it. */
  snippet: string;
  /** Who wrote the message. */
  role: string | null;
}

const MARK = />>>([\s\S]*?)<<</g;

function split(snippet: string): SnippetPart[] {
  const parts: SnippetPart[] = [];
  let from = 0;
  for (const hit of snippet.matchAll(MARK)) {
    if (hit.index > from) parts.push({ text: snippet.slice(from, hit.index), match: false });
    if (hit[1]) parts.push({ text: hit[1], match: true });
    from = hit.index + hit[0].length;
  }
  if (from < snippet.length) parts.push({ text: snippet.slice(from), match: false });
  return parts;
}

/** Characters shown in front of the first match, so a narrow window still shows the match. */
const LEAD_CHARS = 24;

/** The found line as one row of plain text: no Markdown signs, no line breaks, `…` where cut. */
export function snippetParts(snippet: string): SnippetPart[] {
  const parts: SnippetPart[] = [];
  for (const part of split(snippet)) {
    const text = part.text
      .replace(/\*\*|`+|^#{1,6}\s/gm, '')
      .replace(/\|[\s:|-]*/g, ' ')
      .replace(/\.\.\./g, '…')
      .replace(/\s+/g, ' ');
    if (!text) continue;
    const last = parts[parts.length - 1];
    // Neighbouring matches read as one: "white flash", not "white" "flash".
    if (part.match && last && !last.match && !last.text.trim() && parts[parts.length - 2]?.match) {
      parts.pop();
      parts[parts.length - 1].text += last.text + text;
    } else {
      parts.push({ text, match: part.match });
    }
  }
  const first = parts[0];
  if (first && !first.match) {
    first.text = first.text.trimStart();
    if (parts.length > 1 && first.text.length > LEAD_CHARS) {
      const cut = first.text.slice(-LEAD_CHARS);
      first.text = `…${cut.slice(cut.indexOf(' ') + 1)}`;
    }
  }
  return parts;
}

/** The searched words of a found line as they stand there: "White flash". */
export function markedPhrase(snippet: string): string {
  return snippetParts(snippet).find((part) => part.match)?.text.trim() ?? '';
}

/** White space is stored, indexed and shown differently, so it never counts. */
export const squash = (text: string): string => text.replace(/\s+/g, '').toLowerCase();

const lineOf = (snippet: string): string =>
  squash(split(snippet).map((part) => part.text).join('')).replace(/^\.\.\.|\.\.\.$/g, '');

const wordsOf = (snippet: string): string[] =>
  split(snippet).filter((part) => part.match).map((part) => squash(part.text)).filter(Boolean);

function writtenText(msg: PersistedMessage): string {
  const shown = msg.display_content == null ? '' : extractMessageParts(msg.display_content).text;
  return squash(`${extractMessageParts(msg.content).text}\n${shown}`);
}

function toolText(msg: PersistedMessage): string {
  return squash(`${msg.tool_name ?? ''}\n${msg.tool_calls ? JSON.stringify(msg.tool_calls) : ''}`);
}

/** Rows the transcript never shows. */
function isHiddenRow(msg: PersistedMessage): boolean {
  return msg.display_kind === 'hidden' || msg.role === 'system' || msg.role === 'session_meta';
}

/**
 * Index of the newest message that holds the found line, or -1. With `loose` the searched
 * words are enough: for a line the gateway stores differently from how it serves it. Ask for
 * that only once the whole chat is read.
 */
export function findSearchHit(
  messages: readonly PersistedMessage[],
  target: MessageTarget,
  loose = false,
): number {
  const line = lineOf(target.snippet);
  const words = wordsOf(target.snippet);
  if (loose ? words.length === 0 : !line) return -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (isHiddenRow(msg) || (target.role && msg.role !== target.role)) continue;
    const text = `${writtenText(msg)}\n${toolText(msg)}`;
    if (loose ? words.every((word) => text.includes(word)) : text.includes(line)) return i;
  }
  return -1;
}

export interface MessagePlace {
  blockId: string;
  /** The line of an activity block; null for a message with a bubble of its own. */
  itemId: string | null;
}

const INDEX_ID_SENTINEL = '\0iris-place-idx:';
const INDEX_ID_PREFIX = `m${INDEX_ID_SENTINEL}`;

/** Whether `msg` unconditionally flushes prior state and opens a new non-empty turn in `buildHistoryTurns`. */
function startsTurn(msg: PersistedMessage): boolean {
  if (msg.display_kind === 'hidden' || msg.role !== 'user' || msg.display_kind === 'steer') {
    return false;
  }
  if (msg.display_content !== undefined && msg.display_content !== null) {
    const displayParts = extractMessageParts(msg.display_content);
    if (displayParts.text.trim().length > 0 || displayParts.images.length > 0) return true;
    return extractMessageParts(msg.content).images.length > 0;
  }
  const rawParts = extractMessageParts(msg.content);
  return rawParts.text.trim().length > 0 || rawParts.images.length > 0;
}

/** Where the transcript shows a message: its bubble, or its line among the agent's activity. */
export function placeOfMessage(
  messages: readonly PersistedMessage[],
  index: number,
  target: MessageTarget,
): MessagePlace | null {
  const msg = messages[index];
  if (!msg) return null;

  // Walk backward to the start of the enclosing turn so we only build one turn instead of
  // every earlier turn in the chat.
  let turnStart = index;
  while (turnStart > 0 && !startsTurn(messages[turnStart])) {
    turnStart -= 1;
  }

  const slice = messages.slice(turnStart, index + 1);
  // Preserve `i${originalIndex}` fallback keys when slicing from `turnStart > 0` and any
  // message in the turn lacks an `id`.
  let hasMissingId = false;
  if (turnStart > 0) {
    for (let i = 0; i < slice.length; i += 1) {
      if (slice[i].id === undefined || slice[i].id === null) {
        hasMissingId = true;
        break;
      }
    }
  }
  const turnInput = hasMissingId
    ? slice.map((entry, offset) =>
        entry.id !== undefined && entry.id !== null
          ? entry
          : { ...entry, id: `${INDEX_ID_SENTINEL}${turnStart + offset}` },
      )
    : slice;

  const turn = buildHistoryTurns(turnInput).at(-1);
  if (!turn) return null;

  const restoreId = (id: string): string =>
    hasMissingId && id.startsWith(INDEX_ID_PREFIX) ? `i${id.slice(INDEX_ID_PREFIX.length)}` : id;

  const words = wordsOf(target.snippet);
  const holds = (text: string) => words.every((word) => text.includes(word));
  const key =
    msg.id !== undefined && msg.id !== null
      ? `m${msg.id}`
      : hasMissingId
        ? `${INDEX_ID_PREFIX}${index}`
        : `i${index}`;
  const bubble = turn.blocks.find((block) => block.id === key && block.kind !== 'activity');
  if (bubble && holds(writtenText(msg))) {
    return { blockId: restoreId(bubble.id), itemId: null };
  }
  for (let b = turn.blocks.length - 1; b >= 0; b -= 1) {
    const block = turn.blocks[b];
    if (block.kind !== 'activity') continue;
    for (let j = block.items.length - 1; j >= 0; j -= 1) {
      const entry = block.items[j];
      const text = squash(
        entry.kind === 'tool'
          ? `${entry.name}\n${entry.args ?? ''}\n${entry.result ?? ''}`
          : `${entry.text}\n${entry.kind === 'status' ? (entry.detail ?? '') : ''}`,
      );
      if (holds(text)) {
        return { blockId: restoreId(block.id), itemId: restoreId(entry.id) };
      }
    }
  }
  const last = bubble ?? turn.blocks.at(-1);
  return last ? { blockId: restoreId(last.id), itemId: null } : null;
}
