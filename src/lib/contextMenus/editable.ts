/**
 * Right-click on a text field: Cut, Copy, Paste and Select all, and on any selected text
 * outside a field: Copy.
 *
 * The edits go through the webview's own editing commands, so undo and the field's input
 * events behave exactly as for the keyboard shortcuts.
 */
import type { MenuArea, MenuContext, MenuEntry } from '../contextMenu.svelte';
import { isEditableElement } from '../contextMenu.svelte';
import { detectPlatform, formatChord } from '../shortcuts';
import { copyText, readClipboardText } from './clipboard';

type Field = HTMLInputElement | HTMLTextAreaElement;

const isField = (el: Element): el is Field =>
  el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;

function chord(key: string): string {
  return formatChord({ key, mod: true }, detectPlatform());
}

/** The selected range of a field; null for the input types that do not report one. */
function fieldRange(el: Field): { start: number; end: number } | null {
  try {
    const { selectionStart: start, selectionEnd: end } = el;
    return start === null || end === null ? null : { start, end };
  } catch {
    return null;
  }
}

function command(name: string, value?: string): boolean {
  try {
    return typeof document.execCommand === 'function' && document.execCommand(name, false, value);
  } catch {
    return false;
  }
}

/** Replace the field's selection with `text`, as typing would. */
export function insertText(el: HTMLElement, text: string): void {
  el.focus({ preventScroll: true });
  const single = el instanceof HTMLInputElement ? text.replace(/\r?\n/g, ' ') : text;
  if (command(single ? 'insertText' : 'delete', single)) return;
  if (!isField(el)) return;
  const range = fieldRange(el) ?? { start: el.value.length, end: el.value.length };
  el.setRangeText(single, range.start, range.end, 'end');
  el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: single ? 'insertText' : 'deleteContentBackward', data: single }));
}

/**
 * Paste the clipboard's text into the field. A clipboard that holds no text (empty, a
 * picture, files) changes nothing: an empty insert would delete the selection instead.
 */
export async function pasteClipboardText(el: HTMLElement): Promise<void> {
  const text = await readClipboardText();
  if (text) insertText(el, text);
}

function selectedText(el: HTMLElement): string {
  if (isField(el)) {
    const range = fieldRange(el);
    return range ? el.value.slice(range.start, range.end) : '';
  }
  return window.getSelection()?.toString() ?? '';
}

export interface EditableMenuOptions {
  /** Replaces the plain paste, for a field with its own paste handling (the composer). */
  paste?: () => void | Promise<void>;
  /** Show "Paste as plain text" as well: the field's paste does more than insert text. */
  plainPaste?: boolean;
}

/** Cut, Copy, Paste, (Paste as plain text,) Select all for one field. */
export function editableMenuItems(el: HTMLElement, options: EditableMenuOptions = {}): MenuEntry[] {
  const field = isField(el) ? el : null;
  const secret = field instanceof HTMLInputElement && field.type === 'password';
  const locked = field ? field.readOnly || field.disabled : false;
  const range = field ? fieldRange(field) : null;
  // A type that hides its range (number, email) may still have a selection.
  const hasSelection = field ? (range ? range.end > range.start : field.value.length > 0) : selectedText(el).length > 0;
  const hasText = field ? field.value.length > 0 : (el.textContent ?? '').length > 0;

  const copy = async () => {
    el.focus({ preventScroll: true });
    if (!command('copy')) await copyText(selectedText(el));
  };
  const pastePlain = () => pasteClipboardText(el);

  return [
    {
      id: 'cut',
      label: 'Cut',
      icon: 'cut',
      shortcut: chord('x'),
      disabled: !hasSelection || locked || secret,
      run: async () => {
        el.focus({ preventScroll: true });
        if (command('cut')) return;
        await copyText(selectedText(el));
        insertText(el, '');
      },
    },
    { id: 'copy', label: 'Copy', icon: 'copy', shortcut: chord('c'), disabled: !hasSelection || secret, run: copy },
    { id: 'paste', label: 'Paste', icon: 'clipboard', shortcut: chord('v'), disabled: locked, run: options.paste ?? pastePlain },
    options.plainPaste && {
      id: 'paste-plain',
      label: 'Paste as plain text',
      shortcut: formatChord({ key: 'v', mod: true, shift: true }, detectPlatform()),
      disabled: locked,
      run: pastePlain,
    },
    { separator: true },
    {
      id: 'select-all',
      label: 'Select all',
      shortcut: chord('a'),
      disabled: !hasText,
      run: () => {
        el.focus({ preventScroll: true });
        if (field) field.select();
        else command('selectAll');
      },
    },
  ];
}

/** Every text field of the window. A field with more to offer registers a higher priority. */
export const editableArea: MenuArea = {
  id: 'editable',
  // The terminal types through a hidden field of its own; it is not a text field to edit.
  selector: 'input, textarea:not(.xterm-helper-textarea), [contenteditable]:not([contenteditable="false"])',
  label: 'Edit',
  exclusive: true,
  // In a browser the field keeps the browser's own menu (spelling, autofill).
  desktopOnly: true,
  items: ({ element }: MenuContext) =>
    isEditableElement(element) ? editableMenuItems(element, { plainPaste: !isField(element) }) : null,
};

/** Selected text anywhere outside a field: Copy. */
export const selectionArea: MenuArea = {
  id: 'selection',
  selector: 'body',
  label: 'Selection',
  desktopOnly: true,
  items: ({ selection }: MenuContext) =>
    selection ? [{ id: 'copy', label: 'Copy', icon: 'copy', shortcut: chord('c'), run: () => copyText(selection) }] : null,
};
