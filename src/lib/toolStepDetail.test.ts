import { describe, expect, it } from 'vitest';
import {
  STEP_DIFF_MAX_ROWS,
  STEP_OUTPUT_MAX_LINES,
  STEP_PARSE_MAX_CHARS,
  STEP_WRITE_MAX_LINES,
  buildToolStepDetail,
  extractHeadStringField,
  looksBinary,
} from './toolStepDetail';
import { isPathInSessionChanges, sessionChangedFileKeys, type SessionTouchedFile } from './sessionChanges';

describe('buildToolStepDetail: file edits (patch)', () => {
  it('builds a readable diff from replace-mode arguments with context, removed and added rows', () => {
    const detail = buildToolStepDetail({
      name: 'patch',
      state: 'done',
      args: JSON.stringify({
        mode: 'replace',
        path: 'src/theme.ts',
        old_string: "const a = 1;\nexport const theme = { mode: 'light' };\nconst b = 2;",
        new_string: "const a = 1;\nexport type ThemeChoice = 'system' | 'light' | 'dark';\nconst b = 2;",
      }),
      result: JSON.stringify({ ok: true, path: 'src/theme.ts' }),
    });

    expect(detail.kind).toBe('edit');
    expect(detail.failed).toBe(false);
    expect(detail.diffs).toHaveLength(1);
    const sec = detail.diffs[0];
    expect(sec.file.path).toBe('src/theme.ts');
    expect(sec.file.canOpen).toBe(true);
    expect(sec.action).toBe('edited');
    expect(sec.hasLineNumbers).toBe(false);
    expect(sec.addedCount).toBe(1);
    expect(sec.removedCount).toBe(1);
    expect(sec.diff?.rows).toEqual([
      { kind: 'same', oldLine: null, newLine: null, text: 'const a = 1;' },
      { kind: 'removed', oldLine: null, newLine: null, text: "export const theme = { mode: 'light' };" },
      { kind: 'added', oldLine: null, newLine: null, text: "export type ThemeChoice = 'system' | 'light' | 'dark';" },
      { kind: 'same', oldLine: null, newLine: null, text: 'const b = 2;' },
    ]);
  });

  it('prefers the step result unified diff with line numbers when present', () => {
    const unified = [
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -10,3 +10,3 @@',
      ' const keep = true;',
      '-const oldVal = 1;',
      '+const newVal = 2;',
      ' export { keep };',
    ].join('\n');

    const detail = buildToolStepDetail({
      name: 'patch',
      state: 'done',
      args: JSON.stringify({ path: 'src/app.ts', old_string: 'const oldVal = 1;', new_string: 'const newVal = 2;' }),
      result: JSON.stringify({ success: true, diff: unified }),
    });

    expect(detail.diffs).toHaveLength(1);
    const sec = detail.diffs[0];
    expect(sec.hasLineNumbers).toBe(true);
    expect(sec.addedCount).toBe(1);
    expect(sec.removedCount).toBe(1);
    expect(sec.diff?.rows.find((r) => r.kind === 'removed')).toEqual({
      kind: 'removed',
      oldLine: 11,
      newLine: null,
      text: 'const oldVal = 1;',
    });
    expect(sec.diff?.rows.find((r) => r.kind === 'added')).toEqual({
      kind: 'added',
      oldLine: null,
      newLine: 11,
      text: 'const newVal = 2;',
    });
  });

  it('parses multi-file V4A patch arguments cleanly', () => {
    const v4a = [
      '*** Begin Patch',
      '*** Update File: src/a.ts',
      '@@ function greet',
      ' export function greet() {',
      '-  return "hi";',
      '+  return "hello";',
      ' }',
      '*** Add File: src/new.ts',
      '+export const created = true;',
      '*** Delete File: src/old.ts',
      '*** End Patch',
    ].join('\n');

    const detail = buildToolStepDetail({
      name: 'patch',
      state: 'done',
      args: JSON.stringify({ mode: 'patch', patch: v4a }),
      result: JSON.stringify({ success: true }),
    });

    expect(detail.diffs).toHaveLength(3);
    expect(detail.diffs[0].file.path).toBe('src/a.ts');
    expect(detail.diffs[0].action).toBe('edited');
    expect(detail.diffs[0].addedCount).toBe(1);
    expect(detail.diffs[0].removedCount).toBe(1);
    expect(detail.diffs[1].file.path).toBe('src/new.ts');
    expect(detail.diffs[1].action).toBe('created');
    expect(detail.diffs[1].diff?.rows[0]).toEqual({
      kind: 'added',
      oldLine: null,
      newLine: 1,
      text: 'export const created = true;',
    });
    expect(detail.diffs[2].file.path).toBe('src/old.ts');
    expect(detail.diffs[2].action).toBe('deleted');
    expect(detail.diffs[2].file.canOpen).toBe(false);
    expect(detail.diffs[2].note).toBe('File deleted');
  });

  it('shows a failed or refused edit as not made and omits applied diffs', () => {
    const failed = buildToolStepDetail({
      name: 'patch',
      state: 'error',
      args: JSON.stringify({
        path: 'src/theme.ts',
        old_string: 'missing()',
        new_string: 'found()',
      }),
      result: JSON.stringify({ success: false, error: 'Could not find old_string in src/theme.ts' }),
    });

    expect(failed.failed).toBe(true);
    expect(failed.notMadeTitle).toBe('Change not made');
    expect(failed.errorMessage).toContain('Could not find old_string');
    expect(failed.diffs[0].diff).toBeNull();
    expect(failed.diffs[0].file.path).toBe('src/theme.ts');

    const refused = buildToolStepDetail({
      name: 'patch',
      state: 'done',
      args: JSON.stringify({
        path: 'src/config.ts',
        old_string: 'a',
        new_string: 'b',
      }),
      result: JSON.stringify({ success: false, error: 'Permission denied by user' }),
    });

    expect(refused.failed).toBe(true);
    expect(refused.notMadeTitle).toBe('Change refused — not made');
    expect(refused.diffs[0].diff).toBeNull();
  });
});

