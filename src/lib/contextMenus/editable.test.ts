// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetContextMenuForTest, normalizeMenu, registerMenuArea, resolveMenu, type MenuItem } from '../contextMenu.svelte';
import { editableArea, editableMenuItems, selectionArea } from './editable';

const clipboard = vi.hoisted(() => ({ read: vi.fn(), discard: vi.fn(async (_id: string) => {}) }));
vi.mock('../attachmentsIpc', () => ({ readClipboard: clipboard.read, discardAttachment: clipboard.discard }));

const writeText = vi.fn(async (_text: string) => {});

function field(html: string): HTMLInputElement | HTMLTextAreaElement {
  document.body.innerHTML = html;
  return document.body.firstElementChild as HTMLInputElement;
}
const items = (el: HTMLElement, options = {}) =>
  normalizeMenu(editableMenuItems(el, options)).filter((entry): entry is MenuItem => !('separator' in entry));
const state = (el: HTMLElement, options = {}) =>
  Object.fromEntries(items(el, options).map((entry) => [entry.label, !entry.disabled]));
const run = (el: HTMLElement, id: string, options = {}) => items(el, options).find((entry) => entry.id === id)!.run!();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText }, platform: 'Win32' });
  clipboard.read.mockResolvedValue({ kind: 'text', text: 'pasted', attachments: [], folders: [], errors: [] });
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('text field menu', () => {
  it('lists Cut, Copy, Paste and Select all with their shortcuts', () => {
    const input = field('<input value="hello world" />');
    input.setSelectionRange(0, 5);
    expect(items(input).map((entry) => [entry.label, entry.shortcut])).toEqual([
      ['Cut', 'Ctrl+X'],
      ['Copy', 'Ctrl+C'],
      ['Paste', 'Ctrl+V'],
      ['Select all', 'Ctrl+A'],
    ]);
    expect(state(input)).toEqual({ Cut: true, Copy: true, Paste: true, 'Select all': true });
  });

  it('disables Cut and Copy without a selection, and Select all in an empty field', () => {
    const input = field('<input value="hello" />');
    input.setSelectionRange(2, 2);
    expect(state(input)).toEqual({ Cut: false, Copy: false, Paste: true, 'Select all': true });
    expect(state(field('<input value="" />'))).toMatchObject({ 'Select all': false, Paste: true });
  });

  it('never copies out of a password field', () => {
    const input = field('<input type="password" value="secret" />');
    input.setSelectionRange(0, 6);
    expect(state(input)).toEqual({ Cut: false, Copy: false, Paste: true, 'Select all': true });
  });

  it('cannot change a read-only field but can copy from it', () => {
    const input = field('<input readonly value="fixed" />');
    input.setSelectionRange(0, 5);
    expect(state(input)).toEqual({ Cut: false, Copy: true, Paste: false, 'Select all': true });
  });

  it('adds Paste as plain text only where the field asks for it', () => {
    const area = field('<textarea>note</textarea>');
    expect(items(area).map((entry) => entry.id)).not.toContain('paste-plain');
    expect(items(area, { plainPaste: true }).map((entry) => entry.id)).toEqual([
      'cut',
      'copy',
      'paste',
      'paste-plain',
      'select-all',
    ]);
  });

  it('copies and cuts the selection and tells the field it changed', async () => {
    const input = field('<input value="hello world" />') as HTMLInputElement;
    const changed = vi.fn();
    input.addEventListener('input', changed);
    input.setSelectionRange(0, 6);
    await run(input, 'copy');
    expect(writeText).toHaveBeenLastCalledWith('hello ');
    expect(input.value).toBe('hello world');

    await run(input, 'cut');
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(input.value).toBe('world');
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('pastes the clipboard text at the caret, on one line in a single-line field', async () => {
    const input = field('<input value="ab" />') as HTMLInputElement;
    input.setSelectionRange(1, 1);
    clipboard.read.mockResolvedValue({ kind: 'text', text: 'one\ntwo', attachments: [], folders: [], errors: [] });
    await run(input, 'paste');
    expect(input.value).toBe('aone twob');
    expect(document.activeElement).toBe(input);
  });

  it('pastes nothing for a copied picture and does not keep the staged copy', async () => {
    const input = field('<input value="ab" />') as HTMLInputElement;
    clipboard.read.mockResolvedValue({ kind: 'image', text: null, attachments: [{ id: 'staged-1' }], folders: [], errors: [] });
    await run(input, 'paste');
    expect(input.value).toBe('ab');
    expect(clipboard.discard).toHaveBeenCalledExactlyOnceWith('staged-1');
  });

  it.each([
    ['an empty clipboard', { kind: 'empty', text: null, attachments: [] }],
    ['a copied picture', { kind: 'image', text: null, attachments: [{ id: 'staged-2' }] }],
    ['copied files', { kind: 'files', text: null, attachments: [{ id: 'staged-3' }] }],
    ['empty text', { kind: 'text', text: '', attachments: [] }],
  ])('pasting %s leaves the selection and the text alone', async (_name, found) => {
    // The webview's editing commands are available here, as in the desktop app.
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
    try {
      const input = field('<input value="hello world" />') as HTMLInputElement;
      const changed = vi.fn();
      input.addEventListener('input', changed);
      input.setSelectionRange(0, 5);
      clipboard.read.mockResolvedValue({ ...found, folders: [], errors: [] });
      await run(input, 'paste');
      await run(input, 'paste-plain', { plainPaste: true });
      expect(execCommand).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
      expect(input.value).toBe('hello world');
      expect([input.selectionStart, input.selectionEnd]).toEqual([0, 5]);
    } finally {
      delete (document as { execCommand?: unknown }).execCommand;
    }
  });

  it('pastes through the webview editing command when there is text', async () => {
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
    try {
      await run(field('<input value="ab" />'), 'paste');
      expect(execCommand).toHaveBeenCalledExactlyOnceWith('insertText', false, 'pasted');
    } finally {
      delete (document as { execCommand?: unknown }).execCommand;
    }
  });

  it('uses the field own paste when it has one', async () => {
    const paste = vi.fn();
    await run(field('<textarea></textarea>'), 'paste', { paste });
    expect(paste).toHaveBeenCalledTimes(1);
    expect(clipboard.read).not.toHaveBeenCalled();
  });

  it('selects everything', async () => {
    const input = field('<input value="hello" />') as HTMLInputElement;
    input.setSelectionRange(1, 1);
    await run(input, 'select-all');
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 5]);
  });
});

