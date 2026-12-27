// @vitest-environment jsdom
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AttachmentPreviewDialog, {
  chunkPreviewText,
  TEXT_PREVIEW_CHUNK_THRESHOLD,
  type PreviewContent,
  type PreviewSubject,
} from './AttachmentPreviewDialog.svelte';
import dialogSource from './AttachmentPreviewDialog.svelte?raw';

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
      else return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function makeLogText(bytes: number): string {
  const line = '2026-12-27T02:14:09.123Z INFO worker.sync src/lib/reconcile.ts:142 batch=18 ok=true\n';
  return line.repeat(Math.ceil(bytes / line.length)).slice(0, bytes);
}

function makeMinifiedJson(bytes: number): string {
  const entry = '{"id":1042,"service":"reconciler","status":"ok","payload":"alpha-beta-gamma-delta"},';
  return '[' + entry.repeat(Math.ceil(bytes / entry.length)).slice(0, bytes) + ']';
}

function textSubject(title: string, text: string, truncated = false): PreviewSubject {
  return {
    title,
    details: [`${text.length} B`],
    load: async () => ({ kind: 'text', text, truncated }),
  };
}

let mounted: ReturnType<typeof mount> | null = null;

async function settle() {
  flushSync();
  await Promise.resolve();
  await tick();
  flushSync();
}

async function render(initial: PreviewSubject | null, onClose = vi.fn()) {
  document.body.innerHTML = '';
  const target = document.createElement('div');
  document.body.appendChild(target);
  const props = $state<{ subject: PreviewSubject | null; onClose: () => void }>({
    subject: initial,
    onClose,
  });
  mounted = mount(AttachmentPreviewDialog, { target, props });
  await settle();
  return {
    props,
    onClose,
    async setSubject(next: PreviewSubject | null) {
      props.subject = next;
      await settle();
    },
  };
}

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

describe('chunkPreviewText', () => {
  it('returns null for empty and short previews at or below the threshold', () => {
    expect(chunkPreviewText('')).toBeNull();
    expect(chunkPreviewText('alpha\nbeta')).toBeNull();
    expect(chunkPreviewText('a'.repeat(TEXT_PREVIEW_CHUNK_THRESHOLD))).toBeNull();
  });

  it('splits large multiline text on newline boundaries with exact concatenation', () => {
    const text = makeLogText(200 * 1024);
    const chunks = chunkPreviewText(text);
    expect(chunks).not.toBeNull();
    expect(chunks!.length).toBeGreaterThan(40);
    expect(chunks!.join('')).toBe(text);
    for (let i = 0; i < chunks!.length - 1; i += 1) {
      expect(chunks![i].endsWith('\n')).toBe(true);
      expect(chunks![i + 1].startsWith('\n')).toBe(false);
    }
  });

  it('keeps CRLF sequences together and preserves blank lines', () => {
    const block = 'header\r\n\r\n' + 'value=1234567890\r\n'.repeat(12);
    const text = block.repeat(60);
    const chunks = chunkPreviewText(text);
    expect(chunks).not.toBeNull();
    expect(chunks!.join('')).toBe(text);
    for (let i = 0; i < chunks!.length - 1; i += 1) {
      expect(chunks![i].endsWith('\r\n')).toBe(true);
      expect(chunks![i + 1].startsWith('\n')).toBe(false);
    }
  });

  it('hard-splits giant single-line minified files without newlines', () => {
    const text = makeMinifiedJson(256 * 1024);
    expect(text.includes('\n')).toBe(false);
    const chunks = chunkPreviewText(text);
    expect(chunks).not.toBeNull();
    expect(chunks!.length).toBeGreaterThanOrEqual(64);
    expect(chunks!.join('')).toBe(text);
  });

  it('never bisects UTF-16 surrogate pairs or strands a following newline at a hard split', () => {
    const emoji = '\u{1F680}';
    // Place surrogate pairs right across indices 4095/4096 and 8191/8192, including one followed by \n and \r\n.
    const part1 = 'a'.repeat(4095) + emoji + 'b'.repeat(4094) + emoji + '\n';
    const part2 = 'c'.repeat(4095) + emoji + '\r\n' + 'd'.repeat(5000);
    const text = part1 + part2;
    const chunks = chunkPreviewText(text);
    expect(chunks).not.toBeNull();
    expect(chunks!.length).toBeGreaterThanOrEqual(3);
    expect(chunks!.join('')).toBe(text);
    for (let i = 0; i < chunks!.length; i += 1) {
      expect(hasLoneSurrogate(chunks![i])).toBe(false);
      if (i > 0) expect(chunks![i].startsWith('\n')).toBe(false);
    }
  });
});