describe('buildToolStepDetail: new files (write_file)', () => {
  it('shows written content as added lines and caps long files with the omitted count', () => {
    const total = STEP_WRITE_MAX_LINES + 45;
    const content = Array.from({ length: total }, (_, i) => `export const line${i + 1} = ${i + 1};`).join('\n');

    const detail = buildToolStepDetail({
      name: 'write_file',
      state: 'done',
      args: JSON.stringify({ path: 'src/generated.ts', content }),
      result: JSON.stringify({ bytes_written: content.length }),
    });

    expect(detail.kind).toBe('write');
    expect(detail.diffs).toHaveLength(1);
    const sec = detail.diffs[0];
    expect(sec.action).toBe('written');
    expect(sec.truncated).toBe(true);
    expect(sec.omittedLines).toBe(45);
    expect(sec.totalLines).toBe(total);
    expect(sec.hasLineNumbers).toBe(true);
    expect(sec.diff?.rows).toHaveLength(STEP_WRITE_MAX_LINES + 1);
    expect(sec.diff?.rows[0]).toEqual({
      kind: 'added',
      oldLine: null,
      newLine: 1,
      text: 'export const line1 = 1;',
    });
    expect(sec.diff?.rows.at(-1)).toEqual({
      kind: 'note',
      oldLine: null,
      newLine: null,
      text: `… 45 more lines not shown (${total} lines total)`,
    });
  });

  it('shows a refused write_file as not written and does not offer Open file', () => {
    const detail = buildToolStepDetail({
      name: 'write_file',
      state: 'error',
      args: JSON.stringify({ path: 'src/secret.env', content: 'TOKEN=1' }),
      result: JSON.stringify({ error: 'BLOCKED: Approval denied for sensitive file' }),
    });

    expect(detail.failed).toBe(true);
    expect(detail.notMadeTitle).toBe('File not written — refused');
    expect(detail.diffs[0].diff).toBeNull();
    expect(detail.diffs[0].file.canOpen).toBe(false);
  });

  it('marks write_file as created only when the result explicitly reports creation', () => {
    const overwrite = buildToolStepDetail({
      name: 'write_file',
      state: 'done',
      args: JSON.stringify({ path: 'src/existing.ts', content: 'export const x = 2;\n' }),
      result: JSON.stringify({ ok: true, bytes_written: 20 }),
    });
    expect(overwrite.diffs[0].action).toBe('written');

    const created = buildToolStepDetail({
      name: 'write_file',
      state: 'done',
      args: JSON.stringify({ path: 'src/brand-new.ts', content: 'export const y = 1;\n' }),
      result: JSON.stringify({ ok: true, created: true, bytes_written: 20 }),
    });
    expect(created.diffs[0].action).toBe('created');
  });

  it('extracts file paths from live plain-text previews and sub-agent summaries without falling back to "file"', () => {
    const liveWrite = buildToolStepDetail({
      name: 'write_file',
      state: 'done',
      args: 'src/app.ts',
      result: null,
    });
    expect(liveWrite.diffs).toHaveLength(1);
    expect(liveWrite.diffs[0].file.path).toBe('src/app.ts');
    expect(liveWrite.diffs[0].file.cleanPath).toBe('src/app.ts');
    expect(liveWrite.diffs[0].file.canOpen).toBe(true);
    expect(liveWrite.diffs[0].action).toBe('written');

    const livePatch = buildToolStepDetail({
      name: 'patch',
      state: 'done',
      args: 'src/app.ts',
      result: null,
    });
    expect(livePatch.diffs).toHaveLength(1);
    expect(livePatch.diffs[0].file.path).toBe('src/app.ts');
    expect(livePatch.diffs[0].file.cleanPath).toBe('src/app.ts');
    expect(livePatch.diffs[0].file.canOpen).toBe(true);

    const subagentWrite = buildToolStepDetail({
      name: 'write_file',
      state: 'done',
      args: null,
      summary: 'src/app.ts',
      result: null,
    });
    expect(subagentWrite.diffs[0].file.path).toBe('src/app.ts');
    expect(subagentWrite.diffs[0].file.canOpen).toBe(true);

    const subagentPatch = buildToolStepDetail({
      name: 'patch',
      state: 'done',
      args: null,
      summary: 'patch src/app.ts',
      result: null,
    });
    expect(subagentPatch.diffs[0].file.path).toBe('src/app.ts');
    expect(subagentPatch.diffs[0].file.canOpen).toBe(true);

    const unknownWrite = buildToolStepDetail({
      name: 'write_file',
      state: 'done',
      args: null,
      summary: '',
      result: null,
    });
    expect(unknownWrite.diffs[0].file.path).toBe('');
    expect(unknownWrite.diffs[0].file.cleanPath).toBeNull();
    expect(unknownWrite.diffs[0].file.canOpen).toBe(false);

    const unknownPatch = buildToolStepDetail({
      name: 'patch',
      state: 'done',
      args: JSON.stringify({ old_string: 'a', new_string: 'b' }),
      result: null,
    });
    expect(unknownPatch.diffs[0].file.path).toBe('');
    expect(unknownPatch.diffs[0].file.cleanPath).toBeNull();
    expect(unknownPatch.diffs[0].file.canOpen).toBe(false);
  });

  it('omits File deleted and Moved from notes when delete_file or move_file has unknown or running state', () => {
    const unknownDelete = buildToolStepDetail({
      name: 'delete_file',
      state: 'unknown',
      args: JSON.stringify({ path: 'src/obsolete.ts' }),
      result: null,
    });
    expect(unknownDelete.diffs).toHaveLength(1);
    expect(unknownDelete.diffs[0].action).toBe('deleted');
    expect(unknownDelete.diffs[0].note).toBeNull();

    const doneDelete = buildToolStepDetail({
      name: 'delete_file',
      state: 'done',
      args: JSON.stringify({ path: 'src/obsolete.ts' }),
      result: JSON.stringify({ ok: true }),
    });
    expect(doneDelete.diffs[0].note).toBe('File deleted');

    const unknownMove = buildToolStepDetail({
      name: 'move_file',
      state: 'unknown',
      args: JSON.stringify({ source: 'src/old.ts', destination: 'src/new.ts' }),
      result: null,
    });
    expect(unknownMove.diffs).toHaveLength(1);
    expect(unknownMove.diffs[0].action).toBe('moved');
    expect(unknownMove.diffs[0].note).toBeNull();

    const doneMove = buildToolStepDetail({
      name: 'move_file',
      state: 'done',
      args: JSON.stringify({ source: 'src/old.ts', destination: 'src/new.ts' }),
      result: JSON.stringify({ ok: true }),
    });
    expect(doneMove.diffs[0].note).toBe('Moved from src/old.ts');
  });
});