describe('the registered areas', () => {
  const at = { x: 0, y: 0, viaKeyboard: false };
  const labelsOf = (el: Element) =>
    resolveMenu(el, at)?.items.map((entry) => ('separator' in entry ? '—' : entry.label)) ?? null;

  beforeEach(() => {
    _resetContextMenuForTest({ desktop: true });
    registerMenuArea(editableArea);
    registerMenuArea(selectionArea);
  });
  afterEach(() => _resetContextMenuForTest());

  it('answers for text fields and not for other inputs', () => {
    document.body.innerHTML = '<input id="text" value="x" /><input id="check" type="checkbox" /><button id="b">B</button>';
    expect(labelsOf(document.getElementById('text')!)).toEqual(['Cut', 'Copy', 'Paste', '—', 'Select all']);
    expect(labelsOf(document.getElementById('check')!)).toBeNull();
    expect(labelsOf(document.getElementById('b')!)).toBeNull();
  });

  it('offers Copy for selected text anywhere else, and nothing without a selection', async () => {
    document.body.innerHTML = '<p id="p">Selected words</p><p id="q">Other</p>';
    const p = document.getElementById('p')!;
    expect(labelsOf(p)).toBeNull();
    const range = document.createRange();
    range.selectNodeContents(p);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    expect(labelsOf(p)).toEqual(['Copy']);
    expect(labelsOf(document.getElementById('q')!)).toBeNull();
    await (resolveMenu(p, at)!.items[0] as MenuItem).run!();
    expect(writeText).toHaveBeenCalledExactlyOnceWith('Selected words');
    window.getSelection()!.removeAllRanges();
  });

  it('leaves fields and selections to the browser in the browser client', () => {
    _resetContextMenuForTest({ desktop: false });
    registerMenuArea(editableArea);
    registerMenuArea(selectionArea);
    document.body.innerHTML = '<input id="text" value="x" />';
    expect(labelsOf(document.getElementById('text')!)).toBeNull();
  });
});
