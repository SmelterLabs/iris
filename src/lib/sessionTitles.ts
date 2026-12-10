/**
 * Session naming: what a title may look like, who may replace it, what is shown while a name
 * is on its way, and how fast old unnamed sessions are caught up.
 *
 * The title itself is written by a model on the gateway (see `plugins/iris-gateway-bridge/
 * session_titles.py`, or Hermes's own session naming). This module holds every decision Iris
 * makes around that call. Plain TypeScript, no Svelte or DOM dependency.
 */
import { extractMessageParts } from './transcript';
import type {
  FavoriteModel,
  ModelOptionsResponse,
  PersistedMessage,
  SessionSummary,
  TitleCapabilities,
  TitleMessage,
  TitleRecord,
  TitleRecords,
} from './types';

/** Shown in place of a title while the name is being written. */
export const NAMING_PLACEHOLDER = 'Naming…';
/** A title request that has not answered by now counts as failed. */
export const TITLE_TIMEOUT_MS = 20_000;
/**
 * How long the gateway's own naming may take before Iris asks for a title itself (when it can).
 */
export const NATIVE_GRACE_MS = 8_000;
/**
 * After a request with an automatically picked model failed, how long the gateway's own
 * naming model is used instead.
 */
export const AUTO_MODEL_BACKOFF_MS = 10 * 60_000;
/** When the session is re-read after a first message, for the gateway's own title and counts. */
export const TITLE_WATCH_DELAYS_MS = [1200, 2500, 4000, 6000, 9000, 13_000, 20_000] as const;

export const MAX_TITLE_CHARS = 60;
/** Longer than this is a sentence, not a title: rejected instead of cut. */
export const MAX_RAW_TITLE_CHARS = 110;
export const MAX_TITLE_WORDS = 12;
export const MAX_FALLBACK_CHARS = 48;
/** How much of one message is sent to the title request. */
export const MAX_TITLE_INPUT_CHARS = 1200;
export const MAX_TITLE_MESSAGES = 6;

// --- Cleaning a model's answer -------------------------------------------------------------

export type TitleRejectReason = 'empty' | 'refusal' | 'too_long' | 'secret';

export interface CleanedTitle {
  title: string | null;
  reason: TitleRejectReason | null;
}

const LABEL_RE =
  /^\s*(?:session\s+title|chat\s+title|conversation\s+title|title|session\s+name|name|session|chat)\s*[:\-–—]\s*/i;
const THINK_RE = /<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi;
/** A reply cut off inside its reasoning never closes the block: everything from the tag on goes. */
const OPEN_THINK_RE = /<think(?:ing)?>[\s\S]*$/i;
const FENCE_RE = /^```[a-zA-Z]*\s*([\s\S]*?)\s*```$/;
const JSON_TITLE_RE = /"title"\s*:\s*"((?:[^"\\]|\\.)*)"/;
const QUOTE_CHARS = '"\'`‘’“”«»「」『』‹›';
const TRAILING_CHARS = '.!?,;:…。！？，；： ';
const EMOJI_RE =
  /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}]/gu;
const CONTROL_RE = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}]/gu;
const REFUSAL_RE =
  /^(?:i\s*(?:am|'m|’m)\s+(?:sorry|unable|not\s+able|afraid)|i\s+(?:can\s*not|cannot|can't|can’t|won't|won’t|do\s+not|don't|don’t|apologi[sz]e)|sorry\b|as\s+an\s+ai\b|unable\s+to\b|i\s+need\s+more\b|no\s+title\b|there\s+is\s+no\b|untitled\b|n\/?a$|none$|null$)/i;
