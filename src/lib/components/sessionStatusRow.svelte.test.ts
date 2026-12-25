// @vitest-environment jsdom
/**
 * One sidebar session row in every state: which status symbol it draws, what it is called,
 * the tooltip's status line, the unread title and the title sweep.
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
    model: null,
    provider: null,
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
  opts: { selected?: boolean; density?: SessionDensity; renaming?: boolean } = {},
) {
  document.body.innerHTML = '';
  mounted = mount(SidebarSessionRow, {
    target: document.body,
    props: {
      session: session(overrides),
      selected: opts.selected ?? false,
      busy: false,
      density: opts.density ?? 'comfortable',
      showAgent: true,
      showProject: true,
      renaming: opts.renaming ?? false,
      onSelect: () => {},
      onPinToggle: () => {},
      onOpenMenu: () => {},
      onCommitRename: () => {},
      onCancelRename: () => {},
    },
  });
  flushSync();
  const slot = document.querySelector<HTMLElement>('[data-symbol]');
  const rowButton = document.querySelector<HTMLButtonElement>('button[title]');
  const title = rowButton?.querySelector<HTMLElement>('span.truncate') ?? null;
  return { slot, rowButton, title };
}

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

describe('session row status symbol', () => {
  const states: Array<{
    name: string;
    session: Partial<SessionSummary>;
    symbol: string;
    label: string;
    sweep: boolean;
  }> = [
    {
      name: 'waiting for approval',
      session: { status: 'needs_approval' },
      symbol: 'approval',
      label: 'Waiting for approval',
      sweep: false,
    },
    {
      name: 'failed',
      session: { status: 'error', failure: 'failed' },
      symbol: 'failed',
      label: 'Failed',
      sweep: false,
    },
    {
      name: 'connection lost',
      session: { status: 'error', failure: 'interrupted' },
      symbol: 'failed',
      label: 'Connection lost',
      sweep: false,
    },
    {
      name: 'queued',
      session: { status: 'running', activity: 'queued' },
      symbol: 'queued',
      label: 'Queued',
      sweep: false,
    },
    {
      name: 'thinking',
      session: { status: 'running', activity: 'thinking' },
      symbol: 'thinking',
      label: 'Thinking',
      sweep: true,
    },
    {
      name: 'using a tool',
      session: { status: 'running', activity: 'tool', activityTool: 'terminal' },
      symbol: 'tool',
      label: 'Using terminal',
      sweep: true,
    },
    {
      name: 'writing',
      session: { status: 'running', activity: 'writing' },
      symbol: 'writing',
      label: 'Writing',
      sweep: true,
    },
    {
      name: 'unread',
      session: { unread: true },
      symbol: 'unread',
      label: 'Unread',
      sweep: false,
    },
    {
      name: 'archived',
      session: { archived: true },
      symbol: 'archived',
      label: 'Archived',
      sweep: false,
    },
  ];

  for (const state of states) {
    for (const density of ['comfortable', 'compact'] as SessionDensity[]) {
      it(`${state.name} (${density})`, () => {
        const { slot, rowButton, title } = render(state.session, { density });

        expect(slot?.dataset.symbol).toBe(state.symbol);
        expect(slot?.getAttribute('role')).toBe('status');
        expect(slot?.getAttribute('aria-label')).toBe(state.label);
        expect(slot?.querySelector('svg')?.childElementCount).toBeGreaterThan(0);

        // The tooltip says the status in words on its own line, after the title.
        expect(rowButton?.title.split('\n').slice(0, 2)).toEqual(['Demo session', state.label]);
        expect(title?.classList.contains('title-sweep')).toBe(state.sweep);
      });
    }
  }

  it('draws nothing for a read session but keeps the slot', () => {
    const { slot, rowButton, title } = render();
    expect(slot?.dataset.symbol).toBe('read');
    expect(slot?.childElementCount).toBe(0);
    expect(slot?.hasAttribute('role')).toBe(false);
    expect(document.querySelectorAll('[role="status"]')).toHaveLength(0);
    expect(rowButton?.title.split('\n')).toEqual(['Demo session', 'Alpha · Demo App · main']);
    expect(title?.classList.contains('font-semibold')).toBe(false);
  });

  it('shows an unread title in bold ink, selected or not', () => {
    for (const selected of [false, true]) {
      const { title } = render({ unread: true }, { selected });
      expect(title?.classList.contains('font-semibold')).toBe(true);
      expect(title?.classList.contains('iris-ink')).toBe(true);
    }
  });

  it('sweeps the title of a working session on a selected row too', () => {
    const { title } = render({ status: 'running', activity: 'writing' }, { selected: true });
    expect(title?.classList.contains('title-sweep')).toBe(true);
  });

  it('never uses the agent color for the symbol, and keeps it on the agent name', () => {
    for (const overrides of [{}, { unread: true }, { status: 'running' as const }]) {
      const { slot } = render(overrides);
      expect(slot?.getAttribute('style')).toBeNull();
      expect(slot?.querySelector('[style]')).toBeNull();
      const agent = [...document.querySelectorAll<HTMLElement>('span[style]')].find((el) =>
        el.textContent?.includes('Alpha'),
      );
      expect(agent?.style.getPropertyValue('--agent-color')).not.toBe('');
      expect(agent?.closest('.iris-agent-name')).not.toBeNull();
    }
  });

  it('keeps the symbol while the row is being renamed', () => {
    const { slot } = render({ unread: true }, { renaming: true });
    expect(slot?.dataset.symbol).toBe('unread');
  });
});
