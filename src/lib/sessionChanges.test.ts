import { describe, expect, it } from 'vitest';
import { failedChanges, type ChangedFile, type SessionChanges } from './changes';
import {
  cleanToolPath,
  completedMutatingToolCount,
  extractSessionFilesFromMessages,
  extractSessionFilesFromRun,
  extractTargetsFromToolCall,
  mergeExtractedSessionFiles,
  mergeSessionTouchedFiles,
  parsePatchTargets,
  reconcileSessionChanges,
  repoUncommittedHint,
  sessionChangeTotals,
  sessionCountLabel,
  sessionFileBadge,
} from './sessionChanges';
import type { ActiveRunState, PersistedMessage } from './types';

function gitFile(path: string, patch: Partial<ChangedFile> = {}): ChangedFile {
  return {
    path,
    oldPath: null,
    kind: 'modified',
    staged: false,
    added: 3,
    deleted: 1,
    binary: false,
    ...patch,
  };
}

function gitChanges(files: ChangedFile[], patch: Partial<SessionChanges> = {}): SessionChanges {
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

function assistantToolMsg(
  calls: Array<{ id: string; name: string; args: Record<string, unknown> | string }>,
): PersistedMessage {
  return {
    role: 'assistant',
    content: '',
    tool_calls: calls.map((call) => ({
      id: call.id,
      type: 'function',
      function: {
        name: call.name,
        arguments: typeof call.args === 'string' ? call.args : JSON.stringify(call.args),
      },
    })),
  };
}

function toolResultMsg(id: string, name: string, content: string): PersistedMessage {
  return { role: 'tool', tool_call_id: id, tool_name: name, content };
}

describe('cleanToolPath', () => {
  it('normalizes Windows backslashes, POSIX slashes, quotes, and dot segments', () => {
    expect(cleanToolPath('  "src\\lib\\..\\app.ts"  ')).toBe('src/app.ts');
    expect(cleanToolPath('C:\\workspace\\demo-app\\src\\..\\README.md')).toBe(
      'C:/workspace/demo-app/README.md',
    );
    expect(cleanToolPath('file:///workspace/demo-app/notes/daily.md')).toBe(
      '/workspace/demo-app/notes/daily.md',
    );
    expect(cleanToolPath('file:///C:/workspace/demo-app/src/app.ts')).toBe(
      'C:/workspace/demo-app/src/app.ts',
    );
    expect(cleanToolPath('./src/app.ts')).toBe('src/app.ts');
  });

  it('rejects empty strings and non-file URLs', () => {
    expect(cleanToolPath('')).toBeNull();
    expect(cleanToolPath('   ')).toBeNull();
    expect(cleanToolPath('https://example.test/file.ts')).toBeNull();
    expect(cleanToolPath('a\nb')).toBeNull();
  });
});

describe('parsePatchTargets', () => {
  it('extracts Update, Add, Delete, and Move to entries from V4A patches', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: src/app.ts',
      '@@ -1,2 +1,2 @@',
      '-old',
      '+new',
      '*** Add File: notes/daily.md',
      '+Hello',
      '*** Delete File: src/legacy.ts',
      '*** Update File: src/oldName.ts',
      '*** Move to: src/newName.ts',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      '*** End Patch',
    ].join('\n');

    expect(parsePatchTargets(patch)).toEqual([
      { path: 'src/app.ts', oldPath: null, action: 'edited' },
      { path: 'notes/daily.md', oldPath: null, action: 'created' },
      { path: 'src/legacy.ts', oldPath: null, action: 'deleted' },
      { path: 'src/newName.ts', oldPath: 'src/oldName.ts', action: 'moved' },
    ]);
  });

  it('extracts modified, created, deleted, and renamed files from unified diffs', () => {
    const diff = [
      '--- a/src/app.ts\t2026-01-01 00:00:00',
      '+++ b/src/app.ts\t2026-01-01 00:00:01',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      '--- /dev/null',
      '+++ b/src/new.ts',
      '@@ -0,0 +1 @@',
      '+export const x = 1;',
      '--- a/src/removed.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-gone',
    ].join('\n');

    expect(parsePatchTargets(diff)).toEqual([
      { path: 'src/app.ts', oldPath: null, action: 'edited' },
      { path: 'src/new.ts', oldPath: null, action: 'created' },
      { path: 'src/removed.ts', oldPath: null, action: 'deleted' },
    ]);
  });
});

