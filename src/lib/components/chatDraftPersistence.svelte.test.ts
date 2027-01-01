// @vitest-environment jsdom
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearSessionDraft,
  createExistingDraftStore,
  loadExistingSessionDrafts,
  setSessionDraft,
} from '../drafts';
import { holdMessage, loadHeldMessages, storeHeldMessage, type HeldMessage } from '../heldMessages';
import type { DelegationRoutingResponse, HostCapabilities, SessionSummary } from '../types';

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
  onEventsMissed: () => () => {},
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

const EXISTING_SESSION: SessionSummary = {
  id: 'sess-existing-1',
  title: 'Deployment review',
  preview: 'Let us check logs',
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
};

const SESSION_KEY = `${EXISTING_SESSION.agentId}:${EXISTING_SESSION.id}`;
const AGENT_IDS = new Set([EXISTING_SESSION.agentId]);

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

function getComposerTextarea(): HTMLTextAreaElement {
  const el = target.querySelector<HTMLTextAreaElement>('textarea');
  if (!el) throw new Error('Expected composer textarea');
  return el;
}

function typeInComposer(text: string) {
  const el = getComposerTextarea();
  el.value = text;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
}

function clickSend() {
  const btn = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => b.textContent?.trim() === 'Send',
  );
  if (!btn) throw new Error('Expected Send button');
  btn.click();
  flushSync();
}

