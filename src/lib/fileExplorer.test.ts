import { describe, expect, it } from 'vitest';
import {
  EMPTY_GIT_INDEX,
  HIDDEN_NAMES,
  LOADING_NODE,
  baseName,
  breadcrumbs,
  buildGitIndex,
  describeListingProblem,
  explorerRootFor,
  failedListing,
  filterRows,
  flattenTree,
  foldersToRefresh,
  gitDotFor,
  gitDotLabel,
  isHiddenName,
  nodeFromListing,
  relativePath,
  visibleEntries,
  type DirEntry,
  type DirListing,
  type FolderNode,
  type FolderNodes,
  type GitFileStatus,
  type TreeRow,
} from './fileExplorer';

const ROOT = '/workspace/demo-app';

function entry(name: string, kind: 'file' | 'folder' = 'file', folder = ROOT, hidden = false): DirEntry {
  return { name, path: `${folder}/${name}`, kind, size: kind === 'file' ? 10 : null, hidden };
}

function node(entries: DirEntry[], patch: Partial<FolderNode> = {}): FolderNode {
  return { state: 'ok', entries, truncated: false, status: 'ok', problem: null, ...patch };
}

function listing(entries: DirEntry[], patch: Partial<DirListing> = {}): DirListing {
  return {
    status: 'ok',
    path: ROOT,
    name: 'demo-app',
    entries,
    truncated: false,
    local: true,
    reason: null,
    ...patch,
  };
}

/** `src/`, `  app.ts`, `(Empty folder)`: one line per row, indented by depth. */
function outline(rows: TreeRow[]): string[] {
  return rows.map((row) => {
    const indent = '  '.repeat(row.depth);
    if (row.type === 'note') return `${indent}(${row.text})`;
    const mark = row.entry.kind === 'folder' ? (row.expanded ? '/ open' : '/') : '';
    return `${indent}${row.entry.name}${mark}${row.loading ? ' loading' : ''}`;
  });
}

describe('paths', () => {
  it('takes the last segment of a path with either slash', () => {
    expect(baseName('/workspace/demo-app')).toBe('demo-app');
    expect(baseName('/workspace/demo-app/')).toBe('demo-app');
    expect(baseName('C:\\workspace\\demo-app')).toBe('demo-app');
    expect(baseName('demo-app')).toBe('demo-app');
  });

  it('makes a path relative to the root with forward slashes', () => {
    expect(relativePath(ROOT, `${ROOT}/src/app.ts`)).toBe('src/app.ts');
    expect(relativePath(`${ROOT}/`, `${ROOT}/src`)).toBe('src');
    expect(relativePath(ROOT, ROOT)).toBe('');
    expect(relativePath('C:\\workspace\\demo-app', 'C:\\workspace\\demo-app\\src\\app.ts')).toBe('src/app.ts');
    expect(relativePath('C:\\workspace\\demo-app', 'C:/workspace/demo-app/README.md')).toBe('README.md');
  });

  it('refuses a path outside the root, including a sibling with the same start', () => {
    expect(relativePath(ROOT, '/workspace/other/app.ts')).toBeNull();
    expect(relativePath(ROOT, '/workspace/demo-app-two/app.ts')).toBeNull();
    expect(relativePath(ROOT, '/workspace')).toBeNull();
  });

  it('splits a path into the folders it leads through', () => {
    expect(breadcrumbs('/workspace/demo-app')).toEqual([
      { label: '/', path: '/' },
      { label: 'workspace', path: '/workspace' },
      { label: 'demo-app', path: '/workspace/demo-app' },
    ]);
    expect(breadcrumbs('C:\\workspace\\demo-app\\')).toEqual([
      { label: 'C:', path: 'C:\\' },
      { label: 'workspace', path: 'C:\\workspace' },
      { label: 'demo-app', path: 'C:\\workspace\\demo-app' },
    ]);
    expect(breadcrumbs('/')).toEqual([{ label: '/', path: '/' }]);
    expect(breadcrumbs('')).toEqual([]);
  });

  it('roots the tree at the session folder, then at the project folder', () => {
    expect(explorerRootFor({ cwd: ' /workspace/demo-app ' }, '/workspace/other')).toBe(ROOT);
    expect(explorerRootFor({ cwd: null }, '/workspace/other')).toBe('/workspace/other');
    expect(explorerRootFor({ cwd: '  ' }, null)).toBeNull();
    expect(explorerRootFor(null, '/workspace/other')).toBeNull();
  });
});

