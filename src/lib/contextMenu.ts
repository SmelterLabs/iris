/**
 * What the right-click menu of the main window offers for the element that was clicked.
 *
 * `ContextMenu.svelte` is the one menu on screen and holds the one `contextmenu` listener.
 * It asks `buildContextMenu` for groups of items: the built-in ones below (text selection,
 * editable fields, links, pictures, code blocks) and whatever the views that own a region
 * add through `registerContextMenuItems` (a chat message's actions, a chat link's
 * destinations, the terminal's copy and paste). No group means no menu.
 */
import { peekClipboard } from './attachmentsIpc';

export interface ContextMenuItem {
  id: string;
  label: string;
  /** Shown right-aligned and muted, e.g. `Ctrl+C`. A hint only: the menu binds no keys. */
  shortcut?: string;
  disabled?: boolean;
  /** Why the item is disabled, or what it does when the label is not enough. */
  title?: string;
  run: () => void | Promise<void>;
}

/** Items a view adds for `target`, or null when the click is not in its region. */
export type ContextMenuProvider = (target: Element) => ContextMenuItem[] | null;

const providers = new Set<ContextMenuProvider>();

/** Add a view's items to the shared menu. Returns the function that removes them again. */
export function registerContextMenuItems(provider: ContextMenuProvider): () => void {
  providers.add(provider);
  return () => {
    providers.delete(provider);
  };
}

export type EditableField = HTMLInputElement | HTMLTextAreaElement | HTMLElement;

/** Input types that hold free text. The others (checkbox, range, colour) have nothing to edit. */
const TEXT_INPUT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'number', '']);

/**
 * The text field the click landed in, or null. The terminal is not one: it draws its own
 * text over a hidden input and adds its own copy and paste.
 */
export function editableFieldOf(target: Element): EditableField | null {
  if (target.closest('.xterm')) return null;
  const field = target.closest<HTMLElement>('input, textarea, [contenteditable]:not([contenteditable="false"])');
  if (!field) return null;
  if (field instanceof HTMLInputElement) {
    return TEXT_INPUT_TYPES.has(field.type.toLowerCase()) ? field : null;
  }
  return field;
}

function isNativeField(field: EditableField): field is HTMLInputElement | HTMLTextAreaElement {
  return field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement;
}

function modKey(): string {
  const platform = typeof navigator === 'undefined' ? '' : navigator.platform || navigator.userAgent;
  return /mac|iphone|ipad/i.test(platform) ? 'Cmd' : 'Ctrl';
}

/** Put text on the system clipboard. A refusal is silent: the text is still on screen. */
export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Nothing was copied.
  }
}

/**
 * Run an editing command on the field as the keyboard shortcut would, so the field's own
 * `input`, `cut` and `copy` listeners and its undo history see an ordinary edit.
 */
function editCommand(field: EditableField, command: 'cut' | 'copy' | 'selectAll'): void {
  field.focus({ preventScroll: true });
  if (command === 'selectAll' && isNativeField(field)) {
    field.select();
    return;
  }
  document.execCommand?.(command);
}

/**
 * Paste as Ctrl+V would. The clipboard is read in Rust: reading it from the webview raises
 * a permission prompt. The field first gets a `paste` event carrying the text, or a stand-in
 * file when the clipboard holds files or a picture, so a view that handles pastes itself
 * (the composer turns pictures and long text into attachments) still does. Text nobody
 * claimed is inserted at the caret.
 */
async function pasteInto(field: EditableField): Promise<void> {
  let text = '';
  let hasFiles = false;
  try {
    const held = await peekClipboard();
    text = held.text ?? '';
    hasFiles = held.hasFiles;
  } catch {
    return;
  }
  if (!text && !hasFiles) return;

  field.focus({ preventScroll: true });
  if (typeof DataTransfer !== 'undefined' && typeof ClipboardEvent !== 'undefined') {
    const data = new DataTransfer();
    if (text) data.setData('text/plain', text);
    if (hasFiles) data.items.add(new File([], 'clipboard'));
    const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
    if (!field.dispatchEvent(event)) return;
  }
  if (text) document.execCommand?.('insertText', false, text);
}

