// @vitest-environment jsdom
/** Seen-marker updates send only the changed/removed keys, never the entire map. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import * as ipc from './lib/ipc';
import { onEventsMissed } from './lib/transport';
import type { SeenMarkers, SessionSummary } from './lib/types';

vi.mock('./lib/transport', { spy: true });
vi.mock('./lib/ipc', { spy: true });

function makeSession(id: string, title: string, messageCount: number, updatedAt: number): SessionSummary {
  return {
    id,
    title,
    hostId: 'local',
    agentId: 'local-root',
    agentName: 'Primary',
    agentColor: '#6366f1',
    projectName: 'Demo',
    cwd: null,
    gitBranch: null,
    model: null,
    provider: null,
    preview: '',
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: updatedAt - 100,
    updatedAt,
    messageCount,
    source: 'api_server',
  };
}

function makeLargeSeenMap(count: number): SeenMarkers {
  const map: SeenMarkers = {};
  for (let i = 0; i < count; i += 1) {
    map[`local-root:hist-${String(i).padStart(5, '0')}`] = { updatedAt: 1_700_000_000 - i, messageCount: 4 };
  }
  map['local-root:unread-1'] = { updatedAt: 1_700_000_000, messageCount: 2 };
  map['local-root:read-1'] = { updatedAt: 1_700_000_000, messageCount: 4 };
  return map;
}

let app: ReturnType<typeof mount> | null = null;
let missed: () => void;

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flushSync();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  const sessions = [
    makeSession('unread-1', 'Unread Chat', 6, 1_700_000_500),
    makeSession('read-1', 'Read Chat', 4, 1_700_000_000),
  ];
  vi.mocked(ipc.getSessionSeen).mockResolvedValue(makeLargeSeenMap(1000));
  vi.mocked(ipc.patchSessionSeen).mockResolvedValue(undefined);
  vi.mocked(ipc.saveSessionSeen).mockResolvedValue(undefined);
  // Pad list length to 100 so pruneSeenFor treats the agent as paged and keeps historical markers.
  const padded = [
    ...sessions,
    ...Array.from({ length: 98 }, (_, i) =>
      makeSession(`hist-${String(i).padStart(5, '0')}`, `Hist ${i}`, 4, 1_700_000_000 - i),
    ),
  ];
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions: padded, errors: [] });
  vi.mocked(ipc.getSession).mockResolvedValue(sessions[0]);
  vi.mocked(ipc.getSessionMessages).mockResolvedValue([{ id: 1, role: 'assistant', content: 'Hi' }]);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listenRunEvents).mockResolvedValue(() => {});
  vi.mocked(ipc.listAnnouncedTurns).mockResolvedValue([]);
  const listeners = new Set<() => void>();
  vi.mocked(onEventsMissed).mockImplementation((fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  });
  missed = () => listeners.forEach((fn) => fn());
});

afterEach(async () => {
  if (app) {
    await unmount(app);
    app = null;
  }
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('uploads only the single changed key when opening an unread chat with 1,000 stored markers', async () => {
  app = mount(App, { target: document.body });
  await settle(600);
  vi.mocked(ipc.patchSessionSeen).mockClear();
  vi.mocked(ipc.saveSessionSeen).mockClear();

  const rows = [...document.querySelectorAll<HTMLElement>('aside button span.truncate.block')];
  rows.find((row) => row.textContent?.trim() === 'Unread Chat')!.click();
  await settle(500);

  expect(ipc.saveSessionSeen).not.toHaveBeenCalled();
  expect(ipc.patchSessionSeen).toHaveBeenCalledTimes(1);
  const patch = vi.mocked(ipc.patchSessionSeen).mock.calls[0][0];
  expect(patch).toEqual({
    upsert: { 'local-root:unread-1': { updatedAt: 1_700_000_500, messageCount: 6 } },
  });
  // Win invariant by byte count: tiny single-key delta instead of ~72 KB full map.
  expect(JSON.stringify(patch).length).toBeLessThan(200);
});

it('retries a failed delta patch once the connection recovers', async () => {
  vi.mocked(ipc.patchSessionSeen)
    .mockRejectedValueOnce(new Error('network dropped'))
    .mockResolvedValue(undefined);
  app = mount(App, { target: document.body });
  await settle(600);
  vi.mocked(ipc.patchSessionSeen).mockClear();

  const rows = [...document.querySelectorAll<HTMLElement>('aside button span.truncate.block')];
  rows.find((row) => row.textContent?.trim() === 'Unread Chat')!.click();
  await settle(500);
  expect(ipc.patchSessionSeen).toHaveBeenCalledTimes(1);

  // Connection recovers: onEventsMissed triggers an immediate retry of the unsent key.
  missed();
  await settle(50);
  expect(ipc.patchSessionSeen).toHaveBeenCalledTimes(2);
  expect(vi.mocked(ipc.patchSessionSeen).mock.calls[1][0]).toEqual({
    upsert: { 'local-root:unread-1': { updatedAt: 1_700_000_500, messageCount: 6 } },
  });
});
