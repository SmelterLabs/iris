// @vitest-environment jsdom
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DelegationRoutingResponse, HostCapabilities, SessionSummary } from '../types';

const missedListeners = new Set<() => void>();

const rust = vi.hoisted(() => ({
  getHostCapabilities: vi.fn(),
  getModelVision: vi.fn(),
  getSentImageThumbnails: vi.fn(),
  listenUploadProgress: vi.fn(),
}));
const delegation = vi.hoisted(() => ({
  getDelegationRouting: vi.fn(),
  setDelegationBackend: vi.fn(),
}));
const ipc = vi.hoisted(() => ({
  getSessionMessages: vi.fn(),
  listAgentJobs: vi.fn(),
  listenCronChanged: vi.fn(),
  listBackgroundTasks: vi.fn(),
}));

vi.mock('../attachmentsIpc', async (orig) => ({ ...(await orig<object>()), ...rust }));
vi.mock('../delegationIpc', async (orig) => ({ ...(await orig<object>()), ...delegation }));
vi.mock('../ipc', () => ipc);
vi.mock('../transport', async (orig) => ({
  ...(await orig<object>()),
  onEventsMissed: (fn: () => void) => {
    missedListeners.add(fn);
    return () => missedListeners.delete(fn);
  },
}));

import ChatWorkspace from './ChatWorkspace.svelte';

const CAPS: HostCapabilities = {
  local: true,
  reachable: true,
  bridge: true,
  uploads: true,
  maxUploadBytes: 10_485_760,
  projectFiles: true,
  visionLookup: false,
  steerAttachments: true,
};

const ROUTING: DelegationRoutingResponse = {
  supported: true,
  configured: 'iris_models',
  blockedReason: null,
  backends: [{ name: 'iris_models', available: true }],
  modelMapOptions: [],
};

function makeSession(id: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    title: `Chat ${id}`,
    preview: `Preview ${id}`,
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'demo-app',
    projectInferred: false,
    cwd: '/workspace/demo-app',
    gitBranch: 'main',
    model: 'demo-model',
    provider: 'demo-provider',
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_100,
    messageCount: 2,
    source: 'api_server',
    ...over,
  };
}

let target: HTMLDivElement;
let mounted: Array<Record<string, unknown>> = [];

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    flushSync();
    await tick();
    await new Promise((r) => setTimeout(r, 0));
  }
  flushSync();
}

function renderWorkspace(initial: SessionSummary, over: Record<string, unknown> = {}) {
  const noop = vi.fn();
  const props = $state({
    session: initial,
    hostName: 'Local Host',
    activeRun: null as Record<string, unknown> | null,
    historyVersion: 0,
    draft: '',
    attachments: [],
    skills: [],
    loadingSkills: false,
    modelOptions: null,
    loadingModelOptions: false,
    favoriteModels: [],
    hosts: [],
    agents: [],
    projects: [],
    onSelectAgent: noop,
    onSelectFolder: noop,
    onDraftChange: noop,
    onAttachmentsPatch: noop,
    onSend: vi.fn(async () => {}),
    onSteer: noop,
    onStop: noop,
    onApprove: noop,
    onDismissRun: noop,
    onSelectModel: noop,
    onRefreshModels: noop,
    onToggleFavoriteModel: noop,
    onNewSession: noop,
    onForkSession: noop,
    onRenameSession: noop,
    onHistoryLoaded: vi.fn(),
    ...over,
  });
  mounted.push(mount(ChatWorkspace as never, { target, props: props as never }) as Record<string, unknown>);
  flushSync();
  return props;
}

const transcriptText = () => target.querySelector('[data-transcript-scroll]')?.textContent ?? '';

beforeEach(() => {
  missedListeners.clear();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  rust.getHostCapabilities.mockReset().mockResolvedValue(CAPS);
  rust.getModelVision.mockReset().mockResolvedValue(null);
  rust.getSentImageThumbnails.mockReset().mockResolvedValue([]);
  rust.listenUploadProgress.mockReset().mockResolvedValue(() => {});
  delegation.getDelegationRouting.mockReset().mockResolvedValue(ROUTING);
  delegation.setDelegationBackend.mockReset().mockResolvedValue(undefined);
  ipc.getSessionMessages.mockReset().mockImplementation(async (_aid: string, sid: string) => ({
    session_id: sid,
    data: [
      { id: 1, role: 'user', content: `Prompt in ${sid}` },
      { id: 2, role: 'assistant', content: `Answer in ${sid}` },
    ],
    forkRevision: 'gateway',
    pagination: { has_more: false, next_cursor: null },
  }));
  ipc.listAgentJobs.mockReset().mockResolvedValue([]);
  ipc.listenCronChanged.mockReset().mockResolvedValue(() => {});
  ipc.listBackgroundTasks.mockReset().mockResolvedValue({ supported: true, tasks: [], sources: [], truncated: false });
  target = document.createElement('div');
  document.body.appendChild(target);
});

