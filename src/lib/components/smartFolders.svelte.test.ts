// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from '../../App.svelte';
import { sendTurn } from '../attachmentsIpc';
import * as ipc from '../ipc';
import { onEventsMissed } from '../transport';
import type { SessionSummary, SmartFolderRule, UiPreferences } from '../types';

vi.mock('../transport', { spy: true });
vi.mock('../ipc', { spy: true });
vi.mock('../attachmentsIpc', { spy: true });

const checks: SmartFolderRule = {
  id: 'checks', name: 'Checks', titlePrefix: '[Check]', alsoShowInRegular: false, open: false,
};
function session(id: string, title: string, updatedAt: number, projectName = 'Website'): SessionSummary {
  return {
    id, title, updatedAt, projectName, cwd: '/workspace/' + projectName.toLowerCase(),
    agentId: 'local-root', agentName: 'Primary', agentColor: '#6366f1', hostId: 'local',
    preview: '', gitBranch: null, model: null, provider: null, status: 'idle',
    pinned: false, archived: false, createdAt: 1, messageCount: 2, source: 'api_server',
  };
}

let app: ReturnType<typeof mount>;
let rows: SessionSummary[];
let saved: UiPreferences;
let refresh: () => void;
const query = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const folder = 'aside section[aria-label="Smart Folders"]';
const titles = (root = 'aside') => all(root + ' button span.block.truncate').map((s) => s.textContent!.trim());
const headers = () => all('[data-reorder-toggle]').map((el) => el.dataset.reorderToggle);
const button = (label: string) => all('button').find((el) => el.textContent?.trim() === label)!;

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  flushSync();
}

async function open() {
  app = mount(App, { target: document.body });
  await settle();
}

async function settings() {
  query('button[aria-label="Settings"]').click();
  await vi.dynamicImportSettled();
  await settle();
  query('[data-settings-nav="sidebar"]').click();
  flushSync();
}

function input(selector: string, text: string) {
  const field = query<HTMLInputElement>(selector);
  field.value = text;
  field.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  return field;
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  const preview = await vi.importActual<typeof ipc>('../ipc');
  const data = await preview.getAppBootstrap();
  saved = { ...data.config.ui, groupBy: 'project', projectOrderMode: 'recent' };
  vi.mocked(ipc.getAppBootstrap).mockImplementation(async () => ({
    ...data, config: { ...data.config, ui: saved },
  }));
  vi.mocked(ipc.saveUiPreferences).mockImplementation(async (ui) => {
    saved = JSON.parse(JSON.stringify(ui));
    return saved;
  });
  const listeners = new Set<() => void>();
  vi.mocked(onEventsMissed).mockImplementation((fn) => { listeners.add(fn); return () => listeners.delete(fn); });
  refresh = () => listeners.forEach((fn) => fn());
  // One answer brings a host's sessions with its state and its approvals.
  vi.mocked(ipc.listAllSessions).mockImplementation(async () => {
    const pending = await ipc.listPendingApprovals();
    return {
      sessions: rows,
      errors: [],
      health: (await ipc.getHostsHealth())[0],
      approvals: pending.approvals,
      approvalCoverage: pending.coverage,
    };
  });
  vi.mocked(ipc.getSessionMessages).mockResolvedValue([{ id: 1, role: 'user', content: 'Check links' }]);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.patchSession).mockImplementation(async (_, id, patch) => ({
    ...rows.find((s) => s.id === id)!, ...patch,
  }));
  vi.mocked(ipc.subscribeRunEvents).mockResolvedValue(undefined);
  vi.mocked(sendTurn).mockResolvedValue({ runId: 'reply', status: 'running', inputText: 'Continue', images: [] });
  rows = [session('links', '[Check] Links', 1)];
});

