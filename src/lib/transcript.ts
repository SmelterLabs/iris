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
    label: 'Compact',
    description:
      'Activity is listed while the agent works, then folds into one summary line when the turn ends.',
  },
  {
    id: 'expanded',
    label: 'Expanded',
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

/** One line saying what a tool call is about, from its arguments. */
export function summarizeToolArgs(rawArgs: unknown): string {
  if (rawArgs == null || rawArgs === '') return '';
  let args: unknown = rawArgs;
  if (typeof rawArgs === 'string') {
    const parsed = parseJsonObject(rawArgs);
    if (!parsed) return clip(oneLine(rawArgs), SUMMARY_LIMIT);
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
    if (typeof value === 'string' && value.trim()) return clip(oneLine(value), SUMMARY_LIMIT);
  }
  const keys = Object.keys(record);
  if (keys.length === 0) return '';
  return clip(oneLine(JSON.stringify(record)), SUMMARY_LIMIT);
}

/**
 * Whether a stored tool result reports a failure. Judged by the top-level shape of a JSON
 * result only (a non-zero `exit_code`, `success: false`, or an `error` field), never by
 * searching the text, so output that merely mentions an error does not count.
 */
export function isToolResultError(raw: string | null | undefined): boolean {
  if (!raw) return false;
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

const DETAIL_JSON_FAST_THRESHOLD = ACTIVITY_DETAIL_LIMIT;
const DETAIL_RESULT_TAIL_WINDOW = 4_096;
const DETAIL_RESULT_CONTAINER_SCAN = 4_096;
const DETAIL_RESULT_KEY_LIMIT = 128;
const DETAIL_RESULT_CWD_LIMIT = 4_096;
const DETAIL_RESULT_SECTION_KEYS = ['output', 'stdout', 'stderr', 'error', 'result', 'content'] as const;
type DetailResultSectionKey = (typeof DETAIL_RESULT_SECTION_KEYS)[number];
const DETAIL_RESULT_SECTION_SET: ReadonlySet<string> = new Set(DETAIL_RESULT_SECTION_KEYS);

let detailIndentCache = '  '.repeat(32);

function detailIndent(depth: number): string {
  const needed = depth * 2;
  while (detailIndentCache.length < needed) detailIndentCache += detailIndentCache;
  return detailIndentCache.slice(0, needed);
}

function formatDetailTruncation(prefix: string, rest: number): string {
  return `${prefix}\n… ${Math.max(1, rest).toLocaleString('en-US')} more characters not shown`;
}

function clipDetail(text: string): string {
  if (text.length <= ACTIVITY_DETAIL_LIMIT) return text;
  return formatDetailTruncation(text.slice(0, ACTIVITY_DETAIL_LIMIT), text.length - ACTIVITY_DETAIL_LIMIT);
}

function isDetailJsonWs(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

function isDetailTrimWs(raw: string, i: number): boolean {
  const c = raw.charCodeAt(i);
  if (c === 32 || (c >= 9 && c <= 13)) return true;
  return c >= 160 && /\s/.test(raw[i]);
}

function skipDetailWs(raw: string, pos: number, end: number): number {
  while (pos < end && isDetailJsonWs(raw.charCodeAt(pos))) pos += 1;
  return pos;
}

function skipDetailWsBack(raw: string, pos: number, min: number): number {
  while (pos >= min && isDetailJsonWs(raw.charCodeAt(pos))) pos -= 1;
  return pos;
}

function detailJsonObjectBounds(raw: string): [number, number] | null {
  let start = 0;
  let end = raw.length;
  while (start < end && isDetailTrimWs(raw, start)) start += 1;
  while (end > start && isDetailTrimWs(raw, end - 1)) end -= 1;
  if (end - start < 2) return null;
  if (raw.charCodeAt(start) !== 123 /* '{' */ || raw.charCodeAt(end - 1) !== 125 /* '}' */) return null;
  return [start, end];
}

function isDetailEscapedQuote(raw: string, quotePos: number): boolean {
  let i = quotePos - 1;
  let slashes = 0;
  while (i >= 0 && raw.charCodeAt(i) === 92 /* '\\' */) {
    slashes += 1;
    i -= 1;
  }
  return (slashes & 1) === 1;
}

function detailValidTailEnd(raw: string, start: number, end: number): boolean {
  const last = skipDetailWsBack(raw, end - 2, start + 1);
  if (last < start + 1) return true; // empty `{}`
  const c = raw.charCodeAt(last);
  return (
    (c === 34 /* '"' */ && !isDetailEscapedQuote(raw, last)) ||
    c === 125 /* '}' */ ||
    c === 93 /* ']' */ ||
    (c >= 48 && c <= 57) ||
    c === 101 /* 'e' */ ||
    c === 108 /* 'l' */
  );
}

function detailHexVal(c: number): number {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 65 && c <= 70) return c - 55;
  if (c >= 97 && c <= 102) return c - 87;
  return -1;
}

function detailParseHex4(raw: string, pos: number, end: number): number {
  if (pos + 4 > end) return -1;
  const a = detailHexVal(raw.charCodeAt(pos));
  const b = detailHexVal(raw.charCodeAt(pos + 1));
  const c = detailHexVal(raw.charCodeAt(pos + 2));
  const d = detailHexVal(raw.charCodeAt(pos + 3));
  if ((a | b | c | d) < 0) return -1;
  return (a << 12) | (b << 8) | (c << 4) | d;
}

const DETAIL_BS = String.fromCharCode(92);

function detailHex4Lower(cp: number): string {
  return cp.toString(16).padStart(4, '0');
}

function detailCanonicalBmp(cp: number): string {
  switch (cp) {
    case 8: return `${DETAIL_BS}b`;
    case 9: return `${DETAIL_BS}t`;
    case 10: return `${DETAIL_BS}n`;
    case 12: return `${DETAIL_BS}f`;
    case 13: return `${DETAIL_BS}r`;
    case 34: return `${DETAIL_BS}"`;
    case 92: return `${DETAIL_BS}${DETAIL_BS}`;
    default:
      return cp < 0x20 ? `${DETAIL_BS}u${detailHex4Lower(cp)}` : String.fromCharCode(cp);
  }
}

function detailScanNumber(raw: string, start: number, end: number): { end: number; needsNorm: boolean } | null {
  let i = start;
  let needsNorm = false;
  if (raw.charCodeAt(i) === 45 /* '-' */) {
    i += 1;
    if (i >= end) return null;
  }
  const firstDigit = raw.charCodeAt(i);
  if (firstDigit === 48 /* '0' */) {
    i += 1;
    if (i - start === 2) needsNorm = true; // `-0` -> `0`
  } else if (firstDigit >= 49 && firstDigit <= 57) {
    i += 1;
    while (i < end) {
      const c = raw.charCodeAt(i);
      if (c < 48 || c > 57) break;
      i += 1;
    }
  } else {
    return null;
  }
  if (i < end && raw.charCodeAt(i) === 46 /* '.' */) {
    needsNorm = true;
    i += 1;
    if (i >= end) return null;
    const fd = raw.charCodeAt(i);
    if (fd < 48 || fd > 57) return null;
    i += 1;
    while (i < end) {
      const c = raw.charCodeAt(i);
      if (c < 48 || c > 57) break;
      i += 1;
    }
  }
  if (i < end && (raw.charCodeAt(i) === 101 /* 'e' */ || raw.charCodeAt(i) === 69 /* 'E' */)) {
    needsNorm = true;
    i += 1;
    if (i < end && (raw.charCodeAt(i) === 43 /* '+' */ || raw.charCodeAt(i) === 45 /* '-' */)) i += 1;
    if (i >= end) return null;
    const ed = raw.charCodeAt(i);
    if (ed < 48 || ed > 57) return null;
    i += 1;
    while (i < end) {
      const c = raw.charCodeAt(i);
      if (c < 48 || c > 57) break;
      i += 1;
    }
  }
  if (i < end) {
    const next = raw.charCodeAt(i);
    if (!isDetailJsonWs(next) && next !== 44 && next !== 125 && next !== 93) return null;
  }
  if (i - start > 15) needsNorm = true;
  return { end: i, needsNorm };
}

export interface BoundedJsonFormatResult {
  text: string;
  truncated: boolean;
  charsScanned: number;
}

/**
 * Streams a JSON object directly into 2-space pretty-printed output and stops as soon as
 * `limit` characters have been emitted, avoiding full `JSON.parse` + `JSON.stringify` on
 * multi-hundred-KB / multi-MB tool payloads. Validates JSON syntax up to the cut and at
 * the closing edge; returns `null` on invalid JSON so callers fall back to raw text.
 *
 * Note: syntax errors buried strictly after the `limit`-character cut (and before the
 * validated closing edge) are not inspected so work remains O(limit).
 */
export function formatJsonObjectBounded(
  raw: string,
  limit = ACTIVITY_DETAIL_LIMIT,
): BoundedJsonFormatResult | null {
  const bounds = detailJsonObjectBounds(raw);
  if (!bounds) return null;
  const [start, end] = bounds;
  if (!detailValidTailEnd(raw, start, end)) return null;

  const chunks: string[] = [];
  let outLen = 0;
  let exceeded = false;
  let excess = 0;

  const emit = (s: string): boolean => {
    if (s.length === 0) return true;
    if (outLen + s.length <= limit) {
      chunks.push(s);
      outLen += s.length;
      return true;
    }
    const take = limit - outLen;
    if (take > 0) chunks.push(s.slice(0, take));
    excess = outLen + s.length - limit;
    outLen = limit;
    exceeded = true;
    return false;
  };

  const emitJsonString = (strStart: number): number => {
    let p = strStart + 1;
    if (!emit('"')) return p;
    while (p < end && !exceeded) {
      const runStart = p;
      const maxRun = limit - outLen + 1;
      while (p < end) {
        const c = raw.charCodeAt(p);
        if (c === 34 /* '"' */ || (c >= 0xd800 && c <= 0xdfff)) break;
        if (c === 92 /* '\\' */) {
          if (p + 1 >= end) return -1;
          const esc = raw.charCodeAt(p + 1);
          if (
            esc === 34 ||
            esc === 92 ||
            esc === 98 ||
            esc === 102 ||
            esc === 110 ||
            esc === 114 ||
            esc === 116
          ) {
            p += 2;
            if (p - runStart >= maxRun) break;
            continue;
          }
          break;
        }
        if (c < 0x20) return -1;
        p += 1;
        if (p - runStart >= maxRun) break;
      }
      if (p > runStart) {
        if (!emit(raw.slice(runStart, p))) return p - excess;
      }
      if (p >= end) return -1;
      const c = raw.charCodeAt(p);
      if (c === 34 /* '"' */) {
        p += 1;
        emit('"');
        return p;
      }
      if (c === 92 /* '\\' */) {
        if (p + 1 >= end) return -1;
        const esc = raw.charCodeAt(p + 1);
        if (esc === 47 /* '/' */) {
          p += 2;
          if (!emit('/')) return p;
        } else if (esc === 117 /* 'u' */) {
          const cp = detailParseHex4(raw, p + 2, end);
          if (cp < 0) return -1;
          p += 6;
          if (cp >= 0xd800 && cp <= 0xdbff) {
            let low = -1;
            if (p + 6 <= end && raw.charCodeAt(p) === 92 && raw.charCodeAt(p + 1) === 117) {
              const cand = detailParseHex4(raw, p + 2, end);
              if (cand >= 0xdc00 && cand <= 0xdfff) {
                low = cand;
                p += 6;
              }
            } else if (p < end) {
              const cand = raw.charCodeAt(p);
              if (cand >= 0xdc00 && cand <= 0xdfff) {
                low = cand;
                p += 1;
              }
            }
            const out = low >= 0 ? String.fromCharCode(cp, low) : `${DETAIL_BS}u${detailHex4Lower(cp)}`;
            if (!emit(out)) return p;
          } else if (cp >= 0xdc00 && cp <= 0xdfff) {
            if (!emit(`${DETAIL_BS}u${detailHex4Lower(cp)}`)) return p;
          } else {
            if (!emit(detailCanonicalBmp(cp))) return p;
          }
        } else {
          return -1;
        }
      } else {
        // Literal UTF-16 surrogate in input.
        if (c <= 0xdbff && p + 1 < end) {
          const next = raw.charCodeAt(p + 1);
          if (next >= 0xdc00 && next <= 0xdfff) {
            p += 2;
            if (!emit(raw.slice(p - 2, p))) return p;
            continue;
          }
          if (next === 92 && p + 7 <= end && raw.charCodeAt(p + 2) === 117) {
            const cand = detailParseHex4(raw, p + 3, end);
            if (cand >= 0xdc00 && cand <= 0xdfff) {
              p += 7;
              if (!emit(String.fromCharCode(c, cand))) return p;
              continue;
            }
          }
        }
        p += 1;
        if (!emit(`${DETAIL_BS}u${detailHex4Lower(c)}`)) return p;
      }
    }
    return p;
  };

  // Explicit container stack (1 = object, 2 = array) avoids recursion overflow on deep JSON.
  const stack: number[] = [];
  // 0 = VALUE, 1 = OBJ_KEY, 2 = AFTER_VALUE
  let expect = 0;
  let pos = start;

  while (!exceeded) {
    pos = skipDetailWs(raw, pos, end);
    if (expect === 0) {
      if (pos >= end) return null;
      const c = raw.charCodeAt(pos);
      if (c === 123 /* '{' */) {
        pos = skipDetailWs(raw, pos + 1, end);
        if (pos < end && raw.charCodeAt(pos) === 125 /* '}' */) {
          pos += 1;
          emit('{}');
          expect = 2;
        } else {
          stack.push(1);
          emit(`{\n${detailIndent(stack.length)}`);
          expect = 1;
        }
      } else if (c === 91 /* '[' */) {
        pos = skipDetailWs(raw, pos + 1, end);
        if (pos < end && raw.charCodeAt(pos) === 93 /* ']' */) {
          pos += 1;
          emit('[]');
          expect = 2;
        } else {
          stack.push(2);
          emit(`[\n${detailIndent(stack.length)}`);
          expect = 0;
        }
      } else if (c === 34 /* '"' */) {
        const next = emitJsonString(pos);
        if (next < 0) return null;
        pos = next;
        expect = 2;
      } else if (c === 116 /* 't' */) {
        if (!raw.startsWith('true', pos)) return null;
        pos += 4;
        if (pos < end) {
          const next = raw.charCodeAt(pos);
          if (!isDetailJsonWs(next) && next !== 44 && next !== 125 && next !== 93) return null;
        }
        emit('true');
        expect = 2;
      } else if (c === 102 /* 'f' */) {
        if (!raw.startsWith('false', pos)) return null;
        pos += 5;
        if (pos < end) {
          const next = raw.charCodeAt(pos);
          if (!isDetailJsonWs(next) && next !== 44 && next !== 125 && next !== 93) return null;
        }
        emit('false');
        expect = 2;
      } else if (c === 110 /* 'n' */) {
        if (!raw.startsWith('null', pos)) return null;
        pos += 4;
        if (pos < end) {
          const next = raw.charCodeAt(pos);
          if (!isDetailJsonWs(next) && next !== 44 && next !== 125 && next !== 93) return null;
        }
        emit('null');
        expect = 2;
      } else if (c === 45 /* '-' */ || (c >= 48 && c <= 57)) {
        const num = detailScanNumber(raw, pos, end);
        if (!num) return null;
        const slice = raw.slice(pos, num.end);
        pos = num.end;
        if (num.needsNorm) {
          const parsed = Number(slice);
          emit(Number.isFinite(parsed) ? String(parsed) : 'null');
        } else {
          emit(slice);
        }
        expect = 2;
      } else {
        return null;
      }
    } else if (expect === 1) {
      if (pos >= end || raw.charCodeAt(pos) !== 34 /* '"' */) return null;
      const next = emitJsonString(pos);
      if (next < 0) return null;
      pos = next;
      if (exceeded) break;
      pos = skipDetailWs(raw, pos, end);
      if (pos >= end || raw.charCodeAt(pos) !== 58 /* ':' */) return null;
      pos += 1;
      emit(': ');
      expect = 0;
    } else {
      if (stack.length === 0) {
        if (pos !== end) return null;
        break;
      }
      if (pos >= end) return null;
      const top = stack[stack.length - 1];
      const c = raw.charCodeAt(pos);
      if (c === 44 /* ',' */) {
        pos += 1;
        emit(`,\n${detailIndent(stack.length)}`);
        expect = top === 1 ? 1 : 0;
      } else if ((top === 1 && c === 125 /* '}' */) || (top === 2 && c === 93 /* ']' */)) {
        pos += 1;
        stack.pop();
        emit(`\n${detailIndent(stack.length)}${top === 1 ? '}' : ']'}`);
        expect = 2;
      } else {
        return null;
      }
    }
  }

  const joined = chunks.join('');
  if (exceeded) {
    return {
      text: formatDetailTruncation(joined, Math.max(excess, end - pos)),
      truncated: true,
      charsScanned: pos - start,
    };
  }
  return { text: joined, truncated: false, charsScanned: pos - start };
}

interface DetailDecodedString {
  value: string;
  end: number;
  closed: boolean;
}

function detailDecodeBoundedString(
  raw: string,
  quoteStart: number,
  end: number,
  maxDecoded: number,
): DetailDecodedString | null {
  let p = quoteStart + 1;
  const parts: string[] = [];
  let decodedLen = 0;
  while (p < end) {
    const runStart = p;
    const rem = maxDecoded - decodedLen;
    while (p < end) {
      const c = raw.charCodeAt(p);
      if (c === 34 /* '"' */ || c === 92 /* '\\' */) break;
      if (c < 0x20) return null;
      p += 1;
      if (p - runStart >= rem) break;
    }
    if (p > runStart) {
      parts.push(raw.slice(runStart, p));
      decodedLen += p - runStart;
      if (decodedLen >= maxDecoded) {
        if (p < end && raw.charCodeAt(p) === 34) {
          return { value: parts.join(''), end: p + 1, closed: true };
        }
        return { value: parts.join(''), end: p, closed: false };
      }
    }
    if (p >= end) return null;
    const c = raw.charCodeAt(p);
    if (c === 34 /* '"' */) {
      return { value: parts.join(''), end: p + 1, closed: true };
    }
    if (p + 1 >= end) return null;
    const esc = raw.charCodeAt(p + 1);
    let ch: string;
    switch (esc) {
      case 34: ch = '"'; p += 2; break;
      case 92: ch = DETAIL_BS; p += 2; break;
      case 47: ch = '/'; p += 2; break;
      case 98: ch = '\b'; p += 2; break;
      case 102: ch = '\f'; p += 2; break;
      case 110: ch = '\n'; p += 2; break;
      case 114: ch = '\r'; p += 2; break;
      case 116: ch = '\t'; p += 2; break;
      case 117: {
        const cp = detailParseHex4(raw, p + 2, end);
        if (cp < 0) return null;
        ch = String.fromCharCode(cp);
        p += 6;
        break;
      }
      default:
        return null;
    }
    parts.push(ch);
    decodedLen += 1;
    if (decodedLen >= maxDecoded) {
      if (p < end && raw.charCodeAt(p) === 34) {
        return { value: parts.join(''), end: p + 1, closed: true };
      }
      return { value: parts.join(''), end: p, closed: false };
    }
  }
  return null;
}

function detailSkipBoundedString(raw: string, quoteStart: number, end: number, maxRaw: number): number {
  const limit = Math.min(end, quoteStart + 1 + maxRaw);
  let p = quoteStart + 1;
  while (p < limit) {
    const c = raw.charCodeAt(p);
    if (c === 34 /* '"' */) return p + 1;
    if (c === 92 /* '\\' */) {
      if (p + 1 >= end) return -2;
      const esc = raw.charCodeAt(p + 1);
      if (esc === 117) {
        if (detailParseHex4(raw, p + 2, end) < 0) return -2;
        p += 6;
      } else if (
        esc === 34 || esc === 92 || esc === 47 || esc === 98 ||
        esc === 102 || esc === 110 || esc === 114 || esc === 116
      ) {
        p += 2;
      } else {
        return -2;
      }
      continue;
    }
    if (c < 0x20) return -2;
    p += 1;
  }
  return p >= end ? -2 : -1; // -1 = oversized, -2 = invalid
}

function detailSkipBoundedContainer(raw: string, start: number, end: number, maxRaw: number): number {
  const limit = Math.min(end, start + maxRaw);
  let p = start;
  let depth = 0;
  let inStr = false;
  while (p < limit) {
    const c = raw.charCodeAt(p);
    if (inStr) {
      if (c === 34) inStr = false;
      else if (c === 92) {
        p += 2;
        continue;
      } else if (c < 0x20) {
        return -2;
      }
      p += 1;
      continue;
    }
    if (c === 34) {
      inStr = true;
    } else if (c === 123 || c === 91) {
      depth += 1;
    } else if (c === 125 || c === 93) {
      depth -= 1;
      if (depth === 0) return p + 1;
      if (depth < 0) return -2;
    }
    p += 1;
  }
  return p >= end ? -2 : -1;
}

function detailScanStringBack(raw: string, closePos: number, min: number): number {
  let p = closePos - 1;
  while (p >= min) {
    const c = raw.charCodeAt(p);
    if (c < 0x20) return -2;
    if (c === 34 && !isDetailEscapedQuote(raw, p)) return p;
    p -= 1;
  }
  return -1;
}

function detailScanContainerBack(raw: string, closePos: number, min: number): number {
  let p = closePos;
  let depth = 0;
  while (p >= min) {
    const c = raw.charCodeAt(p);
    if (c === 34) {
      const open = detailScanStringBack(raw, p, min);
      if (open < 0) return open;
      p = open - 1;
      continue;
    }
    if (c === 125 || c === 93) {
      depth += 1;
    } else if (c === 123 || c === 91) {
      depth -= 1;
      if (depth === 0) return p;
      if (depth < 0) return -2;
    }
    p -= 1;
  }
  return -1;
}

function isDetailPrimitiveChar(c: number): boolean {
  return (
    (c >= 48 && c <= 57) ||
    (c >= 97 && c <= 122) ||
    c === 45 ||
    c === 43 ||
    c === 46 ||
    c === 69
  );
}

function detailValidatePrimitive(raw: string, start: number, end: number): 'number' | 'other' | null {
  const len = end - start;
  if (len <= 0 || len > 512) return null;
  const first = raw.charCodeAt(start);
  if (first === 116) return len === 4 && raw.startsWith('true', start) ? 'other' : null;
  if (first === 102) return len === 5 && raw.startsWith('false', start) ? 'other' : null;
  if (first === 110) return len === 4 && raw.startsWith('null', start) ? 'other' : null;
  const num = detailScanNumber(raw, start, end);
  return num && num.end === end ? 'number' : null;
}

interface DetailSectionEntry {
  value: string;
  truncated: boolean;
  stoppedPos: number;
}

/**
 * Bounded fast path for `formatToolResult` on payloads larger than `ACTIVITY_DETAIL_LIMIT`.
 * Reads top-level metadata (`exit_code`, `cwd`) and section strings (`output`, `stdout`,
 * `stderr`, `error`, `result`, `content`) from the object's head and tail without parsing
 * multi-megabyte values in the middle, falling back to `formatJsonObjectBounded` when no
 * non-empty section string is present.
 */
function formatLargeToolResult(raw: string): { meta: string | null; body: string } {
  const bounds = detailJsonObjectBounds(raw);
  if (!bounds) return { meta: null, body: clipDetail(raw) };
  const [start, end] = bounds;
  if (!detailValidTailEnd(raw, start, end)) return { meta: null, body: clipDetail(raw) };

  const bodyEnd = end - 1;
  let exitCode: number | null = null;
  let cwd: string | null = null;
  const sectionMap = new Map<DetailResultSectionKey, DetailSectionEntry>();

  let pos = skipDetailWs(raw, start + 1, bodyEnd);
  let headStopped = false;
  let headStopBoundary = pos;

  while (pos < bodyEnd) {
    if (raw.charCodeAt(pos) !== 34 /* '"' */) return { meta: null, body: clipDetail(raw) };
    const keyTok = detailDecodeBoundedString(raw, pos, bodyEnd, DETAIL_RESULT_KEY_LIMIT);
    if (!keyTok || !keyTok.closed) {
      if (!keyTok) return { meta: null, body: clipDetail(raw) };
      headStopped = true;
      headStopBoundary = pos;
      break;
    }
    const colon = skipDetailWs(raw, keyTok.end, bodyEnd);
    if (colon >= bodyEnd || raw.charCodeAt(colon) !== 58 /* ':' */) {
      return { meta: null, body: clipDetail(raw) };
    }
    const valStart = skipDetailWs(raw, colon + 1, bodyEnd);
    if (valStart >= bodyEnd) return { meta: null, body: clipDetail(raw) };
    const key = keyTok.value;
    const vc = raw.charCodeAt(valStart);

    if (vc === 34 /* '"' */) {
      if (DETAIL_RESULT_SECTION_SET.has(key)) {
        const strTok = detailDecodeBoundedString(raw, valStart, bodyEnd, ACTIVITY_DETAIL_LIMIT + 1);
        if (!strTok) return { meta: null, body: clipDetail(raw) };
        if (strTok.closed) {
          if (strTok.value.length > 0) {
            sectionMap.set(key as DetailResultSectionKey, {
              value: strTok.value,
              truncated: false,
              stoppedPos: strTok.end,
            });
          } else {
            sectionMap.delete(key as DetailResultSectionKey);
          }
          pos = skipDetailWs(raw, strTok.end, bodyEnd);
        } else {
          sectionMap.set(key as DetailResultSectionKey, {
            value: strTok.value,
            truncated: true,
            stoppedPos: strTok.end,
          });
          headStopped = true;
          headStopBoundary = valStart + 1;
          break;
        }
      } else if (key === 'cwd') {
        const strTok = detailDecodeBoundedString(raw, valStart, bodyEnd, DETAIL_RESULT_CWD_LIMIT);
        if (!strTok) return { meta: null, body: clipDetail(raw) };
        if (strTok.closed) {
          cwd = strTok.value.length > 0 ? strTok.value : null;
          pos = skipDetailWs(raw, strTok.end, bodyEnd);
        } else {
          headStopped = true;
          headStopBoundary = valStart + 1;
          break;
        }
      } else {
        if (key === 'exit_code') exitCode = null;
        const skipEnd = detailSkipBoundedString(raw, valStart, bodyEnd, DETAIL_RESULT_CONTAINER_SCAN);
        if (skipEnd === -2) return { meta: null, body: clipDetail(raw) };
        if (skipEnd === -1) {
          headStopped = true;
          headStopBoundary = valStart + 1;
          break;
        }
        pos = skipDetailWs(raw, skipEnd, bodyEnd);
      }
    } else if (vc === 123 /* '{' */ || vc === 91 /* '[' */) {
      if (key === 'exit_code') exitCode = null;
      else if (key === 'cwd') cwd = null;
      else if (DETAIL_RESULT_SECTION_SET.has(key)) sectionMap.delete(key as DetailResultSectionKey);
      const cEnd = detailSkipBoundedContainer(raw, valStart, bodyEnd, DETAIL_RESULT_CONTAINER_SCAN);
      if (cEnd === -2) return { meta: null, body: clipDetail(raw) };
      if (cEnd === -1) {
        headStopped = true;
        headStopBoundary = valStart + 1;
        break;
      }
      pos = skipDetailWs(raw, cEnd, bodyEnd);
    } else if (vc === 45 || (vc >= 48 && vc <= 57) || vc === 116 || vc === 102 || vc === 110) {
      let valEnd = valStart + 1;
      while (valEnd < bodyEnd) {
        const c = raw.charCodeAt(valEnd);
        if (isDetailJsonWs(c) || c === 44 || c === 125 || c === 93) break;
        valEnd += 1;
      }
      const kind = detailValidatePrimitive(raw, valStart, valEnd);
      if (!kind) return { meta: null, body: clipDetail(raw) };
      if (key === 'exit_code') {
        exitCode = kind === 'number' ? Number(raw.slice(valStart, valEnd)) : null;
      } else if (key === 'cwd') {
        cwd = null;
      } else if (DETAIL_RESULT_SECTION_SET.has(key)) {
        sectionMap.delete(key as DetailResultSectionKey);
      }
      pos = skipDetailWs(raw, valEnd, bodyEnd);
    } else {
      return { meta: null, body: clipDetail(raw) };
    }

    if (pos >= bodyEnd) break;
    if (raw.charCodeAt(pos) !== 44 /* ',' */) return { meta: null, body: clipDetail(raw) };
    pos = skipDetailWs(raw, pos + 1, bodyEnd);
    if (pos >= bodyEnd) return { meta: null, body: clipDetail(raw) };
  }

  let tailBoundaryPos = bodyEnd;
  if (headStopped) {
    const tailMin = Math.max(headStopBoundary, bodyEnd - DETAIL_RESULT_TAIL_WINDOW);
    let back = skipDetailWsBack(raw, bodyEnd - 1, tailMin);
    const tailProps: Array<{ key: string; kind: 'string' | 'number' | 'other'; strVal?: string; numVal?: number }> = [];

    while (back >= tailMin) {
      const c = raw.charCodeAt(back);
      let valStart = -1;
      const valEnd = back + 1;
      let kind: 'string' | 'number' | 'other' = 'other';
      let strVal: string | undefined;
      let numVal: number | undefined;

      if (c === 34 /* '"' */) {
        const open = detailScanStringBack(raw, back, tailMin);
        if (open === -2) return { meta: null, body: clipDetail(raw) };
        if (open === -1) break;
        valStart = open;
        kind = 'string';
      } else if (c === 125 /* '}' */ || c === 93 /* ']' */) {
        const open = detailScanContainerBack(raw, back, Math.max(tailMin, back - DETAIL_RESULT_CONTAINER_SCAN));
        if (open === -2) return { meta: null, body: clipDetail(raw) };
        if (open === -1) break;
        valStart = open;
      } else if (isDetailPrimitiveChar(c)) {
        let p = back;
        while (p >= tailMin && isDetailPrimitiveChar(raw.charCodeAt(p))) p -= 1;
        if (p < tailMin) break;
        valStart = p + 1;
        const pKind = detailValidatePrimitive(raw, valStart, valEnd);
        if (!pKind) return { meta: null, body: clipDetail(raw) };
        kind = pKind;
        if (pKind === 'number') numVal = Number(raw.slice(valStart, valEnd));
      } else {
        return { meta: null, body: clipDetail(raw) };
      }

      const colon = skipDetailWsBack(raw, valStart - 1, tailMin);
      if (colon < tailMin) break;
      if (raw.charCodeAt(colon) !== 58 /* ':' */) return { meta: null, body: clipDetail(raw) };
      const keyClose = skipDetailWsBack(raw, colon - 1, tailMin);
      if (keyClose < tailMin) break;
      if (raw.charCodeAt(keyClose) !== 34 /* '"' */) return { meta: null, body: clipDetail(raw) };
      const keyOpen = detailScanStringBack(raw, keyClose, Math.max(tailMin, keyClose - DETAIL_RESULT_KEY_LIMIT));
      if (keyOpen === -2) return { meta: null, body: clipDetail(raw) };
      if (keyOpen === -1) break;
      const keyTok = detailDecodeBoundedString(raw, keyOpen, keyClose + 1, DETAIL_RESULT_KEY_LIMIT);
      if (!keyTok || !keyTok.closed) return { meta: null, body: clipDetail(raw) };

      if (kind === 'string') {
        if (keyTok.value === 'cwd' || DETAIL_RESULT_SECTION_SET.has(keyTok.value)) {
          const decoded = detailDecodeBoundedString(raw, valStart, valEnd, ACTIVITY_DETAIL_LIMIT + 1);
          if (!decoded || !decoded.closed) return { meta: null, body: clipDetail(raw) };
          strVal = decoded.value;
        } else if (detailSkipBoundedString(raw, valStart, valEnd, DETAIL_RESULT_TAIL_WINDOW) !== valEnd) {
          return { meta: null, body: clipDetail(raw) };
        }
      }
      tailProps.push({ key: keyTok.value, kind, strVal, numVal });

      const sep = skipDetailWsBack(raw, keyOpen - 1, tailMin);
      if (sep < tailMin) break;
      const sepCode = raw.charCodeAt(sep);
      if (sepCode === 44 /* ',' */) {
        tailBoundaryPos = sep;
        back = skipDetailWsBack(raw, sep - 1, tailMin);
        continue;
      }
      if (sep === start && sepCode === 123 /* '{' */) break;
      return { meta: null, body: clipDetail(raw) };
    }

    for (let i = tailProps.length - 1; i >= 0; i -= 1) {
      const prop = tailProps[i];
      if (prop.key === 'exit_code') {
        exitCode = prop.kind === 'number' ? (prop.numVal ?? null) : null;
      } else if (prop.key === 'cwd') {
        cwd = prop.kind === 'string' && prop.strVal ? prop.strVal : null;
      } else if (DETAIL_RESULT_SECTION_SET.has(prop.key)) {
        if (prop.kind === 'string' && prop.strVal && prop.strVal.length > 0) {
          sectionMap.set(prop.key as DetailResultSectionKey, {
            value: prop.strVal,
            truncated: false,
            stoppedPos: bodyEnd,
          });
        } else {
          sectionMap.delete(prop.key as DetailResultSectionKey);
        }
      }
    }
  }

  const metaParts: string[] = [];
  if (exitCode !== null) metaParts.push(`exit ${exitCode}`);
  if (cwd) metaParts.push(cwd);
  const meta = metaParts.length > 0 ? metaParts.join(' · ') : null;

  const sections: string[] = [];
  let truncatedStoppedPos = -1;
  for (const key of DETAIL_RESULT_SECTION_KEYS) {
    const entry = sectionMap.get(key);
    if (entry && entry.value.length > 0) {
      sections.push(key === 'error' || key === 'stderr' ? `[${key}]\n${entry.value}` : entry.value);
      if (entry.truncated && truncatedStoppedPos === -1) truncatedStoppedPos = entry.stoppedPos;
    }
  }

  if (sections.length > 0) {
    const joined = sections.join('\n\n');
    if (truncatedStoppedPos >= 0) {
      const prefix = joined.slice(0, ACTIVITY_DETAIL_LIMIT);
      const rawTailRest = Math.max(0, tailBoundaryPos - truncatedStoppedPos);
      const rest = Math.max(1, rawTailRest + (joined.length - ACTIVITY_DETAIL_LIMIT));
      return { meta, body: formatDetailTruncation(prefix, rest) };
    }
    return { meta, body: clipDetail(joined) };
  }

  const formatted = formatJsonObjectBounded(raw, ACTIVITY_DETAIL_LIMIT);
  if (!formatted) return { meta: null, body: clipDetail(raw) };
  return { meta, body: formatted.text };
}

/** Arguments of a tool call as shown in an expanded line. */
export function formatToolArgs(raw: string | null): string {
  if (!raw) return '';
  if (raw.length > DETAIL_JSON_FAST_THRESHOLD) {
    const formatted = formatJsonObjectBounded(raw, ACTIVITY_DETAIL_LIMIT);
    return formatted ? formatted.text : clipDetail(raw);
  }
  const parsed = parseJsonObject(raw);
  return clipDetail(parsed ? JSON.stringify(parsed, null, 2) : raw);
}

/**
 * Result of a tool call as shown in an expanded line: the readable part of a JSON result
 * (output, errors) as the body, and short facts such as the exit code as `meta`.
 */
export function formatToolResult(raw: string | null): { meta: string | null; body: string } {
  if (!raw) return { meta: null, body: '' };
  if (raw.length > DETAIL_JSON_FAST_THRESHOLD) {
    return formatLargeToolResult(raw);
  }
  const parsed = parseJsonObject(raw);
  if (!parsed) return { meta: null, body: clipDetail(raw) };

  const metaParts: string[] = [];
  if (typeof parsed.exit_code === 'number') metaParts.push(`exit ${parsed.exit_code}`);
  if (typeof parsed.cwd === 'string' && parsed.cwd) metaParts.push(parsed.cwd);
  const meta = metaParts.length > 0 ? metaParts.join(' · ') : null;

  const sections: string[] = [];
  for (const key of DETAIL_RESULT_SECTION_KEYS) {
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
  /** Tool items of this turn that have no result yet, by call id. */
  pending: Map<string, { item: ToolActivity; calledAt: number | null }>;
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
    const text = parts.text.trim() ? parts.text : '';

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
      let entry = callId ? current.pending.get(callId) : undefined;
      if (!entry) {
        // No id to pair on: the oldest unanswered call of the same tool, if there is one.
        for (const candidate of current.pending.values()) {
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
          id: callId ?? `${key}/t`,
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
        id: call.id ?? `${key}/c${callIndex}`,
        name: call.function?.name ?? call.name ?? 'tool',
        summary: summarizeToolArgs(rawArgs),
        state: 'running',
        durationSec: null,
        args: rawArgs,
        result: null,
      };
      openActivity(current).items.push(item);
      current.pending.set(item.id, { item, calledAt: at });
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
  // Followed from the middle: the stored transcript has what the turn did so far and is
  // reloaded as the turn goes on, so only the state of the turn (and how it ended, when it
  // did not end well) is shown here.
  const stateOnly = !isOwnRun(run) && run.joined === true;
  if (isOwnRun(run)) {
    turn.blocks.push(liveUserBlock(`${turn.id}/user`, run));
  } else if (stateOnly) {
    // Nothing opens it.
  } else if (noticeKind) {
    turn.noticeKind = noticeKind;
    openActivity(open).items.push(
      noticeItem(`${turn.id}/notice`, STATUS_DISPLAY_KINDS[noticeKind], run.noticeText ?? '', run.noticeTitle ?? null, noticeKind),
    );
  }
  // Any other turn started elsewhere has its message in the stored transcript only;
  // `mergeTurns` puts that message in front once it is loaded.

  const tools = new Map(run.toolCalls.map((call) => [call.id, call]));
  // Text that may still grow: the newest part of a run that has not ended.
  const growing = isRunTerminal(run.status) ? null : (run.parts[run.parts.length - 1] ?? null);
  (stateOnly ? [] : orderLikeStored(run.parts)).forEach((part) => {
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
   * and by when it was written.
   */
  foreign?: { noticeKind: string | null };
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
  if (context.historyAnchorId !== null && storedId !== null) {
    return storedId > context.historyAnchorId ? index : -1;
  }
  const startedAt = context.turnStartedAt?.[turn.id] ?? null;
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

/** Start time in seconds of each stored turn's user message, by turn id. */
export function historyTurnTimes(messages: PersistedMessage[]): Record<string, number | null> {
  const times: Record<string, number | null> = {};
  messages.forEach((msg, index) => {
    if (msg.role === 'user') times[messageKey(msg, index)] = toSeconds(msg.timestamp);
  });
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
): LiveMatchContext {
  const own = isOwnRun(run);
  return {
    inputText: own ? (run.sentText ?? run.userText) : '',
    foreign: own ? undefined : { noticeKind: runNoticeKind(run) },
    unmatched: !own && run.joined === true,
    startedAtMs: run.startedAt,
    historyAnchorId,
    turnStartedAt: historyTurnTimes(messages),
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
