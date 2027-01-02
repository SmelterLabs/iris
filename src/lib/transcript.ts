/**
 * Transcript model.
 *
 * Turns the two raw sources of a chat (messages stored by the gateway, and the event
 * stream of a run in progress) into the same structure: a list of turns, each a sequence
 * of blocks in the order things happened.
 *
 *   user bubble  ->  activity stream  ->  reply bubble  (->  activity stream  ->  reply ...)
 *
 * Tool calls, tool results, reasoning and status updates never get a bubble of their own:
 * they are items of an activity block, which the UI renders as quiet gray lines and folds
 * into one summary line once the turn has finished. A tool call and its result are one
 * item. Because stored and live turns go through the same shape, a turn looks the same
 * while it streams and after it is reloaded.
 *
 * Plain TypeScript, no Svelte or DOM dependency (tests in `transcript.test.ts`).
 */
import {
  parseSentMessage,
  parseSentSteer,
  picturesFromPaths,
  sentMatchKey,
  sentViewOfChips,
  type SentFile,
  type SentPicture,
} from './attachments';
import { validTimeMs } from './messageTime';
import { describeProcessCompleteNotice } from './plainActivity';
import { isRunTerminal } from './runs';
import type {
  ActiveRunState,
  ActivityDetailMode,
  ChatAttachment,
  PersistedMessage,
  RunApprovalRequest,
  RunPart,
} from './types';

export type { ActivityDetailMode };

// ---------------------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------------------

/**
 * Rows an open activity stream shows before it becomes a window with its own scroll. A
 * row is the height of one line at the current chat text size, so the cap follows the
 * text size. Applies to running, finished and reopened streams alike.
 */
export const ACTIVITY_WINDOW_ROWS = 10;

/** Lines of a running stream kept in the DOM; older ones are loaded on request. */
export const ACTIVITY_LIVE_RENDER_LIMIT = 150;

/** How many more lines one click on "earlier lines" adds. */
export const ACTIVITY_RENDER_STEP = 300;

/** Longest argument or result text shown in an expanded line. */
export const ACTIVITY_DETAIL_LIMIT = 20_000;

/** Longest one-line summary kept per line (the UI cuts it further with an ellipsis). */
const SUMMARY_LIMIT = 200;

/**
 * How far a stored message may predate the local start time of a run and still be taken
 * for that run's own message. Only used when no stored message id is known for the
 * moment the run was started.
 */
const LIVE_MATCH_CLOCK_SLACK_SEC = 600;
/**
 * The same allowance for a turn that was not sent from this window. Such a turn is only
 * followed on a gateway on this computer, so both times come from one clock.
 */
const FOREIGN_MATCH_SLACK_SEC = 15;

// ---------------------------------------------------------------------------------------
// Activity detail setting
// ---------------------------------------------------------------------------------------

export const DEFAULT_ACTIVITY_DETAIL: ActivityDetailMode = 'compact';

export interface ActivityDetailOption {
  id: ActivityDetailMode;
  label: string;
  description: string;
}

export const ACTIVITY_DETAIL_OPTIONS: readonly ActivityDetailOption[] = [
  {
    id: 'compact',
    label: 'Folded',
    description:
      'Activity is listed while the agent works, then folds into one summary line when the turn ends.',
  },
  {
    id: 'expanded',
    label: 'Open',
    description: 'Activity is listed while the agent works and stays open afterwards.',
  },
  {
    id: 'hidden',
    label: 'Hidden',
    description: 'Only the summary line and errors are shown, also while the agent works.',
  },
];

/** Read a stored value; anything unknown (or missing) becomes the default mode. */
export function parseActivityDetail(value: unknown): ActivityDetailMode {
  const match = ACTIVITY_DETAIL_OPTIONS.find((option) => option.id === value);
  return match ? match.id : DEFAULT_ACTIVITY_DETAIL;
}

export function activityDetailOption(mode: ActivityDetailMode): ActivityDetailOption {
  return ACTIVITY_DETAIL_OPTIONS.find((option) => option.id === mode) ?? ACTIVITY_DETAIL_OPTIONS[0];
}

// ---------------------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------------------

/**
 * `unknown` is a tool call with no recorded result: the turn ended (or was stopped)
 * before one arrived.
 */
export type ActivityItemState = 'running' | 'done' | 'error' | 'unknown';

export interface ToolActivity {
  kind: 'tool';
  id: string;
  name: string;
  /** One-line summary of the arguments. */
  summary: string;
  state: ActivityItemState;
  durationSec: number | null;
  /** Raw arguments (usually JSON); formatted only when the line is expanded. */
  args: string | null;
  /** Raw result; formatted only when the line is expanded. */
  result: string | null;
}

export interface ReasoningActivity {
  kind: 'reasoning';
  id: string;
  text: string;
}

export interface StatusActivity {
  kind: 'status';
  id: string;
  /** The line. */
  text: string;
  /** Full text shown when the line is expanded, when it says more than the line. */
  detail: string | null;
  tone: 'info' | 'error';
}

export type ActivityItem = ToolActivity | ReasoningActivity | StatusActivity;

export type TurnOutcome = 'running' | 'completed' | 'stopped' | 'failed';

export interface UserBlock {
  kind: 'user';
  id: string;
  boundary?: SavedBoundary;
  /** What the user typed, without the attachment sections Iris and the gateway add. */
  text: string;
  /** Pictures that arrived inside the message content. */
  images: string[];
  /** Files sent with the message: inline text, files and folders named by path, `@` references. */
  files: SentFile[];
  /** Pictures sent with the message, shown from a local copy or looked up by path. */
  pictures: SentPicture[];
  /** The message as it was sent, for telling a stored copy of the live turn from another message. */
  matchText: string;
  /** A course correction sent while the turn was running. */
  steer: boolean;
  /** A steer the agent has not read yet: it waits for an approval, or for the step after it. */
  waitsFor?: 'approval' | 'step';
  /**
   * When the message was sent, in milliseconds since the epoch: the gateway's time for a
   * stored message, this computer's for one sent from here. Null when no time is known.
   */
  atMs: number | null;
}

const SKILL_INVOCATION_PREFIX = '[IMPORTANT: The user has invoked the ';
const SKILL_INSTRUCTION = 'The user has provided the following instruction alongside the skill invocation: ';
const SKILL_BUNDLE_MARKER = ' skill bundle,';
const SKILL_BUNDLE_INSTRUCTION = '\nUser instruction: ';
const SKILL_BUNDLE_FIRST_SKILL = '\n\n[Loaded as part of the ';
const SKILL_RUNTIME_NOTE = '\n\n[Runtime note:';

/**
 * A gateway may store a `/skill` message the way the model received it: a note that the skill
 * was invoked, the whole text of the skill, then what the user asked. The user typed only the
 * command and the request, so that is what the stored message is shown and matched as. Text
 * that is not such a message is returned unchanged.
 */
export function collapseSkillInvocation(text: string): string {
  if (!text.startsWith(SKILL_INVOCATION_PREFIX)) return text;
  const name = /^"([^"\n]*)"/.exec(text.slice(SKILL_INVOCATION_PREFIX.length))?.[1]?.trim();
  if (!name) return text;
  const headerEnd = text.indexOf(']');
  const header = headerEnd === -1 ? text : text.slice(0, headerEnd);
  let instruction = '';
  if (header.includes(SKILL_BUNDLE_MARKER)) {
    // Several skills at once: the request comes before the skills.
    const start = text.indexOf(SKILL_BUNDLE_INSTRUCTION);
    if (start !== -1) {
      const from = start + SKILL_BUNDLE_INSTRUCTION.length;
      const end = text.indexOf(SKILL_BUNDLE_FIRST_SKILL, from);
      instruction = text.slice(from, end === -1 ? undefined : end);
    }
  } else {
    // One skill: the request is the last thing in the message.
    const start = text.lastIndexOf(SKILL_INSTRUCTION);
    if (start !== -1) {
      instruction = text.slice(start + SKILL_INSTRUCTION.length);
      const note = instruction.indexOf(SKILL_RUNTIME_NOTE);
      if (note !== -1) instruction = instruction.slice(0, note);
    }
  }
  const command = name.startsWith('/') ? name : `/${name}`;
  instruction = instruction.trim();
  return instruction ? `${command} ${instruction}` : command;
}

/** The user block of a message as the gateway stored it. */
function storedUserBlock(id: string, stored: string, images: string[], atMs: number | null): UserBlock {
  const raw = collapseSkillInvocation(stored);
  const sent = parseSentMessage(raw);
  return {
    kind: 'user',
    id,
    text: sent.text,
    images,
    files: sent.files,
    pictures: picturesFromPaths(sent.imagePaths),
    matchText: sentMatchKey(raw),
    steer: false,
    atMs,
  };
}

export interface ReplyBlock {
  kind: 'reply';
  id: string;
  boundary?: SavedBoundary;
  text: string;
  images: string[];
  /** Label for a stored message whose role is neither user, assistant nor tool. */
  roleLabel: string | null;
  tokenCount: number | null;
  /**
   * When the reply was finished, in milliseconds since the epoch. While the reply is
   * still being written it is the time its first text arrived. Null when no time is known.
   */
  atMs: number | null;
}

export interface ActivityBlock {
  kind: 'activity';
  id: string;
  items: ActivityItem[];
  /** `completed` for work that was followed by more of the turn or ended normally. */
  state: TurnOutcome;
  /** Seconds from the previous boundary of the turn to the end of this block. */
  durationSec: number | null;
}

export type TurnBlock = UserBlock | ReplyBlock | ActivityBlock;

export interface Turn {
  id: string;
  blocks: TurnBlock[];
  outcome: TurnOutcome;
  /** Built from a run in this app (as opposed to stored messages). */
  live: boolean;
  /** Local start time of a live turn, for the elapsed timer. */
  startedAtMs: number | null;
  /**
   * Something the user has to answer before the turn can go on. It is never an item of
   * an activity block, so it cannot be folded away: the UI shows it as a card.
   */
  needsInput: RunApprovalRequest | null;
  /** A live turn waits for the user's answer to a question of the agent. */
  needsAnswer?: boolean;
  /**
   * The stored kind of the gateway notice that started the turn (a finished sub-agent, a
   * background process); absent on a turn a message started.
   */
  noticeKind?: string;
  /**
   * True when the turn was not persisted to the gateway's stored transcript (for example,
   * an immediate gateway slash-command reply) and is kept in memory for its session.
   */
  ephemeral?: boolean;
}

/**
 * A completed turn whose messages were not written to the gateway's stored transcript
 * (such as a gateway command usage reply, status output, or command result). Kept per
 * session so transcript refreshes and session switches preserve it without duplicates.
 */
export interface EphemeralTurn {
  runId: string;
  /** Highest stored numeric message id known when the turn was sent, or null. */
  afterMessageId: number | null;
  /** Number of stored turns known when the turn was sent (fallback when message ids are non-numeric). */
  afterTurnCount: number;
  /** Normalized reply text used to detect if the gateway later persisted this turn. */
  replyText: string;
  /** True if the terminal frame reported a persisted turn (so a later reload should drop the copy). */
  persisted: boolean;
  matchContext: LiveMatchContext;
  turn: Turn;
}

// ---------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function toSeconds(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed / 1000;
  }
  return null;
}

