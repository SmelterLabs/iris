/**
 * The item sets of the areas that have a right-click menu beyond the chat and the session
 * list: which items each one shows, in which order, and when one is hidden or disabled.
 * The lists are read the way the menu shows them (`normalizeMenu`).
 */
import { describe, expect, it, vi } from 'vitest';
import { normalizeMenu, isSeparator, type MenuEntry, type MenuItem } from '../contextMenu.svelte';
import { modelMenuItems } from './chat';
import { fileEntryMenuItems, type FileEntryMenuInput } from './files';
import { provideRailTabActions, railTabActions, railTabMenuItems } from './rightRail';
import { projectMenuItems } from './sidebar';
import { statusBarMenuItems } from './statusBar';
import {
  SUBAGENT_NEEDS_SESSION_CONNECTION,
  SUBAGENT_NOT_TAKING_STEER,
  subagentMenuItems,
} from './subagents';
import { shellTabMenuItems, terminalMenuItems } from './terminal';

const labels = (entries: MenuEntry[]) =>
  normalizeMenu(entries).map((entry) => (isSeparator(entry) ? '—' : entry.label));
const find = (entries: MenuEntry[], id: string) =>
  normalizeMenu(entries).find((entry): entry is MenuItem => !isSeparator(entry) && entry.id === id);

describe('a file or folder of the Files tab', () => {
  const actions = () => ({
    open: vi.fn(),
    attach: vi.fn(),
    copyPath: vi.fn(),
    copyRelativePath: vi.fn(),
    browse: vi.fn(),
    reveal: vi.fn(),
  });
  const input = (overrides: Partial<FileEntryMenuInput> = {}): FileEntryMenuInput => ({
    kind: 'file',
    location: { agentId: 'agent-alpha', path: '/workspace/demo-app/README.md', base: null, local: true },
    canOpen: true,
    canAttach: true,
    canReveal: true,
    revealTitle: 'Open in the file manager',
    ...overrides,
  });

  it('offers a file: open, attach, the two paths and the file manager', () => {
    expect(labels(fileEntryMenuItems(input(), actions()))).toEqual([
      'Open in Artifacts',
      'Attach to chat',
      '—',
      'Copy path',
      'Copy relative path',
      '—',
      'Reveal in file manager',
    ]);
  });

  it('offers a folder its own view instead of Open', () => {
    const items = fileEntryMenuItems(input({ kind: 'folder' }), actions());
    expect(find(items, 'open')).toBeUndefined();
    expect(labels(items)).toContain('Show only this folder');
  });

  it('shows what cannot be done right now as disabled, with the reason', () => {
    const items = fileEntryMenuItems(
      input({ canOpen: false, canAttach: false, canReveal: false, revealTitle: 'This folder is on another computer' }),
      actions(),
    );
    expect(find(items, 'open')).toMatchObject({ disabled: true, title: 'Iris has no viewer for this kind of file' });
    expect(find(items, 'attach')).toMatchObject({ disabled: true, title: 'Open a chat to attach files' });
    expect(find(items, 'reveal')).toMatchObject({ disabled: true, title: 'This folder is on another computer' });
    expect(find(items, 'copy-absolute')?.disabled).toBeFalsy();
  });

  it('runs the action of the item that was chosen', () => {
    const acts = actions();
    const items = fileEntryMenuItems(input({ kind: 'folder' }), acts);
    void find(items, 'copy-relative')!.run!();
    void find(items, 'browse')!.run!();
    expect(acts.copyRelativePath).toHaveBeenCalledTimes(1);
    expect(acts.browse).toHaveBeenCalledTimes(1);
    expect(acts.copyPath).not.toHaveBeenCalled();
  });

  it('has nothing destructive: the tab does not rename or delete files', () => {
    const items = normalizeMenu(fileEntryMenuItems(input(), actions()));
    expect(items.some((entry) => !isSeparator(entry) && entry.destructive)).toBe(false);
  });
});

