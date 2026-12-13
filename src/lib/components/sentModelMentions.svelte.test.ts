// @vitest-environment jsdom
/**
 * `@model:` mentions in a sent message of the mounted chat: which tokens become pills, what
 * a pill shows, what a selection of it holds, and that the text of the message in the
 * document is still what was typed. jsdom does no layout: the look of a pill, dragging over
 * it and the clipboard are checked in a real browser by `src/dev/check_mention_pills.py`.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DelegationRoutingResponse, ModelOptionsResponse, PersistedMessage, SessionSummary } from '../types';
import ChatWorkspace from './ChatWorkspace.svelte';
import pillSource from './ModelMentionPill.svelte?raw';

const rust = vi.hoisted(() => ({
  getHostCapabilities: vi.fn(),
  getModelVision: vi.fn(),
  getSentImageThumbnails: vi.fn(),
  listenUploadProgress: vi.fn(),
}));
vi.mock('../attachmentsIpc', async (importOriginal) => ({ ...(await importOriginal<object>()), ...rust }));
const ipc = vi.hoisted(() => ({ getSessionMessages: vi.fn() }));
vi.mock('../ipc', () => ipc);
const delegation = vi.hoisted(() => ({ getDelegationRouting: vi.fn(), setDelegationBackend: vi.fn() }));
vi.mock('../delegationIpc', () => delegation);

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

/** What the agent of the session offers: a custom provider and, with `ROUTING`, a named route. */
const OPTIONS: ModelOptionsResponse = {
  provider: 'provider-alpha',
  model: 'model-opus',
  providers: [
    {
      slug: 'provider-alpha',
      name: 'Alpha Cloud',
      isCurrent: true,
      isUserDefined: true,
      authenticated: true,
      models: ['model-opus', 'model-sonnet'],
      featuredModels: [],
    },
  ],
};
const ROUTING: DelegationRoutingResponse = {
  supported: true,
  configured: 'model_map',
  blockedReason: null,
  backends: [],
  modelMapOptions: [{ name: 'fast', model: 'claude-sonnet-5-5', provider: 'openrouter', description: 'Quick checks' }],
};

