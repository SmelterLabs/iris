import { describe, expect, it } from 'vitest';
import {
  FULL_PATH_HINT,
  INITIAL_BROWSER_STATE,
  applyListingOutcome,
  breadcrumbs,
  browserShortcuts,
  cleanFolderPath,
  defaultFolderHostId,
  describeGit,
  describeListingFailure,
  evaluateFolder,
  findProjectByFolder,
  folderName,
  folderSourceForHost,
  isAbsoluteFolderPath,
  localHostId,
  nextProjectName,
  parentFolder,
  pickDroppedFolder,
  shouldRetryFromHome,
  suggestProjectName,
  type FolderCheck,
  type FolderHost,
  type FolderListing,
  type FolderListingOutcome,
  type FolderStatus,
} from './projectFolder';
import type { ProjectConfig } from './types';

const HOST_LOCAL: FolderHost = { id: 'host-local', name: 'Host Local', baseUrl: 'http://127.0.0.1:8642' };
const HOST_REMOTE: FolderHost = {
  id: 'host-remote',
  name: 'Host Remote',
  baseUrl: 'https://gateway.example.test:8642',
};

const PROJECTS: ProjectConfig[] = [
  { id: 'demo-app', name: 'Demo App', path: '/workspace/demo-app' },
  { id: 'docs-site', name: 'Docs Site', path: 'D:\\work\\docs-site' },
];

const NO_GIT = { isRepo: false, isRoot: false, branch: null };

function check(status: FolderStatus, path = '/workspace/new-app', extra: Partial<FolderCheck> = {}): FolderCheck {
  return { status, message: null, path, git: NO_GIT, ...extra };
}

function listing(path: string, names: string[], extra: Partial<FolderListing> = {}): FolderListing {
  return {
    path,
    name: folderName(path),
    parent: parentFolder(path),
    separator: '/',
    home: '/home/demo',
    roots: ['/'],
    entries: names.map((name) => ({ name, path: `${path === '/' ? '' : path}/${name}` })),
    truncated: false,
    git: NO_GIT,
    ...extra,
  };
}

describe('where a folder is picked from', () => {
  it('uses the system dialog for this computer and the in-app browser for another one', () => {
    expect(folderSourceForHost(null)).toBe('native');
    expect(folderSourceForHost(HOST_LOCAL)).toBe('native');
    expect(folderSourceForHost({ baseUrl: 'http://localhost:8642' })).toBe('native');
    expect(folderSourceForHost({ baseUrl: 'http://[::1]:8642' })).toBe('native');
    expect(folderSourceForHost(HOST_REMOTE)).toBe('remote');
    expect(folderSourceForHost({ baseUrl: 'http://10.0.0.5:8642' })).toBe('remote');
  });

  it('starts on the preferred host, else a host on this computer, else the first host', () => {
    const hosts = [HOST_REMOTE, HOST_LOCAL];
    expect(defaultFolderHostId(hosts, 'host-remote')).toBe('host-remote');
    expect(defaultFolderHostId(hosts, null)).toBe('host-local');
    expect(defaultFolderHostId(hosts, 'host-gone')).toBe('host-local');
    expect(defaultFolderHostId([HOST_REMOTE], null)).toBe('host-remote');
    expect(defaultFolderHostId([], null)).toBeNull();
    expect(localHostId(hosts)).toBe('host-local');
    expect(localHostId([HOST_REMOTE])).toBeNull();
  });
});