/** Seconds since the epoch as milliseconds; a missing, zero or negative time is no time. */
function toTimeMs(seconds: number | null): number | null {
  return validTimeMs(seconds === null ? null : seconds * 1000);
}

function span(from: number | null, to: number | null): number | null {
  if (from === null || to === null) return null;
  return Math.max(0, to - from);
}

/** Text and images of a stored message's `content`, whatever shape the gateway used. */
export function extractMessageParts(content: unknown): { text: string; images: string[] } {
  if (typeof content === 'string') {
    return { text: content, images: [] };
  }
  if (Array.isArray(content)) {
    const texts: string[] = [];
    const images: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') {
        texts.push(part);
      } else if (part && typeof part === 'object') {
        const obj = part as Record<string, unknown>;
        if (typeof obj.text === 'string' && obj.text) {
          texts.push(obj.text);
        } else if (obj.type === 'image_url' && obj.image_url && typeof obj.image_url === 'object') {
          const url = (obj.image_url as { url?: unknown }).url;
          if (typeof url === 'string' && url) images.push(url);
        } else if (obj.type === 'input_image' && typeof obj.image_url === 'string') {
          images.push(obj.image_url);
        }
      }
    }
    return { text: texts.join('\n'), images };
  }
  if (content == null) return { text: '', images: [] };
  return { text: JSON.stringify(content, null, 2), images: [] };
}

/** Payloads smaller than this go straight to `JSON.parse` without scanning overhead. */
const FAST_JSON_THRESHOLD = 4_096;
/** Bounded window (in chars) scanned at the head and tail of large JSON payloads. */
const FAST_JSON_EDGE_WINDOW = 4_096;
/** Max chars scanned when skipping a bounded nested `{...}` / `[...]` at the head or tail. */
const FAST_JSON_CONTAINER_SCAN = 1_024;
/** Max chars scanned forward for a single head string before treating it as oversized. */
const FAST_JSON_HEAD_STRING_SCAN = 768;

function isJsonWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isJsAsciiWhitespace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13);
}

function hasNonWhitespace(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c < 160) {
      if (!isJsAsciiWhitespace(c)) return true;
    } else if (!/\s/.test(text[i])) {
      return true;
    }
  }
  return false;
}

/** Same output as `clip(oneLine(text), limit)` without scanning megabytes past `limit`. */
function clipOneLine(text: string, limit: number): string {
  if (text.length <= 1_024) return clip(oneLine(text), limit);
  let out = '';
  let inSpace = false;
  let started = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    const ws = c < 160 ? isJsAsciiWhitespace(c) : /\s/.test(text[i]);
    if (ws) {
      if (started) inSpace = true;
      continue;
    }
    if (out.length >= limit) {
      return `${out.slice(0, limit - 1)}…`;
    }
    if (inSpace) {
      out += ' ';
      inSpace = false;
      if (out.length >= limit) {
        return `${out.slice(0, limit - 1)}…`;
      }
    }
    out += text[i];
    started = true;
  }
  return out;
}

function largeJsonObjectBounds(raw: string): [number, number] | null | 'fallback' {
  let start = 0;
  let end = raw.length;
  while (start < end && isJsAsciiWhitespace(raw.charCodeAt(start))) start += 1;
  while (end > start && isJsAsciiWhitespace(raw.charCodeAt(end - 1))) end -= 1;
  if (start >= end) return null;
  const first = raw.charCodeAt(start);
  const last = raw.charCodeAt(end - 1);
  if (first === 123 /* '{' */ && last === 125 /* '}' */) return [start, end];
  if (first > 127 || last > 127) return 'fallback';
  return null;
}

function isEscapedQuote(raw: string, quoteIndex: number): boolean {
  let back = quoteIndex - 1;
  let slashes = 0;
  while (back >= 0 && raw.charCodeAt(back) === 92 /* '\\' */) {
    slashes += 1;
    back -= 1;
  }
  return (slashes & 1) === 1;
}

function skipJsonWs(raw: string, pos: number, end: number): number {
  while (pos < end && isJsonWhitespace(raw.charCodeAt(pos))) pos += 1;
  return pos;
}

function skipJsonWsBack(raw: string, pos: number, min: number): number {
  while (pos >= min && isJsonWhitespace(raw.charCodeAt(pos))) pos -= 1;
  return pos;
}

function isJsonDelimiter(raw: string, pos: number, end: number): boolean {
  if (pos >= end) return true;
  const c = raw.charCodeAt(pos);
  return c === 44 /* ',' */ || c === 125 /* '}' */ || c === 93 /* ']' */ || isJsonWhitespace(c);
}

function decodeJsonStringSlice(raw: string, quoteStart: number, quoteEndExclusive: number, hasEscape: boolean): string | null {
  if (!hasEscape) return raw.slice(quoteStart + 1, quoteEndExclusive - 1);
  try {
    return JSON.parse(raw.slice(quoteStart, quoteEndExclusive)) as string;
  } catch {
    return null;
  }
}

/**
 * Reads a JSON string forward starting at `quoteStart` (`"`) up to `maxRawLen` raw characters.
 * Returns the decoded full string (`closed: true`), a valid prefix (`closed: false`), or `null` when malformed.
 */
function readBoundedJsonString(
  raw: string,
  quoteStart: number,
  end: number,
  maxRawLen: number,
  decodePrefix: boolean,
): { closed: boolean; end: number; value: string } | null {
  const limit = Math.min(end, quoteStart + maxRawLen);
  let i = quoteStart + 1;
  let hasEscape = false;
  while (i < limit) {
    const c = raw.charCodeAt(i);
    if (c < 32) return null;
    if (c === 92 /* '\\' */) {
      hasEscape = true;
      const next = i + 1 < end ? raw.charCodeAt(i + 1) : -1;
      if (next === -1) return null;
      const step = next === 117 /* 'u' */ ? 6 : 2;
      if (i + step > end) return null;
      if (i + step > limit) break;
      i += step;
      continue;
    }
    if (c === 34 /* '"' */) {
      const value = decodeJsonStringSlice(raw, quoteStart, i + 1, hasEscape);
      return value === null ? null : { closed: true, end: i + 1, value };
    }
    i += 1;
  }
  if (i >= end) return null;
  if (!decodePrefix) return { closed: false, end: i, value: '' };
  if (!hasEscape) return { closed: false, end: i, value: raw.slice(quoteStart + 1, i) };
  try {
    return { closed: false, end: i, value: JSON.parse(`${raw.slice(quoteStart, i)}"`) as string };
  } catch {
    return null;
  }
}