function fieldItems(field: EditableField): ContextMenuItem[][] {
  const mod = modKey();
  let hasSelection: boolean;
  let hasText: boolean;
  let locked = false;
  let secret = false;
  if (isNativeField(field)) {
    hasText = field.value.length > 0;
    locked = field.disabled || field.readOnly;
    secret = field instanceof HTMLInputElement && field.type === 'password';
    let start: number | null = null;
    let end: number | null = null;
    try {
      start = field.selectionStart;
      end = field.selectionEnd;
    } catch {
      // Number and e-mail inputs do not report a selection.
    }
    hasSelection = start === null || end === null ? hasText : start !== end;
  } else {
    hasText = (field.textContent ?? '').length > 0;
    const selection = document.getSelection();
    hasSelection = !!selection && !selection.isCollapsed && field.contains(selection.anchorNode);
  }
  return [
    [
      {
        id: 'cut',
        label: 'Cut',
        shortcut: `${mod}+X`,
        disabled: !hasSelection || locked || secret,
        run: () => editCommand(field, 'cut'),
      },
      {
        id: 'copy',
        label: 'Copy',
        shortcut: `${mod}+C`,
        disabled: !hasSelection || secret,
        run: () => editCommand(field, 'copy'),
      },
      { id: 'paste', label: 'Paste', shortcut: `${mod}+V`, disabled: locked, run: () => pasteInto(field) },
    ],
    [
      {
        id: 'select-all',
        label: 'Select all',
        shortcut: `${mod}+A`,
        disabled: !hasText,
        run: () => editCommand(field, 'selectAll'),
      },
    ],
  ];
}

/** The page's selected text when the click landed on or inside the selection. */
function selectedTextAt(target: Element): string {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return '';
  const text = selection.toString();
  if (!text.trim()) return '';
  return selection.getRangeAt(0).intersectsNode(target) ? text : '';
}

/** A picture can be copied when its pixels are readable: inline data or the app's own origin. */
function copyableImage(target: Element): HTMLImageElement | null {
  if (!(target instanceof HTMLImageElement) || !target.currentSrc && !target.src) return null;
  const src = target.currentSrc || target.src;
  if (/^(data|blob):/i.test(src)) return target;
  try {
    return new URL(src, location.href).origin === location.origin ? target : null;
  } catch {
    return null;
  }
}

async function copyImage(image: HTMLImageElement): Promise<void> {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    canvas.getContext('2d')?.drawImage(image, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (blob) await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  } catch {
    // The clipboard was refused or the picture could not be read.
  }
}

/**
 * The menu for a right-click on `target`, as groups divided by separators. Empty when
 * nothing useful can be offered there, in which case no menu is shown at all.
 */
export function buildContextMenu(target: Element): ContextMenuItem[][] {
  const field = editableFieldOf(target);
  if (field) return fieldItems(field);

  const mod = modKey();
  const groups: ContextMenuItem[][] = [];

  const selected = selectedTextAt(target);
  if (selected) {
    groups.push([{ id: 'copy', label: 'Copy', shortcut: `${mod}+C`, run: () => copyText(selected) }]);
  }

  const anchor = target.closest<HTMLAnchorElement>('a[href]');
  if (anchor && /^https?:$/i.test(anchor.protocol)) {
    groups.push([{ id: 'copy-link', label: 'Copy link', run: () => copyText(anchor.href) }]);
  }

  if (target instanceof HTMLImageElement) {
    // The picture already opens larger on a click (its own button, or the reply's handler
    // for a picture with a preview address); the menu makes that click. A linked picture
    // follows its link instead.
    const opener = anchor
      ? null
      : (target.closest<HTMLButtonElement>('button:enabled') ?? (target.dataset.mediaPreviewUrl ? target : null));
    // A picture from another site can be opened but not copied: its pixels are not readable.
    const image = typeof ClipboardItem !== 'undefined' ? copyableImage(target) : null;
    const items: ContextMenuItem[] = [
      ...(opener ? [{ id: 'open-image', label: 'Open picture', run: () => opener.click() }] : []),
      ...(image ? [{ id: 'copy-image', label: 'Copy image', run: () => copyImage(image) }] : []),
    ];
    if (items.length > 0) groups.push(items);
  }

  const code = target.closest('.iris-code-block')?.querySelector<HTMLElement>('[data-copy-code]');
  if (code?.dataset.copyCode) {
    const encoded = code.dataset.copyCode;
    groups.push([{ id: 'copy-code', label: 'Copy code', run: () => copyText(decodeURIComponent(encoded)) }]);
  }

  for (const provider of providers) {
    const items = provider(target);
    if (items && items.length > 0) groups.push(items);
  }
  return groups;
}
