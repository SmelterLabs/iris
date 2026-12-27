// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONFIRM_AFTER_MS,
  _resetSignInForTest,
  _setOpenPairingPageForTest,
  eventStreamUrl,
  signIn,
  signedFetch,
} from './deviceSignIn';
import { uploadDeviceFiles } from './attachmentsIpc';
import { _resetWebEventSourceForTest, _setReloadPageForTest, invokeCommand, listenEvent } from './transport';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const bytes = (text: string) =>
  Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
/** The real one, whatever a test puts in its place. */
const webcrypto = globalThis.crypto;

/** The server's half of the sign-in, checking signatures with another implementation. */
class FakeIris {
  requests: { path: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  publicKey: string | null = null;
  sessions = new Set<string>();
  /** Sessions given so far. */
  given = 0;
  confirm = false;
  refuses = false;
  private challenge = '';

  /** As after a restart: no session is known any more. */
  restart() {
    this.sessions.clear();
  }

  paths() {
    return this.requests.map((r) => r.path);
  }

  fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const path = String(input);
    const headers = (init.headers ?? {}) as Record<string, string>;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    this.requests.push({ path, headers, body });
    if (path === '/api/health') return json({ status: 'ok' }, 200, { 'X-Iris-Sign-In': 'required' });
    if (path.startsWith('/api/device/') && this.refuses) return json({ error: 'no', pairing: 'required' }, 401);
    if (path === '/api/device/challenge') {
      this.challenge = `question-${this.requests.length}`;
      return json({ challenge: this.challenge });
    }
    if (path === '/api/device/sign-in') {
      const key = await webcrypto.subtle.importKey(
        'raw',
        bytes(body.publicKey),
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify'],
      );
      const message = new TextEncoder().encode(`iris sign-in\n${window.location.origin}\n${this.challenge}`);
      const how = { name: 'ECDSA', hash: 'SHA-256' };
      const good = await webcrypto.subtle.verify(how, key, bytes(body.signature), message);
      this.publicKey ??= body.publicKey;
      if (!good || body.challenge !== this.challenge || body.publicKey !== this.publicKey) return json({}, 401);
      return json({ returnPath: 'hidden', ticket: 'ticket' });
    }
    if (path === '/api/device/return/hidden') {
      this.given += 1;
      this.sessions.add(`session-${this.given}`);
      return json({ session: `session-${this.given}`, stream: `stream-${this.given}`, confirm: this.confirm });
    }
    if (!this.sessions.has(headers['X-Iris-Session'])) {
      return json({ error: 'not signed in', pairing: 'required', session: 'required' }, 401);
    }
    return json({ ran: path });
  };
}

/** As much of IndexedDB as one kept value needs. */
function fakeDatabase() {
  const kept = new Map<string, unknown>();
  const later = (fn: () => void) => queueMicrotask(fn);
  return {
    kept,
    open() {
      const opening: Record<string, unknown> = {};
      later(() => {
        opening.result = {
          createObjectStore: () => {},
          close: () => {},
          transaction() {
            const change: Record<string, () => void> = {};
            return Object.assign(change, {
              objectStore: () => ({
                get(name: string) {
                  const asked: Record<string, unknown> = {};
                  later(() => {
                    asked.result = kept.get(name);
                    (asked.onsuccess as () => void)();
                    later(() => change.oncomplete());
                  });
                  return asked;
                },
                put: (value: unknown, name: string) => kept.set(name, value),
              }),
            });
          },
        };
        (opening.onupgradeneeded as () => void)();
        (opening.onsuccess as () => void)();
      });
      return opening;
    },
  };
}

class FakeEventSource {
  static all: FakeEventSource[] = [];
  handlers = new Map<string, () => void>();
  constructor(public url: string) {
    FakeEventSource.all.push(this);
  }
  addEventListener(kind: string, fn: () => void) {
    this.handlers.set(kind, fn);
  }
  close() {}
}

let iris: FakeIris;
let database: ReturnType<typeof fakeDatabase>;
const openPairingPage = vi.fn();

/** A page over plain http: the browser offers it random numbers and no cryptography. */
const plainHttp = () =>
  vi.stubGlobal('crypto', { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) });

