// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { inlineMediaCache, type InlineMediaResult } from '../inlineMedia';
import type { PreviewSubject } from './AttachmentPreviewDialog.svelte';
import ReplyMarkdown from './ReplyMarkdown.svelte';

let mounted: Record<string, unknown> | null = null;

afterEach(() => {
  if (mounted) {
    unmount(mounted);
    mounted = null;
  }
  document.body.innerHTML = '';
  inlineMediaCache.clear();
});

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  flushSync();
}

describe('ReplyMarkdown', () => {
  it('hydrates MEDIA: image directives and opens full-resolution preview on click', async () => {
    const onPreview = vi.fn<(subject: PreviewSubject) => void>();
    const loadMedia = vi.fn(
      async (_agentId: string, _path: string, mode: 'inline' | 'full'): Promise<InlineMediaResult> => ({
        status: 'ok',
        kind: 'image',
        name: 'bot-1.jpg',
        mime: 'image/jpeg',
        size: 42_000,
        width: 768,
        height: 768,
        dataUrl: mode === 'full' ? 'data:image/jpeg;base64,FULL' : 'data:image/jpeg;base64,INLINE',
        local: true,
        openable: true,
        reason: null,
      }),
    );

    mounted = mount(ReplyMarkdown, {
      target: document.body,
      props: {
        text: '1. Desk Bot\n   MEDIA:C:\\demo\\cache\\bot-1.jpg',
        agentId: 'agent-alpha',
        onPreview,
        loadMedia,
      },
    });
    flushSync();
    await flushMicrotasks();

    const img = document.querySelector<HTMLImageElement>('button.iris-media-img-btn img');
    expect(img).not.toBeNull();
    expect(img?.src).toBe('data:image/jpeg;base64,INLINE');

    img?.closest('button')?.click();
    expect(onPreview).toHaveBeenCalledTimes(1);
    const subject = onPreview.mock.calls[0][0];
    expect(subject.title).toBe('bot-1.jpg');
    const loaded = await subject.load();
    expect(loaded).toEqual({ kind: 'image', url: 'data:image/jpeg;base64,FULL' });
  });

  it('hydrates audio, video, openable vs non-openable files, and unavailable media slots', async () => {
    const openFile = vi.fn(async () => {});
    const loadMedia = vi.fn(async (_agentId: string, path: string): Promise<InlineMediaResult> => {
      if (path.endsWith('.mp3')) {
        return {
          status: 'ok',
          kind: 'audio',
          name: 'voice.mp3',
          mime: 'audio/mpeg',
          size: 12000,
          width: null,
          height: null,
          dataUrl: 'data:audio/mpeg;base64,AAA',
          local: true,
          openable: true,
          reason: null,
        };
      }
      if (path.endsWith('.mp4')) {
        return {
          status: 'ok',
          kind: 'video',
          name: 'clip.mp4',
          mime: 'video/mp4',
          size: 80000,
          width: null,
          height: null,
          dataUrl: 'data:video/mp4;base64,BBB',
          local: true,
          openable: true,
          reason: null,
        };
      }
      if (path.endsWith('.pdf')) {
        return {
          status: 'ok',
          kind: 'file',
          name: 'report.pdf',
          mime: null,
          size: 4096,
          width: null,
          height: null,
          dataUrl: null,
          local: true,
          openable: true,
          reason: null,
        };
      }
      if (path.endsWith('.exe')) {
        return {
          status: 'ok',
          kind: 'file',
          name: 'tool.exe',
          mime: null,
          size: 8192,
          width: null,
          height: null,
          dataUrl: null,
          local: true,
          openable: false,
          reason: null,
        };
      }
      return {
        status: 'unavailable',
        kind: 'image',
        name: 'gone.png',
        mime: null,
        size: null,
        width: null,
        height: null,
        dataUrl: null,
        local: true,
        openable: false,
        reason: 'File not found.',
      };
    });

    mounted = mount(ReplyMarkdown, {
      target: document.body,
      props: {
        text: [
          'MEDIA:/tmp/voice.mp3',
          'MEDIA:/tmp/clip.mp4',
          'MEDIA:/tmp/report.pdf',
          'MEDIA:"/tmp/tool.exe"',
          'MEDIA:/tmp/gone.png',
        ].join('\n\n'),
        agentId: 'agent-alpha',
        onPreview: vi.fn(),
        loadMedia,
        openFile,
      },
    });
    flushSync();
    await flushMicrotasks();

    expect(document.querySelector('audio')?.src).toBe('data:audio/mpeg;base64,AAA');
    expect(document.querySelector('video')?.src).toBe('data:video/mp4;base64,BBB');

    const fileBtn = document.querySelector<HTMLButtonElement>('button.iris-media-file-btn');
    expect(fileBtn?.textContent).toContain('report.pdf');
    fileBtn?.click();
    expect(openFile).toHaveBeenCalledWith('agent-alpha', '/tmp/report.pdf');

    // Non-openable executables must render as a non-interactive chip, never a launch button.
    const nonOpenable = document.querySelector('span.iris-media-file-chip');
    expect(nonOpenable?.textContent).toContain('tool.exe');
    expect(document.querySelectorAll('button.iris-media-file-btn')).toHaveLength(1);

    const unavail = document.querySelector('.iris-media-unavailable');
    expect(unavail?.textContent).toContain('gone.png');
    expect(unavail?.textContent).toContain('File not found.');
  });

  it('defers fetching a trailing MEDIA: directive while streaming until streaming completes', async () => {
    const loadMedia = vi.fn(
      async (): Promise<InlineMediaResult> => ({
        status: 'ok',
        kind: 'image',
        name: 'shot.png',
        mime: 'image/png',
        size: 100,
        width: 10,
        height: 10,
        dataUrl: 'data:image/png;base64,AA==',
        local: true,
        openable: true,
        reason: null,
      }),
    );

    const props = $state({
      text: 'Preview:\nMEDIA:/tmp/shot.png',
      agentId: 'agent-alpha',
      streaming: true,
      onPreview: vi.fn(),
      loadMedia,
    });
    mounted = mount(ReplyMarkdown, { target: document.body, props });
    flushSync();
    await flushMicrotasks();
    expect(loadMedia).not.toHaveBeenCalled();

    props.streaming = false;
    flushSync();
    await flushMicrotasks();
    expect(loadMedia).toHaveBeenCalledTimes(1);
  });

  it('opens preview for standalone HTTPS images but leaves linked images to their anchor', () => {
    const onPreview = vi.fn<(subject: PreviewSubject) => void>();
    mounted = mount(ReplyMarkdown, {
      target: document.body,
      props: {
        text: '![Architecture](https://example.com/arch.png)\n\n[![Badge](https://example.com/badge.png)](https://example.com/docs)',
        agentId: 'agent-alpha',
        onPreview,
      },
    });
    flushSync();

    const imgs = document.querySelectorAll<HTMLImageElement>('img[data-media-preview-url]');
    expect(imgs).toHaveLength(2);

    imgs[0].click();
    expect(onPreview).toHaveBeenCalledTimes(1);
    expect(onPreview.mock.calls[0][0].title).toBe('Architecture');

    imgs[1].click();
    expect(onPreview).toHaveBeenCalledTimes(1);
  });
});
