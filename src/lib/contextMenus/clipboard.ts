/**
 * Clipboard calls of the right-click menus.
 *
 * Writing goes through the webview's clipboard, as every "Copy" button in Iris does.
 * Reading goes through the desktop app (`attachments_read_clipboard`), the same call the
 * composer's "Paste from clipboard" uses, so the webview is never asked for read access.
 */
import { clipboardImageName } from '../attachments';
import { discardAttachment, readClipboard } from '../attachmentsIpc';

export async function copyText(text: string): Promise<void> {
  await navigator.clipboard.writeText(text);
}

/** The text on the system clipboard; empty when it holds none (or files, or a picture). */
export async function readClipboardText(): Promise<string> {
  const found = await readClipboard(clipboardImageName());
  // A copied picture is staged as a file by this call; nothing here uses it.
  for (const staged of found.attachments) void discardAttachment(staged.id).catch(() => {});
  return found.kind === 'text' ? (found.text ?? '') : '';
}

/** Copy a picture that is already on screen, as a PNG. */
export async function copyImage(img: HTMLImageElement): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const context = canvas.getContext('2d');
  if (!context || !canvas.width || !canvas.height) throw new Error('The picture is not loaded yet.');
  context.drawImage(img, 0, 0);
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((made) => (made ? resolve(made) : reject(new Error('The picture could not be copied.'))), 'image/png'),
  );
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
}

/** Whether `copyImage` can work in this webview. */
export function canCopyImage(): boolean {
  return typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard?.write === 'function';
}
