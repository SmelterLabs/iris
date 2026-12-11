// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  _resetWebEventSourceForTest,
  onEventStreamReconnected,
  hasBackendRuntime,
  invokeCommand,
  isTauriRuntime,
  isWebBackendRuntime,
  listenEvent,
} from './transport';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  url: string;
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

  emit(type: string, data: unknown) {
    const ev = { data: JSON.stringify(data) } as unknown as Event;
    for (const fn of this.listeners.get(type) ?? []) {
      fn(ev);
    }
  }

  close() {
    this.closed = true;
  }
}

describe('transport (web backend mode)', () => {
  const originalEventSource = globalThis.EventSource;
  const originalFetch = globalThis.fetch;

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

  it('reports the event stream coming back after a drop, not its first connection', async () => {
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    let reconnects = 0;
    const stop = onEventStreamReconnected(() => {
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
