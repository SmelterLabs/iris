import { describe, expect, it, vi } from 'vitest';
import { normalizeMenu, type MenuItem } from '../contextMenu.svelte';
import type { SessionSummary } from '../types';
import { agentChipMenuItems, sessionLink, sessionMenuItems, type SessionMenuActions } from './sidebar';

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
    gitBranch: null,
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

function actions(overrides: Partial<SessionMenuActions> = {}): SessionMenuActions {
  return {
    pinToggle: vi.fn(),
    unreadToggle: vi.fn(),
    rename: vi.fn(),
    reloadTranscript: null,
    regenerateTitle: vi.fn(),
    canRegenerateTitle: true,
    fork: vi.fn(),
    copyLink: vi.fn(),
    archiveToggle: vi.fn(),
    delete: vi.fn(),
    ...overrides,
  };
}

const shown = (entries: ReturnType<typeof sessionMenuItems>) =>
  normalizeMenu(entries).map((entry) => ('separator' in entry ? '—' : entry.label));
const find = (entries: ReturnType<typeof sessionMenuItems>, id: string) =>
  normalizeMenu(entries).find((entry): entry is MenuItem => !('separator' in entry) && entry.id === id);

describe('session row menu', () => {
  it('offers every session action, with Delete last under a separator', () => {
    const items = sessionMenuItems(session(), actions());
    expect(shown(items)).toEqual([
      'Pin',
      'Mark as unread',
      'Rename',
      'Regenerate title',
      'Fork session',
      'Copy session link',
      'Archive',
      '—',
      'Delete',
    ]);
    expect(find(items, 'delete')!.destructive).toBe(true);
  });

  it('words the toggles by the state of the session', () => {
    const items = sessionMenuItems(session({ pinned: true, unread: true, archived: true }), actions());
    expect(shown(items)).toEqual(expect.arrayContaining(['Unpin', 'Mark as read', 'Unarchive']));
  });

  it('offers Reload transcript only for the session on screen, disabled while it loads', () => {
    expect(shown(sessionMenuItems(session(), actions()))).not.toContain('Reload transcript');
    const items = sessionMenuItems(session(), actions({ reloadTranscript: vi.fn(), loadingHistory: true }));
    expect(shown(items).slice(2, 5)).toEqual(['Rename', 'Reload transcript', 'Regenerate title']);
    expect(find(items, 'reload-transcript')!.disabled).toBe(true);
  });

  it('shows Regenerate title disabled, with the reason, when the gateway cannot name', () => {
    const noBridge = find(sessionMenuItems(session(), actions({ canRegenerateTitle: false })), 'regenerate-title')!;
    expect(noBridge.disabled).toBe(true);
    expect(noBridge.title).toContain('Iris gateway bridge');
    const naming = find(sessionMenuItems(session({ titlePending: true }), actions()), 'regenerate-title')!;
    expect(naming.disabled).toBe(true);
    expect(find(sessionMenuItems(session(), actions()), 'regenerate-title')!.disabled).toBe(false);
  });

  it('offers Clear context only for the session on screen, after Fork session', () => {
    expect(shown(sessionMenuItems(session(), actions()))).not.toContain('Clear context…');
    const clearContext = vi.fn();
    const items = sessionMenuItems(session(), actions({ clearContext }));
    const labels = shown(items);
    expect(labels.slice(labels.indexOf('Fork session'), labels.indexOf('Fork session') + 3)).toEqual([
      'Fork session',
      'Clear context…',
      'Copy session link',
    ]);
    const item = find(items, 'clear-context')!;
    expect(item.disabled).toBe(false);
    expect(item.title).toContain('empty context window');
    void item.run!();
    expect(clearContext).toHaveBeenCalledTimes(1);
    // A new session without a first message has no context to clear.
    expect(shown(sessionMenuItems(session({ localOnly: true }), actions({ clearContext })))).not.toContain(
      'Clear context…',
    );
  });

  it('shows Clear context disabled, with the reason, when it cannot run', () => {
    const reason = 'Wait for the running turn to finish, then clear the context.';
    const item = find(
      sessionMenuItems(session(), actions({ clearContext: vi.fn(), clearContextBlocked: reason })),
      'clear-context',
    )!;
    expect(item.disabled).toBe(true);
    expect(item.title).toBe(reason);
  });

  it('hides what the surrounding view cannot do', () => {
    const items = sessionMenuItems(session(), actions({ unreadToggle: null, regenerateTitle: null }));
    expect(shown(items)).toEqual(['Pin', 'Rename', 'Fork session', 'Copy session link', 'Archive', '—', 'Delete']);
  });

  it('a new session without a first message can only be pinned, renamed or deleted', () => {
    expect(shown(sessionMenuItems(session({ localOnly: true }), actions({ reloadTranscript: vi.fn() })))).toEqual([
      'Pin',
      'Rename',
      '—',
      'Delete',
    ]);
  });

  it('runs the action of the chosen item', () => {
    const act = actions();
    const items = sessionMenuItems(session(), act);
    for (const id of ['pin', 'unread', 'rename', 'regenerate-title', 'fork', 'copy-link', 'archive', 'delete']) {
      void find(items, id)!.run!();
    }
    for (const fn of [act.pinToggle, act.unreadToggle, act.rename, act.regenerateTitle, act.fork, act.copyLink, act.archiveToggle, act.delete]) {
      expect(fn).toHaveBeenCalledTimes(1);
    }
  });

  it('builds a link that names the session, its agent and its host', () => {
    expect(sessionLink(session({ id: 'sess 1/2' }))).toBe(
      'iris://session/sess%201%2F2?agent=agent-alpha&host=host-local',
    );
  });
});