describe('the terminal', () => {
  const actions = () => ({
    copy: vi.fn(),
    paste: vi.fn(),
    clear: vi.fn(),
    sendSelection: vi.fn(),
    newShell: vi.fn(),
    endShell: vi.fn(),
  });

  it('lists its items with End shell last, as the destructive one', () => {
    const items = terminalMenuItems({ hasSelection: true, running: true, canSend: true }, actions());
    expect(labels(items)).toEqual([
      'Copy',
      'Paste',
      'Send selection to chat',
      '—',
      'Clear',
      'New shell',
      '—',
      'End shell',
    ]);
    expect(find(items, 'end-shell')?.destructive).toBe(true);
    expect(normalizeMenu(items).filter((entry) => !isSeparator(entry) && entry.disabled)).toEqual([]);
  });

  it('keeps Copy and Send selection visible but off without a selection', () => {
    const items = terminalMenuItems({ hasSelection: false, running: true, canSend: true }, actions());
    expect(find(items, 'copy')?.disabled).toBe(true);
    expect(find(items, 'send-selection')).toMatchObject({
      disabled: true,
      title: 'Select text in the terminal first',
    });
    expect(find(items, 'paste')?.disabled).toBe(false);
  });

  it('says a chat is needed before text can be sent to it', () => {
    const items = terminalMenuItems({ hasSelection: true, running: true, canSend: false }, actions());
    expect(find(items, 'send-selection')).toMatchObject({
      disabled: true,
      title: 'Open a session to send terminal text to its chat',
    });
  });

  it('cannot paste into a shell that has ended, and only closes its sub-tab', () => {
    const items = terminalMenuItems({ hasSelection: false, running: false, canSend: true }, actions());
    expect(find(items, 'paste')).toMatchObject({ disabled: true, title: 'This shell has ended' });
    expect(find(items, 'end-shell')?.label).toBe('Close shell tab');
  });

  it('gives a sub-tab New shell and End shell', () => {
    expect(labels(shellTabMenuItems(true, actions()))).toEqual(['New shell', '—', 'End shell']);
    expect(labels(shellTabMenuItems(false, actions()))).toEqual(['New shell', '—', 'Close shell tab']);
  });
});

