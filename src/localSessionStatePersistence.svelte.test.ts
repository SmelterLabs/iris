// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import { applyLocalStatePatch, writeExistingSessionDraft } from './lib/drafts';
import * as ipc from './lib/ipc';
import { onEventsMissed } from './lib/transport';
import type { LocalSessionState, SessionSummary, TitleRecords } from './lib/types';

vi.mock('./lib/transport', { spy: true });
vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/attachmentsIpc', { spy: true });

let app: ReturnType<typeof mount> | null = null;
let saved: LocalSessionState | undefined;
let sessions: SessionSummary[];

function isLocalSessionStateObject(value: unknown): boolean {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      'pendingSessions' in value &&
      'titleRecords' in value,
  );
}

function buildSettledTitles(count: number): TitleRecords {
  const out: TitleRecords = {};
  for (let i = 0; i < count; i += 1) {
    out[`local-root:sess-${i}`] = {
      phase: 'settled',
      title: `Settled session title ${i}`,
    };
  }
  return out;
}

function buildSessions(count: number): SessionSummary[] {
  const list: SessionSummary[] = [];
  for (let i = 0; i < count; i += 1) {
    list.push({
      id: `sess-${i}`,
      hostId: 'local',
      agentId: 'local-root',
      agentName: 'Primary',
      agentColor: '#6366f1',
      title: `Settled session title ${i}`,
      titleOrigin: 'gateway',
      titleSource: 'llm',
      preview: 'Saved preview text',
      projectName: 'Demo',
      cwd: null,
      gitBranch: null,
      model: null,
      provider: null,
      status: 'idle',
      pinned: i === 0,
      archived: false,
      createdAt: 100 + i,
      updatedAt: 100 + i,
      messageCount: 2,
      source: 'api_server',
    });
  }
  return list;
}

async function drain(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flushSync();
}

function clickButtonContaining(text: string) {
  const btn = Array.from(document.querySelectorAll('button')).find((b) =>
    b.textContent?.includes(text),
  );
  expect(btn, `Expected button containing ${JSON.stringify(text)}`).toBeTruthy();
  btn!.click();
  flushSync();
}

function typeIntoComposer(text: string) {
  const input = document.querySelector('textarea')!;
  expect(input).toBeTruthy();
  let val = input.value;
  for (const ch of text) {
    val += ch;
    input.value = val;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
  }
}

async function mountAndOpenExisting() {
  app = mount(App, { target: document.body });
  await drain(0);
  clickButtonContaining('Settled session title 0');
  // Let the initial post-restore persistence check settle before measuring.
  await drain(350);
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  // 100 listed sessions (>= SESSION_PAGE_LIMIT) keeps all 200 settled titles unpruned.
  sessions = buildSessions(100);
  saved = {
    version: 1,
    pendingSessions: [],
    orphanedSessions: [],
    leftoverCleanupAgents: ['local-root'],
    titleRecords: buildSettledTitles(200),
  };
  vi.mocked(onEventsMissed).mockImplementation(() => () => {});
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listenRunEvents).mockImplementation(async () => () => {});
  vi.mocked(ipc.loadLocalSessionState).mockImplementation(async () =>
    saved ? JSON.parse(JSON.stringify(saved)) : null,
  );
  vi.mocked(ipc.saveLocalSessionState).mockImplementation(async (state) => {
    saved = state;
  });
  vi.mocked(ipc.patchLocalSessionState).mockImplementation(async (patch) => {
    saved = applyLocalStatePatch(saved, patch);
    return saved.revision ?? 1;
  });
  vi.mocked(ipc.listAllSessions).mockImplementation(async () => ({
    sessions: sessions.map((s) => ({ ...s })),
    errors: [],
  }));
  vi.mocked(ipc.getSession).mockImplementation(async (_, id) => ({
    ...(sessions.find((s) => s.id === id) ?? sessions[0]),
  }));
  vi.mocked(ipc.getSessionMessages).mockResolvedValue([
    { id: 1, role: 'user', content: 'hello' },
    { id: 2, role: 'assistant', content: 'hi' },
  ]);
  vi.mocked(ipc.getTitleCapabilities).mockResolvedValue({
    available: true,
    bridgeAvailable: true,
    nativeEnabled: false,
    nativeModel: false,
  });
  vi.mocked(ipc.patchSession).mockImplementation(async (_, id, patch) => {
    const idx = sessions.findIndex((s) => s.id === id);
    sessions[idx] = {
      ...sessions[idx],
      title: patch.title ?? sessions[idx].title,
      titleOrigin: 'gateway',
      titleSource: 'user',
    };
    return { ...sessions[idx] };
  });
});

