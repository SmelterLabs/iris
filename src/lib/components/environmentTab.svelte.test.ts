// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  activeArtifact,
  artifacts,
  registerArtifactRail,
  resetArtifacts,
  shelfFor,
  type ArtifactsState,
} from '../artifacts';
import type { ChangedFile } from '../changes';
import type { ChangesApi } from '../changesIpc';
import {
  ENVIRONMENT_SECTIONS,
  MAX_RAW_PREVIEW_CHARS,
  parseHiddenEnvironmentSections,
  rawMessagePreview,
  toggleHiddenEnvironmentSection,
} from '../environmentTab';
import type { DirListing } from '../fileExplorer';
import { railRequests } from '../railRequests.svelte';
import type { RightRailContext } from '../rightRailTabs';
import { toSessionMetricsView } from '../statusBar';
import type { AgentConfig, PersistedMessage, ProjectPin, SessionSummary } from '../types';
import ChangesTab, { _resetChangesScopeForTest } from './ChangesTab.svelte';
import ContextUsageDetail from './ContextUsageDetail.svelte';
import contextUsageDetailSource from './ContextUsageDetail.svelte?raw';
import EnvironmentTab from './EnvironmentTab.svelte';

const saveMock = vi.hoisted(() => ({ saveTextAsFile: vi.fn() }));
vi.mock('../saveFile', () => saveMock);

const SESSION: SessionSummary = {
  id: 'session-env-1',
  title: 'Workspace environment demo',
  preview: '',
  hostId: 'host-local',
  agentId: 'agent-alpha',
  agentName: 'Alpha',
  agentColor: '#6366f1',
  projectName: 'demo-app',
  cwd: '/workspace/demo-app',
  gitBranch: 'main',
  model: 'alpha-large',
  provider: 'provider-alpha',
  status: 'idle',
  pinned: false,
  archived: false,
  createdAt: 1_700_000_000,
  updatedAt: 1_700_000_500,
  messageCount: 6,
  source: 'api_server',
};

const METRICS = toSessionMetricsView(
  {
    bridgeAvailable: true,
    source: 'last_turn',
    capturedAt: 1_700_000_495,
    gatewayNow: 1_700_000_500,
    model: 'alpha-large',
    provider: 'provider-alpha',
    tokenScope: 'turn',
    tokens: {
      input: 1200,
      prompt: 84_000,
      output: 640,
      cacheRead: 80_000,
      cacheWrite: 2800,
      reasoning: 120,
      total: 84_640,
      apiCalls: 2,
    },
    context: { used: 84_000, max: 200_000, estimated: false, maxDefaulted: false, compressions: 0 },
    cache: { warmUntil: 1_700_000_800, tier: '5m', confidence: 'declared', reason: 'requested' },
  },
  1_700_000_500_000,
);

function changedFile(path: string, added: number, deleted: number): ChangedFile {
  return { path, kind: 'modified', staged: false, added, deleted, oldPath: null, binary: false };
}

/** A repository with `files` changed, and a chat that edited `edited`. */
function changesBackend(files: ChangedFile[], edited: string[]) {
  return {
    loadChanges: vi.fn(async () => ({
      status: 'ok' as const,
      root: '/workspace/demo-app',
      branch: 'main',
      files,
      truncated: false,
      local: true,
      reason: null,
    })),
    loadDiff: vi.fn(),
    loadSessionMessages: vi.fn(async () => [
      {
        role: 'assistant',
        content: '',
        tool_calls: edited.map((path, i) => ({
          id: `edit-${i}`,
          type: 'function',
          function: { name: 'edit_file', arguments: JSON.stringify({ path }) },
        })),
      } as PersistedMessage,
    ]),
    loadNote: vi.fn(async () => ''),
    saveNote: vi.fn(async () => {}),
  } satisfies ChangesApi;
}

let mounted: Record<string, unknown> | null = null;

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    flushSync();
  }
}

beforeEach(() => {
  resetArtifacts();
  railRequests.clear();
  saveMock.saveTextAsFile.mockReset();
  saveMock.saveTextAsFile.mockResolvedValue('saved');
});

