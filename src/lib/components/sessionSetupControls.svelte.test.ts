// @vitest-environment jsdom
/**
 * The agent and folder controls beside the composer, mounted for real inside the chat view:
 * editable in a new session that has not sent its first message, fixed in a session that
 * exists on a gateway. Backend calls are answered by fixtures.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FallbackMarker } from '../modelNotices';
import type { FolderCheck } from '../projectFolder';
import { createInitialRunState } from '../runs';
import {
  AGENT_FIXED_NOTE,
  FOLDER_FIXED_NOTE,
  FOLDER_REQUESTED_LABEL,
  FOLDER_REQUESTED_NOTE,
  type FolderChoice,
} from '../sessionSetup';
import type {
  AgentConfig,
  HostConfig,
  ModelOptionsResponse,
  ProjectConfig,
  SessionSummary,
} from '../types';
import ChatWorkspace from './ChatWorkspace.svelte';

const folderIpc = vi.hoisted(() => ({
  pickLocalFolder: vi.fn(),
  inspectFolder: vi.fn(),
  listHostFolders: vi.fn(),
  getFolderStartDir: vi.fn(),
  rememberFolderParent: vi.fn(),
}));
vi.mock('../projectFolderIpc', () => folderIpc);

const getSessionMessages = vi.hoisted(() => vi.fn());
vi.mock('../ipc', () => ({ getSessionMessages }));

const HOSTS: HostConfig[] = [
  { id: 'host-local', name: 'Host Local', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
  { id: 'host-remote', name: 'Host Remote', baseUrl: 'https://gateway.example.test:8642', secretRef: 'iris:host:host-remote' },
];
const AGENTS: AgentConfig[] = [
  { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: null },
  { id: 'agent-beta', hostId: 'host-remote', profile: 'beta', name: 'Beta', color: '#10b981', defaultProject: null },
];
const PROJECTS: ProjectConfig[] = [
  { id: 'demo-app', name: 'Demo App', path: '/workspace/demo-app' },
  { id: 'docs-site', name: 'Docs Site', path: '/workspace/docs-site' },
];
const RECENT: FolderChoice[] = [{ name: 'scratch', path: '/workspace/scratch' }];
const OPTIONS: ModelOptionsResponse = {
  model: 'alpha-large',
  provider: 'provider-alpha',
  providers: [
    {
      slug: 'provider-alpha',
      name: 'Provider Alpha',
      isCurrent: true,
      isUserDefined: false,
      authenticated: true,
      models: ['alpha-large', 'alpha-small'],
      featuredModels: [],
    },
  ],
};

function session(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'pending-new',
    title: 'Untitled session',
    preview: '',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'Unassigned',
    projectInferred: false,
    cwd: null,
    gitBranch: null,
    model: null,
    provider: null,
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
    messageCount: 0,
    source: null,
    localOnly: true,
    ...over,
  };
}

const EXISTING = session({
  id: 'sess-1',
  title: 'Existing thread',
  projectName: 'Demo App',
  cwd: '/workspace/demo-app',
  model: 'alpha-large',
  provider: 'provider-alpha',
  messageCount: 2,
  source: 'api_server',
  localOnly: false,
});

const mounted: Array<Record<string, unknown>> = [];

function renderChat(overrides: Record<string, unknown> = {}) {
  const props = $state({
    session: session(),
    hostName: 'Host Local',
    activeRun: null,
    fallbackMarker: null as FallbackMarker | null,
    historyVersion: 0,
    draft: '',
    attachments: [],
    skills: [],
    loadingSkills: false,
    modelOptions: OPTIONS as ModelOptionsResponse | null,
    loadingModelOptions: false,
    hosts: HOSTS,
    agents: AGENTS,
    projects: PROJECTS,
    recentFolders: RECENT,
    folderAuto: true,
    focusComposer: false,
    onComposerFocused: vi.fn(),
    onSelectAgent: vi.fn(),
    onSelectFolder: vi.fn(),
    onDraftChange: vi.fn(),
    onAttachmentsChange: vi.fn(),
    onSend: vi.fn(async () => {}),
    onSteer: vi.fn(async () => {}),
    onStop: vi.fn(async () => {}),
    onApprove: vi.fn(async () => {}),
    onDismissRun: vi.fn(),
    onSelectModel: vi.fn(async () => {}),
    onRefreshModels: vi.fn(),
    favoriteModels: [],
    onToggleFavoriteModel: vi.fn(async () => {}),
    onNewSession: vi.fn(),
    onForkSession: vi.fn(async () => {}),
    onRenameSession: vi.fn(async () => {}),
    ...overrides,
  });
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(ChatWorkspace as never, { target, props } as never));
  flushSync();
  return props;
}

/** Let the folder check (which waits a moment before asking) and Svelte updates finish. */
async function settle(ms = 0) {
  await new Promise((resolve) => setTimeout(resolve, ms));
  flushSync();
  await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync();
}

