// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAppBootstrap, listAllJobs, listAllSessions, listenRunEvents } from './ipc';
import { _resetPreviewBackendForTest } from './preview/backend';
import {
  HEARTBEAT_EVENT,
  HIDDEN_RECONNECT_MS,
  STREAM_STALE_MS,
  SYNC_EVENT,
  SYNC_TIMEOUT_MS,
  _resetWebEventSourceForTest,
  _setReloadPageForTest,
  classifyHealthProbe,
  onEventsMissed,
  hasBackendRuntime,
  invokeCommand,
  isForcedPreviewBuild,
  isPreviewRuntime,
  isTauriRuntime,
  isWebBackendRuntime,
  listenEvent,
} from './transport';
import type { RunStreamPayload } from './types';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  url: string;
  readyState = 1;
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

  emit(type: string, data: unknown = null, lastEventId = '') {
    const ev = { data: JSON.stringify(data), lastEventId } as unknown as Event;
    for (const fn of this.listeners.get(type) ?? []) {
      fn(ev);
    }
  }

  close() {
    this.closed = true;
    this.readyState = 2;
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

  it('enters Preview mode immediately with zero /api/health fetches when VITE_IRIS_FORCE_PREVIEW=1', async () => {
    vi.stubEnv('VITE_IRIS_FORCE_PREVIEW', '1');
    const fetchMock = vi.fn(async () => new Response('', { status: 404 }));
    globalThis.fetch = fetchMock as typeof fetch;

    try {
      expect(isForcedPreviewBuild()).toBe(true);
      expect(isPreviewRuntime()).toBe(true);
      expect(isWebBackendRuntime()).toBe(false);
      expect(hasBackendRuntime()).toBe(true);

      const unlisten = await listenRunEvents(() => {});
      const boot = await getAppBootstrap();
      const { sessions, errors } = await listAllSessions({ limit: 200 });

      expect(boot.appVersion).toContain('preview');
      expect(errors).toEqual([]);
      expect(sessions.length).toBeGreaterThan(3);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(FakeEventSource.instances).toHaveLength(0);
      unlisten();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('never forces Preview mode inside the native desktop app even if VITE_IRIS_FORCE_PREVIEW=1', async () => {
    vi.stubEnv('VITE_IRIS_FORCE_PREVIEW', '1');
    const nativeInvoke = vi.fn(async (_cmd: string) => ({ appVersion: '1.2.3', config: { agents: [] } }));
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke: nativeInvoke };

    try {
      expect(isTauriRuntime()).toBe(true);
      expect(isPreviewRuntime()).toBe(false);
      expect((await getAppBootstrap()).appVersion).toBe('1.2.3');
      expect(nativeInvoke.mock.calls.map(([cmd]) => cmd)).toEqual(['get_app_bootstrap']);
    } finally {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      vi.unstubAllEnvs();
    }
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

  it('does not queue or throttle concurrent native Tauri commands', async () => {
    const gates: Array<() => void> = [];
    const nativeInvoke = vi.fn(
      (cmd: string) =>
        new Promise<unknown>((resolve) => {
          gates.push(() => resolve({ cmd }));
        }),
    );
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke: nativeInvoke };

    const pending = [
      invokeCommand('list_skills', { agentId: 'host-local-agent-0' }),
      invokeCommand('get_model_options', { agentId: 'host-local-agent-0' }),
      invokeCommand('get_account_pool', { agentId: 'host-local-agent-0' }),
      invokeCommand('get_delegation_routing', { agentId: 'host-local-agent-0' }),
    ];
    expect(nativeInvoke).toHaveBeenCalledTimes(4);
    gates.forEach((release) => release());
    await Promise.all(pending);
  });
});

describe('web HTTP/1.1 per-host command queue', () => {
  const originalEventSource = globalThis.EventSource;
  const originalFetch = globalThis.fetch;

  interface HeldFetch {
    cmd: string;
    args: Record<string, unknown>;
    resolve: (resp?: Response) => void;
    reject: (err: unknown) => void;
  }

  const bootstrapPayload = {
    appVersion: '1.0.0',
    config: {
      hosts: [
        { id: 'host-local', name: 'Local', baseUrl: 'http://127.0.0.1:8642', secretRef: 'env:T' },
        { id: 'host-b', name: 'Host B', baseUrl: 'http://10.0.0.2:8642', secretRef: 'env:T' },
        { id: 'host-c', name: 'Host C', baseUrl: 'http://10.0.0.3:8642', secretRef: 'env:T' },
      ],
      agents: [
        { id: 'local-0', hostId: 'host-local', profile: null, name: 'Local 0', color: '#fff' },
        { id: 'local-1', hostId: 'host-local', profile: 'p1', name: 'Local 1', color: '#fff' },
        { id: 'b-0', hostId: 'host-b', profile: null, name: 'B 0', color: '#fff' },
        { id: 'c-0', hostId: 'host-c', profile: null, name: 'C 0', color: '#fff' },
      ],
      projects: [],
    },
  };

  function installControlledFetch(immediateCommands: Set<string> = new Set()) {
    const active: HeldFetch[] = [];
    const started: Array<{ cmd: string; args: Record<string, unknown> }> = [];
    let peakTotal = 0;
    const peakByHost = new Map<string, number>();
    const activeByHost = new Map<string, number>();

    const hostOf = (cmd: string, args: Record<string, unknown>): string | null => {
      if (typeof args.hostId === 'string') return args.hostId;
      if (typeof args.agentId === 'string') {
        if (args.agentId.startsWith('local-')) return 'host-local';
        if (args.agentId.startsWith('b-')) return 'host-b';
        if (args.agentId.startsWith('c-')) return 'host-c';
      }
      if (cmd === 'get_account_pool' || cmd === 'get_deploy_status' || cmd === 'check_app_updates') {
        return 'host-local';
      }
      return null;
    };

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/health') return Promise.resolve(healthyWeb());
      const cmd = decodeURIComponent(url.replace('/api/cmd/', ''));
      const args = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      started.push({ cmd, args });
      if (cmd === 'get_app_bootstrap') return Promise.resolve(json(bootstrapPayload));
      if (immediateCommands.has(cmd)) return Promise.resolve(json({ ok: true, cmd, args }));

      const host = hostOf(cmd, args);
      if (host) {
        const next = (activeByHost.get(host) ?? 0) + 1;
        activeByHost.set(host, next);
        peakByHost.set(host, Math.max(peakByHost.get(host) ?? 0, next));
      }
      return new Promise<Response>((resolve, reject) => {
        const finish = (cb: () => void) => {
          const idx = active.indexOf(entry);
          if (idx >= 0) active.splice(idx, 1);
          if (host) activeByHost.set(host, Math.max(0, (activeByHost.get(host) ?? 1) - 1));
          cb();
        };
        const entry: HeldFetch = {
          cmd,
          args,
          resolve: (resp = json({ ok: true, cmd, args })) => finish(() => resolve(resp)),
          reject: (err) => finish(() => reject(err)),
        };
        active.push(entry);
        peakTotal = Math.max(peakTotal, active.length);
      });
    });
    globalThis.fetch = fetchMock as typeof fetch;
    return {
      active,
      started,
      get peakTotal() {
        return peakTotal;
      },
      peakFor: (host: string) => peakByHost.get(host) ?? 0,
      activeFor: (host: string) => activeByHost.get(host) ?? 0,
      resolveNext: (cmd?: string) => {
        const idx = cmd ? active.findIndex((e) => e.cmd === cmd) : 0;
        if (idx < 0) throw new Error(`No active fetch for ${cmd ?? 'any'}`);
        active[idx].resolve();
      },
      resolveAll: () => {
        while (active.length > 0) active[0].resolve();
      },
    };
  }

  const flush = () => new Promise((r) => setTimeout(r, 0));

  beforeEach(() => {
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  });

  afterEach(() => {
    _resetWebEventSourceForTest();
    FakeEventSource.instances = [];
    globalThis.EventSource = originalEventSource;
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('caps in-flight requests per host (max 1 background, max 2 total) across sibling agents and default-local probes', async () => {
    const net = installControlledFetch(new Set(['get_session_seen', 'save_ui_preferences']));

    // Start pre-bootstrap default-local calls before host topology is known.
    const prePool = invokeCommand('get_account_pool', { agentId: null });
    const preDeploy = invokeCommand('get_deploy_status');
    await invokeCommand('get_app_bootstrap');
    await flush();

    // Flood the same hung local host across sibling agents and direct hostId.
    const flood = [
      prePool,
      preDeploy,
      invokeCommand('get_account_pool', { agentId: 'local-0' }),
      invokeCommand('list_agent_jobs', { agentId: 'local-0' }),
      invokeCommand('watch_session', { agentId: 'local-0', sessionId: null }),
      invokeCommand('attachments_capabilities', { agentId: 'local-0' }),
      invokeCommand('get_delegation_routing', { agentId: 'local-0' }),
      invokeCommand('list_skills', { agentId: 'local-0' }),
      invokeCommand('get_model_options', { agentId: 'local-1' }),
      invokeCommand('get_host_gpus', { hostId: 'host-local' }),
      invokeCommand('check_app_updates', { channel: 'stable' }),
    ];
    await flush();

    // Only 1 background probe to host-local may occupy a browser HTTP/1.1 socket.
    expect(net.activeFor('host-local')).toBe(1);
    expect(net.peakFor('host-local')).toBe(1);

    // Server-local commands bypass the queue and finish immediately.
    await expect(invokeCommand('get_session_seen')).resolves.toEqual({ ok: true, cmd: 'get_session_seen', args: {} });
    await expect(invokeCommand('save_ui_preferences', { ui: {} })).resolves.toBeTruthy();

    // Interactive commands on the same host may use slot #2, never more than 2 total.
    const interactive1 = invokeCommand('get_session_messages', { agentId: 'local-0', sessionId: 's1' });
    const interactive2 = invokeCommand('get_session', { agentId: 'local-1', sessionId: 's2' });
    await flush();
    expect(net.activeFor('host-local')).toBe(2);
    expect(net.peakFor('host-local')).toBe(2);

    // Drain all queued work cleanly.
    while (net.active.length > 0) {
      net.resolveAll();
      await flush();
    }
    await Promise.all([...flood, interactive1, interactive2]);
    expect(net.peakFor('host-local')).toBe(2);
  });

  it('keeps healthy hosts, urgent controls, and local reads unblocked while other hosts are hung', async () => {
    const net = installControlledFetch(new Set(['get_session_seen', 'set_active_session_hint']));
    await invokeCommand('get_app_bootstrap');

    // Two hung hosts each occupy their max 2 sockets (1 background + 1 interactive = 4 global).
    const hung = [
      invokeCommand('list_skills', { agentId: 'local-0' }),
      invokeCommand('get_session_messages', { agentId: 'local-0', sessionId: 's1' }),
      invokeCommand('get_model_options', { agentId: 'local-1' }),
      invokeCommand('list_skills', { agentId: 'c-0' }),
      invokeCommand('get_session_messages', { agentId: 'c-0', sessionId: 's2' }),
      invokeCommand('get_host_gpus', { hostId: 'host-c' }),
    ];
    await flush();
    expect(net.active).toHaveLength(4);
    expect(net.peakTotal).toBe(4);

    // Server-local reads and writes still run immediately (socket 6 reserved).
    await expect(invokeCommand('get_session_seen')).resolves.toBeTruthy();
    await expect(invokeCommand('set_active_session_hint', { agentId: 'local-0', sessionId: 's1' })).resolves.toBeTruthy();

    // Urgent user control on healthy host-b runs immediately even when 4 gateway slots are busy.
    const stopHealthy = invokeCommand('stop_run', { agentId: 'b-0', runId: 'run-1' });
    await flush();
    expect(net.active.some((e) => e.cmd === 'stop_run' && e.args.agentId === 'b-0')).toBe(true);
    net.resolveNext('stop_run');
    await expect(stopHealthy).resolves.toBeTruthy();

    // Drain remaining hung requests.
    while (net.active.length > 0) {
      net.resolveAll();
      await flush();
    }
    await Promise.all(hung);
  });

  it('prioritizes urgent and interactive commands ahead of queued background polls on the same host', async () => {
    const net = installControlledFetch();
    await invokeCommand('get_app_bootstrap');

    const bg1 = invokeCommand('list_skills', { agentId: 'b-0' });
    const bg2 = invokeCommand('get_model_options', { agentId: 'b-0' });
    const inter1 = invokeCommand('get_session_messages', { agentId: 'b-0', sessionId: 's1' });
    const inter2 = invokeCommand('get_session', { agentId: 'b-0', sessionId: 's2' });
    const urgent = invokeCommand('approve_run', { agentId: 'b-0', runId: 'r1', body: {} });
    await flush();

    // Slot 1 = bg1, Slot 2 = inter1; bg2, inter2 and urgent are queued.
    expect(net.active.map((e) => e.cmd)).toEqual(['list_skills', 'get_session_messages']);

    // Free slot 2 -> urgent must jump ahead of inter2 and bg2.
    net.resolveNext('get_session_messages');
    await flush();
    expect(net.active.map((e) => e.cmd)).toEqual(['list_skills', 'approve_run']);

    // Free slot 2 again -> inter2 runs before bg2.
    net.resolveNext('approve_run');
    await flush();
    expect(net.active.map((e) => e.cmd)).toEqual(['list_skills', 'get_session']);

    // Free slot 1 (background) -> bg2 can now run.
    net.resolveNext('list_skills');
    await flush();
    expect(net.active.map((e) => e.cmd)).toEqual(['get_session', 'get_model_options']);

    net.resolveAll();
    await Promise.all([bg1, bg2, inter1, inter2, urgent]);
  });

  it('deduplicates identical in-flight background polls with cloned results and invalidates after interactive calls', async () => {
    const net = installControlledFetch();
    await invokeCommand('get_app_bootstrap');

    const p1 = invokeCommand<{ items: string[] }>('list_skills', { agentId: 'b-0' });
    const p2 = invokeCommand<{ items: string[] }>('list_skills', { agentId: 'b-0' });
    await flush();

    expect(net.started.filter((s) => s.cmd === 'list_skills')).toHaveLength(1);
    net.active[0].resolve(json({ items: ['alpha'] }));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ items: ['alpha'] });
    expect(r2).toEqual({ items: ['alpha'] });
    r1.items.push('mutated');
    expect(r2.items).toEqual(['alpha']);

    // After an interactive mutation on the same host, a new background poll must NOT join the pre-write read.
    const beforeWrite = invokeCommand('get_deploy_status');
    await flush();
    const write = invokeCommand('restart_local_gateway');
    await flush();
    const afterWrite = invokeCommand('get_deploy_status');
    await flush();
    net.resolveNext('get_deploy_status');
    net.resolveNext('restart_local_gateway');
    await flush();
    expect(net.started.filter((s) => s.cmd === 'get_deploy_status')).toHaveLength(2);
    net.resolveAll();
    await Promise.all([beforeWrite, write, afterWrite]);
  });

  it('releases slots on network drops, aborts, and HTTP errors so the queue never deadlocks', async () => {
    const net = installControlledFetch();
    await invokeCommand('get_app_bootstrap');

    const failing1 = invokeCommand('list_skills', { agentId: 'local-0' });
    const failing2 = invokeCommand('get_session_messages', { agentId: 'local-0', sessionId: 's1' });
    const failing3 = invokeCommand('get_model_options', { agentId: 'local-0' });
    const recovery = invokeCommand('get_host_gpus', { hostId: 'host-local' });
    await flush();

    expect(net.active).toHaveLength(2);
    net.active[0].reject(new TypeError('Failed to fetch'));
    await expect(failing1).rejects.toThrow('Failed to fetch');
    await flush();

    // failing3 (queued background) must have advanced into the freed slot.
    expect(net.active.some((e) => e.cmd === 'get_model_options')).toBe(true);
    net.active.find((e) => e.cmd === 'get_session_messages')!.reject(new DOMException('Aborted', 'AbortError'));
    await expect(failing2).rejects.toThrow('Aborted');

    net.active.find((e) => e.cmd === 'get_model_options')!.resolve(json({ error: 'gateway down' }, 500));
    await expect(failing3).rejects.toBe('gateway down');
    await flush();

    // Recovery request after all failures must run and resolve cleanly.
    expect(net.active.map((e) => e.cmd)).toEqual(['get_host_gpus']);
    net.resolveAll();
    await expect(recovery).resolves.toBeTruthy();
  });

  it('bypasses the HTTP/1.1 connection-pool queue on HTTP/2 and HTTP/3 origins', async () => {
    vi.spyOn(performance, 'getEntriesByType').mockReturnValue([
      { name: 'http://localhost/api/health', nextHopProtocol: 'h2' } as PerformanceResourceTiming,
    ]);
    const net = installControlledFetch();
    await invokeCommand('get_app_bootstrap');

    const burst = [
      invokeCommand('list_skills', { agentId: 'local-0' }),
      invokeCommand('get_model_options', { agentId: 'local-0' }),
      invokeCommand('get_account_pool', { agentId: 'local-0' }),
      invokeCommand('attachments_capabilities', { agentId: 'local-0' }),
      invokeCommand('get_delegation_routing', { agentId: 'local-0' }),
      invokeCommand('get_host_gpus', { hostId: 'host-local' }),
    ];
    await flush();
    expect(net.active).toHaveLength(6);
    net.resolveAll();
    await Promise.all(burst);
  });

  it('updates host topology on iris://config-changed SSE events', async () => {
    const net = installControlledFetch();
    await invokeCommand('get_app_bootstrap');
    const unlisten = await listenEvent('iris://config-changed', () => {});
    FakeEventSource.instances[0].emit('iris://config-changed', {
      hosts: bootstrapPayload.config.hosts,
      agents: [
        ...bootstrapPayload.config.agents,
        { id: 'b-new', hostId: 'host-b', profile: 'p2', name: 'B New', color: '#fff' },
      ],
    });

    const p1 = invokeCommand('list_skills', { agentId: 'b-0' });
    const p2 = invokeCommand('get_model_options', { agentId: 'b-new' });
    await flush();
    // Both b-0 and newly added b-new map to host-b, sharing its 1 background slot.
    expect(net.active).toHaveLength(1);
    net.resolveNext();
    await flush();
    expect(net.active).toHaveLength(1);
    net.resolveAll();
    await Promise.all([p1, p2]);
    unlisten();
  });
});

