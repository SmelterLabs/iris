// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { draftRenderer, draftSelection, draftText, placeDraftCaret } from './composerMentions';
import { splitModelMentions } from './modelMentions';

const token = '@model:google/gemini-4-neon';
const prefix = 'Ask ';
const draft = prefix + token + ' to review';
let editor: HTMLDivElement;
let renderer: ReturnType<typeof draftRenderer>;

function sync(text: string) {
  return renderer.sync(editor, text, splitModelMentions(text));
}

beforeEach(() => {
  editor = document.createElement('div');
  editor.contentEditable = 'plaintext-only';
  document.body.append(editor);
  renderer = draftRenderer();
});

afterEach(() => {
  window.getSelection()!.removeAllRanges();
  renderer.clear();
  editor.remove();
});

describe('draft selection around a mounted model pill', () => {
  it('places the caret on either side without entering the token', () => {
    sync(draft);
    const selection = window.getSelection()!;
    const before = prefix.length;
    const after = before + token.length;
    expect(editor.querySelector('[data-model-mention]')?.textContent).toBe(token);

    placeDraftCaret(editor, before);
    expect(selection.anchorNode).toBe(editor.firstChild);
    expect(selection.anchorOffset).toBe(before);
    expect(draftSelection(editor)).toEqual({ start: before, end: before });

    placeDraftCaret(editor, after);
    expect(selection.anchorNode).toBe(editor);
    expect(selection.anchorOffset).toBe(2);
    expect(draftSelection(editor)).toEqual({ start: after, end: after });

    placeDraftCaret(editor, after + 1);
    expect(selection.anchorNode).toBe(editor.lastChild);
    expect(selection.anchorOffset).toBe(1);
    expect(draftSelection(editor)).toEqual({ start: after + 1, end: after + 1 });
  });

  it('counts the whole token in a selection spanning the pill', () => {
    sync(draft);
    const range = document.createRange();
    range.setStart(editor.firstChild!, 1);
    range.setEnd(editor.lastChild!, 3);
    window.getSelection()!.addRange(range);
    expect(draftSelection(editor)).toEqual({ start: 1, end: prefix.length + token.length + 3 });
  });
});

describe('draft newlines', () => {
  it.each([
    ['first\n\nsecond', 'first\n\nsecond'],
    ['first\n', 'first\n'],
    ['first\n\n', 'first\n'],
    ['first\n\n\n', 'first\n\n'],
  ])('reads %j without losing intentional line breaks', (dom, expected) => {
    editor.textContent = dom;
    expect(draftText(editor)).toBe(expected);
  });

  it('round-trips blank lines after a pill and excludes the extra newline from the fallback caret', () => {
    const text = token + '\n\n';
    sync(text);
    expect(editor.textContent).toBe(text + '\n');
    expect(draftText(editor)).toBe(text);
    expect(draftSelection(editor)).toEqual({ start: text.length, end: text.length });
  });
});

describe('draft renderer', () => {
  it('preserves mounted nodes and selection across ordinary browser edits', () => {
    sync(draft);
    const pill = editor.querySelector('[data-model-mention]');
    const tail = editor.lastChild!;
    tail.textContent += ' it';
    placeDraftCaret(editor, draft.length + 3);
    sync(draft + ' it');
    expect(editor.querySelector('[data-model-mention]')).toBe(pill);
    expect(editor.lastChild).toBe(tail);
    expect(window.getSelection()!.anchorNode).toBe(tail);
  });

  it('rebuilds when the browser adds another mention to the text', () => {
    sync(draft);
    const addition = ' with @model:openai/gpt-5.4';
    editor.append(addition);
    sync(draft + addition);
    const pills = editor.querySelectorAll('[data-model-mention]');
    expect(Array.from(pills, (pill) => pill.textContent)).toEqual([token, '@model:openai/gpt-5.4']);
  });

  it('applies an externally replaced draft even when its mention is unchanged', () => {
    sync(draft);
    const replacement = 'Review with ' + token;
    sync(replacement);
    expect(draftText(editor)).toBe(replacement);
    expect(editor.querySelector('[data-model-mention]')?.textContent).toBe(token);
  });
});