describe('buildToolStepDetail: commands, reads, searches, and unknown tools', () => {
  it('formats terminal steps with command, exit code, cwd, and plain output', () => {
    const detail = buildToolStepDetail({
      name: 'terminal',
      state: 'done',
      args: JSON.stringify({ command: 'pnpm test', workdir: '/workspace/demo-app' }),
      result: JSON.stringify({ exit_code: 0, output: '14 passed\n0 failed' }),
    });

    expect(detail.kind).toBe('command');
    expect(detail.command).toBe('pnpm test');
    expect(detail.meta).toEqual(['exit 0', '/workspace/demo-app']);
    expect(detail.output?.text).toBe('14 passed\n0 failed');
  });

  it('formats read_file steps with file path, range metadata, and plain content', () => {
    const detail = buildToolStepDetail({
      name: 'read_file',
      state: 'done',
      args: JSON.stringify({ path: 'src/theme.ts', offset: 1, limit: 40 }),
      result: JSON.stringify({ content: '1|export const ok = true;', total_lines: 40 }),
    });

    expect(detail.kind).toBe('read');
    expect(detail.file?.path).toBe('src/theme.ts');
    expect(detail.file?.canOpen).toBe(true);
    expect(detail.meta).toEqual(['lines 1–40', '40 lines total']);
    expect(detail.output?.text).toBe('1|export const ok = true;');
  });

  it('formats search_files steps with pattern, path, glob, and readable match lines', () => {
    const detail = buildToolStepDetail({
      name: 'search_files',
      state: 'done',
      args: JSON.stringify({ pattern: 'resolveTheme', path: 'src', file_glob: '*.ts' }),
      result: JSON.stringify({
        total_count: 2,
        matches: [
          { path: 'src/theme.ts', line_number: 5, content: 'export function resolveTheme() {}' },
          { path: 'src/main.ts', line_number: 12, content: 'resolveTheme("system");' },
        ],
      }),
    });

    expect(detail.kind).toBe('search');
    expect(detail.search).toEqual({ pattern: 'resolveTheme', path: 'src', glob: '*.ts', target: null });
    expect(detail.meta).toEqual(['2 matches']);
    expect(detail.output?.text).toContain('src/theme.ts:5  export function resolveTheme() {}');
    expect(detail.output?.text).toContain('src/main.ts:12  resolveTheme("system");');
  });

  it('falls back to a tidy key-value list for unknown tools', () => {
    const detail = buildToolStepDetail({
      name: 'mcp__tracker__list_items',
      state: 'done',
      args: JSON.stringify({ project: 'demo-app', limit: 10, open_only: true }),
      result: JSON.stringify({ output: '3 open items' }),
    });

    expect(detail.kind).toBe('generic');
    expect(detail.entries).toEqual([
      { key: 'project', value: 'demo-app', multiline: false },
      { key: 'limit', value: '10', multiline: false },
      { key: 'open_only', value: 'true', multiline: false },
    ]);
    expect(detail.output?.text).toBe('3 open items');
  });
});

