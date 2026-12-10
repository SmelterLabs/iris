// @vitest-environment jsdom
/**
 * The Changes tab: every state of the list of changed files, when the list is read again,
 * opening a diff in the Artifacts tab, and saving the project scratchpad.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeArtifact, artifacts, resetArtifacts, shelfFor, type ArtifactsState } from '../artifacts';
import { failedChanges, type ChangeDiff, type ChangedFile, type ChangesStatus, type SessionChanges } from '../changes';
import type { ChangesApi } from '../changesIpc';
import type { RightRailContext } from '../rightRailTabs';
import type { SessionSummary } from '../types';
import ChangesTab from './ChangesTab.svelte';

const SESSION = {
  id: 'session-1',
  agentId: 'agent-alpha',
  cwd: '/workspace/demo-app',
  projectName: 'Demo App',
  status: 'idle',
} as SessionSummary;
const PROJECT = { id: 'demo-app', name: 'Demo App' };
const OTHER_PROJECT = { id: 'docs-site', name: 'Docs Site' };
const SAVE_DELAY = 500;

let mounted: Record<string, unknown> | null = null;

function changed(path: string, patch: Partial<ChangedFile> = {}): ChangedFile {
  return { path, oldPath: null, kind: 'modified', staged: false, added: 2, deleted: 1, binary: false, ...patch };
}

function listing(files: ChangedFile[], patch: Partial<SessionChanges> = {}): SessionChanges {
  return {
    status: 'ok',
    root: '/workspace/demo-app',
    branch: 'main',
    files,
    truncated: false,
    local: true,
    reason: null,
    ...patch,
  };
}

/** A backend that answers from what the test sets, and records what it was asked. */
function backend(initial: { changes?: SessionChanges; notes?: Record<string, string> } = {}) {
  const state = {
    changes: initial.changes ?? listing([]),
    diffs: {} as Record<string, ChangeDiff>,
    notes: { ...(initial.notes ?? {}) } as Record<string, string>,
    failSave: null as string | null,
    failLoad: null as string | null,
    changeCalls: [] as Array<{ agentId: string; cwd: string | null }>,
    diffCalls: [] as Array<{ agentId: string; root: string; path: string }>,
    saves: [] as Array<{ projectId: string; text: string }>,
  };
  const api: ChangesApi = {
    async loadChanges(agentId, cwd) {
      state.changeCalls.push({ agentId, cwd });
      return state.changes;
    },
    async loadDiff(agentId, root, file) {
      state.diffCalls.push({ agentId, root, path: file.path });
      return (
        state.diffs[file.path] ?? {
          status: 'ok',
          path: file.path,
          diff: `diff --git a/${file.path} b/${file.path}\n-old\n+new\n`,
          reason: null,
        }
      );
    },
    async loadNote(projectId) {
      if (state.failLoad) throw new Error(state.failLoad);
      return state.notes[projectId] ?? '';
    },
    async saveNote(projectId, text) {
      if (state.failSave) throw new Error(state.failSave);
      state.saves.push({ projectId, text });
      state.notes[projectId] = text;
    },
  };
  return { api, state };
}

async function settle() {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
    flushSync();
  }
}

function render(
  api: ChangesApi,
  initial: Partial<{ active: boolean; session: SessionSummary | null; project: RightRailContext['project'] }> = {},
) {
  const props = $state({
    active: initial.active ?? true,
    context: {
      session: initial.session === undefined ? SESSION : initial.session,
      project: initial.project === undefined ? PROJECT : initial.project,
    } as RightRailContext,
    api,
    saveDelayMs: SAVE_DELAY,
  });
  mounted = mount(ChangesTab, { target: document.body, props });
  flushSync();
  return props;
}

function close() {
  if (mounted) unmount(mounted);
  mounted = null;
}

const state = () => document.querySelector<HTMLElement>('[data-changes-state]')?.dataset.changesState;
const rows = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[data-change-file]'));
const refreshButton = () => document.querySelector<HTMLButtonElement>('[data-changes-refresh]')!;
const noteBox = () => document.querySelector<HTMLTextAreaElement>('[data-note-input]');
const noteStatus = () => document.querySelector<HTMLElement>('[data-note-status]')?.dataset.noteStatus;

