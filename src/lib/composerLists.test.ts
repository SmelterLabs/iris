// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { continueList, continueListInTextarea, minimalEdit } from './composerLists';

/**
 * Run `continueList` on a text in which `|` marks the caret (or two of them the selection),
 * and return the result with `|` at the new caret, or `null`.
 */
function press(marked: string): string | null {
  const start = marked.indexOf('|');
  const last = marked.lastIndexOf('|');
  const text = marked.replaceAll('|', '');
  const end = last === start ? start : last - 1;
  const result = continueList(text, start, end);
  if (!result) return null;
  return `${result.text.slice(0, result.caret)}|${result.text.slice(result.caret)}`;
}

describe('continueList', () => {
  it('continues a numbered list with the next number', () => {
    expect(press('1. first|')).toBe('1. first\n2. |');
    expect(press('intro\n\n3. third|')).toBe('intro\n\n3. third\n4. |');
  });

  it('keeps the ")" delimiter', () => {
    expect(press('3) third|')).toBe('3) third\n4) |');
  });

  it('goes from one digit to two', () => {
    expect(press('9. nine|')).toBe('9. nine\n10. |');
    expect(press('99) x|')).toBe('99) x\n100) |');
  });

  it.each(['-', '*', '+'])('continues a "%s" bullet list with the same bullet', (bullet) => {
    expect(press(`${bullet} one|`)).toBe(`${bullet} one\n${bullet} |`);
  });

  it('continues task items with an unchecked box', () => {
    expect(press('- [ ] todo|')).toBe('- [ ] todo\n- [ ] |');
    expect(press('- [x] done|')).toBe('- [x] done\n- [ ] |');
    expect(press('* [X] done|')).toBe('* [X] done\n* [ ] |');
  });

  it('preserves indentation', () => {
    expect(press('1. a\n   - nested|')).toBe('1. a\n   - nested\n   - |');
    expect(press('\t2. tabbed|')).toBe('\t2. tabbed\n\t3. |');
    expect(press('  - [ ] sub|')).toBe('  - [ ] sub\n  - [ ] |');
  });

  it('ends the list on an empty item, leaving a plain empty line', () => {
    expect(press('1. first\n2. |')).toBe('1. first\n|');
    expect(press('- a\n- |')).toBe('- a\n|');
    expect(press('- [ ] a\n- [ ] |')).toBe('- [ ] a\n|');
    expect(press('1. a\n  2) |\nafter')).toBe('1. a\n|\nafter');
  });

  it('splits the item at a caret in the middle of the line', () => {
    expect(press('1. hello| world')).toBe('1. hello\n2. |world');
    expect(press('- alpha|beta\n- gamma')).toBe('- alpha\n- |beta\n- gamma');
  });

  it('renumbers the items that follow in the same list', () => {
    expect(press('1. a|\n2. b\n3. c')).toBe('1. a\n2. |\n3. b\n4. c');
    expect(press('8. a|\n9. b\n10. c')).toBe('8. a\n9. |\n10. b\n11. c');
  });

  it('passes over nested lines while renumbering', () => {
    expect(press('1. a|\n2. b\n   - sub\n   1. inner\n3. c')).toBe(
      '1. a\n2. |\n3. b\n   - sub\n   1. inner\n4. c',
    );
  });

  it('renumbers only the contiguous block', () => {
    // A blank line, other text, another delimiter or a shallower line ends the block.
    expect(press('1. a|\n2. b\n\n3. c')).toBe('1. a\n2. |\n3. b\n\n3. c');
    expect(press('1. a|\n2. b\ntext\n3. c')).toBe('1. a\n2. |\n3. b\ntext\n3. c');
    expect(press('1. a|\n2) b')).toBe('1. a\n2. |\n2) b');
    expect(press('  1. a|\n  2. b\n3. c')).toBe('  1. a\n  2. |\n  3. b\n3. c');
  });

  it('leaves numbers alone that did not follow on from the current item', () => {
    expect(press('1. a|\n5. b\n6. c')).toBe('1. a\n2. |\n5. b\n6. c');
    expect(press('1. a|\n1. b')).toBe('1. a\n2. |\n1. b');
  });

  it('does nothing inside a fenced code block', () => {
    expect(press('```\n1. first|')).toBeNull();
    expect(press('text\n```md\n- item|\n```')).toBeNull();
    expect(press('~~~\n- item|')).toBeNull();
    // A shorter run or another fence character does not close the block.
    expect(press('````\n```\n- item|')).toBeNull();
    expect(press('```\n~~~\n- item|')).toBeNull();
  });

  it('works again after the code block is closed', () => {
    expect(press('```\ncode\n```\n1. first|')).toBe('```\ncode\n```\n1. first\n2. |');
  });

  it('leaves lines that are not list items alone', () => {
    expect(press('plain text|')).toBeNull();
    expect(press('|')).toBeNull();
    expect(press('1.5 is a number|')).toBeNull();
    expect(press('1.first|')).toBeNull();
    expect(press('-dash|')).toBeNull();
    expect(press('**bold** text|')).toBeNull();
    expect(press('a. lettered|')).toBeNull();
    expect(press('1. a\nnot a list|')).toBeNull();
  });

  it('matches exactly number, "." or ")", space at the start of the line', () => {
    expect(press('2024. was a good year|')).toBe('2024. was a good year\n2025. |');
    expect(press('see 1. below|')).toBeNull();
  });

  it('does nothing while the caret is inside the marker', () => {
    expect(press('|1. first')).toBeNull();
    expect(press('1.| first')).toBeNull();
    expect(press('- |[ ] todo')).toBeNull();
  });

  it('replaces a selection', () => {
    expect(press('1. hello| big| world')).toBe('1. hello\n2. |world');
    expect(press('- one|\n- two|\n- three')).toBe('- one\n- |\n- three');
    expect(press('1. one| x\n2. two\ntext |tail')).toBe('1. one\n2. |tail');
  });

  it('accepts a selection given backwards', () => {
    expect(continueList('1. hello big world', 12, 8)).toEqual({
      text: '1. hello\n2. world',
      caret: 12,
    });
  });
});

