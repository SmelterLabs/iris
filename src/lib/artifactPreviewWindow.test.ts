// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  MARKDOWN_INITIAL_CHUNK_CHARS,
  MARKDOWN_PROGRESSIVE_MIN_CHARS,
  SOURCE_PROGRESSIVE_MIN_LINES,
  buildSourceGutter,
  buildSourceLineIndex,
  commentsExceedRawMarkdownSlice,
  commentsNeedExpansion,
  extractMarkdownLinkDefinitions,
  findMarkdownSliceEnd,
  isFindShortcut,
  planMarkdownPreview,
  shouldProgressiveMarkdown,
  sliceSourceLines,
  withMarkdownLinkDefinitions,
} from './artifactPreviewWindow';
import { countLines } from './artifactRender';
import type { FileComment } from './fileComments';
import { renderMarkdown } from './markdown';

function makeSections(count: number, body = 'Paragraph text with **bold** and `code`.'): string {
  const parts: string[] = [];
  for (let i = 0; i < count; i += 1) {
    parts.push(`## Section ${i}\n\n${body} (${i})\n\n`);
  }
  return parts.join('');
}

function makeComment(quote: string, start = 0): FileComment {
  return {
    id: 'c1',
    anchor: { kind: 'text', quote, start, before: '', after: '' },
    body: 'Check this',
    draft: null,
    version: 'v1',
  };
}

describe('Markdown progressive slicing', () => {
  it('bypasses documents at or below the 64 KB threshold', () => {
    const exact = 'a'.repeat(MARKDOWN_PROGRESSIVE_MIN_CHARS);
    expect(shouldProgressiveMarkdown(exact)).toBe(false);
    expect(planMarkdownPreview(exact)).toBeNull();

    const over = makeSections(1200);
    expect(over.length).toBeGreaterThan(MARKDOWN_PROGRESSIVE_MIN_CHARS);
    expect(shouldProgressiveMarkdown(over)).toBe(true);
    const plan = planMarkdownPreview(over);
    expect(plan).not.toBeNull();
    expect(plan!.firstEnd).toBeGreaterThanOrEqual(MARKDOWN_INITIAL_CHUNK_CHARS);
    expect(plan!.firstEnd).toBeLessThan(over.length);
  });

  it('never splits inside backtick, tilde, or nested fenced code blocks', () => {
    const prefix = makeSections(520);
    const fenceBody = 'const x = 1;\n\nconst y = 2;\n'.repeat(600);
    const md = `${prefix}\n\`\`\`ts\n${fenceBody}\`\`\`\n\n## After Fence\n\n${makeSections(400)}`;
    const fenceStart = md.indexOf('```ts');
    const fenceCloseEnd = md.indexOf('## After Fence');
    expect(fenceStart).toBeLessThan(MARKDOWN_INITIAL_CHUNK_CHARS);
    expect(fenceCloseEnd).toBeGreaterThan(MARKDOWN_INITIAL_CHUNK_CHARS);

    const cut = findMarkdownSliceEnd(md, 0, MARKDOWN_INITIAL_CHUNK_CHARS);
    // Must wait until after the closing fence, never cutting at blank lines inside it.
    expect(cut).toBe(fenceCloseEnd);
    expect(md.slice(0, cut).trimEnd().endsWith('```')).toBe(true);

    // Also verify tilde fence containing backticks.
    const tildeMd = `${prefix}\n~~~md\n\`\`\`js\nhello\n\nworld\n\`\`\`\n${'line\n\n'.repeat(4000)}~~~\n\n## After Tilde\n\n${makeSections(300)}`;
    const afterTilde = tildeMd.indexOf('## After Tilde');
    expect(findMarkdownSliceEnd(tildeMd, 0, MARKDOWN_INITIAL_CHUNK_CHARS)).toBe(afterTilde);
  });

  it('never splits inside a GFM table', () => {
    const prefix = makeSections(520);
    const tableRows = ['| Key | Value |', '| --- | --- |'];
    for (let i = 0; i < 600; i += 1) tableRows.push(`| key_${i} | val_${i} |`);
    const table = `${tableRows.join('\n')}\n\n`;
    const md = `${prefix}${table}## After Table\n\n${makeSections(400)}`;
    const afterTable = md.indexOf('## After Table');

    const cut = findMarkdownSliceEnd(md, 0, MARKDOWN_INITIAL_CHUNK_CHARS);
    expect(cut).toBe(afterTable);
    expect(md.slice(0, cut)).toContain('| key_599 | val_599 |');
  });

  it('prefers top-level boundaries over splitting lists or indented continuations', () => {
    const prefix = makeSections(560);
    const looseList = Array.from({ length: 80 }, (_, i) => `- item ${i}\n\n  indented detail ${i}\n\n`).join('');
    const md = `${prefix}${looseList}## After List\n\n${makeSections(400)}`;
    const listStart = prefix.length;
    const afterList = md.indexOf('## After List');
    expect(listStart).toBeLessThan(MARKDOWN_INITIAL_CHUNK_CHARS);
    expect(afterList).toBeGreaterThan(MARKDOWN_INITIAL_CHUNK_CHARS);

    const cut = findMarkdownSliceEnd(md, 0, MARKDOWN_INITIAL_CHUNK_CHARS);
    expect(cut).toBe(afterList);
  });

  it('reconstructs the entire document byte-for-byte across consecutive chunks', () => {
    const md = makeSections(1500);
    const chunks: string[] = [];
    let pos = 0;
    while (pos < md.length) {
      const next = findMarkdownSliceEnd(md, pos, 36 * 1024);
      expect(next).toBeGreaterThan(pos);
      chunks.push(md.slice(pos, next));
      pos = next;
    }
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.join('')).toBe(md);
  });

  it('absorbs a small trailing tail instead of creating a tiny final chunk', () => {
    const md = makeSections(700);
    const cut = findMarkdownSliceEnd(md, 0, md.length - 4096);
    expect(cut).toBe(md.length);
  });
});