describe('buildToolStepDetail: safety bounds, binary, cut-off, and empty inputs', () => {
  it('handles huge oversized arguments without full JSON.parse or freezing', () => {
    const huge = `{"path":"src/big.ts","content":"${'x'.repeat(STEP_PARSE_MAX_CHARS + 50_000)}"}`;
    const start = performance.now();
    const detail = buildToolStepDetail({
      name: 'write_file',
      state: 'done',
      args: huge,
      result: JSON.stringify({ bytes_written: STEP_PARSE_MAX_CHARS + 50_000 }),
    });
    expect(performance.now() - start).toBeLessThan(200);
    expect(detail.diffs[0].file.path).toBe('src/big.ts');
    expect(detail.diffs[0].diff).toBeNull();
    expect(detail.diffs[0].note).toContain('too large');
  });

  it('detects binary content and refuses to render raw binary bytes', () => {
    expect(looksBinary('hello\x00world')).toBe(true);
    expect(looksBinary('normal text\nwith tabs\t!')).toBe(false);

    const detail = buildToolStepDetail({
      name: 'write_file',
      state: 'done',
      args: JSON.stringify({ path: 'assets/logo.bin', content: 'PNG\x00\x01\x02\x03' }),
      result: JSON.stringify({ bytes_written: 7 }),
    });
    expect(detail.diffs[0].diff).toBeNull();
    expect(detail.diffs[0].note).toContain('Binary');
  });

  it('handles cut-off JSON arguments cleanly without throwing', () => {
    const detail = buildToolStepDetail({
      name: 'patch',
      state: 'done',
      args: '{"path":"src/cut.ts","old_string":"unterminated',
      result: null,
    });
    expect(detail.diffs[0].file.path).toBe('src/cut.ts');
    expect(detail.diffs[0].note).toContain('cut off');
  });

  it('handles steps without arguments or results cleanly', () => {
    const detail = buildToolStepDetail({
      name: 'terminal',
      state: 'unknown',
      args: null,
      result: null,
    });
    expect(detail.kind).toBe('command');
    expect(detail.hasRaw).toBe(false);
    expect(detail.output).toBeNull();
  });

  it('caps large diffs and long command output with omission counts', () => {
    const manyLines = Array.from({ length: STEP_DIFF_MAX_ROWS + 80 }, (_, i) => `+line ${i}`).join('\n');
    const diff = `--- a/src/huge.ts\n+++ b/src/huge.ts\n@@ -0,0 +1,${STEP_DIFF_MAX_ROWS + 80} @@\n${manyLines}`;
    const patchDetail = buildToolStepDetail({
      name: 'patch',
      state: 'done',
      args: JSON.stringify({ path: 'src/huge.ts' }),
      result: JSON.stringify({ success: true, diff }),
    });
    expect(patchDetail.diffs[0].truncated).toBe(true);
    expect(patchDetail.diffs[0].omittedLines).toBe(80);
    expect(patchDetail.diffs[0].diff?.rows.at(-1)?.text).toContain('80 more diff lines');

    const longOut = Array.from({ length: STEP_OUTPUT_MAX_LINES + 25 }, (_, i) => `row ${i}`).join('\n');
    const cmdDetail = buildToolStepDetail({
      name: 'terminal',
      state: 'done',
      args: JSON.stringify({ command: 'cat log.txt' }),
      result: JSON.stringify({ exit_code: 0, output: longOut }),
    });
    expect(cmdDetail.output?.truncated).toBe(true);
    expect(cmdDetail.output?.omittedLines).toBe(25);
  });
});