/** Finds the end index (exclusive) of a bounded nested JSON object/array, or `-1`. */
function scanBoundedJsonContainer(raw: string, start: number, end: number, maxRawLen: number): number {
  const limit = Math.min(end, start + maxRawLen);
  let depth = 0;
  let i = start;
  while (i < limit) {
    const c = raw.charCodeAt(i);
    if (c === 34 /* '"' */) {
      i += 1;
      while (i < limit) {
        const sc = raw.charCodeAt(i);
        if (sc < 32) return -1;
        if (sc === 92 /* '\\' */) {
          i += 2;
          continue;
        }
        if (sc === 34 /* '"' */) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (c === 123 /* '{' */ || c === 91 /* '[' */) {
      depth += 1;
    } else if (c === 125 /* '}' */ || c === 93 /* ']' */) {
      depth -= 1;
      if (depth === 0) return i + 1;
      if (depth < 0) return -1;
    }
    i += 1;
  }
  return -1;
}

/**
 * Finds the opening unescaped quote of a JSON string ending at `closeQuote` within `[min, closeQuote]`.
 * Returns `{ start, hasEscape }`, `'truncated'` when the string began before `min`, or `'invalid'`.
 */
function scanJsonStringBack(
  raw: string,
  closeQuote: number,
  min: number,
): { start: number; hasEscape: boolean } | 'truncated' | 'invalid' {
  if (isEscapedQuote(raw, closeQuote)) return 'invalid';
  let hasEscape = false;
  for (let i = closeQuote - 1; i >= min; i -= 1) {
    const c = raw.charCodeAt(i);
    if (c < 32) return 'invalid';
    if (c === 92 /* '\\' */) {
      hasEscape = true;
      continue;
    }
    if (c === 34 /* '"' */ && !isEscapedQuote(raw, i)) {
      return { start: i, hasEscape };
    }
  }
  return 'truncated';
}

/**
 * Finds the opening `{` or `[` matching `closePos` within `[min, closePos]`.
 * Returns start index, `-1` when opened before `min`, or `-2` when malformed.
 */
function scanJsonContainerBack(raw: string, closePos: number, min: number): number {
  let depth = 0;
  for (let i = closePos; i >= min; i -= 1) {
    const c = raw.charCodeAt(i);
    if (c === 34 /* '"' */) {
      const str = scanJsonStringBack(raw, i, min);
      if (str === 'invalid') return -2;
      if (str === 'truncated') return -1;
      i = str.start;
      continue;
    }
    if (c === 125 /* '}' */ || c === 93 /* ']' */) {
      depth += 1;
    } else if (c === 123 /* '{' */ || c === 91 /* '[' */) {
      depth -= 1;
      if (depth === 0) return i;
      if (depth < 0) return -2;
    }
  }
  return -1;
}

interface ScannedTopProp {
  key: string;
  /** Raw slice bounds of the JSON value token (`[valStart, valEnd)`), or `null` when truncated. */
  valStart: number;
  valEnd: number;
  /** Decoded string when the value was a closed string (or decoded prefix when truncated). */
  strValue?: string;
  /** True when the value was too large for the edge window (only `strValue` prefix may be set). */
  truncated: boolean;
}

interface EdgeScanResult {
  /** Top-level properties parsed in order at the head of `{ ... }`. */
  head: ScannedTopProp[];
  /** Top-level properties parsed in order at the tail of `{ ... }` (after the large middle field). */
  tail: ScannedTopProp[];
  /** True when head and tail scanned the whole object without hitting an oversized value. */
  complete: boolean;
}

function isJsonPrimitiveChar(c: number): boolean {
  return (
    (c >= 48 && c <= 57) ||
    (c >= 97 && c <= 122) ||
    c === 45 /* '-' */ ||
    c === 43 /* '+' */ ||
    c === 46 /* '.' */ ||
    c === 69 /* 'E' */
  );
}

function isValidJsonPrimitive(raw: string, start: number, end: number): boolean {
  const len = end - start;
  if (len <= 0 || len > 64) return false;
  const first = raw.charCodeAt(start);
  if (first === 116 /* 't' */) return len === 4 && raw.startsWith('true', start);
  if (first === 102 /* 'f' */) return len === 5 && raw.startsWith('false', start);
  if (first === 110 /* 'n' */) return len === 4 && raw.startsWith('null', start);
  let i = start;
  if (first === 45 /* '-' */) {
    i += 1;
    if (i >= end) return false;
  }
  const d0 = raw.charCodeAt(i);
  if (d0 === 48 /* '0' */) {
    i += 1;
  } else if (d0 >= 49 && d0 <= 57) {
    i += 1;
    while (i < end && raw.charCodeAt(i) >= 48 && raw.charCodeAt(i) <= 57) i += 1;
  } else {
    return false;
  }
  if (i < end && raw.charCodeAt(i) === 46 /* '.' */) {
    i += 1;
    if (i >= end || raw.charCodeAt(i) < 48 || raw.charCodeAt(i) > 57) return false;
    while (i < end && raw.charCodeAt(i) >= 48 && raw.charCodeAt(i) <= 57) i += 1;
  }
  if (i < end && (raw.charCodeAt(i) === 101 /* 'e' */ || raw.charCodeAt(i) === 69 /* 'E' */)) {
    i += 1;
    if (i < end && (raw.charCodeAt(i) === 43 /* '+' */ || raw.charCodeAt(i) === 45 /* '-' */)) i += 1;
    if (i >= end || raw.charCodeAt(i) < 48 || raw.charCodeAt(i) > 57) return false;
    while (i < end && raw.charCodeAt(i) >= 48 && raw.charCodeAt(i) <= 57) i += 1;
  }
  return i === end;
}

/**
 * Structurally scans top-level `key: value` properties at the head and tail (up to 4 KB each)
 * of a large JSON object without parsing oversized strings or arrays in between.
 * Returns `null` whenever syntax is malformed or ambiguous so callers fall back to `JSON.parse`.
 */
function scanLargeJsonEdges(raw: string, start: number, end: number): EdgeScanResult | null {
  const bodyEnd = end - 1;
  const head: ScannedTopProp[] = [];
  const tail: ScannedTopProp[] = [];

  // 1. Forward head scan from `{` up to `FAST_JSON_EDGE_WINDOW`.
  const headLimit = Math.min(bodyEnd, start + 1 + FAST_JSON_EDGE_WINDOW);
  let pos = skipJsonWs(raw, start + 1, bodyEnd);
  let headStopped = false;
  let headStopBoundary = pos;
  while (pos < bodyEnd) {
    if (pos >= headLimit) {
      headStopped = true;
      headStopBoundary = pos;
      break;
    }
    if (raw.charCodeAt(pos) !== 34 /* '"' */) return null;
    const keyTok = readBoundedJsonString(raw, pos, bodyEnd, 128, false);
    if (!keyTok || !keyTok.closed) return null;
    const colon = skipJsonWs(raw, keyTok.end, bodyEnd);
    if (colon >= bodyEnd || raw.charCodeAt(colon) !== 58 /* ':' */) return null;
    const valStart = skipJsonWs(raw, colon + 1, bodyEnd);
    if (valStart >= bodyEnd) return null;
    const vc = raw.charCodeAt(valStart);
    const budget = Math.max(0, headLimit - valStart);

    if (vc === 34 /* '"' */) {
      const strTok = readBoundedJsonString(raw, valStart, bodyEnd, Math.min(FAST_JSON_HEAD_STRING_SCAN, Math.max(256, budget)), false);
      if (!strTok) return null;
      if (strTok.closed) {
        head.push({ key: keyTok.value, valStart, valEnd: strTok.end, strValue: strTok.value, truncated: false });
        pos = skipJsonWs(raw, strTok.end, bodyEnd);
      } else {
        head.push({ key: keyTok.value, valStart, valEnd: strTok.end, truncated: true });
        headStopped = true;
        headStopBoundary = valStart + 1;
        break;
      }
    } else if (vc === 123 /* '{' */ || vc === 91 /* '[' */) {
      const cEnd = scanBoundedJsonContainer(raw, valStart, bodyEnd, Math.min(FAST_JSON_CONTAINER_SCAN, Math.max(256, budget)));
      if (cEnd === -1) {
        head.push({ key: keyTok.value, valStart, valEnd: valStart, truncated: true });
        headStopped = true;
        headStopBoundary = valStart + 1;
        break;
      }
      head.push({ key: keyTok.value, valStart, valEnd: cEnd, truncated: false });
      pos = skipJsonWs(raw, cEnd, bodyEnd);
    } else if ((vc >= 48 && vc <= 57) || vc === 45 /* '-' */ || vc === 116 /* 't' */ || vc === 102 /* 'f' */ || vc === 110 /* 'n' */) {
      let valEnd = valStart + 1;
      while (valEnd < bodyEnd && !isJsonDelimiter(raw, valEnd, bodyEnd)) valEnd += 1;
      if (!isValidJsonPrimitive(raw, valStart, valEnd)) return null;
      head.push({ key: keyTok.value, valStart, valEnd, truncated: false });
      pos = skipJsonWs(raw, valEnd, bodyEnd);
    } else {
      return null;
    }

    if (pos >= bodyEnd) break;
    if (raw.charCodeAt(pos) !== 44 /* ',' */) return null;
    pos = skipJsonWs(raw, pos + 1, bodyEnd);
    if (pos >= bodyEnd) return null; // trailing comma before `}`
  }

  if (!headStopped) {
    return { head, tail, complete: true };
  }

  // 2. Backward tail scan from `}` over the final `FAST_JSON_EDGE_WINDOW` chars.
  const tailMin = Math.max(headStopBoundary, bodyEnd - FAST_JSON_EDGE_WINDOW);
  let back = skipJsonWsBack(raw, bodyEnd - 1, tailMin);
  if (back < tailMin) return null;

  // Validate the last non-whitespace char before `}` is a legal JSON value ending.
  const lastCode = raw.charCodeAt(back);
  const validLast =
    (lastCode === 34 /* '"' */ && !isEscapedQuote(raw, back)) ||
    lastCode === 125 /* '}' */ ||
    lastCode === 93 /* ']' */ ||
    (lastCode >= 48 && lastCode <= 57) ||
    lastCode === 101 /* 'e' */ ||
    lastCode === 108 /* 'l' */;
  if (!validLast) return null;

  const tailRev: ScannedTopProp[] = [];
  while (back >= tailMin) {
    const c = raw.charCodeAt(back);
    let valStart = -1;
    const valEnd = back + 1;
    let strValue: string | undefined;

    if (c === 34 /* '"' */) {
      const str = scanJsonStringBack(raw, back, tailMin);
      if (str === 'invalid') return null;
      if (str === 'truncated') break;
      const decoded = decodeJsonStringSlice(raw, str.start, valEnd, str.hasEscape);
      if (decoded === null) return null;
      valStart = str.start;
      strValue = decoded;
    } else if (c === 125 /* '}' */ || c === 93 /* ']' */) {
      const openIdx = scanJsonContainerBack(raw, back, Math.max(tailMin, back - FAST_JSON_CONTAINER_SCAN));
      if (openIdx === -2) return null;
      if (openIdx === -1) break;
      valStart = openIdx;
    } else if (isJsonPrimitiveChar(c)) {
      let p = back;
      while (p >= tailMin && isJsonPrimitiveChar(raw.charCodeAt(p))) p -= 1;
      if (p < tailMin) break;
      valStart = p + 1;
      if (!isValidJsonPrimitive(raw, valStart, valEnd)) return null;
    } else {
      return null;
    }

    const colon = skipJsonWsBack(raw, valStart - 1, tailMin);
    if (colon < tailMin) break;
    if (raw.charCodeAt(colon) !== 58 /* ':' */) return null;
    const keyClose = skipJsonWsBack(raw, colon - 1, tailMin);
    if (keyClose < tailMin) break;
    if (raw.charCodeAt(keyClose) !== 34 /* '"' */) return null;
    const keyScan = scanJsonStringBack(raw, keyClose, Math.max(tailMin, keyClose - 128));
    if (keyScan === 'invalid') return null;
    if (keyScan === 'truncated') break;
    const key = decodeJsonStringSlice(raw, keyScan.start, keyClose + 1, keyScan.hasEscape);
    if (key === null) return null;

    tailRev.push({ key, valStart, valEnd, strValue, truncated: false });

    const sep = skipJsonWsBack(raw, keyScan.start - 1, tailMin);
    if (sep < tailMin) break;
    const sepCode = raw.charCodeAt(sep);
    if (sepCode === 44 /* ',' */) {
      back = skipJsonWsBack(raw, sep - 1, tailMin);
      continue;
    }
    if (sep === start && sepCode === 123 /* '{' */) break;
    return null;
  }

  for (let i = tailRev.length - 1; i >= 0; i -= 1) {
    tail.push(tailRev[i]);
  }
  return { head, tail, complete: false };
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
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

/** Argument names that usually say what a tool call is about, most telling first. */
const PRIMARY_ARG_KEYS = [
  'command',
  'code',
  'query',
  'pattern',
  'url',
  'urls',
  'path',
  'file_path',
  'goal',
  'prompt',
  'question',
  'name',
  'target',
  'message',
  'action',
  'text',
];
const PRIMARY_ARG_RANK = new Map(PRIMARY_ARG_KEYS.map((key, index) => [key, index]));

function summarizeValue(value: unknown): string {
  if (typeof value === 'string') return oneLine(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const first = value.length > 0 ? summarizeValue(value[0]) : '';
    return value.length > 1 && first ? `${first} +${value.length - 1}` : first;
  }
  if (value && typeof value === 'object') return oneLine(JSON.stringify(value));
  return '';
}

function summarizeScannedProp(raw: string, end: number, prop: ScannedTopProp): string | null {
  if (prop.truncated) {
    if (raw.charCodeAt(prop.valStart) !== 34 /* '"' */) return null;
    const prefix = readBoundedJsonString(raw, prop.valStart, end - 1, FAST_JSON_HEAD_STRING_SCAN, true);
    if (!prefix) return null;
    const flat = oneLine(prefix.value);
    if (prefix.closed) return flat ? clip(flat, SUMMARY_LIMIT) : '';
    return flat.length > SUMMARY_LIMIT ? clip(flat, SUMMARY_LIMIT) : null;
  }
  if (prop.strValue !== undefined) {
    const text = oneLine(prop.strValue);
    return text ? clip(text, SUMMARY_LIMIT) : '';
  }
  try {
    const text = summarizeValue(JSON.parse(raw.slice(prop.valStart, prop.valEnd)));
    return text ? clip(text, SUMMARY_LIMIT) : '';
  } catch {
    return null;
  }
}

/**
 * Fast path for large JSON tool-argument payloads (`> FAST_JSON_THRESHOLD`).
 * Reads top-level properties at the head and tail without parsing multi-hundred-KB fields,
 * returning `null` to fall back to `JSON.parse` on any malformed or ambiguous shape.
 */
function summarizeLargeJsonArgs(raw: string): string | null {
  const bounds = largeJsonObjectBounds(raw);
  if (bounds === null) return clipOneLine(raw, SUMMARY_LIMIT);
  if (bounds === 'fallback') return null;
  const [start, end] = bounds;
  const scan = scanLargeJsonEdges(raw, start, end);
  if (!scan) return null;

  const props = scan.tail.length > 0 ? [...scan.head, ...scan.tail] : scan.head;
  if (props.length === 0) return scan.complete ? '' : null;

  // Duplicate keys change precedence (`JSON.parse` keeps the last occurrence): fall back.
  const seen = new Set<string>();
  for (const prop of props) {
    if (seen.has(prop.key)) return null;
    seen.add(prop.key);
  }

  let bestRank = PRIMARY_ARG_KEYS.length;
  let bestSummary = '';
  for (const prop of props) {
    const rank = PRIMARY_ARG_RANK.get(prop.key);
    if (rank !== undefined && rank < bestRank) {
      const summary = summarizeScannedProp(raw, end, prop);
      if (summary === null) return null;
      if (summary) {
        bestRank = rank;
        bestSummary = summary;
      }
    }
  }
  if (bestSummary) return bestSummary;

  for (const prop of props) {
    if (prop.truncated) {
      if (raw.charCodeAt(prop.valStart) !== 34 /* '"' */) continue;
      const summary = summarizeScannedProp(raw, end, prop);
      if (summary === null) return null;
      if (summary) return summary;
      continue;
    }
    if (prop.strValue !== undefined && hasNonWhitespace(prop.strValue)) {
      return clipOneLine(prop.strValue, SUMMARY_LIMIT);
    }
  }
  return null;
}

/** One line saying what a tool call is about, from its arguments. */
export function summarizeToolArgs(rawArgs: unknown): string {
  if (rawArgs == null || rawArgs === '') return '';
  let args: unknown = rawArgs;
  if (typeof rawArgs === 'string') {
    if (rawArgs.length > FAST_JSON_THRESHOLD) {
      const fast = summarizeLargeJsonArgs(rawArgs);
      if (fast !== null) return fast;
    }
    const parsed = parseJsonObject(rawArgs);
    if (!parsed) return clipOneLine(rawArgs, SUMMARY_LIMIT);
    args = parsed;
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return clip(summarizeValue(args), SUMMARY_LIMIT);
  }
  const record = args as Record<string, unknown>;
  for (const key of PRIMARY_ARG_KEYS) {
    const text = summarizeValue(record[key]);
    if (text) return clip(text, SUMMARY_LIMIT);
  }
  for (const value of Object.values(record)) {
    if (typeof value === 'string' && value.trim()) return clipOneLine(value, SUMMARY_LIMIT);
  }
  const keys = Object.keys(record);
  if (keys.length === 0) return '';
  return clip(oneLine(JSON.stringify(record)), SUMMARY_LIMIT);
}

function hasLargeResultErrorCandidate(raw: string, start: number, end: number): boolean {
  const scan = scanLargeJsonEdges(raw, start, end);
  if (!scan) return true;
  const props = scan.tail.length > 0 ? [...scan.head, ...scan.tail] : scan.head;
  for (const prop of props) {
    if (prop.key === 'exit_code') {
      if (prop.truncated) return true;
      if (prop.strValue !== undefined) continue;
      const token = raw.slice(prop.valStart, prop.valEnd);
      if (token === '0' || token === 'null' || token === 'true' || token === 'false') continue;
      return true;
    }
    if (prop.key === 'success') {
      if (prop.truncated) return true;
      if (prop.strValue !== undefined) continue;
      if (raw.slice(prop.valStart, prop.valEnd) === 'false') return true;
    }
    if (prop.key === 'error') {
      if (prop.truncated) return true;
      if (prop.strValue !== undefined) {
        if (hasNonWhitespace(prop.strValue)) return true;
        continue;
      }
      const token = raw.slice(prop.valStart, prop.valEnd);
      if (token === 'null' || token === 'false' || token === '0') continue;
      return true;
    }
  }
  return false;
}

/**
 * Whether a stored tool result reports a failure. Judged by the top-level shape of a JSON
 * result only (a non-zero `exit_code`, `success: false`, or an `error` field), never by
 * searching the text, so output that merely mentions an error does not count.
 */
export function isToolResultError(raw: string | null | undefined): boolean {
  if (!raw) return false;
  if (raw.length > FAST_JSON_THRESHOLD) {
    const bounds = largeJsonObjectBounds(raw);
    if (bounds === null) return false;
    if (bounds !== 'fallback' && !hasLargeResultErrorCandidate(raw, bounds[0], bounds[1])) return false;
  }
  const data = parseJsonObject(raw);
  if (!data) return false;
  if (typeof data.exit_code === 'number' && data.exit_code !== 0) return true;
  const message = data.error ?? data.message;
  const hasMessage = typeof message === 'string' ? message.trim().length > 0 : Boolean(message);
  if (data.success === false && hasMessage) return true;
  if ('error' in data) {
    const err = data.error;
    return typeof err === 'string' ? err.trim().length > 0 : Boolean(err);
  }
  return false;
}

function clipDetail(text: string): string {
  if (text.length <= ACTIVITY_DETAIL_LIMIT) return text;
  const rest = text.length - ACTIVITY_DETAIL_LIMIT;
  return `${text.slice(0, ACTIVITY_DETAIL_LIMIT)}\n… ${rest.toLocaleString('en-US')} more characters not shown`;
}

/** Arguments of a tool call as shown in an expanded line. */
export function formatToolArgs(raw: string | null): string {
  if (!raw) return '';
  const parsed = parseJsonObject(raw);
  return clipDetail(parsed ? JSON.stringify(parsed, null, 2) : raw);
}

/**
 * Result of a tool call as shown in an expanded line: the readable part of a JSON result
 * (output, errors) as the body, and short facts such as the exit code as `meta`.
 */
export function formatToolResult(raw: string | null): { meta: string | null; body: string } {
  if (!raw) return { meta: null, body: '' };
  const parsed = parseJsonObject(raw);
  if (!parsed) return { meta: null, body: clipDetail(raw) };

  const metaParts: string[] = [];
  if (typeof parsed.exit_code === 'number') metaParts.push(`exit ${parsed.exit_code}`);
  if (typeof parsed.cwd === 'string' && parsed.cwd) metaParts.push(parsed.cwd);
  const meta = metaParts.length > 0 ? metaParts.join(' · ') : null;

  const sections: string[] = [];
  for (const key of ['output', 'stdout', 'stderr', 'error', 'result', 'content'] as const) {
    const val = parsed[key];
    if (typeof val === 'string' && val.length > 0) {
      sections.push(key === 'error' || key === 'stderr' ? `[${key}]\n${val}` : val);
    }
  }
  const body = sections.length > 0 ? sections.join('\n\n') : JSON.stringify(parsed, null, 2);
  return { meta, body: clipDetail(body) };
}

// ---------------------------------------------------------------------------------------
// Durations and summary text
// ---------------------------------------------------------------------------------------

/** `0.4s`, `7.2s`, `41s`, `2m 13s`, `1h 4m`. */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0s';
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  return formatElapsed(seconds);
}

/** Whole seconds only, for totals and the running timer: `41s`, `2m 13s`, `1h 4m`. */
export function formatElapsed(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0s';
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  if (total < 3600) return `${Math.floor(total / 60)}m ${total % 60}s`;
  return `${Math.floor(total / 3600)}h ${Math.floor((total % 3600) / 60)}m`;
}

export function countTools(block: ActivityBlock): number {
  let count = 0;
  for (const item of block.items) if (item.kind === 'tool') count += 1;
  return count;
}

/** An item that reports a failure. */
export function isErrorItem(item: ActivityItem): boolean {
  return item.kind === 'tool' ? item.state === 'error' : item.kind === 'status' && item.tone === 'error';
}

/** The lines that stay visible while a block is folded: errors are never hidden. */
export function foldedVisibleItems(block: ActivityBlock): ActivityItem[] {
  return block.items.filter(isErrorItem);
}

/**
 * The one line a finished block folds into, for example `Worked for 2m 13s · 5 tool calls`,
 * `Stopped after 41s · 3 tool calls` or `Failed after 12s · 2 tool calls · 1 failed`.
 */
export function activitySummary(block: ActivityBlock): string {
  const tools = countTools(block);
  const failedTools = block.items.filter((item) => item.kind === 'tool' && item.state === 'error').length;
  const hasReasoning = block.items.some((item) => item.kind === 'reasoning');
  const elapsed = block.durationSec !== null ? formatElapsed(Math.max(1, block.durationSec)) : null;

  let head: string;
  if (block.state === 'stopped') {
    head = elapsed ? `Stopped after ${elapsed}` : 'Stopped';
  } else if (block.state === 'failed') {
    head = elapsed ? `Failed after ${elapsed}` : 'Failed';
  } else if (block.state === 'running') {
    head = elapsed ? `Working for ${elapsed}` : 'Working';
  } else if (tools === 0 && hasReasoning) {
    head = elapsed ? `Thought for ${elapsed}` : 'Thought';
  } else {
    head = elapsed ? `Worked for ${elapsed}` : 'Worked';
  }

  const parts = [head];
  if (tools > 0) parts.push(`${tools} tool call${tools === 1 ? '' : 's'}`);
  if (failedTools > 0) parts.push(`${failedTools} failed`);
  return parts.join(' · ');
}

/**
 * Whether a block's lines are listed. The user's own choice for that block always wins;
 * without one, a running block is open unless activity is hidden, and a finished block is
 * open only in expanded mode.
 */
export function isActivityOpen(
  block: ActivityBlock,
  mode: ActivityDetailMode,
  userChoice: boolean | undefined,
): boolean {
  if (userChoice !== undefined) return userChoice;
  if (block.state === 'running') return mode !== 'hidden';
  return mode === 'expanded';
}

// ---------------------------------------------------------------------------------------
// Turns from stored messages
// ---------------------------------------------------------------------------------------

/** Stored `display_kind` values of gateway notices that arrive in the user role. */
const STATUS_DISPLAY_KINDS: Record<string, string> = {
  model_switch: 'Model changed',
  async_delegation_complete: 'Delegated task finished',
  process_complete: 'Background task finished',
  // Any other turn the gateway starts for itself (a watch event, a status check).
  internal_notification: 'Gateway notice',
};

/**
 * A gateway may store a steer inside a delivery envelope written for the model
 * (`[OUT-OF-BAND USER MESSAGE ...]` ... `[/OUT-OF-BAND USER MESSAGE]`). The user typed
 * only what is inside it.
 */
const STEER_OPEN = '[OUT-OF-BAND USER MESSAGE';
const STEER_CLOSE = '[/OUT-OF-BAND USER MESSAGE]';

export function unwrapSteer(text: string): string {
  const whole = text.trim();
  if (!whole.startsWith(STEER_OPEN) || !whole.endsWith(STEER_CLOSE)) return text;
  const start = whole.indexOf(']') + 1;
  const end = whole.length - STEER_CLOSE.length;
  return start <= end ? whole.slice(start, end).trim() : text;
}

interface OpenTurn {
  turn: Turn;
  /** Tool items of this turn that have no result yet, by item id. */
  pending: Map<string, { item: ToolActivity; calledAt: number | null; callId: string | null }>;
  /** Call ids already used as an item id in this turn. */
  callIds: Set<string>;
  /** Start of the turn, in seconds. */
  startAt: number | null;
  /** Start of the block being filled, in seconds. */
  boundary: number | null;
  /** Start of the open activity block. */
  activityStart: number | null;
  lastAt: number | null;
  serial: number;
  /** Ids of the calls made by the newest assistant message of the turn. */
  lastCalls: Set<string>;
}

function newTurn(id: string): OpenTurn {
  return {
    turn: { id, blocks: [], outcome: 'completed', live: false, startedAtMs: null, needsInput: null },
    pending: new Map(),
    callIds: new Set(),
    startAt: null,
    boundary: null,
    activityStart: null,
    lastAt: null,
    serial: 0,
    lastCalls: new Set(),
  };
}

function openActivity(open: OpenTurn): ActivityBlock {
  const last = open.turn.blocks[open.turn.blocks.length - 1];
  if (last && last.kind === 'activity') return last;
  const block: ActivityBlock = {
    kind: 'activity',
    id: `${open.turn.id}/a${open.serial}`,
    items: [],
    state: 'completed',
    durationSec: null,
  };
  open.serial += 1;
  open.activityStart = open.boundary;
  open.turn.blocks.push(block);
  return block;
}

/**
 * The item id of a tool call: its call id, so a line keeps its state when the live turn becomes
 * the stored one. Some models hand out the same call id again within a turn, and a list with two
 * equal ids cannot be drawn; the repeat gets `fallback`, which is unique to its message.
 */
function toolItemId(open: OpenTurn, callId: string | null | undefined, fallback: string): string {
  if (!callId || open.callIds.has(callId)) return fallback;
  open.callIds.add(callId);
  return callId;
}

/** Ends the open activity block (if any) at `at`, which becomes the next boundary. */
function closeActivity(open: OpenTurn, at: number | null): void {
  const last = open.turn.blocks[open.turn.blocks.length - 1];
  if (last && last.kind === 'activity') {
    last.durationSec = span(open.activityStart, at ?? open.lastAt);
  }
  if (at !== null) open.boundary = at;
}

/**
 * Applies the turn's outcome to its blocks: unanswered tool calls stop "running", empty
 * blocks are dropped, and the last activity block carries a stopped or failed outcome.
 * `ActivityBlock.state` is `running` for every block of a turn that is still running.
 */
function finishTurn(open: OpenTurn, endAt: number | null): Turn | null {
  const turn = open.turn;
  const running = turn.outcome === 'running';
  const last = turn.blocks[turn.blocks.length - 1];
  if (last && last.kind === 'activity' && last.durationSec === null && !running) {
    last.durationSec = span(open.activityStart, endAt ?? open.lastAt);
  }
  if (!running && turn.outcome !== 'completed' && (!last || last.kind !== 'activity')) {
    // The turn stopped or failed outside an activity block: say so on a line of its own.
    openActivity(open);
  }
  if (!running && turn.outcome !== 'completed') {
    // "Stopped after" and "Failed after" state how long the whole turn had been going.
    const final = turn.blocks[turn.blocks.length - 1];
    if (final && final.kind === 'activity') {
      final.durationSec = span(open.startAt ?? open.activityStart, endAt ?? open.lastAt);
    }
  }

  const blocks: TurnBlock[] = [];
  turn.blocks.forEach((block, index) => {
    if (block.kind !== 'activity') {
      blocks.push(block);
      return;
    }
    const isLast = index === turn.blocks.length - 1;
    // While the turn runs, every block of it stays "running" so that nothing folds (and
    // the transcript does not jump) before the turn has ended.
    block.state = running ? 'running' : isLast ? turn.outcome : 'completed';
    if (block.state !== 'running') {
      for (const item of block.items) {
        if (item.kind === 'tool' && item.state === 'running') item.state = 'unknown';
      }
    }
    const keepEmpty = isLast && turn.outcome !== 'completed';
    if (block.items.length > 0 || keepEmpty) blocks.push(block);
  });
  turn.blocks = blocks;
  return blocks.length > 0 ? turn : null;
}

/** Present only on stored bubbles. A render key can contain an index and is never a cutoff. */
export interface SavedBoundary {
  messageId: number | null;
  sessionId?: string;
}

function savedBoundary(msg: PersistedMessage): SavedBoundary {
  const id = typeof msg.id === 'string' && /^[1-9]\d*$/.test(msg.id) ? Number(msg.id) : msg.id;
  return {
    messageId: typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null,
    sessionId: msg.session_id,
  };
}

function messageKey(msg: PersistedMessage, index: number): string {
  return msg.id !== undefined && msg.id !== null ? `m${msg.id}` : `i${index}`;
}

export interface HistoryTurnsOptions {
  /**
   * The messages are of work that is still going (a sub-agent that runs): the last turn is
   * `running`, and the calls its newest assistant message made that have no result yet stay
   * `running`. A call left unanswered by an earlier message is not in flight any more, since
   * a model is only asked again once every result is in, and reads `unknown` as in a stored
   * turn.
   */
  openEnded?: boolean;
}

/**
 * Groups stored messages into turns. A turn starts at a user message; everything up to
 * the next one belongs to it. A window that starts in the middle of a turn yields a first
 * turn without a user bubble.
 */
export function buildHistoryTurns(messages: PersistedMessage[], options: HistoryTurnsOptions = {}): Turn[] {
  const turns: Turn[] = [];
  let open: OpenTurn | null = null;

  const flush = (last = false) => {
    if (!open) return;
    if (last && options.openEnded && open.turn.outcome === 'completed') {
      open.turn.outcome = 'running';
      for (const { item } of open.pending.values()) {
        if (!open.lastCalls.has(item.id)) item.state = 'unknown';
      }
    }
    const done = finishTurn(open, null);
    if (done) turns.push(done);
    open = null;
  };
  const ensure = (key: string): OpenTurn => {
    if (!open) open = newTurn(`orphan-${key}`);
    return open;
  };

  messages.forEach((msg, index) => {
    const role = msg.role ?? 'unknown';
    const kind = msg.display_kind ?? null;
    if (kind === 'hidden') {
      // A stopped turn leaves a hidden row behind that only records the interruption.
      const current = open as OpenTurn | null;
      if (msg.finish_reason === 'interrupted' && current && current.turn.outcome === 'completed') {
        current.turn.outcome = 'stopped';
      }
      return;
    }
    if (role === 'session_meta' || role === 'system') return;

    const key = messageKey(msg, index);
    const at = toSeconds(msg.timestamp);
    const rawParts = extractMessageParts(msg.content);
    const displayParts =
      msg.display_content !== undefined && msg.display_content !== null
        ? extractMessageParts(msg.display_content)
        : null;
    const parts = displayParts
      ? {
          text: displayParts.text,
          images: displayParts.images.length > 0 ? displayParts.images : rawParts.images,
        }
      : rawParts;
    const text = role === 'tool' ? '' : hasNonWhitespace(parts.text) ? parts.text : '';

    if (role === 'user') {
      if (kind === 'steer' && open) {
        if (!text && parts.images.length === 0) return;
        closeActivity(open, at);
        // A steer that carried attachments names them in its text: show them as chips.
        const steer = parseSentSteer(unwrapSteer(text));
        open.turn.blocks.push({
          kind: 'user',
          id: key,
          boundary: savedBoundary(msg),
          text: steer.text,
          images: parts.images,
          files: steer.files,
          pictures: steer.pictures,
          matchText: text,
          steer: true,
          atMs: toTimeMs(at),
        });
        open.lastAt = at ?? open.lastAt;
        return;
      }
      if (!text && parts.images.length === 0) return;
      flush();
      open = newTurn(key);
      open.startAt = at;
      open.boundary = at;
      open.lastAt = at;
      const statusLabel = kind ? STATUS_DISPLAY_KINDS[kind] : undefined;
      if (kind && statusLabel) {
        // A notice from the gateway, not something the user typed: a gray line.
        open.turn.noticeKind = kind;
        const title = msg.display_metadata?.display_text;
        openActivity(open).items.push(noticeItem(`${key}/s`, statusLabel, text, typeof title === 'string' ? title : null, kind));
        return;
      }
      open.turn.blocks.push({
        ...storedUserBlock(key, text, parts.images, toTimeMs(at)),
        boundary: savedBoundary(msg),
      });
      return;
    }

    if (role === 'tool') {
      const current = ensure(key);
      const callId = msg.tool_call_id ?? null;
      const raw = parts.text;
      const unanswered = [...current.pending.values()];
      // The oldest one, for a call id that was handed out more than once.
      let entry = callId ? unanswered.find((candidate) => candidate.callId === callId) : undefined;
      if (!entry) {
        // No id to pair on: the oldest unanswered call of the same tool, if there is one.
        for (const candidate of unanswered) {
          if (!msg.tool_name || candidate.item.name === msg.tool_name) {
            entry = candidate;
            break;
          }
        }
      }
      if (entry) {
        entry.item.result = raw;
        entry.item.state = isToolResultError(raw) ? 'error' : 'done';
        entry.item.durationSec = span(entry.calledAt, at);
        current.pending.delete(entry.item.id);
      } else {
        // A result whose call is outside the loaded window: still one line.
        openActivity(current).items.push({
          kind: 'tool',
          id: toolItemId(current, callId, `${key}/t`),
          name: msg.tool_name ?? 'tool',
          summary: '',
          state: isToolResultError(raw) ? 'error' : 'done',
          durationSec: null,
          args: null,
          result: raw,
        });
      }
      current.lastAt = at ?? current.lastAt;
      return;
    }

    // Assistant (and any other role that carries text): reasoning, then text, then calls.
    const current = ensure(key);
    const reasoning = (msg.reasoning || msg.reasoning_content || '').trim();
    if (reasoning) {
      openActivity(current).items.push({ kind: 'reasoning', id: `${key}/r`, text: reasoning });
    }

    if (kind === 'failed_turn') {
      current.turn.outcome = 'failed';
      if (text) {
        openActivity(current).items.push({
          kind: 'status',
          id: `${key}/s`,
          text: clip(oneLine(text), SUMMARY_LIMIT),
          detail: text.length > SUMMARY_LIMIT || text.includes('\n') ? text : null,
          tone: 'error',
        });
      }
    } else if (text || parts.images.length > 0) {
      closeActivity(current, at);
      current.turn.blocks.push({
        kind: 'reply',
        id: key,
        boundary: role === 'assistant' ? savedBoundary(msg) : undefined,
        text,
        images: parts.images,
        roleLabel: role === 'assistant' ? null : role,
        tokenCount: typeof msg.token_count === 'number' && msg.token_count > 0 ? msg.token_count : null,
        // The gateway writes the row once the model's response is complete.
        atMs: toTimeMs(at),
      });
    }
    if (msg.finish_reason === 'interrupted' && current.turn.outcome === 'completed') {
      current.turn.outcome = 'stopped';
    }

    const calls = msg.tool_calls ?? [];
    current.lastCalls = new Set();
    calls.forEach((call, callIndex) => {
      const rawArgs =
        call.function?.arguments ??
        (call.arguments !== undefined && call.arguments !== null
          ? typeof call.arguments === 'string'
            ? call.arguments
            : JSON.stringify(call.arguments)
          : null);
      const item: ToolActivity = {
        kind: 'tool',
        id: toolItemId(current, call.id, `${key}/c${callIndex}`),
        name: call.function?.name ?? call.name ?? 'tool',
        summary: summarizeToolArgs(rawArgs),
        state: 'running',
        durationSec: null,
        args: rawArgs,
        result: null,
      };
      openActivity(current).items.push(item);
      current.pending.set(item.id, { item, calledAt: at, callId: call.id ?? null });
      current.lastCalls.add(item.id);
    });
    current.lastAt = at ?? current.lastAt;
  });

  flush(true);
  return turns;
}

// ---------------------------------------------------------------------------------------
// Turn from a run in progress
// ---------------------------------------------------------------------------------------

function runOutcome(run: ActiveRunState): TurnOutcome {
  switch (run.status) {
    case 'completed':
      return 'completed';
    case 'cancelled':
      return 'stopped';
    case 'failed':
    case 'interrupted':
      return 'failed';
    default:
      return 'running';
  }
}

/**
 * The gateway reports the reasoning of a model response once that response is complete,
 * so in the event stream it arrives after the text of the same response. A stored message
 * holds them the other way round (reasoning, then text). Reasoning that directly follows
 * text is therefore moved in front of it, which gives a live turn the stored order.
 */
function orderLikeStored(parts: RunPart[]): RunPart[] {
  const ordered = [...parts];
  for (let i = 1; i < ordered.length; i += 1) {
    const previous = ordered[i - 1];
    if (ordered[i].kind === 'reasoning' && (previous.kind === 'text' || previous.kind === 'note')) {
      ordered[i - 1] = ordered[i];
      ordered[i] = previous;
    }
  }
  return ordered;
}

/**
 * The gray line of a gateway notice that starts a turn. The gateway's own wording for a reader
 * (`title`, for example "Subagent Task Completed: …") is the line when there is one, and what
 * the model was given is the detail behind it. Without one the line is the label and the
 * start of that text.
 */
function noticeItem(
  id: string,
  label: string,
  text: string,
  title: string | null = null,
  kind: string | null = null,
): ActivityItem {
  if (kind === 'process_complete') {
    const described = describeProcessCompleteNotice(text, title);
    if (described) {
      return { kind: 'status', id, text: described, detail: text.trim() ? text : null, tone: 'info' };
    }
  }
  const worded = title ? clip(oneLine(title), SUMMARY_LIMIT) : '';
  if (worded) {
    return { kind: 'status', id, text: worded, detail: text.trim() ? text : null, tone: 'info' };
  }
  const summary = clip(oneLine(text), SUMMARY_LIMIT);
  return {
    kind: 'status',
    id,
    text: summary ? `${label}: ${summary}` : label,
    detail: text.length > SUMMARY_LIMIT || text.includes('\n') ? text : null,
    tone: 'info',
  };
}

/** Whether the run was started by a message sent from this window. */
export function isOwnRun(run: Pick<ActiveRunState, 'origin'>): boolean {
  return (run.origin ?? 'user') === 'user';
}

/** The notice kind of a run the gateway started, when it is one shown as a gray line. */
function runNoticeKind(run: ActiveRunState): string | null {
  return run.noticeKind && STATUS_DISPLAY_KINDS[run.noticeKind] ? run.noticeKind : null;
}

/** Id of the turn a run is shown as. */
export function liveTurnId(runId: string): string {
  return `run:${runId}`;
}

/**
 * The user block of a run. Once the gateway accepted the message, it is read from the text that
 * was sent, the same way a stored message is read, so the two look the same.
 */
function liveUserBlock(id: string, run: ActiveRunState): UserBlock {
  const atMs = validTimeMs(run.timing.sentAt ?? run.startedAt);
  if (typeof run.sentText === 'string') {
    const sent = parseSentMessage(run.sentText);
    return {
      kind: 'user',
      id,
      text: sent.text,
      images: [],
      files: sent.files,
      pictures: (run.sentImages ?? []).map((image) => ({
        key: image.hash,
        name: image.name,
        hash: image.hash,
        path: null,
        thumbnail: image.thumbnail,
      })),
      matchText: sentMatchKey(run.sentText),
      steer: false,
      atMs,
    };
  }
  const view = sentViewOfChips(run.attachments);
  return {
    kind: 'user',
    id,
    text: run.userText,
    images: [],
    files: view.files,
    pictures: view.pictures,
    matchText: sentMatchKey(run.userText),
    steer: false,
    atMs,
  };
}

/**
 * Builds the turn of a run from its event timeline. The result has the same shape as the
 * turn `buildHistoryTurns` produces once the gateway has stored that run's messages.
 */
export function buildLiveTurn(run: ActiveRunState): Turn {
  const open = newTurn(liveTurnId(run.runId));
  const turn = open.turn;
  turn.live = true;
  turn.startedAtMs = run.startedAt;
  turn.outcome = runOutcome(run);
  turn.needsInput = run.pendingApproval;
  turn.needsAnswer = Boolean(run.pendingQuestion) && !isRunTerminal(run.status);

  const startSec = run.startedAt / 1000;
  open.startAt = startSec;
  open.boundary = startSec;
  open.lastAt = startSec;
  const noticeKind = runNoticeKind(run);
  if (isOwnRun(run)) {
    turn.blocks.push(liveUserBlock(`${turn.id}/user`, run));
  } else if (noticeKind) {
    turn.noticeKind = noticeKind;
    openActivity(open).items.push(
      noticeItem(`${turn.id}/notice`, STATUS_DISPLAY_KINDS[noticeKind], run.noticeText ?? '', run.noticeTitle ?? null, noticeKind),
    );
  }
  // Any other turn started elsewhere (including a joined inflight turn) has its user message
  // in the stored transcript; `mergeTurns` puts that message in front and deduplicates any
  // already-stored blocks once history is loaded.

  const tools = new Map(run.toolCalls.map((call) => [call.id, call]));
  // Text that may still grow: the newest part of a run that has not ended.
  const growing = isRunTerminal(run.status) ? null : (run.parts[run.parts.length - 1] ?? null);
  const parts = orderLikeStored(run.parts);
  parts.forEach((part) => {
    const at = typeof part.at === 'number' ? part.at / 1000 : null;
    switch (part.kind) {
      case 'text':
      case 'note': {
        if (!part.text.trim()) return;
        const endedAt = part.kind === 'text' && typeof part.endAt === 'number' ? part.endAt / 1000 : at;
        closeActivity(open, endedAt);
        turn.blocks.push({
          kind: 'reply',
          id: `${turn.id}/${part.id}`,
          text: part.text,
          images: [],
          roleLabel: null,
          tokenCount: null,
          // The start while the text is being written, then the time it was finished.
          atMs: validTimeMs(part === growing ? part.at : (endedAt === null ? null : endedAt * 1000)),
        });
        open.lastAt = endedAt ?? open.lastAt;
        return;
      }
      case 'steer': {
        closeActivity(open, at);
        const view = sentViewOfChips(part.attachments ?? []);
        turn.blocks.push({
          kind: 'user',
          id: `${turn.id}/${part.id}`,
          text: part.text,
          images: [],
          files: view.files,
          pictures: view.pictures,
          matchText: part.text,
          steer: true,
          ...(part.heldBy && !isRunTerminal(run.status)
            ? { waitsFor: run.pendingApproval ? ('approval' as const) : ('step' as const) }
            : {}),
          atMs: validTimeMs(part.at),
        });
        open.lastAt = at ?? open.lastAt;
        return;
      }
      case 'reasoning': {
        if (!part.text.trim()) return;
        openActivity(open).items.push({ kind: 'reasoning', id: part.id, text: part.text });
        open.lastAt = at ?? open.lastAt;
        return;
      }
      case 'tool': {
        const call = tools.get(part.id);
        if (!call) return;
        openActivity(open).items.push({
          kind: 'tool',
          id: call.id,
          name: call.tool,
          summary: clip(oneLine(call.preview), SUMMARY_LIMIT),
          state: call.status === 'completed' ? 'done' : call.status,
          durationSec: typeof call.duration === 'number' ? call.duration : null,
          args: call.preview || null,
          result: call.resultPreview ?? null,
        });
        const endSec =
          typeof call.duration === 'number' ? call.startedAt / 1000 + call.duration : call.startedAt / 1000;
        open.lastAt = Math.max(open.lastAt ?? endSec, endSec);
        return;
      }
    }
  });

  const terminal = isRunTerminal(run.status);
  if (terminal && run.error && turn.outcome !== 'completed') {
    openActivity(open).items.push({
      kind: 'status',
      id: `${turn.id}/error`,
      text: clip(oneLine(run.error), SUMMARY_LIMIT),
      detail: run.error.length > SUMMARY_LIMIT || run.error.includes('\n') ? run.error : null,
      tone: 'error',
    });
  }

  const endAt = terminal ? (run.endedAt ?? run.updatedAt) / 1000 : null;
  const finished = finishTurn(open, endAt);
  return finished ?? turn;
}

/** The turn of a message that was sent but has not been accepted by the gateway yet. */
export function buildPendingTurn(text: string, attachments: ChatAttachment[], nowMs: number): Turn {
  const id = 'pending-send';
  const view = sentViewOfChips(attachments);
  return {
    id,
    blocks: [
      {
        kind: 'user',
        id: `${id}/user`,
        text,
        images: [],
        files: view.files,
        pictures: view.pictures,
        matchText: text,
        steer: false,
        atMs: validTimeMs(nowMs),
      },
    ],
    outcome: 'running',
    live: true,
    startedAtMs: nowMs,
    needsInput: null,
  };
}

export interface LiveStatus {
  /** State word: Working, Queued, Reconnecting, Waiting for your approval. */
  label: string;
  /** What is happening right now; may be empty. */
  detail: string;
  /** The turn cannot go on without the user. */
  needsInput: boolean;
}

/** The single status line of a running turn. */
export function describeLiveStatus(run: ActiveRunState): LiveStatus {
  if (run.pendingQuestion && !run.pendingApproval) {
    return {
      label: 'Waiting for your answer',
      detail: oneLine(run.pendingQuestion.question),
      needsInput: true,
    };
  }
  if (run.pendingApproval) {
    const what = run.pendingApproval.command ?? run.pendingApproval.tool ?? run.pendingApproval.description;
    return {
      label: 'Waiting for your approval',
      detail: what ? oneLine(what) : '',
      needsInput: true,
    };
  }
  if (run.error) {
    return { label: 'Reconnecting', detail: oneLine(run.error), needsInput: false };
  }
  if (run.status === 'queued') {
    return { label: 'Queued', detail: 'waiting for the gateway to start the turn', needsInput: false };
  }
  for (let i = run.toolCalls.length - 1; i >= 0; i -= 1) {
    const call = run.toolCalls[i];
    if (call.status === 'running') {
      const preview = oneLine(call.preview);
      return { label: 'Working', detail: preview ? `${call.tool} ${preview}` : call.tool, needsInput: false };
    }
  }
  const last = run.parts[run.parts.length - 1];
  if (last?.kind === 'reasoning') return { label: 'Working', detail: 'thinking', needsInput: false };
  if (last?.kind === 'text') return { label: 'Working', detail: 'writing the reply', needsInput: false };
  return { label: 'Working', detail: 'waiting for the model', needsInput: false };
}

/** What a screen reader is told when the state of the turn in view changes. */
export function describeTurnAnnouncement(turn: Turn | null): string {
  if (!turn) return '';
  if (turn.needsInput) return 'The agent is waiting for your approval.';
  if (turn.needsAnswer) return 'The agent is waiting for your answer.';
  if (turn.outcome === 'running') return 'The agent is working.';
  let last: ActivityBlock | null = null;
  for (const block of turn.blocks) if (block.kind === 'activity') last = block;
  const summary = last ? activitySummary(last) : '';
  if (turn.outcome === 'completed') return summary ? `Finished. ${summary}.` : 'Finished.';
  // The summary of a stopped or failed turn already starts with that word.
  if (summary) return `${summary}.`;
  return turn.outcome === 'stopped' ? 'Stopped.' : 'Failed.';
}

// ---------------------------------------------------------------------------------------
// Stored turns plus the live turn
// ---------------------------------------------------------------------------------------

function normalizeForMatch(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function firstUserBlock(turn: Turn): UserBlock | null {
  const first = turn.blocks[0];
  return first && first.kind === 'user' && !first.steer ? first : null;
}

function numericMessageId(turnId: string): number | null {
  const match = /^m(\d+)$/.exec(turnId);
  return match ? Number(match[1]) : null;
}

export interface LiveMatchContext {
  /** Text of the run's message as it was sent. */
  inputText: string;
  /**
   * Set for a turn that was not sent from this window. There is no sent text to compare, so
   * its stored copy is told by what opens it (the same kind of gateway notice, or a message)
   * and by when it was written (or, for a joined inflight turn, its prompt, shared tool ids,
   * open-turn shape, or overlapping reply text).
   */
  foreign?: {
    noticeKind: string | null;
    joined?: boolean;
    /** Prompt text from `snapshot.inflight.user` for an external joined turn, when known. */
    promptText?: string | null;
    /** Tool call ids observed on a joined run, for matching a stored turn from earlier. */
    toolIds?: readonly string[];
    /** Accumulated reply text on a joined run, for matching a stored turn from earlier. */
    replyText?: string;
  };
  /** The run is shown by its state only, so no stored turn is replaced by it. */
  unmatched?: boolean;
  /** Local start time of the run in milliseconds. */
  startedAtMs: number;
  /**
   * Highest stored message id that was loaded when the run was started, or null when
   * that is not known. A stored message with a higher id was written after the send.
   */
  historyAnchorId: number | null;
  /** Timestamps of the stored turns' user messages in seconds, by turn id. */
  turnStartedAt?: Record<string, number | null>;
}

function joinedPromptsMatch(storedPrompt: string, livePrompt: string): boolean {
  const storedNorm = normalizeForMatch(storedPrompt);
  const liveNorm = normalizeForMatch(sentMatchKey(livePrompt));
  if (!storedNorm || !liveNorm) return false;
  if (storedNorm === liveNorm) return true;
  // `session_link.rs` caps `snapshot.inflight.user` with a trailing ellipsis.
  if (liveNorm.endsWith('…')) {
    const prefix = liveNorm.slice(0, -1).trimEnd();
    return prefix.length > 0 && storedNorm.startsWith(prefix);
  }
  return false;
}

function turnHasToolId(turn: Turn, ids: ReadonlySet<string>): boolean {
  for (const block of turn.blocks) {
    if (block.kind !== 'activity') continue;
    for (const item of block.items) {
      if (item.kind === 'tool' && ids.has(item.id)) return true;
    }
  }
  return false;
}

function turnOverlapsReply(turn: Turn, replyText: string): boolean {
  const liveNorm = normalizeForMatch(replyText);
  if (!liveNorm) return false;
  for (const block of turn.blocks) {
    if (block.kind !== 'reply') continue;
    const storedNorm = normalizeForMatch(block.text);
    if (storedNorm && (storedNorm === liveNorm || liveNorm.startsWith(storedNorm) || storedNorm.startsWith(liveNorm))) {
      return true;
    }
  }
  return false;
}

/**
 * Index of the stored turn that is the live run's own turn, or -1.
 *
 * The gateway stores a run's user message (and its steps) while the run is still going,
 * so reloading history during a run returns the same turn the live view already shows.
 * Only the last stored turn can be that one, and only when its message has the text that
 * was sent and was written after the send.
 */
export function findLiveTurnInHistory(history: Turn[], context: LiveMatchContext): number {
  const index = history.length - 1;
  if (index < 0 || context.unmatched) return -1;
  const turn = history[index];
  if (context.foreign) {
    if ((turn.noticeKind ?? null) !== context.foreign.noticeKind) return -1;
    if (!turn.noticeKind && !firstUserBlock(turn)) return -1;
  } else {
    const user = firstUserBlock(turn);
    if (!user) return -1;
    if (normalizeForMatch(user.matchText) !== normalizeForMatch(sentMatchKey(context.inputText))) return -1;
  }

  const storedId = numericMessageId(turn.id);
  const startedAt = context.turnStartedAt?.[turn.id] ?? null;

  if (context.foreign?.joined) {
    const prompt = context.foreign.promptText?.trim();
    if (prompt && !turn.noticeKind) {
      const user = firstUserBlock(turn);
      return user && joinedPromptsMatch(user.matchText, prompt) ? index : -1;
    }
    if (context.historyAnchorId !== null && storedId !== null && storedId > context.historyAnchorId) {
      return index;
    }
    if (startedAt !== null && startedAt >= context.startedAtMs / 1000 - FOREIGN_MATCH_SLACK_SEC) {
      return index;
    }
    if (context.foreign.toolIds && context.foreign.toolIds.length > 0) {
      if (turnHasToolId(turn, new Set(context.foreign.toolIds))) return index;
    }
    // An in-progress stored turn often has only the user message / notice and tool steps, with no
    // final assistant reply written yet.
    if (!turn.blocks.some((block) => block.kind === 'reply')) {
      return index;
    }
    if (context.foreign.replyText && turnOverlapsReply(turn, context.foreign.replyText)) {
      return index;
    }
    return -1;
  }

  if (context.historyAnchorId !== null && storedId !== null) {
    return storedId > context.historyAnchorId ? index : -1;
  }
  if (context.foreign) {
    // Nothing but the time tells this turn from an earlier one of the same kind.
    if (startedAt === null) return -1;
    return startedAt >= context.startedAtMs / 1000 - FOREIGN_MATCH_SLACK_SEC ? index : -1;
  }
  if (startedAt !== null && startedAt < context.startedAtMs / 1000 - LIVE_MATCH_CLOCK_SLACK_SEC) {
    return -1;
  }
  return index;
}

interface CachedTurnTimes {
  length: number;
  first: PersistedMessage | undefined;
  last: PersistedMessage | undefined;
  times: Record<string, number | null>;
}

const historyTurnTimesCache = new WeakMap<PersistedMessage[], CachedTurnTimes>();

/** Start time in seconds of each stored turn's user message, by turn id. */
export function historyTurnTimes(messages: PersistedMessage[]): Record<string, number | null> {
  const length = messages.length;
  const first = length > 0 ? messages[0] : undefined;
  const last = length > 0 ? messages[length - 1] : undefined;
  const cached = historyTurnTimesCache.get(messages);
  if (cached && cached.length === length && cached.first === first && cached.last === last) {
    return cached.times;
  }
  const times: Record<string, number | null> = {};
  for (let index = 0; index < length; index += 1) {
    const msg = messages[index];
    if (msg.role === 'user') times[messageKey(msg, index)] = toSeconds(msg.timestamp);
  }
  historyTurnTimesCache.set(messages, { length, first, last, times });
  return times;
}

/** Highest numeric id among stored messages, or null. */
export function highestMessageId(messages: PersistedMessage[]): number | null {
  let highest: number | null = null;
  for (const msg of messages) {
    const id = typeof msg.id === 'number' ? msg.id : typeof msg.id === 'string' && /^\d+$/.test(msg.id) ? Number(msg.id) : null;
    if (id !== null && (highest === null || id > highest)) highest = id;
  }
  return highest;
}

function turnReplyText(turn: Turn): string {
  return turn.blocks
    .filter((b): b is ReplyBlock => b.kind === 'reply')
    .map((b) => b.text)
    .join('\n');
}

function turnWrittenAfterAnchor(
  turn: Turn,
  anchorId: number | null,
  startedAtMs: number,
  turnStartedAt: Record<string, number | null> | undefined,
  foreign: boolean,
): boolean {
  const storedId = numericMessageId(turn.id);
  if (anchorId !== null && storedId !== null) {
    return storedId > anchorId;
  }
  const startedAt = turnStartedAt?.[turn.id] ?? null;
  if (foreign) {
    if (startedAt === null) return false;
    return startedAt >= startedAtMs / 1000 - FOREIGN_MATCH_SLACK_SEC;
  }
  if (startedAt !== null && startedAt < startedAtMs / 1000 - LIVE_MATCH_CLOCK_SLACK_SEC) {
    return false;
  }
  return true;
}

function matchesStoredTurn(
  turn: Turn,
  context: LiveMatchContext,
  replyText: string,
  turnStartedAt: Record<string, number | null> | undefined,
): boolean {
  if (!turnWrittenAfterAnchor(turn, context.historyAnchorId, context.startedAtMs, turnStartedAt, Boolean(context.foreign))) {
    return false;
  }
  if (context.foreign) {
    if ((turn.noticeKind ?? null) === context.foreign.noticeKind) {
      if (turn.noticeKind || firstUserBlock(turn)) return true;
    }
  } else {
    const user = firstUserBlock(turn);
    if (user && normalizeForMatch(user.matchText) === normalizeForMatch(sentMatchKey(context.inputText))) {
      return true;
    }
  }
  const normalizedReply = normalizeForMatch(replyText);
  if (normalizedReply) {
    const storedReply = normalizeForMatch(turnReplyText(turn));
    if (storedReply && storedReply === normalizedReply) return true;
  }
  return false;
}

/**
 * Whether a completed run already appears in the reloaded stored transcript.
 *
 * Normal turns persist into session history (and may rewrite the stored prompt on commands
 * such as `/plan`), whereas immediate gateway command replies (e.g. usage text, status,
 * command errors) often settle without writing any rows to session storage.
 */
export function isRunPersistedInHistory(
  run: ActiveRunState,
  history: Turn[],
  messages: PersistedMessage[],
  context: LiveMatchContext,
): boolean {
  if (findLiveTurnInHistory(history, context) !== -1) return true;

  const times = context.turnStartedAt ?? historyTurnTimes(messages);
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const turn = history[i];
    if (matchesStoredTurn(turn, context, run.content, times)) return true;
    if (
      run.persisted === true &&
      turnWrittenAfterAnchor(turn, context.historyAnchorId, context.startedAtMs, times, Boolean(context.foreign))
    ) {
      if (context.historyAnchorId !== null) return true;
      if (messages.length > 0 && (times[turn.id] ?? null) !== null) return true;
      if (messages.length > 0 && Object.values(times).every((t) => t === null)) return true;
    }
  }
  return false;
}

/**
 * Turns a completed, unpersisted run into an in-memory `EphemeralTurn` for the originating
 * session. Returns null when the run produced no visible reply or activity.
 */
export function createEphemeralTurn(
  run: ActiveRunState,
  afterMessageId: number | null,
  afterTurnCount: number,
  matchContext: LiveMatchContext,
): EphemeralTurn | null {
  const built = buildLiveTurn(run);
  const hasVisibleResponse = built.blocks.some((b) => b.kind === 'reply' || b.kind === 'activity');
  if (!hasVisibleResponse) return null;
  const turn: Turn = {
    ...built,
    live: false,
    ephemeral: true,
    startedAtMs: null,
    needsInput: null,
    needsAnswer: false,
  };
  return {
    runId: run.runId,
    afterMessageId,
    afterTurnCount: Math.max(0, afterTurnCount),
    replyText: run.content || turnReplyText(turn),
    persisted: run.persisted === true,
    matchContext,
    turn,
  };
}

/**
 * Drops any in-memory ephemeral turns whose messages have since appeared in stored history.
 */
export function prunePersistedEphemeralTurns(
  ephemeral: readonly EphemeralTurn[],
  history: Turn[],
  messages: PersistedMessage[],
): EphemeralTurn[] {
  if (ephemeral.length === 0) return [];
  const times = historyTurnTimes(messages);
  return ephemeral.filter((entry) => {
    for (let i = history.length - 1; i >= 0; i -= 1) {
      if (matchesStoredTurn(history[i], entry.matchContext, entry.replyText, times)) {
        return false;
      }
      if (
        entry.persisted &&
        entry.afterMessageId !== null &&
        turnWrittenAfterAnchor(history[i], entry.afterMessageId, entry.matchContext.startedAtMs, times, Boolean(entry.matchContext.foreign))
      ) {
        return false;
      }
    }
    return true;
  });
}

function ephemeralInsertIndex(history: Turn[], entry: EphemeralTurn): number {
  if (entry.afterMessageId !== null) {
    for (let i = 0; i < history.length; i += 1) {
      const storedId = numericMessageId(history[i].id);
      if (storedId !== null && storedId > entry.afterMessageId) return i;
    }
    return history.length;
  }
  return Math.min(entry.afterTurnCount, history.length);
}

/**
 * Merge a joined foreign live turn onto its already-persisted stored turn without duplicating
 * blocks or losing earlier stored steps when the gateway's replay ring was truncated.
 */
function mergeJoinedTurn(stored: Turn, live: Turn): Turn {
  const liveToolsById = new Map<string, ToolActivity>();
  for (const block of live.blocks) {
    if (block.kind !== 'activity') continue;
    for (const item of block.items) {
      if (item.kind === 'tool') liveToolsById.set(item.id, item);
    }
  }

  const storedToolIds = new Set<string>();
  const storedReasoning = new Set<string>();
  const storedReplies: string[] = [];
  const storedSteers = new Set<string>();
  const storedStatuses = new Set<string>();
  const storedHasNotice = Boolean(stored.noticeKind);

  const merged: TurnBlock[] = stored.blocks.map((block) => {
    if (block.kind === 'user') {
      if (block.steer) storedSteers.add(normalizeForMatch(block.matchText));
      return block;
    }
    if (block.kind === 'reply') {
      const norm = normalizeForMatch(block.text);
      if (norm) storedReplies.push(norm);
      return block;
    }
    let upgraded = false;
    const items = block.items.map((item) => {
      if (item.kind === 'tool') {
        storedToolIds.add(item.id);
        const liveTool = liveToolsById.get(item.id);
        const canUpgrade =
          liveTool &&
          ((item.state === 'unknown' &&
            (liveTool.state === 'running' || liveTool.state === 'done' || liveTool.state === 'error')) ||
            (item.state === 'running' && (liveTool.state === 'done' || liveTool.state === 'error')));
        if (canUpgrade) {
          upgraded = true;
          return {
            ...item,
            state: liveTool.state,
            durationSec: liveTool.durationSec ?? item.durationSec,
            result: liveTool.result ?? item.result,
          };
        }
        return item;
      }
      if (item.kind === 'reasoning') {
        const norm = normalizeForMatch(item.text);
        if (norm) storedReasoning.add(norm);
        return item;
      }
      storedStatuses.add(`${item.tone}:${normalizeForMatch(item.text)}`);
      return item;
    });
    return upgraded ? { ...block, items } : block;
  });

  const hasStoredUser = firstUserBlock(stored) !== null;

  for (const block of live.blocks) {
    if (block.kind === 'user') {
      if (!block.steer) {
        if (hasStoredUser) continue;
        merged.unshift(block);
        continue;
      }
      const norm = normalizeForMatch(block.matchText);
      if (!block.waitsFor && norm && storedSteers.has(norm)) continue;
      if (norm) storedSteers.add(norm);
      merged.push(block);
      continue;
    }

    if (block.kind === 'reply') {
      const norm = normalizeForMatch(block.text);
      if (!norm || storedReplies.includes(norm)) continue;
      const last = merged[merged.length - 1];
      if (last && last.kind === 'reply') {
        const prevNorm = normalizeForMatch(last.text);
        if (prevNorm && norm.startsWith(prevNorm)) {
          merged[merged.length - 1] = {
            ...last,
            text: block.text,
            atMs: block.atMs ?? last.atMs,
          };
          storedReplies.push(norm);
          continue;
        }
        if (prevNorm && prevNorm.startsWith(norm)) continue;
      }
      if (storedReplies.some((prev) => prev.startsWith(norm))) continue;
      // When the gateway hydrated combined assistant text from `snapshot.inflight.assistant`
      // after an earlier interim reply was already stored before a tool call, strip the
      // already-stored prefix so the earlier reply is never repeated.
      let replyText = block.text;
      for (let i = merged.length - 1; i >= 0; i -= 1) {
        const prior = merged[i];
        if (prior.kind !== 'reply') continue;
        const priorTrimmed = prior.text.trim();
        if (priorTrimmed && replyText.trimStart().startsWith(priorTrimmed)) {
          const offset = replyText.indexOf(priorTrimmed);
          replyText = replyText.slice(offset + priorTrimmed.length).trim();
        }
        break;
      }
      const nextNorm = normalizeForMatch(replyText);
      if (!nextNorm || storedReplies.includes(nextNorm)) continue;
      storedReplies.push(nextNorm);
      merged.push(replyText === block.text ? block : { ...block, text: replyText });
      continue;
    }

    const keptItems: ActivityItem[] = [];
    for (const item of block.items) {
      if (item.kind === 'tool') {
        if (storedToolIds.has(item.id)) continue;
        storedToolIds.add(item.id);
        keptItems.push(item);
      } else if (item.kind === 'reasoning') {
        const norm = normalizeForMatch(item.text);
        if (!norm || storedReasoning.has(norm)) continue;
        storedReasoning.add(norm);
        keptItems.push(item);
      } else {
        if (storedHasNotice && item.id.endsWith('/notice')) continue;
        const key = `${item.tone}:${normalizeForMatch(item.text)}`;
        if (storedStatuses.has(key)) continue;
        storedStatuses.add(key);
        keptItems.push(item);
      }
    }
    if (keptItems.length === 0) continue;

    const last = merged[merged.length - 1];
    if (last && last.kind === 'activity') {
      merged[merged.length - 1] = {
        ...last,
        items: [...last.items, ...keptItems],
        state: block.state,
        durationSec: block.state === 'running' ? null : (block.durationSec ?? last.durationSec),
      };
    } else {
      merged.push({ ...block, items: keptItems });
    }
  }

  const running = live.outcome === 'running';
  let liveFinalDurationSec: number | null = null;
  if (!running && live.outcome !== 'completed') {
    for (let i = live.blocks.length - 1; i >= 0; i -= 1) {
      const b = live.blocks[i];
      if (b.kind === 'activity') {
        liveFinalDurationSec = b.durationSec;
        break;
      }
    }
    const tail = merged[merged.length - 1];
    if (!tail || tail.kind !== 'activity') {
      merged.push({
        kind: 'activity',
        id: `${live.id}/tail`,
        items: [],
        state: live.outcome,
        durationSec: liveFinalDurationSec,
      });
    }
  }

  // Match `finishTurn`: while a turn is running, every activity block stays `running` so
  // nothing folds and the tail block renders `LiveStatusLine` without a stale duration; once
  // ended, earlier blocks are `completed` and the final activity block carries `live.outcome`
  // (and for stopped/failed turns, the whole-turn duration computed on `live`).
  const normalized: TurnBlock[] = merged.map((block, index) => {
    if (block.kind !== 'activity') return block;
    const isLast = index === merged.length - 1;
    const state: TurnOutcome = running ? 'running' : isLast ? live.outcome : 'completed';
    const durationSec =
      running && isLast
        ? null
        : !running && isLast && live.outcome !== 'completed'
          ? (liveFinalDurationSec ?? block.durationSec)
          : block.durationSec;
    const needsToolSettle = state !== 'running' && block.items.some((i) => i.kind === 'tool' && i.state === 'running');
    if (block.state === state && block.durationSec === durationSec && !needsToolSettle) {
      return block;
    }
    const items = needsToolSettle
      ? block.items.map((item) =>
          item.kind === 'tool' && item.state === 'running' ? { ...item, state: 'unknown' as const } : item,
        )
      : block.items;
    return { ...block, items, state, durationSec };
  });

  return {
    ...live,
    blocks: normalized,
    noticeKind: stored.noticeKind ?? live.noticeKind,
  };
}

/**
 * The turns to show: stored turns, any unpersisted in-memory turns in chronological order,
 * and then the live turn. A stored copy of the live turn is left out, so a message is never
 * shown twice.
 */
export function mergeTurns(
  history: Turn[],
  live: Turn | null,
  context: LiveMatchContext | null,
  ephemeral: readonly EphemeralTurn[] = [],
): Turn[] {
  let base: Turn[] = history;
  if (ephemeral.length > 0) {
    const liveId = live?.id ?? null;
    const activeEphemeral = ephemeral.filter((entry) => entry.turn.id !== liveId);
    if (activeEphemeral.length > 0) {
      const buckets = new Map<number, Turn[]>();
      for (const entry of activeEphemeral) {
        const slot = ephemeralInsertIndex(history, entry);
        const list = buckets.get(slot);
        if (list) list.push(entry.turn);
        else buckets.set(slot, [entry.turn]);
      }
      const combined: Turn[] = [];
      for (let i = 0; i <= history.length; i += 1) {
        const before = buckets.get(i);
        if (before) combined.push(...before);
        if (i < history.length) combined.push(history[i]);
      }
      base = combined;
    }
  }

  if (!live) return base;
  if (!context) return [...base, live];
  const duplicate = findLiveTurnInHistory(history, context);
  if (duplicate === -1) return [...base, live];
  const duplicateTurn = history[duplicate];
  const duplicateInBase = base.indexOf(duplicateTurn);
  if (duplicateInBase === -1) return [...base, live];
  if (context.foreign?.joined) {
    const shown = mergeJoinedTurn(duplicateTurn, live);
    return [...base.slice(0, duplicateInBase), shown, ...base.slice(duplicateInBase + 1)];
  }
  // A turn another client started streams without its message: keep the stored one in front.
  const message = context.foreign && !live.noticeKind ? firstUserBlock(duplicateTurn) : null;
  const shown = message && live.blocks[0]?.kind !== 'user' ? { ...live, blocks: [message, ...live.blocks] } : live;
  return [...base.slice(0, duplicateInBase), shown, ...base.slice(duplicateInBase + 1)];
}

/** Match context of a run, for `mergeTurns`. */
export function liveMatchContext(
  run: ActiveRunState,
  historyAnchorId: number | null,
  messages: PersistedMessage[],
  turnStartedAt?: Record<string, number | null>,
): LiveMatchContext {
  const own = isOwnRun(run);
  const noticeKind = runNoticeKind(run);
  const joined = !own && run.joined === true;
  return {
    inputText: own ? (run.sentText ?? run.userText) : '',
    foreign: own
      ? undefined
      : {
          noticeKind,
          ...(joined
            ? {
                joined: true,
                promptText: noticeKind === null ? (run.noticeText ?? null) : null,
                toolIds: run.toolCalls.map((call) => call.id),
                replyText: run.content,
              }
            : {}),
        },
    startedAtMs: run.startedAt,
    historyAnchorId,
    turnStartedAt: turnStartedAt ?? historyTurnTimes(messages),
  };
}

/**
 * Carries the user's fold choices of a live turn over to the stored turn that replaces
 * it once the run has ended and history has been reloaded. Block ids differ only in the
 * turn id prefix, so the choices move block by block.
 */
export function carryFoldChoices(
  choices: Record<string, boolean>,
  fromTurnId: string,
  toTurnId: string,
): Record<string, boolean> {
  const prefix = `${fromTurnId}/`;
  let next: Record<string, boolean> | null = null;
  for (const [key, value] of Object.entries(choices)) {
    if (!key.startsWith(prefix)) continue;
    next ??= { ...choices };
    delete next[key];
    next[`${toTurnId}/${key.slice(prefix.length)}`] = value;
  }
  return next ?? choices;
}