beforeEach(() => {
  iris = new FakeIris();
  database = fakeDatabase();
  localStorage.clear();
  openPairingPage.mockReset();
  _setOpenPairingPageForTest(openPairingPage);
  _resetSignInForTest();
  vi.stubGlobal('fetch', iris.fetch);
  vi.stubGlobal('indexedDB', database);
  vi.stubGlobal('crypto', webcrypto);
});
afterEach(() => {
  vi.useRealTimers();
  _resetWebEventSourceForTest();
  vi.unstubAllGlobals();
  FakeEventSource.all = [];
});

describe('signing a page in', () => {
  it('keeps a key that the page itself cannot read, and uses it again', async () => {
    await signIn();
    const { privateKey } = database.kept.get('key') as { privateKey: CryptoKey };
    expect(privateKey.extractable).toBe(false);
    await expect(webcrypto.subtle.exportKey('jwk', privateKey)).rejects.toThrow();
    expect(localStorage.length).toBe(0);

    // The next page load: the server knows the key from the first time.
    _resetSignInForTest();
    await signIn();
    expect(iris.given).toBe(2);
    expect(openPairingPage).not.toHaveBeenCalled();
  });

  it('signs in over plain http too, with a key kept for that address', async () => {
    plainHttp();
    await signIn();
    _resetSignInForTest();
    await signIn();
    expect(iris.given).toBe(2);
    expect(database.kept.size).toBe(0);
    // What is kept is never sent.
    const kept = localStorage.getItem('iris.deviceKey') as string;
    expect(kept).toHaveLength(43);
    expect(JSON.stringify(iris.requests)).not.toContain(kept);
  });

  it('shows a new second cookie a minute later', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    iris.confirm = true;
    await signIn();
    iris.confirm = false;
    vi.advanceTimersByTime(CONFIRM_AFTER_MS);
    vi.useRealTimers();
    await vi.waitFor(() => expect(iris.given).toBe(2));
  });

  it('says how long the page was not touched', async () => {
    await signIn();
    expect(iris.requests.at(-2)?.body.idleSecs).toBe(0);
    window.dispatchEvent(new Event('pointerdown'));
    expect(localStorage.getItem('iris.touched')).not.toBeNull();
    localStorage.setItem('iris.touched', String(Date.now() - 3 * 86_400_000));
    await signIn();
    expect(iris.requests.at(-2)?.body.idleSecs).toBeGreaterThanOrEqual(3 * 86_400);
  });

  it('goes to the pairing page when this browser has to pair', async () => {
    iris.refuses = true;
    await expect(signIn()).rejects.toThrow();
    expect(openPairingPage).toHaveBeenCalledOnce();
    // A server that is away or in trouble is no reason to pair again.
    openPairingPage.mockReset();
    vi.stubGlobal('fetch', async () => json({ error: 'bad gateway' }, 502));
    await expect(signIn()).rejects.toThrow();
    vi.stubGlobal('fetch', async () => Promise.reject(new TypeError('Failed to fetch')));
    await expect(signIn()).rejects.toThrow('Failed to fetch');
    expect(openPairingPage).not.toHaveBeenCalled();
  });

  it('overlaps device key loading with fetching the sign-in challenge', async () => {
    let releaseDb!: () => void;
    let gated = true;
    const slowDb = {
      open() {
        if (!gated) return database.open();
        gated = false;
        const opening: Record<string, unknown> = {};
        releaseDb = () => {
          const inner = database.open() as Record<string, unknown>;
          inner.onupgradeneeded = () => {
            opening.result = inner.result;
            (opening.onupgradeneeded as () => void)();
          };
          inner.onsuccess = () => {
            opening.result = inner.result;
            (opening.onsuccess as () => void)();
          };
        };
        return opening;
      },
    };
    vi.stubGlobal('indexedDB', slowDb);

    const pending = signIn();
    // Challenge must already be requested before IndexedDB finishes opening.
    await vi.waitFor(() => expect(iris.paths()).toContain('/api/device/challenge'));
    releaseDb();
    await pending;
    expect(iris.given).toBe(1);
  });
});

