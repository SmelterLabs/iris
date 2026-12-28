// @vitest-environment jsdom
/**
 * What the open chat asks the backend while a reply streams. Every streamed piece replaces the
 * session and run objects, so these tests count requests over many pieces: the count must not
 * grow with the length of the reply.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chipFromStaged } from '../attachments';
import type { ChangesApi } from '../changesIpc';
import type { RightRailContext, SessionHistoryFiles } from '../rightRailTabs';
import { createInitialRunState } from '../runs';
import type { ActiveRunState, HostCapabilities, RunToolCall, SessionSummary } from '../types';
import ChangesTab from './ChangesTab.svelte';
import ChatWorkspace from './ChatWorkspace.svelte';
import EnvironmentTab from './EnvironmentTab.svelte';

const rust = vi.hoisted(() => ({
  getHostCapabilities: vi.fn(),
  getModelVision: vi.fn(),
  getSentImageThumbnails: vi.fn(),
  listenUploadProgress: vi.fn(),
  searchProjectFiles: vi.fn(),
}));
vi.mock('../attachmentsIpc', async (importOriginal) => ({ ...(await importOriginal<object>()), ...rust }));
const ipc = vi.hoisted(() => ({
  getSessionMessages: vi.fn(),
  listAgentJobs: vi.fn(),
  listBackgroundTasks: vi.fn(),
  listenCronChanged: vi.fn(),
}));
vi.mock('../ipc', () => ipc);
const delegation = vi.hoisted(() => ({ getDelegationRouting: vi.fn(), setDelegationBackend: vi.fn() }));
vi.mock('../delegationIpc', () => delegation);

const PIECES = 200;

const SESSION: SessionSummary = {
  id: 'session-1',
  title: 'Demo session',
  preview: '',
  hostId: 'host-local',
  agentId: 'agent-alpha',
  agentName: 'Alpha',
  agentColor: '#6366f1',
  projectName: 'demo-app',
  cwd: '/workspace/demo-app',
  gitBranch: null,
  model: 'alpha-text',
  provider: 'provider-alpha',
  status: 'idle',
  pinned: false,
  archived: false,
  createdAt: 1,
  updatedAt: 1,
  messageCount: 2,
  source: 'api_server',
};
const CAPS: HostCapabilities = {
  local: true,
  reachable: true,
  bridge: true,
  uploads: true,
  maxUploadBytes: null,
  projectFiles: true,
  visionLookup: true,
  steerAttachments: true,
};

const run = (patch: Partial<ActiveRunState> = {}): ActiveRunState => ({
  ...createInitialRunState({ runId: 'run-1', agentId: 'agent-alpha', sessionId: 'session-1', userText: 'Go on' }),
  status: 'running',
  ...patch,
});
const tool = (status: RunToolCall['status']): RunToolCall => ({
  id: 'call-1', tool: 'terminal', preview: 'pnpm test', status, startedAt: 1,
});

let mounted: Array<Record<string, unknown>> = [];

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flushSync();
}

/** Stream `PIECES` pieces into the props, 25 ms apart, each with new session and run objects. */
async function stream(set: (session: SessionSummary, run: ActiveRunState) => void, session = SESSION) {
  for (let i = 1; i <= PIECES; i += 1) {
    set({ ...session, status: 'running', updatedAt: 1 + Math.floor(i / 40) }, run({ content: 'word '.repeat(i) }));
    flushSync();
    await settle(25);
  }
}

async function openChat(over: Record<string, unknown> = {}) {
  const noop = vi.fn();
  const props = $state({
    session: SESSION,
    activeRun: null as ActiveRunState | null,
    hostName: 'Local Host',
    historyVersion: 0,
    showTimestamps: false,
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
    onSend: noop,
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
    ...over,
  });
  mounted.push(mount(ChatWorkspace as never, { target: document.body, props: props as never }));
  await settle();
  return props;
}

const chatReads = () => ({
  capabilities: rust.getHostCapabilities.mock.calls.length,
  routing: delegation.getDelegationRouting.mock.calls.length,
  jobs: ipc.listAgentJobs.mock.calls.length,
});

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  for (const fn of [...Object.values(rust), ...Object.values(ipc), ...Object.values(delegation)]) fn.mockReset();
  ipc.getSessionMessages.mockResolvedValue({ data: [{ id: 1, role: 'user', content: 'Hello', timestamp: 1 }] });
  ipc.listAgentJobs.mockResolvedValue([]);
  ipc.listBackgroundTasks.mockResolvedValue({ supported: true, tasks: [], truncated: false, sources: [] });
  ipc.listenCronChanged.mockResolvedValue(() => {});
  delegation.getDelegationRouting.mockResolvedValue(null);
  rust.getHostCapabilities.mockResolvedValue(CAPS);
  rust.getModelVision.mockResolvedValue(true);
  rust.getSentImageThumbnails.mockResolvedValue([]);
  rust.listenUploadProgress.mockResolvedValue(() => {});
  rust.searchProjectFiles.mockResolvedValue({ status: 'ok', entries: [], message: null });
});