describe('extractTargetsFromToolCall', () => {
  it('recognizes standard file-mutating tools and alternative path parameter names', () => {
    expect(extractTargetsFromToolCall('write_file', { path: 'src/app.ts', content: 'x' })).toEqual([
      { path: 'src/app.ts', oldPath: null, action: 'created' },
    ]);
    expect(extractTargetsFromToolCall('edit_file', { file_path: 'src/theme.ts' })).toEqual([
      { path: 'src/theme.ts', oldPath: null, action: 'edited' },
    ]);
    expect(
      extractTargetsFromToolCall('replace_file_content', { TargetFile: 'src\\ui\\button.tsx' }),
    ).toEqual([{ path: 'src/ui/button.tsx', oldPath: null, action: 'edited' }]);
    expect(
      extractTargetsFromToolCall('multi_replace_file_content', { target_file: 'notes/daily.md' }),
    ).toEqual([{ path: 'notes/daily.md', oldPath: null, action: 'edited' }]);
    expect(extractTargetsFromToolCall('delete_file', { filepath: 'src/old.ts' })).toEqual([
      { path: 'src/old.ts', oldPath: null, action: 'deleted' },
    ]);
    expect(
      extractTargetsFromToolCall('move_file', { old_path: 'src/a.ts', new_path: 'src/b.ts' }),
    ).toEqual([{ path: 'src/b.ts', oldPath: 'src/a.ts', action: 'moved' }]);
    expect(
      extractTargetsFromToolCall('rename_file', { source: 'notes/a.md', destination: 'notes/b.md' }),
    ).toEqual([{ path: 'notes/b.md', oldPath: 'notes/a.md', action: 'moved' }]);
    expect(
      extractTargetsFromToolCall('mcp__filesystem__write_file', { path: 'notes/mcp.md' }),
    ).toEqual([{ path: 'notes/mcp.md', oldPath: null, action: 'created' }]);
  });

  it('ignores read-only tools and str_replace_editor view calls', () => {
    expect(extractTargetsFromToolCall('read_file', { path: 'src/app.ts' })).toEqual([]);
    expect(extractTargetsFromToolCall('search_files', { query: 'theme' })).toEqual([]);
    expect(extractTargetsFromToolCall('terminal', { command: 'echo hi' })).toEqual([]);
    expect(
      extractTargetsFromToolCall('str_replace_editor', { command: 'view', path: 'src/app.ts' }),
    ).toEqual([]);
    expect(
      extractTargetsFromToolCall('str_replace_editor', { command: 'create', path: 'src/new.ts' }),
    ).toEqual([{ path: 'src/new.ts', oldPath: null, action: 'created' }]);
  });

  it('supports patch calls with explicit path or patch body without double-counting', () => {
    expect(
      extractTargetsFromToolCall('patch', {
        mode: 'replace',
        path: 'src/app.ts',
        old_string: 'a',
        new_string: 'b',
      }),
    ).toEqual([{ path: 'src/app.ts', oldPath: null, action: 'edited' }]);

    expect(
      extractTargetsFromToolCall('apply_patch', {
        path: 'src/app.ts',
        patch: '*** Begin Patch\n*** Update File: src/app.ts\n*** End Patch',
      }),
    ).toEqual([{ path: 'src/app.ts', oldPath: null, action: 'edited' }]);
  });

  it('extracts paths from plain-text live previews', () => {
    expect(extractTargetsFromToolCall('write_file', 'src/app.ts (42 lines)')).toEqual([
      { path: 'src/app.ts', oldPath: null, action: 'created' },
    ]);
    expect(extractTargetsFromToolCall('patch', 'replace src/theme.ts:12-20')).toEqual([
      { path: 'src/theme.ts', oldPath: null, action: 'edited' },
    ]);
    expect(extractTargetsFromToolCall('move_file', 'src/old.ts -> src/new.ts')).toEqual([
      { path: 'src/new.ts', oldPath: 'src/old.ts', action: 'moved' },
    ]);
    expect(
      extractTargetsFromToolCall('write_file', 'C:\\workspace\\demo-app\\notes\\daily.md'),
    ).toEqual([{ path: 'C:/workspace/demo-app/notes/daily.md', oldPath: null, action: 'created' }]);
  });
});