const composer = () => document.querySelector<HTMLElement>('.iris-composer')!;
const textarea = () => composer().querySelector('textarea')!;
const agentControl = () => document.querySelector<HTMLElement>('[data-session-agent]')!;
const folderControl = () => document.querySelector<HTMLElement>('[data-session-folder]')!;
const modelTrigger = () => document.querySelector<HTMLButtonElement>('[data-model-picker-trigger]')!;
const popover = () => document.querySelector<HTMLElement>('[data-setup-popover]');
const clean = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

async function openChooser(control: HTMLElement): Promise<HTMLElement> {
  control.click();
  await settle();
  const panel = popover();
  if (!panel) throw new Error('The chooser did not open');
  return panel;
}

function rowByText(panel: HTMLElement, text: string): HTMLButtonElement {
  const row = [...panel.querySelectorAll<HTMLButtonElement>('button[data-nav]')].find((b) =>
    clean(b).includes(text),
  );
  if (!row) throw new Error(`No row containing "${text}" in: ${clean(panel)}`);
  return row;
}

function press(key: string, target: EventTarget = document.activeElement ?? document.body) {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  flushSync();
}

function found(path: string): FolderCheck {
  return { status: 'ok', message: null, path, git: { isRepo: false, isRoot: false, branch: null } };
}

beforeEach(() => {
  for (const fn of Object.values(folderIpc)) fn.mockReset();
  folderIpc.getFolderStartDir.mockResolvedValue(null);
  folderIpc.rememberFolderParent.mockResolvedValue(undefined);
  folderIpc.inspectFolder.mockImplementation(async (_host: string | null, path: string) => found(path));
  getSessionMessages.mockReset();
  getSessionMessages.mockResolvedValue({ data: [] });
});

afterEach(() => {
  for (const component of mounted.splice(0)) unmount(component);
  document.body.innerHTML = '';
});

