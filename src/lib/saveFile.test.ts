// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { codeFileName, saveTextAsFile, startDownload } from './saveFile';

afterEach(() => {
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the name suggested for a saved code block', () => {
  it('follows the language named on the block', () => {
    expect(codeFileName('ts')).toBe('snippet.ts');
    expect(codeFileName('TypeScript')).toBe('snippet.ts');
    expect(codeFileName(' python ')).toBe('snippet.py');
    expect(codeFileName('sh')).toBe('snippet.sh');
  });

  it('falls back to a text file for an unknown or missing language', () => {
    expect(codeFileName('')).toBe('snippet.txt');
    expect(codeFileName(null)).toBe('snippet.txt');
    expect(codeFileName('../../etc/passwd')).toBe('snippet.txt');
  });
});

describe('saving in the browser client', () => {
  it('hands the text to the browser as a download under the suggested name', async () => {
    vi.useFakeTimers();
    const blobs: Blob[] = [];
    const create = vi.fn((blob: Blob) => {
      blobs.push(blob);
      return 'blob:demo';
    });
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const clicked: Array<{ href: string; download: string }> = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({ href: this.href, download: this.download });
    });

    expect(await saveTextAsFile('snippet.sh', 'pnpm run check')).toBe('snippet.sh');
    expect(clicked).toEqual([{ href: 'blob:demo', download: 'snippet.sh' }]);
    expect(await blobs[0].text()).toBe('pnpm run check');
    // The link does not stay in the page, and the object URL is released.
    expect(document.querySelector('a[download]')).toBeNull();
    vi.runAllTimers();
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:demo');
  });
});

describe('downloading in the desktop app', () => {
  it('uses one hidden frame, so an answer that is no download cannot replace the interface', () => {
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click');
    startDownload('http://127.0.0.1:4100/media/one', 'report.html');
    startDownload('http://127.0.0.1:4100/media/two', 'data.zip');
    const frames = document.querySelectorAll('iframe');
    expect(frames).toHaveLength(1);
    expect(frames[0].hidden).toBe(true);
    expect(frames[0].getAttribute('src')).toBe('http://127.0.0.1:4100/media/two');
    expect(frames[0].getAttribute('sandbox')).toBe('allow-downloads');
    expect(click).not.toHaveBeenCalled();
    frames[0].remove();
  });
});