describe('extractSessionFilesFromMessages & deduplication', () => {
  it('deduplicates repeated edits across relative and absolute paths while preserving edit count and latest action', () => {
    const messages: PersistedMessage[] = [
      assistantToolMsg([
        { id: 'c1', name: 'write_file', args: { path: 'src/app.ts', content: 'v1' } },
        { id: 'c2', name: 'patch', args: { path: '/workspace/demo-app/src/app.ts' } },
        { id: 'c3', name: 'edit_file', args: { file_path: './src/lib/../app.ts' } },
      ]),
      toolResultMsg('c1', 'write_file', '{"ok": true}'),
      toolResultMsg('c2', 'patch', '{"ok": true}'),
      toolResultMsg('c3', 'edit_file', '{"ok": true}'),
    ];

    const { files, callIds } = extractSessionFilesFromMessages(messages, '/workspace/demo-app');
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({
      action: 'edited',
      editCount: 3,
      inProgress: false,
    });
    expect(callIds.has('c1')).toBe(true);
    expect(callIds.has('c3')).toBe(true);
  });

  it('deduplicates Windows paths case-insensitively and handles moves', () => {
    const messages: PersistedMessage[] = [
      assistantToolMsg([
        { id: 'c1', name: 'write_file', args: { path: 'src\\App.ts', content: 'v1' } },
        { id: 'c2', name: 'edit_file', args: { path: 'C:\\Workspace\\Demo-App\\SRC\\app.ts' } },
        { id: 'c3', name: 'move_file', args: { old_path: 'src\\app.ts', new_path: 'src\\main.ts' } },
      ]),
      toolResultMsg('c1', 'write_file', '{"ok": true}'),
      toolResultMsg('c2', 'edit_file', '{"ok": true}'),
      toolResultMsg('c3', 'move_file', '{"ok": true}'),
    ];

    const { files } = extractSessionFilesFromMessages(messages, 'C:\\workspace\\demo-app');
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({
      rawPath: 'src/main.ts',
      action: 'moved',
      editCount: 3,
    });
  });

  it('ignores tool calls whose result reported an error', () => {
    const messages: PersistedMessage[] = [
      assistantToolMsg([
        { id: 'c1', name: 'write_file', args: { path: 'src/failed-json.ts' } },
        { id: 'c2', name: 'patch', args: { path: 'src/failed-text.ts' } },
        { id: 'c3', name: 'write_file', args: { path: 'src/succeeded.ts' } },
      ]),
      toolResultMsg('c1', 'write_file', '{"error": "Permission denied"}'),
      toolResultMsg('c2', 'patch', 'Error: target hunk did not match'),
      toolResultMsg('c3', 'write_file', '{"ok": true}'),
    ];

    const { files } = extractSessionFilesFromMessages(messages, '/workspace/demo-app');
    expect(files.map((f) => f.rawPath)).toEqual(['src/succeeded.ts']);
  });

  it('skips already-known callIds and merges chronological page summaries oldest-first', () => {
    const olderPage = extractSessionFilesFromMessages(
      [
        assistantToolMsg([
          { id: 'c1', name: 'write_file', args: { path: 'src/early.ts' } },
          { id: 'c2', name: 'write_file', args: { path: 'src/shared.ts' } },
        ]),
        toolResultMsg('c1', 'write_file', '{"ok": true}'),
        toolResultMsg('c2', 'write_file', '{"ok": true}'),
      ],
      '/workspace/demo-app',
    );
    const newerPage = extractSessionFilesFromMessages(
      [
        assistantToolMsg([
          { id: 'c2', name: 'write_file', args: { path: 'src/shared.ts' } },
          { id: 'c3', name: 'patch', args: { path: 'src/shared.ts' } },
        ]),
        toolResultMsg('c2', 'write_file', '{"ok": true}'),
        toolResultMsg('c3', 'patch', '{"ok": true}'),
      ],
      '/workspace/demo-app',
      olderPage.callIds,
    );

    const merged = mergeExtractedSessionFiles([olderPage, newerPage], '/workspace/demo-app');
    expect(merged.files.map((f) => f.rawPath)).toEqual(['src/early.ts', 'src/shared.ts']);
    expect(merged.files.find((f) => f.rawPath === 'src/shared.ts')).toMatchObject({
      action: 'edited',
      editCount: 2,
    });
    expect([...merged.callIds].sort()).toEqual(['c1', 'c2', 'c3']);
  });
});