describe('hidden entries', () => {
  it('hides version-control data, dependencies and build output by default', () => {
    expect(HIDDEN_NAMES).toEqual(['.git', 'node_modules', 'target', '__pycache__']);
    for (const name of ['.git', 'node_modules', 'target', '__pycache__', 'Node_Modules']) {
      expect(isHiddenName(name), name).toBe(true);
    }
    for (const name of ['.github', '.gitignore', 'targets', 'src', '.env.example']) {
      expect(isHiddenName(name), name).toBe(false);
    }
  });

  it('lists every entry once hidden ones are asked for', () => {
    const entries = [
      entry('.git', 'folder'),
      entry('node_modules', 'folder'),
      entry('src', 'folder'),
      entry('.gitignore'),
      entry('thumbs.db', 'file', ROOT, true),
      entry('README.md'),
    ];
    expect(visibleEntries(entries, false).map((e) => e.name)).toEqual(['src', '.gitignore', 'README.md']);
    expect(visibleEntries(entries, true)).toEqual(entries);
  });
});

describe('the tree', () => {
  const src = entry('src', 'folder');
  const docs = entry('docs', 'folder');
  const lib = entry('lib', 'folder', src.path);
  const nodes: FolderNodes = {
    [ROOT]: node([docs, entry('node_modules', 'folder'), src, entry('README.md')]),
    [src.path]: node([lib, entry('app.ts', 'file', src.path)]),
    [lib.path]: node([entry('util.ts', 'file', lib.path)]),
  };

  it('lists only the root while every folder is collapsed', () => {
    expect(outline(flattenTree(ROOT, nodes, new Set(), false))).toEqual(['docs/', 'src/', 'README.md']);
  });

  it('puts the children of an expanded folder under it, one level deeper', () => {
    expect(outline(flattenTree(ROOT, nodes, new Set([src.path]), false))).toEqual([
      'docs/',
      'src/ open',
      '  lib/',
      '  app.ts',
      'README.md',
    ]);
    expect(outline(flattenTree(ROOT, nodes, new Set([src.path, lib.path]), false))).toEqual([
      'docs/',
      'src/ open',
      '  lib/ open',
      '    util.ts',
      '  app.ts',
      'README.md',
    ]);
  });

  it('keeps a folder loaded under a collapsed parent out of the rows', () => {
    expect(outline(flattenTree(ROOT, nodes, new Set([lib.path]), false))).toEqual([
      'docs/',
      'src/',
      'README.md',
    ]);
  });

  it('marks an expanded folder that was not answered yet as loading', () => {
    const rows = flattenTree(ROOT, nodes, new Set([docs.path]), false);
    expect(outline(rows)[0]).toBe('docs/ open loading');
    const asked = { ...nodes, [docs.path]: LOADING_NODE };
    expect(outline(flattenTree(ROOT, asked, new Set([docs.path]), false)).slice(0, 2)).toEqual([
      'docs/ open loading',
      '  (Loading…)',
    ]);
  });

  it('explains an expanded folder with nothing to list', () => {
    const empty = { ...nodes, [docs.path]: node([]) };
    expect(outline(flattenTree(ROOT, empty, new Set([docs.path]), false)).slice(0, 2)).toEqual([
      'docs/ open',
      '  (Empty folder)',
    ]);
    const hiddenOnly = { ...nodes, [docs.path]: node([entry('__pycache__', 'folder', docs.path)]) };
    expect(outline(flattenTree(ROOT, hiddenOnly, new Set([docs.path]), false))[1]).toBe(
      '  (Hidden items only)',
    );
    expect(outline(flattenTree(ROOT, hiddenOnly, new Set([docs.path]), true))[1]).toBe('  __pycache__/');
  });

  it('shows why an expanded folder could not be read, and offers to read it again', () => {
    const failed = nodeFromListing(failedListing('denied', docs.path, ''));
    const rows = flattenTree(ROOT, { ...nodes, [docs.path]: failed }, new Set([docs.path]), false);
    expect(rows[1]).toMatchObject({
      type: 'note',
      tone: 'error',
      text: 'This folder is not listed here',
      retryPath: docs.path,
    });
  });

  it('says when a folder holds more entries than are listed', () => {
    const cut = { ...nodes, [src.path]: node([entry('app.ts', 'file', src.path)], { truncated: true }) };
    expect(outline(flattenTree(ROOT, cut, new Set([src.path]), false)).slice(1, 4)).toEqual([
      'src/ open',
      '  app.ts',
      '  (Only the first 1 items are listed)',
    ]);
  });

  it('lists nothing for a root that was never asked for', () => {
    expect(flattenTree(ROOT, {}, new Set(), false)).toEqual([]);
  });

  it('reads the root and the expanded folders again on a refresh, and nothing else', () => {
    expect(foldersToRefresh(ROOT, nodes, new Set([src.path]))).toEqual([ROOT, src.path]);
    expect(foldersToRefresh(ROOT, nodes, new Set())).toEqual([ROOT]);
    // An expanded folder that was never answered has nothing to read again.
    expect(foldersToRefresh(ROOT, nodes, new Set([docs.path]))).toEqual([ROOT]);
  });

  it('turns a listing into a node with its entries or its problem', () => {
    const ok = nodeFromListing(listing([entry('README.md')], { truncated: true }));
    expect(ok).toMatchObject({ state: 'ok', truncated: true, problem: null });
    expect(ok.entries).toHaveLength(1);
    const failed = nodeFromListing(failedListing('no_bridge', ROOT, ''));
    expect(failed.state).toBe('error');
    expect(failed.status).toBe('no_bridge');
    expect(failed.problem?.detail).toContain('iris-gateway-bridge');
  });
});

