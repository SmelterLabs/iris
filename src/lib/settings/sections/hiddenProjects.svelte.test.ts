// @vitest-environment jsdom
/** Settings → Agents & projects: the Hidden projects list and its Restore button. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HiddenProject } from '../../types';
import AgentsProjectsSection from './AgentsProjectsSection.svelte';

const ipc = vi.hoisted(() => ({
  getWorkspace: vi.fn(),
  restoreProject: vi.fn(),
  listHostProfiles: vi.fn(),
}));
vi.mock('../workspaceIpc', () => ipc);

const HOSTS = [
  { id: 'host-local', name: 'Local Host' },
  { id: 'host-remote', name: 'Remote Host' },
];
const ENTRIES: HiddenProject[] = [
  { name: 'notes', path: '/work/notes', hostId: 'host-remote', hiddenAt: 1 },
  { name: 'Demo App', path: '/workspace/demo-app', hiddenAt: 2 },
];

let component: Record<string, unknown> | null = null;
async function render(hiddenProjects?: HiddenProject[]) {
  ipc.getWorkspace.mockResolvedValue({ hosts: HOSTS, agents: [], projects: [] });
  const target = document.createElement('div');
  document.body.appendChild(target);
  component = mount(AgentsProjectsSection as never, { target, props: { ui: { hiddenProjects } } } as never);
  await vi.waitFor(() => expect(target.textContent).toContain('No projects yet'));
  return target;
}

afterEach(() => {
  if (component) void unmount(component);
  component = null;
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

describe('Hidden projects', () => {
  it('is not there while nothing is hidden', async () => {
    expect((await render()).textContent).not.toContain('Hidden projects');
    expect((await render([])).textContent).not.toContain('Hidden projects');
  });

  it('lists each hidden folder with its host and restores the one chosen', async () => {
    const root = await render(ENTRIES);
    const rows = [...root.querySelectorAll('[data-hidden-project]')];
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('/work/notes');
    expect(rows[0].textContent).toContain('On Remote Host');
    expect(rows[1].textContent).not.toContain('On ');

    ipc.restoreProject.mockRejectedValueOnce({ message: 'This project is no longer hidden.', fields: [] });
    const button = root.querySelector<HTMLButtonElement>('[aria-label="Restore Demo App"]')!;
    button.click();
    await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain('no longer hidden'));
    expect(ipc.restoreProject).toHaveBeenCalledExactlyOnceWith(ENTRIES[1]);

    ipc.restoreProject.mockResolvedValueOnce({ hosts: HOSTS, agents: [], projects: [] });
    button.click();
    await vi.waitFor(() => expect(root.querySelector('[role="alert"]')).toBeNull());
    flushSync();
  });
});