describe('sessionChangedFileKeys & isPathInSessionChanges', () => {
  it('matches relative and absolute paths against the chat changes list', () => {
    const touched: SessionTouchedFile[] = [
      { rawPath: 'src/theme.ts', oldRawPath: null, action: 'edited', editCount: 1, lastOrder: 1, inProgress: false },
      { rawPath: 'src/new.ts', oldRawPath: 'src/old.ts', action: 'moved', editCount: 1, lastOrder: 2, inProgress: false },
    ];
    const keys = sessionChangedFileKeys(touched, '/workspace/demo-app');

    expect(isPathInSessionChanges('src/theme.ts', '/workspace/demo-app', keys)).toBe(true);
    expect(isPathInSessionChanges('/workspace/demo-app/src/theme.ts', '/workspace/demo-app', keys)).toBe(true);
    expect(isPathInSessionChanges('src/old.ts', '/workspace/demo-app', keys)).toBe(true);
    expect(isPathInSessionChanges('src/untouched.ts', '/workspace/demo-app', keys)).toBe(false);
  });
});

describe('extractHeadStringField', () => {
  it('picks the first non-blank key in keys order regardless of order in the text', () => {
    const raw = '{"file_path": "src/second.ts", "path": "src/first.ts", "content": "cut off';
    expect(extractHeadStringField(raw, ['path', 'file_path'])).toBe('src/first.ts');

    const blankPreferred = '{"path": "   ", "file_path": "src/fallback.ts", "content": "cut off';
    expect(extractHeadStringField(blankPreferred, ['path', 'file_path'])).toBe('src/fallback.ts');
  });

  it('decodes JSON escapes and falls back to raw text when decoding fails', () => {
    const escaped = '{"path": "src\\\\dir\\/\\u0061\\"b.ts", "content": "cut off';
    expect(extractHeadStringField(escaped, ['path'])).toBe('src\\dir/a"b.ts');

    // Invalid escape sequence (`\q`) fails JSON.parse and falls back to the raw captured text.
    const badEscape = '{"path": "src\\\\\\qfile.ts", "content": "cut off';
    expect(extractHeadStringField(badEscape, ['path'])).toBe('src\\\\\\qfile.ts');
  });

  it('returns no value for a key whose string value is cut off mid-string', () => {
    expect(extractHeadStringField('{"path": "src/unterminated', ['path'])).toBeNull();
    expect(
      extractHeadStringField('{"file_path": "src/complete.ts", "path": "src/unterminated', ['path', 'file_path']),
    ).toBe('src/complete.ts');
  });

  it('ignores escaped key-value pairs inside another string value, including cut-off values', () => {
    const closedContent =
      '{"content": "example {\\"path\\": \\"x\\"}", "file_path": "src/real.ts", "tail": "cut off';
    expect(extractHeadStringField(closedContent, ['path', 'file_path'])).toBe('src/real.ts');

    const onlyInsideContent = '{"content": "example {\\"path\\": \\"x\\"}"}';
    expect(extractHeadStringField(onlyInsideContent, ['path'])).toBeNull();

    const cutOffContent = '{"content": "example {\\"path\\": \\"x\\" and cut off';
    expect(extractHeadStringField(cutOffContent, ['path'])).toBeNull();

    const cutOffTrailingSlash = '{"content": "example {\\"path\\": \\"x\\" \\';
    expect(extractHeadStringField(cutOffTrailingSlash, ['path'])).toBeNull();
  });
});
