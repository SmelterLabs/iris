// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerArtifactRail, resetArtifacts } from '../artifacts';
import {
  ENVIRONMENT_SECTIONS,
  parseHiddenEnvironmentSections,
  toggleHiddenEnvironmentSection,
} from '../environmentTab';
import { railRequests } from '../railRequests.svelte';
import type { RightRailContext } from '../rightRailTabs';
import { toSessionMetricsView } from '../statusBar';
import type { PersistedMessage, SessionSummary } from '../types';
import ContextUsageDetail from './ContextUsageDetail.svelte';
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
    expect(ENVIRONMENT_SECTIONS).toHaveLength(7);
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

    const changesLoader = vi.fn().mockResolvedValue({
      status: 'ok',
      root: '/workspace/demo-app',
      branch: 'main',
      reason: null,
      files: [{ path: 'src/app.ts', kind: 'modified', staged: false, added: 14, deleted: 3, oldPath: null, binary: false }],
    });
    const tasksLoader = vi.fn().mockResolvedValue({
      supported: true,
      tasks: [],
      sources: [],
      truncated: false,
    });

    mounted = mount(EnvironmentTab, {
      target: document.body,
      props: { active: true, context, changesLoader, tasksLoader },
    });
    await settle();

    // All 7 sections visible by default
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

  it('opens Context & Usage drill-down automatically when requested via railRequests', async () => {
    railRequests.openContextUsage();
    mounted = mount(EnvironmentTab, {
      target: document.body,
      props: {
        active: true,
        context: { session: SESSION, metrics: METRICS },
        changesLoader: vi.fn().mockResolvedValue({ status: 'no_repo', root: null, branch: null, reason: null, files: [] }),
        tasksLoader: vi.fn().mockResolvedValue({ supported: false, tasks: [], sources: [], truncated: false }),
      },
    });
    await settle();
    expect(document.querySelector('[data-context-usage-detail]')).not.toBeNull();
    expect(railRequests.contextUsage).toBe(false);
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
});