afterEach(() => {
  if (mounted) void unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

describe('environmentTab helpers', () => {
  it('parses and toggles hidden sections cleanly', () => {
    expect(parseHiddenEnvironmentSections(['skills', 'unknown', 'skills'])).toEqual(['skills']);
    expect(toggleHiddenEnvironmentSection([], 'outputs')).toEqual(['outputs']);
    expect(toggleHiddenEnvironmentSection(['outputs'], 'outputs')).toEqual([]);
    expect(ENVIRONMENT_SECTIONS).toHaveLength(9);
  });
});

describe('EnvironmentTab', () => {
  it('renders all sections, opens Instructions/Memory in Artifacts, and customizes sections', async () => {
    const openedArtifactRail = vi.fn();
    const undoRail = registerArtifactRail(openedArtifactRail);
    const hiddenChanges: string[][] = [];

    const context = $state<RightRailContext>({
      session: SESSION,
      host: {
        id: 'host-local',
        name: 'Local Gateway',
        baseUrl: 'http://127.0.0.1:8642',
        secretRef: 'iris:host:host-local',
        hermesHome: '/home/demo/.hermes',
      },
      hostHealth: {
        hostId: 'host-local',
        name: 'Local Gateway',
        baseUrl: 'http://127.0.0.1:8642',
        online: true,
        status: 'ok',
        version: '1.0.0',
        gatewayState: 'running',
        activeRuns: 0,
        latencyMs: 11,
        hasSecret: true,
        error: null,
      },
      metrics: METRICS,
      skills: [{ name: 'review', description: 'Code review', category: null }],
      environmentHiddenSections: [],
      onEnvironmentHiddenSectionsChange: (next) => {
        hiddenChanges.push(next);
        context.environmentHiddenSections = next;
      },
    });

    const api = changesBackend([changedFile('src/app.ts', 14, 3)], ['src/app.ts']);
    const tasksLoader = vi.fn().mockResolvedValue({
      supported: true,
      tasks: [],
      sources: [],
      truncated: false,
    });

    mounted = mount(EnvironmentTab, {
      target: document.body,
      props: { active: true, context, api, tasksLoader },
    });
    await settle();

    // Every section but Pinned, which needs a project
    expect(document.querySelectorAll('[data-env-section]')).toHaveLength(7);
    expect(document.body.textContent).toContain('Online · 11ms');
    expect(document.body.textContent).toContain('/workspace/demo-app');
    expect(document.body.textContent).toContain('/review');
    expect(document.body.textContent).toContain('src/app.ts');
    expect(document.body.textContent).toContain('+14');

    // One-click AGENTS.md opens in Artifacts
    document.querySelector<HTMLButtonElement>('[data-env-doc="AGENTS.md"]')!.click();
    flushSync();
    expect(openedArtifactRail).toHaveBeenCalledTimes(1);

    // Customize Sections popover hides a section and persists it
    document.querySelector<HTMLButtonElement>('[data-customize-sections]')!.click();
    flushSync();
    expect(document.querySelector('[data-customize-popover]')).not.toBeNull();
    const skillsCheckbox = document.querySelector<HTMLInputElement>('[data-section-toggle="skills"] input')!;
    skillsCheckbox.click();
    flushSync();
    expect(hiddenChanges).toEqual([['skills']]);
    expect(document.querySelector('[data-env-section="skills"]')).toBeNull();

    // Clicking Context & Usage row swaps into the drill-down view
    document.querySelector<HTMLButtonElement>('[data-env-context-usage]')!.click();
    flushSync();
    expect(document.querySelector('[data-context-usage-detail]')).not.toBeNull();

    // Back returns to Environment overview
    document.querySelector<HTMLButtonElement>('[data-context-usage-back]')!.click();
    flushSync();
    expect(document.querySelector('[data-environment-tab]')).not.toBeNull();

    undoRail();
  });

  it('offers a sandbox only while there is none, and lets the offer be hidden', async () => {
    const openRailTab = vi.fn();
    const context = $state<RightRailContext>({ session: SESSION, openRailTab });
    const tasksLoader = vi.fn().mockResolvedValue({ supported: true, tasks: [], sources: [], truncated: false });
    mounted = mount(EnvironmentTab, {
      target: document.body,
      props: { active: true, context, api: changesBackend([], []), tasksLoader },
    });
    await settle();
    const invite = () => document.querySelector('[data-sandbox-invite]');
    const toggle = () => document.querySelector('[data-section-toggle="sandbox"]');
    document.querySelector<HTMLButtonElement>('[data-customize-sections]')!.click();
    flushSync();
    expect([invite(), toggle()]).toEqual([null, null]);

    context.offerSandbox = true;
    flushSync();
    expect(toggle()).not.toBeNull();
    invite()!.querySelector('button')!.click();
    expect(openRailTab).toHaveBeenCalledWith('browser');

    context.environmentHiddenSections = ['sandbox'];
    flushSync();
    expect(invite()).toBeNull();
  });

  it('opens Context & Usage drill-down automatically when requested via railRequests', async () => {
    railRequests.openContextUsage();
    mounted = mount(EnvironmentTab, {
      target: document.body,
      props: {
        active: true,
        context: { session: SESSION, metrics: METRICS },
        api: changesBackend([], []),
        tasksLoader: vi.fn().mockResolvedValue({ supported: false, tasks: [], sources: [], truncated: false }),
      },
    });
    await settle();
    expect(document.querySelector('[data-context-usage-detail]')).not.toBeNull();
    expect(railRequests.contextUsage).toBe(false);
  });
});

describe('Changed in this chat', () => {
  const noTasks = vi.fn().mockResolvedValue({ supported: false, tasks: [], sources: [], truncated: false });
  const section = () => document.querySelector<HTMLElement>('[data-env-section="modifiedFiles"]')!;
  const words = (el: Element | null) => el?.textContent?.replace(/\s+/g, ' ').trim();
  const show = async (api: ChangesApi, context: Partial<RightRailContext> = {}) => {
    mounted = mount(EnvironmentTab, {
      target: document.body,
      props: { active: true, context: { session: SESSION, ...context }, api, tasksLoader: noTasks },
    });
    await settle();
  };

  it('lists the same files and figures as This session in the Changes tab, not the whole project', async () => {
    const api = changesBackend(
      [changedFile('README.md', 4, 0), changedFile('src/a.ts', 9, 2), changedFile('src/b.ts', 10, 0)],
      ['src/a.ts', 'src/b.ts', 'src/undone.ts'],
    );
    await show(api);
    expect(section().querySelector('h3')?.textContent).toBe('Changed in this chat');
    const listed = [...section().querySelectorAll<HTMLElement>('[data-env-changed-file]')];
    expect(listed.map(words)).toEqual([
      'src/a.ts +9/−2',
      'src/b.ts +10/−0',
      'src/undone.ts no current change',
    ]);
    expect(section().textContent).not.toContain('README.md');
    expect(words(section())).toContain('+19 −2 3');

    _resetChangesScopeForTest();
    const changesTab = mount(ChangesTab, {
      target: document.body,
      props: { active: true, context: { session: SESSION }, api },
    });
    await settle();
    expect(
      [...document.querySelectorAll<HTMLElement>('[data-change-file]')].map((row) => row.dataset.changeFile),
    ).toEqual(listed.map((row) => row.dataset.envChangedFile));
    expect(words(document.querySelector('[data-changes-totals] [aria-hidden]'))).toBe('+19');
    void unmount(changesTab);
  });

  it('says so when the chat changed nothing, whatever else is changed in the project', async () => {
    await show(changesBackend([changedFile('README.md', 4, 0)], []));
    expect(words(section())).toBe('Changed in this chat 0 No files changed in this chat.');
  });

  it('opens a file, and all of them in Changes on This session', async () => {
    const paths = Array.from({ length: 10 }, (_, i) => `src/f${i}.ts`);
    const openRailTab = vi.fn();
    await show(changesBackend(paths.map((path) => changedFile(path, 1, 0)), paths), { openRailTab });
    expect(section().querySelectorAll('[data-env-changed-file]')).toHaveLength(8);

    section().querySelector<HTMLButtonElement>('[data-env-changed-file="src/f3.ts"]')!.click();
    let state: ArtifactsState = { shelves: {} };
    artifacts.subscribe((next) => (state = next))();
    expect(activeArtifact(shelfFor(state, 'agent-alpha:session-env-1'))?.path).toBe(
      '/workspace/demo-app/src/f3.ts',
    );

    const all = section().querySelector<HTMLButtonElement>('[data-env-changed-all]')!;
    expect(words(all)).toBe('View all 10 in Changes');
    all.click();
    expect(openRailTab).toHaveBeenCalledWith('changes');
    expect(railRequests.sessionChanges).toBe(true);
  });

  it('reads nothing while its section is hidden', async () => {
    const api = changesBackend([], []);
    await show(api, { environmentHiddenSections: ['modifiedFiles'] });
    expect(api.loadChanges).not.toHaveBeenCalled();
    expect(api.loadSessionMessages).not.toHaveBeenCalled();
  });
});

describe('Pinned in project', () => {
  const agents = [
    { id: 'agent-alpha', hostId: 'host-local', name: 'Alpha' },
    { id: 'agent-beta', hostId: 'host-local', name: 'Beta' },
  ] as AgentConfig[];
  const pin = (id: string, file: string, agentId: string, pinnedAt: number): ProjectPin => ({
    id,
    projectPath: '/workspace/demo-app',
    path: `/workspace/demo-app/${file}`,
    agentId,
    agentName: 'Old name',
    pinnedAt,
  });
  const words = (el: Element | null) => el?.textContent?.replace(/\s+/g, ' ').trim();
  const row = (file: string) => document.querySelector<HTMLElement>(`[data-env-pin$="${file}"]`);

  it('lists the pins of the project, says which file is gone, opens one and removes one', async () => {
    let all = [pin('a', 'docs/brief.md', 'agent-beta', Date.now() / 1000), pin('b', 'docs/gone.pdf', 'agent-old', 1_700_000_000)];
    const context = $state<RightRailContext>({
      session: SESSION,
      environmentHiddenSections: ['modifiedFiles', 'backgroundTasks'],
    });
    const show = () =>
      (context.projectPins = {
        project: { name: 'Demo App', path: '/workspace/demo-app' },
        pins: all,
        agents,
        onChange: async (update) => {
          all = update(all);
          show();
        },
      });
    show();
    const listFolder = vi.fn(async (_agentId: string, path: string) => ({
      status: 'ok',
      path,
      name: 'docs',
      entries: [{ name: 'brief.md', path: `${path}/brief.md`, kind: 'file', size: 1, hidden: false }],
      truncated: false,
      local: true,
      reason: null,
    }) as DirListing);
    mounted = mount(EnvironmentTab, {
      target: document.body,
      props: { active: true, context, api: changesBackend([], []), listFolder },
    });
    await settle();

    const section = document.querySelector('[data-env-section="pinned"]');
    expect(section?.querySelector('h3')?.textContent?.trim()).toBe('Pinned in Demo App');
    expect(words(row('brief.md'))).toBe('brief.md Beta · today');
    expect(words(row('gone.pdf'))).toMatch(/^gone\.pdf Old name · .*2023 File not found\./);

    // A refreshed session is not a reason to read the folders again.
    const reads = listFolder.mock.calls.length;
    context.session = { ...SESSION, updatedAt: SESSION.updatedAt + 1 };
    show();
    await settle();
    expect(listFolder).toHaveBeenCalledTimes(reads);

    // It opens through the agent it was pinned with, on the shelf of the chat on screen.
    row('brief.md')!.querySelector<HTMLButtonElement>('button')!.click();
    let state: ArtifactsState = { shelves: {} };
    artifacts.subscribe((next) => (state = next))();
    expect(activeArtifact(shelfFor(state, 'agent-alpha:session-env-1'))).toMatchObject({
      path: '/workspace/demo-app/docs/brief.md',
      agentId: 'agent-beta',
    });

    document.querySelector<HTMLButtonElement>('[aria-label="Unpin gone.pdf"]')!.click();
    await settle();
    expect(all.map((p) => p.id)).toEqual(['a']);
    expect(row('gone.pdf')).toBeNull();
  });

  it('is left out for a chat without a project, and reads nothing while hidden', async () => {
    const listFolder = vi.fn();
    const projectPins = {
      project: { name: 'Demo App', path: '/workspace/demo-app' },
      pins: [pin('a', 'docs/brief.md', 'agent-alpha', 1)],
      agents,
      onChange: vi.fn(),
    };
    const context = $state<RightRailContext>({ session: SESSION, projectPins: null });
    mounted = mount(EnvironmentTab, {
      target: document.body,
      props: { active: true, context, api: changesBackend([], []), listFolder },
    });
    await settle();
    expect(document.querySelector('[data-env-section="pinned"]')).toBeNull();
    context.environmentHiddenSections = ['pinned'];
    context.projectPins = projectPins;
    await settle();
    expect(document.querySelector('[data-env-section="pinned"]')).toBeNull();
    expect(listFolder).not.toHaveBeenCalled();
  });
});

describe('ContextUsageDetail', () => {
  it('keeps Raw messages collapsed by default with zero fetch cost until expanded, and exports JSON', async () => {
    const sampleMessages: PersistedMessage[] = [
      { id: 1, role: 'user', content: 'Hello world' },
      { id: 2, role: 'assistant', content: 'Hi there!', token_count: 140 },
    ];
    const loadMessages = vi.fn().mockResolvedValue(sampleMessages);
    const onBack = vi.fn();

    mounted = mount(ContextUsageDetail, {
      target: document.body,
      props: {
        session: SESSION,
        metrics: METRICS,
        lastUsage: null,
        onBack,
        loadMessages,
      },
    });
    await settle();

    // Stats grid shows real figures and Raw messages is collapsed with zero fetches
    expect(document.querySelector('[data-usage-stats-grid]')?.textContent).toContain('Alpha Large');
    expect(document.querySelector('[data-usage-stats-grid]')?.textContent).toContain('84,640');
    expect(document.querySelector('[data-raw-messages-list]')).toBeNull();
    expect(loadMessages).not.toHaveBeenCalled();

    // Expanding Raw messages fetches and renders them
    document.querySelector<HTMLButtonElement>('[data-raw-messages-toggle]')!.click();
    await settle();
    expect(loadMessages).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-raw-messages-list]')?.textContent).toContain('Hello world');
    expect(document.querySelector('[data-raw-messages-list]')?.textContent).toContain('Hi there!');

    // Export session writes JSON via saveTextAsFile
    document.querySelector<HTMLButtonElement>('[data-export-session]')!.click();
    await settle();
    expect(saveMock.saveTextAsFile).toHaveBeenCalledTimes(1);
    const [fileName, jsonText] = saveMock.saveTextAsFile.mock.calls[0];
    expect(fileName).toBe('session-env-1-session.json');
    expect(JSON.parse(jsonText).session.id).toBe('session-env-1');
  });

  /** A chat of `total` messages, served like the gateway: newest page first, then by cursor. */
  function pagedChat(total: number) {
    const all: PersistedMessage[] = Array.from({ length: total }, (_, i) => ({
      id: i + 1,
      role: i % 2 ? 'assistant' : 'user',
      content: `Message ${i + 1}`,
    }));
    return vi.fn(async (_agentId: string, _sessionId: string, cursor: string | null): Promise<unknown> => {
      const end = cursor ? Number(cursor) : total;
      const start = Math.max(0, end - 200);
      return {
        data: all.slice(start, end),
        pagination: { has_more: start > 0, next_cursor: start > 0 ? String(start) : null },
      };
    });
  }

  async function showDetail(loadMessages: (...args: [string, string, string | null]) => Promise<unknown>) {
    mounted = mount(ContextUsageDetail, {
      target: document.body,
      props: { session: SESSION, metrics: METRICS, lastUsage: null, onBack: vi.fn(), loadMessages },
    });
    await settle();
  }
  const exportButton = () => document.querySelector<HTMLButtonElement>('[data-export-session]')!;
  const exportStatus = () => document.querySelector<HTMLElement>('[data-export-status]');

  it('exports all 500 messages of a 500-message chat, also after Raw messages read the latest 200', async () => {
    const loadMessages = pagedChat(500);
    await showDetail(loadMessages);
    document.querySelector<HTMLButtonElement>('[data-raw-messages-toggle]')!.click();
    await settle();

    exportButton().click();
    await vi.waitFor(() => expect(saveMock.saveTextAsFile).toHaveBeenCalledTimes(1));
    await settle();
    const { messages } = JSON.parse(saveMock.saveTextAsFile.mock.calls[0][1]);
    expect(messages.map((m: PersistedMessage) => m.id)).toEqual(Array.from({ length: 500 }, (_, i) => i + 1));
    expect(exportStatus()?.textContent?.trim()).toBe('Exported 500 messages');
    // The list on screen stays at the newest page.
    expect(document.querySelectorAll('[data-raw-messages-list] > div')).toHaveLength(200);
  });

  it('saves nothing and says why when an older page cannot be read', async () => {
    const chat = pagedChat(500);
    await showDetail((agentId, sessionId, cursor) =>
      cursor === '100' ? Promise.reject('The gateway is not reachable.') : chat(agentId, sessionId, cursor),
    );
    exportButton().click();
    await vi.waitFor(() => expect(exportStatus()?.getAttribute('role')).toBe('alert'));
    expect(exportStatus()?.textContent).toContain('nothing was saved. The gateway is not reachable.');
    expect(saveMock.saveTextAsFile).not.toHaveBeenCalled();
  });

  it('runs one export at a time and says nothing after a cancelled save', async () => {
    saveMock.saveTextAsFile.mockResolvedValue(null);
    await showDetail(pagedChat(500));
    exportButton().click();
    flushSync();
    expect(exportButton().textContent).toContain('Exporting…');
    exportButton().click();
    await vi.waitFor(() => expect(exportStatus()).toBeNull());
    expect(saveMock.saveTextAsFile).toHaveBeenCalledTimes(1);
  });

  it('bounds rendered preview DOM characters on large messages while keeping stats and full export intact', async () => {
    const hugeText = 'x'.repeat(100_000);
    const emojiAtBoundary = `${'a'.repeat(MAX_RAW_PREVIEW_CHARS - 1)}🚀${'b'.repeat(200)}`;
    const messages: PersistedMessage[] = Array.from({ length: 200 }, (_, i) => {
      if (i === 0) return { id: 1, role: 'user', content: emojiAtBoundary, token_count: 250 };
      if (i === 1) return { id: 2, role: 'assistant', content: null, token_count: 15 };
      if (i === 2) return { id: 3, role: 'assistant', content: '', token_count: 0 };
      return {
        id: i + 1,
        role: i % 2 ? 'tool' : 'user',
        content: i % 2 ? hugeText : `Short prompt #${i + 1}`,
        token_count: i % 2 ? 25_000 : 12,
      };
    });
    const loadMessages = vi.fn().mockResolvedValue({
      data: messages,
      pagination: { has_more: false, next_cursor: null },
    });
    await showDetail(loadMessages);

    document.querySelector<HTMLButtonElement>('[data-raw-messages-toggle]')!.click();
    await settle();

    const cards = Array.from(document.querySelectorAll<HTMLElement>('[data-raw-message-card]'));
    expect(cards).toHaveLength(200);
    for (const card of cards) {
      expect(card.classList.contains('raw-message-card')).toBe(true);
      const body = card.querySelector('p')!.textContent ?? '';
      expect(body.length).toBeLessThanOrEqual(MAX_RAW_PREVIEW_CHARS + 1);
    }

    // Total rendered preview text is bounded (~50 KB) instead of the 10 MB raw payload.
    const totalDomChars = document.querySelector('[data-raw-messages-list]')!.textContent!.length;
    expect(totalDomChars).toBeLessThan(120_000);

    // Boundary emoji is not split into a lone surrogate, and empty/null messages keep fallback text.
    const emojiText = cards[0].querySelector('p')!.textContent!;
    expect(emojiText).toBe(`${'a'.repeat(MAX_RAW_PREVIEW_CHARS - 1)}…`);
    expect(cards[1].querySelector('p')!.textContent?.trim()).toBe('(no text content)');
    expect(cards[2].querySelector('p')!.textContent?.trim()).toBe('(no text content)');

    // Stats grid keeps exact role counts and token metrics.
    const statsText = document.querySelector('[data-usage-stats-grid]')!.textContent!;
    expect(statsText).toContain('200 (99u / 2a)');
    expect(statsText).toContain('84,640');

    // Component stylesheet sets content-visibility: auto on raw message cards.
    const cardStyleBlock = contextUsageDetailSource.match(/\.raw-message-card\s*\{[^}]*\}/)?.[0] ?? '';
    expect(cardStyleBlock).toContain('content-visibility: auto;');
    expect(cardStyleBlock).toContain('contain-intrinsic-block-size: auto 76px;');

    // Export session still writes full untruncated message payloads.
    exportButton().click();
    await vi.waitFor(() => expect(saveMock.saveTextAsFile).toHaveBeenCalledTimes(1));
    const exported = JSON.parse(saveMock.saveTextAsFile.mock.calls[0][1]);
    expect(exported.messages[3].content).toBe(hugeText);
    expect(exported.messages[3].content.length).toBe(100_000);
  });
});

