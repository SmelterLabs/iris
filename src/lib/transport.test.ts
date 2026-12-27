// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAppBootstrap, listAllJobs, listAllSessions, listenRunEvents } from './ipc';
import { _resetPreviewBackendForTest } from './preview/backend';
import {
  HEARTBEAT_EVENT,
  ONLINE_DEBOUNCE_MS,
  STREAM_STALE_MS,
  _resetWebEventSourceForTest,
  _setReloadPageForTest,
  classifyHealthProbe,
  onEventsMissed,
  hasBackendRuntime,
  invokeCommand,
  isPreviewRuntime,
  isTauriRuntime,
  isWebBackendRuntime,
  listenEvent,
} from './transport';
import type { RunStreamPayload } from './types';

class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];
  url: string;
  readyState = FakeEventSource.CONNECTING;
  closed = false;
  listeners = new Map<string, Array<(ev: Event) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (ev: Event) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  emit(type: string, data: unknown = null) {
    if (type === 'open') this.readyState = FakeEventSource.OPEN;
    const ev = { data: JSON.stringify(data) } as unknown as Event;
    for (const fn of this.listeners.get(type) ?? []) {
      fn(ev);
    }
  }

  close() {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** What `iris-web` answers on `GET /api/health`. */
const healthyWeb = () => json({ status: 'ok', version: '1.0.0', mode: 'web' });

describe('transport (web backend mode)', () => {
  const originalEventSource = globalThis.EventSource;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = vi.fn(async () => healthyWeb()) as typeof fetch;
  });

  afterEach(() => {
    _resetWebEventSourceForTest();
    FakeEventSource.instances = [];
    globalThis.EventSource = originalEventSource;
    globalThis.fetch = originalFetch;
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it('detects web backend when EventSource exists and Tauri internals do not', () => {
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    expect(isTauriRuntime()).toBe(false);
    expect(isWebBackendRuntime()).toBe(true);
    expect(hasBackendRuntime()).toBe(true);
  });

  it('dispatches invokeCommand over POST /api/cmd/{name} and surfaces server errors', async () => {
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/cmd/get_hosts_health') {
        expect(init?.method).toBe('POST');
        return new Response(JSON.stringify([{ hostId: 'local', online: true }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'unknown command' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const health = await invokeCommand<Array<{ hostId: string; online: boolean }>>(
      'get_hosts_health',
    );
    expect(health).toEqual([{ hostId: 'local', online: true }]);

    await expect(invokeCommand('nope')).rejects.toBe('unknown command');
  });

  it('multiplexes SSE events via GET /api/events and closes when last listener unsubscribes', async () => {
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    const received: unknown[] = [];
    const unlisten = await listenEvent('iris://run-event', (ev) => {
      received.push(ev.payload);
    });

    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0].url).toBe('/api/events');

    FakeEventSource.instances[0].emit('iris://run-event', { runId: 'r1', kind: 'frame' });
    expect(received).toEqual([{ runId: 'r1', kind: 'frame' }]);

    unlisten();
    expect(FakeEventSource.instances[0].closed).toBe(true);
  });

  describe('on a server with device pairing', () => {
    const unpaired = () => json({ error: 'This device is not paired with Iris.', pairing: 'required' }, 401);
    let reloads = 0;

    beforeEach(() => {
      reloads = 0;
      _setReloadPageForTest(() => (reloads += 1));
      globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    });

    it('goes back to the pairing page when a command says this device is not paired', async () => {
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) =>
        String(input) === '/api/health' ? healthyWeb() : unpaired(),
      ) as typeof fetch;
      await expect(invokeCommand('get_hosts_health')).rejects.toBe('This device is not paired with Iris.');
      expect(reloads).toBe(1);
    });

    it('leaves any other refusal, an ordinary 401 included, as an error on the page', async () => {
      for (const refusal of [
        json({ error: 'Sign in first.' }, 401),
        new Response('Unauthorized', { status: 401 }),
        json({ error: 'Not allowed.', pairing: 'required' }, 403),
      ]) {
        globalThis.fetch = vi.fn(async (input: RequestInfo | URL) =>
          String(input) === '/api/health' ? healthyWeb() : refusal,
        ) as typeof fetch;
        await expect(invokeCommand('get_hosts_health')).rejects.toBeTruthy();
      }
      expect(reloads).toBe(0);
    });

    it('asks whether it is still paired when the event stream ends, and leaves if it is not', async () => {
      let stillPaired = true;
      const asked: string[] = [];
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        asked.push(String(input));
        if (String(input) === '/api/health') return healthyWeb();
        return stillPaired ? json({}) : unpaired();
      }) as typeof fetch;
      const unlisten = await listenEvent('iris://run-event', () => {});
      const stream = FakeEventSource.instances[0];

      // A drop while still paired (the network blinked) changes nothing.
      stream.emit('error', null);
      await vi.waitFor(() => expect(asked).toContain('/api/device'));
      expect(reloads).toBe(0);

      // Removed on the computer: the stream is cut, and the page leaves.
      stillPaired = false;
      stream.emit('error', null);
      await vi.waitFor(() => expect(reloads).toBe(1));

      // A server that does not answer at all (it is restarting) is simply waited for.
      globalThis.fetch = vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }) as typeof fetch;
      stream.emit('error', null);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(reloads).toBe(1);
      unlisten();
    });
  });

  it('reports the event stream coming back after a drop, not its first connection', async () => {
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    let reconnects = 0;
    const stop = onEventsMissed(() => {
      reconnects += 1;
    });
    const unlisten = await listenEvent('iris://run-event', () => {});
    const es = FakeEventSource.instances[0];

    es.emit('open', null);
    expect(reconnects).toBe(0);

    es.emit('error', null);
    es.emit('error', null);
    expect(reconnects).toBe(0);
    es.emit('open', null);
    expect(reconnects).toBe(1);
    es.emit('open', null);
    expect(reconnects).toBe(1);

    stop();
    es.emit('error', null);
    es.emit('open', null);
    expect(reconnects).toBe(1);
    unlisten();
  });

  describe('online/offline SSE stream lifecycle', () => {
    let reconnects = 0;
    let unlisten: () => void;

    beforeEach(async () => {
      vi.useFakeTimers();
      globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
      reconnects = 0;
      onEventsMissed(() => {
        reconnects += 1;
      });
      unlisten = await listenEvent('iris://run-event', () => {});
      FakeEventSource.instances[0].emit('open', null);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('ignores spurious online events (rapid and spaced) while the stream is OPEN and fresh', () => {
      const first = FakeEventSource.instances[0];
      // 5 rapid flaps inside the debounce window
      for (let i = 0; i < 5; i += 1) {
        window.dispatchEvent(new Event('online'));
        vi.advanceTimersByTime(100);
      }
      vi.advanceTimersByTime(ONLINE_DEBOUNCE_MS);
      expect(FakeEventSource.instances).toHaveLength(1);
      expect(first.closed).toBe(false);
      expect(reconnects).toBe(0);

      // 5 spaced flaps outside the debounce window, kept fresh by heartbeats & app events
      for (let i = 0; i < 5; i += 1) {
        vi.advanceTimersByTime(10_000);
        first.emit(i % 2 === 0 ? HEARTBEAT_EVENT : 'iris://run-event', {});
        window.dispatchEvent(new Event('online'));
        vi.advanceTimersByTime(ONLINE_DEBOUNCE_MS + 150);
      }
      expect(FakeEventSource.instances).toHaveLength(1);
      expect(first.closed).toBe(false);
      expect(reconnects).toBe(0);
    });

    it('coalesces a rapid offline -> online burst into one reconnect', () => {
      const first = FakeEventSource.instances[0];
      for (let i = 0; i < 5; i += 1) {
        window.dispatchEvent(new Event('offline'));
        vi.advanceTimersByTime(50);
        window.dispatchEvent(new Event('online'));
        vi.advanceTimersByTime(50);
      }
      expect(FakeEventSource.instances).toHaveLength(1);
      vi.advanceTimersByTime(ONLINE_DEBOUNCE_MS);
      expect(first.closed).toBe(true);
      expect(FakeEventSource.instances).toHaveLength(2);
      expect(reconnects).toBe(0);
      FakeEventSource.instances[1].emit('open', null);
      expect(reconnects).toBe(1);
    });

    it('recovers after offline -> online even if readyState still reads OPEN, and cancels pending timer on offline', () => {
      const first = FakeEventSource.instances[0];
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
      vi.advanceTimersByTime(ONLINE_DEBOUNCE_MS - 50);
      // Another offline cancels the pending online timer so nothing opens while offline.
      window.dispatchEvent(new Event('offline'));
      vi.advanceTimersByTime(ONLINE_DEBOUNCE_MS * 2);
      expect(FakeEventSource.instances).toHaveLength(1);
      expect(first.closed).toBe(false);

      // Once truly back online, the stream is replaced after the debounce window.
      window.dispatchEvent(new Event('online'));
      vi.advanceTimersByTime(ONLINE_DEBOUNCE_MS);
      expect(first.closed).toBe(true);
      expect(FakeEventSource.instances).toHaveLength(2);
      FakeEventSource.instances[1].emit('open', null);
      expect(reconnects).toBe(1);
    });

    it.each([
      ['CONNECTING', FakeEventSource.CONNECTING],
      ['CLOSED', FakeEventSource.CLOSED],
    ])('replaces a %s stream on online even without an offline event', (_label, state) => {
      const first = FakeEventSource.instances[0];
      first.readyState = state;
      window.dispatchEvent(new Event('online'));
      vi.advanceTimersByTime(ONLINE_DEBOUNCE_MS);
      expect(first.closed).toBe(true);
      expect(FakeEventSource.instances).toHaveLength(2);
      FakeEventSource.instances[1].emit('open', null);
      expect(reconnects).toBe(1);
    });

    it('replaces a half-open stale stream on online even without an offline event', () => {
      const first = FakeEventSource.instances[0];
      vi.setSystemTime(Date.now() + STREAM_STALE_MS + 1000);
      window.dispatchEvent(new Event('online'));
      vi.advanceTimersByTime(ONLINE_DEBOUNCE_MS);
      expect(first.closed).toBe(true);
      expect(FakeEventSource.instances).toHaveLength(2);
      FakeEventSource.instances[1].emit('open', null);
      expect(reconnects).toBe(1);
    });

    it('does not tear down a stream that already self-recovered before a trailing online event', () => {
      const first = FakeEventSource.instances[0];
      window.dispatchEvent(new Event('offline'));
      first.readyState = FakeEventSource.CONNECTING;
      first.emit('error', null);
      // Browser EventSource reconnects on its own before the OS online event fires.
      first.emit('open', null);
      expect(reconnects).toBe(1);

      window.dispatchEvent(new Event('online'));
      vi.advanceTimersByTime(ONLINE_DEBOUNCE_MS);
      expect(FakeEventSource.instances).toHaveLength(1);
      expect(first.closed).toBe(false);
      expect(reconnects).toBe(1);
    });

    it('cancels a pending online timer when the last listener unsubscribes', () => {
      const first = FakeEventSource.instances[0];
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
      vi.advanceTimersByTime(ONLINE_DEBOUNCE_MS - 50);
      unlisten();
      expect(first.closed).toBe(true);

      vi.advanceTimersByTime(ONLINE_DEBOUNCE_MS * 2);
      expect(FakeEventSource.instances).toHaveLength(1);
      expect(reconnects).toBe(0);
    });

    it('cancels a pending online timer when another path already replaces the stream', () => {
      const first = FakeEventSource.instances[0];
      window.dispatchEvent(new Event('offline'));
      window.dispatchEvent(new Event('online'));
      vi.advanceTimersByTime(ONLINE_DEBOUNCE_MS - 50);
      // Watchdog / resume replaces the stream while the online debounce is pending.
      vi.setSystemTime(Date.now() + STREAM_STALE_MS + 1000);
      document.dispatchEvent(new Event('resume'));
      expect(first.closed).toBe(true);
      expect(FakeEventSource.instances).toHaveLength(2);

      // When the original online debounce window elapses, the new stream stays untouched.
      vi.advanceTimersByTime(ONLINE_DEBOUNCE_MS * 2);
      expect(FakeEventSource.instances).toHaveLength(2);
      expect(FakeEventSource.instances[1].closed).toBe(false);
    });
  });
});