describe('AttachmentPreviewDialog text preview chunking', () => {
  it('renders short previews directly in <pre> with zero chunk wrappers', async () => {
    const text = 'line one\nline two\nline three';
    await render(textSubject('notes.txt', text));
    const pre = document.querySelector<HTMLPreElement>('[data-attachment-preview] pre');
    expect(pre).not.toBeNull();
    expect(pre!.textContent).toBe(text);
    expect(pre!.querySelectorAll('[data-preview-chunk]')).toHaveLength(0);
  });

  it('renders exact threshold-length text directly without chunking', async () => {
    const text = 'x'.repeat(TEXT_PREVIEW_CHUNK_THRESHOLD);
    await render(textSubject('threshold.txt', text));
    const pre = document.querySelector<HTMLPreElement>('[data-attachment-preview] pre');
    expect(pre!.textContent).toBe(text);
    expect(pre!.querySelectorAll('[data-preview-chunk]')).toHaveLength(0);
  });

  it('chunks large multiline text previews with exact textContent parity and content-visibility styling', async () => {
    const text = makeLogText(256 * 1024);
    await render(textSubject('worker.log', text, true));
    const pre = document.querySelector<HTMLPreElement>('[data-attachment-preview] pre');
    expect(pre).not.toBeNull();
    const chunks = pre!.querySelectorAll<HTMLElement>('[data-preview-chunk]');
    expect(chunks.length).toBeGreaterThan(50);
    expect(pre!.textContent).toBe(text);
    for (const chunk of chunks) {
      expect(chunk.classList.contains('iris-preview-chunk')).toBe(true);
    }
    expect(document.body.textContent).toContain('Only the beginning is shown. The whole file is sent.');

    const chunkRule = dialogSource.match(/\.iris-preview-chunk\s*\{[^}]*\}/)?.[0] ?? '';
    expect(chunkRule).toContain('display: block');
    expect(chunkRule).toContain('content-visibility: auto');
    expect(chunkRule).toContain('contain-intrinsic-block-size: auto');
  });

  it('chunks large single-line minified text and surrogate-pair emoji safely', async () => {
    const minified = makeMinifiedJson(256 * 1024);
    const view = await render(textSubject('bundle.min.json', minified));
    let pre = document.querySelector<HTMLPreElement>('[data-attachment-preview] pre')!;
    expect(pre.querySelectorAll('[data-preview-chunk]').length).toBeGreaterThanOrEqual(64);
    expect(pre.textContent).toBe(minified);

    const emojiText = ('x'.repeat(4095) + '\u{1F680}').repeat(6);
    await view.setSubject(textSubject('emoji.txt', emojiText));
    pre = document.querySelector<HTMLPreElement>('[data-attachment-preview] pre')!;
    const emojiChunks = Array.from(pre.querySelectorAll<HTMLElement>('[data-preview-chunk]'));
    expect(emojiChunks.length).toBeGreaterThanOrEqual(6);
    expect(pre.textContent).toBe(emojiText);
    for (const el of emojiChunks) {
      expect(hasLoneSurrogate(el.textContent ?? '')).toBe(false);
    }
  });

  it('switches cleanly between large text, small text, image, none, and closed states', async () => {
    const large = makeLogText(32 * 1024);
    const view = await render(textSubject('large.log', large));
    expect(document.querySelectorAll('[data-preview-chunk]').length).toBeGreaterThan(4);

    await view.setSubject(textSubject('small.txt', 'hello'));
    expect(document.querySelectorAll('[data-preview-chunk]')).toHaveLength(0);
    expect(document.querySelector('[data-attachment-preview] pre')?.textContent).toBe('hello');

    const imageSubject: PreviewSubject = {
      title: 'photo.png',
      details: ['12 KB'],
      load: async (): Promise<PreviewContent> => ({ kind: 'image', url: 'data:image/png;base64,AAAA' }),
    };
    await view.setSubject(imageSubject);
    expect(document.querySelector('[data-attachment-preview] img')?.getAttribute('src')).toBe('data:image/png;base64,AAAA');

    const noneSubject: PreviewSubject = {
      title: 'archive.bin',
      details: ['1 MB'],
      load: async (): Promise<PreviewContent> => ({ kind: 'none' }),
    };
    await view.setSubject(noneSubject);
    expect(document.body.textContent).toContain('There is no preview for this kind of item.');

    // Escape closes the dialog via onClose.
    document.querySelector('[data-attachment-preview]')!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    expect(view.onClose).toHaveBeenCalledTimes(1);

    await view.setSubject(null);
    expect(document.querySelector('[data-attachment-preview]')).toBeNull();
  });
});