async function renderChat(messages: PersistedMessage[], modelOptions: ModelOptionsResponse | null = null) {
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
    modelOptions,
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

/** What the stylesheet has assistive technology read for a pill, in order. */
const spoken = (pill: HTMLElement) => {
  const name = pill.querySelector<HTMLElement>('.iris-mention-name')!;
  return `${name.dataset.spokenBefore}${name.dataset.name}${pill.dataset.spokenAfter}`;
};

/** The declarations of one rule of the pill's stylesheet. */
function rule(selector: string): string {
  const css = pillSource.slice(pillSource.indexOf('<style>'));
  const start = css.indexOf(`${selector} {`);
  expect([selector, start >= 0]).toEqual([selector, true]);
  return css.slice(start, css.indexOf('}', start));
}

function select(build: (range: Range) => void): string {
  const selection = window.getSelection()!;
  const range = document.createRange();
  build(range);
  selection.removeAllRanges();
  selection.addRange(range);
  return selection.toString();
}

beforeEach(() => {
  target = document.createElement('div');
  document.body.appendChild(target);
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  for (const fn of [...Object.values(rust), ...Object.values(ipc), ...Object.values(delegation)]) fn.mockReset();
  delegation.getDelegationRouting.mockResolvedValue(null);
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
  });

  it('is read in the sentence as text, with the lab and the provider behind the model', async () => {
    await renderChat([
      {
        id: 1,
        role: 'user',
        content: 'Ask @model:anthropic/claude-opus-5-5, @model:openrouter/google/gemini-3-pro and @model:provider-beta/gpt-5.4.',
        timestamp: 1,
      },
    ]);
    const found = pills();
    expect(found.map(spoken)).toEqual([
      // The provider is the lab itself: it is said once.
      'Anthropic Opus 5.5',
      'Google Gemini 3 Pro through OpenRouter',
      'OpenAI GPT-5.4 through provider-beta',
    ]);
    for (const pill of found) {
      // Not a picture: a screen reader does not stop the sentence to announce a graphic.
      expect(pill.hasAttribute('role')).toBe(false);
      expect(pill.hasAttribute('aria-label')).toBe(false);
      // The typed token is for selecting and copying; the logo is decoration.
      expect(pill.querySelector('.iris-mention-token')!.getAttribute('aria-hidden')).toBe('true');
      expect(pill.querySelector('svg')!.getAttribute('aria-hidden')).toBe('true');
    }
    // What is read comes from the stylesheet, so none of it can be copied.
    expect(rule('.iris-mention-name::before')).toMatch(/content:\s*attr\(data-spoken-before\);/);
    expect(rule('.iris-mention-name::after')).toMatch(/content:\s*attr\(data-name\);/);
    expect(rule('.iris-mention-pill::after')).toMatch(/content:\s*attr\(data-spoken-after\);/);
  });

  it('selects as the typed token: a pill alone, part of a message, and the whole message', async () => {
    await renderChat([{ id: 1, role: 'user', content: DEBATE, timestamp: 1 }]);
    const [sent] = sentTexts();
    const [gemini, claude] = pills(sent);

    expect(select((range) => range.selectNodeContents(sent))).toBe(DEBATE);
    expect(select((range) => range.selectNode(claude))).toBe('@model:anthropic/claude-opus-5-5');
    expect(select((range) => range.selectNodeContents(gemini))).toBe('@model:google/gemini-3-pro');
    // From the middle of the words before the first pill to the end of the second.
    expect(
      select((range) => {
        const first = [...sent.childNodes].find((node) => node.nodeType === Node.TEXT_NODE && node.nodeValue)!;
        range.setStart(first, 'Summarise the plan, then '.length);
        range.setEndAfter(claude);
      }),
    ).toBe('ask @model:google/gemini-3-pro, @model:anthropic/claude-opus-5-5');

    // The token has the size of the pill, so it can be pressed, dragged over and highlighted;
    // nothing is drawn at zero size any more, and the pill is selected as one unit.
    const token = rule('.iris-mention-token');
    expect(token).toMatch(/position:\s*absolute;/);
    expect(token).toMatch(/inset:\s*0;/);
    expect(token).toMatch(/color:\s*transparent;/);
    expect(pillSource).not.toMatch(/font-size:\s*0\s*;/);
    expect(rule('.iris-mention-pill')).toMatch(/[^-]user-select:\s*all;/);
    expect(rule('.iris-mention-token::selection')).toMatch(/color:\s*transparent;/);
  });

  it('holds no flex or inline-block box, which a webview would break the copied line around', async () => {
    await renderChat([{ id: 1, role: 'user', content: DEBATE, timestamp: 1 }]);
    for (const pill of pills()) {
      const logo = pill.querySelector<HTMLElement>('[data-model-logo]')!;
      expect(logo.classList.contains('iris-model-logo-inline')).toBe(true);
    }
    expect(rule('.iris-mention-pill')).toMatch(/display:\s*inline;/);
    expect(pillSource.slice(pillSource.indexOf('<style>'))).not.toMatch(/display:\s*(inline-)?(flex|block|grid)/);
  });

  it('draws a named route and a model of a custom provider, as the composer offers them', async () => {
    delegation.getDelegationRouting.mockResolvedValue(ROUTING);
    const text = 'Send it to @model:fast, then @model:provider-alpha/model-sonnet and @model:nobody.';
    await renderChat([{ id: 1, role: 'user', content: text, timestamp: 1 }], OPTIONS);
    const [sent] = sentTexts();
    const [route, custom, ...rest] = pills(sent);
    expect(rest).toHaveLength(0);
    expect(sent.textContent).toBe(text);

    // The route is shown by its own name, with the logo and tint of the model it runs.
    expect(route.dataset.modelMention).toBe('fast');
    expect(route.dataset.route).toBe('fast');
    expect(route.querySelector<HTMLElement>('[data-name]')!.dataset.name).toBe('fast');
    expect(route.querySelector('[data-model-logo]')!.getAttribute('data-model-logo')).toBe('claude');
    expect(route.dataset.modelTint).toBe('claude');
    expect(route.title).toBe('@model:fast · Anthropic Sonnet 5.5');
    expect(spoken(route)).toBe('route fast, Anthropic Sonnet 5.5 through OpenRouter');
    expect(route.textContent).toBe('@model:fast');

    // A model Iris does not recognise: the neutral icon, and the provider it comes from.
    expect(custom.dataset.modelMention).toBe('provider-alpha/model-sonnet');
    expect(custom.hasAttribute('data-route')).toBe(false);
    expect(custom.querySelector('[data-model-logo]')!.getAttribute('data-model-logo')).toBe('generic');
    expect(custom.dataset.modelTint).toBe('accent');
    expect(spoken(custom)).toBe('Model Sonnet through provider-alpha');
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