// The two generic branches want the mix a random token has (digits with both letter cases, or
// digits and letters in one unbroken run), so a long branch name, constant or class name passes.
const SECRET_RE =
  /(?:\b(?:sk|pk|rk|ghp|gho|ghs|xox[abp])[-_][A-Za-z0-9_-]{8,}|\bBearer\s+\S{8,}|\bAKIA[0-9A-Z]{12,}|\b(?=[A-Za-z0-9+/_-]*[0-9])(?=[A-Za-z0-9+/_-]*[a-z])(?=[A-Za-z0-9+/_-]*[A-Z])[A-Za-z0-9+/_-]{32,}={0,2}|\b(?=[A-Za-z0-9]*[0-9])(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{32,}\b|\b[0-9a-fA-F]{24,}\b)/;
const EMAIL_RE = /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/;
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/([^\s/]+)\S*/gi;
/** A path with at least two separators: only its last segment is kept. */
const PATH_RE = /(?:[A-Za-z]:)?(?:[\\/][^\s\\/]+){2,}[\\/]?|(?:[^\s\\/]+[\\/]){2,}[^\s\\/]*/g;

function stripChars(text: string, chars: string, side: 'both' | 'end' = 'both'): string {
  let start = 0;
  let end = text.length;
  if (side === 'both') while (start < end && chars.includes(text[start])) start += 1;
  while (end > start && chars.includes(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

function collapse(text: string): string {
  return text.split(/\s+/).filter(Boolean).join(' ');
}

function firstLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    if (line.trim()) return line.trim();
  }
  return '';
}

/** The title text inside whatever wrapping the model added. */
function extractTitleText(raw: string): string {
  let text = raw.replace(THINK_RE, '').replace(OPEN_THINK_RE, '').trim();
  const fenced = FENCE_RE.exec(text);
  if (fenced) text = fenced[1].trim();
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as { title?: unknown };
      if (parsed && typeof parsed.title === 'string') return parsed.title;
    } catch {
      // Not valid JSON: look for the field below.
    }
    const match = JSON_TITLE_RE.exec(text);
    if (!match) return '';
    try {
      return JSON.parse(`"${match[1]}"`) as string;
    } catch {
      return match[1];
    }
  }
  return firstLine(text);
}