describe('requests of a signed-in page', () => {
  it('signs in once for requests that start together, and sends each again', async () => {
    const answers = await Promise.all(['/a', '/b', '/c'].map((path) => signedFetch(path)));
    expect(await Promise.all(answers.map((a) => a.json()))).toEqual([{ ran: '/a' }, { ran: '/b' }, { ran: '/c' }]);
    expect(iris.given).toBe(1);
  });

  it('keeps the session out of every address but the event stream', async () => {
    await signedFetch('/a', { method: 'POST', headers: { 'Content-Type': 'text/x' } });
    expect(iris.requests.at(-1)?.headers).toEqual({ 'Content-Type': 'text/x', 'X-Iris-Session': 'session-1' });
    expect(eventStreamUrl()).toBe('/api/events?session=stream-1');
    expect(iris.paths().join()).not.toContain('session-1');
  });

  it('signs in before the first command, and again after Iris was restarted', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    expect(await invokeCommand('one')).toEqual({ ran: '/api/cmd/one' });
    expect(iris.paths()).toEqual([
      '/api/health',
      '/api/device/challenge',
      '/api/device/sign-in',
      '/api/device/return/hidden',
      '/api/cmd/one',
    ]);
    await listenEvent('iris://x', () => {});
    expect(FakeEventSource.all.map((es) => es.url)).toEqual(['/api/events?session=stream-1']);

    const reload = vi.fn();
    _setReloadPageForTest(reload);
    iris.restart();
    // The browser gives up a stream that is refused.
    FakeEventSource.all[0].handlers.get('error')?.();
    await vi.waitFor(() => expect(FakeEventSource.all).toHaveLength(2));
    expect(FakeEventSource.all[1].url).toBe('/api/events?session=stream-2');
    iris.restart();
    expect(await invokeCommand('two')).toEqual({ ran: '/api/cmd/two' });
    expect(reload).not.toHaveBeenCalled();
  });

  it('opens the event stream again at once when a command signed in first after a restart', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    await listenEvent('iris://x', () => {});
    const [first] = FakeEventSource.all;
    const urls = () => FakeEventSource.all.map((es) => es.url.split('=')[1]);

    // The stream was given up while nobody answered; then a command is the first to sign in.
    vi.stubGlobal('fetch', async () => json({ error: 'bad gateway' }, 502));
    first.handlers.get('error')?.();
    await new Promise((done) => setTimeout(done, 0));
    vi.stubGlobal('fetch', iris.fetch);
    iris.restart();
    await invokeCommand('one');
    expect(urls()).toEqual(['stream-1', 'stream-2']);

    // Or the command signs in before the page hears that the stream ended.
    const second = FakeEventSource.all[1];
    second.handlers.get('open')?.();
    iris.restart();
    await invokeCommand('two');
    expect(urls()).toEqual(['stream-1', 'stream-2']);
    second.handlers.get('error')?.();
    expect(urls()).toEqual(['stream-1', 'stream-2', 'stream-3']);
    expect(iris.given).toBe(3);

    // A stream that ends in the same session is left to the browser.
    FakeEventSource.all[2].handlers.get('open')?.();
    FakeEventSource.all[2].handlers.get('error')?.();
    await new Promise((done) => setTimeout(done, 0));
    expect(urls()).toHaveLength(3);
  });

  it('sends a file again after signing in when an upload is the first request refused', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    const sent: unknown[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = String(input);
      if (!path.startsWith('/api/attachments/upload')) return iris.fetch(input, init);
      sent.push(init.body);
      const answer = await iris.fetch(input, init);
      return answer.ok ? json({ id: 'staged' }) : answer;
    });
    const photo = new File(['a photo'], 'photo.png');
    const outcome = await uploadDeviceFiles([photo], 'picker');
    expect(outcome.errors).toEqual([]);
    expect(outcome.attachments).toEqual([{ id: 'staged' }]);
    expect(sent).toEqual([photo, photo]);
    expect(iris.given).toBe(1);
    expect(openPairingPage).not.toHaveBeenCalled();
  });
});