describe('a tab of the right rail', () => {
  const handlers = () => ({ closeTab: vi.fn(), closeRail: vi.fn() });

  it('offers Reload and the tab\'s own items while its body is mounted', () => {
    const reload = vi.fn();
    const items = railTabMenuItems(
      {
        label: 'Sandbox',
        selected: true,
        mounted: true,
        actions: { reload: { run: reload }, extra: [{ id: 'open-window', label: 'Open in dedicated window', run: vi.fn() }] },
      },
      handlers(),
    );
    expect(labels(items)).toEqual(['Reload', 'Open in dedicated window', '—', 'Close workspace rail']);
    void find(items, 'reload')!.run!();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('closes a tab behind the one on screen without closing the rail', () => {
    const acts = handlers();
    const items = railTabMenuItems({ label: 'Terminal', selected: false, mounted: true, actions: {} }, acts);
    expect(labels(items)).toEqual(['Close tab']);
    void find(items, 'close-tab')!.run!();
    expect(acts.closeTab).toHaveBeenCalledTimes(1);
    expect(acts.closeRail).not.toHaveBeenCalled();
  });

  it('shows no menu for a tab that was not opened yet', () => {
    const items = railTabMenuItems(
      { label: 'Files', selected: false, mounted: false, actions: { reload: { run: vi.fn() } } },
      handlers(),
    );
    expect(normalizeMenu(items)).toEqual([]);
  });

  it('shows Reload disabled while the tab says it cannot reload', () => {
    const items = railTabMenuItems(
      { label: 'Sandbox', selected: true, mounted: true, actions: { reload: { run: vi.fn(), disabled: true } } },
      handlers(),
    );
    expect(find(items, 'reload')?.disabled).toBe(true);
  });

  it('has no Reload for a tab with nothing to reload', () => {
    const items = railTabMenuItems({ label: 'Terminal', selected: true, mounted: true, actions: null }, handlers());
    expect(labels(items)).toEqual(['Close workspace rail']);
  });

  it('offers Close pane before Close workspace rail while split', () => {
    const closePane = vi.fn();
    const acts = { ...handlers(), closePane };
    const items = railTabMenuItems({ label: 'Files', selected: true, mounted: true, actions: null }, acts);
    expect(labels(items)).toEqual(['Close pane', 'Close workspace rail']);
    void find(items, 'close-pane')!.run!();
    expect(closePane).toHaveBeenCalledTimes(1);
    expect(acts.closeRail).not.toHaveBeenCalled();
  });

  it('keeps what a body provides only while that body is mounted', () => {
    expect(railTabActions('changes')).toBeNull();
    const undo = provideRailTabActions('changes', () => ({ reload: { run: () => {} } }));
    expect(railTabActions('changes')?.reload).toBeTruthy();
    // A later body of the same tab replaces it; the earlier undo then changes nothing.
    const undoNext = provideRailTabActions('changes', () => ({}));
    undo();
    expect(railTabActions('changes')).toEqual({});
    undoNext();
    expect(railTabActions('changes')).toBeNull();
  });
});

describe('the status bar', () => {
  it('copies the figures and lists every item to hide', () => {
    const items = statusBarMenuItems({ usage: 'Context window: 42%', hidden: [] }, { copyUsage: vi.fn(), toggleItem: vi.fn() });
    expect(labels(items)).toEqual([
      'Copy usage figures',
      '—',
      'Hide prompt cache',
      'Hide turn tokens',
      'Hide tokens per second',
      'Hide message count',
      'Hide GPU status',
      'Hide account usage',
      'Hide commits behind',
      'Hide Hermes update note',
      'Hide Hermes version',
      'Hide Iris version',
    ]);
  });

  it('offers to show an item that is hidden', () => {
    const toggle = vi.fn();
    const items = statusBarMenuItems(
      { usage: 'Context window: 42%', hidden: ['cache', 'rate'] },
      { copyUsage: vi.fn(), toggleItem: toggle },
    );
    expect(labels(items)).toContain('Show prompt cache');
    expect(labels(items)).toContain('Show tokens per second');
    expect(labels(items)).toContain('Hide turn tokens');
    expect(labels(items).join(' ')).not.toMatch(/context window/);
    void find(items, 'toggle-cache')!.run!();
    expect(toggle).toHaveBeenCalledWith('cache');
  });

  it('shows Copy usage figures off while no session is in view', () => {
    const items = statusBarMenuItems({ usage: '', hidden: [] }, { copyUsage: vi.fn(), toggleItem: vi.fn() });
    expect(find(items, 'copy-usage')).toMatchObject({ disabled: true, title: 'Open a session to see its figures' });
  });

  it('offers no show or hide where the choice cannot be saved', () => {
    expect(labels(statusBarMenuItems({ usage: 'Context window: 42%', hidden: [] }, { copyUsage: vi.fn() }))).toEqual([
      'Copy usage figures',
    ]);
  });
});

describe('a sub-agent', () => {
  const actions = () => ({
    open: vi.fn(),
    steer: vi.fn(),
    reply: vi.fn(),
    stop: vi.fn(),
    compare: vi.fn(),
    copyOutput: vi.fn(),
  });
  const live = { subagentId: 'sub-a', live: true, acceptingSteer: true, summary: undefined };
  const done = { subagentId: 'sub-b', live: false, acceptingSteer: false, summary: 'Coverage looks solid.' };

  it('offers a running worker everything, with Stop last as the destructive item', () => {
    const items = subagentMenuItems({ worker: live, supported: true, workerCount: 2 }, actions());
    expect(labels(items)).toEqual(['Open stream', 'Steer…', 'Compare…', 'Copy output', '—', 'Stop']);
    expect(find(items, 'stop')).toMatchObject({ destructive: true, disabled: false });
    expect(find(items, 'steer')?.disabled).toBe(false);
    // Nothing has come back from it yet.
    expect(find(items, 'copy-output')).toMatchObject({ disabled: true });
  });

  it('offers Reply and hides Steer and Stop for a worker that has finished', () => {
    const items = subagentMenuItems({ worker: done, supported: true, workerCount: 2 }, actions());
    expect(labels(items)).toEqual(['Open stream', 'Reply…', 'Compare…', 'Copy output']);
    expect(find(items, 'reply')?.disabled).toBe(false);
    expect(find(items, 'copy-output')?.disabled).toBe(false);

    const legacyDone = subagentMenuItems({ worker: done, supported: false, workerCount: 1 }, actions());
    expect(find(legacyDone, 'reply')).toMatchObject({
      disabled: true,
      title: SUBAGENT_NEEDS_SESSION_CONNECTION,
    });
  });

  it('shows Steer and Stop off, with the reason, on a host without the session connection', () => {
    const items = subagentMenuItems({ worker: live, supported: false, workerCount: 1 }, actions());
    expect(find(items, 'steer')).toMatchObject({ disabled: true, title: SUBAGENT_NEEDS_SESSION_CONNECTION });
    expect(find(items, 'stop')).toMatchObject({ disabled: true, title: SUBAGENT_NEEDS_SESSION_CONNECTION });
    // Reading stays available there.
    expect(find(items, 'open-stream')?.disabled).toBeFalsy();
  });

  it('shows Steer off, with the reason, until the worker takes steering', () => {
    // Queued, or between two steps: the steer field of the detail view is off as well.
    const queued = { ...live, acceptingSteer: false };
    const items = subagentMenuItems({ worker: queued, supported: true, workerCount: 1 }, actions());
    expect(find(items, 'steer')).toMatchObject({ disabled: true, title: SUBAGENT_NOT_TAKING_STEER });
    // It can still be stopped.
    expect(find(items, 'stop')).toMatchObject({ disabled: false });
    // Without the session connection that reason comes first.
    const legacy = subagentMenuItems({ worker: queued, supported: false, workerCount: 1 }, actions());
    expect(find(legacy, 'steer')).toMatchObject({ disabled: true, title: SUBAGENT_NEEDS_SESSION_CONNECTION });
  });

  it('offers Compare only with a second worker and a compare view', () => {
    expect(find(subagentMenuItems({ worker: done, supported: true, workerCount: 1 }, actions()), 'compare')).toBeUndefined();
    const withoutView = { ...actions(), compare: null };
    expect(find(subagentMenuItems({ worker: done, supported: true, workerCount: 3 }, withoutView), 'compare')).toBeUndefined();
  });
});

describe('a project header', () => {
  const project = { id: 'demo-app', name: 'Demo App', path: '/workspace/demo-app' };
  const actions = () => ({
    newSession: vi.fn(),
    rename: vi.fn(),
    changeFolder: vi.fn(),
    openInFiles: vi.fn(),
    collapseOthers: vi.fn(),
    remove: vi.fn(),
  });

  it('offers a configured project everything, with Remove last as the destructive item', () => {
    const items = projectMenuItems({ label: 'Demo App', project, canCollapseOthers: true }, actions());
    expect(labels(items)).toEqual([
      'New session here',
      '—',
      'Rename',
      'Change folder…',
      'Open folder in Files',
      '—',
      'Collapse others',
      '—',
      'Remove project',
    ]);
    expect(find(items, 'remove')?.destructive).toBe(true);
  });

  it('offers a group that is no configured project only what applies to it', () => {
    const items = projectMenuItems({ label: 'Unassigned', project: null, canCollapseOthers: true }, actions());
    expect(labels(items)).toEqual(['New session here', '—', 'Collapse others']);
  });

  it('offers Remove from sidebar for an inferred group only', () => {
    const withHide = { ...actions(), hide: vi.fn() };
    const inferred = projectMenuItems({ label: 'notes', project: null, canCollapseOthers: false }, withHide);
    expect(labels(inferred)).toEqual(['New session here', '—', 'Remove from sidebar']);
    expect(find(inferred, 'hide')?.destructive).toBe(true);
    const configured = projectMenuItems({ label: 'Demo App', project, canCollapseOthers: false }, withHide);
    expect(find(configured, 'hide')).toBeUndefined();
  });

  it('hides Collapse others when nothing else is open', () => {
    const items = projectMenuItems({ label: 'Demo App', project, canCollapseOthers: false }, actions());
    expect(find(items, 'collapse-others')).toBeUndefined();
  });

  it('shows Open folder in Files off, with the reason, while it cannot be shown', () => {
    const items = projectMenuItems(
      { label: 'Demo App', project, canCollapseOthers: false, filesBlocked: 'Open a session to browse files in the Files tab' },
      actions(),
    );
    expect(find(items, 'open-in-files')).toMatchObject({
      disabled: true,
      title: 'Open a session to browse files in the Files tab',
    });
  });

  it('moves the group from its menu where it cannot be dragged, but not past the ends', () => {
    const moveUp = vi.fn();
    const moveDown = vi.fn();
    const at = (index: number) =>
      projectMenuItems({ label: 'Demo App', project, canCollapseOthers: false }, { ...actions(), order: { index, count: 3, moveUp, moveDown } });
    expect(labels(at(1)).slice(-4)).toEqual(['Move up', 'Move down', '—', 'Remove project']);
    find(at(1), 'move-up')?.run?.();
    find(at(1), 'move-down')?.run?.();
    expect(moveUp).toHaveBeenCalledOnce();
    expect(moveDown).toHaveBeenCalledOnce();
    expect(find(at(0), 'move-up')?.disabled).toBe(true);
    expect(find(at(2), 'move-down')?.disabled).toBe(true);
  });

  it('leaves out what the list cannot do here', () => {
    const items = projectMenuItems(
      { label: 'Demo App', project, canCollapseOthers: false },
      { newSession: vi.fn(), collapseOthers: vi.fn() },
    );
    expect(labels(items)).toEqual(['New session here']);
  });
});

describe('the model button of the composer', () => {
  const current = { provider: 'provider-a', model: 'model-one' };
  const input = { current, modelName: 'Model One', agentName: 'Alpha', isFavorite: false, isAgentDefault: false, busy: false };
  const actions = () => ({ switchModel: vi.fn(), setAgentDefault: vi.fn(), toggleFavorite: vi.fn() });

  it('offers to switch, to make the model the agent\'s default and to star it', () => {
    const acts = actions();
    const items = modelMenuItems(input, acts);
    expect(labels(items)).toEqual(['Switch model…', '—', 'Set as default for Alpha', 'Add to favorites']);
    void find(items, 'set-agent-default')!.run!();
    void find(items, 'toggle-favorite')!.run!();
    expect(acts.setAgentDefault).toHaveBeenCalledWith(current);
    expect(acts.toggleFavorite).toHaveBeenCalledWith(current);
  });

  it('names the star by what it will do', () => {
    expect(labels(modelMenuItems({ ...input, isFavorite: true }, actions()))).toContain('Remove from favorites');
  });

  it('shows the default item off when the model already is the agent\'s default', () => {
    const item = find(modelMenuItems({ ...input, isAgentDefault: true }, actions()), 'set-agent-default');
    expect(item).toMatchObject({ disabled: true, title: 'Model One already is the default model of Alpha' });
  });

  it('only offers the picker while the model of the session is not known', () => {
    expect(labels(modelMenuItems({ ...input, current: null }, actions()))).toEqual(['Switch model…']);
  });

  it('has no default item where agent settings cannot be saved', () => {
    const items = modelMenuItems(input, { switchModel: vi.fn(), toggleFavorite: vi.fn() });
    expect(labels(items)).toEqual(['Switch model…', '—', 'Add to favorites']);
  });
});