afterEach(() => {
  for (const component of mounted) void unmount(component);
  mounted = [];
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('ChatWorkspace transcript cache and agent-scoped RPC deduplication', () => {
  it('reuses cached transcripts and agent-scoped RPCs across rapid same-agent A <-> B switches', async () => {
    const sessA = makeSession('sess-a');
    const sessB = makeSession('sess-b');
    const props = renderWorkspace(sessA);
    await settle();
    expect(transcriptText()).toContain('Answer in sess-a');

    for (const next of [sessB, sessA, sessB, sessA, sessB]) {
      props.session = { ...next };
      await settle();
      expect(transcriptText()).toContain(`Answer in ${next.id}`);
    }

    // Hold the win by call counts: 6 views across 2 chats -> 2 transcript fetches, 1 caps, 1 routing, 1 jobs.
    expect(ipc.getSessionMessages).toHaveBeenCalledTimes(2);
    expect(rust.getHostCapabilities).toHaveBeenCalledTimes(1);
    expect(delegation.getDelegationRouting).toHaveBeenCalledTimes(1);
    expect(ipc.listAgentJobs).toHaveBeenCalledTimes(1);
  });

  it('fetches fresh messages when a background chat fingerprint changes', async () => {
    const sessA = makeSession('sess-a');
    const sessB = makeSession('sess-b');
    const props = renderWorkspace(sessA);
    await settle();
    props.session = { ...sessB };
    await settle();
    props.session = { ...sessA };
    await settle();
    expect(ipc.getSessionMessages).toHaveBeenCalledTimes(2);

    // Chat B receives a new message while user is viewing Chat A.
    ipc.getSessionMessages.mockResolvedValueOnce({
      session_id: 'sess-b',
      data: [
        { id: 1, role: 'user', content: 'Prompt in sess-b' },
        { id: 3, role: 'assistant', content: 'Brand new reply in sess-b' },
      ],
      pagination: { has_more: false, next_cursor: null },
    });
    props.session = makeSession('sess-b', { messageCount: 3, updatedAt: 1_700_000_250, preview: 'Brand new reply' });
    await settle();

    expect(ipc.getSessionMessages).toHaveBeenCalledTimes(3);
    expect(transcriptText()).toContain('Brand new reply in sess-b');
  });

  it('invalidates transcript and agent caches on reconnect (onEventsMissed) and visibility return', async () => {
    const sessA = makeSession('sess-a');
    const sessB = makeSession('sess-b');
    const props = renderWorkspace(sessA);
    await settle();
    props.session = { ...sessB };
    await settle();
    expect(ipc.getSessionMessages).toHaveBeenCalledTimes(2);
    expect(rust.getHostCapabilities).toHaveBeenCalledTimes(1);
    expect(delegation.getDelegationRouting).toHaveBeenCalledTimes(1);

    // Reconnect invalidates both transcript cache and agent-scoped metadata caches.
    for (const fn of missedListeners) fn();
    await settle();
    expect(rust.getHostCapabilities).toHaveBeenCalledTimes(2);
    expect(delegation.getDelegationRouting).toHaveBeenCalledTimes(2);
    expect(ipc.listAgentJobs).toHaveBeenCalledTimes(2);

    props.session = { ...sessA };
    await settle();
    expect(ipc.getSessionMessages).toHaveBeenCalledTimes(3);

    // Returning from a backgrounded tab clears transcript cache.
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    props.session = { ...sessB };
    await settle();
    expect(ipc.getSessionMessages).toHaveBeenCalledTimes(4);
  });

  it('never serves stale cache for a running session or after sending a message', async () => {
    const sessA = makeSession('sess-a');
    const sessB = makeSession('sess-b');
    const props = renderWorkspace(sessA);
    await settle();
    props.session = { ...sessB };
    await settle();
    expect(ipc.getSessionMessages).toHaveBeenCalledTimes(2);

    // Switching back to Chat A while Chat A is running MUST bypass cache.
    props.session = makeSession('sess-a', { status: 'running' });
    await settle();
    expect(ipc.getSessionMessages).toHaveBeenCalledTimes(3);

    // Once idle again (reloaded after turn end) and cached, sending a message purges Chat A from cache.
    props.session = { ...sessA };
    props.historyVersion = 1;
    await settle();
    expect(ipc.getSessionMessages).toHaveBeenCalledTimes(4);
    props.draft = 'Follow up';
    flushSync();
    target.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();
    props.session = { ...sessB };
    props.historyVersion = 0;
    await settle();
    // Chat B still hits its cache entry (still 4 calls).
    expect(ipc.getSessionMessages).toHaveBeenCalledTimes(4);
    props.session = { ...sessA };
    props.historyVersion = 1;
    await settle();
    // Chat A was purged on send, so switching back must fetch fresh (5 calls).
    expect(ipc.getSessionMessages).toHaveBeenCalledTimes(5);
  });

  it('refreshes agent-scoped RPCs when switching to another agent', async () => {
    const props = renderWorkspace(makeSession('sess-a', { agentId: 'agent-alpha' }));
    await settle();
    expect(rust.getHostCapabilities).toHaveBeenCalledTimes(1);
    expect(delegation.getDelegationRouting).toHaveBeenCalledTimes(1);
    expect(ipc.listAgentJobs).toHaveBeenCalledTimes(1);

    props.session = makeSession('sess-b', { agentId: 'agent-beta', agentName: 'Beta' });
    await settle();
    expect(rust.getHostCapabilities).toHaveBeenCalledTimes(2);
    expect(rust.getHostCapabilities).toHaveBeenLastCalledWith('agent-beta');
    expect(delegation.getDelegationRouting).toHaveBeenCalledTimes(2);
    expect(delegation.getDelegationRouting).toHaveBeenLastCalledWith('agent-beta');
    expect(ipc.listAgentJobs).toHaveBeenCalledTimes(2);
    expect(ipc.listAgentJobs).toHaveBeenLastCalledWith('agent-beta');
  });

  it('preserves loaded older history pages when bouncing away and back', async () => {
    ipc.getSessionMessages
      .mockResolvedValueOnce({
        session_id: 'sess-a',
        data: [{ id: 10, role: 'user', content: 'Latest page A' }],
        pagination: { has_more: true, next_cursor: 'cur-1' },
      })
      .mockResolvedValueOnce({
        session_id: 'sess-a',
        data: [{ id: 5, role: 'user', content: 'Earlier page A' }],
        pagination: { has_more: false, next_cursor: null },
      })
      .mockResolvedValueOnce({
        session_id: 'sess-b',
        data: [{ id: 1, role: 'user', content: 'Only page B' }],
        pagination: { has_more: false, next_cursor: null },
      });

    const sessA = makeSession('sess-a');
    const sessB = makeSession('sess-b');
    const props = renderWorkspace(sessA);
    await settle();
    const loadBtn = target.querySelector<HTMLButtonElement>('[data-older-history-bar] button');
    expect(loadBtn).not.toBeNull();
    loadBtn!.click();
    await settle();
    expect(transcriptText()).toContain('Earlier page A');

    // Bounce A -> B -> A: earlier page stays intact with 0 extra fetches.
    props.session = { ...sessB };
    await settle();
    props.session = { ...sessA };
    await settle();
    expect(transcriptText()).toContain('Earlier page A');
    expect(transcriptText()).toContain('Latest page A');
    expect(ipc.getSessionMessages).toHaveBeenCalledTimes(3);
  });

  it('evicts the oldest sessions once the 10-session LRU cap is exceeded', async () => {
    const props = renderWorkspace(makeSession('sess-0'));
    await settle();
    for (let i = 1; i < 12; i += 1) {
      props.session = makeSession(`sess-${i}`);
      await settle();
    }
    expect(ipc.getSessionMessages).toHaveBeenCalledTimes(12);

    // Recent sess-10 hits cache (no fetch).
    props.session = makeSession('sess-10');
    await settle();
    expect(ipc.getSessionMessages).toHaveBeenCalledTimes(12);

    // Oldest sess-0 was evicted (must fetch again).
    props.session = makeSession('sess-0');
    await settle();
    expect(ipc.getSessionMessages).toHaveBeenCalledTimes(13);
  });
});