describe('git status', () => {
  const status = (path: string, state: GitFileStatus['status'], dir = false): GitFileStatus => ({
    path,
    status: state,
    dir,
  });
  const index = buildGitIndex({
    status: 'ok',
    truncated: false,
    entries: [
      status('src/app.ts', 'modified'),
      status('src/lib/new.ts', 'added'),
      status('docs/draft.md', 'untracked'),
      status('scratch', 'untracked', true),
      status('assets/old.png', 'deleted'),
      status('tools/gen/new.py', 'added'),
      status('tools/notes.txt', 'untracked'),
    ],
  });

  it('gives a changed file the dot of its own state', () => {
    expect(gitDotFor(index, 'src/app.ts', false)).toBe('modified');
    expect(gitDotFor(index, 'src/lib/new.ts', false)).toBe('added');
    expect(gitDotFor(index, 'docs/draft.md', false)).toBe('untracked');
    expect(gitDotFor(index, 'README.md', false)).toBeNull();
    expect(gitDotFor(index, '', true)).toBeNull();
    expect(gitDotFor(index, null, false)).toBeNull();
  });

  it('gives a folder the most notable state of what is inside it', () => {
    expect(gitDotFor(index, 'src', true)).toBe('modified');
    expect(gitDotFor(index, 'src/lib', true)).toBe('added');
    expect(gitDotFor(index, 'docs', true)).toBe('untracked');
    expect(gitDotFor(index, 'tools', true)).toBe('added');
    expect(gitDotFor(index, 'tools/gen', true)).toBe('added');
    expect(gitDotFor(index, 'tests', true)).toBeNull();
  });

  it('marks everything inside an untracked folder as untracked', () => {
    expect(gitDotFor(index, 'scratch', true)).toBe('untracked');
    expect(gitDotFor(index, 'scratch/notes.md', false)).toBe('untracked');
    expect(gitDotFor(index, 'scratch/deep/more', true)).toBe('untracked');
    expect(gitDotFor(index, 'scratchpad.md', false)).toBeNull();
  });

  it('marks the folder of a deleted file as modified, with no row for the file', () => {
    expect(gitDotFor(index, 'assets', true)).toBe('modified');
    expect(gitDotFor(index, 'assets/old.png', false)).toBeNull();
  });

  it('gives a changed submodule, a folder that git reports like a file, its dot', () => {
    const submodule = buildGitIndex({
      status: 'ok',
      entries: [{ path: 'libs/demo', status: 'modified', dir: false }],
      truncated: false,
    });
    expect(gitDotFor(submodule, 'libs/demo', true)).toBe('modified');
    expect(gitDotFor(submodule, 'libs', true)).toBe('modified');
    expect(gitDotFor(submodule, 'libs/demo/src', true)).toBeNull();
  });

  it('has no dots outside a repository or when git cannot answer', () => {
    for (const outcome of ['not_a_repo', 'unavailable', 'error'] as const) {
      expect(buildGitIndex({ status: outcome, entries: [], truncated: false })).toBe(EMPTY_GIT_INDEX);
    }
    expect(buildGitIndex(null)).toBe(EMPTY_GIT_INDEX);
    expect(gitDotFor(EMPTY_GIT_INDEX, 'src/app.ts', false)).toBeNull();
  });

  it('words a dot for a file and for a folder', () => {
    expect(gitDotLabel('modified', false)).toBe('Modified');
    expect(gitDotLabel('untracked', false)).toBe('Untracked');
    expect(gitDotLabel('added', true)).toBe('Contains added files');
  });
});