function mountWithDraftStore(over: Record<string, unknown> = {}) {
  const store = createExistingDraftStore({ debounceMs: 50 });
  const restored = loadExistingSessionDrafts(AGENT_IDS);
  const restoredHeld = loadHeldMessages(AGENT_IDS);
  let drafts: Record<string, string> = Object.fromEntries(
    Object.entries(restored).map(([k, v]) => [k, v.text]),
  );
  const onSend = vi.fn(async () => {});
  const onSteer = vi.fn(async () => {});
  const noop = vi.fn();
  const props = $state({
    session: EXISTING_SESSION,
    hostName: 'Local Host',
    activeRun: null as Record<string, unknown> | null,
    historyVersion: 0,
    draft: drafts[SESSION_KEY] ?? '',
    attachments: [],
    skills: [],
    loadingSkills: false,
    modelOptions: null,
    loadingModelOptions: false,
    favoriteModels: [],
    hosts: [],
    agents: [],
    projects: [],
    held: (restoredHeld[SESSION_KEY] ?? null) as HeldMessage | null,
    onSelectAgent: noop,
    onSelectFolder: noop,
    onDraftChange: (text: string) => {
      drafts = setSessionDraft(drafts, SESSION_KEY, text);
      store.set(SESSION_KEY, text);
      props.draft = drafts[SESSION_KEY] ?? '';
    },
    onAttachmentsPatch: noop,
    onSend,
    onSteer,
    onStop: noop,
    onApprove: noop,
    onDismissRun: noop,
    onSelectModel: noop,
    onRefreshModels: noop,
    onToggleFavoriteModel: noop,
    onNewSession: noop,
    onForkSession: noop,
    onRenameSession: noop,
    onHold: (text: string, atts: never[]) => {
      const next = holdMessage(props.held ?? undefined, text, atts);
      props.held = next;
      storeHeldMessage(SESSION_KEY, next);
    },
    onHistoryLoaded: vi.fn(),
    ...over,
  });
  const instance = mount(ChatWorkspace as never, { target, props: props as never }) as Record<string, unknown>;
  mounted.push(instance);
  flushSync();
  return {
    props,
    store,
    onSend,
    onSteer,
    remountCleanup: () => {
      store.dispose();
      void unmount(instance);
      mounted = mounted.filter((m) => m !== instance);
      target.innerHTML = '';
    },
    clearDraftExplicitly: () => {
      drafts = clearSessionDraft(drafts, SESSION_KEY);
      store.clear(SESSION_KEY);
      props.draft = '';
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  rust.getHostCapabilities.mockReset().mockResolvedValue(CAPS);
  rust.getModelVision.mockReset().mockResolvedValue(null);
  rust.getSentImageThumbnails.mockReset().mockResolvedValue([]);
  rust.listenUploadProgress.mockReset().mockResolvedValue(() => {});
  delegation.getDelegationRouting.mockReset().mockResolvedValue(ROUTING);
  delegation.setDelegationBackend.mockReset().mockResolvedValue(undefined);
  ipc.getSessionMessages.mockReset().mockResolvedValue({
    session_id: EXISTING_SESSION.id,
    data: [
      { id: 1, role: 'user', content: 'Check the rollout' },
      { id: 2, role: 'assistant', content: 'Rollout is green.' },
    ],
    forkRevision: 'gateway',
    pagination: { has_more: false, next_cursor: null },
  });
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
  localStorage.clear();
  document.body.innerHTML = '';
});

describe('ChatWorkspace existing-chat draft survival', () => {
  it('survives remount/reload without auto-sending, then clears on send and never double-sends', async () => {
    // 1. User types an unsent draft in an existing chat and the page/tab reloads.
    const first = mountWithDraftStore();
    await settle();
    typeInComposer('Please compare canary latency before promoting.');
    first.remountCleanup();

    // 2. Remount restores the draft into the composer and NEVER auto-sends.
    const second = mountWithDraftStore();
    await settle();
    expect(getComposerTextarea().value).toBe('Please compare canary latency before promoting.');
    expect(second.onSend).not.toHaveBeenCalled();
    expect(second.onSteer).not.toHaveBeenCalled();

    // 3. User clicks Send: sends once and immediately clears persisted draft.
    clickSend();
    await settle();
    expect(second.onSend).toHaveBeenCalledTimes(1);
    expect(second.onSend).toHaveBeenCalledWith('Please compare canary latency before promoting.', []);
    expect(getComposerTextarea().value).toBe('');
    expect(loadExistingSessionDrafts(AGENT_IDS)).toEqual({});
    second.remountCleanup();

    // 4. Subsequent reload starts with an empty composer and never double-sends.
    const third = mountWithDraftStore();
    await settle();
    expect(getComposerTextarea().value).toBe('');
    expect(third.onSend).not.toHaveBeenCalled();
  });

  it('restores the draft to composer and storage if sending fails', async () => {
    const first = mountWithDraftStore({
      onSend: vi.fn(async () => {
        throw new Error('Gateway offline');
      }),
    });
    await settle();
    typeInComposer('Do not lose this message on failure');
    clickSend();
    await settle();
    expect(getComposerTextarea().value).toBe('Do not lose this message on failure');
    first.remountCleanup();

    const second = mountWithDraftStore();
    await settle();
    expect(getComposerTextarea().value).toBe('Do not lose this message on failure');
    expect(second.onSend).not.toHaveBeenCalled();
  });

  it('keeps Send when done instructions separate from unsent drafts across reload', async () => {
    const first = mountWithDraftStore({
      activeRun: {
        runId: 'run-1',
        sessionId: EXISTING_SESSION.id,
        agentId: EXISTING_SESSION.agentId,
        sessionKey: SESSION_KEY,
        userText: 'Build the release',
        attachments: [],
        status: 'running',
        content: '',
        interim: [],
        reasoning: '',
        toolCalls: [],
        parts: [],
        pendingApproval: null,
        queuedApprovals: [],
        steers: [],
        pendingSteer: null,
        usage: null,
        servedModel: null,
        servedProvider: null,
        error: null,
        lastSeq: null,
        startedAt: Date.now(),
        timing: {},
      },
    });
    await settle();
    typeInComposer('Queued follow-up after build finishes');
    const holdBtn = target.querySelector<HTMLButtonElement>('[data-hold-button]');
    expect(holdBtn).not.toBeNull();
    holdBtn!.click();
    flushSync();

    // Composer is cleared after holding; now type a separate unsent draft.
    expect(getComposerTextarea().value).toBe('');
    typeInComposer('Unfinished separate thought');
    first.remountCleanup();

    // After reload, both are restored independently and neither auto-sends.
    const second = mountWithDraftStore();
    await settle();
    expect(getComposerTextarea().value).toBe('Unfinished separate thought');
    expect(second.props.held?.text).toBe('Queued follow-up after build finishes');
    expect(second.props.held?.state).toBe('asking');
    expect(second.onSend).not.toHaveBeenCalled();
  });
});