/** Remove labels, markdown markers and quotes around a title, repeatedly. */
function stripWrapping(text: string): string {
  let current = text;
  for (let pass = 0; pass < 4; pass += 1) {
    const previous = current;
    current = current.replace(LABEL_RE, '').trim();
    current = current.replace(/^(?:#+\s*|[-*•]\s+|\d+[.)]\s+)/, '').trim();
    for (const marker of ['**', '__', '*', '_']) {
      if (
        current.length > 2 * marker.length &&
        current.startsWith(marker) &&
        current.endsWith(marker)
      ) {
        current = current.slice(marker.length, -marker.length).trim();
      }
    }
    current = stripChars(current, QUOTE_CHARS).trim();
    if (current === previous) break;
  }
  return current;
}

/** Replace a URL by its host and a long path by its last segment. */
function shortenPaths(text: string): string {
  return text
    .replace(URL_RE, (_all, host: string) => host)
    .replace(PATH_RE, (path) => path.split(/[\\/]/).filter(Boolean).pop() ?? '');
}

function cutAtWord(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let cut = text.slice(0, limit);
  const space = cut.lastIndexOf(' ');
  if (space >= limit / 2) cut = cut.slice(0, space);
  return stripChars(cut, `${TRAILING_CHARS}-–—(`, 'end');
}

/**
 * Turn a model's answer into a title, or say why it cannot be one. The gateway plugin applies
 * the same rules; Iris applies them again to whatever a gateway sends.
 */
export function cleanGeneratedTitle(raw: unknown): CleanedTitle {
  if (typeof raw !== 'string') return { title: null, reason: 'empty' };
  let text = extractTitleText(raw).normalize('NFC');
  text = text.replace(/[\t\r\n]+/g, ' ').replace(CONTROL_RE, '').replace(EMOJI_RE, '');
  text = stripWrapping(collapse(text));
  if (!text) return { title: null, reason: 'empty' };
  if (REFUSAL_RE.test(text)) return { title: null, reason: 'refusal' };
  if (text.length > MAX_RAW_TITLE_CHARS || text.split(' ').length > MAX_TITLE_WORDS) {
    return { title: null, reason: 'too_long' };
  }
  text = shortenPaths(text);
  if (SECRET_RE.test(text) || EMAIL_RE.test(text)) return { title: null, reason: 'secret' };
  text = cutAtWord(collapse(text), MAX_TITLE_CHARS);
  text = stripChars(stripChars(text, TRAILING_CHARS, 'end'), QUOTE_CHARS).trim();
  if (!text || !/[\p{L}\p{N}]/u.test(text)) return { title: null, reason: 'empty' };
  const first = text[0];
  if (first !== first.toUpperCase()) text = first.toUpperCase() + text.slice(1);
  return { title: text, reason: null };
}

// --- The fallback title and thin prompts ---------------------------------------------------

/**
 * A stand-in title cut from the user's own words: the first line with content, cleaned and
 * cut at a word boundary. Used only when no model title can be had, and always provisional.
 */
export function fallbackTitle(
  prompt: string | null | undefined,
  attachments: readonly string[] = [],
): string | null {
  let line = firstLine((prompt ?? '').replace(/```[\s\S]*?```/g, ' '));
  line = collapse(line.replace(CONTROL_RE, ' ').replace(EMOJI_RE, ''));
  line = collapse(shortenPaths(line).replace(/^(?:#+\s*|[-*>•]\s+)/, ''));
  line = stripChars(line, QUOTE_CHARS).trim();
  if (line && (SECRET_RE.test(line) || EMAIL_RE.test(line))) {
    line = collapse(line.replace(new RegExp(SECRET_RE.source, 'g'), '').replace(EMAIL_RE, ''));
  }
  if (line.length > MAX_FALLBACK_CHARS) {
    line = `${cutAtWord(line, MAX_FALLBACK_CHARS)}…`;
  } else {
    line = stripChars(line, '.!,;: ', 'end');
  }
  if (line && /[\p{L}\p{N}]/u.test(line)) {
    return line[0].toUpperCase() + line.slice(1);
  }
  const name = attachments.map((a) => a.split(/[\\/]/).pop()?.trim() ?? '').find(Boolean);
  return name ? cutAtWord(name, MAX_FALLBACK_CHARS) : null;
}

const GREETINGS = new Set([
  'hi', 'hello', 'hey', 'heya', 'hiya', 'yo', 'sup', 'howdy', 'greetings', 'morning', 'evening',
  'thanks', 'thank', 'you', 'there', 'good', 'afternoon', 'night', 'test', 'testing', 'ping',
  'ok', 'okay', 'help', 'please', 'hola', 'bonjour', 'salut', 'hallo', 'ciao', 'ola', 'hej',
  'namaste', 'again', 'all', 'everyone', 'team', 'friend', 'bot', 'assistant', 'so', 'well',
  'guten', 'tag', 'morgen', 'buenos', 'dias', 'buenas', 'tardes', 'bonsoir', 'merci', 'danke',
  'gracias', 'start', 'begin', 'go', 'continue', '?',
]);
const CJK_RE = /[぀-ヿ㐀-䶿一-鿿가-힯]/g;

/**
 * Whether a first message says too little to be named well: a word or two, or only a greeting.
 * Such a session is named again once the assistant has replied.
 */
export function isThinPrompt(prompt: string | null | undefined): boolean {
  const text = collapse((prompt ?? '').replace(/```[\s\S]*?```/g, ' code '));
  if (!text) return true;
  const cjk = text.match(CJK_RE)?.length ?? 0;
  if (cjk >= 6) return false;
  const words = text
    .toLowerCase()
    .split(' ')
    .map((w) => w.replace(/^[^\p{L}\p{N}?]+|[^\p{L}\p{N}?]+$/gu, ''))
    .filter(Boolean);
  if (cjk > 0) return cjk < 6 && words.length < 3;
  if (words.length < 3) return true;
  return words.length <= 5 && words.every((w) => GREETINGS.has(w));
}

/**
 * Whether a title is only a cut of the first message, the way a gateway writes one before a
 * model has named the session. Used when the gateway does not say who named it.
 */
export function looksDerivedFromPrompt(title: string, prompt: string): boolean {
  const cut = collapse(title).replace(/(?:…|\.{3})$/, '').trim().toLowerCase();
  if (!cut) return false;
  const start = collapse(firstLine(prompt)).toLowerCase();
  return start.startsWith(cut) || collapse(prompt).toLowerCase().startsWith(cut);
}

// --- Precedence ----------------------------------------------------------------------------

/**
 * How firmly a session's current title stands. `user` is a name somebody typed, `llm` a name
 * a model wrote, `provisional` a cut of the first message, `none` no title at all.
 */
export type TitleAuthority = 'none' | 'provisional' | 'llm' | 'user';
/** What wants to write a title: the fallback, a model, or the user renaming by hand. */
export type TitleWriter = 'fallback' | 'llm' | 'user';

type TitledSession = Pick<SessionSummary, 'title' | 'titleOrigin' | 'titleSource'>;

/** The standing of the title a session shows now. */
export function titleAuthority(
  session: TitledSession,
  record: TitleRecord | null | undefined,
): TitleAuthority {
  if ((session.titleOrigin ?? 'gateway') !== 'gateway') {
    return record?.phase === 'provisional' ? 'provisional' : 'none';
  }
  if (record && record.written !== null && record.written === session.title) {
    // Iris stored this title itself and remembers what it was.
    return record.phase === 'provisional' ? 'provisional' : 'llm';
  }
  if (session.titleSource === 'derived') return 'provisional';
  if (session.titleSource === 'llm') return 'llm';
  if (session.titleSource === 'user') return 'user';
  // The gateway does not say. With the first message at hand a cut of it can still be told
  // apart; anything else is treated as a name somebody chose.
  if (record && looksDerivedFromPrompt(session.title, record.prompt)) return 'provisional';
  return record ? 'llm' : 'user';
}

/**
 * Whether `writer` may replace a title of standing `current`.
 *
 * A renamed session is never touched again. A model title is written once: another one
 * replaces it only when the first was written from a thin first message (`retitle`), or when
 * the user asked for a new one (`regenerate`). The fallback never replaces anything but
 * another fallback.
 */
export function canReplaceTitle(
  current: TitleAuthority,
  writer: TitleWriter,
  opts: { retitle?: boolean; regenerate?: boolean } = {},
): boolean {
  if (writer === 'user' || opts.regenerate) return true;
  if (current === 'user') return false;
  if (current === 'llm') return writer === 'llm' && opts.retitle === true;
  return true;
}

// --- Records -------------------------------------------------------------------------------

export function newTitleRecord(input: {
  kind: TitleRecord['kind'];
  prompt: string;
  attachments?: readonly string[];
  nowMs: number;
}): TitleRecord {
  return {
    kind: input.kind,
    phase: 'pending',
    title: null,
    written: null,
    prompt: input.prompt.slice(0, MAX_TITLE_INPUT_CHARS),
    attachments: (input.attachments ?? []).slice(0, 8).map((a) => a.slice(0, 80)),
    thin: input.kind === 'first' && isThinPrompt(input.prompt),
    retried: false,
    retryWhenOnline: false,
    startedAt: input.nowMs,
  };
}

/** Read stored records defensively. A request that was in flight when the app closed is over. */
export function parseTitleRecords(raw: unknown): TitleRecords {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const records: TitleRecords = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key.includes(':') || !value || typeof value !== 'object') continue;
    const rec = value as Record<string, unknown>;
    const prompt = typeof rec.prompt === 'string' ? rec.prompt.slice(0, MAX_TITLE_INPUT_CHARS) : '';
    const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : null;
    const phase = rec.phase === 'named' ? 'named' : 'provisional';
    if (phase === 'provisional' && !title) continue;
    records[key] = {
      kind: rec.kind === 'backfill' ? 'backfill' : 'first',
      phase,
      title,
      written: typeof rec.written === 'string' && rec.written ? rec.written : null,
      prompt,
      attachments: Array.isArray(rec.attachments)
        ? rec.attachments.filter((a): a is string => typeof a === 'string').slice(0, 8)
        : [],
      thin: rec.thin === true,
      retried: rec.retried === true,
      // Whatever interrupted it, the next launch may try once more.
      retryWhenOnline: rec.retryWhenOnline === true || rec.phase === 'pending',
      startedAt: typeof rec.startedAt === 'number' ? rec.startedAt : 0,
    };
  }
  return records;
}

/**
 * The records worth writing to disk. A request in flight is stored as the fallback it would
 * become, so a restart in the middle shows that instead of nothing. A regeneration is never
 * stored: its session already has a title.
 */
export function titleRecordsToPersist(records: TitleRecords): TitleRecords {
  const out: TitleRecords = {};
  for (const [key, rec] of Object.entries(records)) {
    if (rec.kind === 'regenerate') continue;
    if (rec.phase === 'pending') {
      const title = rec.title ?? fallbackTitle(rec.prompt, rec.attachments);
      if (!title) continue;
      out[key] = { ...rec, phase: 'provisional', title, retryWhenOnline: true };
    } else {
      out[key] = rec;
    }
  }
  return out;
}

/** Drop records of sessions that no longer exist; `liveKeys` are the sessions just listed. */
export function pruneTitleRecords(
  records: TitleRecords,
  input: { completeAgentIds: ReadonlySet<string>; agentIds: ReadonlySet<string>; liveKeys: ReadonlySet<string> },
): TitleRecords {
  let changed = false;
  const out: TitleRecords = {};
  for (const [key, rec] of Object.entries(records)) {
    const agentId = key.slice(0, key.indexOf(':'));
    const gone =
      !input.agentIds.has(agentId) ||
      (input.completeAgentIds.has(agentId) && !input.liveKeys.has(key) && rec.phase !== 'pending');
    if (gone) changed = true;
    else out[key] = rec;
  }
  return changed ? out : records;
}

// --- What the sidebar and the header show ---------------------------------------------------

export interface DisplayTitle {
  title: string;
  /** A name is being written: show the placeholder. */
  pending: boolean;
  /** The text is a stand-in a model title may still replace. */
  provisional: boolean;
  /** The session has messages but no name of its own yet. */
  wanted: boolean;
}

function dateLabel(seconds: number): string {
  if (!seconds) return 'Earlier session';
  const date = new Date(seconds * 1000);
  return `Session from ${date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}

/**
 * The title to show for a session. A session that holds a message never shows "Untitled
 * session": it shows its own title, the placeholder while one is being written, or a
 * stand-in cut from its first message.
 */
export function describeSessionTitle(
  session: SessionSummary,
  record: TitleRecord | null | undefined,
  opts: { hasLiveRun?: boolean } = {},
): DisplayTitle {
  if (session.localOnly) {
    return { title: session.title, pending: false, provisional: false, wanted: false };
  }
  if (record?.phase === 'pending') {
    return { title: NAMING_PLACEHOLDER, pending: true, provisional: false, wanted: false };
  }
  const authority = titleAuthority(session, record);
  const hasOwnTitle = (session.titleOrigin ?? 'gateway') === 'gateway';
  if (record?.phase === 'provisional' && record.title && authority !== 'user' && authority !== 'llm') {
    return { title: record.title, pending: false, provisional: true, wanted: !record.retried };
  }
  if (hasOwnTitle) {
    return { title: session.title, pending: false, provisional: authority === 'provisional', wanted: false };
  }
  const hasMessages = session.messageCount > 0 || Boolean(opts.hasLiveRun) || session.preview.trim() !== '';
  if (!hasMessages) {
    return { title: session.title, pending: false, provisional: false, wanted: false };
  }
  return {
    title: fallbackTitle(session.preview) ?? dateLabel(session.createdAt),
    pending: false,
    provisional: true,
    wanted: true,
  };
}

// --- How the first title is obtained --------------------------------------------------------

/**
 * `native`: the gateway names sessions itself, so Iris only watches for that title.
 * `bridge`: Iris asks the gateway's title route. `watch`: nothing is known about the gateway
 * or it has no title route, so Iris watches for a title and falls back when none comes.
 * `off`: automatic naming is switched off in Iris.
 */
export type TitleMechanism = 'native' | 'bridge' | 'watch' | 'off';

export function chooseTitleMechanism(input: {
  autoName: boolean;
  capabilities: TitleCapabilities | null | undefined;
  namingModel: FavoriteModel | null;
}): TitleMechanism {
  if (!input.autoName) return 'off';
  const caps = input.capabilities;
  if (!caps || !caps.bridgeAvailable || !caps.available) return 'watch';
  // A model chosen in Iris can only be honoured by asking for the title here.
  if (input.namingModel) return 'bridge';
  return caps.nativeEnabled && caps.nativeModel ? 'native' : 'bridge';
}

/** Whether Iris can ask this gateway for a title at all (regenerate, backfill, retitle). */
export function canRequestTitle(capabilities: TitleCapabilities | null | undefined): boolean {
  return Boolean(capabilities?.bridgeAvailable && capabilities.available);
}

/**
 * What a re-read session says about the gateway's own naming: `final` when a model (or a
 * person) has named it, `provisional` when it only holds a cut of the first message, `none`
 * when it has no title.
 */
export function judgeGatewayTitle(
  session: TitledSession,
  record: TitleRecord,
): 'final' | 'provisional' | 'none' {
  if ((session.titleOrigin ?? 'gateway') !== 'gateway') return 'none';
  if (record.written !== null && record.written === session.title) return 'provisional';
  const authority = titleAuthority(session, { ...record, written: null });
  return authority === 'llm' || authority === 'user' ? 'final' : 'provisional';
}

// --- The naming model ----------------------------------------------------------------------

const SMALL_MODEL_PATTERNS: readonly RegExp[] = [
  /haiku/,
  /flash[-_. ]?lite/,
  /nano/,
  /flash/,
  /mini/,
  /lite/,
  /small/,
  /instant/,
  /(?:^|[-_/:. ])fast(?:$|[-_/:. ])/,
  /spark/,
];
const NOT_A_CHAT_MODEL =
  /embed|image|audio|tts|whisper|speech|vision|rerank|guard|moderation|transcri|realtime|video|dall|sora|imagen|veo|ocr/;

/**
 * A small, fast model for naming, chosen from what the gateway offers: providers that are
 * signed in, the session's own provider first, and the smallest family that is listed.
 * Null when nothing fits; the gateway then uses its own choice.
 */
export function pickNamingModel(options: ModelOptionsResponse | null | undefined): FavoriteModel | null {
  if (!options) return null;
  const providers = options.providers
    .filter((p) => p.authenticated !== false)
    .sort((a, b) => Number(b.slug === options.provider || b.isCurrent) - Number(a.slug === options.provider || a.isCurrent));
  let best: { rank: number; choice: FavoriteModel } | null = null;
  providers.forEach((provider, providerIndex) => {
    const models = provider.models.length > 0 ? provider.models : provider.featuredModels;
    for (const model of models) {
      const id = model.toLowerCase();
      if (NOT_A_CHAT_MODEL.test(id)) continue;
      const family = SMALL_MODEL_PATTERNS.findIndex((re) => re.test(id));
      if (family < 0) continue;
      // The provider in use wins over a smaller family elsewhere: its sign-in is known to work.
      const rank = providerIndex * 100 + family;
      if (!best || rank < best.rank) best = { rank, choice: { provider: provider.slug, model } };
    }
  });
  return (best as { rank: number; choice: FavoriteModel } | null)?.choice ?? null;
}

/** The model a title request names: the one chosen in Settings if still offered, else a pick. */
export function resolveNamingModel(
  chosen: FavoriteModel | null,
  options: ModelOptionsResponse | null | undefined,
): FavoriteModel | null {
  if (chosen) {
    if (!options) return chosen;
    const provider = options.providers.find((p) => p.slug === chosen.provider);
    const listed = provider && [...provider.models, ...provider.featuredModels].includes(chosen.model);
    if (listed && provider.authenticated !== false) return chosen;
  }
  return pickNamingModel(options);
}

/** Whether `model` is the one the user chose in Settings, not an automatic pick. */
export function isChosenNamingModel(chosen: FavoriteModel | null, model: FavoriteModel | null): boolean {
  return Boolean(chosen && model && chosen.provider === model.provider && chosen.model === model.model);
}

// --- What is sent to the title request -------------------------------------------------------

function clip(text: string, limit: number = MAX_TITLE_INPUT_CHARS): string {
  const cleaned = text.replace(/\u0000/g, '').trim();
  return cleaned.length > limit ? cleaned.slice(0, limit) : cleaned;
}

/** The excerpt for a first message, optionally with the assistant's first reply. */
export function buildFirstTurnMessages(prompt: string, reply?: string | null): TitleMessage[] {
  const messages: TitleMessage[] = [];
  if (clip(prompt)) messages.push({ role: 'user', text: clip(prompt) });
  if (reply && clip(reply)) messages.push({ role: 'assistant', text: clip(reply, 600) });
  return messages;
}

const HIDDEN_KINDS = new Set(['hidden', 'model_switch', 'async_delegation_complete', 'process_complete', 'failed_turn']);

/**
 * The excerpt for a session that already has a history: how it opened, and where it stands.
 * `history` is the stored messages in order, oldest first; `preview` is the session's own
 * record of its first message, used when the opening lies outside the loaded window.
 */
export function buildHistoryMessages(
  history: readonly PersistedMessage[],
  preview?: string | null,
): TitleMessage[] {
  const spoken: TitleMessage[] = [];
  for (const row of history) {
    if (row.role !== 'user' && row.role !== 'assistant') continue;
    if (row.display_kind && HIDDEN_KINDS.has(row.display_kind)) continue;
    const text = clip(extractMessageParts(row.content).text, 600);
    if (text) spoken.push({ role: row.role, text });
  }
  const opening = clip(preview ?? '', 600);
  const firstUser = spoken.findIndex((m) => m.role === 'user');
  const out: TitleMessage[] = [];
  if (opening && (firstUser < 0 || !spoken[firstUser].text.startsWith(opening.slice(0, 40)))) {
    out.push({ role: 'user', text: opening });
  }
  if (spoken.length <= MAX_TITLE_MESSAGES - out.length) return [...out, ...spoken];
  // The opening exchange, then the most recent messages.
  const head = spoken.slice(0, 2);
  const tail = spoken.slice(-(MAX_TITLE_MESSAGES - out.length - head.length));
  return [...out, ...head, ...tail];
}

/** The answer rows of a `GET /api/sessions/{id}/messages` response, oldest first. */
export function messagesFromResponse(res: unknown): PersistedMessage[] {
  const list = Array.isArray(res)
    ? res
    : res && typeof res === 'object'
      ? ((res as { data?: unknown; messages?: unknown }).data ??
        (res as { messages?: unknown }).messages)
      : null;
  if (!Array.isArray(list)) return [];
  const rows = list.filter((m): m is PersistedMessage => Boolean(m) && typeof m === 'object' && 'role' in m);
  const stamp = (m: PersistedMessage) => (typeof m.id === 'number' ? m.id : Number(m.timestamp) || 0);
  return [...rows].sort((a, b) => stamp(a) - stamp(b));
}

// --- Live counts -----------------------------------------------------------------------------

/**
 * Take over a freshly read session while a turn is running. The count never goes backwards
 * (the message just sent is counted before the gateway has stored it) and neither does the
 * time of last activity.
 */
export function mergeLiveSummary(previous: SessionSummary | undefined, fresh: SessionSummary): SessionSummary {
  if (!previous) return fresh;
  return {
    ...fresh,
    pinned: fresh.pinned || previous.pinned,
    messageCount: Math.max(fresh.messageCount, previous.messageCount),
    updatedAt: Math.max(fresh.updatedAt, previous.updatedAt),
  };
}

// --- Catching up old sessions ----------------------------------------------------------------

/** Whether a session without a name of its own may be named in the background. */
export function isBackfillCandidate(
  session: SessionSummary,
  record: TitleRecord | null | undefined,
): boolean {
  if (session.localOnly || session.archived || session.status !== 'idle') return false;
  if (record?.phase === 'pending') return false;
  if (record?.phase === 'provisional') return !record.retried;
  if ((session.titleOrigin ?? 'gateway') === 'gateway') return false;
  return session.messageCount > 0;
}

export interface BackfillQueueOptions {
  /** Names one session; resolves when done, whatever the result. */
  run: (key: string) => Promise<void>;
  /** Least time between the starts of two requests. */
  minGapMs?: number;
  /** Most requests started within `windowMs`. */
  maxPerWindow?: number;
  windowMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface BackfillQueue {
  /** Ask for a session to be named. False when it was already asked for in this run of the app. */
  offer: (key: string) => boolean;
  /** Allow a session to be offered again (for example after the gateway came back). */
  release: (key: string) => void;
  pending: () => number;
  dispose: () => void;
}

export const BACKFILL_MIN_GAP_MS = 4000;
export const BACKFILL_MAX_PER_WINDOW = 12;
export const BACKFILL_WINDOW_MS = 5 * 60_000;

/**
 * Names old sessions one at a time and slowly: never two requests at once, a pause between
 * two starts, and a cap per time window. A session is taken once per run of the app.
 */
export function createTitleBackfillQueue(options: BackfillQueueOptions): BackfillQueue {
  const minGapMs = options.minGapMs ?? BACKFILL_MIN_GAP_MS;
  const maxPerWindow = options.maxPerWindow ?? BACKFILL_MAX_PER_WINDOW;
  const windowMs = options.windowMs ?? BACKFILL_WINDOW_MS;
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  const seen = new Set<string>();
  const queue: string[] = [];
  let starts: number[] = [];
  let running = false;
  let timer: unknown = null;
  let disposed = false;

  function delayUntilNextStart(): number {
    const at = now();
    starts = starts.filter((t) => at - t < windowMs);
    let wait = 0;
    if (starts.length > 0) wait = Math.max(wait, starts[starts.length - 1] + minGapMs - at);
    if (starts.length >= maxPerWindow) wait = Math.max(wait, starts[0] + windowMs - at);
    return Math.max(0, wait);
  }

  function pump() {
    if (disposed || running || timer !== null || queue.length === 0) return;
    const wait = delayUntilNextStart();
    if (wait > 0) {
      timer = setTimer(() => {
        timer = null;
        pump();
      }, wait);
      return;
    }
    const key = queue.shift() as string;
    running = true;
    starts.push(now());
    void options
      .run(key)
      .catch(() => {
        // Quiet by design.
      })
      .finally(() => {
        running = false;
        pump();
      });
  }

  return {
    offer(key) {
      if (disposed || seen.has(key)) return false;
      seen.add(key);
      queue.push(key);
      pump();
      return true;
    },
    release(key) {
      seen.delete(key);
    },
    pending: () => queue.length + (running ? 1 : 0),
    dispose() {
      disposed = true;
      queue.length = 0;
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
  };
}

// --- Storing a title on the gateway ----------------------------------------------------------

/** The gateway refused a title because another session already has it. */
export function isTitleConflictError(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err ?? '');
  return /\bHTTP 400\b/.test(text) && /already in use|invalid_title|title/i.test(text);
}

/** Titles to try in turn when a gateway keeps titles unique: the title, then numbered ones. */
export function titleVariants(title: string, count = 4): string[] {
  const variants = [title];
  for (let n = 2; n <= count; n += 1) variants.push(`${title} (${n})`);
  return variants;
}