/** A fetch for a page whose origin answers `/api/health` with `health` and commands with `command`. */
function originWith(
  health: () => Response | Promise<Response>,
  command: (name: string) => Response = () => new Response('', { status: 404 }),
) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === '/api/health') return health();
    return command(url.replace('/api/cmd/', ''));
  });
}

const commandCalls = (fetchMock: ReturnType<typeof originWith>) =>
  fetchMock.mock.calls.filter(([input]) => String(input).startsWith('/api/cmd/'));

describe('transport in a browser with no Iris backend (standalone Preview mode)', () => {
  const originalEventSource = globalThis.EventSource;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  });

  afterEach(() => {
    _resetWebEventSourceForTest();
    _resetPreviewBackendForTest();
    FakeEventSource.instances = [];
    globalThis.EventSource = originalEventSource;
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
  });

  it.each([
    ['a dev server that answers 404', () => new Response('', { status: 404 })],
    [
      'a static host that answers every path with its page',
      () => new Response('<!doctype html><title>Iris</title>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
    ],
    ['a static host that refuses the method', () => new Response('Method Not Allowed', { status: 405 })],
  ])('enters Preview mode on %s and loads the sample sessions', async (_name, health) => {
    const fetchMock = originWith(health);
    globalThis.fetch = fetchMock as typeof fetch;
    expect(isPreviewRuntime()).toBe(false);

    const boot = await getAppBootstrap();
    expect(isPreviewRuntime()).toBe(true);
    expect(isWebBackendRuntime()).toBe(false);
    expect(hasBackendRuntime()).toBe(true);
    expect(boot.appVersion).toContain('preview');
    expect(boot.config.agents.length).toBeGreaterThan(1);

    const { sessions, errors } = await listAllSessions({ limit: 200 });
    expect(errors).toEqual([]);
    expect(sessions.length).toBeGreaterThan(3);
    expect((await listAllJobs()).jobs.length).toBeGreaterThan(0);

    // One probe decided it; no command was ever posted to the origin.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(commandCalls(fetchMock)).toHaveLength(0);
  });

  it('opens no event stream and delivers the scripted reply to run listeners', async () => {
    vi.useFakeTimers();
    globalThis.fetch = originWith(() => new Response('', { status: 404 })) as typeof fetch;
    const events: RunStreamPayload[] = [];
    const unlisten = await listenRunEvents((payload) => events.push(payload));
    expect(FakeEventSource.instances).toHaveLength(0);

    const { sessions } = await listAllSessions();
    const target = sessions[0];
    const sent = await invokeCommand<{ runId: string }>('send_turn', {
      agentId: target.agentId,
      request: { body: { session_id: target.id }, text: 'Hello', items: [], cwd: null, idempotencyKey: null },
    });
    await vi.runAllTimersAsync();

    expect(events.length).toBeGreaterThan(2);
    expect(events.every((e) => e.runId === sent.runId)).toBe(true);
    expect((events[events.length - 1].frame?.json as { event: string }).event).toBe('run.completed');

    unlisten();
    expect(FakeEventSource.instances).toHaveLength(0);
  });

  it('says so when a command has no sample data instead of posting it', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const fetchMock = originWith(() => new Response('', { status: 404 }));
    globalThis.fetch = fetchMock as typeof fetch;
    await expect(invokeCommand('terminal_spawn')).rejects.toThrow(/Preview mode/);
    expect(commandCalls(fetchMock)).toHaveLength(0);
    info.mockRestore();
  });
});