describe('extractSessionFilesFromRun & mergeSessionTouchedFiles', () => {
  it('extracts running and completed live tool calls, skipping errored and already-persisted calls', () => {
    const run = {
      toolCalls: [
        { id: 'persisted-1', tool: 'write_file', preview: 'src/app.ts', status: 'completed', startedAt: 1 },
        { id: 'live-err', tool: 'patch', preview: 'src/bad.ts', status: 'error', startedAt: 2 },
        { id: 'live-ok', tool: 'edit_file', preview: 'src/theme.ts', status: 'completed', startedAt: 3 },
        { id: 'live-run', tool: 'write_file', preview: 'notes/daily.md', status: 'running', startedAt: 4 },
      ],
    } as Pick<ActiveRunState, 'toolCalls'>;

    expect(completedMutatingToolCount(run)).toBe(2);

    const live = extractSessionFilesFromRun(run, '/workspace/demo-app', new Set(['persisted-1']));
    expect(live).toHaveLength(2);
    expect(live[0]).toMatchObject({ rawPath: 'src/theme.ts', action: 'edited', inProgress: false });
    expect(live[1]).toMatchObject({ rawPath: 'notes/daily.md', action: 'created', inProgress: true });

    const persisted = [
      { rawPath: 'src/theme.ts', oldRawPath: null, action: 'created' as const, editCount: 1, lastOrder: 1, inProgress: false },
    ];
    const merged = mergeSessionTouchedFiles(persisted, live, '/workspace/demo-app');
    expect(merged).toHaveLength(2);
    expect(merged.find((f) => f.rawPath === 'src/theme.ts')).toMatchObject({
      action: 'edited',
      editCount: 2,
    });
  });
});