describe('a new session before its first message', () => {
  it('shows agent, folder and model as one row of controls after the composer text box', () => {
    renderChat();
    const stops = [...composer().querySelectorAll<HTMLElement>('textarea, button:not([disabled])')];
    // Tab order is document order: the text box, Attach, then agent, folder and model.
    expect(stops[0]).toBe(textarea());
    expect(stops.slice(2, 5)).toEqual([agentControl(), folderControl(), modelTrigger()]);
    for (const control of [agentControl(), folderControl(), modelTrigger()]) {
      expect(control.tagName).toBe('BUTTON');
      expect(control.getAttribute('aria-haspopup')).toBe('dialog');
      expect(control.className).toContain('iris-control');
      expect(control.tabIndex).toBe(0);
    }
    expect(agentControl().parentElement).toBe(modelTrigger().parentElement);
    expect(folderControl().parentElement).toBe(modelTrigger().parentElement);
  });

  it('leaves the focus alone for a session that was merely selected', async () => {
    renderChat();
    await settle();
    expect(document.activeElement).not.toBe(textarea());
  });

  it('names the agent and has a clear state for no folder', () => {
    renderChat();
    expect(clean(agentControl())).toContain('Alpha');
    expect(agentControl().getAttribute('aria-label')).toBe('Agent: Alpha. Change agent');
    expect(clean(folderControl())).toContain('No folder');
    expect(folderControl().dataset.hasFolder).toBe('false');
    expect(folderControl().getAttribute('aria-label')).toBe('Project folder: No folder. Change folder');
  });

  it('shows the folder name once the session has one', () => {
    renderChat({ session: session({ cwd: '/workspace/demo-app', projectName: 'Demo App' }), folderAuto: false });
    expect(clean(folderControl())).toContain('Demo App');
    expect(folderControl().dataset.hasFolder).toBe('true');
    expect(folderControl().title).toBe('/workspace/demo-app');
  });

  it('puts the cursor in the composer when a new session is opened', async () => {
    // Mounted for a session that was just opened: the composer takes the cursor at once.
    const props = renderChat({ focusComposer: true });
    await settle();
    expect(document.activeElement).toBe(textarea());
    expect(props.onComposerFocused).toHaveBeenCalledTimes(1);
  });

  it('lists no folder, the projects, recent folders and a way to browse', async () => {
    renderChat();
    const panel = await openChooser(folderControl());
    expect(panel.parentElement).toBe(document.body);
    expect(panel.getAttribute('role')).toBe('dialog');
    const rows = [...panel.querySelectorAll<HTMLElement>('[data-folder-row]')];
    expect(rows.map((r) => [r.dataset.folderRow, clean(r).replace(/ selected$/, '')])).toEqual([
      ['default', 'No folder Start the session without a working folder.'],
      ['project', 'Demo App /workspace/demo-app'],
      ['project', 'Docs Site /workspace/docs-site'],
      ['recent', 'scratch /workspace/scratch'],
    ]);
    // The folder that is in use is marked, and focus starts on it.
    expect(rows[0].getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(rows[0]);
    // Browsing sits under the scrolling rows, so a long project list never hides it.
    expect(panel.querySelector('[data-setup-rows] [data-folder-chooser]')).toBeNull();
    expect(clean(panel.querySelector('[data-setup-footer]'))).toContain('Choose folder');
  });

  it('offers the agent default in place of no folder for an agent that has one', async () => {
    renderChat({
      agents: [{ ...AGENTS[0], defaultProject: '/workspace/demo-app' }, AGENTS[1]],
      session: session({ cwd: '/workspace/demo-app', projectName: 'Demo App' }),
    });
    const panel = await openChooser(folderControl());
    const first = panel.querySelector<HTMLElement>('[data-folder-row="default"]')!;
    expect(clean(first)).toContain('Agent default: Demo App');
    expect(first.getAttribute('aria-pressed')).toBe('true');
    // The project row with the same folder is not marked: the folder was not chosen.
    expect(rowByText(panel, 'Docs Site').getAttribute('aria-pressed')).toBe('false');
    expect(panel.querySelectorAll('[aria-pressed="true"]').length).toBe(1);
  });

  it('chooses a project and hands the focus back to the composer', async () => {
    const props = renderChat();
    const panel = await openChooser(folderControl());
    rowByText(panel, 'Docs Site').click();
    await settle();
    expect(props.onSelectFolder).toHaveBeenCalledWith('/workspace/docs-site');
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(textarea());
  });

  it('goes back to no folder through the first row', async () => {
    const props = renderChat({
      session: session({ cwd: '/workspace/docs-site', projectName: 'Docs Site' }),
      folderAuto: false,
    });
    const panel = await openChooser(folderControl());
    expect(rowByText(panel, 'Docs Site').getAttribute('aria-pressed')).toBe('true');
    rowByText(panel, 'No folder').click();
    await settle();
    expect(props.onSelectFolder).toHaveBeenCalledWith(null);
  });

  it('does not report a choice when the folder in use is picked again', async () => {
    const props = renderChat();
    const panel = await openChooser(folderControl());
    rowByText(panel, 'No folder').click();
    await settle();
    expect(props.onSelectFolder).not.toHaveBeenCalled();
    expect(popover()).toBeNull();
  });

  it('browses for another folder with the system folder dialog and uses it once checked', async () => {
    const props = renderChat();
    const panel = await openChooser(folderControl());
    folderIpc.pickLocalFolder.mockResolvedValueOnce('/workspace/elsewhere');
    rowByText(panel, 'Choose folder').click();
    await settle();
    expect(folderIpc.pickLocalFolder).toHaveBeenCalledWith('host-local', 'Choose the session folder');
    // Not applied until the folder has been checked where it lives.
    expect(props.onSelectFolder).not.toHaveBeenCalled();
    await settle(180);
    expect(folderIpc.inspectFolder).toHaveBeenCalledWith('host-local', '/workspace/elsewhere');
    expect(props.onSelectFolder).toHaveBeenCalledWith('/workspace/elsewhere');
    expect(popover()).toBeNull();
  });

  it('keeps the folder in use when the browsed folder does not exist, and says why', async () => {
    const props = renderChat();
    const panel = await openChooser(folderControl());
    folderIpc.inspectFolder.mockResolvedValue({ ...found('/workspace/gone'), status: 'missing' });
    folderIpc.pickLocalFolder.mockResolvedValueOnce('/workspace/gone');
    rowByText(panel, 'Choose folder').click();
    await settle(180);
    expect(props.onSelectFolder).not.toHaveBeenCalled();
    expect(popover()).not.toBeNull();
    expect(clean(panel)).toContain('This folder does not exist.');
  });

  it('changes nothing when the folder dialog is cancelled', async () => {
    const props = renderChat();
    const panel = await openChooser(folderControl());
    folderIpc.pickLocalFolder.mockResolvedValueOnce(null);
    rowByText(panel, 'Choose folder').click();
    await settle(180);
    expect(props.onSelectFolder).not.toHaveBeenCalled();
    expect(popover()).not.toBeNull();
  });

  it('lists the agents under their hosts and chooses one', async () => {
    const props = renderChat();
    const panel = await openChooser(agentControl());
    expect([...panel.querySelectorAll('section')].map((s) => s.getAttribute('aria-label'))).toEqual([
      'Host Local',
      'Host Remote',
    ]);
    const current = panel.querySelector<HTMLElement>('[data-agent-id="agent-alpha"]')!;
    expect(current.getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(current);
    expect(clean(rowByText(panel, 'Beta'))).toContain('/p/beta');

    rowByText(panel, 'Beta').click();
    await settle();
    expect(props.onSelectAgent).toHaveBeenCalledWith('agent-beta');
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(textarea());
  });

  it('is usable from the keyboard: arrows move between rows and Esc closes only the chooser', async () => {
    const props = renderChat();
    const panel = await openChooser(folderControl());
    const rows = [...panel.querySelectorAll<HTMLElement>('[data-folder-row]')];
    press('ArrowDown');
    expect(document.activeElement).toBe(rows[1]);
    press('ArrowDown');
    expect(document.activeElement).toBe(rows[2]);
    press('ArrowUp');
    expect(document.activeElement).toBe(rows[1]);
    // The arrows also reach the way to browse for another folder.
    for (let i = 0; i < 3; i += 1) press('ArrowDown');
    expect(clean(document.activeElement)).toBe('Choose folder');

    // The app closes Settings from a window keydown handler; it must not see this key.
    const appHandler = vi.fn();
    window.addEventListener('keydown', appHandler);
    try {
      press('Escape');
    } finally {
      window.removeEventListener('keydown', appHandler);
    }
    expect(popover()).toBeNull();
    expect(appHandler).not.toHaveBeenCalled();
    expect(props.onSelectFolder).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(textarea());
  });

  it('closes on a press outside and opens one chooser at a time', async () => {
    renderChat();
    await openChooser(folderControl());
    agentControl().dispatchEvent(new Event('pointerdown', { bubbles: true }));
    flushSync();
    expect(popover()).toBeNull();
    const panel = await openChooser(agentControl());
    expect(panel.getAttribute('aria-label')).toBe('Session agent');
    expect(document.querySelectorAll('[data-setup-popover]').length).toBe(1);
  });

  it('shows only the resolved model on the button while keeping the default row selected', async () => {
    const props = renderChat({ modelOptions: null, loadingModelOptions: true });
    const trigger = modelTrigger();
    expect(clean(trigger)).toMatch(/^Model\s*▴$/);
    expect(trigger.getAttribute('aria-label')).toContain('Change model');

    props.modelOptions = OPTIONS;
    props.loadingModelOptions = false;
    await settle();
    expect(clean(trigger)).toMatch(/^Alpha Large\s*▴$/);
    expect(trigger.querySelector('.iris-model-label-dense [data-lab-icon]')).not.toBeNull();
    expect(trigger.getAttribute('aria-label')).toContain('Alpha Large');
    trigger.click();
    await settle();
    const row = document.querySelector('[data-picker-default]')!;
    expect(clean(row)).toMatch(/Agent default.*Alpha Large/);
    expect(row.getAttribute('aria-pressed')).toBe('true');
    expect(props.onSelectModel).not.toHaveBeenCalled();
  });

  it('offers the agent default model in the model picker and reports that choice', async () => {
    const props = renderChat({ session: session({ model: 'alpha-small', provider: 'provider-alpha' }) });
    expect(clean(modelTrigger())).toMatch(/^Alpha Small\s*▴$/);
    modelTrigger().click();
    await settle();
    const row = document.querySelector<HTMLElement>('[data-picker-default]')!;
    expect(clean(row)).toContain('Agent default');
    expect(row.getAttribute('aria-pressed')).toBe('false');
    row.click();
    await settle();
    expect(props.onSelectModel).toHaveBeenCalledWith(null);
  });
});

describe('a session that exists on a gateway', () => {
  it('uses the neutral placeholder until the session model is known', async () => {
    const props = renderChat({ session: { ...EXISTING, model: null, provider: null }, modelOptions: null });
    expect(clean(modelTrigger())).toMatch(/^Model\s*▴$/);
    props.session = EXISTING;
    await settle();
    expect(clean(modelTrigger())).toMatch(/^Alpha Large\s*▴$/);
  });

  it('shows the model serving a run ahead of the session model', async () => {
    const run = createInitialRunState({
      runId: 'run-1',
      agentId: EXISTING.agentId,
      sessionId: EXISTING.id,
      userText: 'Review the project.',
    });
    renderChat({
      session: EXISTING,
      activeRun: { ...run, status: 'running', servedModel: 'alpha-small', servedProvider: 'provider-alpha' },
    });
    await settle();
    expect(clean(modelTrigger())).toMatch(/^Alpha Small\s*▴$/);
    expect(modelTrigger().getAttribute('aria-label')).toContain('Alpha Small');
  });

  it('marks the model answering a turn after a fallback without changing the chosen model', async () => {
    const run = createInitialRunState({
      runId: 'run-1',
      agentId: EXISTING.agentId,
      sessionId: EXISTING.id,
      userText: 'Review the project.',
    });
    const props = renderChat({
      session: EXISTING,
      reasoningEffort: 'high',
      activeRun: { ...run, status: 'running', servedModel: 'beta-one', servedProvider: 'provider-beta' },
      fallbackMarker: {
        runId: 'run-1',
        primary: { model: 'alpha-large', provider: 'provider-alpha' },
        serving: { model: 'beta-one', provider: 'provider-beta' },
        reason: 'rate limited',
      },
    });
    await settle();
    const button = modelTrigger();
    expect(button.hasAttribute('data-model-picker-fallback')).toBe(true);
    expect(clean(button)).toMatch(/^⚠\s*Beta One\s*·\s*fallback\s*▴$/);
    expect(button.querySelector('[data-model-id]')?.getAttribute('data-model-id')).toBe('beta-one');
    expect(button.getAttribute('title')).toContain("Alpha Large couldn't respond; this turn is using Beta One");
    // The session's model is still the one chosen.
    expect(button.getAttribute('aria-label')).toMatch(/^Session model: Alpha Large\. Alpha Large couldn't respond; this turn is using Beta One\./);

    // The list opens as usual, with the chosen model marked.
    button.click();
    await settle();
    const current = document.querySelector<HTMLElement>('[data-model-row][data-current="true"]')!;
    expect(current.querySelector('[data-model-id]')?.getAttribute('data-model-id')).toBe('alpha-large');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();

    // Without the marker (a model was picked, or a new turn started) the trigger is plain again.
    props.fallbackMarker = null;
    await settle();
    expect(modelTrigger().hasAttribute('data-model-picker-fallback')).toBe(false);
    expect(clean(modelTrigger())).not.toContain('fallback');
  });

  it('shows the reasoning effort in effect beside the model and applies another level at once', async () => {
    const props = renderChat({ session: EXISTING, reasoningEffort: 'high', folderAuto: false });
    await settle();
    expect(clean(modelTrigger())).toMatch(/^Alpha Large\s*·\s*High\s*▴$/);
    expect(modelTrigger().getAttribute('aria-label')).toContain('reasoning effort: High');

    modelTrigger().click();
    await settle();
    const control = document.querySelector<HTMLElement>('[data-picker-effort]')!;
    expect(control.querySelector('[aria-pressed="true"]')!.textContent!.trim()).toBe('High');
    control.querySelector<HTMLElement>('[data-effort="max"]')!.click();
    await settle();
    expect(props.onSelectModel).toHaveBeenCalledExactlyOnceWith({
      provider: 'provider-alpha',
      model: 'alpha-large',
      reasoningEffort: 'max',
      effortChosen: true,
    });
    expect(document.querySelector('[data-picker-effort]')).toBeNull();
  });

  it('gives a model picked for a session without a level the level the user last chose', async () => {
    const props = renderChat({ session: EXISTING, reasoningEffort: null, usualEffort: 'xhigh', folderAuto: false });
    await settle();
    modelTrigger().click();
    await settle();
    const small = [...document.querySelectorAll<HTMLElement>('[data-model-row]')].find((row) =>
      row.textContent!.includes('Alpha Small'),
    )!;
    small.click();
    await settle();
    expect(props.onSelectModel).toHaveBeenCalledExactlyOnceWith({
      provider: 'provider-alpha',
      model: 'alpha-small',
      reasoningEffort: 'xhigh',
    });
  });

  it('shows no level for a session Iris sent none for', async () => {
    renderChat({ session: EXISTING, reasoningEffort: null, folderAuto: false });
    await settle();
    expect(clean(modelTrigger())).toMatch(/^Alpha Large\s*▴$/);
    modelTrigger().click();
    await settle();
    expect(document.querySelector('[data-picker-effort] [aria-pressed="true"]')).toBeNull();
  });

  it('shows agent and folder as fixed, with the reason on hover', async () => {
    renderChat({ session: EXISTING, folderAuto: false });
    await settle();
    for (const control of [agentControl(), folderControl()]) {
      expect(control.tagName).toBe('SPAN');
      expect(control.hasAttribute('data-fixed')).toBe(true);
      expect(control.className).not.toContain('iris-control');
      expect(control.querySelector('button')).toBeNull();
    }
    expect(clean(agentControl())).toContain('Alpha');
    expect(agentControl().title).toBe(AGENT_FIXED_NOTE);
    expect(clean(folderControl())).toContain('Demo App');
    expect(folderControl().title).toBe(`/workspace/demo-app\n${FOLDER_FIXED_NOTE}`);
    // The same explanation is there for a screen reader.
    expect(clean(folderControl().querySelector('.sr-only'))).toContain(FOLDER_FIXED_NOTE);

    folderControl().click();
    agentControl().click();
    await settle();
    expect(popover()).toBeNull();
  });

  it('says No folder for a session without a recorded folder', async () => {
    renderChat({ session: { ...EXISTING, cwd: null, projectName: 'Unassigned' }, folderAuto: false });
    await settle();
    expect(clean(folderControl())).toContain('No folder');
    expect(folderControl().title).toBe(FOLDER_FIXED_NOTE);
  });

  it('keeps the model picker as the only chooser of that row, without an agent default row', async () => {
    renderChat({ session: EXISTING, folderAuto: false });
    await settle();
    const row = modelTrigger().parentElement!;
    expect(row.querySelectorAll('[aria-haspopup="dialog"]').length).toBe(1);
    modelTrigger().click();
    await settle();
    expect(document.querySelector('[data-picker-default]')).toBeNull();
  });

  it('closes an open chooser and fixes the controls when the first message creates the session', async () => {
    const props = renderChat();
    await openChooser(folderControl());
    props.session = EXISTING;
    await settle();
    expect(popover()).toBeNull();
    expect(folderControl().hasAttribute('data-fixed')).toBe(true);
    expect(agentControl().hasAttribute('data-fixed')).toBe(true);
  });

  it('shows Requested (not confirmed) without a lock icon on unconfirmed HTTP folders and re-evaluates on host switch', async () => {
    // Existing session on an HTTP host whose folder was inferred without gateway confirmation.
    renderChat({
      session: {
        ...EXISTING,
        hostId: 'host-remote',
        agentId: 'agent-beta',
        agentName: 'Beta',
        projectInferred: true,
      },
      hostName: 'Remote',
      folderAuto: false,
    });
    await settle();

    expect(folderControl().getAttribute('data-folder-certainty')).toBe('requested');
    expect(folderControl().querySelector('[data-folder-requested-badge]')?.textContent?.trim()).toBe(
      FOLDER_REQUESTED_LABEL,
    );
    expect(folderControl().title).toContain(FOLDER_REQUESTED_NOTE);
    // Must not render the misleading verified lock icon (sr-only / svg lock absent).
    expect(folderControl().querySelectorAll('svg')).toHaveLength(1); // folder icon only, no lock icon

    // Draft on an HTTP host shows Requested (not confirmed), then clears it when switched to a native local agent.
    document.body.innerHTML = '';
    const props = renderChat({
      session: {
        ...EXISTING,
        id: 'pending-http',
        localOnly: true,
        hostId: 'host-remote',
        agentId: 'agent-beta',
        agentName: 'Beta',
        projectInferred: false,
      },
      hostName: 'Remote',
      folderAuto: false,
    });
    await settle();
    expect(folderControl().getAttribute('data-folder-certainty')).toBe('requested');
    expect(folderControl().querySelector('[data-folder-requested-badge]')).not.toBeNull();
    // Composer target near Send shows `host › agent` when multiple hosts exist.
    expect(document.querySelector('[data-composer-target]')?.textContent?.trim()).toBe('Remote › Beta');

    // Switch the draft to the native local host agent -> certainty re-evaluates cleanly to confirmed.
    props.session = {
      ...props.session,
      hostId: 'host-local',
      agentId: 'agent-alpha',
      agentName: 'Alpha',
    };
    props.hostName = 'Local';
    await settle();
    expect(folderControl().getAttribute('data-folder-certainty')).toBe('confirmed');
    expect(folderControl().querySelector('[data-folder-requested-badge]')).toBeNull();
    expect(document.querySelector('[data-composer-target]')?.textContent?.trim()).toBe('Local › Alpha');
  });
});
