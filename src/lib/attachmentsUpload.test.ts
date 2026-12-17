// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_DEVICE_UPLOAD_BYTES, attachesFromBrowser, uploadDeviceFiles } from './attachmentsIpc';

const staged = (name: string) => ({
  id: `att-${name}`,
  name,
  mimeType: 'text/plain',
  size: 5,
  kind: 'text',
  source: 'upload',
  path: `/srv/iris/attachments/att-${name}.bin`,
  owned: true,
  width: null,
  height: null,
  thumbnail: null,
});

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// jsdom has no event stream; a real browser page that reaches iris-web always does.
beforeEach(() => vi.stubGlobal('EventSource', class {}));
afterEach(() => vi.unstubAllGlobals());

describe('attaching files of the browser\'s device', () => {
  it('is how a browser page attaches', () => {
    expect(attachesFromBrowser()).toBe(true);
  });

  it('sends each file as the raw body with its name and source, and returns what was staged', async () => {
    const fetchMock = vi.fn(async (url: string, _init: RequestInit) => {
      const name = new URL(url, 'http://iris.test').searchParams.get('name') ?? '';
      return answer(200, staged(name));
    });
    vi.stubGlobal('fetch', fetchMock);
    const files = [new File(['hello'], 'notes & more.txt'), new File(['world'], 'b.txt')];

    const outcome = await uploadDeviceFiles(files, 'drop');

    expect(outcome.attachments.map((a) => a.name)).toEqual(['notes & more.txt', 'b.txt']);
    expect(outcome.errors).toEqual([]);
    expect(outcome.folders).toEqual([]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/attachments/upload?name=notes+%26+more.txt&source=drop');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'Content-Type': 'application/octet-stream' });
    expect(init.body).toBe(files[0]);
  });

  it('keeps going after a file the server refuses, with the server\'s own message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('empty') ? answer(400, { error: '"empty.txt" is empty.' }) : answer(200, staged('ok.txt')),
      ),
    );
    const outcome = await uploadDeviceFiles([new File([], 'empty.txt'), new File(['x'], 'ok.txt')], 'upload');
    expect(outcome.attachments.map((a) => a.name)).toEqual(['ok.txt']);
    expect(outcome.errors).toEqual([
      { name: 'empty.txt', path: null, code: 'upload_failed', message: '"empty.txt" is empty.' },
    ]);
  });

  it('reports a file that could not be sent or got an answer that is not Iris\'s', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('offline')) throw new TypeError('Failed to fetch');
        return new Response('<html>Bad gateway</html>', { status: 502 });
      }),
    );
    const outcome = await uploadDeviceFiles([new File(['x'], 'offline.txt'), new File(['x'], 'proxy.txt')], 'upload');
    expect(outcome.attachments).toEqual([]);
    expect(outcome.errors.map((e) => e.message)).toEqual([
      '"offline.txt" could not be sent to Iris. Check the connection and try again.',
      '"proxy.txt" could not be sent to Iris (502).',
    ]);
  });

  it('refuses a file over the limit without sending it', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const huge = new File(['x'], 'film.mov');
    Object.defineProperty(huge, 'size', { value: MAX_DEVICE_UPLOAD_BYTES + 1 });
    const outcome = await uploadDeviceFiles([huge], 'upload');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(outcome.errors[0]).toMatchObject({ name: 'film.mov', code: 'too_large' });
  });
});
