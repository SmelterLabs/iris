import { describe, expect, it, vi } from 'vitest';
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

describe('extractSessionFilesFromMessages large-payload fast path', () => {
  const bigPad = 'a'.repeat(16_384);
  const bs = String.fromCharCode(92);

  it('never confuses decoy path keys inside large content or nested objects with top-level path', () => {
    const decoy = '{"path":"src/decoy.ts","file_path":"src/decoy2.ts"}';
    const messages: PersistedMessage[] = [
      assistantToolMsg([
        {
          id: 'c1',
          name: 'write_file',
          args: `{"content":${JSON.stringify(decoy + bigPad)},"path":"src/real-after.ts"}`,
        },
        {
          id: 'c2',
          name: 'write_file',
          args: `{"path":"src/real-before.ts","meta":{"path":"src/nested-decoy.ts"},"content":${JSON.stringify(bigPad + decoy)}}`,
        },
        {
          id: 'c3',
          name: 'edit_file',
          args: `{"${bs}u0070ath":"src/escaped-key.ts","old_string":${JSON.stringify(bigPad)},"new_string":${JSON.stringify(bigPad + '//x')}}`,
        },
      ]),
      toolResultMsg('c1', 'write_file', `{"ok":true,"summary":${JSON.stringify(bigPad)}}`),
      toolResultMsg('c2', 'write_file', `{"ok":true,"summary":${JSON.stringify(bigPad)}}`),
      toolResultMsg('c3', 'edit_file', `{"ok":true,"diff":${JSON.stringify(bigPad)}}`),
    ];

    const { files } = extractSessionFilesFromMessages(messages, '/workspace/demo-app');
    expect(files.map((f) => f.rawPath)).toEqual([
      'src/real-after.ts',
      'src/real-before.ts',
      'src/escaped-key.ts',
    ]);
  });

  it('decodes escaped Windows backslashes, quotes, and Unicode paths in large args', () => {
    const winPath = ['C:', 'workspace', 'demo-app', 'src', 'nested', '"quoted"', 'file.ts'].join(bs);
    const unicodePathJson = `src/caf${bs}u00e9/${bs}u65e5${bs}u672c${bs}u8a9e.ts`;
    const messages: PersistedMessage[] = [
      assistantToolMsg([
        {
          id: 'c1',
          name: 'write_file',
          args: `{"content":${JSON.stringify(bigPad)},"path":${JSON.stringify(winPath)}}`,
        },
        {
          id: 'c2',
          name: 'write_file',
          args: `{"content":${JSON.stringify(bigPad)},"path":"${unicodePathJson}"}`,
        },
      ]),
      toolResultMsg('c1', 'write_file', '{"ok":true}'),
      toolResultMsg('c2', 'write_file', '{"ok":true}'),
    ];

    const { files } = extractSessionFilesFromMessages(
      messages,
      ['C:', 'workspace', 'demo-app'].join(bs),
    );
    expect(files.map((f) => f.rawPath)).toEqual([
      'C:/workspace/demo-app/src/nested/"quoted"/file.ts',
      'src/café/日本語.ts',
    ]);
  });

  it('detects trailing errors after huge output while ignoring decoy error text inside strings', () => {
    const hugeOut = 'x'.repeat(65_536);
    const decoyOut =
      '{"exit_code":1,"ok":false,"error":"fake","status":"failed"}' + hugeOut;
    const messages: PersistedMessage[] = [
      assistantToolMsg([
        { id: 'f1', name: 'write_file', args: { path: 'src/fail-exit.ts' } },
        { id: 'f2', name: 'write_file', args: { path: 'src/fail-ok.ts' } },
        { id: 'f3', name: 'write_file', args: { path: 'src/fail-err.ts' } },
        { id: 'f4', name: 'write_file', args: { path: 'src/fail-success.ts' } },
        { id: 'f5', name: 'write_file', args: { path: 'src/fail-status.ts' } },
        { id: 'f6', name: 'write_file', args: { path: 'src/fail-obj-err.ts' } },
        { id: 'f7', name: 'write_file', args: { path: 'src/fail-plain.ts' } },
        { id: 'ok1', name: 'write_file', args: { path: 'src/ok-decoy.ts' } },
        { id: 'ok2', name: 'write_file', args: { path: 'src/ok-dup-key.ts' } },
        { id: 'ok3', name: 'write_file', args: { path: 'src/ok-plain.ts' } },
      ]),
      toolResultMsg('f1', 'write_file', `{"output":${JSON.stringify(hugeOut)},"exit_code":1}`),
      toolResultMsg('f2', 'write_file', `{"output":${JSON.stringify(hugeOut)},"ok":false}`),
      toolResultMsg('f3', 'write_file', `{"output":${JSON.stringify(hugeOut)},"error":"disk full"}`),
      toolResultMsg(
        'f4',
        'write_file',
        `{"output":${JSON.stringify(hugeOut)},"success":false,"message":"permission denied"}`,
      ),
      toolResultMsg('f5', 'write_file', `{"output":${JSON.stringify(hugeOut)},"status":"FAILED"}`),
      toolResultMsg('f6', 'write_file', `{"output":${JSON.stringify(hugeOut)},"error":{"code":500}}`),
      toolResultMsg('f7', 'write_file', `Error: write failed\n${hugeOut}`),
      toolResultMsg('ok1', 'write_file', `{"output":${JSON.stringify(decoyOut)},"ok":true,"exit_code":0}`),
      toolResultMsg('ok2', 'write_file', `{"error":"earlier","output":${JSON.stringify(hugeOut)},"error":""}`),
      toolResultMsg('ok3', 'write_file', `Wrote file successfully\n${hugeOut}`),
    ];

    const { files } = extractSessionFilesFromMessages(messages, '/workspace/demo-app');
    expect(files.map((f) => f.rawPath)).toEqual([
      'src/ok-decoy.ts',
      'src/ok-dup-key.ts',
      'src/ok-plain.ts',
    ]);
  });

  it('preserves multi-file apply_patch, batch paths, replace-mode patch, and malformed large JSON', () => {
    const bigPatch = [
      '*** Begin Patch',
      '*** Add File: src/added.ts',
      `+${bigPad}`,
      '*** Update File: src/updated.ts',
      '+line',
      '*** Delete File: src/deleted.ts',
      '*** End Patch',
    ].join('\n');
    const messages: PersistedMessage[] = [
      assistantToolMsg([
        { id: 'p1', name: 'apply_patch', args: JSON.stringify({ patch: bigPatch }) },
        {
          id: 'p2',
          name: 'patch',
          args: JSON.stringify({ path: 'src/replace-only.ts', old_string: bigPad, new_string: bigPad + '//y' }),
        },
        {
          id: 'p3',
          name: 'delete_file',
          args: JSON.stringify({ paths: ['src/batch-a.ts', 'src/batch-b.ts'], note: bigPad }),
        },
        {
          id: 'bad1',
          name: 'write_file',
          args: `{"path":"src/malformed-nl.ts","content":"line1\n${bigPad}"}`,
        },
        {
          id: 'bad2',
          name: 'write_file',
          args: `{"path":"src/malformed-cr.ts","content":"line1\r${bigPad}"}`,
        },
        {
          id: 'bad3',
          name: 'write_file',
          args: `{"path":"src/trailing-comma.ts","content":${JSON.stringify(bigPad)},}`,
        },
      ]),
      toolResultMsg('p1', 'apply_patch', '{"ok":true}'),
      toolResultMsg('p2', 'patch', '{"ok":true}'),
      toolResultMsg('p3', 'delete_file', '{"ok":true}'),
      toolResultMsg('bad1', 'write_file', '{"ok":true}'),
      toolResultMsg('bad2', 'write_file', '{"ok":true}'),
      toolResultMsg('bad3', 'write_file', '{"ok":true}'),
    ];

    const { files } = extractSessionFilesFromMessages(messages, '/workspace/demo-app');
    expect(files.map((f) => [f.rawPath, f.action])).toEqual([
      ['src/added.ts', 'created'],
      ['src/updated.ts', 'edited'],
      ['src/deleted.ts', 'deleted'],
      ['src/replace-only.ts', 'edited'],
      ['src/batch-a.ts', 'deleted'],
      ['src/batch-b.ts', 'deleted'],
    ]);
  });

  it('avoids JSON.parse on ignored tool results, non-git shell outputs, and large file write/patch args', () => {
    const readRes = JSON.stringify({ content: bigPad, path: 'src/big.ts' });
    const termRes = JSON.stringify({ output: 'ok\n'.repeat(6000), exit_code: 0 });
    const messages: PersistedMessage[] = [];
    for (let i = 0; i < 60; i += 1) {
      const cid = `c_${i}`;
      const mod = i % 5;
      if (mod < 2) {
        messages.push(assistantToolMsg([{ id: cid, name: 'read_file', args: { path: `src/r_${i}.ts` } }]));
        messages.push(toolResultMsg(cid, 'read_file', readRes));
      } else if (mod === 2) {
        messages.push(assistantToolMsg([{ id: cid, name: 'terminal', args: { command: `pnpm test -- mod_${i}` } }]));
        messages.push(toolResultMsg(cid, 'terminal', termRes));
      } else if (mod === 3) {
        messages.push(
          assistantToolMsg([
            { id: cid, name: 'write_file', args: JSON.stringify({ path: `src/w_${i % 4}.ts`, content: bigPad }) },
          ]),
        );
        messages.push(toolResultMsg(cid, 'write_file', JSON.stringify({ ok: true, preview: bigPad })));
      } else {
        messages.push(
          assistantToolMsg([
            {
              id: cid,
              name: 'patch',
              args: JSON.stringify({ path: `src/p_${i % 4}.ts`, old_string: bigPad, new_string: bigPad + '//x' }),
            },
          ]),
        );
        messages.push(toolResultMsg(cid, 'patch', JSON.stringify({ ok: true, diff: bigPad })));
      }
    }
    // Quoted git commit must still parse commit stdout and mark the file committed.
    messages.push(
      assistantToolMsg([
        { id: 'c_git', name: 'terminal', args: { command: 'git add src/w_3.ts && "git" "commit" -m "save"' } },
      ]),
    );
    messages.push(
      toolResultMsg(
        'c_git',
        'terminal',
        JSON.stringify({ output: '[main 1234abc] save\n 1 file changed, 1 insertion(+)', exit_code: 0 }),
      ),
    );

    let parsedBytes = 0;
    const origParse = JSON.parse;
    const spy = vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
      if (typeof text === 'string') parsedBytes += text.length;
      return origParse.call(JSON, text, reviver);
    });
    try {
      const { files } = extractSessionFilesFromMessages(messages, '/workspace/demo-app');
      expect(files.find((f) => f.rawPath === 'src/w_3.ts')?.committed).toBe(true);
      expect(files.length).toBeGreaterThanOrEqual(4);
      // Only short shell args + the single git commit result should reach JSON.parse.
      expect(spy.mock.calls.length).toBeLessThanOrEqual(20);
      expect(parsedBytes).toBeLessThan(2048);
    } finally {
      spy.mockRestore();
    }
  });
});
