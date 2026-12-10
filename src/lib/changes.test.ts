import { describe, expect, it } from 'vitest';
import {
  changeBadge,
  changeCountLabel,
  changeTotals,
  changesFolder,
  describeChanges,
  describeDiffProblem,
  diffArtifactId,
  diffTitle,
  failedChanges,
  noteProjectId,
  scratchpadProject,
  splitChangePath,
  turnJustFinished,
  type ChangedFile,
  type ChangesStatus,
  type SessionChanges,
} from './changes';
import type { ProjectConfig } from './types';

function file(path: string, patch: Partial<ChangedFile> = {}): ChangedFile {
  return { path, oldPath: null, kind: 'modified', staged: false, added: 1, deleted: 0, binary: false, ...patch };
}

function ok(files: ChangedFile[], patch: Partial<SessionChanges> = {}): SessionChanges {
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

describe('describeChanges', () => {
  it('has nothing to say when there are files to list', () => {
    expect(describeChanges(ok([file('src/app.ts')]))).toBeNull();
  });

  it('names the branch of a repository without changes', () => {
    expect(describeChanges(ok([]))).toMatchObject({
      kind: 'clean',
      title: 'No changes',
      detail: 'Nothing differs from the last commit on main.',
    });
    expect(describeChanges(ok([], { branch: null }))?.detail).toBe('Nothing differs from the last commit.');
  });

  it('has a title and a sentence for every other state', () => {
    const statuses: Exclude<ChangesStatus, 'ok'>[] = [
      'no_folder',
      'not_repo',
      'no_git',
      'no_bridge',
      'unreachable',
      'error',
    ];
    const titles = new Set<string>();
    for (const status of statuses) {
      const notice = describeChanges(failedChanges(status, ''));
      expect(notice?.kind).toBe(status);
      expect(notice?.title.trim()).not.toBe('');
      expect(notice?.detail.trim()).not.toBe('');
      titles.add(notice!.title);
    }
    expect(titles.size).toBe(statuses.length);
  });

  it('says where git is missing and how to get remote changes', () => {
    expect(describeChanges({ ...failedChanges('no_git', ''), local: true })?.detail).toContain('on this computer');
    expect(describeChanges(failedChanges('no_git', ''))?.detail).toContain("on the session's host");
    expect(describeChanges(failedChanges('no_bridge', ''))?.detail).toContain('iris-gateway-bridge');
    expect(describeChanges(failedChanges('error', 'Git refuses to read this repository.'))?.detail).toBe(
      'Git refuses to read this repository.',
    );
  });
});

describe('rows', () => {
  it('gives every kind of change its own letter', () => {
    const kinds = ['modified', 'added', 'deleted', 'renamed', 'copied', 'untracked', 'conflicted'] as const;
    expect(new Set(kinds.map((kind) => changeBadge(kind).letter)).size).toBe(kinds.length);
    expect(changeBadge('untracked').letter).toBe('?');
    expect(changeBadge('modified')).toMatchObject({ letter: 'M', tone: 'warn' });
  });

  it('splits a path into its folder and its name', () => {
    expect(splitChangePath('src/lib/app.ts')).toEqual({ dir: 'src/lib/', name: 'app.ts' });
    expect(splitChangePath('README.md')).toEqual({ dir: '', name: 'README.md' });
  });

  it('adds up the counted lines and labels the count', () => {
    const files = [
      file('a.ts', { added: 12, deleted: 3 }),
      file('logo.png', { added: null, deleted: null, binary: true }),
      file('b.ts', { added: 0, deleted: 9 }),
    ];
    expect(changeTotals(files)).toEqual({ added: 12, deleted: 12 });
    expect(changeCountLabel(ok(files))).toBe('3 changed files');
    expect(changeCountLabel(ok([files[0]]))).toBe('1 changed file');
    expect(changeCountLabel(ok(files, { truncated: true }))).toBe('3+ changed files');
  });

  it('names a diff after its file and keys it by repository and path', () => {
    expect(diffTitle(file('src/lib/app.ts'))).toBe('app.ts (diff)');
    expect(diffArtifactId('/workspace/demo-app', file('src/app.ts'))).not.toBe(
      diffArtifactId('/workspace/other', file('src/app.ts')),
    );
  });

  it('explains a diff that cannot be shown', () => {
    expect(describeDiffProblem({ status: 'denied', path: '.env', diff: null, reason: null })).toContain('passwords');
    expect(describeDiffProblem({ status: 'too_large', path: 'a', diff: null, reason: 'Too big.' })).toBe('Too big.');
    expect(describeDiffProblem({ status: 'error', path: 'a', diff: null, reason: ' ' })).not.toBe('');
  });
});

describe('when to read again', () => {
  it('treats the end of a turn as working followed by not working', () => {
    expect(turnJustFinished('running', 'idle')).toBe(true);
    expect(turnJustFinished('needs_approval', 'error')).toBe(true);
    expect(turnJustFinished('running', 'needs_approval')).toBe(false);
    expect(turnJustFinished('idle', 'idle')).toBe(false);
    expect(turnJustFinished('idle', 'running')).toBe(false);
    expect(turnJustFinished(null, 'idle')).toBe(false);
    expect(turnJustFinished('running', null)).toBe(false);
  });

  it('asks git about the recorded repository root, else the session folder', () => {
    expect(changesFolder({ cwd: '/workspace/demo-app/src', gitRepoRoot: '/workspace/demo-app' })).toBe(
      '/workspace/demo-app',
    );
    expect(changesFolder({ cwd: ' /workspace/demo-app ', gitRepoRoot: null })).toBe('/workspace/demo-app');
    expect(changesFolder({ cwd: null })).toBeNull();
    expect(changesFolder(null)).toBeNull();
  });
});

describe('noteProjectId', () => {
  const SAFE = /^[a-z0-9_-][a-z0-9._-]*$/;

  it('keeps an id that is already safe', () => {
    for (const id of ['demo-app', 'docs_site', 'app.v2', 'demo-app-2']) expect(noteProjectId(id)).toBe(id);
    expect(noteProjectId('  demo-app ')).toBe('demo-app');
  });

  it('never returns something that could name another file or folder', () => {
    const hostile = [
      '../config',
      '..\\..\\config',
      '/etc/hosts',
      'C:\\demo\\notes',
      'notes/demo',
      '.hidden',
      'demo.',
      'a..b',
      'Demo App',
      'démo',
      '项目',
      '...',
      'x'.repeat(300),
    ];
    for (const raw of hostile) {
      const id = noteProjectId(raw);
      expect(id, raw).toMatch(SAFE);
      expect(id!.includes('..'), raw).toBe(false);
      expect(id!.endsWith('.'), raw).toBe(false);
      expect(id!.length, raw).toBeLessThanOrEqual(80);
    }
  });

  it('keeps different names apart after cleaning', () => {
    expect(noteProjectId('Demo App')).not.toBe(noteProjectId('demo_app'));
    expect(noteProjectId('demo app')).not.toBe(noteProjectId('demo/app'));
    expect(noteProjectId('项目')).not.toBe(noteProjectId('文档'));
    // The same name always gives the same id, whatever its case.
    expect(noteProjectId('Demo App')).toBe(noteProjectId('demo app'));
  });

  it('avoids the file names Windows reserves and has nothing for an empty name', () => {
    expect(noteProjectId('con')).toBe('p-con');
    expect(noteProjectId('NUL')).toBe('p-nul');
    expect(noteProjectId('com1.notes')).toBe('p-com1.notes');
    expect(noteProjectId('')).toBeNull();
    expect(noteProjectId('   ')).toBeNull();
    expect(noteProjectId(null)).toBeNull();
  });
});

describe('scratchpadProject', () => {
  const projects: ProjectConfig[] = [
    { id: 'demo-app', name: 'Demo App', path: '/workspace/demo-app' },
    { id: 'docs-site', name: 'Docs Site', path: '/workspace/docs-site' },
  ];

  it('uses the id of the configured project the session is listed under', () => {
    expect(scratchpadProject({ projectName: 'demo app' }, projects)).toEqual({ id: 'demo-app', name: 'Demo App' });
  });

  it('falls back to the project named after the session folder', () => {
    const found = scratchpadProject({ projectName: 'side-quest' }, projects);
    expect(found).toEqual({ id: 'side-quest', name: 'side-quest' });
  });

  it('has no note for a session without a project', () => {
    expect(scratchpadProject({ projectName: 'Unassigned' }, projects)).toBeNull();
    expect(scratchpadProject({ projectName: '' }, projects)).toBeNull();
    expect(scratchpadProject(null, projects)).toBeNull();
  });
});
