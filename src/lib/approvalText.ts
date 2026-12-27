/**
 * How the approval card shows text the agent wrote. The user decides by what they read, so
 * nothing in it may be invisible, change the order of what surrounds it, or join two lines.
 *
 * Characters are shown as they are only when they are known to be visible: ASCII, the scripts
 * in everyday use, common punctuation and symbols, and emoji. Everything else becomes a code
 * such as `U+202E`. A list of the characters to hide would miss some: blank ones are found
 * among letters, marks and symbols too (U+13441, U+16FE4, U+1D159, U+2800).
 */

const scripts = (codes: string) =>
  codes
    .split(' ')
    .map((code) => `\\p{scx=${code}}`)
    .join('');

const LTR_SCRIPTS = scripts(
  'Latn Grek Cyrl Armn Geor Deva Beng Guru Gujr Orya Taml Telu Knda Mlym Sinh Thai Laoo Tibt Mymr Khmr Ethi Hani Hira Kana Bopo Hang',
);
const RTL_SCRIPTS = scripts('Hebr Arab Syrc Thaa Nkoo Adlm');

/** Punctuation, arrows, mathematics, box drawing and shapes, and full-width forms. */
const SYMBOLS =
  '\\u00A1-\\u00BF\\u00D7\\u00F7\\u02B0-\\u02FF\\u2010-\\u2027\\u2030-\\u205E\\u2070-\\u20CF' +
  '\\u2100-\\u23FF\\u2460-\\u27FF\\u2900-\\u2BFF\\uFF01-\\uFF65\\uFFE0-\\uFFE6';

/** Never shown as they are: controls, unassigned, spaces other than ASCII's, fillers, lone marks. */
const VISIBLE = '(?![\\p{C}\\p{Z}\\p{M}\\p{DI}\\u303F])';

/** Accents and vowel signs, shown only on a letter and only as many as real words stack. */
const MARKS = `(?:(?=\\p{M})(?!\\p{DI})[${LTR_SCRIPTS}${RTL_SCRIPTS}\\u0300-\\u036F]){0,6}`;

/**
 * Group 1: shown as it is. Group 2: a right-to-left stretch (excluding characters that Group 1
 * matches first, such as U+204F). Neither: shown as a code.
 */
const TOKEN = new RegExp(
  '((?:' +
    [
      '[\\t -~]+(?!\\p{M})',
      `(?=\\p{L})${VISIBLE}[${LTR_SCRIPTS}]${MARKS}`,
      '[\\t -~]',
      '(?!\\p{C})[\\p{ExtPict}\\p{Emoji_Presentation}\\p{Emoji_Modifier}]\\uFE0F?',
      `${VISIBLE}[${LTR_SCRIPTS}${SYMBOLS}]`,
    ].join('|') +
    `)+)|((?:${VISIBLE}(?![${LTR_SCRIPTS}${SYMBOLS}])[${RTL_SCRIPTS}]${MARKS})+)|[^]`,
  'gu',
);

/** Blank lines in a row from which they are shown as one marker. */
const BLANK_RUN = 3;
/** Different codes in a row that are written out; the rest is counted. */
const CODES_SHOWN = 12;

/** Fast-path matchers for pure printable ASCII lines and Unix-newline text. */
const ASCII_VISIBLE_LINE = /^[\t -~]*$/;
const ASCII_VISIBLE_UNIX = /^[\t\n -~]*$/;
const BLANK_RUN_UNIX = new RegExp(`(?:^|\\n)(?:[\\t ]*\\n){${BLANK_RUN - 1}}[\\t ]*(?:\\n|$)`);
const HIDDEN_CONT_UNIX = /\\[\t ]+\n/;

/** Combining marks, emoji skin-tone modifiers and VS16 stay attached to their base character. */
const CLUSTER_CONTINUATION = /^[\p{M}\p{Emoji_Modifier}\uFE0F]/u;
/** Minimum rendered length before `ApprovalText` splits into content-visibility chunks. */
export const APPROVAL_CHUNK_THRESHOLD = 4096;
/** Target UTF-16 code units per chunk when splitting large approval text. */
export const APPROVAL_CHUNK_CHARS = 4096;
/** Lookahead past `maxChars` to end a chunk on a newline before hard-splitting a giant line. */
const LINE_LOOKAHEAD = 1024;

