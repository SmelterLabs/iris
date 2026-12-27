// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EVENTS_MISSED_EVENT,
  HEARTBEAT_EVENT,
  HIDDEN_RECONNECT_MS,
  ONLINE_DEBOUNCE_MS,
  STREAM_STALE_MS,
  _resetWebEventSourceForTest,
  listenEvent,
  onEventsMissed,
} from './transport';

class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];
  readyState = FakeEventSource.CONNECTING;
  closed = false;
  listeners = new Map<string, Array<(ev: Event) => void>>();

  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (ev: Event) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }

  emit(type: string, data: unknown = null) {
    if (type === 'open') this.readyState = FakeEventSource.OPEN;
    const ev = { data: JSON.stringify(data) } as unknown as Event;
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  close() {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }
}

function setVisibility(state: 'hidden' | 'visible') {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

const latest = () => FakeEventSource.instances[FakeEventSource.instances.length - 1];

describe('the web event stream on a device that freezes pages', () => {
  const originalEventSource = globalThis.EventSource;
  const originalFetch = globalThis.fetch;
  let reconnects = 0;
  let received: unknown[] = [];

  beforeEach(async () => {
    vi.useFakeTimers();
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
    // The page is served by iris-web: its health route answers.
    globalThis.fetch = vi.fn(
      async () => new Response('{"status":"ok","mode":"web"}', { status: 200 }),
    ) as typeof fetch;
    reconnects = 0;
    received = [];
    setVisibility('visible');
    onEventsMissed(() => {
      reconnects += 1;
    });
    await listenEvent('iris://run-event', (ev) => received.push(ev.payload));
    latest().emit('open');
  });

  afterEach(() => {
    _resetWebEventSourceForTest();
    FakeEventSource.instances = [];
    globalThis.EventSource = originalEventSource;
    globalThis.fetch = originalFetch;
    setVisibility('visible');
    vi.useRealTimers();
  });

  it('replaces the stream after the page was in the background, and says so once it is open', () => {
    const first = latest();
    setVisibility('hidden');
    vi.setSystemTime(Date.now() + HIDDEN_RECONNECT_MS + 1000);
    // The old stream raises nothing: it just never delivers again.
    setVisibility('visible');

    expect(first.closed).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(reconnects).toBe(0);
    latest().emit('open');
    expect(reconnects).toBe(1);

    // Listeners moved to the new stream.
    latest().emit('iris://run-event', { runId: 'r1' });
    expect(received).toEqual([{ runId: 'r1' }]);
  });

  it('says so at the place of the gap when the server dropped events', () => {
    const stop = onEventsMissed(() => received.push('missed'));
    latest().emit('iris://run-event', 1);
    latest().emit(EVENTS_MISSED_EVENT, {});
    latest().emit('iris://run-event', 9);
    expect(received).toEqual([1, 'missed', 9]);
    expect(FakeEventSource.instances).toHaveLength(1);
    stop();
  });

  it('keeps the stream through a glance away', () => {
    setVisibility('hidden');
    vi.setSystemTime(Date.now() + 1000);
    setVisibility('visible');
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(reconnects).toBe(0);
  });

  it('replaces a stream that went silent while the page stayed on screen', () => {
    // Heartbeats keep it alive.
    for (let i = 0; i < 6; i += 1) {
      vi.advanceTimersByTime(10_000);
      latest().emit(HEARTBEAT_EVENT, {});
    }
    expect(FakeEventSource.instances).toHaveLength(1);

    vi.advanceTimersByTime(STREAM_STALE_MS + 10_000);
    expect(FakeEventSource.instances).toHaveLength(2);
    latest().emit('open');
    expect(reconnects).toBe(1);
  });

  it('does not act for a hidden page', () => {
    setVisibility('hidden');
    vi.advanceTimersByTime(STREAM_STALE_MS * 3);
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('replaces the stream when the network comes back after going offline', () => {
    window.dispatchEvent(new Event('offline'));
    window.dispatchEvent(new Event('online'));
    expect(FakeEventSource.instances).toHaveLength(1);
    vi.advanceTimersByTime(ONLINE_DEBOUNCE_MS);
    expect(FakeEventSource.instances).toHaveLength(2);
    latest().emit('open');
    expect(reconnects).toBe(1);
  });

  it('replaces the stream when a frozen page is resumed with a stale stream', () => {
    vi.setSystemTime(Date.now() + STREAM_STALE_MS + 1000);
    document.dispatchEvent(new Event('resume'));
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it('stops watching once nothing listens', async () => {
    _resetWebEventSourceForTest();
    FakeEventSource.instances = [];
    vi.advanceTimersByTime(STREAM_STALE_MS * 3);
    window.dispatchEvent(new Event('online'));
    expect(FakeEventSource.instances).toHaveLength(0);
  });
});
