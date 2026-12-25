// @vitest-environment jsdom
/** Pinning a document in the running app: it is there in another chat of the project, and after a restart. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import { openInArtifacts, resetArtifacts } from './lib/artifacts';
import * as ipc from './lib/ipc';
import type { AppBootstrap, SessionSummary, UiPreferences } from './lib/types';

vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/artifactsIpc', async (original) => ({
  ...(await original<typeof import('./lib/artifactsIpc')>()),
  previewWorkspaceFile: async (_agentId: string, path: string) => ({
    status: 'ok', name: path, path, size: 7, limit: null, encoding: 'text', content: '# Brief', mime: null, local: true, reason: null,
  }),
}));

const chat = (id: string, cwd: string): SessionSummary => ({
  id, title: id, hostId: 'host-local', agentId: 'agent-alpha', agentName: 'Alpha', agentColor: '#6366f1',
  projectName: cwd.split('/').pop()!, cwd, gitBranch: 'main', model: null, provider: null, preview: '',
  status: 'idle', pinned: false, archived: false, createdAt: 1, updatedAt: 1, messageCount: 0, source: 'api_server',
});
const sessions = [chat('First', '/work/notes'), chat('Second', '/work/notes'), chat('Elsewhere', '/work/other')];
let app: ReturnType<typeof mount> | null = null;

/** The rail's tabs are loaded on demand, so this waits for real time to pass. */
const until = <T,>(read: () => T | null | undefined) =>
  vi.waitFor(() => {
    flushSync();
    const found = read();
    if (!found) throw new Error('not on screen yet');
    return found;
  }, 10_000);
const start = async () => {
  app = mount(App, { target: document.body });
  await until(() => document.querySelector('[data-session-row]'));
};
const stop = async () => {
  if (app) await unmount(app);
  app = null;
  document.body.innerHTML = '';
};
const openChat = async (title: string) => {
  const row = await until(() =>
    [...document.querySelectorAll<HTMLElement>('[data-session-row]')].find((el) => el.textContent?.includes(title)),
  );
  row.querySelector('button')!.click();
  flushSync();
};
const showTab = async (tab: string) =>
  (await until(() => document.querySelector<HTMLButtonElement>(`#right-rail-tab-${tab}`))).click();
const pinned = () => document.querySelector<HTMLElement>('[data-env-section="pinned"]');

beforeEach(() => {
  vi.useFakeTimers();
  resetArtifacts();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions, errors: [] });
  vi.mocked(ipc.getSession).mockImplementation(async (_agentId, id) => sessions.find((s) => s.id === id)!);
  vi.mocked(ipc.getSessionMessages).mockResolvedValue([{ id: 1, role: 'user', content: 'Continue' }]);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listenRunEvents).mockResolvedValue(() => {});
});

afterEach(async () => {
  await stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('keeps a pinned document for every chat of the project, after a restart too', async () => {
  await start();
  await openChat('First');
  openInArtifacts({ path: 'brief.md' });
  (await until(() => document.querySelector<HTMLButtonElement>('[data-artifact-pin]'))).click();
  const saved = await until(() => vi.mocked(ipc.saveUiPreferences).mock.calls.at(-1)?.[0].projectPins?.length
    ? (JSON.parse(JSON.stringify(vi.mocked(ipc.saveUiPreferences).mock.calls.at(-1)![0])) as UiPreferences)
    : null);
  expect(saved.projectPins).toMatchObject([{ projectPath: '/work/notes', path: '/work/notes/brief.md', agentId: 'agent-alpha' }]);
  const before = (await vi.mocked(ipc.getAppBootstrap).mock.results[0].value) as AppBootstrap;

  await stop();
  resetArtifacts();
  vi.mocked(ipc.getAppBootstrap).mockResolvedValue({ ...before, config: { ...before.config, ui: saved } });
  await start();
  await openChat('Second');
  await showTab('environment');
  expect((await until(pinned)).textContent).toContain('brief.md');
  await openChat('Elsewhere');
  await until(() => pinned()?.textContent?.includes('Pinned in other'));
  expect(pinned()!.textContent).not.toContain('brief.md');
}, 30_000);