function type(text: string) {
  const box = noteBox()!;
  box.value = text;
  box.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
}

function shelf() {
  let value: ArtifactsState = { shelves: {} };
  artifacts.subscribe((next) => (value = next))();
  return shelfFor(value, 'agent-alpha:session-1');
}

beforeEach(() => {
  vi.useFakeTimers();
  resetArtifacts();
});

afterEach(() => {
  close();
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('changed files: states', () => {
  it('asks for a session to be opened when none is', async () => {
    const { api, state: calls } = backend();
    render(api, { session: null, project: null });
    await settle();
    expect(state()).toBe('no_session');
    expect(calls.changeCalls).toEqual([]);
    expect(refreshButton().disabled).toBe(true);
  });

  it('says so when nothing has changed, and names the branch', async () => {
    const { api } = backend({ changes: listing([]) });
    render(api);
    await settle();
    expect(state()).toBe('clean');
    expect(document.body.textContent).toContain('Nothing differs from the last commit on main.');
    expect(rows()).toEqual([]);
  });

  const cases: Array<[Exclude<ChangesStatus, 'ok'>, string]> = [
    ['not_repo', 'Not a git repository'],
    ['no_git', 'Git is not installed'],
    ['no_folder', 'No project folder'],
    ['no_bridge', 'Changes are not available for this host'],
    ['unreachable', 'Host not reachable'],
    ['error', 'Could not read the changes'],
  ];
  for (const [status, title] of cases) {
    it(`shows a clean state for ${status}`, async () => {
      const { api } = backend({ changes: failedChanges(status, '') });
      render(api);
      await settle();
      expect(state()).toBe(status);
      expect(document.querySelector('[data-changes-state] h3')?.textContent).toBe(title);
      expect(rows()).toEqual([]);
      expect(refreshButton().disabled).toBe(false);
    });
  }

  it('explains a remote host without the plugin in the words the backend sent', async () => {
    const reason = 'Install or update the optional iris-gateway-bridge plugin on that host.';
    const { api } = backend({ changes: failedChanges('no_bridge', reason) });
    render(api);
    await settle();
    expect(document.querySelector('[data-changes-state] p')?.textContent).toBe(reason);
  });
});

describe('changed files: list', () => {
  const FILES = [
    changed('README.md', { added: 4, deleted: 0 }),
    changed('logo.png', { added: null, deleted: null, binary: true }),
    changed('notes/todo.md', { kind: 'untracked', added: 7, deleted: 0 }),
    changed('src/app.ts', { added: 12, deleted: 3 }),
  ];

  it('lists each file with its kind and its counts', async () => {
    const { api, state: calls } = backend({ changes: listing(FILES) });
    render(api);
    await settle();
    expect(calls.changeCalls).toEqual([{ agentId: 'agent-alpha', cwd: '/workspace/demo-app' }]);
    expect(rows().map((row) => row.dataset.changeFile)).toEqual(FILES.map((f) => f.path));
    expect(rows()[2].dataset.changeKind).toBe('untracked');
    expect(rows()[3].querySelector('[data-change-counts]')?.textContent).toContain('+12');
    expect(rows()[3].querySelector('[data-change-counts]')?.textContent).toContain('−3');
    expect(rows()[1].textContent).toContain('binary');
    expect(document.querySelector('[data-changes-count]')?.textContent).toBe('4 changed files');
    expect(document.querySelector('[data-changes-totals]')?.textContent).toContain('+23');
    expect(document.querySelector('[data-changes-branch]')?.textContent?.trim()).toBe('main');
  });

  it('says when the list was cut', async () => {
    const { api } = backend({ changes: listing(FILES, { truncated: true }) });
    render(api);
    await settle();
    expect(document.querySelector('[data-changes-truncated]')).not.toBeNull();
    expect(document.querySelector('[data-changes-count]')?.textContent).toBe('4+ changed files');
  });

  it('opens the diff of a clicked file in the Artifacts tab', async () => {
    const { api, state: calls } = backend({ changes: listing(FILES) });
    let railOpened = 0;
    const { registerArtifactRail } = await import('../artifacts');
    registerArtifactRail(() => (railOpened += 1));
    render(api);
    await settle();
    rows()[3].click();
    await settle();
    expect(calls.diffCalls).toEqual([{ agentId: 'agent-alpha', root: '/workspace/demo-app', path: 'src/app.ts' }]);
    const opened = activeArtifact(shelf());
    expect(opened?.name).toBe('app.ts (diff)');
    expect(opened?.format.language).toBe('diff');
    expect(opened?.text).toContain('+new');
    expect(railOpened).toBe(1);

    // Opening it again replaces it instead of adding a second pill.
    rows()[3].click();
    await settle();
    expect(shelf().items).toHaveLength(1);
  });

  it('says why a diff cannot be shown and opens nothing', async () => {
    const { api, state: calls } = backend({ changes: listing(FILES) });
    calls.diffs['README.md'] = { status: 'denied', path: 'README.md', diff: null, reason: 'Not shown here.' };
    render(api);
    await settle();
    rows()[0].click();
    await settle();
    expect(document.querySelector('[data-changes-diff-error]')?.textContent).toContain('Not shown here.');
    expect(shelf().items).toEqual([]);
    expect(rows()).toHaveLength(4);
  });
});

describe('changed files: when they are read', () => {
  it('reads again on Refresh', async () => {
    const { api, state: calls } = backend({ changes: listing([]) });
    render(api);
    await settle();
    calls.changes = listing([changed('src/app.ts')]);
    refreshButton().click();
    await settle();
    expect(calls.changeCalls).toHaveLength(2);
    expect(rows()).toHaveLength(1);
  });

  it('reads again when a turn of the session finishes, and not while it runs', async () => {
    const { api, state: calls } = backend({ changes: listing([]) });
    const props = render(api);
    await settle();
    props.context = { ...props.context, session: { ...SESSION, status: 'running' } };
    await settle();
    expect(calls.changeCalls).toHaveLength(1);
    calls.changes = listing([changed('src/app.ts')]);
    props.context = { ...props.context, session: { ...SESSION, status: 'idle' } };
    await settle();
    expect(calls.changeCalls).toHaveLength(2);
    expect(rows()).toHaveLength(1);
  });

  it('never reads on a timer', async () => {
    const { api, state: calls } = backend({ changes: listing([]) });
    render(api);
    await settle();
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await settle();
    expect(calls.changeCalls).toHaveLength(1);
  });

  it('waits until the tab is shown, also for a turn that finished meanwhile', async () => {
    const { api, state: calls } = backend({ changes: listing([]) });
    const props = render(api, { active: false });
    await settle();
    expect(calls.changeCalls).toEqual([]);
    props.active = true;
    await settle();
    expect(calls.changeCalls).toHaveLength(1);

    props.active = false;
    props.context = { ...props.context, session: { ...SESSION, status: 'running' } };
    await settle();
    props.context = { ...props.context, session: { ...SESSION, status: 'idle' } };
    await settle();
    expect(calls.changeCalls).toHaveLength(1);
    props.active = true;
    await settle();
    expect(calls.changeCalls).toHaveLength(2);
    // Showing the tab again with nothing new does not read.
    props.active = false;
    await settle();
    props.active = true;
    await settle();
    expect(calls.changeCalls).toHaveLength(2);
  });

  it('starts over for another session', async () => {
    const { api, state: calls } = backend({ changes: listing([changed('src/app.ts')]) });
    const props = render(api);
    await settle();
    props.context = {
      ...props.context,
      session: { ...SESSION, id: 'session-2', cwd: '/workspace/docs-site' },
    };
    await settle();
    expect(calls.changeCalls.at(-1)).toEqual({ agentId: 'agent-alpha', cwd: '/workspace/docs-site' });
    expect(calls.changeCalls).toHaveLength(2);
  });
});

describe('scratchpad', () => {
  it('shows the stored note of the project', async () => {
    const { api } = backend({ notes: { 'demo-app': '# Todo\n' } });
    render(api);
    await settle();
    expect(noteBox()?.value).toBe('# Todo\n');
    expect(noteBox()?.disabled).toBe(false);
    expect(document.body.textContent).toContain('Demo App');
  });

  it('saves once, a moment after the last keystroke', async () => {
    const { api, state: calls } = backend();
    render(api);
    await settle();
    type('a');
    await vi.advanceTimersByTimeAsync(SAVE_DELAY - 100);
    type('ab');
    await vi.advanceTimersByTimeAsync(SAVE_DELAY - 100);
    expect(calls.saves).toEqual([]);
    expect(noteStatus()).toBe('unsaved');
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(calls.saves).toEqual([{ projectId: 'demo-app', text: 'ab' }]);
    expect(noteStatus()).toBe('saved');
  });

  it('saves at once when the rail closes, so nothing typed is lost', async () => {
    const { api, state: calls } = backend();
    render(api);
    await settle();
    type('not saved yet');
    close();
    await settle();
    expect(calls.saves).toEqual([{ projectId: 'demo-app', text: 'not saved yet' }]);

    // Opened again, as after a restart, the note is there.
    render(api);
    await settle();
    expect(noteBox()?.value).toBe('not saved yet');
  });

  it('does not save a note that was not changed', async () => {
    const { api, state: calls } = backend({ notes: { 'demo-app': 'kept' } });
    render(api);
    await settle();
    noteBox()!.dispatchEvent(new Event('blur'));
    close();
    await settle();
    expect(calls.saves).toEqual([]);
  });

  it('keeps one note per project', async () => {
    const { api, state: calls } = backend({ notes: { 'docs-site': 'docs note' } });
    const props = render(api);
    await settle();
    type('demo note');
    props.context = { ...props.context, project: OTHER_PROJECT };
    await settle();
    // What was typed went to the project it was typed for.
    expect(calls.saves).toEqual([{ projectId: 'demo-app', text: 'demo note' }]);
    expect(noteBox()?.value).toBe('docs note');
    await vi.advanceTimersByTimeAsync(SAVE_DELAY * 2);
    await settle();
    expect(calls.saves).toHaveLength(1);
    expect(calls.notes).toEqual({ 'demo-app': 'demo note', 'docs-site': 'docs note' });
  });

  it('reports a failed save and saves on Try again', async () => {
    const { api, state: calls } = backend();
    calls.failSave = 'The note could not be saved: disk full';
    render(api);
    await settle();
    type('important');
    await vi.advanceTimersByTimeAsync(SAVE_DELAY);
    await settle();
    expect(noteStatus()).toBe('save_failed');
    expect(document.body.textContent).toContain('disk full');
    expect(noteBox()?.value).toBe('important');

    calls.failSave = null;
    document.querySelector<HTMLButtonElement>('[data-note-retry]')!.click();
    await settle();
    expect(calls.saves).toEqual([{ projectId: 'demo-app', text: 'important' }]);
    expect(noteStatus()).toBe('saved');
  });

  it('locks the box when the note cannot be read, so it is not overwritten', async () => {
    const { api, state: calls } = backend({ notes: { 'demo-app': 'precious' } });
    calls.failLoad = 'The note could not be read: access denied';
    render(api);
    await settle();
    expect(noteBox()).toBeNull();
    expect(document.querySelector('[data-note-state="load_failed"]')?.textContent).toContain('access denied');
    close();
    await settle();
    expect(calls.saves).toEqual([]);
    expect(calls.notes['demo-app']).toBe('precious');
  });

  it('has no note for a session without a project', async () => {
    const { api } = backend();
    render(api, { project: null });
    await settle();
    expect(noteBox()).toBeNull();
    expect(document.querySelector('[data-note-state="no_project"]')).not.toBeNull();
  });
});