describe('transport in a browser served by iris-web: errors are never replaced by sample data', () => {
  const originalEventSource = globalThis.EventSource;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  });

  afterEach(() => {
    _resetWebEventSourceForTest();
    _resetPreviewBackendForTest();
    FakeEventSource.instances = [];
    globalThis.EventSource = originalEventSource;
    globalThis.fetch = originalFetch;
  });

  it.each([
    ['a failing command (500)', healthyWeb, () => json({ error: 'gateway unreachable' }, 500), 'gateway unreachable'],
    ['a rejected sign-in (401)', healthyWeb, () => json({ error: 'unauthorized' }, 401), 'unauthorized'],
    ['an unknown command (404)', healthyWeb, () => json({ error: "unknown command 'get_app_bootstrap'" }, 404), "unknown command 'get_app_bootstrap'"],
    ['a gateway error in plain text (502)', healthyWeb, () => new Response('Bad Gateway', { status: 502 }), 'Bad Gateway'],
    ['a server that is down behind a proxy (502 everywhere)', () => new Response('', { status: 502 }), () => new Response('', { status: 502 }), 'Request failed (502)'],
    ['a server that fails its own health check (500)', () => json({ error: 'boom' }, 500), () => json({ error: 'boom' }, 500), 'boom'],
    ['a sign-in wall in front of the whole origin (401)', () => new Response('<html>Sign in</html>', { status: 401 }), () => new Response('', { status: 401 }), 'Request failed (401)'],
    ['a sign-in redirect that could not be followed (403)', () => new Response('', { status: 403 }), () => new Response('', { status: 403 }), 'Request failed (403)'],
  ])('surfaces %s', async (_name, health, command, message) => {
    const fetchMock = originWith(health, command);
    globalThis.fetch = fetchMock as typeof fetch;

    await expect(getAppBootstrap()).rejects.toBe(message);
    expect(isPreviewRuntime()).toBe(false);
    expect(isWebBackendRuntime()).toBe(true);
    expect(commandCalls(fetchMock)).toHaveLength(1);
  });

  it('surfaces a network failure of the health check and of the command', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    await expect(getAppBootstrap()).rejects.toThrow('Failed to fetch');
    expect(isPreviewRuntime()).toBe(false);
  });

  it('never switches to sample data once the server has answered', async () => {
    let healthy = true;
    const fetchMock = originWith(
      () => (healthy ? healthyWeb() : new Response('', { status: 404 })),
      () => (healthy ? json([]) : new Response('', { status: 404 })),
    );
    globalThis.fetch = fetchMock as typeof fetch;

    await expect(invokeCommand('get_hosts_health')).resolves.toEqual([]);
    // The server goes away and something else answers 404 for every path.
    healthy = false;
    await expect(invokeCommand('get_hosts_health')).rejects.toBe('Request failed (404)');
    expect(isPreviewRuntime()).toBe(false);
    expect(fetchMock.mock.calls.filter(([input]) => String(input) === '/api/health')).toHaveLength(1);
  });

  it.each([
    [
      'followed to a sign-in page (200 HTML)',
      () => Object.assign(new Response('<html>Sign in</html>', { status: 200 }), { redirected: true }),
    ],
    [
      'left unfollowed (opaque redirect)',
      () => ({ status: 0, type: 'opaqueredirect', redirected: false, text: async () => '' }) as unknown as Response,
    ],
  ])('reads a health check redirected by a sign-in proxy as a server, not as no backend: %s', async (_name, health) => {
    const fetchMock = originWith(health, () => new Response('', { status: 401 }));
    globalThis.fetch = fetchMock as typeof fetch;

    await expect(getAppBootstrap()).rejects.toBe('Request failed (401)');
    expect(isPreviewRuntime()).toBe(false);
    expect(isWebBackendRuntime()).toBe(true);
    // The probe itself must not follow redirects.
    const probe = fetchMock.mock.calls.find(([input]) => String(input) === '/api/health') as unknown[];
    expect(probe[1]).toMatchObject({ redirect: 'manual' });
  });

  it('checks health once for the whole startup when the answer is inconclusive', async () => {
    let failing = true;
    const fetchMock = originWith(
      () => (failing ? new Response('', { status: 503 }) : new Response('', { status: 404 })),
      () => (failing ? new Response('', { status: 503 }) : new Response('', { status: 404 })),
    );
    globalThis.fetch = fetchMock as typeof fetch;

    // As at startup: several listeners one after another, then the first command.
    const unlisten = [
      await listenEvent('iris://run-event', () => {}),
      await listenEvent('iris://session-turn', () => {}),
      await listenEvent('iris://sessions-changed', () => {}),
    ];
    await expect(getAppBootstrap()).rejects.toBe('Request failed (503)');
    expect(FakeEventSource.instances).toHaveLength(1);

    // Whatever the origin answers later, the page stays on the server.
    failing = false;
    await expect(getAppBootstrap()).rejects.toBe('Request failed (404)');
    expect(isPreviewRuntime()).toBe(false);
    expect(fetchMock.mock.calls.filter(([input]) => String(input) === '/api/health')).toHaveLength(1);
    unlisten.forEach((stop) => stop());
  });

  it('opens the event stream', async () => {
    globalThis.fetch = originWith(healthyWeb) as typeof fetch;
    const unlisten = await listenEvent('iris://run-event', () => {});
    expect(FakeEventSource.instances).toHaveLength(1);
    unlisten();
  });
});

