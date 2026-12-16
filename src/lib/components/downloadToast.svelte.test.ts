// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DownloadEvent } from '../downloads';

const ipc = vi.hoisted(() => ({
  handler: null as ((event: DownloadEvent) => void) | null,
  stop: vi.fn(),
  reveal: vi.fn(),
}));

vi.mock('../downloads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../downloads')>();
  return {
    ...actual,
    listenDownloads: vi.fn(async (handler: (event: DownloadEvent) => void) => {
      ipc.handler = handler;
      return ipc.stop;
    }),
    revealDownload: ipc.reveal,
  };
});

import {
  DOWNLOAD_FAILURE_MS,
  DOWNLOAD_PROGRESS_MS,
  DOWNLOAD_SLOW_MS,
  DOWNLOAD_SUCCESS_MS,
} from '../downloads';
import DownloadToast from './DownloadToast.svelte';

let mounted: ReturnType<typeof mount> | null = null;

async function start() {
  mounted = mount(DownloadToast, { target: document.body });
  await vi.waitFor(() => expect(ipc.handler).not.toBeNull());
}

function emit(event: Partial<DownloadEvent> & Pick<DownloadEvent, 'id' | 'state'>) {
  ipc.handler!({ fileName: 'voice-note.mp3', path: null, success: false, ...event });
  flushSync();
}

function toast() {
  return document.querySelector<HTMLElement>('[data-testid="download-toast"]');
}

function button(label: string) {
  return Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === label);
}

beforeEach(() => {
  vi.useFakeTimers();
  ipc.handler = null;
  ipc.stop.mockReset();
  ipc.reveal.mockReset();
  ipc.reveal.mockResolvedValue(undefined);
});

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('DownloadToast', () => {
  it('says a finished download was saved and reveals it in the folder', async () => {
    await start();
    emit({ id: 1, state: 'started' });
    emit({ id: 1, state: 'completed', success: true, path: 'downloads/voice-note.mp3' });

    expect(toast()?.getAttribute('role')).toBe('status');
    expect(toast()?.textContent).toContain('Downloaded voice-note.mp3');
    expect(toast()?.dataset.tone).toBe('success');

    button('Show in folder')!.click();
    await vi.waitFor(() => expect(ipc.reveal).toHaveBeenCalledWith('downloads/voice-note.mp3'));
    flushSync();
    expect(toast()).toBeNull();
  });

  it('a quick download never flashes a Downloading note', async () => {
    await start();
    emit({ id: 2, state: 'started' });
    expect(toast()).toBeNull();
    emit({ id: 2, state: 'completed', success: true, path: 'downloads/voice-note.mp3' });
    vi.advanceTimersByTime(DOWNLOAD_SLOW_MS + 10);
    flushSync();
    expect(toast()?.textContent).toContain('Downloaded voice-note.mp3');
  });

  it('a slow download shows one note that turns into the result', async () => {
    await start();
    emit({ id: 3, state: 'started', fileName: 'clip.mp4' });
    vi.advanceTimersByTime(DOWNLOAD_SLOW_MS);
    flushSync();
    expect(toast()?.textContent).toContain('Downloading clip.mp4…');
    expect(button('Show in folder')).toBeUndefined();
    // The progress note waits for the result well past the time a finished note stays.
    vi.advanceTimersByTime(DOWNLOAD_FAILURE_MS * 2);
    flushSync();
    expect(document.querySelectorAll('[data-testid="download-toast"]')).toHaveLength(1);

    emit({ id: 3, state: 'completed', success: true, fileName: 'clip.mp4', path: 'downloads/clip.mp4' });
    expect(document.querySelectorAll('[data-testid="download-toast"]')).toHaveLength(1);
    expect(toast()?.textContent).toContain('Downloaded clip.mp4');
  });

  it('a Downloading note that never hears back leaves quietly after a minute', async () => {
    await start();
    emit({ id: 8, state: 'started', fileName: 'stalled.mp4' });
    vi.advanceTimersByTime(DOWNLOAD_SLOW_MS);
    flushSync();
    expect(toast()?.textContent).toContain('Downloading stalled.mp4…');
    // The webview resumes a dropped download by starting it again: same note, same id.
    emit({ id: 8, state: 'started', fileName: 'stalled.mp4' });
    vi.advanceTimersByTime(DOWNLOAD_SLOW_MS);
    flushSync();
    expect(document.querySelectorAll('[data-testid="download-toast"]')).toHaveLength(1);
    vi.advanceTimersByTime(DOWNLOAD_PROGRESS_MS - 1);
    flushSync();
    expect(toast()).not.toBeNull();
    vi.advanceTimersByTime(1);
    flushSync();
    expect(toast()).toBeNull();
  });

  it('reports a failed download without a folder action and fades by itself', async () => {
    await start();
    emit({ id: 4, state: 'failed', fileName: 'demo.wav' });
    expect(toast()?.textContent).toContain('Download failed: demo.wav');
    expect(toast()?.dataset.tone).toBe('error');
    expect(button('Show in folder')).toBeUndefined();

    vi.advanceTimersByTime(DOWNLOAD_FAILURE_MS - 1);
    flushSync();
    expect(toast()).not.toBeNull();
    vi.advanceTimersByTime(1);
    flushSync();
    expect(toast()).toBeNull();
  });

  it('a finished note fades after a few seconds unless the pointer holds it', async () => {
    await start();
    emit({ id: 5, state: 'completed', success: true, path: 'downloads/voice-note.mp3' });
    toast()!.dispatchEvent(new Event('pointerenter'));
    vi.advanceTimersByTime(DOWNLOAD_SUCCESS_MS * 3);
    flushSync();
    expect(toast()).not.toBeNull();

    toast()!.dispatchEvent(new Event('pointerleave'));
    vi.advanceTimersByTime(1500);
    flushSync();
    expect(toast()).toBeNull();
  });

  it('says why the file could not be shown', async () => {
    ipc.reveal.mockRejectedValue(new Error('The downloaded file was moved or deleted.'));
    await start();
    emit({ id: 6, state: 'completed', success: true, path: 'downloads/voice-note.mp3' });
    button('Show in folder')!.click();
    await vi.waitFor(() => expect(toast()?.textContent).toContain('moved or deleted'));
    expect(toast()?.dataset.tone).toBe('error');
  });

  it('the close button dismisses the note and unmounting stops listening', async () => {
    await start();
    emit({ id: 7, state: 'failed' });
    document.querySelector<HTMLButtonElement>('button[aria-label="Dismiss download notice"]')!.click();
    flushSync();
    expect(toast()).toBeNull();
    unmount(mounted!);
    mounted = null;
    expect(ipc.stop).toHaveBeenCalledTimes(1);
  });
});