describe('continueListInTextarea', () => {
  it('restores the insertion point and viewport after renumbering moves them', () => {
    const box = document.createElement('textarea');
    box.value = '1. first\n2. second\n3. third\n4. fourth';
    const end = box.value.indexOf('\n3.');
    box.setSelectionRange(end, end);
    box.scrollTop = 20;
    box.addEventListener('input', () => {
      // Simulate the scroll position being clamped during the replacement.
      box.scrollTop = 0;
    });

    expect(continueListInTextarea(box)).toBe(true);
    expect(box.value).toBe('1. first\n2. second\n3. \n4. third\n5. fourth');
    expect(box.selectionStart).toBe(box.value.indexOf('\n4.'));
    expect(box.selectionEnd).toBe(box.selectionStart);
    expect(box.scrollTop).toBe(20);
  });
});

describe('minimalEdit', () => {
  function apply(before: string, after: string): string {
    const edit = minimalEdit(before, after);
    return before.slice(0, edit.start) + edit.insert + before.slice(edit.end);
  }

  it('describes an insertion at the caret', () => {
    expect(minimalEdit('1. first', '1. first\n2. ')).toEqual({ start: 8, end: 8, insert: '\n2. ' });
  });

  it('describes a removed marker as a deletion', () => {
    expect(minimalEdit('1. a\n2. ', '1. a\n')).toEqual({ start: 5, end: 8, insert: '' });
  });

  it('covers the renumbered items in one replacement', () => {
    const before = '1. a\n2. b\n3. c\n\ntail';
    const after = '1. a\n2. \n3. b\n4. c\n\ntail';
    const edit = minimalEdit(before, after);
    expect(edit.end).toBeLessThanOrEqual(before.length - '\n\ntail'.length);
    expect(apply(before, after)).toBe(after);
  });

  it('reproduces the target for repeated characters and equal texts', () => {
    expect(apply('aaa', 'aaaa')).toBe('aaaa');
    expect(apply('- a\n- a', '- a\n- \n- a')).toBe('- a\n- \n- a');
    expect(minimalEdit('same', 'same')).toEqual({ start: 4, end: 4, insert: '' });
  });
});
