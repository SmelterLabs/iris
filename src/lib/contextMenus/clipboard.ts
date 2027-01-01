/**
 * Clipboard calls of the right-click menus.
 *
 * Writing goes through the webview's clipboard, as every "Copy" button in Iris does.
 * Reading goes through the desktop app (`attachments_read_clipboard`), the same call the
 * composer's "Paste from clipboard" uses, so the webview is never asked for read access.
 */
import { clipboardImageName } from '../attachments';
import { discardAttachment, readClipboard } from '../attachmentsIpc';
import { codeBlockText } from '../codeBlock';
import { renderMarkdown } from '../markdown';

export async function copyText(text: string): Promise<void> {
  await navigator.clipboard.writeText(text);
}

/**
 * Copy Markdown so that it pastes formatted into mail and documents, and as its source into
 * plain text fields and editors.
 */
export async function copyMarkdown(source: string): Promise<void> {
  if (!canWriteItems()) return copyText(source);
  const as = (type: string, text: string) => new Blob([text], { type });
  await navigator.clipboard.write([
    new ClipboardItem({
      'text/plain': as('text/plain', source),
      'text/html': as('text/html', portableHtml(source)),
    }),
  ]);
}

/** A reply without Iris's own parts: the buttons and bars around code, and its classes. */
function portableHtml(source: string): string {
  const page = new DOMParser().parseFromString(renderMarkdown(source), 'text/html');
  for (const block of page.querySelectorAll('.iris-code-block')) {
    const pre = page.createElement('pre');
    pre.textContent = codeBlockText(block) ?? '';
    block.replaceWith(pre);
  }
  // A picture or recording on the web stays what it is here: a link, loaded only by a click.
  for (const el of page.querySelectorAll<HTMLElement>('[data-remote-url]')) {
    const link = page.createElement('a');
    link.setAttribute('href', el.dataset.remoteUrl!);
    link.textContent = el.dataset.remoteLabel ?? el.dataset.remoteUrl!;
    el.replaceWith(link);
  }
  page.querySelectorAll('button, svg').forEach((el) => el.remove());
  // An embedded picture is not in the copy, so its description stands for it; a task keeps its mark.
  page.querySelectorAll('img').forEach((el) => el.replaceWith(el.alt));
  page.querySelectorAll('input').forEach((el) => el.replaceWith(el.hasAttribute('checked') ? '☑' : '☐'));
  // Elsewhere a link to a file could lead to another computer.
  page.querySelectorAll('a').forEach((el) => {
    if (!/^(https?|mailto):/i.test(el.getAttribute('href') ?? '')) el.removeAttribute('href');
  });
  for (const el of page.body.querySelectorAll('*')) {
    for (const { name } of [...el.attributes]) {
      if (!['href', 'colspan', 'rowspan', 'start'].includes(name)) el.removeAttribute(name);
    }
  }
  return page.body.innerHTML;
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
  return canWriteItems();
}

function canWriteItems(): boolean {
  return typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard?.write === 'function';
}