describe('Markdown link reference definition preservation', () => {
  it('fast-paths documents without reference definitions', () => {
    expect(extractMarkdownLinkDefinitions('# Hello\n\nNo links here.\n')).toBe('');
  });

  it('extracts top-level single-line and multi-line definitions while ignoring fences and prose', () => {
    const md = [
      '# Guide',
      '',
      'Read [the spec][SPEC] and [guide][multi-line] and [dup][same].', '',
      '[note]: this is plain prose with extra words, not a link definition',
      '',
      '```md',
      '[inside-fence]: https://example.test/ignored',
      '```', '',
      '[spec]: https://example.test/spec "Spec Title"',
      '[multi-line]:',
      '  <https://example.test/multi>',
      '  (Multi Title)',
      '[same]: https://example.test/first',
      '[SAME]: https://example.test/second-ignored',
    ].join('\n');

    const defs = extractMarkdownLinkDefinitions(md);
    expect(defs).toContain('[spec]: https://example.test/spec "Spec Title"');
    expect(defs).toContain('[multi-line]:\n  <https://example.test/multi>\n  (Multi Title)');
    expect(defs).toContain('https://example.test/first');
    expect(defs).not.toContain('second-ignored');
    expect(defs).not.toContain('inside-fence');
    expect(defs).not.toContain('plain prose');

    // Rendering chunk 0 alone with extracted definitions resolves all links cleanly.
    const chunk0 = '# Guide\n\nRead [the spec][SPEC] and [guide][multi-line] and [dup][same].\n';
    const html = renderMarkdown(withMarkdownLinkDefinitions(chunk0, defs), { cache: false });
    const div = document.createElement('div');
    div.innerHTML = html;
    const anchors = Array.from(div.querySelectorAll('a')).map((a) => ({
      text: a.textContent,
      href: a.getAttribute('href'),
      title: a.getAttribute('title'),
    }));
    expect(anchors).toEqual([
      { text: 'the spec', href: 'https://example.test/spec', title: 'Spec Title' },
      { text: 'guide', href: 'https://example.test/multi', title: 'Multi Title' },
      { text: 'dup', href: 'https://example.test/first', title: null },
    ]);
  });
});

describe('Source line windowing and flush helpers', () => {
  it('matches countLines and reconstructs text byte-for-byte across line slices', () => {
    const samples = ['', '\n', '\n\n', 'one', 'one\n', 'one\ntwo', 'one\n\nthree\n'];
    for (const text of samples) {
      const idx = buildSourceLineIndex(text);
      expect(idx.lineCount).toBe(countLines(text));
      expect(sliceSourceLines(text, idx, 0, idx.lineCount)).toBe(text);
    }

    const lines = Array.from({ length: SOURCE_PROGRESSIVE_MIN_LINES + 350 }, (_, i) => `const n${i} = ${i};\n`).join('');
    const idx = buildSourceLineIndex(lines);
    expect(idx.lineCount).toBe(SOURCE_PROGRESSIVE_MIN_LINES + 350);
    const first = sliceSourceLines(lines, idx, 0, 400);
    const second = sliceSourceLines(lines, idx, 400, 800);
    const third = sliceSourceLines(lines, idx, 800, idx.lineCount);
    expect(first + second + third).toBe(lines);
    expect(buildSourceGutter(1, 3)).toBe('1\n2\n3');
    expect(buildSourceGutter(401, 3)).toBe('401\n402\n403');
  });

  it('recognizes find-in-page shortcuts without intercepting unrelated chords', () => {
    const base = { key: 'f', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false };
    expect(isFindShortcut({ ...base, ctrlKey: true })).toBe(true);
    expect(isFindShortcut({ ...base, metaKey: true, key: 'F' })).toBe(true);
    expect(isFindShortcut({ ...base, key: 'F3' })).toBe(true);
    expect(isFindShortcut({ ...base, key: 'F3', shiftKey: true })).toBe(true);
    expect(isFindShortcut(base)).toBe(false);
    expect(isFindShortcut({ ...base, ctrlKey: true, shiftKey: true })).toBe(false);
    expect(isFindShortcut({ ...base, ctrlKey: true, altKey: true })).toBe(false);
  });

  it('detects when comments target content beyond the rendered slice', () => {
    expect(commentsNeedExpansion([], 'hello')).toBe(false);
    expect(commentsNeedExpansion([makeComment('hello', 0)], 'hello world')).toBe(false);
    expect(commentsNeedExpansion([makeComment('tail line', 9000)], 'hello world')).toBe(true);
    expect(commentsExceedRawMarkdownSlice([], 100)).toBe(false);
    expect(commentsExceedRawMarkdownSlice([makeComment('hi', 10)], 100)).toBe(false);
    expect(commentsExceedRawMarkdownSlice([makeComment('far', 50000)], 36000)).toBe(true);
  });
});