export interface ApprovalSegment {
  /**
   * `rtl` is a stretch of right-to-left characters, to be isolated from its surroundings, and
   * `gap` the marker of blank lines that were left out.
   */
  kind: 'text' | 'rtl' | 'code' | 'gap';
  text: string;
}

export interface ApprovalText {
  segments: ApprovalSegment[];
  /** How many characters are shown as codes. */
  coded: number;
}

class Writer {
  readonly segments: ApprovalSegment[] = [];
  coded = 0;
  /** The codes of the stretch being read, each with how often it came in a row. */
  private codes: Array<{ code: string; count: number }> = [];

  add(kind: ApprovalSegment['kind'], text: string): void {
    this.closeCodes();
    const last = this.segments[this.segments.length - 1];
    if (last?.kind === kind) last.text += text;
    else this.segments.push({ kind, text });
  }

  addCode(char: string): void {
    this.coded += 1;
    const code = `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
    const last = this.codes[this.codes.length - 1];
    if (last?.code === code) last.count += 1;
    else this.codes.push({ code, count: 1 });
  }

  read(line: string): void {
    if (line.length === 0) return;
    if (ASCII_VISIBLE_LINE.test(line)) {
      this.add('text', line);
      return;
    }
    TOKEN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = TOKEN.exec(line)) !== null) {
      if (match[1] !== undefined) this.add('text', match[0]);
      else if (match[2] !== undefined) this.add('rtl', match[0]);
      else this.addCode(match[0]);
    }
  }

  finish(): ApprovalText {
    this.closeCodes();
    return { segments: this.segments, coded: this.coded };
  }

  private closeCodes(): void {
    if (this.codes.length === 0) return;
    const shown = this.codes
      .slice(0, CODES_SHOWN)
      .map(({ code, count }) => (count > 1 ? `${code} ×${count}` : code));
    const left = this.codes.slice(CODES_SHOWN).reduce((sum, { count }) => sum + count, 0);
    if (left > 0) shown.push(`and ${left} more`);
    this.codes = [];
    this.segments.push({ kind: 'code', text: shown.join(' ') });
  }
}

/** The pieces to show `text` with, line breaks included. */
export function approvalText(text: string): ApprovalText {
  if (ASCII_VISIBLE_UNIX.test(text)) {
    const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text;
    if (trimmed.length === 0) return { segments: [], coded: 0 };
    if (!BLANK_RUN_UNIX.test(trimmed) && !HIDDEN_CONT_UNIX.test(trimmed)) {
      return { segments: [{ kind: 'text', text: trimmed }], coded: 0 };
    }
  }
  // Windows line endings are only that when every line has them; a stray CR is shown.
  const windows = !/(?:^|[^\r])\n/.test(text);
  const lines = text.replace(windows ? /\r\n$/ : /\n$/, '').split(windows ? '\r\n' : '\n');
  const out = new Writer();
  for (let i = 0; i < lines.length; ) {
    if (i > 0) out.add('text', '\n');
    let end = i;
    while (end < lines.length && /^[\t ]*$/.test(lines[end])) end += 1;
    if (end - i >= BLANK_RUN) {
      out.add('gap', `[${end - i} blank lines]`);
      i = end;
      continue;
    }
    const line = lines[i];
    i += 1;
    // A backslash joins the next line to this one only when nothing at all comes after it.
    const ending = i < lines.length ? /\\([\t ]*)$/.exec(line) : null;
    const hidden = ending ? ending[1] + (windows ? '\r' : '') : '';
    out.read(ending ? line.slice(0, line.length - ending[1].length) : line);
    for (const char of hidden) out.addCode(char);
  }
  return out.finish();
}

/** The same for a label of a few words: one string, with codes (also for line breaks) in brackets. */
export function approvalLabel(text: string): string {
  const out = new Writer();
  out.read(text);
  return out
    .finish()
    .segments.map((segment) => (segment.kind === 'code' ? `[${segment.text}]` : segment.text))
    .join('');
}

/**
 * Advance a hard-split index past any UTF-16 surrogate pair boundary, combining mark, emoji
 * modifier, or variation selector so a chunk boundary never tears a code point or grapheme.
 */
function safeSplitIndex(text: string, target: number): number {
  let index = target;
  if (index > 0 && index < text.length) {
    const prev = text.charCodeAt(index - 1);
    const curr = text.charCodeAt(index);
    if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
      index += 1;
    }
  }
  const limit = Math.min(text.length, index + 16);
  while (index < limit) {
    const cp = text.codePointAt(index)!;
    const step = cp > 0xffff ? 2 : 1;
    if (!CLUSTER_CONTINUATION.test(text.slice(index, index + step))) break;
    index += step;
  }
  return index;
}

/**
 * Group large approval text into newline-aligned chunks so off-screen blocks can be skipped via
 * `content-visibility: auto`. Returns `null` for short text or single-chunk results so ordinary
 * requests keep their unchunked DOM.
 */
export function chunkApprovalSegments(
  segments: readonly ApprovalSegment[],
  maxChars = APPROVAL_CHUNK_CHARS,
): ApprovalSegment[][] | null {
  let total = 0;
  for (const seg of segments) total += seg.text.length;
  if (total <= Math.max(APPROVAL_CHUNK_THRESHOLD, maxChars)) return null;

  const hardCap = maxChars + LINE_LOOKAHEAD;
  const chunks: ApprovalSegment[][] = [];
  let current: ApprovalSegment[] = [];
  let chars = 0;

  const flush = () => {
    if (current.length > 0) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
  };

  const appendText = (piece: string) => {
    if (piece.length === 0) return;
    const last = current[current.length - 1];
    if (last?.kind === 'text') last.text += piece;
    else current.push({ kind: 'text', text: piece });
    chars += piece.length;
  };

  for (const seg of segments) {
    if (seg.kind === 'text') {
      const s = seg.text;
      let start = 0;
      while (start < s.length) {
        const remaining = maxChars - chars;
        if (remaining > 0 && s.length - start <= remaining) {
          appendText(s.slice(start));
          break;
        }
        const target = start + Math.max(0, remaining);
        const prevNl = remaining > 0 ? s.lastIndexOf('\n', target - 1) : -1;
        if (prevNl >= start) {
          appendText(s.slice(start, prevNl + 1));
          start = prevNl + 1;
          flush();
          continue;
        }
        const nextNl = s.indexOf('\n', target);
        if (nextNl !== -1 && chars + (nextNl + 1 - start) <= hardCap) {
          appendText(s.slice(start, nextNl + 1));
          start = nextNl + 1;
          flush();
          continue;
        }
        if (nextNl === -1 && chars + (s.length - start) <= hardCap) {
          appendText(s.slice(start));
          break;
        }
        const cut = chars < maxChars ? start + (maxChars - chars) : start + Math.max(1, hardCap - chars);
        const splitAt = safeSplitIndex(s, Math.min(s.length, cut));
        appendText(s.slice(start, splitAt));
        start = splitAt;
        flush();
      }
    } else if (seg.kind === 'rtl') {
      const s = seg.text;
      if (chars + s.length <= hardCap) {
        current.push(seg);
        chars += s.length;
      } else {
        let start = 0;
        while (start < s.length) {
          const limit = chars < maxChars ? maxChars - chars : Math.max(1, hardCap - chars);
          if (s.length - start <= limit) {
            current.push({ kind: 'rtl', text: s.slice(start) });
            chars += s.length - start;
            break;
          }
          const splitAt = safeSplitIndex(s, start + limit);
          current.push({ kind: 'rtl', text: s.slice(start, splitAt) });
          start = splitAt;
          flush();
        }
      }
    } else {
      current.push(seg);
      chars += seg.text.length;
      if (chars >= hardCap) flush();
    }
  }
  flush();
  return chunks.length > 1 ? chunks : null;
}
