// @vitest-environment jsdom
/**
 * The chat header: one row with the title, then the session's pills, then the workspace
 * rail toggle. jsdom does no layout, so what is checked here is the order and the structure
 * the stylesheet's overflow rule works on; the rule itself is checked in the running app.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionSummary } from '../types';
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
  gitBranch: 'main',
  model: 'alpha-text',
  provider: 'provider-alpha',
  status: 'idle',
  pinned: false,
  archived: false,
  createdAt: 1,
  updatedAt: 1,
  messageCount: 201,
  source: 'api_server',
};

const LONG_TITLE =
  'Plan the migration of the demo app from the old build pipeline to the new one, step by step, with a rollback for each stage';

let target: HTMLDivElement;
let mounted: Array<Record<string, unknown>> = [];

function render(over: Record<string, unknown> = {}) {
  const noop = vi.fn();
  const props = $state({
    session: SESSION,
    hostName: 'Local Host',
    activeRun: null,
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
  mounted.push(mount(ChatWorkspace as never, { target, props: props as never }) as Record<string, unknown>);
  flushSync();
  return props;
}

const header = () => target.querySelector<HTMLElement>('[data-chat-header]')!;
const row = () => header().querySelector<HTMLElement>('[data-chat-header-row]')!;
const strip = () => header().querySelector<HTMLElement>('[data-chat-header-pills]')!;
const pillNames = () =>
  [...strip().querySelectorAll<HTMLElement>('[data-header-pill]')].map((el) => el.dataset.headerPill);
const toggle = () => header().querySelector<HTMLButtonElement>('[data-rail-toggle]');
const text = (el: Element) => el.textContent?.replace(/\s+/g, ' ').trim() ?? '';

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  rust.getHostCapabilities.mockResolvedValue({ uploads: false });
  rust.getModelVision.mockResolvedValue(null);
  rust.getSentImageThumbnails.mockResolvedValue([]);
  rust.listenUploadProgress.mockResolvedValue(() => {});
  ipc.getSessionMessages.mockResolvedValue([]);
  target = document.createElement('div');
  document.body.appendChild(target);
});

afterEach(() => {
  for (const component of mounted) void unmount(component);
  mounted = [];
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('chat header', () => {
  it('is one row: the title, then the pills, then the rail toggle at the far right', () => {
    render({ onToggleRail: () => {} });
    // Two children only: the title-and-pills row, and the toggle after it.
    expect([...header().children]).toEqual([row(), toggle()]);
    expect([...header().classList]).not.toContain('flex-wrap');
    const title = row().querySelector('h1')!;
    expect(text(title)).toBe('Demo session');
    // The pills are in the same row as the title and come after it.
    expect(strip().parentElement).toBe(row());
    expect(title.compareDocumentPosition(strip()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(pillNames()).toEqual(['agent', 'host', 'project', 'branch']);
    expect(text(strip())).toBe('Alpha Local Host demo-app main');
  });

  it('no longer shows the message count or the time of last activity', () => {
    render({ onToggleRail: () => {} });
    expect(text(header())).not.toMatch(/msgs?\b/);
    expect(text(header())).not.toContain('201');
    expect(text(header())).not.toMatch(/\bago\b|just now/i);
  });

  it('lets the pills give way before the title, from the last pill back', () => {
    render({ session: { ...SESSION, title: LONG_TITLE }, onToggleRail: () => {} });
    const title = row().querySelector('h1')!;
    // The title may shrink and is cut with an ellipsis, but only after the pill strip, which
    // starts from no width of its own, has nothing left to give.
    expect([...title.classList]).toEqual(expect.arrayContaining(['min-w-0', 'truncate']));
    expect([...title.classList]).not.toContain('flex-1');
    expect([...strip().classList]).toContain('iris-chat-header-pills');
    // Every pill keeps its full width, so a pill is shown whole or not at all, and the
    // order in the strip is the order they are kept in.
    for (const pill of strip().querySelectorAll('[data-header-pill]')) {
      expect([...pill.classList]).toEqual(expect.arrayContaining(['shrink-0', 'whitespace-nowrap']));
    }
    expect(pillNames()).toEqual(['agent', 'host', 'project', 'branch']);
    // The full title and the full set of pills stay available in the tooltip.
    expect(title.title).toBe(`${LONG_TITLE}\nAlpha · Local Host · demo-app · main`);
    // The toggle is outside the row that shrinks, so a long title cannot push it out.
    expect(toggle()!.parentElement).toBe(header());
    expect([...toggle()!.classList]).toContain('shrink-0');
  });

  it('has the stylesheet rule the overflow order depends on', async () => {
    // Read from disk, relative to the checkout root the tests run in; the module id is kept
    // from the bundler, as in `messageTime.test.ts`.
    const fsModuleId = 'node:fs';
    const fs = (await import(/* @vite-ignore */ fsModuleId)) as {
      readFileSync(path: string, encoding: 'utf8'): string;
    };
    const css = fs.readFileSync('src/theme/glass.css', 'utf8');
    const rule = css.slice(css.indexOf('.iris-chat-header-pills {'));
    const body = rule.slice(0, rule.indexOf('}'));
    expect(body).toMatch(/flex:\s*1 1 0%/);
    expect(body).toMatch(/flex-wrap:\s*wrap/);
    expect(body).toMatch(/overflow:\s*hidden/);
    expect(body).toMatch(/height:\s*calc\(/);
  });

  it('keeps the naming placeholder, the pin and the running badge in the row', () => {
    render({ session: { ...SESSION, titlePending: true, title: 'Naming…', pinned: true } });
    expect(row().querySelector('h1')!.dataset.titleState).toBe('naming');
    expect(row().querySelector('[title="Pinned"]')).not.toBeNull();
  });
});

describe('workspace rail toggle in the chat header', () => {
  it('has the same name, tooltip, pressed state and shortcut as before', () => {
    const props = render({ railOpen: false, onToggleRail: () => {} }) as unknown as { railOpen: boolean };
    const button = toggle()!;
    expect(button.getAttribute('aria-label')).toBe('Toggle workspace rail');
    expect(button.title).toBe('Toggle workspace rail (Ctrl+Shift+R)');
    expect(button.getAttribute('aria-keyshortcuts')).toBe('Control+Shift+R');
    expect(button.getAttribute('aria-pressed')).toBe('false');
    props.railOpen = true;
    flushSync();
    // Same element, same place, whether the rail is open or closed.
    expect(toggle()).toBe(button);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(header().lastElementChild).toBe(button);
  });

  it('asks for the rail to be toggled when clicked', () => {
    const onToggleRail = vi.fn();
    render({ onToggleRail });
    toggle()!.click();
    expect(onToggleRail).toHaveBeenCalledTimes(1);
  });

  it('is outside the chat stage, so the floating sub-agent panes cannot cover it', () => {
    render({ onToggleRail: () => {} });
    const stage = target.querySelector('[data-chat-stage]')!;
    expect(stage.contains(toggle())).toBe(false);
    expect(header().compareDocumentPosition(stage) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('is left out where nothing can toggle the rail', () => {
    render();
    expect(toggle()).toBeNull();
  });
});