describe('folder paths', () => {
  it('cleans a path without losing a root', () => {
    expect(cleanFolderPath('  /workspace/demo-app//  ')).toBe('/workspace/demo-app');
    expect(cleanFolderPath('/')).toBe('/');
    expect(cleanFolderPath('D:\\work\\demo-app\\')).toBe('D:\\work\\demo-app');
    expect(cleanFolderPath('D:\\')).toBe('D:\\');
    expect(cleanFolderPath('   ')).toBe('');
  });

  it('accepts only full paths', () => {
    for (const ok of ['/workspace/demo-app', '/', 'D:\\work', 'd:/work', '\\\\server\\share\\demo']) {
      expect(isAbsoluteFolderPath(ok), ok).toBe(true);
    }
    for (const bad of ['', 'demo-app', './demo-app', '../demo-app', 'D:', 'D:demo', '~/demo', '\\\\server']) {
      expect(isAbsoluteFolderPath(bad), bad).toBe(false);
    }
  });

  it('names a folder and finds the folder above it', () => {
    expect(folderName('/workspace/demo-app/')).toBe('demo-app');
    expect(folderName('D:\\work\\docs-site')).toBe('docs-site');
    expect(folderName('/')).toBe('/');
    expect(folderName('D:\\')).toBe('D:');

    expect(parentFolder('/workspace/demo-app')).toBe('/workspace');
    expect(parentFolder('/workspace')).toBe('/');
    expect(parentFolder('/')).toBeNull();
    expect(parentFolder('D:\\work\\docs-site')).toBe('D:\\work');
    expect(parentFolder('D:\\work')).toBe('D:\\');
    expect(parentFolder('D:\\')).toBeNull();
    expect(parentFolder('\\\\server\\share\\demo')).toBe('\\\\server\\share');
    expect(parentFolder('\\\\server\\share')).toBeNull();
  });

  it('builds one breadcrumb per folder, each with the path to go back to', () => {
    expect(breadcrumbs('/workspace/demo-app')).toEqual([
      { label: '/', path: '/' },
      { label: 'workspace', path: '/workspace' },
      { label: 'demo-app', path: '/workspace/demo-app' },
    ]);
    expect(breadcrumbs('/')).toEqual([{ label: '/', path: '/' }]);
    expect(breadcrumbs('D:\\work\\docs-site', '\\')).toEqual([
      { label: 'D:', path: 'D:\\' },
      { label: 'work', path: 'D:\\work' },
      { label: 'docs-site', path: 'D:\\work\\docs-site' },
    ]);
    expect(breadcrumbs('\\\\server\\share\\demo')).toEqual([
      { label: '\\\\server\\share', path: '\\\\server\\share' },
      { label: 'demo', path: '\\\\server\\share\\demo' },
    ]);
    expect(breadcrumbs('')).toEqual([]);
  });
});

describe('display name', () => {
  it('is pre-filled with the folder name', () => {
    expect(suggestProjectName('/workspace/demo-app')).toBe('demo-app');
    expect(suggestProjectName('D:\\work\\docs-site\\')).toBe('docs-site');
    expect(suggestProjectName('/')).toBe('');
    expect(suggestProjectName('')).toBe('');
  });

  it('follows the folder until the user types a name of their own', () => {
    // Nothing typed yet: the first folder fills the name in.
    expect(nextProjectName('', '', '/workspace/demo-app')).toBe('demo-app');
    // Still the suggestion: another folder replaces it.
    expect(nextProjectName('demo-app', 'demo-app', '/workspace/docs-site')).toBe('docs-site');
    // Edited by the user: kept.
    expect(nextProjectName('My Demo', 'demo-app', '/workspace/docs-site')).toBe('My Demo');
    // Cleared by the user: filled in again.
    expect(nextProjectName('  ', 'demo-app', '/workspace/docs-site')).toBe('docs-site');
  });
});

describe('duplicate detection', () => {
  it('finds the project that already uses a folder, however the path is written', () => {
    expect(findProjectByFolder('/workspace/demo-app', PROJECTS)?.id).toBe('demo-app');
    expect(findProjectByFolder('/WORKSPACE/Demo-App/', PROJECTS)?.id).toBe('demo-app');
    expect(findProjectByFolder('d:/work/docs-site', PROJECTS)?.id).toBe('docs-site');
    expect(findProjectByFolder('/workspace/demo-app/src', PROJECTS)).toBeNull();
    expect(findProjectByFolder('/workspace/other', PROJECTS)).toBeNull();
    expect(findProjectByFolder('', PROJECTS)).toBeNull();
  });

  it('lets a project keep its own folder while it is edited', () => {
    expect(findProjectByFolder('/workspace/demo-app', PROJECTS, 'demo-app')).toBeNull();
    expect(findProjectByFolder('/workspace/demo-app', PROJECTS, 'docs-site')?.id).toBe('demo-app');
  });
});

describe('dropped folders', () => {
  it('takes the first item dropped', () => {
    expect(pickDroppedFolder(['/workspace/demo-app/', '/workspace/docs-site'])).toBe('/workspace/demo-app');
    expect(pickDroppedFolder(['  ', 'D:\\work\\docs-site'])).toBe('D:\\work\\docs-site');
    expect(pickDroppedFolder([])).toBeNull();
    expect(pickDroppedFolder(null)).toBeNull();
  });
});