describe('agent chip menu', () => {
  const agent = { id: 'agent-alpha', name: 'Alpha' };

  it('offers a new session, the filter and the two settings pages', () => {
    const openSettings = vi.fn();
    const newSession = vi.fn();
    const toggleFilter = vi.fn();
    const items = agentChipMenuItems(agent, false, { newSession, toggleFilter, openSettings });
    expect(shown(items)).toEqual([
      'New session with Alpha',
      'Show only Alpha',
      '—',
      'Set default model…',
      'Agent settings…',
    ]);
    void find(items, 'new-session')!.run!();
    void find(items, 'filter')!.run!();
    void find(items, 'default-model')!.run!();
    void find(items, 'agent-settings')!.run!();
    expect(newSession).toHaveBeenCalledTimes(1);
    expect(toggleFilter).toHaveBeenCalledTimes(1);
    expect(openSettings.mock.calls).toEqual([['agent-settings'], ['agents']]);
  });

  it('offers to show all agents when the list is already filtered to this one', () => {
    const items = agentChipMenuItems(agent, true, { newSession: vi.fn(), toggleFilter: vi.fn(), openSettings: vi.fn() });
    expect(shown(items)[1]).toBe('Show all agents');
  });

  it('offers to move the chip and to reset the order where chips can be moved', () => {
    const order = {
      index: 0,
      count: 3,
      customized: true,
      moveLeft: vi.fn(),
      moveRight: vi.fn(),
      reset: vi.fn(),
      moveLeftKeys: 'Alt+Left',
      moveRightKeys: 'Alt+Right',
    };
    const items = agentChipMenuItems(agent, false, { newSession: vi.fn(), toggleFilter: vi.fn(), order });
    expect(shown(items)).toEqual([
      'New session with Alpha',
      'Show only Alpha',
      '—',
      'Move left',
      'Move right',
      'Reset agent order',
    ]);
    // The first chip cannot go further left.
    expect(find(items, 'move-left')).toMatchObject({ disabled: true, shortcut: 'Alt+Left' });
    expect(find(items, 'move-right')).toMatchObject({ disabled: false, shortcut: 'Alt+Right' });
    expect(find(items, 'reset-order')!.disabled).toBe(false);
    void find(items, 'move-right')!.run!();
    void find(items, 'reset-order')!.run!();
    expect(order.moveRight).toHaveBeenCalledTimes(1);
    expect(order.reset).toHaveBeenCalledTimes(1);

    const last = agentChipMenuItems(agent, false, {
      newSession: vi.fn(),
      toggleFilter: vi.fn(),
      order: { ...order, index: 2, customized: false },
    });
    expect(find(last, 'move-left')!.disabled).toBe(false);
    expect(find(last, 'move-right')!.disabled).toBe(true);
    expect(find(last, 'reset-order')!.disabled).toBe(true);
  });

  it('leaves the settings items out when Settings cannot be opened from here', () => {
    const items = agentChipMenuItems(agent, false, { newSession: vi.fn(), toggleFilter: vi.fn() });
    expect(shown(items)).toEqual(['New session with Alpha', 'Show only Alpha']);
  });
});
