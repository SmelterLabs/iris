// @vitest-environment jsdom
/**
 * `@model:` mentions in a sent message of the mounted chat: which tokens become pills, what
 * a pill shows, and that the text of the message in the document is still what was typed.
 * jsdom does no layout, so the look of a pill is checked in the running app.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PersistedMessage, SessionSummary } from '../types';
import ChatWorkspace from './ChatWorkspace.svelte';

const rust = vi.hoisted(() => ({
  getHostCapabilities: vi.fn(),
  getModelVision: vi.fn(),
  getSentImageThumbnails: vi.fn(),
  listenUploadProgress: vi.fn(),
}));
vi.mock('../attachmentsIpc', async (importOriginal) => ({ ...(await importOriginal<object>()), ...rust }));
const ipc = vi.hoisted(() => ({ getSessionMessages: vi.fn() }));
vi.mock('../ipc', () => ipc);

const SESSION: SessionSummary = {
  id: 'session-1',
  title: 'Demo session',
  preview: '',
  hostId: 'host-local',
  agentId: 'agent-alpha',
  agentName: 'Alpha',
  agentColor: '#6366f1',
  projectName: 'demo-app',
  projectInferred: false,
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

const DEBATE =
  'Summarise the plan, then ask @model:google/gemini-3-pro, @model:anthropic/claude-opus-5-5\n' +
  'and @model:openai/gpt-5.4 to debate it.\n\n  Keep   it short.';

let target: HTMLDivElement;
let mounted: Array<Record<string, unknown>> = [];

async function renderChat(messages: PersistedMessage[]) {
  ipc.getSessionMessages.mockResolvedValue({ data: messages });
  const noop = vi.fn();
  const props = {
    session: SESSION,
    hostName: 'Local Host',
    activeRun: null,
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
  };
  mounted.push(mount(ChatWorkspace as never, { target, props: props as never }) as Record<string, unknown>);
  // Let the mocked history load and the transcript render. Only promises are awaited.
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
    flushSync();
  }
}

const sentTexts = () => Array.from(target.querySelectorAll<HTMLElement>('[data-block="user"] [data-sent-text]'));
const pills = (root: ParentNode = target) => Array.from(root.querySelectorAll<HTMLElement>('[data-model-mention]'));

beforeEach(() => {
  target = document.createElement('div');
  document.body.appendChild(target);
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  for (const fn of [...Object.values(rust), ...Object.values(ipc)]) fn.mockReset();
  rust.getHostCapabilities.mockResolvedValue(null);
  rust.getModelVision.mockResolvedValue(null);
  rust.getSentImageThumbnails.mockResolvedValue([]);
  rust.listenUploadProgress.mockResolvedValue(() => {});
});

afterEach(() => {
  for (const component of mounted) unmount(component);
  mounted = [];
  target.remove();
});

describe('@model mentions in a sent message', () => {
  it('draws each mention as a tinted pill with the logo and readable name of its model', async () => {
    await renderChat([
      { id: 1, role: 'user', content: DEBATE, timestamp: 1 },
      { id: 2, role: 'assistant', content: 'Here is the summary.', timestamp: 2 },
    ]);
    const [sent] = sentTexts();
    const found = pills(sent);
    expect(found.map((pill) => pill.dataset.modelMention)).toEqual([
      'google/gemini-3-pro',
      'anthropic/claude-opus-5-5',
      'openai/gpt-5.4',
    ]);
    expect(found.map((pill) => pill.dataset.modelTint)).toEqual(['gemini', 'claude', 'openai']);
    expect(found.map((pill) => pill.querySelector<HTMLElement>('[data-name]')?.dataset.name)).toEqual([
      'Gemini 3 Pro',
      'Opus 5.5',
      'GPT-5.4',
    ]);
    expect(found.map((pill) => pill.querySelector('[data-model-logo]')?.getAttribute('data-model-logo'))).toEqual([
      'gemini',
      'claude',
      'openai',
    ]);

    const claude = found[1];
    expect(claude.classList.contains('iris-mention-pill')).toBe(true);
    expect(claude.style.getPropertyValue('--model-tint-bg')).toBe('var(--model-tint-claude-bg)');
    expect(claude.getAttribute('title')).toBe('@model:anthropic/claude-opus-5-5');
    expect(claude.getAttribute('aria-label')).toBe('Anthropic Opus 5.5');
  });

  it('keeps the typed text, white space and line breaks as the text of the message', async () => {
    await renderChat([{ id: 1, role: 'user', content: DEBATE, timestamp: 1 }]);
    const [sent] = sentTexts();
    // What a selection of the message copies: the raw tokens, and no readable name.
    expect(sent.textContent).toBe(DEBATE);
    expect(sent.classList.contains('whitespace-pre-wrap')).toBe(true);
    for (const pill of pills(sent)) {
      expect(pill.textContent).toBe(`@model:${pill.dataset.modelMention}`);
    }
  });

  it('shows no halo on a pill: the logo is still and has no ring', async () => {
    await renderChat([{ id: 1, role: 'user', content: DEBATE, timestamp: 1 }]);
    const logos = pills().map((pill) => pill.querySelector<HTMLElement>('[data-model-logo]'));
    expect(logos).toHaveLength(3);
    for (const logo of logos) {
      expect(logo?.dataset.working).toBe('false');
      expect(logo?.classList.contains('iris-model-logo-ring')).toBe(false);
      expect(logo?.classList.contains('iris-model-logo-working')).toBe(false);
    }
  });

  it('leaves unknown and malformed tokens, and messages without one, as plain text', async () => {
    const unknown = 'Route this to @model:fast or @model:provider-alpha/model-sonnet.';
    const malformed = 'Try @model: and @model:/gpt-5.4 and name@model:gpt-5.4';
    const plain = 'No mention here.\n  Just text.';
    await renderChat([
      { id: 1, role: 'user', content: unknown, timestamp: 1 },
      { id: 2, role: 'user', content: malformed, timestamp: 2 },
      { id: 3, role: 'user', content: plain, timestamp: 3 },
    ]);
    expect(pills()).toHaveLength(0);
    const texts = sentTexts();
    expect(texts.map((el) => el.textContent)).toEqual([unknown, malformed, plain]);
    for (const el of texts) expect(el.children).toHaveLength(0);
  });

  it('does not turn a token in a reply into a pill', async () => {
    await renderChat([
      { id: 1, role: 'user', content: 'Which model?', timestamp: 1 },
      { id: 2, role: 'assistant', content: 'I asked @model:anthropic/claude-opus-5-5 for you.', timestamp: 2 },
    ]);
    expect(pills()).toHaveLength(0);
    expect(target.querySelector('[data-block="reply"]')?.textContent).toContain('@model:anthropic/claude-opus-5-5');
  });
});