describe('classifyHealthProbe', () => {
  it.each([
    [200, '{"status":"ok","mode":"web"}', 'web'],
    [200, '<!doctype html>', 'preview'],
    [200, '', 'preview'],
    [404, '', 'preview'],
    [404, 'Not Found', 'preview'],
    [404, '{"error":"unknown route"}', 'web'],
    [405, '', 'preview'],
    [401, '', 'unknown'],
    [403, '<html>Sign in</html>', 'unknown'],
    [302, '', 'unknown'],
    [500, '', 'unknown'],
    [502, '<html>Bad Gateway</html>', 'unknown'],
    [503, '{"error":"starting"}', 'unknown'],
  ])('reads %i with body %j as %s', (status, body, expected) => {
    expect(classifyHealthProbe(status, body)).toBe(expected);
  });
});

describe('transport inside the desktop app', () => {
  const originalEventSource = globalThis.EventSource;
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    _resetWebEventSourceForTest();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    globalThis.EventSource = originalEventSource;
    globalThis.fetch = originalFetch;
  });

  it('invokes the native command and never probes, fetches or uses sample data', async () => {
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    // A dev server origin that would read as "no backend" to a browser page.
    const fetchMock = vi.fn(async () => new Response('', { status: 404 }));
    globalThis.fetch = fetchMock as typeof fetch;
    const nativeInvoke = vi.fn(async (cmd: string) =>
      cmd === 'get_app_bootstrap' ? { appVersion: '1.2.3', config: { agents: [] } } : { sessions: [], errors: [] },
    );
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke: nativeInvoke };

    expect(isTauriRuntime()).toBe(true);
    expect(isWebBackendRuntime()).toBe(false);
    expect(hasBackendRuntime()).toBe(true);

    expect((await getAppBootstrap()).appVersion).toBe('1.2.3');
    expect(await listAllSessions()).toEqual({ sessions: [], errors: [] });

    expect(nativeInvoke.mock.calls.map(([cmd]) => cmd)).toEqual(['get_app_bootstrap', 'list_all_sessions']);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(isPreviewRuntime()).toBe(false);
    expect(FakeEventSource.instances).toHaveLength(0);
  });
});