describe('tab-return live-heartbeat check and SSE cursor replay', () => {
  const originalEventSource = globalThis.EventSource;
  const originalFetch = globalThis.fetch;

  function setVisibility(state: 'hidden' | 'visible') {
    Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  }

  const latest = () => FakeEventSource.instances[FakeEventSource.instances.length - 1];

  beforeEach(() => {
    vi.useFakeTimers();
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    globalThis.fetch = vi.fn(async () => healthyWeb()) as typeof fetch;
    setVisibility('visible');
  });

  afterEach(() => {
    _resetWebEventSourceForTest();
    FakeEventSource.instances = [];
    globalThis.EventSource = originalEventSource;
    globalThis.fetch = originalFetch;
    setVisibility('visible');
    vi.useRealTimers();
  });

  it('keeps an OPEN stream when a heartbeat or real event arrived while hidden >= 5 s', async () => {
    let missed = 0;
    const stopMissed = onEventsMissed(() => { missed += 1; });
    const received: unknown[] = [];
    const unlisten = await listenEvent('iris://item', (ev) => received.push(ev.payload));
    latest().emit('open');
    latest().emit(SYNC_EVENT, { epoch: 'boot-1', seq: 4, caughtUp: false }, 'boot-1:4');

    // Hidden for 12 s while desktop browser keeps receiving 10 s heartbeat.
    setVisibility('hidden');
    vi.advanceTimersByTime(6_000);
    latest().emit(HEARTBEAT_EVENT, { epoch: 'boot-1', seq: 4 });
    vi.advanceTimersByTime(6_000);
    setVisibility('visible');

    expect(FakeEventSource.instances).toHaveLength(1);
    expect(latest().closed).toBe(false);
    expect(missed).toBe(0);

    // Real event arriving while hidden also proves the socket stayed live.
    setVisibility('hidden');
    vi.advanceTimersByTime(3_000);
    latest().emit('iris://item', { n: 5 }, 'boot-1:5');
    vi.advanceTimersByTime(4_000);
    setVisibility('visible');

    expect(FakeEventSource.instances).toHaveLength(1);
    expect(received).toEqual([{ n: 5 }]);
    expect(missed).toBe(0);

    stopMissed();
    unlisten();
  });

  it('reconnects a frozen/silent stream with after_seq & epoch, replays in order without duplicates, and suppresses onEventsMissed on caughtUp=true', async () => {
    let missed = 0;
    const stopMissed = onEventsMissed(() => { missed += 1; });
    const received: number[] = [];
    const unlisten = await listenEvent<{ n: number }>('iris://item', (ev) => received.push(ev.payload.n));
    latest().emit('open');
    latest().emit(SYNC_EVENT, { epoch: 'boot-1', seq: 2, caughtUp: false }, 'boot-1:2');
    latest().emit('iris://item', { n: 3 }, 'boot-1:3');
    expect(received).toEqual([3]);

    // Mobile PWA suspends socket: hidden > 5 s with zero heartbeats.
    setVisibility('hidden');
    vi.setSystemTime(Date.now() + HIDDEN_RECONNECT_MS + 1_000);
    setVisibility('visible');

    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[0].closed).toBe(true);
    expect(latest().url).toBe('/api/events?after_seq=3&epoch=boot-1');

    // Server replays seq 4..6 (plus a hypothetical duplicate seq 3) and confirms caughtUp=true.
    latest().emit('open');
    latest().emit('iris://item', { n: 3 }, 'boot-1:3');
    latest().emit('iris://item', { n: 4 }, 'boot-1:4');
    latest().emit('iris://item', { n: 5 }, 'boot-1:5');
    latest().emit('iris://item', { n: 6 }, 'boot-1:6');
    latest().emit(SYNC_EVENT, { epoch: 'boot-1', seq: 6, caughtUp: true }, 'boot-1:6');

    expect(received).toEqual([3, 4, 5, 6]);
    expect(missed).toBe(0);

    // Waiting past SYNC_TIMEOUT_MS must not fire late missed notifications.
    vi.advanceTimersByTime(SYNC_TIMEOUT_MS + 1_000);
    expect(missed).toBe(0);

    // Heartbeat cursor advances lastSeq over unlistened events.
    latest().emit(HEARTBEAT_EVENT, { epoch: 'boot-1', seq: 12 });
    setVisibility('hidden');
    vi.setSystemTime(Date.now() + HIDDEN_RECONNECT_MS + 1_000);
    setVisibility('visible');
    expect(latest().url).toBe('/api/events?after_seq=12&epoch=boot-1');

    stopMissed();
    unlisten();
  });

  it('fails closed into onEventsMissed on caughtUp=false (epoch mismatch / overflow) and adopts the new cursor', async () => {
    let missed = 0;
    const stopMissed = onEventsMissed(() => { missed += 1; });
    const unlisten = await listenEvent('iris://item', () => {});
    latest().emit('open');
    latest().emit(SYNC_EVENT, { epoch: 'boot-1', seq: 10, caughtUp: false }, 'boot-1:10');

    setVisibility('hidden');
    vi.setSystemTime(Date.now() + HIDDEN_RECONNECT_MS + 1_000);
    setVisibility('visible');
    expect(latest().url).toBe('/api/events?after_seq=10&epoch=boot-1');

    // Server restarted -> new epoch boot-2, caughtUp=false.
    latest().emit('open');
    expect(missed).toBe(0);
    latest().emit(SYNC_EVENT, { epoch: 'boot-2', seq: 0, caughtUp: false }, 'boot-2:0');
    expect(missed).toBe(1);

    // Next reconnect uses the adopted boot-2 cursor.
    setVisibility('hidden');
    vi.setSystemTime(Date.now() + HIDDEN_RECONNECT_MS + 1_000);
    setVisibility('visible');
    expect(latest().url).toBe('/api/events?after_seq=0&epoch=boot-2');

    stopMissed();
    unlisten();
  });

  it('fails closed into onEventsMissed when an older backend never sends iris://sync', async () => {
    let missed = 0;
    const stopMissed = onEventsMissed(() => { missed += 1; });
    const unlisten = await listenEvent('iris://item', () => {});
    latest().emit('open');
    latest().emit(SYNC_EVENT, { epoch: 'boot-1', seq: 5, caughtUp: false }, 'boot-1:5');

    // Case 1: Timeout waiting for iris://sync against a silent legacy server.
    setVisibility('hidden');
    vi.setSystemTime(Date.now() + HIDDEN_RECONNECT_MS + 1_000);
    setVisibility('visible');
    latest().emit('open');
    expect(missed).toBe(0);
    vi.advanceTimersByTime(SYNC_TIMEOUT_MS);
    expect(missed).toBe(1);

    // Case 2: Legacy server emits `{}` heartbeat without epoch/seq while awaiting sync.
    latest().emit(SYNC_EVENT, { epoch: 'boot-1', seq: 5, caughtUp: false }, 'boot-1:5');
    setVisibility('hidden');
    vi.setSystemTime(Date.now() + HIDDEN_RECONNECT_MS + 1_000);
    setVisibility('visible');
    latest().emit('open');
    latest().emit(HEARTBEAT_EVENT, {});
    expect(missed).toBe(2);

    stopMissed();
    unlisten();
  });

  it('still reconnects when readyState is not OPEN or stream is older than STREAM_STALE_MS', async () => {
    const unlisten = await listenEvent('iris://item', () => {});
    latest().emit('open');
    latest().emit(SYNC_EVENT, { epoch: 'boot-1', seq: 1, caughtUp: false }, 'boot-1:1');

    // Socket received a heartbeat early in a long hide, then went dead past STREAM_STALE_MS.
    setVisibility('hidden');
    vi.setSystemTime(Date.now() + 2_000);
    latest().emit(HEARTBEAT_EVENT, { epoch: 'boot-1', seq: 1 });
    vi.setSystemTime(Date.now() + STREAM_STALE_MS + 1_000);
    setVisibility('visible');
    expect(FakeEventSource.instances).toHaveLength(2);

    // Non-OPEN readyState (e.g. CONNECTING=0) always reconnects on return.
    latest().emit('open');
    latest().emit(SYNC_EVENT, { epoch: 'boot-1', seq: 1, caughtUp: true }, 'boot-1:1');
    setVisibility('hidden');
    vi.setSystemTime(Date.now() + 6_000);
    latest().emit(HEARTBEAT_EVENT, { epoch: 'boot-1', seq: 1 });
    latest().readyState = 0;
    setVisibility('visible');
    expect(FakeEventSource.instances).toHaveLength(3);

    unlisten();
  });
});
