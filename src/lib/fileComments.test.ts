import { afterEach, describe, expect, it } from 'vitest';
import { locateLine, parseFileDiff, rowAnchor } from './diffLines';
import {
  cancelComment,
  commentsFor,
  moveComments,
  removeComment,
  resetComments,
  saveComment,
  startComment,
} from './fileCommentStore.svelte';
import {
  commentFileName,
  commentsMessage,
  contentVersion,
  locateText,
  type LineAnchor,
  type TextAnchor,
} from './fileComments';

function words(text: string, quote: string, from = 0): TextAnchor {
  const start = text.indexOf(quote, from);
  const end = start + quote.length;
  return {
    kind: 'text',
    quote,
    start,
    before: text.slice(Math.max(0, start - 32), start),
    after: text.slice(end, end + 32),
  };
}

describe('the message', () => {
  const line = (side: 'old' | 'new', at: number, quote: string): LineAnchor => ({ kind: 'line', side, line: at, quote });

  it('is a numbered list with the quoted words', () => {
    const text = 'Cover questions until midnight on launch day.';
    expect(
      commentsMessage('Launch brief.md', [
        { anchor: words(text, 'until midnight on launch day'), body: 'Only until 5 PM.', draft: null },
        { anchor: words(text, 'Cover'), body: 'old', draft: 'Who does?' },
      ]),
    ).toBe(
      'Two comments on Launch brief.md:\n\n1. "until midnight on launch day"\nOnly until 5 PM.\n\n2. "Cover"\nWho does?',
    );
  });

  it('names lines, and says when the file changed', () => {
    expect(
      commentsMessage('src/theme.ts', [{ anchor: line('new', 3, '  const a = 1;'), body: 'Rename.', draft: null }], true),
    ).toBe('One comment on src/theme.ts (the file has changed since I commented):\n\n1. Line 3: "const a = 1;"\nRename.');
    expect(commentsMessage('a.ts', [{ anchor: line('old', 7, ''), body: 'Keep.', draft: null }])).toContain(
      '1. Removed line 7 (blank)\nKeep.',
    );
  });

  it('shortens a long quote in the middle', () => {
    const quote = `${'first '.repeat(100)}and ${'last '.repeat(100)}`;
    const message = commentsMessage('a.md', [{ anchor: words(quote, quote), body: 'Too long.', draft: null }]);
    expect(message).toMatch(/1\. "first .* … .*last"\n/);
    expect(message.length).toBeLessThan(400);
  });

  it('names the file as the agent finds it from its folder', () => {
    expect(commentFileName('/workspace/demo/docs/a.md', '/workspace/demo/')).toBe('docs/a.md');
    expect(commentFileName('C:\\Work\\Demo\\a.md', 'c:/work/demo')).toBe('a.md');
    expect(commentFileName('/workspace/demo-2/a.md', '/workspace/demo')).toBe('/workspace/demo-2/a.md');
    expect(commentFileName('src/a.ts', null)).toBe('src/a.ts');
  });
});

describe('finding commented words again', () => {
  const text = 'Alpha ships on Friday. Beta ships on Friday too.';

  it('tells equal words apart by the text around them', () => {
    const second = words(text, 'on Friday', 20);
    expect(locateText(text, second)?.start).toBe(second.start);
    const moved = `A new first line.\n${text}`;
    expect(locateText(moved, second)?.start).toBe(second.start + 18);
  });

  it('gives up when the words are gone', () => {
    expect(locateText('Alpha ships on Monday.', words(text, 'on Friday'))).toBeNull();
  });

  it('sees every change of a file', () => {
    expect(contentVersion('one two')).toBe(contentVersion('one two'));
    expect(contentVersion('one two')).not.toBe(contentVersion('one twO'));
  });
});

describe('a file change', () => {
  const diff = [
    'diff --git a/src/new.ts b/src/new.ts',
    'similarity index 90%',
    'rename from src/old.ts',
    'rename to src/new.ts',
    'index 111..222 100644',
    '--- a/src/old.ts',
    '+++ b/src/new.ts',
    '@@ -10,3 +10,3 @@ function first() {',
    ' const a = 1;',
    '--- a removed comment',
    '+++ added',
    ' return a;',
    '@@ -40 +40,2 @@ function second() {',
    ' last',
    '+more',
    '\\ No newline at end of file',
    '',
  ].join('\n');

  it('has the numbers of the file and none of the header', () => {
    const parsed = parseFileDiff(diff);
    expect(parsed?.note).toBe('renamed from src/old.ts');
    expect(parsed?.rows.map((row) => [row.kind, row.oldLine, row.newLine, row.text])).toEqual([
      ['same', 10, 10, 'const a = 1;'],
      ['removed', 11, null, '-- a removed comment'],
      ['added', null, 11, '++ added'],
      ['same', 12, 12, 'return a;'],
      ['gap', null, null, 'function second() {'],
      ['same', 40, 40, 'last'],
      ['added', null, 41, 'more'],
      ['note', null, null, 'No line break at the end of the file'],
    ]);
  });

  it('is left as written when it is not the change of one file', () => {
    expect(parseFileDiff('-const a = 1;\n+const a = 2;\n')).toBeNull();
    expect(parseFileDiff('diff --git a/x b/x\nold mode 100644\nnew mode 100755\n')).toBeNull();
    expect(parseFileDiff(`${diff}${diff}`)).toBeNull();
    expect(parseFileDiff('diff --cc a\n@@@ -1,2 -1,2 +1,2 @@@\n  a\n')).toBeNull();
  });

  it('finds a commented line where it moved to', () => {
    const rows = parseFileDiff(diff)!.rows;
    const anchor = rowAnchor(rows[3])!;
    expect(anchor).toEqual({ kind: 'line', side: 'new', line: 12, quote: 'return a;' });
    expect(locateLine(rows, anchor)).toBe(3);
    expect(locateLine(rows, { ...anchor, line: 30 })).toBe(3);
    expect(locateLine(rows, { ...anchor, quote: 'return b;' })).toBe(-1);
    // A blank line is only the same one at the same place.
    expect(locateLine([{ kind: 'same', oldLine: 5, newLine: 5, text: '' }], { ...anchor, quote: '' })).toBe(-1);
  });
});

describe('open comments', () => {
  afterEach(resetComments);
  const anchor = words('some words', 'words');

  it('are edited, cancelled and removed', () => {
    startComment('chat', 'file', anchor, 'v1');
    const [first] = commentsFor('chat', 'file');
    first.draft = '  Fix this. ';
    saveComment(first, 'v1');
    expect(first).toMatchObject({ body: 'Fix this.', draft: null });

    first.draft = 'something else';
    cancelComment(first);
    expect(commentsFor('chat', 'file')[0].body).toBe('Fix this.');

    // A new one left empty makes way for the next, and Cancel takes it away.
    startComment('chat', 'file', anchor, 'v1');
    startComment('chat', 'file', anchor, 'v1');
    expect(commentsFor('chat', 'file')).toHaveLength(2);
    cancelComment(commentsFor('chat', 'file')[1]);
    removeComment(first.id);
    expect(commentsFor('chat', 'file')).toEqual([]);
  });

  it('follow their chat to its new key and stay out of other chats', () => {
    startComment('draft', 'file', anchor, 'v1');
    moveComments('draft', 'chat');
    expect(commentsFor('draft', 'file')).toEqual([]);
    expect(commentsFor('chat', 'file')).toHaveLength(1);
  });
});