describe('judging a chosen folder', () => {
  it('has nothing to say and blocks saving while no folder is chosen', () => {
    const verdict = evaluateFolder({ path: '  ', check: null });
    expect(verdict).toMatchObject({ state: 'empty', canUse: false, message: '' });
  });

  it('refuses a path that is not a full path without asking the host', () => {
    const verdict = evaluateFolder({ path: 'demo-app', check: check('ok') });
    expect(verdict).toMatchObject({ state: 'error', tone: 'err', canUse: false, message: FULL_PATH_HINT });
  });

  it('blocks saving until the answer about the folder arrives', () => {
    const verdict = evaluateFolder({ path: '/workspace/new-app', check: null });
    expect(verdict).toMatchObject({ state: 'checking', canUse: false });
  });

  it('accepts a folder that exists and says whether it is a git repository', () => {
    const plain = evaluateFolder({ path: '/workspace/new-app', check: check('ok') });
    expect(plain).toMatchObject({ state: 'valid', tone: 'ok', canUse: true, git: 'Not a git repository' });

    const repo = evaluateFolder({
      path: '/workspace/new-app',
      check: check('ok', '/workspace/new-app', { git: { isRepo: true, isRoot: true, branch: 'main' } }),
    });
    expect(repo.git).toBe('Git repository, branch main');
  });

  it('refuses a folder that does not exist, is a file, or cannot be opened', () => {
    const missing = evaluateFolder({ path: '/workspace/new-app', check: check('missing') });
    expect(missing).toMatchObject({ state: 'error', canUse: false, message: 'This folder does not exist.' });

    const remote = evaluateFolder({ path: '/workspace/new-app', check: check('missing'), hostName: 'Host Remote' });
    expect(remote.message).toBe('This folder does not exist on Host Remote.');

    const file = evaluateFolder({ path: '/workspace/notes.txt', check: check('not_a_directory') });
    expect(file).toMatchObject({ state: 'error', canUse: false, message: 'This is a file, not a folder.' });

    const denied = evaluateFolder({ path: '/workspace/private', check: check('denied') });
    expect(denied).toMatchObject({ state: 'error', canUse: false });
    expect(denied.message).toContain('access is denied');

    const unusable = evaluateFolder({ path: '/workspace/x', check: check('invalid') });
    expect(unusable).toMatchObject({ state: 'error', canUse: false });
    expect(unusable.message).toContain('This path cannot be used.');
    const message = 'This is a link to a folder on another computer.';
    expect(evaluateFolder({ path: '/workspace/x', check: check('invalid', '/workspace/x', { message }) }).message).toBe(
      message,
    );
  });

  it('reports a folder that already is a project instead of adding it twice', () => {
    const verdict = evaluateFolder({ path: '/workspace/Demo-App/', check: check('ok'), projects: PROJECTS });
    expect(verdict).toMatchObject({
      state: 'duplicate',
      canUse: false,
      message: 'This folder is already the project "Demo App".',
    });
    expect(verdict.duplicate?.id).toBe('demo-app');

    // The project being edited may keep its folder.
    const own = evaluateFolder({
      path: '/workspace/demo-app',
      check: check('ok', '/workspace/demo-app'),
      projects: PROJECTS,
      excludeProjectId: 'demo-app',
    });
    expect(own.state).toBe('valid');

    // Where no project list is given, a folder may be used again.
    expect(evaluateFolder({ path: '/workspace/demo-app', check: check('ok') }).state).toBe('valid');
  });

  it('saves an unchecked path as typed, and says why it was not checked', () => {
    const noBridge = evaluateFolder({
      path: '/srv/projects/demo-app',
      check: check('no_bridge'),
      hostName: 'Host Remote',
    });
    expect(noBridge).toMatchObject({ state: 'unverified', tone: 'warn', canUse: true });
    expect(noBridge.message).toBe(
      'Not checked, because Iris cannot look at folders on Host Remote. The path is saved as typed.',
    );

    const offline = evaluateFolder({
      path: '/srv/projects/demo-app',
      check: check('unreachable', '/srv/projects/demo-app', { message: 'The host did not answer.' }),
      hostName: 'Host Remote',
    });
    expect(offline).toMatchObject({ state: 'unverified', canUse: true });
    expect(offline.message).toContain('The host did not answer.');
  });

  it('keeps a folder that was already saved even when it cannot be found', () => {
    const kept = evaluateFolder({
      path: '/workspace/demo-app/',
      check: check('missing'),
      baseline: '/workspace/demo-app',
    });
    expect(kept).toMatchObject({ state: 'unverified', tone: 'warn', canUse: true });
    expect(kept.message).toContain('kept as saved');

    // A different folder gets no such allowance.
    const changed = evaluateFolder({
      path: '/workspace/other',
      check: check('missing'),
      baseline: '/workspace/demo-app',
    });
    expect(changed).toMatchObject({ state: 'error', canUse: false });
  });

  it('words the git state', () => {
    expect(describeGit(null)).toBeNull();
    expect(describeGit(NO_GIT)).toBe('Not a git repository');
    expect(describeGit({ isRepo: true, isRoot: false, branch: 'feature/login' })).toBe(
      'Inside a git repository, branch feature/login',
    );
    expect(describeGit({ isRepo: true, isRoot: true, branch: null })).toBe(
      'Git repository, no branch checked out',
    );
  });
});