afterEach(() => {
  for (const component of mounted) void unmount(component);
  mounted = [];
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('the open chat', () => {
  it('asks nothing for a streamed piece, and once more when the turn is over', async () => {
    const props = await openChat();
    const before = chatReads();
    await stream((session, activeRun) => Object.assign(props, { session, activeRun }));
    const during = chatReads();
    // The start of the turn may ask once; the 200 pieces may not.
    expect(during.capabilities - before.capabilities).toBeLessThanOrEqual(1);
    expect(during.routing - before.routing).toBeLessThanOrEqual(1);
    expect(during.jobs).toBe(before.jobs);
    expect(ipc.getSessionMessages).toHaveBeenCalledTimes(1);

    Object.assign(props, { session: { ...SESSION, updatedAt: 9 }, activeRun: run({ status: 'completed' }) });
    await settle();
    // Host capabilities and delegation routing stay cached per agent across turns; jobs refresh.
    expect(chatReads()).toEqual({
      capabilities: during.capabilities,
      routing: during.routing,
      jobs: during.jobs + 1,
    });
  });

  it('asks again for another chat of the same agent, and for another agent, also during a turn', async () => {
    const props = await openChat({ session: { ...SESSION, status: 'running' }, activeRun: run() });
    const first = chatReads();
    Object.assign(props, {
      session: { ...SESSION, id: 'session-2', status: 'running' },
      activeRun: run({ runId: 'run-2', sessionId: 'session-2' }),
    });
    await settle();
    // Same-agent chat switches reuse cached agent metadata.
    expect(chatReads()).toEqual({
      capabilities: first.capabilities, routing: first.routing, jobs: first.jobs,
    });

    props.session = { ...SESSION, id: 'session-2', agentId: 'agent-beta', status: 'running' };
    await settle();
    expect(rust.getHostCapabilities).toHaveBeenLastCalledWith('agent-beta');
    expect(delegation.getDelegationRouting).toHaveBeenLastCalledWith('agent-beta');
    expect(ipc.listAgentJobs).toHaveBeenLastCalledWith('agent-beta');
  });

  it('asks the host again when the attach menu is opened during a turn', async () => {
    const props = await openChat();
    Object.assign(props, { session: { ...SESSION, status: 'running' }, activeRun: run() });
    await settle();
    const before = rust.getHostCapabilities.mock.calls.length;
    document.querySelector<HTMLButtonElement>('button[aria-label="Attach"]')!.click();
    await settle();
    expect(rust.getHostCapabilities).toHaveBeenCalledTimes(before + 1);
  });

  it('gets the host capabilities it missed while the connection was down', async () => {
    rust.getHostCapabilities.mockRejectedValue(new Error('offline'));
    const props = await openChat();
    const missed = rust.getHostCapabilities.mock.calls.length;
    rust.getHostCapabilities.mockResolvedValue(CAPS);
    // The list is read again once the connection is back: the same chat, as a new object.
    props.session = { ...SESSION };
    await settle();
    expect(rust.getHostCapabilities.mock.calls.length).toBeGreaterThan(missed);
  });

  it('keeps the scheduled-jobs popover open while a reply streams', async () => {
    ipc.listAgentJobs.mockResolvedValue([
      {
        id: 'job-1', hostId: 'host-local', agentId: 'agent-alpha', agentName: 'Alpha', name: 'Nightly check',
        prompt: 'Check.', scheduleDisplay: 'every day', schedule: null, enabled: true, state: 'scheduled',
        model: null, provider: null, nextRunAt: new Date(Date.now() + 3_600_000).toISOString(), lastRunAt: null,
        pausedReason: null, running: false, originChatId: 'session-1', originPlatform: 'local',
      },
    ]);
    const props = await openChat();
    document.querySelector<HTMLButtonElement>('[data-chat-jobs-chip]')!.click();
    await settle();
    await stream((session, activeRun) => Object.assign(props, { session, activeRun }));
    expect(document.querySelector('[data-chat-jobs-popover]')).not.toBeNull();
  });

  it('does not ask per piece whether the model takes pictures, however slowly the host answers', async () => {
    let answer: (value: boolean) => void = () => {};
    rust.getModelVision.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const picture = chipFromStaged({ id: 'picture-1', kind: 'image', name: 'a.png', mimeType: 'image/png', size: 10, path: '/pictures/a.png',
      source: 'picker', owned: false, width: 1, height: 1, thumbnail: null, uploaded: null });
    const props = await openChat({ attachments: [picture] });
    expect(rust.getModelVision).toHaveBeenCalledTimes(1);
    await stream((session, activeRun) => Object.assign(props, { session, activeRun }));
    // The host's capabilities are read again as the turn starts, and the question with them.
    expect(rust.getModelVision.mock.calls.length).toBeLessThanOrEqual(3);
    answer(true);
    await settle();
    const asked = rust.getModelVision.mock.calls.length;
    await stream((session, activeRun) => Object.assign(props, { session, activeRun }));
    expect(rust.getModelVision).toHaveBeenCalledTimes(asked);
  });

  it('finishes a search for an @ mention while a reply streams, and searches once', async () => {
    const props = await openChat();
    const input = document.querySelector('textarea')!;
    props.draft = '@app';
    flushSync();
    input.value = '@app';
    input.setSelectionRange(4, 4);
    input.focus();
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    await stream((session, activeRun) => Object.assign(props, { session, activeRun }));
    expect(rust.searchProjectFiles).toHaveBeenCalledTimes(1);
    expect(rust.searchProjectFiles).toHaveBeenCalledWith('agent-alpha', '/workspace/demo-app', 'app', 30);
  });
});

describe('the workspace rail', () => {
  function openRail(Tab: unknown, context: RightRailContext, over: Record<string, unknown> = {}) {
    const props = $state({ active: true, context, ...over });
    mounted.push(mount(Tab as never, { target: document.body, props: props as never }));
    flushSync();
    return props;
  }

  it('lists the background tasks once per finished tool call and turn, not per piece', async () => {
    const tasksLoader = ipc.listBackgroundTasks;
    const props = openRail(EnvironmentTab, { session: SESSION, activeRun: null }, { tasksLoader });
    await settle();
    expect(tasksLoader).toHaveBeenCalledTimes(1);

    await stream((session, activeRun) => {
      props.context = { session, activeRun };
    });
    const streamed = tasksLoader.mock.calls.length;
    expect(streamed).toBeLessThanOrEqual(2);

    const running = { ...SESSION, status: 'running' as const };
    props.context = { session: { ...running }, activeRun: run({ toolCalls: [tool('running')] }) };
    await settle();
    expect(tasksLoader).toHaveBeenCalledTimes(streamed);
    // A finished terminal call may have started a task.
    props.context = { session: { ...running }, activeRun: run({ toolCalls: [tool('completed')] }) };
    await settle();
    expect(tasksLoader).toHaveBeenCalledTimes(streamed + 1);
    props.context = { session: { ...SESSION, updatedAt: 9 }, activeRun: run({ status: 'completed', toolCalls: [tool('completed')] }) };
    await settle();
    expect(tasksLoader).toHaveBeenCalledTimes(streamed + 2);

    props.context = { session: { ...SESSION, id: 'session-2' }, activeRun: null };
    await settle();
    expect(tasksLoader).toHaveBeenLastCalledWith('agent-alpha', { sessionId: 'session-2', includeExited: true });
  });

  it('looks up the pinned files when they are shown, not per piece', async () => {
    const listFolder = vi.fn(async () => ({ status: 'ok', path: '/workspace/demo-app', entries: [], truncated: false, message: null }));
    const projectPins = {
      project: { id: 'p-1', name: 'demo-app' },
      pins: [{ id: 'pin-1', path: '/workspace/demo-app/PLAN.md', agentId: 'agent-alpha' }],
      agents: [],
      onChange: async () => {},
    } as unknown as RightRailContext['projectPins'];
    const props = openRail(EnvironmentTab, { session: SESSION, activeRun: null, projectPins }, { listFolder });
    await settle();
    expect(listFolder).toHaveBeenCalledTimes(1);
    await stream((session, activeRun) => {
      props.context = { session, activeRun, projectPins };
    });
    expect(listFolder).toHaveBeenCalledTimes(1);
  });

  it('reads an older page of a long chat once, also when it arrives slowly during a reply', async () => {
    const loadSessionMessages = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return { messages: [], hasMore: false, nextCursor: null };
    });
    const api = {
      loadChanges: vi.fn(async () => ({
        status: 'ok', root: '/workspace/demo-app', branch: 'main', files: [], truncated: false, local: true, reason: null,
      })),
      loadDiff: vi.fn(),
      loadSessionMessages,
      loadNote: vi.fn(async () => ''),
      saveNote: vi.fn(async () => {}),
    } as unknown as ChangesApi;
    const sessionHistoryFiles = $state<SessionHistoryFiles>({
      sessionKey: 'agent-alpha:session-1', files: [], callIds: new Set(),
      hasMore: true, nextCursor: 'cursor-200',
    });
    const props = openRail(ChangesTab, { session: SESSION, activeRun: run(), sessionHistoryFiles }, { api });
    await stream((session, activeRun) => {
      props.context = { session, activeRun, sessionHistoryFiles };
    });
    expect(loadSessionMessages).toHaveBeenCalledTimes(1);
  });
});