describe('reconcileSessionChanges', () => {
  it('filters out unrelated repo files and attaches git metadata to matching session files', () => {
    const messages: PersistedMessage[] = [
      assistantToolMsg([
        { id: 'c1', name: 'patch', args: { path: 'src/app.ts' } },
        { id: 'c2', name: 'write_file', args: { path: 'notes/daily.md' } },
      ]),
      toolResultMsg('c1', 'patch', '{"ok": true}'),
      toolResultMsg('c2', 'write_file', '{"ok": true}'),
    ];
    const { files } = extractSessionFilesFromMessages(messages, '/workspace/demo-app');
    const repo = gitChanges([
      gitFile('src/app.ts', { kind: 'modified', added: 14, deleted: 4 }),
      gitFile('notes/daily.md', { kind: 'untracked', added: 8, deleted: 0 }),
      gitFile('unrelated/old-draft.md', { kind: 'untracked', added: 100, deleted: 0 }),
      gitFile('package.json', { kind: 'modified', added: 2, deleted: 2 }),
    ]);

    const rows = reconcileSessionChanges(files, repo, '/workspace/demo-app');
    expect(rows.map((r) => r.path)).toEqual(['notes/daily.md', 'src/app.ts']);
    expect(rows[0]).toMatchObject({ source: 'git', gitFile: { kind: 'untracked', added: 8, deleted: 0 } });
    expect(rows[1]).toMatchObject({ source: 'git', gitFile: { kind: 'modified', added: 14, deleted: 4 } });
    expect(sessionChangeTotals(rows)).toEqual({ added: 22, deleted: 4, hasCounts: true });
    expect(sessionCountLabel(rows.length)).toBe('2 changed files');
  });

  it('matches files across Windows case differences and subfolder cwd inside git root', () => {
    const messages: PersistedMessage[] = [
      assistantToolMsg([
        { id: 'c1', name: 'edit_file', args: { path: 'components\\Header.svelte' } },
      ]),
      toolResultMsg('c1', 'edit_file', '{"ok": true}'),
    ];
    const { files } = extractSessionFilesFromMessages(messages, 'C:\\workspace\\demo-app\\src');
    const repo = gitChanges(
      [gitFile('src/components/header.svelte', { kind: 'modified', added: 5, deleted: 2 })],
      { root: 'C:\\workspace\\demo-app' },
    );

    const rows = reconcileSessionChanges(files, repo, 'C:\\workspace\\demo-app\\src');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: 'git',
      path: 'src/components/header.svelte',
      gitFile: { added: 5, deleted: 2 },
    });
  });

  it('distinguishes repo files without a change, files outside repo root, and non-git folders', () => {
    const messages: PersistedMessage[] = [
      assistantToolMsg([
        { id: 'c1', name: 'write_file', args: { path: 'src/committed.ts' } },
        { id: 'c2', name: 'write_file', args: { path: '/workspace/other/notes.md' } },
        { id: 'c3', name: 'delete_file', args: { path: 'src/removed.ts' } },
      ]),
      toolResultMsg('c1', 'write_file', '{"ok": true}'),
      toolResultMsg('c2', 'write_file', '{"ok": true}'),
      toolResultMsg('c3', 'delete_file', '{"ok": true}'),
    ];
    const { files } = extractSessionFilesFromMessages(messages, '/workspace/demo-app');

    // Clean git repo: files inside repo have no current change, outside are `file`.
    const cleanRepoRows = reconcileSessionChanges(files, gitChanges([]), '/workspace/demo-app');
    expect(cleanRepoRows.find((r) => r.path === 'src/committed.ts')).toMatchObject({
      source: 'unchanged',
      gitFile: null,
      action: 'created',
      openPath: '/workspace/demo-app/src/committed.ts',
      openBase: null,
    });
    expect(cleanRepoRows.find((r) => r.path === '/workspace/other/notes.md')).toMatchObject({
      source: 'file',
      gitFile: null,
      openPath: '/workspace/other/notes.md',
      openBase: null,
    });
    expect(cleanRepoRows.find((r) => r.path === 'src/removed.ts')).toMatchObject({
      source: 'unchanged',
      action: 'deleted',
    });
    expect(sessionChangeTotals(cleanRepoRows)).toEqual({ added: 0, deleted: 0, hasCounts: false });

    // Non-git folder: all files are marked `file` and still listed cleanly.
    const nonGitRows = reconcileSessionChanges(
      files,
      failedChanges('not_repo', 'Not a git repository'),
      '/workspace/demo-app',
    );
    expect(nonGitRows).toHaveLength(3);
    expect(nonGitRows.every((r) => r.source === 'file')).toBe(true);
    expect(nonGitRows.find((r) => r.path === 'src/committed.ts')).toBeDefined();
  });

  it('formats quiet badges and repo uncommitted hints', () => {
    expect(sessionFileBadge('created')).toMatchObject({ letter: 'W', tone: 'ok' });
    expect(sessionFileBadge('edited')).toMatchObject({ letter: 'E', tone: 'warn' });
    expect(sessionFileBadge('moved')).toMatchObject({ letter: 'R', tone: 'info' });
    expect(sessionFileBadge('deleted')).toMatchObject({ letter: 'D', tone: 'err' });

    expect(repoUncommittedHint(null)).toBeNull();
    expect(repoUncommittedHint(gitChanges([]))).toBeNull();
    expect(repoUncommittedHint(gitChanges([gitFile('a.ts')]))).toBe('1 uncommitted file in repo');
    expect(repoUncommittedHint(gitChanges([gitFile('a.ts'), gitFile('b.ts')]))).toBe(
      '2 uncommitted files in repo',
    );
    expect(repoUncommittedHint(gitChanges([gitFile('a.ts')], { truncated: true }))).toBe(
      '1+ uncommitted file in repo',
    );
  });
});