describe('filter results', () => {
  it('lists each match flat, with the folder it is in', () => {
    const rows = filterRows([
      { path: 'src/lib/util.ts', name: 'util.ts', kind: 'file', size: 42, hostPath: `${ROOT}/src/lib/util.ts` },
      { path: 'README.md', name: 'README.md', kind: 'file', size: 7, hostPath: `${ROOT}/README.md` },
      { path: 'src/utils', name: 'utils', kind: 'folder', size: null, hostPath: `${ROOT}/src/utils` },
    ]);
    expect(rows.map((row) => [row.entry.name, row.folder, row.relative])).toEqual([
      ['util.ts', 'src/lib', 'src/lib/util.ts'],
      ['README.md', '', 'README.md'],
      ['utils', 'src', 'src/utils'],
    ]);
    expect(rows[0].entry).toEqual({
      name: 'util.ts',
      path: `${ROOT}/src/lib/util.ts`,
      kind: 'file',
      size: 42,
      hidden: false,
    });
    expect(filterRows([])).toEqual([]);
  });
});

describe('words for a folder that cannot be listed', () => {
  it('names each problem and says whether asking again can help', () => {
    const problem = (status: Exclude<DirListing['status'], 'ok'>, reason = '') =>
      describeListingProblem(failedListing(status, ROOT, reason));
    expect(problem('missing')).toMatchObject({ title: 'Folder not found', retry: true });
    expect(problem('denied')).toMatchObject({ title: 'This folder is not listed here', retry: false });
    expect(problem('invalid')).toMatchObject({ title: 'This folder cannot be opened', retry: false });
    expect(problem('unreachable')).toMatchObject({ title: 'Host not reachable', retry: true });
    expect(problem('error')).toMatchObject({ title: 'Could not list this folder', retry: true });
  });

  it('explains the optional plugin when a remote host has no file routes', () => {
    const problem = describeListingProblem(failedListing('no_bridge', ROOT, ''));
    expect(problem.title).toBe('This host cannot list files yet');
    expect(problem.detail).toContain('iris-gateway-bridge');
    expect(problem.retry).toBe(true);
  });

  it('prefers the reason the backend gives', () => {
    const reason = 'Iris does not list folders that usually hold passwords or keys.';
    expect(describeListingProblem(failedListing('denied', ROOT, reason)).detail).toBe(reason);
  });
});