describe('rawMessagePreview', () => {
  function countLoneSurrogates(text: string): number {
    let count = 0;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
        if (next < 0xdc00 || next > 0xdfff) count += 1;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        const prev = i > 0 ? text.charCodeAt(i - 1) : 0;
        if (prev < 0xd800 || prev > 0xdbff) count += 1;
      }
    }
    return count;
  }

  it('keeps short strings, arrays, objects, and empty values unchanged', () => {
    expect(rawMessagePreview('Short message')).toBe('Short message');
    expect(rawMessagePreview('x'.repeat(MAX_RAW_PREVIEW_CHARS))).toBe('x'.repeat(MAX_RAW_PREVIEW_CHARS));
    expect(rawMessagePreview([{ text: 'Line 1' }, 'Line 2', { type: 'image' }])).toBe('Line 1\nLine 2');
    expect(rawMessagePreview({ ok: true, count: 3 })).toBe('{"ok":true,"count":3}');
    expect(rawMessagePreview(null)).toBe('');
    expect(rawMessagePreview(undefined)).toBe('');
    expect(rawMessagePreview('')).toBe('');
  });

  it('caps huge strings and unbroken tokens without splitting UTF-16 surrogate pairs', () => {
    const huge = 'A'.repeat(100_000);
    const capped = rawMessagePreview(huge);
    expect(capped.length).toBe(MAX_RAW_PREVIEW_CHARS + 1);
    expect(capped.endsWith('…')).toBe(true);

    const straddling = `${'a'.repeat(MAX_RAW_PREVIEW_CHARS - 1)}🚀${'b'.repeat(500)}`;
    const safe = rawMessagePreview(straddling);
    expect(safe).toBe(`${'a'.repeat(MAX_RAW_PREVIEW_CHARS - 1)}…`);
    expect(countLoneSurrogates(safe)).toBe(0);

    const exactFit = `${'a'.repeat(MAX_RAW_PREVIEW_CHARS - 2)}🚀`;
    expect(rawMessagePreview(exactFit)).toBe(exactFit);
  });

  it('stops scanning multimodal arrays and serializing objects once the preview cap is reached', () => {
    let touchedTail = false;
    const parts = [
      { text: 'a'.repeat(MAX_RAW_PREVIEW_CHARS - 5) },
      { text: 'bbbbbbbbbb' },
      {
        get text() {
          touchedTail = true;
          return 'should not be read';
        },
      },
    ];
    const arrayPreview = rawMessagePreview(parts);
    expect(arrayPreview.length).toBe(MAX_RAW_PREVIEW_CHARS + 1);
    expect(arrayPreview.endsWith('…')).toBe(true);
    expect(touchedTail).toBe(false);

    let touchedLateKey = false;
    const hugeObj: Record<string, unknown> = { data: 'z'.repeat(100_000) };
    Object.defineProperty(hugeObj, 'late', {
      enumerable: true,
      get() {
        touchedLateKey = true;
        return 'should not be serialized';
      },
    });
    const objPreview = rawMessagePreview(hugeObj);
    expect(objPreview.length).toBe(MAX_RAW_PREVIEW_CHARS + 1);
    expect(objPreview.startsWith('{"data":"zzzz')).toBe(true);
    expect(objPreview.endsWith('…')).toBe(true);
    expect(touchedLateKey).toBe(false);
  });

  it('handles circular structures, BigInt, and non-positive caps safely', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(rawMessagePreview(circular)).toBe('[object Object]');
    expect(rawMessagePreview(BigInt(12345))).toBe('12345');
    expect(rawMessagePreview('hello', 0)).toBe('');
    expect(rawMessagePreview('hello', -5)).toBe('');
    expect(rawMessagePreview('hello world', 5)).toBe('hello…');
  });
});
