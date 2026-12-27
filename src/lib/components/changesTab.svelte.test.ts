// @vitest-environment jsdom
/**
 * The Changes tab: `This session` (default) vs `Repo` segmented toggle, session-specific file
 * extraction and cross-referencing, opening diffs vs file previews, turn/tool refresh rules,
 * and saving the project scratchpad.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  activeArtifact,
  artifacts,
  registerArtifactRail,
  resetArtifacts,
  shelfFor,
  type ArtifactsState,
} from '../artifacts';
import {
  failedChanges,
  type ChangeDiff,
  type ChangedFile,
  type ChangesStatus,
  type SessionChanges,
} from '../changes';
import type { ChangesApi, SessionChangeMessagesResult, SessionMessagesPage } from '../changesIpc';
import { railRequests } from '../railRequests.svelte';
import type { RightRailContext, SessionHistoryFiles } from '../rightRailTabs';
import { extractSessionFilesFromMessages } from '../sessionChanges';
import { createRunTiming } from '../turnTiming';
import type { ActiveRunState, PersistedMessage, SessionSummary } from '../types';
import ChangesTab, { _resetChangesScopeForTest } from './ChangesTab.svelte';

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
  return {
    path,
    oldPath: null,
    kind: 'modified',
    staged: false,
    added: 2,
    deleted: 1,
    binary: false,
    ...patch,
  };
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

function toolMessages(
  calls: Array<{ id: string; name: string; args: Record<string, unknown>; result?: string }>,
): PersistedMessage[] {
  return [
    {
      role: 'assistant',
      content: '',
      tool_calls: calls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      })),
    },
    ...calls.map((call) => ({
      role: 'tool',
      tool_call_id: call.id,
      tool_name: call.name,
      content: call.result ?? '{"ok": true}',
    })),
  ];
}

/** A backend that answers from what the test sets, and records what it was asked. */
function backend(
  initial: {
    changes?: SessionChanges;
    messages?: PersistedMessage[];
    messagePages?: Record<string, SessionMessagesPage>;
    changeMessages?:
      | SessionChangeMessagesResult
      | null
      | ((
          agentId: string,
          sessionId: string,
          options?: { beforeCursor?: string | null; limit?: number },
        ) => Promise<SessionChangeMessagesResult | null>);
    notes?: Record<string, string>;
  } = {},
) {
  const state = {
    changes: initial.changes ?? listing([]),
    messages: initial.messages ?? ([] as PersistedMessage[]),
    messagePages: initial.messagePages ?? null,
    diffs: {} as Record<string, ChangeDiff>,
    notes: { ...(initial.notes ?? {}) } as Record<string, string>,
    failSave: null as string | null,
    failLoad: null as string | null,
    changeCalls: [] as Array<{ agentId: string; cwd: string | null }>,
    messageCalls: [] as Array<{ agentId: string; sessionId: string; beforeCursor: string | null }>,
    changeMessageCalls: [] as Array<{
      agentId: string;
      sessionId: string;
      beforeCursor: string | null;
      limit: number | undefined;
    }>,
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
    async loadSessionMessages(agentId, sessionId, options) {
      const beforeCursor = options?.beforeCursor ?? null;
      state.messageCalls.push({ agentId, sessionId, beforeCursor });
      if (state.messagePages) {
        return (
          state.messagePages[beforeCursor ?? 'latest'] ?? {
            messages: [],
            hasMore: false,
            nextCursor: null,
          }
        );
      }
      return state.messages;
    },
    ...('changeMessages' in initial
      ? {
          async loadSessionChangeMessages(agentId, sessionId, options) {
            state.changeMessageCalls.push({
              agentId,
              sessionId,
              beforeCursor: options?.beforeCursor ?? null,
              limit: options?.limit,
            });
            if (typeof initial.changeMessages === 'function') {
              return initial.changeMessages(agentId, sessionId, options);
            }
            return initial.changeMessages ?? null;
          },
        }
      : {}),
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
  initial: Partial<{
    active: boolean;
    session: SessionSummary | null;
    project: RightRailContext['project'];
    activeRun: ActiveRunState | null;
    sessionHistoryFiles: SessionHistoryFiles | null;
    maxHistoryPages: number;
  }> = {},
) {
  const ctx: RightRailContext = {
    session: initial.session === undefined ? SESSION : initial.session,
    project: initial.project === undefined ? PROJECT : initial.project,
    ...(initial.activeRun !== undefined ? { activeRun: initial.activeRun } : {}),
    ...(initial.sessionHistoryFiles !== undefined
      ? { sessionHistoryFiles: initial.sessionHistoryFiles }
      : {}),
  };
  const props = $state({
    active: initial.active ?? true,
    context: ctx,
    api,
    saveDelayMs: SAVE_DELAY,
    ...(initial.maxHistoryPages !== undefined ? { maxHistoryPages: initial.maxHistoryPages } : {}),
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
const activeScope = () =>
  document.querySelector<HTMLElement>('[data-changes-tab]')?.dataset.changesActiveScope;
const scopeButton = (scope: 'session' | 'repo') =>
  document.querySelector<HTMLButtonElement>(`[data-changes-scope="${scope}"]`)!;
const rows = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[data-change-file]'));
const refreshButton = () => document.querySelector<HTMLButtonElement>('[data-changes-refresh]')!;
const noteBox = () => document.querySelector<HTMLTextAreaElement>('[data-note-input]');
const noteStatus = () => document.querySelector<HTMLElement>('[data-note-status]')?.dataset.noteStatus;

function switchTo(scope: 'session' | 'repo') {
  scopeButton(scope).click();
  flushSync();
}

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
  _resetChangesScopeForTest();
});

afterEach(() => {
  close();
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('This session scope (default)', () => {
  const REPO_FILES = [
    changed('README.md', { added: 4, deleted: 0 }),
    changed('notes/unrelated.md', { kind: 'untracked', added: 50, deleted: 0 }),
    changed('src/app.ts', { added: 12, deleted: 3 }),
    changed('src/new.ts', { kind: 'untracked', added: 7, deleted: 0 }),
  ];

  it('defaults to This session and shows only files modified by this session', async () => {
    const { api } = backend({
      changes: listing(REPO_FILES),
      messages: toolMessages([
        { id: 'c1', name: 'patch', args: { path: 'src/app.ts' } },
        { id: 'c2', name: 'write_file', args: { path: 'src/new.ts' } },
      ]),
    });
    render(api);
    await settle();

    expect(activeScope()).toBe('session');
    expect(scopeButton('session').getAttribute('aria-pressed')).toBe('true');
    expect(scopeButton('repo').getAttribute('aria-pressed')).toBe('false');
    expect(rows().map((r) => r.dataset.changeFile)).toEqual(['src/app.ts', 'src/new.ts']);
    expect(rows()[0].dataset.changeKind).toBe('modified');
    expect(rows()[1].dataset.changeKind).toBe('untracked');
    expect(document.querySelector('[data-changes-count]')?.textContent?.trim()).toBe('2 changed files');
    expect(document.querySelector('[data-changes-totals]')?.textContent).toContain('+19');
    expect(document.querySelector('[data-changes-totals]')?.textContent).toContain('−3');
  });

  it('shows empty state with clickable Repo shortcut when session made no edits but repo is dirty', async () => {
    const { api } = backend({ changes: listing(REPO_FILES), messages: [] });
    render(api);
    await settle();

    expect(state()).toBe('session_empty');
    expect(document.querySelector('[data-changes-state] h3')?.textContent).toBe(
      'No files changed in this session',
    );
    expect(document.querySelector('[data-changes-repo-hint]')?.textContent).toContain(
      '4 uncommitted files in repo',
    );

    document.querySelector<HTMLButtonElement>('[data-changes-switch-repo]')!.click();
    flushSync();

    expect(activeScope()).toBe('repo');
    expect(rows().map((r) => r.dataset.changeFile)).toEqual(REPO_FILES.map((f) => f.path));
  });

  it('shows session-edited files cleanly even when the folder is not a git repository', async () => {
    const { api } = backend({
      changes: failedChanges('not_repo', 'Not a git repository'),
      messages: toolMessages([
        { id: 'c1', name: 'write_file', args: { path: 'notes/daily.md' } },
        { id: 'c2', name: 'delete_file', args: { path: 'notes/old.md' } },
      ]),
    });
    let railOpened = 0;
    registerArtifactRail(() => (railOpened += 1));
    render(api);
    await settle();

    expect(state()).toBeUndefined();
    expect(rows().map((r) => r.dataset.changeFile)).toEqual(['notes/daily.md', 'notes/old.md']);
    expect(rows()[0].dataset.changeSource).toBe('file');
    expect(rows()[0].querySelector('[data-change-tag]')?.textContent?.trim()).toBe('file');
    expect(rows()[1].querySelector('[data-change-tag]')?.textContent?.trim()).toBe('deleted');
    expect(document.querySelector('[data-changes-totals]')).toBeNull();

    // Clicking a non-git file opens its workspace preview in Artifacts.
    rows()[0].click();
    await settle();
    expect(railOpened).toBe(1);
    const opened = activeArtifact(shelf());
    expect(opened?.name).toBe('daily.md');
    expect(opened?.path).toBe('/workspace/demo-app/notes/daily.md');

    // Clicking a deleted file shows a clear inline notice instead of opening Artifacts.
    rows()[1].click();
    await settle();
    expect(document.querySelector('[data-changes-diff-error]')?.textContent).toContain('deleted');
    expect(shelf().items).toHaveLength(1);
  });

  it('says committed of a file the chat committed, and not of one whose edit was undone', async () => {
    const { api } = backend({
      messages: toolMessages([
        { id: 'c1', name: 'edit_file', args: { path: 'src/kept.ts' } },
        { id: 'c2', name: 'edit_file', args: { path: 'src/undone.ts' } },
        {
          id: 'c3',
          name: 'terminal',
          args: { command: 'git add src/kept.ts && git commit -m "Keep it"' },
          result: '[main 1a2b3c4] Keep it\n 1 file changed, 2 insertions(+)',
        },
        { id: 'c4', name: 'terminal', args: { command: 'git restore src/undone.ts' }, result: '' },
      ]),
    });
    render(api);
    await settle();
    expect(rows().map((r) => r.querySelector('[data-change-tag]')?.textContent?.trim())).toEqual([
      'committed',
      'no current change',
    ]);
  });

  it('goes back to This session when another tab asks for its files', async () => {
    render(backend().api);
    await settle();
    switchTo('repo');
    railRequests.showSessionChanges();
    flushSync();
    expect(activeScope()).toBe('session');
    expect(railRequests.sessionChanges).toBe(false);
  });

  it('opens a diff for git-matched files and a file preview for session files without a change', async () => {
    const { api, state: calls } = backend({
      changes: listing([changed('src/app.ts', { added: 5, deleted: 1 })]),
      messages: toolMessages([
        { id: 'c1', name: 'patch', args: { path: 'src/app.ts' } },
        { id: 'c2', name: 'write_file', args: { path: 'src/committed.ts' } },
      ]),
    });
    let railOpened = 0;
    registerArtifactRail(() => (railOpened += 1));
    render(api);
    await settle();

    expect(rows().map((r) => r.dataset.changeFile)).toEqual(['src/app.ts', 'src/committed.ts']);
    expect(rows()[1].dataset.changeSource).toBe('unchanged');
    expect(rows()[1].querySelector('[data-change-tag]')?.textContent?.trim()).toBe('no current change');
    expect(rows()[1].title).toContain('Git lists no change for it now.');

    // Git-dirty file opens its diff.
    rows()[0].click();
    await settle();
    expect(calls.diffCalls).toEqual([{ agentId: 'agent-alpha', root: '/workspace/demo-app', path: 'src/app.ts' }]);
    expect(activeArtifact(shelf())?.name).toBe('app.ts (diff)');

    // A file without a change opens as a workspace file preview in Artifacts.
    rows()[1].click();
    await settle();
    expect(activeArtifact(shelf())?.name).toBe('committed.ts');
    expect(activeArtifact(shelf())?.path).toBe('/workspace/demo-app/src/committed.ts');
    expect(railOpened).toBe(2);
  });

  it('shows live activeRun file mutations and refreshes git when a mutating tool finishes', async () => {
    const { api, state: calls } = backend({
      changes: listing([]),
    });
    const props = render(api, {
      sessionHistoryFiles: { sessionKey: 'agent-alpha:session-1', files: [], callIds: new Set() },
      activeRun: {
        runId: 'run-1',
        agentId: 'agent-alpha',
        sessionId: 'session-1',
        sessionKey: 'agent-alpha:session-1',
        userText: 'Edit app',
        attachments: [],
        status: 'running',
        content: '',
        interim: [],
        reasoning: '',
        toolCalls: [
          { id: 'live-1', tool: 'write_file', preview: 'src/live.ts', status: 'running', startedAt: 10 },
        ],
        parts: [],
        pendingApproval: null,
        steers: [],
        pendingSteer: null,
        usage: null,
        servedModel: null,
        servedProvider: null,
        error: null,
        lastSeq: null,
        reconnectAttempts: 0,
        startedAt: 10,
        updatedAt: 10,
        endedAt: null,
        timing: { ...createRunTiming(10), approximate: true },
      } as ActiveRunState,
    });
    await settle();

    // Reused host sessionHistoryFiles without redundant loadSessionMessages fetch.
    expect(calls.messageCalls).toEqual([]);
    expect(rows().map((r) => r.dataset.changeFile)).toEqual(['src/live.ts']);
    expect(rows()[0].querySelector('[data-change-tag]')?.textContent?.trim()).toBe('updating…');
    expect(calls.changeCalls).toHaveLength(1);

    // Completing the live mutating tool triggers a fresh git read.
    calls.changes = listing([changed('src/live.ts', { kind: 'untracked', added: 6, deleted: 0 })]);
    props.context = {
      ...props.context,
      activeRun: {
        ...props.context.activeRun!,
        toolCalls: [
          { id: 'live-1', tool: 'write_file', preview: 'src/live.ts', status: 'completed', startedAt: 10 },
        ],
      },
    };
    await settle();

    expect(calls.changeCalls).toHaveLength(2);
    expect(rows()[0].dataset.changeSource).toBe('git');
    expect(rows()[0].querySelector('[data-change-counts]')?.textContent).toContain('+6');
  });

  it('preserves the chosen scope when switching sessions', async () => {
    const { api } = backend({ changes: listing(REPO_FILES) });
    const props = render(api);
    await settle();

    switchTo('repo');
    expect(activeScope()).toBe('repo');

    props.context = {
      ...props.context,
      session: { ...SESSION, id: 'session-2', cwd: '/workspace/docs-site' },
    };
    await settle();
    expect(activeScope()).toBe('repo');
  });

  it('backfills older history pages on demand for long sessions (>200 messages) without scrolling chat', async () => {
    const latestExtracted = extractSessionFilesFromMessages(
      toolMessages([{ id: 'c-recent', name: 'patch', args: { path: 'src/app.ts' } }]),
      '/workspace/demo-app',
    );
    const { api, state: calls } = backend({
      changes: listing([
        changed('src/early.ts', { added: 6, deleted: 0 }),
        changed('src/app.ts', { added: 12, deleted: 3 }),
      ]),
      messagePages: {
        'cursor-200': {
          messages: toolMessages([{ id: 'c-mid', name: 'edit_file', args: { path: 'src/early.ts' } }]),
          hasMore: true,
          nextCursor: 'cursor-100',
        },
        'cursor-100': {
          messages: toolMessages([
            { id: 'c-earliest', name: 'write_file', args: { path: 'notes/early-note.md' } },
          ]),
          hasMore: false,
          nextCursor: null,
        },
      },
    });

    // While hidden, no older pages are fetched.
    const props = render(api, {
      active: false,
      sessionHistoryFiles: {
        sessionKey: 'agent-alpha:session-1',
        files: latestExtracted.files,
        callIds: latestExtracted.callIds,
        hasMore: true,
        nextCursor: 'cursor-200',
      },
    });
    await settle();
    expect(calls.messageCalls).toEqual([]);

    // Opening the Changes tab backfills older pages and surfaces earlier edits immediately.
    props.active = true;
    await settle();
    expect(calls.messageCalls.map((c) => c.beforeCursor)).toEqual(['cursor-200', 'cursor-100']);
    expect(rows().map((r) => r.dataset.changeFile)).toEqual([
      'notes/early-note.md',
      'src/app.ts',
      'src/early.ts',
    ]);
    expect(document.querySelector('[data-changes-history-truncated]')).toBeNull();
  });

  it('shows a quiet notice when a very long session exceeds the history scan page budget', async () => {
    const latestExtracted = extractSessionFilesFromMessages(
      toolMessages([{ id: 'c-recent', name: 'patch', args: { path: 'src/app.ts' } }]),
      '/workspace/demo-app',
    );
    const { api } = backend({
      changes: listing([changed('src/app.ts')]),
      messagePages: {
        'cursor-400': {
          messages: toolMessages([{ id: 'c-mid', name: 'edit_file', args: { path: 'src/mid.ts' } }]),
          hasMore: true,
          nextCursor: 'cursor-200',
        },
      },
    });

    render(api, {
      maxHistoryPages: 2,
      sessionHistoryFiles: {
        sessionKey: 'agent-alpha:session-1',
        files: latestExtracted.files,
        callIds: latestExtracted.callIds,
        hasMore: true,
        nextCursor: 'cursor-400',
      },
    });
    await settle();

    expect(rows().map((r) => r.dataset.changeFile)).toEqual(['src/app.ts', 'src/mid.ts']);
    expect(document.querySelector('[data-changes-history-truncated]')?.textContent).toContain(
      'most recent 400 messages',
    );
  });

  it('never drops earlier loaded files when manual Refresh is clicked', async () => {
    // Host transcript has scrolled up to include both an earlier edit and a recent edit.
    const hostExtracted = extractSessionFilesFromMessages(
      toolMessages([
        { id: 'c-early', name: 'write_file', args: { path: 'src/early.ts' } },
        { id: 'c-recent', name: 'patch', args: { path: 'src/app.ts' } },
      ]),
      '/workspace/demo-app',
    );
    const { api, state: calls } = backend({
      changes: listing([
        changed('src/early.ts', { added: 4, deleted: 0 }),
        changed('src/app.ts', { added: 12, deleted: 3 }),
        changed('src/newest.ts', { kind: 'untracked', added: 5, deleted: 0 }),
      ]),
      // Manual Refresh returns only the latest 200-message window (missing c-early, adding c-newest).
      messages: toolMessages([
        { id: 'c-recent', name: 'patch', args: { path: 'src/app.ts' } },
        { id: 'c-newest', name: 'write_file', args: { path: 'src/newest.ts' } },
      ]),
    });

    render(api, {
      sessionHistoryFiles: {
        sessionKey: 'agent-alpha:session-1',
        files: hostExtracted.files,
        callIds: hostExtracted.callIds,
        hasMore: false,
        nextCursor: null,
      },
    });
    await settle();
    expect(rows().map((r) => r.dataset.changeFile)).toEqual(['src/app.ts', 'src/early.ts']);
    expect(calls.messageCalls).toEqual([]);

    // Clicking Refresh merges new files without dropping src/early.ts or double-counting src/app.ts.
    refreshButton().click();
    await settle();
    expect(calls.messageCalls).toHaveLength(1);
    expect(rows().map((r) => r.dataset.changeFile)).toEqual([
      'src/app.ts',
      'src/early.ts',
      'src/newest.ts',
    ]);
    expect(rows()[0].title).not.toContain('(2 edits)');
  });

  it('uses single-call bridge change-messages backfill with exact parity and zero paged fetches', async () => {
    const recent = extractSessionFilesFromMessages(
      toolMessages([{ id: 'c-recent', name: 'edit_file', args: { path: 'src/recent.ts' } }]),
      '/workspace/demo-app',
    );
    const olderPage2 = toolMessages([
      { id: 'c-mid', name: 'edit_file', args: { path: 'src/mid.ts' } },
      {
        id: 'c-failed',
        name: 'write_file',
        args: { path: 'src/failed.ts' },
        result: JSON.stringify({ success: false, error: 'permission denied' }),
      },
    ]);
    const olderPage3 = toolMessages([
      { id: 'c-early', name: 'write_file', args: { path: 'src/early.ts' } },
      {
        id: 'c-commit',
        name: 'terminal',
        args: { command: "git add src/early.ts && git commit -m 'init'" },
        result: '[main abc1234] init\n 1 file changed, 1 insertion(+)\n create mode 100644 src/early.ts\n',
      },
    ]);
    const repoChanges = listing([
      changed('src/recent.ts', { added: 3, deleted: 1 }),
      changed('src/mid.ts', { added: 2, deleted: 0 }),
    ]);
    const hostHistory: SessionHistoryFiles = {
      sessionKey: 'agent-alpha:session-1',
      files: recent.files,
      callIds: recent.callIds,
      commits: recent.commits,
      hasMore: true,
      nextCursor: 'cursor-p2',
    };

    // 1. Single-call bridge path (chronological oldest -> newest before cursor-p2).
    const bridgeBackend = backend({
      changes: repoChanges,
      changeMessages: {
        messages: [...olderPage3, ...olderPage2],
        hasMore: true,
      },
      messagePages: {
        'cursor-p2': { messages: olderPage2, hasMore: true, nextCursor: 'cursor-p3' },
        'cursor-p3': { messages: olderPage3, hasMore: false, nextCursor: null },
      },
    });
    render(bridgeBackend.api, { sessionHistoryFiles: hostHistory });
    await settle();

    expect(bridgeBackend.state.changeMessageCalls).toEqual([
      { agentId: 'agent-alpha', sessionId: 'session-1', beforeCursor: 'cursor-p2', limit: 3800 },
    ]);
    expect(bridgeBackend.state.messageCalls).toEqual([]);
    const bridgeSnapshot = rows().map((r) => ({
      file: r.dataset.changeFile,
      source: r.dataset.changeSource,
    }));
    expect(bridgeSnapshot).toEqual([
      { file: 'src/early.ts', source: 'committed' },
      { file: 'src/mid.ts', source: 'git' },
      { file: 'src/recent.ts', source: 'git' },
    ]);
    expect(document.querySelector('[data-changes-history-truncated]')).not.toBeNull();
    close();

    // 2. Paged fallback path (bridge returns null / 404): exact same files & commit classification.
    const fallbackBackend = backend({
      changes: repoChanges,
      changeMessages: null,
      messagePages: {
        'cursor-p2': { messages: olderPage2, hasMore: true, nextCursor: 'cursor-p3' },
        'cursor-p3': { messages: olderPage3, hasMore: false, nextCursor: null },
      },
    });
    const props = render(fallbackBackend.api, { sessionHistoryFiles: hostHistory });
    await settle();

    expect(fallbackBackend.state.changeMessageCalls).toHaveLength(1);
    expect(fallbackBackend.state.messageCalls.map((c) => c.beforeCursor)).toEqual(['cursor-p2', 'cursor-p3']);
    const fallbackSnapshot = rows().map((r) => ({
      file: r.dataset.changeFile,
      source: r.dataset.changeSource,
    }));
    expect(fallbackSnapshot).toEqual(bridgeSnapshot);
    expect(document.querySelector('[data-changes-history-truncated]')).toBeNull();

    // Subsequent cursor shift on the same unbridged session skips re-probing the absent bridge.
    props.context = {
      ...props.context,
      sessionHistoryFiles: { ...hostHistory, nextCursor: 'cursor-p2-shifted' },
    };
    await settle();
    expect(fallbackBackend.state.changeMessageCalls).toHaveLength(1);
    expect(fallbackBackend.state.messageCalls.map((c) => c.beforeCursor)).toContain('cursor-p2-shifted');
  });

  it('discards stale bridge backfill responses when live cursor updates arrive mid-flight', async () => {
    let resolveFirst!: (val: SessionChangeMessagesResult | null) => void;
    let callIndex = 0;
    const { api, state: calls } = backend({
      changes: listing([
        changed('src/stale.ts', { added: 1, deleted: 0 }),
        changed('src/fresh.ts', { added: 1, deleted: 0 }),
      ]),
      changeMessages: () => {
        callIndex += 1;
        if (callIndex === 1) {
          return new Promise<SessionChangeMessagesResult | null>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve({
          messages: toolMessages([{ id: 'c-fresh', name: 'edit_file', args: { path: 'src/fresh.ts' } }]),
          hasMore: false,
        });
      },
    });
    const baseHistory: SessionHistoryFiles = {
      sessionKey: 'agent-alpha:session-1',
      files: [],
      callIds: new Set(),
      hasMore: true,
      nextCursor: 'cursor-1',
    };
    const props = render(api, { sessionHistoryFiles: baseHistory });
    await settle();
    expect(calls.changeMessageCalls).toHaveLength(1);

    // Live turn shifts the cursor before the first bridge request finishes.
    props.context = {
      ...props.context,
      sessionHistoryFiles: { ...baseHistory, nextCursor: 'cursor-2' },
    };
    await settle();
    resolveFirst({
      messages: toolMessages([{ id: 'c-stale', name: 'edit_file', args: { path: 'src/stale.ts' } }]),
      hasMore: false,
    });
    await settle();
    expect(rows().map((r) => r.dataset.changeFile)).toEqual(['src/fresh.ts']);
  });
});

describe('Repo scope: states & list', () => {
  it('asks for a session to be opened when none is', async () => {
    const { api, state: calls } = backend();
    render(api, { session: null, project: null });
    await settle();
    expect(state()).toBe('no_session');
    expect(calls.changeCalls).toEqual([]);
    expect(refreshButton().disabled).toBe(true);
  });

  it('says so when nothing has changed in Repo mode, and names the branch', async () => {
    const { api } = backend({ changes: listing([]) });
    render(api);
    await settle();
    switchTo('repo');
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
    it(`shows a clean state for ${status} in Repo mode`, async () => {
      const { api } = backend({ changes: failedChanges(status, '') });
      render(api);
      await settle();
      switchTo('repo');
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
    switchTo('repo');
    expect(document.querySelector('[data-changes-state] p')?.textContent).toBe(reason);
  });

  const FILES = [
    changed('README.md', { added: 4, deleted: 0 }),
    changed('logo.png', { added: null, deleted: null, binary: true }),
    changed('notes/todo.md', { kind: 'untracked', added: 7, deleted: 0 }),
    changed('src/app.ts', { added: 12, deleted: 3 }),
  ];

  it('lists every repo file with its kind, counts, and Repository label', async () => {
    const { api, state: calls } = backend({ changes: listing(FILES) });
    render(api);
    await settle();
    switchTo('repo');
    expect(calls.changeCalls).toEqual([{ agentId: 'agent-alpha', cwd: '/workspace/demo-app' }]);
    expect(document.querySelector('[data-changes-repo-label]')?.textContent?.trim()).toBe('Repository');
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
    switchTo('repo');
    expect(document.querySelector('[data-changes-truncated]')).not.toBeNull();
    expect(document.querySelector('[data-changes-count]')?.textContent).toBe('4+ changed files');
  });

  it('opens the diff of a clicked file in the Artifacts tab', async () => {
    const { api, state: calls } = backend({ changes: listing(FILES) });
    let railOpened = 0;
    registerArtifactRail(() => (railOpened += 1));
    render(api);
    await settle();
    switchTo('repo');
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
    switchTo('repo');
    rows()[0].click();
    await settle();
    expect(document.querySelector('[data-changes-diff-error]')?.textContent).toContain('Not shown here.');
    expect(shelf().items).toEqual([]);
    expect(rows()).toHaveLength(4);
  });
});

describe('changed files: when they are read', () => {
  it('reads again on Refresh (including session messages)', async () => {
    const { api, state: calls } = backend({ changes: listing([]) });
    render(api);
    await settle();
    calls.changes = listing([changed('src/app.ts')]);
    calls.messages = toolMessages([{ id: 'c1', name: 'edit_file', args: { path: 'src/app.ts' } }]);
    refreshButton().click();
    await settle();
    expect(calls.changeCalls).toHaveLength(2);
    expect(calls.messageCalls).toHaveLength(2);
    expect(rows().map((r) => r.dataset.changeFile)).toEqual(['src/app.ts']);
  });

  it('reads again when a turn of the session finishes, and not while it runs', async () => {
    const { api, state: calls } = backend({ changes: listing([]) });
    const props = render(api);
    await settle();
    props.context = { ...props.context, session: { ...SESSION, status: 'running' } };
    await settle();
    expect(calls.changeCalls).toHaveLength(1);
    calls.changes = listing([changed('src/app.ts')]);
    calls.messages = toolMessages([{ id: 'c1', name: 'write_file', args: { path: 'src/app.ts' } }]);
    props.context = { ...props.context, session: { ...SESSION, status: 'idle' } };
    await settle();
    expect(calls.changeCalls).toHaveLength(2);
    expect(rows().map((r) => r.dataset.changeFile)).toEqual(['src/app.ts']);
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