afterEach(async () => {
  if (app) await unmount(app);
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('keeps both project previews stable across six completions, opens the original chat and restores all six', async () => {
  const chats = [3, 2, 1].map((n) => session('chat-' + n, 'Draft ' + n, n));
  const baseline = [session('guide', 'Guide', 4, 'Docs'), ...chats];
  rows = baseline;
  await open();
  expect(query(folder)).toBeNull();
  expect(headers()).toEqual(['docs', 'website']);
  expect(titles()).toEqual(['Guide', 'Draft 3', 'Draft 2', 'Draft 1']);
  query('[data-reorder-block="website"] button span.block.truncate').click();
  await settle();
  const composer = input('textarea', 'Keep my draft');
  await settings();
  button('Add folder').click();
  flushSync();
  input('form label:first-child input', ' Checks ');
  input('form label:nth-child(2) input', ' [Check] ');
  button('Save').click();
  await settle();
  expect(saved.smartFolders).toEqual([{ ...checks, id: expect.any(String) }]);
  query('button[aria-label="Settings"]').click();
  await settle();

  const runs = Array.from({ length: 6 }, (_, i) =>
    session('run-' + i, '[Check] Run ' + i, 10 + i, i === 0 ? 'Docs' : 'Website'));
  rows = [...baseline, ...runs.map((s) => ({ ...s, status: 'running' as const }))];
  refresh();
  await settle();
  rows = [...baseline, ...runs.map((s) => ({ ...s, messageCount: 4, updatedAt: s.updatedAt + 10 }))];
  refresh();
  await settle();
  expect(query('textarea')).toBe(composer);
  expect(composer.value).toBe('Keep my draft');
  expect(headers()).toEqual(['docs', 'website']);
  expect(titles()).toEqual(['Guide', 'Draft 3', 'Draft 2', 'Draft 1']);
  expect(query('[data-reorder-toggle="website"]').ariaLabel).toContain('3 sessions');
  expect(query('[data-unread-marker], aside [data-unread]')).toBeNull();
  expect(query(folder + ' button').ariaExpanded).toBe('false');
  expect(query(folder).textContent).toContain('(6)');
  query(folder + ' button').click();
  await settle();
  expect(saved.smartFolders?.[0].open).toBe(true);
  expect(titles(folder)).toEqual(runs.map((s) => s.title).reverse());
  expect(all(folder + ' [data-unread]')).toHaveLength(6);
  query(folder + ' button').click();
  await settle();
  expect(saved.smartFolders?.[0].open).toBe(false);

  input('[aria-label="Search sessions"]', 'Run 0');
  expect(titles()).toEqual(['[Check] Run 0']);
  expect(query(folder)).toBeNull();
  query('aside button span.block.truncate').click();
  await settle();
  expect(ipc.getSessionMessages).toHaveBeenCalledWith('local-root', 'run-0', 200);
  expect(query('h1').textContent).toContain('[Check] Run 0');
  input('[aria-label="Search sessions"]', '');
  await settings();
  button('Remove').click();
  await settle();
  expect(saved.smartFolders).toEqual([]);
  query('button[aria-label="Settings"]').click();
  await settle();
  expect(query(folder)).toBeNull();
  expect(headers()).toEqual(['website', 'docs']);
  // Unread sessions are listed without "Show all", so the open heading needs no marker.
  expect(query('[data-reorder-block="website"] [data-unread-marker]')).toBeNull();
  expect(titles('[data-reorder-block="website"]')).toEqual(runs.slice(1).reverse().map((s) => s.title));
  button('Show all 8 sessions').click();
  flushSync();
  expect(titles()).toEqual([...runs.slice(1).reverse(), ...chats, runs[0], baseline[0]].map((s) => s.title));
  input('textarea', 'Continue').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  expect(sendTurn).toHaveBeenCalledWith('local-root', expect.objectContaining({
    body: { session_id: 'run-0' }, cwd: '/workspace/docs', text: 'Continue',
  }));
  expect(ipc.patchSession).not.toHaveBeenCalled();
});

it('counts unread sessions on the folder header and leaves separated ones off the agent chip', async () => {
  const reports: SmartFolderRule = {
    ...checks, id: 'reports', name: 'Reports', titlePrefix: 'Report', alsoShowInRegular: true,
  };
  const quiet: SmartFolderRule = { ...checks, id: 'quiet', name: 'Quiet', titlePrefix: 'Quiet' };
  saved.smartFolders = [checks, reports, quiet];
  const baseline = [
    session('links', '[Check] Links', 1),
    session('dns', '[Check] DNS', 2),
    { ...session('pinned', '[Check] Pinned', 3), pinned: true },
    session('weekly', 'Report weekly', 4),
    session('notes', 'Notes', 5),
    session('calm', 'Quiet hours', 6),
  ];
  rows = baseline;
  await open();
  const chipBadge = () => query('[data-agent-chip="local-root"] [data-agent-unread]');
  const badge = (id: string) => query(`[data-smart-folder="${id}"] [data-folder-unread]`);
  expect(chipBadge()).toBeNull();
  expect(badge('checks')).toBeNull();

  // Everything but the quiet folder's session gets new messages.
  rows = baseline.map((s) => (s.id === 'calm' ? s : { ...s, messageCount: 4, updatedAt: s.updatedAt + 10 }));
  refresh();
  await settle();
  // Pinned, the shared Reports session and Notes count; the two held in Checks do not.
  expect(chipBadge().textContent?.trim()).toBe('3');
  expect(query('[data-smart-folder="checks"]').ariaExpanded).toBe('false');
  expect(badge('checks').textContent?.trim()).toBe('2');
  expect(query('[data-smart-folder="checks"]').title).toBe('Checks, 2 unread');
  expect(query('[data-smart-folder="checks"]').textContent).toContain(', 2 unread');
  expect(badge('reports').textContent?.trim()).toBe('1');
  expect(badge('quiet')).toBeNull();
  expect(query('[data-smart-folder="quiet"]').title).toBe('Quiet');
  expect(query('[data-smart-folder="quiet"]').textContent).not.toContain('unread');

  query('[data-smart-folder="checks"]').click();
  await settle();
  expect(query('[data-smart-folder="checks"]').ariaExpanded).toBe('true');
  expect(badge('checks').textContent?.trim()).toBe('2');
  expect(all(folder + ' [data-unread]').length).toBeGreaterThanOrEqual(2);
});

it('reports an external approval while collapsed and answers it from the original folder row', async () => {
  saved.smartFolders = [checks];
  vi.mocked(ipc.listPendingApprovals).mockResolvedValue({
    approvals: [{
      agentId: 'local-root', hostId: 'local', sessionId: 'links', requestId: 'req',
      runId: 'run', executionGeneration: 3, tool: 'example', command: null,
      description: 'Verify links', choices: ['once', 'deny'], reason: null,
    }],
    coverage: [{ agentId: 'local-root', hostId: 'local', status: 'current' }],
  });
  vi.mocked(ipc.respondPendingApproval).mockResolvedValue({});
  await open();
  expect(query(folder).textContent).toContain('1 needs approval');
  expect(titles()).toEqual([]);
  query(folder + ' button').click();
  await settle();
  query(folder + ' [data-symbol="approval"]').click();
  await settle();
  // The buttons of a card that just appeared take no click for a moment.
  await vi.advanceTimersByTimeAsync(1000);
  flushSync();
  button('Approve Once').click();
  await settle();
  expect(ipc.respondPendingApproval).toHaveBeenCalledWith('local-root', {
    sessionId: 'links', requestId: 'req', executionGeneration: 3, choice: 'once',
  });
  expect(query(folder).textContent).not.toContain('approval');
  expect(query(folder + ' [data-symbol="approval"]')).toBeNull();
});

it('edits in place, retries failed saves and remembers expansion on reload', async () => {
  saved.smartFolders = [checks];
  await open();
  query(folder + ' button').click();
  await settle();
  await settings();
  button('Edit').click();
  flushSync();
  input('form label:first-child input', '  ');
  button('Save').click();
  await settle();
  expect(query('form').isConnected).toBe(true);
  expect(query('[role="alert"]').textContent).toContain('folder name');
  input('form label:first-child input', 'Reports');
  input('form label:nth-child(2) input', '  ');
  button('Save').click();
  await settle();
  expect(saved.smartFolders?.[0].name).toBe('Checks');
  input('form label:nth-child(2) input', 'Report');
  query('form input[type="checkbox"]').click();
  vi.mocked(ipc.saveUiPreferences).mockRejectedValueOnce(new Error('Disk full'));
  button('Save').click();
  await settle();
  expect(query('section [role="alert"]').textContent).toContain('Disk full');
  expect(query(folder).textContent).toContain('Checks');
  button('Save').click();
  await settle();
  expect(saved.smartFolders).toEqual([{ ...checks, name: 'Reports', titlePrefix: 'Report', open: true, alsoShowInRegular: true }]);
  await unmount(app);
  await open();
  expect(query(folder + ' button').ariaExpanded).toBe('true');
  expect(query(folder).textContent).toContain('Reports');
  expect(query(folder).textContent).toContain('(0)');
  expect(titles()).toEqual(['[Check] Links']);
});

it('writes removal after a pending expansion and leaves the last rule cleared on reload', async () => {
  saved.smartFolders = [checks];
  await open();
  let finish!: () => void;
  vi.mocked(ipc.saveUiPreferences).mockImplementationOnce((ui) => new Promise((resolve) => {
    finish = () => {
      saved = ui as UiPreferences;
      resolve(saved);
    };
  }));
  query(folder + ' button').click();
  await settle();
  await settings();
  button('Remove').click();
  await settle();
  expect(query(folder)).toBeNull();
  expect(ipc.saveUiPreferences).toHaveBeenCalledTimes(1);
  finish();
  await settle();
  expect(saved.smartFolders).toEqual([]);
  await unmount(app);
  await open();
  expect(query(folder)).toBeNull();
  expect(titles()).toEqual(['[Check] Links']);
});

it('keeps overlapping rows independent through search, pin, unpin and rename', async () => {
  saved.density = 'compact';
  saved.groupBy = 'agent';
  saved.smartFolders = [
    { ...checks, open: true },
    { ...checks, open: true, id: 'all', name: 'All checks', titlePrefix: '[', alsoShowInRegular: true },
  ];
  await open();
  const title = rows[0].title;
  expect(titles()).toEqual([title, title]);
  expect(all(folder + ' [data-detail="project"]').map((el) => el.textContent?.trim())).toEqual(['Website', 'Website']);
  expect(all(folder + ' [data-detail="agent"]').map((el) => el.textContent?.trim())).toEqual(['Primary', 'Primary']);
  expect(query('aside').textContent).toContain('in Smart Folders below');
  input('[aria-label="Search sessions"]', 'Links');
  expect(titles()).toEqual([title]);
  input('[aria-label="Search sessions"]', '');
  const pin = async () => {
    query('aside span.block.truncate').dispatchEvent(new MouseEvent('click', { shiftKey: true, bubbles: true }));
    await settle();
  };
  await pin();
  expect(titles()).toEqual([title]);
  expect(titles(folder)).toEqual([]);
  input('[aria-label="Search sessions"]', 'Links');
  expect(titles()).toEqual([title]);
  input('[aria-label="Search sessions"]', '');
  await pin();
  expect(titles(folder)).toEqual([title, title]);
  await settings();
  button('Remove').click();
  await settle();
  query('button[aria-label="Settings"]').click();
  await settle();
  expect(titles(folder)).toEqual([title]);
  expect(titles()).toEqual([title, title]);
  query(folder + ' span.block.truncate').click();
  await settle();
  query(folder + ' [aria-label="Session actions"]').click();
  await settle();
  all('[role="menuitem"]').find((el) => el.textContent?.includes('Rename'))!.click();
  flushSync();
  expect(all('[aria-label="Session title"]')).toHaveLength(1);
  input(folder + ' [aria-label="Session title"]', 'Review links')
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  expect(titles(folder)).toEqual([]);
  expect(titles()).toEqual(['Review links']);
  expect(query('h1').textContent).toContain('Review links');
  expect(ipc.patchSession).toHaveBeenLastCalledWith('local-root', 'links', { title: 'Review links' });
});

it.each(['project', 'agent', 'updated', 'status', 'none'] as const)(
  'applies visibility before counts, search and %s grouping', async (groupBy) => {
    saved.groupBy = groupBy;
    saved.smartFolders = [checks];
    rows.push(
      { ...session('cron', '[Check] Bot', 2), source: 'cron', status: 'needs_approval' },
      { ...session('archive', '[Check] Archived', 3), archived: true },
      ...['tool', 'delegate', 'subagent'].map((source) => ({
        ...session(source, '[Check] Internal', 4), source,
      })),
      session('regular', 'Regular', 5),
    );
    await open();
    expect(titles()).toEqual(['Regular']);
    expect(query(folder).textContent).toContain('(1)');
    expect(query(folder).textContent).not.toContain('approval');
    query('button[aria-label="Grouping, ordering and filters"]').click();
    await settle();
    button('Archived').click();
    button('Bot and cron sessions').click();
    await settle();
    expect(query(folder).textContent).toContain('(3)');
    expect(query(folder).textContent).toContain('1 needs approval');
    expect(titles()).toEqual(['Regular']);
    input('[aria-label="Search sessions"]', '[Check]');
    expect(titles()).toEqual(['[Check] Archived', '[Check] Bot', '[Check] Links']);
  },
);
