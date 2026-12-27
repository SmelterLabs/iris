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

  it('returns an empty outcome for an empty file list without calling fetch', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const outcome = await uploadDeviceFiles([], 'drop');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(outcome).toEqual({ attachments: [], folders: [], errors: [] });
  });

  it('rejects when not in a browser runtime, even with no files', async () => {
    vi.unstubAllGlobals();
    await expect(uploadDeviceFiles([], 'upload')).rejects.toThrow('Attachments need the Iris desktop app.');
  });

  it('uploads a single file on the fast path for both success and failure', async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    const fetchMock = vi.fn(async (url: string) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      const name = new URL(url, 'http://iris.test').searchParams.get('name') ?? '';
      await Promise.resolve();
      inFlight -= 1;
      return name === 'bad.txt' ? answer(500, { error: 'disk full' }) : answer(200, staged(name));
    });
    vi.stubGlobal('fetch', fetchMock);

    const ok = await uploadDeviceFiles([new File(['solo'], 'solo.txt')], 'upload');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(peakInFlight).toBe(1);
    expect(ok.attachments.map((a) => a.name)).toEqual(['solo.txt']);
    expect(ok.errors).toEqual([]);

    const failed = await uploadDeviceFiles([new File(['bad'], 'bad.txt')], 'upload');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(failed.attachments).toEqual([]);
    expect(failed.errors).toEqual([{ name: 'bad.txt', path: null, code: 'upload_failed', message: 'disk full' }]);
  });

  it('uploads multiple files concurrently up to the cap and starts the next file as each slot frees', async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    const pending = new Map<string, () => void>();
    const fetchMock = vi.fn((url: string) => {
      const name = new URL(url, 'http://iris.test').searchParams.get('name') ?? '';
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      return new Promise<Response>((resolve) => {
        pending.set(name, () => {
          inFlight -= 1;
          resolve(answer(200, staged(name)));
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const files = Array.from({ length: 10 }, (_, i) => new File([`body-${i}`], `f${i}.txt`));
    const running = uploadDeviceFiles(files, 'drop');

    // First wave fills the 4-worker pool without waiting for any single response.
    await vi.waitFor(() => expect(pending.size).toBe(4));
    expect(inFlight).toBe(4);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // Finishing one slow-or-fast slot immediately dispatches the 5th file (worker pool, not lockstep batches).
    expect(pending.has('f2.txt')).toBe(true);
    pending.get('f2.txt')!();
    pending.delete('f2.txt');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(5));
    expect(inFlight).toBe(4);

    // Drain the remaining requests in reverse/arbitrary order.
    while (pending.size > 0) {
      const keys = Array.from(pending.keys()).reverse();
      for (const key of keys) {
        const finish = pending.get(key);
        pending.delete(key);
        finish?.();
      }
      await new Promise((r) => setTimeout(r, 0));
    }

    const outcome = await running;
    expect(fetchMock).toHaveBeenCalledTimes(10);
    expect(peakInFlight).toBeGreaterThan(1);
    expect(peakInFlight).toBeLessThanOrEqual(4);
    expect(outcome.errors).toEqual([]);
    expect(outcome.attachments.map((a) => a.name)).toEqual(files.map((f) => f.name));
  });

  it('preserves exact input order for both attachments and errors when files finish out of order', async () => {
    const pending = new Map<string, { resolve: (r: Response) => void; reject: (e: unknown) => void }>();
    const fetchMock = vi.fn((url: string) => {
      const name = new URL(url, 'http://iris.test').searchParams.get('name') ?? '';
      return new Promise<Response>((resolve, reject) => {
        pending.set(name, { resolve, reject });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const huge = new File(['x'], 'f1-huge.bin');
    Object.defineProperty(huge, 'size', { value: MAX_DEVICE_UPLOAD_BYTES + 1 });
    const files = [
      new File(['a'], 'f0-slow-ok.txt'),
      huge,
      new File(['c'], 'f2-net-fail.txt'),
      new File(['d'], 'f3-fast-ok.txt'),
      new File(['e'], 'f4-server-400.txt'),
      new File(['f'], 'f5-mid-ok.txt'),
    ];

    const running = uploadDeviceFiles(files, 'upload');
    // f1-huge fails synchronously without fetch, so the 4 workers pick up f0, f2, f3, f4.
    await vi.waitFor(() => expect(pending.size).toBe(4));

    // Finish f3 first, then f4 (400), then f5, then f2 (network error), then f0 last.
    pending.get('f3-fast-ok.txt')!.resolve(answer(200, staged('f3-fast-ok.txt')));
    pending.delete('f3-fast-ok.txt');
    await vi.waitFor(() => expect(pending.has('f5-mid-ok.txt')).toBe(true));

    pending.get('f4-server-400.txt')!.resolve(answer(400, { error: '"f4-server-400.txt" is empty.' }));
    pending.get('f5-mid-ok.txt')!.resolve(answer(200, staged('f5-mid-ok.txt')));
    pending.get('f2-net-fail.txt')!.reject(new TypeError('Failed to fetch'));
    pending.get('f0-slow-ok.txt')!.resolve(answer(200, staged('f0-slow-ok.txt')));

    const outcome = await running;
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(outcome.attachments.map((a) => a.name)).toEqual([
      'f0-slow-ok.txt',
      'f3-fast-ok.txt',
      'f5-mid-ok.txt',
    ]);
    expect(outcome.errors).toEqual([
      {
        name: 'f1-huge.bin',
        path: null,
        code: 'too_large',
        message: '"f1-huge.bin" is too large to attach from this device (over 256 MB).',
      },
      {
        name: 'f2-net-fail.txt',
        path: null,
        code: 'upload_failed',
        message: '"f2-net-fail.txt" could not be sent to Iris. Check the connection and try again.',
      },
      {
        name: 'f4-server-400.txt',
        path: null,
        code: 'upload_failed',
        message: '"f4-server-400.txt" is empty.',
      },
    ]);
  });
});