afterEach(async () => {
  if (app) {
    await unmount(app);
    app = null;
  }
  document.body.innerHTML = '';
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('does zero localSessionState serializations or saves when typing in an existing chat', async () => {
  await mountAndOpenExisting();
  vi.mocked(ipc.patchLocalSessionState).mockClear();

  const stringifySpy = vi.spyOn(JSON, 'stringify');
  const parseSpy = vi.spyOn(JSON, 'parse');

  typeIntoComposer('typing twenty-five chars!');
  await drain(400);

  const localStateStringifies = stringifySpy.mock.calls.filter(([v]) =>
    isLocalSessionStateObject(v),
  );
  const localStateParses = parseSpy.mock.results.filter(
    (r) => r.type === 'return' && isLocalSessionStateObject(r.value),
  );

  expect(localStateStringifies).toHaveLength(0);
  expect(localStateParses).toHaveLength(0);
  expect(ipc.patchLocalSessionState).not.toHaveBeenCalled();
});

it('does zero localSessionState serializations when typing in an existing chat while a pending draft exists', async () => {
  await mountAndOpenExisting();
  // Open a pending session and type a draft so pendingSessions.length === 1.
  clickButtonContaining('+ New');
  await drain(0);
  typeIntoComposer('keep pending');
  await drain(350);
  expect(saved?.pendingSessions).toHaveLength(1);

  // Switch back to existing chat sess-0 (pending draft stays in sidebar).
  clickButtonContaining('Settled session title 0');
  await drain(350);
  vi.mocked(ipc.patchLocalSessionState).mockClear();

  const stringifySpy = vi.spyOn(JSON, 'stringify');
  typeIntoComposer('still zero local state work!');
  await drain(400);

  const localStateStringifies = stringifySpy.mock.calls.filter(([v]) =>
    isLocalSessionStateObject(v),
  );
  expect(localStateStringifies).toHaveLength(0);
  expect(ipc.patchLocalSessionState).not.toHaveBeenCalled();
  // Existing pending draft remains intact.
  expect(saved?.pendingSessions[0]?.draft).toBe('keep pending');
});

it('debounces key-level patches until flush when typing in a pending session and avoids full-state serialization', async () => {
  await mountAndOpenExisting();
  clickButtonContaining('+ New');
  await drain(350);
  vi.mocked(ipc.patchLocalSessionState).mockClear();

  const stringifySpy = vi.spyOn(JSON, 'stringify');
  const parseSpy = vi.spyOn(JSON, 'parse');

  typeIntoComposer('draft-across-25-keystroke');

  // Before the 250ms debounce fires: zero serializations and zero patches.
  const duringStringifies = stringifySpy.mock.calls.filter(([v]) =>
    isLocalSessionStateObject(v),
  );
  expect(duringStringifies).toHaveLength(0);
  expect(ipc.patchLocalSessionState).not.toHaveBeenCalled();

  // After debounce fires: 0 full-state serializations, 0 JSON.parse round-trips, 1 key-level patch.
  await drain(300);
  const afterStringifies = stringifySpy.mock.calls.filter(([v]) =>
    isLocalSessionStateObject(v),
  );
  const afterParses = parseSpy.mock.results.filter(
    (r) => r.type === 'return' && isLocalSessionStateObject(r.value),
  );
  expect(afterStringifies).toHaveLength(0);
  expect(afterParses).toHaveLength(0);
  expect(ipc.patchLocalSessionState).toHaveBeenCalledTimes(1);
  const sentPatch = vi.mocked(ipc.patchLocalSessionState).mock.calls[0][0];
  expect(sentPatch.upsertPendingSessions).toHaveLength(1);
  expect(sentPatch.upsertTitleRecords).toBeUndefined();
  expect(saved?.pendingSessions).toHaveLength(1);
  expect(saved?.pendingSessions[0].draft).toBe('draft-across-25-keystroke');
  expect(Object.keys(saved?.titleRecords ?? {})).toHaveLength(200);
  // Persisted payload is a plain snapshot (safe for structuredClone).
  expect(() => structuredClone(saved)).not.toThrow();
});

it('persists a title update made during typing once and does not re-patch on later keystrokes', async () => {
  await mountAndOpenExisting();
  vi.mocked(ipc.patchLocalSessionState).mockClear();

  const stringifySpy = vi.spyOn(JSON, 'stringify');
  const input = document.querySelector('textarea')!;
  input.value = '/title Renamed mid-typing';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await drain(0);
  typeIntoComposer('follow-up keystrokes');
  await drain(350);

  const localStateStringifies = stringifySpy.mock.calls.filter(([v]) =>
    isLocalSessionStateObject(v),
  );
  expect(localStateStringifies).toHaveLength(0);
  expect(ipc.patchLocalSessionState).toHaveBeenCalledTimes(1);
  expect(saved?.titleRecords?.['local-root:sess-0']).toEqual({
    phase: 'settled',
    title: 'Renamed mid-typing',
  });
});

it('flushes an unsent pending draft synchronously on beforeunload before the debounce fires', async () => {
  await mountAndOpenExisting();
  clickButtonContaining('+ New');
  await drain(350);
  vi.mocked(ipc.patchLocalSessionState).mockClear();

  typeIntoComposer('flush-on-beforeunload');
  expect(ipc.patchLocalSessionState).not.toHaveBeenCalled();

  window.dispatchEvent(new Event('beforeunload'));
  await drain(0);

  expect(ipc.patchLocalSessionState).toHaveBeenCalledTimes(1);
  expect(saved?.pendingSessions[0]?.draft).toBe('flush-on-beforeunload');
});

it('flushes an unsent pending draft on unmount before the debounce fires', async () => {
  await mountAndOpenExisting();
  clickButtonContaining('+ New');
  await drain(350);
  vi.mocked(ipc.patchLocalSessionState).mockClear();

  typeIntoComposer('flush-on-unmount');
  expect(ipc.patchLocalSessionState).not.toHaveBeenCalled();

  await unmount(app!);
  app = null;
  await drain(0);

  expect(ipc.patchLocalSessionState).toHaveBeenCalledTimes(1);
  expect(saved?.pendingSessions[0]?.draft).toBe('flush-on-unmount');
});

it('surfaces a warning banner and retries saving after a transient patchLocalSessionState failure', async () => {
  await mountAndOpenExisting();
  clickButtonContaining('+ New');
  await drain(350);
  vi.mocked(ipc.patchLocalSessionState).mockClear();

  vi.mocked(ipc.patchLocalSessionState)
    .mockRejectedValueOnce(new Error('disk busy'))
    .mockImplementation(async (patch) => {
      saved = applyLocalStatePatch(saved, patch);
      return saved.revision ?? 1;
    });

  typeIntoComposer('first-try');
  await drain(300);
  expect(ipc.patchLocalSessionState).toHaveBeenCalledTimes(1);
  expect(saved?.pendingSessions).toHaveLength(0);
  expect(document.querySelector('[data-local-state-save-error]')?.textContent).toContain('disk busy');

  // Even without another edit, beforeunload retries the queued patch and clears the warning.
  window.dispatchEvent(new Event('beforeunload'));
  await drain(0);
  expect(ipc.patchLocalSessionState).toHaveBeenCalledTimes(2);
  expect(saved?.pendingSessions[0]?.draft).toBe('first-try');
  expect(document.querySelector('[data-local-state-save-error]')).toBeNull();
});

it('prunes removed-agent entries from session-state.json and localStorage on startup via a removal-only patch', async () => {
  saved = {
    version: 1,
    pendingSessions: [
      {
        id: 'pending-stale',
        agentId: 'removed-agent',
        request: {},
        createdAt: 10,
        draft: 'orphaned draft',
        pinned: false,
      },
    ],
    orphanedSessions: [{ agentId: 'removed-agent', sessionId: 'old-orphan' }],
    leftoverCleanupAgents: ['local-root'],
    titleRecords: {
      'local-root:sess-0': { phase: 'settled', title: 'Settled session title 0' },
      'removed-agent:old-chat': { phase: 'settled', title: 'Old removed chat' },
    },
  };
  writeExistingSessionDraft('removed-agent:old-chat', 'stale local draft', 10);
  writeExistingSessionDraft('local-root:sess-0', 'active local draft', 10);

  await mountAndOpenExisting();

  expect(saved?.pendingSessions).toEqual([]);
  expect(saved?.orphanedSessions).toEqual([]);
  expect(saved?.titleRecords).toEqual({
    'local-root:sess-0': { phase: 'settled', title: 'Settled session title 0' },
  });
  expect(localStorage.getItem('iris.sessionDraft:removed-agent:old-chat')).toBeNull();
  expect(localStorage.getItem('iris.sessionDraft:local-root:sess-0')).not.toBeNull();
});