describe('remote folder browser', () => {
  const ok = (l: FolderListing): FolderListingOutcome => ({ status: 'ok', message: null, listing: l });
  const failed = (status: FolderStatus, message: string | null = null): FolderListingOutcome => ({
    status,
    message,
    listing: null,
  });

  it('shows the folder the host listed', () => {
    const opened = applyListingOutcome(
      INITIAL_BROWSER_STATE,
      ok(listing('/workspace', ['demo-app', 'docs-site'])),
      'Host Remote',
    );
    expect(opened.phase).toBe('ready');
    expect(opened.error).toBeNull();
    expect(opened.listing?.entries.map((e) => e.name)).toEqual(['demo-app', 'docs-site']);
  });

  it('goes down into a folder and back up through its parent', () => {
    let state = applyListingOutcome(INITIAL_BROWSER_STATE, ok(listing('/workspace', ['demo-app'])), 'Host Remote');
    const child = state.listing!.entries[0].path;
    expect(child).toBe('/workspace/demo-app');

    state = applyListingOutcome(state, ok(listing(child, ['src'])), 'Host Remote');
    expect(state.listing?.path).toBe('/workspace/demo-app');
    expect(state.listing?.parent).toBe('/workspace');
    expect(breadcrumbs(state.listing!.path).map((c) => c.label)).toEqual(['/', 'workspace', 'demo-app']);
  });

  it('stays on the open folder when a step fails, and says what went wrong', () => {
    const open = applyListingOutcome(INITIAL_BROWSER_STATE, ok(listing('/workspace', ['private'])), 'Host Remote');
    const after = applyListingOutcome(open, failed('denied'), 'Host Remote');
    expect(after.phase).toBe('ready');
    expect(after.listing?.path).toBe('/workspace');
    expect(after.error).toBe('That folder cannot be opened on Host Remote: access is denied.');

    // The next folder that opens clears the message.
    const next = applyListingOutcome(after, ok(listing('/workspace/demo-app', [])), 'Host Remote');
    expect(next.error).toBeNull();
  });

  it('has nothing to show when the very first request fails', () => {
    const state = applyListingOutcome(
      INITIAL_BROWSER_STATE,
      failed('unreachable', 'The host did not answer. Check that its gateway is running.'),
      'Host Remote',
    );
    expect(state.phase).toBe('failed');
    expect(state.listing).toBeNull();
    expect(state.error).toContain('did not answer');
  });

  it('reports a gateway without the plugin as its own state, even after browsing', () => {
    const fresh = applyListingOutcome(INITIAL_BROWSER_STATE, failed('no_bridge'), 'Host Remote');
    expect(fresh.phase).toBe('no_bridge');
    expect(fresh.error).toContain('iris-gateway-bridge');

    const open = applyListingOutcome(INITIAL_BROWSER_STATE, ok(listing('/workspace', [])), 'Host Remote');
    expect(applyListingOutcome(open, failed('no_bridge'), 'Host Remote').phase).toBe('no_bridge');
  });

  it('words each failure', () => {
    expect(describeListingFailure(failed('missing'), 'Host Remote')).toBe(
      'That folder does not exist on Host Remote.',
    );
    expect(describeListingFailure(failed('not_a_directory'), 'Host Remote')).toBe('That is a file, not a folder.');
    expect(describeListingFailure(failed('invalid'), 'Host Remote')).toBe(FULL_PATH_HINT);
    expect(describeListingFailure(failed('invalid', 'This is a link.'), 'Host Remote')).toBe('This is a link.');
    expect(describeListingFailure(failed('unreachable'), 'Host Remote')).toBe('Host Remote did not answer.');
  });

  it('falls back to the home folder when the folder to start in is gone', () => {
    expect(shouldRetryFromHome('/workspace/gone', failed('missing'))).toBe(true);
    expect(shouldRetryFromHome('/workspace/notes.txt', failed('not_a_directory'))).toBe(true);
    expect(shouldRetryFromHome('', failed('missing'))).toBe(false);
    expect(shouldRetryFromHome('/workspace', failed('unreachable'))).toBe(false);
    expect(shouldRetryFromHome('/workspace', failed('no_bridge'))).toBe(false);
  });

  it('offers the home folder and each root as places to jump to', () => {
    expect(browserShortcuts(null)).toEqual([]);
    expect(browserShortcuts(listing('/workspace', []))).toEqual([
      { label: 'Home', path: '/home/demo' },
      { label: '/', path: '/' },
    ]);
    const drives = listing('D:\\work', [], { separator: '\\', home: 'C:\\Users\\demo', roots: ['C:\\', 'D:\\'] });
    expect(browserShortcuts(drives).map((c) => c.label)).toEqual(['Home', 'C:', 'D:']);
  });
});
