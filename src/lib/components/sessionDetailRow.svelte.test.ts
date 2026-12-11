// @vitest-environment jsdom
/**
 * The detail line of one sidebar session row: the folder icon and project that lead it, and
 * where the agent goes.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionDensity, SessionSummary } from '../types';
import SidebarSessionRow from './SidebarSessionRow.svelte';

function session(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'session-1',
    title: 'Demo session',
    preview: '',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'Demo App',
    cwd: '/workspace/demo-app',
    gitBranch: 'main',
    model: 'provider-alpha/alpha-large',
    provider: 'provider-alpha',
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
    messageCount: 2,
    ...overrides,
  };
}

let mounted: Record<string, unknown> | null = null;

function render(
  overrides: Partial<SessionSummary> = {},
  opts: { showAgent?: boolean; showProject?: boolean; density?: SessionDensity } = {},
) {
  document.body.innerHTML = '';
  mounted = mount(SidebarSessionRow, {
    target: document.body,
    props: {
      session: session(overrides),
      selected: false,
      busy: false,
      density: opts.density ?? 'comfortable',
      showAgent: opts.showAgent ?? true,
      showProject: opts.showProject ?? true,
      renaming: false,
      onSelect: () => {},
      onPinToggle: () => {},
      onOpenMenu: () => {},
      onCommitRename: () => {},
      onCancelRename: () => {},
    },
  });
  flushSync();
  const project = document.querySelector<HTMLElement>('[data-detail="project"]');
  const agent = document.querySelector<HTMLElement>('[data-detail="agent"]');
  const line = (project ?? agent)?.parentElement ?? null;
  return { project, agent, line, folder: line?.querySelector('svg[data-icon="folder"]') ?? null };
}

/** True when `a` comes before `b` in the document. */
function precedes(a: Element, b: Element): boolean {
  return Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
}

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

describe('session row detail line', () => {
  it('leads with a folder icon and the project, then the agent', () => {
    const { project, agent, line, folder } = render();
    expect(folder).not.toBeNull();
    expect(project?.firstElementChild).toBe(folder);
    expect(project?.textContent).toContain('Demo App');
    expect(project?.textContent).toContain('main');
    expect(line?.firstElementChild).toBe(project);
    expect(precedes(project!, agent!)).toBe(true);
    expect(agent?.textContent).toContain('Alpha');
  });

  it('draws the folder in the line\'s own dimmed ink, not the agent color', () => {
    const { project, folder } = render();
    expect(folder?.getAttribute('stroke')).toBe('currentColor');
    expect(project?.style.color).toBe('');
    expect(folder?.closest('[data-detail="agent"]')).toBeNull();
  });

  // A session without a project is named "Unassigned" by the app; an empty name means the same.
  for (const projectName of ['Unassigned', 'unassigned', '  ', '']) {
    it(`shows no folder for a session without a project (${JSON.stringify(projectName)})`, () => {
      const { agent, line, folder } = render({ projectName, cwd: null, gitBranch: null });
      expect(folder).toBeNull();
      expect(document.querySelector('[data-detail="project"]')).toBeNull();
      expect(line?.firstElementChild).toBe(agent);
      expect(line?.textContent).not.toContain('nassigned');
    });
  }

  it('keeps the branch after the agent for a session without a project', () => {
    const { project, agent, line, folder } = render({ projectName: 'Unassigned', cwd: null });
    expect(folder).toBeNull();
    expect(line?.firstElementChild).toBe(agent);
    expect(project?.textContent?.trim()).toBe('main');
  });

  it('shows no folder or project name under a project group header', () => {
    const { project, agent, line, folder } = render({}, { showProject: false });
    expect(folder).toBeNull();
    expect(line?.textContent).not.toContain('Demo App');
    // The branch stays, after the agent as before.
    expect(line?.firstElementChild).toBe(agent);
    expect(project?.textContent?.trim()).toBe('main');
  });

  it('shows the folder and project without the agent under an agent group header', () => {
    const { project, agent, folder } = render({}, { showAgent: false });
    expect(folder).not.toBeNull();
    expect(project?.textContent).toContain('Demo App');
    expect(agent).toBeNull();
  });

  it('keeps the inferred marker and its tooltip beside the project', () => {
    const { project } = render({ projectInferred: true });
    const marker = [...(project?.querySelectorAll<HTMLElement>('span.italic') ?? [])][0];
    expect(marker?.textContent?.trim()).toBe('(inferred)');
    expect(marker?.title).toMatch(/^Inferred from agent default folder/);
    expect(project?.textContent?.replace(/\s+/g, ' ')).toContain('Demo App (inferred) · main');
  });

  it('marks an inferred project in words when the project name is left out', () => {
    const { project, folder } = render({ projectInferred: true }, { showProject: false });
    expect(folder).toBeNull();
    expect(project?.textContent?.replace(/\s+/g, ' ').trim()).toBe('inferred · main');
  });

  it('lets a long project and a long agent name both shrink and truncate', () => {
    const { project, agent, line } = render({
      projectName: 'A very long project name that does not fit',
      agentName: 'An agent with a very long name as well',
    });
    for (const part of [project, agent]) {
      expect(part?.classList.contains('min-w-0')).toBe(true);
      expect(part?.classList.contains('shrink')).toBe(true);
      expect(part?.querySelector('.truncate')).not.toBeNull();
    }
    // The model stays on the right and is never squeezed out.
    const model = line?.lastElementChild;
    expect(model?.classList.contains('ml-auto')).toBe(true);
    expect(model?.classList.contains('shrink-0')).toBe(true);
  });

  it('has no detail line in compact density', () => {
    const { project, agent } = render({}, { density: 'compact' });
    expect(project).toBeNull();
    expect(agent).toBeNull();
  });
});
