/**
 * Session names: the title Iris derives from a first message, and which title wins when
 * the user, the gateway and Iris each have one.
 *
 * Order of authority: a title the user typed, then a title the gateway stores, then the
 * provisional title Iris derived. Plain TypeScript, no Svelte or DOM dependency.
 */
import type { ChatAttachment, PersistedMessage, SessionSummary } from './types';

/** Title the backend gives a session that has neither a title nor a first message. */
export const UNTITLED_SESSION_TITLE = 'Untitled session';

/** Longest provisional title, in characters as a reader counts them, before the ellipsis. */
export const PROVISIONAL_TITLE_MAX = 60;

/** Where the `title` of a session summary comes from (see `normalize_session` in Rust). */
export type GatewayTitleSource = 'gateway' | 'preview' | 'none';

/** A title Iris holds for a session next to whatever the gateway reports. */
export interface LocalTitle {
  title: string;
  /** `user`: typed by the user. `provisional`: derived by Iris from the first message. */
  source: 'user' | 'provisional';
  /** The message text a provisional title was derived from. */
  basis?: string;
}

// --- Deriving a title from a message ------------------------------------------------------

const ATTACHED_FILE_LINE = /^--- Attached file: (.+) ---$/;
const CODE_FENCE_LINE = /^(```|~~~)/;
const RULE_LINE = /^([-*_=]\s*){3,}$/;
/** `/skill rest of the message`: a command word, not a path such as `/usr/local`. */
const SLASH_COMMAND = /^\/([A-Za-z][\w:.-]*)(?:\s+|$)/;
const TRAILING_PUNCTUATION = /[\s,.;:!?—–-]+$/u;

/** Split text into the characters a reader sees, so an emoji or accent is never cut in half. */
function graphemes(text: string): string[] {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    return Array.from(segmenter.segment(text), (s) => s.segment);
  }
  return Array.from(text);
}

/** Remove the markdown markers of one line and keep the words. */
export function stripMarkdown(line: string): string {
  let text = line.trim();
  // Block markers at the start of the line: quote, heading, list bullet, task box.
  text = text.replace(/^(?:>\s*)+/, '');
  text = text.replace(/^#{1,6}\s+/, '');
  text = text.replace(/^(?:[-*+]|\d{1,3}[.)])\s+/, '');
  text = text.replace(/^\[[ xX]\]\s+/, '');
  // Images and links keep their label.
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  // Inline code, bold, italic, strikethrough. Underscores inside a word (snake_case) stay.
  text = text.replace(/`+([^`]+)`+/g, '$1');
  text = text.replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '$2');
  text = text.replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '$1');
  text = text.replace(/(?<![\w*])\*(?=\S)([^*]+?)(?<=\S)\*(?![\w*])/g, '$1');
  text = text.replace(/(?<![\w_])_(?=\S)([^_]+?)(?<=\S)_(?![\w_])/g, '$1');
  // A heading closed with hashes, and leftover fence ticks.
  text = text.replace(/\s+#+$/, '');
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Cut text to `max` visible characters at a word boundary and add an ellipsis. Text in a
 * script without spaces is cut between characters. Text that fits is returned as it is.
 */
export function truncateTitle(text: string, max: number = PROVISIONAL_TITLE_MAX): string {
  const chars = graphemes(text);
  if (chars.length <= max) return text;
  let cut = chars.slice(0, max);
  // Back off to the last space unless the cut already ends a word, or the only space is so
  // early that most of the title would be lost.
  if (!/\s/u.test(chars[max])) {
    let space = -1;
    for (let i = cut.length - 1; i >= 0; i -= 1) {
      if (/\s/u.test(cut[i])) {
        space = i;
        break;
      }
    }
    if (space > max / 2) cut = cut.slice(0, space);
  }
  return `${cut.join('').replace(TRAILING_PUNCTUATION, '')}…`;
}

function attachmentTitle(names: readonly string[]): string | null {
  const valid = names.map((n) => n.trim()).filter((n) => n.length > 0);
  const first = valid[0];
  if (!first) return null;
  const others = valid.length - 1;
  const suffix = others > 0 ? ` +${others} more` : '';
  return `${truncateTitle(first, PROVISIONAL_TITLE_MAX - suffix.length)}${suffix}`;
}

/**
 * The provisional title of a session, from the first message sent in it: the first line
 * that says something, without markdown markers or a leading slash command, cut to about
 * sixty characters at a word boundary. A message without text is named after its
 * attachment. `null` when there is nothing to name the session after.
 */
export function deriveProvisionalTitle(
  text: string | null | undefined,
  attachments: readonly Pick<ChatAttachment, 'name'>[] = [],
): string | null {
  for (const rawLine of (text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || CODE_FENCE_LINE.test(line) || RULE_LINE.test(line)) continue;
    // A stored message lists attached text files below the typed text.
    const attached = ATTACHED_FILE_LINE.exec(line);
    if (attached) return attachmentTitle([attached[1]]);
    let candidate = line;
    const command = SLASH_COMMAND.exec(candidate);
    if (command) candidate = candidate.slice(command[0].length).trim() || command[1];
    candidate = stripMarkdown(candidate);
    if (candidate) return truncateTitle(candidate);
  }
  return attachmentTitle(attachments.map((a) => a.name));
}

/** The text of a stored message, whatever shape its content has; images count as nothing. */
function messageText(content: unknown): { text: string; hasImage: boolean } {
  if (typeof content === 'string') return { text: content, hasImage: false };
  if (!Array.isArray(content)) return { text: '', hasImage: false };
  const parts: string[] = [];
  let hasImage = false;
  for (const part of content) {
    if (typeof part === 'string') parts.push(part);
    else if (part && typeof part === 'object') {
      const rec = part as { type?: unknown; text?: unknown };
      if (typeof rec.text === 'string') parts.push(rec.text);
      else if (typeof rec.type === 'string' && rec.type.includes('image')) hasImage = true;
    }
  }
  return { text: parts.join('\n'), hasImage };
}

/**
 * The provisional title of a session read back from its stored messages: derived from the
 * first message the user typed. Gateway notices stored under the user role are skipped. A
 * session nobody typed in (one an agent or a schedule started) is named after its first
 * written reply.
 */
export function titleFromStoredMessages(
  messages: readonly PersistedMessage[],
): { title: string; basis: string } | null {
  for (const role of ['user', 'assistant']) {
    for (const message of messages) {
      if (message.role !== role || message.display_kind) continue;
      const { text, hasImage } = messageText(message.content);
      const title = deriveProvisionalTitle(text) ?? (hasImage ? 'Image attachment' : null);
      if (title) return { title, basis: text };
    }
  }
  return null;
}

// --- Which title is shown ------------------------------------------------------------------

type TitledSummary = Pick<SessionSummary, 'title' | 'preview'> & {
  titleSource?: GatewayTitleSource;
};

/** Where a summary's title comes from; summaries from before the field existed are judged by the placeholder. */
export function gatewayTitleSource(s: TitledSummary): GatewayTitleSource {
  if (s.titleSource) return s.titleSource;
  return s.title.trim() === UNTITLED_SESSION_TITLE || !s.title.trim() ? 'none' : 'gateway';
}

/** The title the gateway stores for the session, or `null` when it stores none. */
export function gatewayTitle(s: TitledSummary): string | null {
  return gatewayTitleSource(s) === 'gateway' ? s.title.trim() || null : null;
}

/** The gateway stores no title for the session (it may still have a preview). */
export function isUntitledOnGateway(s: TitledSummary): boolean {
  return gatewayTitle(s) === null;
}

function comparable(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Whether a gateway title only repeats the start of the first message. A gateway may store
 * such a placeholder at once and replace it with a generated title a moment later; it says
 * no more than the provisional title Iris already shows, so swapping to it would only make
 * the name jump twice.
 */
export function isEchoOfMessage(title: string, basis: string | null | undefined): boolean {
  const stem = comparable(title.replace(/(…|\.{3})$/u, '').replace(TRAILING_PUNCTUATION, ''));
  if (!stem || !basis) return false;
  const firstLine = basis.split(/\r?\n/).find((l) => l.trim()) ?? '';
  const candidates = [firstLine, stripMarkdown(firstLine)];
  const command = SLASH_COMMAND.exec(firstLine.trim());
  if (command) {
    const rest = firstLine.trim().slice(command[0].length);
    candidates.push(rest, stripMarkdown(rest));
  }
  return candidates.some((c) => comparable(c).startsWith(stem));
}

const previewTitleCache = new Map<string, string | null>();

function titleFromPreview(preview: string): string | null {
  if (previewTitleCache.has(preview)) return previewTitleCache.get(preview) ?? null;
  if (previewTitleCache.size > 2000) previewTitleCache.clear();
  // A preview the gateway already shortened ends in its own ellipsis.
  const title = deriveProvisionalTitle(preview.replace(/\s*(…|\.{3})\s*$/u, ''));
  const shortened = title && /(…|\.{3})\s*$/u.test(preview) && !title.endsWith('…');
  const result = shortened ? `${title!.replace(TRAILING_PUNCTUATION, '')}…` : title;
  previewTitleCache.set(preview, result);
  return result;
}

/**
 * The title to show for a session. In order: the title the user typed; the title the
 * gateway stores (unless it only repeats the message a provisional title already covers);
 * the provisional title; a title derived from the gateway's preview of the first message;
 * the placeholder.
 */
export function resolveSessionTitle(s: TitledSummary, local?: LocalTitle | null): string {
  if (local?.source === 'user') return local.title;
  const stored = gatewayTitle(s);
  if (stored && !(local && isEchoOfMessage(stored, local.basis))) return stored;
  if (local) return local.title;
  if (gatewayTitleSource(s) === 'preview' && s.preview.trim()) {
    return titleFromPreview(s.preview.trim()) ?? s.title;
  }
  return s.title;
}

/**
 * What remains of a local title once the gateway's current summary is known.
 *
 * A provisional title is dropped as soon as the gateway stores a title of its own, which a
 * placeholder repeating the message is not: the generated title may still follow it. A
 * title the user typed is kept until the gateway shows that same title while nothing is
 * still able to replace it (`settled`: no turn running and no follow-up check outstanding);
 * if the gateway shows a different one, the user's title stays.
 */
export function reconcileLocalTitle(
  local: LocalTitle | null | undefined,
  s: TitledSummary,
  settled: boolean,
): LocalTitle | null {
  if (!local) return null;
  const stored = gatewayTitle(s);
  if (local.source === 'user') {
    return settled && stored === local.title.trim() ? null : local;
  }
  if (!stored) return local;
  return isEchoOfMessage(stored, local.basis) ? local : null;
}

/**
 * Whether the provisional title should now be saved on the gateway as the session's title.
 * Only once the first turn has ended and the gateway has had its chance: a gateway that
 * names sessions itself has done so by then, and saving earlier would stop it from doing so.
 * Never for a session the gateway holds no message for: a title would make an empty
 * session look used, and the cleanup of empty sessions would keep it for good.
 */
export function shouldPersistProvisionalTitle(
  local: LocalTitle | null | undefined,
  s: TitledSummary & Pick<SessionSummary, 'localOnly' | 'messageCount'>,
): boolean {
  return Boolean(
    local &&
      local.source === 'provisional' &&
      local.title.trim() &&
      !s.localOnly &&
      s.messageCount > 0 &&
      isUntitledOnGateway(s),
  );
}

// --- Keeping a summary current --------------------------------------------------------------

type MergeableSummary = Pick<
  SessionSummary,
  'title' | 'preview' | 'messageCount' | 'updatedAt'
> & { titleSource?: GatewayTitleSource };

/**
 * Take over a freshly fetched summary of a session Iris already lists.
 *
 * A session read on its own carries no preview and no last-activity time, so those are kept
 * from the listed copy, as is a title that was cut from the preview. The activity time
 * never moves backwards. While a turn is running (`live`) the message count does not either:
 * the gateway stores the user's message a moment after it accepts the turn.
 */
export function mergeSessionSummary<T extends MergeableSummary>(
  existing: MergeableSummary | null | undefined,
  fresh: T,
  live = false,
): T {
  if (!existing) return fresh;
  const merged: T = { ...fresh };
  if (!fresh.preview.trim() && existing.preview.trim()) {
    merged.preview = existing.preview;
    if (gatewayTitleSource(fresh) === 'none' && gatewayTitleSource(existing) === 'preview') {
      merged.title = existing.title;
      merged.titleSource = 'preview';
    }
  }
  merged.updatedAt = Math.max(fresh.updatedAt, existing.updatedAt);
  if (live) merged.messageCount = Math.max(fresh.messageCount, existing.messageCount);
  return merged;
}

/** The summary of a session right after a message was sent in it: one more message, active now. */
export function withSentMessage<T extends Pick<SessionSummary, 'messageCount' | 'updatedAt'>>(
  s: T,
  nowSec: number,
): T {
  return { ...s, messageCount: s.messageCount + 1, updatedAt: Math.max(s.updatedAt, nowSec) };
}
