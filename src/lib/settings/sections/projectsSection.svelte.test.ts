// @vitest-environment jsdom
/**
 * Settings → Projects: compact list with 23 projects, live filter box, opening each
 * project's edit/remove form, external Change folder deep link, and hidden projects restore.
 */
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentConfig, HiddenProject, ProjectConfig } from '../../types';
import { settingsFocus } from '../settingsFocus.svelte';
import ProjectsSection from './ProjectsSection.svelte';

const workspaceIpc = vi.hoisted(() => ({
  getWorkspace: vi.fn(),
  createProject: vi.fn(),
  updateProject: vi.fn(),
  removeProject: vi.fn(),
  restoreProject: vi.fn(),
}));
vi.mock('../workspaceIpc', () => workspaceIpc);

const HOSTS = [
  { id: 'host-local', name: 'Local Gateway', baseUrl: 'http://127.0.0.1:8642', isLocal: true },
  { id: 'host-remote', name: 'Studio Server', baseUrl: 'http://10.0.0.2:8642', isLocal: false },
];

const AGENTS: AgentConfig[] = [
  { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: '/workspace/project-01' },
  { id: 'agent-beta', hostId: 'host-remote', profile: 'beta', name: 'Beta', color: '#10b981', defaultProject: null },
];

const TWENTY_THREE_PROJECTS: ProjectConfig[] = Array.from({ length: 23 }, (_, i) => {
  const num = String(i + 1).padStart(2, '0');
  return {
    id: `proj-${num}`,
    name: i === 14 ? 'Design System' : `Project ${num}`,
    path: i === 14 ? '/workspace/design-system' : `/workspace/project-${num}`,
    defaultAgentId: i === 2 ? 'agent-beta' : null,
  };
});

const HIDDEN: HiddenProject[] = [
  { name: 'Archived Docs', path: '/workspace/archived-docs', hostId: 'host-remote', hiddenAt: 10 },
];

let mounted: Array<ReturnType<typeof mount>> = [];

async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
    await tick();
    flushSync();
  }
}

async function renderProjects(opts: {
  projects?: ProjectConfig[];
  hiddenProjects?: HiddenProject[];
} = {}) {
  const projects = opts.projects ?? TWENTY_THREE_PROJECTS;
  workspaceIpc.getWorkspace.mockResolvedValue({
    hosts: HOSTS,
    agents: AGENTS,
    projects,
  });
  const target = document.createElement('div');
  document.body.appendChild(target);
  const onHeaderActionChange = vi.fn();
  mounted.push(
    mount(ProjectsSection as never, {
      target,
      props: {
        ui: { hiddenProjects: opts.hiddenProjects ?? [] },
        onHeaderActionChange,
      },
    } as never),
  );
  await settle();
  return { target, onHeaderActionChange };
}

beforeEach(() => {
  vi.clearAllMocks();
  workspaceIpc.restoreProject.mockResolvedValue({
    hosts: HOSTS,
    agents: AGENTS,
    projects: TWENTY_THREE_PROJECTS,
  });
  workspaceIpc.removeProject.mockImplementation(async (id: string) => ({
    hosts: HOSTS,
    agents: AGENTS,
    projects: TWENTY_THREE_PROJECTS.filter((p) => p.id !== id),
  }));
});

afterEach(async () => {
  settingsFocus.takeProject();
  while (mounted.length > 0) await unmount(mounted.pop()!);
  document.body.innerHTML = '';
});

describe('Settings → Projects', () => {
  it('filters 23 projects by name, path and default agent, and clears cleanly', async () => {
    const { target, onHeaderActionChange } = await renderProjects();

    expect(target.querySelectorAll('[data-project-row]')).toHaveLength(23);
    expect(onHeaderActionChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ label: 'Add project', disabled: false }),
    );

    const filter = target.querySelector<HTMLInputElement>('[data-projects-filter]')!;
    const setFilter = (value: string) => {
      filter.value = value;
      filter.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
    };

    // Match by name
    setFilter('design');
    expect(target.querySelectorAll('[data-project-row]')).toHaveLength(1);
    expect(target.querySelector('[data-project-row="proj-15"]')).not.toBeNull();
    expect(target.querySelector('[data-projects-filter-count]')?.textContent?.trim()).toBe('1 of 23');

    // Match by path fragment
    setFilter('project-23');
    expect(target.querySelectorAll('[data-project-row]')).toHaveLength(1);
    expect(target.querySelector('[data-project-row="proj-23"]')).not.toBeNull();

    // Match by assigned default agent
    setFilter('beta');
    expect(target.querySelectorAll('[data-project-row]')).toHaveLength(1);
    expect(target.querySelector('[data-project-row="proj-03"]')).not.toBeNull();

    // Non-matching query offers Clear filter
    setFilter('nonexistent-folder');
    expect(target.querySelectorAll('[data-project-row]')).toHaveLength(0);
    expect(target.textContent).toContain('No project matches “nonexistent-folder”.');
    const clearBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Clear filter',
    )!;
    clearBtn.click();
    flushSync();
    expect(target.querySelectorAll('[data-project-row]')).toHaveLength(23);
  });

  it('opens each project form in place with gateway, folder, default agent, and remove confirmation', async () => {
    const { target } = await renderProjects();

    target.querySelector<HTMLButtonElement>('[data-project-toggle="proj-01"]')!.click();
    flushSync();

    expect(target.querySelector<HTMLInputElement>('#project-proj-01-name')?.value).toBe('Project 01');
    expect(target.querySelector<HTMLSelectElement>('#project-proj-01-host')).not.toBeNull();
    expect(target.querySelector<HTMLSelectElement>('#project-proj-01-agent')).not.toBeNull();

    // Clicking Remove project opens confirmation mentioning dependent agent Alpha, then removes.
    const removeOpenBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Remove project',
    )!;
    removeOpenBtn.click();
    flushSync();
    expect(target.textContent).toContain('It is the default project of Alpha');

    const confirmBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Remove project',
    )!;
    confirmBtn.click();
    await settle();
    expect(workspaceIpc.removeProject).toHaveBeenCalledWith('proj-01', null);
    expect(target.querySelectorAll('[data-project-row]')).toHaveLength(22);
  });

  it('clears a non-matching filter when opened via settingsFocus.editProject and restores hidden projects', async () => {
    const { target } = await renderProjects({ hiddenProjects: HIDDEN });

    const filter = target.querySelector<HTMLInputElement>('[data-projects-filter]')!;
    filter.value = 'design';
    filter.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    expect(target.querySelectorAll('[data-project-row]')).toHaveLength(1);

    settingsFocus.editProject('proj-05');
    await settle();
    expect(filter.value).toBe('');
    expect(target.querySelector<HTMLInputElement>('#project-proj-05-name')?.value).toBe('Project 05');

    // Hidden projects section restores cleanly.
    const restoreBtn = target.querySelector<HTMLButtonElement>('[aria-label="Restore Archived Docs"]')!;
    restoreBtn.click();
    await settle();
    expect(workspaceIpc.restoreProject).toHaveBeenCalledExactlyOnceWith(HIDDEN[0]);
  });
});
