// @vitest-environment jsdom
/**
 * The "New project" dialog and the shared folder chooser, mounted for real with the backend
 * calls answered by fixtures: the system folder dialog, the folder check, the remote listing
 * and the save.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FolderCheck, FolderListingOutcome } from '../projectFolder';
import type { HostConfig, ProjectConfig } from '../types';
import AddProjectDialog from './AddProjectDialog.svelte';

const ipc = vi.hoisted(() => ({
  pickLocalFolder: vi.fn(),
  inspectFolder: vi.fn(),
  listHostFolders: vi.fn(),
  getFolderStartDir: vi.fn(),
  rememberFolderParent: vi.fn(),
}));
vi.mock('../projectFolderIpc', () => ipc);

const createProject = vi.hoisted(() => vi.fn());
vi.mock('../settings/workspaceIpc', () => ({ createProject }));

const HOST_LOCAL: HostConfig = {
  id: 'host-local',
  name: 'Host Local',
  baseUrl: 'http://127.0.0.1:8642',
  secretRef: 'iris:host:host-local',
};
const HOST_REMOTE: HostConfig = {
  id: 'host-remote',
  name: 'Host Remote',
  baseUrl: 'https://gateway.example.test:8642',
  secretRef: 'iris:host:host-remote',
};
const PROJECTS: ProjectConfig[] = [{ id: 'demo-app', name: 'Demo App', path: '/workspace/demo-app' }];

const NO_GIT = { isRepo: false, isRoot: false, branch: null };

function found(path: string, branch: string | null = null): FolderCheck {
  return {
    status: 'ok',
    message: null,
    path,
    git: branch ? { isRepo: true, isRoot: true, branch } : NO_GIT,
  };
}

function listed(path: string, names: string[]): FolderListingOutcome {
  return {
    status: 'ok',
    message: null,
    listing: {
      path,
      name: path.split('/').pop() || '/',
      parent: path === '/' ? null : path.slice(0, path.lastIndexOf('/')) || '/',
      separator: '/',
      home: '/home/demo',
      roots: ['/'],
      entries: names.map((name) => ({ name, path: `${path === '/' ? '' : path}/${name}` })),
      truncated: false,
      git: NO_GIT,
    },
  };
}

const mounted: Array<Record<string, unknown>> = [];

interface DialogProps {
  open: boolean;
  hosts: HostConfig[];
  projects: ProjectConfig[];
  preferredHostId: string | null;
  dropped: { path: string; seq: number } | null;
  duplicateHint?: ((project: ProjectConfig) => string | null) | null;
  onClose: ReturnType<typeof vi.fn>;
  onAdded: ReturnType<typeof vi.fn>;
  onJump: ReturnType<typeof vi.fn>;
}

function openDialog(overrides: Partial<DialogProps> = {}): DialogProps {
  const props: DialogProps = {
    open: true,
    hosts: [HOST_LOCAL],
    projects: PROJECTS,
    preferredHostId: null,
    dropped: null,
    onClose: vi.fn(),
    onAdded: vi.fn(),
    onJump: vi.fn(),
    ...overrides,
  };
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(AddProjectDialog as never, { target, props } as never));
  flushSync();
  return props;
}

/** Let the folder check (which waits a moment before asking) and Svelte updates finish. */
async function settle(ms = 180) {
  await new Promise((resolve) => setTimeout(resolve, ms));
  flushSync();
  await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync();
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const text = () => (dialog().textContent ?? '').replace(/\s+/g, ' ');
const nameInput = () => document.querySelector<HTMLInputElement>('#add-project-name')!;
const shownPath = () => document.querySelector<HTMLElement>('#add-project-path')!.textContent!.trim();
const manualField = () =>
  document.querySelector<HTMLInputElement>('#add-project-manual input[type="text"]');

function button(label: string): HTMLButtonElement {
  const match = [...dialog().querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => (b.textContent ?? '').replace(/\s+/g, ' ').trim() === label,
  );
  if (!match) throw new Error(`No button "${label}" in: ${text()}`);
  return match;
}

function hasButton(label: string): boolean {
  return [...dialog().querySelectorAll('button')].some(
    (b) => (b.textContent ?? '').replace(/\s+/g, ' ').trim() === label,
  );
}

function type(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
}

function press(target: EventTarget, key: string) {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  flushSync();
}

async function choose(path: string | null) {
  ipc.pickLocalFolder.mockResolvedValueOnce(path);
  button(shownPath() === 'No folder chosen' ? 'Choose folder' : 'Change…').click();
  await settle();
}

beforeEach(() => {
  for (const fn of Object.values(ipc)) fn.mockReset();
  createProject.mockReset();
  ipc.getFolderStartDir.mockResolvedValue(null);
  ipc.rememberFolderParent.mockResolvedValue(undefined);
  ipc.inspectFolder.mockImplementation(async (_hostId: string | null, path: string) => found(path));
});

afterEach(() => {
  for (const component of mounted.splice(0)) unmount(component);
  document.body.innerHTML = '';
});

describe('new project dialog on this computer', () => {
  it('opens with a Choose folder button, no typed path field, and Add project disabled', () => {
    openDialog();
    expect(hasButton('Choose folder')).toBe(true);
    expect(shownPath()).toBe('No folder chosen');
    expect(manualField()).toBeNull();
    expect(button('Add project').disabled).toBe(true);
    // One host: nothing to choose between.
    expect(dialog().querySelector('select')).toBeNull();
  });

  it('shows the picked folder, pre-fills the display name and enables Add project', async () => {
    ipc.inspectFolder.mockResolvedValue(found('/workspace/new-app', 'main'));
    openDialog();
    await choose('/workspace/new-app');

    expect(ipc.pickLocalFolder).toHaveBeenCalledWith('host-local', 'Choose the project folder');
    expect(ipc.inspectFolder).toHaveBeenCalledWith('host-local', '/workspace/new-app');
    expect(shownPath()).toBe('/workspace/new-app');
    expect(nameInput().value).toBe('new-app');
    expect(text()).toContain('Folder found.');
    expect(text()).toContain('Git repository, branch main');
    expect(button('Add project').disabled).toBe(false);
  });

  it('changes nothing when the folder dialog is cancelled', async () => {
    openDialog();
    await choose(null);
    expect(shownPath()).toBe('No folder chosen');
    expect(nameInput().value).toBe('');
    expect(ipc.inspectFolder).not.toHaveBeenCalled();
    expect(button('Add project').disabled).toBe(true);

    // A cancel after a folder was chosen keeps that folder.
    await choose('/workspace/new-app');
    await choose(null);
    expect(shownPath()).toBe('/workspace/new-app');
    expect(button('Add project').disabled).toBe(false);
  });

  it('keeps a display name the user typed when another folder is chosen', async () => {
    openDialog();
    await choose('/workspace/new-app');
    await choose('/workspace/other-app');
    expect(nameInput().value).toBe('other-app');

    type(nameInput(), 'My Project');
    await choose('/workspace/third-app');
    expect(nameInput().value).toBe('My Project');
  });

  it('offers to go to the project when the folder already is one without a redundant name error', async () => {
    const props = openDialog({
      duplicateHint: (project) =>
        project.id === 'demo-app' ? 'Hidden by the Alpha filter.' : null,
    });
    await choose('/workspace/Demo-App');

    expect(text()).toContain('This folder is already the project "Demo App".');
    expect(text()).toContain('Hidden by the Alpha filter.');
    // The auto-filled name matches the duplicate project itself; do not stack a red name error.
    expect(text()).not.toContain('Another project already uses this name.');
    expect(button('Add project').disabled).toBe(true);
    expect(ipc.inspectFolder).not.toHaveBeenCalled();

    button('Go to Demo App').click();
    expect(props.onJump).toHaveBeenCalledWith(PROJECTS[0]);
    expect(createProject).not.toHaveBeenCalled();
  });

  it('refuses a folder that does not exist or is a file', async () => {
    ipc.inspectFolder.mockResolvedValueOnce({ ...found('/workspace/gone'), status: 'missing' });
    openDialog();
    await choose('/workspace/gone');
    expect(text()).toContain('This folder does not exist.');
    expect(button('Add project').disabled).toBe(true);

    ipc.inspectFolder.mockResolvedValueOnce({ ...found('/workspace/notes.txt'), status: 'not_a_directory' });
    await choose('/workspace/notes.txt');
    expect(text()).toContain('This is a file, not a folder.');
    expect(button('Add project').disabled).toBe(true);
  });

  it('refuses a display name another project already has', async () => {
    openDialog();
    await choose('/workspace/new-app');
    type(nameInput(), 'demo app');
    expect(text()).toContain('Another project already uses this name.');
    expect(button('Add project').disabled).toBe(true);
  });

  it('keeps manual entry collapsed, validates it, and applies it on Enter', async () => {
    openDialog();
    expect(button('Enter path manually').getAttribute('aria-expanded')).toBe('false');
    button('Enter path manually').click();
    await settle(0);

    const field = manualField()!;
    expect(field).not.toBeNull();
    type(field, 'new-app');
    expect(text()).toContain('Enter the full path');
    press(field, 'Enter');
    expect(shownPath()).toBe('No folder chosen');

    type(field, '/workspace/typed-app/');
    press(field, 'Enter');
    await settle();
    expect(shownPath()).toBe('/workspace/typed-app');
    expect(nameInput().value).toBe('typed-app');
    expect(ipc.inspectFolder).toHaveBeenCalledWith('host-local', '/workspace/typed-app');
    expect(button('Add project').disabled).toBe(false);
  });

  it('saves the project and reports it', async () => {
    const added: ProjectConfig = { id: 'new-app', name: 'New App', path: '/workspace/new-app' };
    createProject.mockResolvedValue({ hosts: [], agents: [], projects: [...PROJECTS, added] });
    const props = openDialog();
    await choose('/workspace/new-app');
    type(nameInput(), 'New App');

    button('Add project').click();
    await settle(0);
    expect(createProject).toHaveBeenCalledWith({ name: 'New App', path: '/workspace/new-app' });
    expect(props.onAdded).toHaveBeenCalledWith(added);
  });

  it('shows a save failure and stays open', async () => {
    createProject.mockRejectedValue({
      message: 'Another project already uses this name.',
      fields: [{ field: 'name', message: 'Another project already uses this name.' }],
    });
    const props = openDialog();
    await choose('/workspace/new-app');
    button('Add project').click();
    await settle(0);

    expect(text()).toContain('Another project already uses this name.');
    expect(props.onAdded).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('takes a folder dropped from the file manager', async () => {
    openDialog({ dropped: { path: '/workspace/dropped-app', seq: 1 } });
    await settle();
    expect(shownPath()).toBe('/workspace/dropped-app');
    expect(nameInput().value).toBe('dropped-app');
    expect(button('Add project').disabled).toBe(false);
  });

  it('refuses a dropped file', async () => {
    ipc.inspectFolder.mockResolvedValue({ ...found('/workspace/notes.txt'), status: 'not_a_directory' });
    openDialog({ dropped: { path: '/workspace/notes.txt', seq: 1 } });
    await settle();
    expect(text()).toContain('This is a file, not a folder.');
    expect(button('Add project').disabled).toBe(true);
  });

  it('closes on Escape without letting the key reach the app', () => {
    const props = openDialog();
    const reached = vi.fn();
    window.addEventListener('keydown', reached);
    press(dialog(), 'Escape');
    window.removeEventListener('keydown', reached);
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(reached).not.toHaveBeenCalled();
  });
});

describe('new project dialog for a host on another computer', () => {
  const remoteOnly = { hosts: [HOST_REMOTE] };

  it('asks which host the folder is on when there are several', async () => {
    openDialog({ hosts: [HOST_REMOTE, HOST_LOCAL] });
    const select = dialog().querySelector('select')!;
    expect([...select.options].map((o) => o.textContent!.trim())).toEqual([
      'Host Remote',
      'Host Local (this computer)',
    ]);
    // Starts on the host that runs on this computer.
    expect(select.value).toBe('host-local');
  });

  it('starts on the host the sidebar is filtered to', () => {
    openDialog({ hosts: [HOST_REMOTE, HOST_LOCAL], preferredHostId: 'host-remote' });
    expect(dialog().querySelector('select')!.value).toBe('host-remote');
  });

  it('browses the host instead of opening the system dialog', async () => {
    ipc.listHostFolders.mockImplementation(async (_host: string, path: string) =>
      path === '/home/demo/demo-app' ? listed(path, ['src']) : listed('/home/demo', ['demo-app', 'docs-site']),
    );
    openDialog(remoteOnly);
    button('Choose folder').click();
    await settle(0);

    expect(ipc.pickLocalFolder).not.toHaveBeenCalled();
    expect(ipc.listHostFolders).toHaveBeenCalledWith('host-remote', '', false);
    const rows = () =>
      [...dialog().querySelectorAll('[role="listitem"] button')].map((b) => b.textContent!.trim());
    expect(rows()).toEqual(['demo-app', 'docs-site']);
    const crumbs = () =>
      [...dialog().querySelectorAll('nav button')].map((b) => b.textContent!.trim());
    expect(crumbs()).toEqual(['/', 'home', 'demo']);

    // Open a sub-folder, then select it.
    dialog().querySelector<HTMLButtonElement>('[role="listitem"] button')!.click();
    await settle(0);
    expect(ipc.listHostFolders).toHaveBeenLastCalledWith('host-remote', '/home/demo/demo-app', false);
    expect(rows()).toEqual(['src']);
    expect(crumbs()).toEqual(['/', 'home', 'demo', 'demo-app']);

    button('Select this folder').click();
    await settle();
    expect(shownPath()).toBe('/home/demo/demo-app');
    expect(nameInput().value).toBe('demo-app');
    expect(ipc.inspectFolder).toHaveBeenCalledWith('host-remote', '/home/demo/demo-app');
    expect(ipc.rememberFolderParent).toHaveBeenCalledWith('host-remote', '/home/demo/demo-app');
    expect(button('Add project').disabled).toBe(false);
  });

  it('goes up one level and back through the breadcrumb', async () => {
    ipc.listHostFolders.mockImplementation(async (_host: string, path: string) =>
      listed(path || '/home/demo', ['demo-app']),
    );
    openDialog(remoteOnly);
    button('Choose folder').click();
    await settle(0);

    dialog().querySelector<HTMLButtonElement>('button[aria-label="Up one level"]')!.click();
    await settle(0);
    expect(ipc.listHostFolders).toHaveBeenLastCalledWith('host-remote', '/home', false);

    dialog().querySelector<HTMLButtonElement>('nav button')!.click();
    await settle(0);
    expect(ipc.listHostFolders).toHaveBeenLastCalledWith('host-remote', '/', false);
  });

  it('falls back to a typed path, with the reason, when the gateway lacks the plugin', async () => {
    ipc.listHostFolders.mockResolvedValue({ status: 'no_bridge', message: null, listing: null });
    ipc.inspectFolder.mockImplementation(async (_host: string | null, path: string) => ({
      ...found(path),
      status: 'no_bridge',
    }));
    openDialog(remoteOnly);
    button('Choose folder').click();
    await settle(0);

    expect(text()).toContain('Folders on Host Remote cannot be browsed from here');
    expect(text()).toContain('iris-gateway-bridge');
    expect(hasButton('Choose folder')).toBe(false);
    const field = manualField()!;
    expect(field).not.toBeNull();

    type(field, '/srv/projects/demo-app');
    press(field, 'Enter');
    await settle();
    expect(shownPath()).toBe('/srv/projects/demo-app');
    expect(text()).toContain('Not checked');
    // The path cannot be checked, so it is saved as typed.
    expect(button('Add project').disabled).toBe(false);
  });

  it('does not show the typed-path fallback while the host can be browsed', async () => {
    ipc.listHostFolders.mockResolvedValue(listed('/home/demo', []));
    openDialog(remoteOnly);
    button('Choose folder').click();
    await settle(0);
    expect(manualField()).toBeNull();
    expect(text()).not.toContain('cannot be browsed');
    expect(text()).toContain('No folders in here.');
  });

  it('says so when the host does not answer, and offers another try', async () => {
    ipc.listHostFolders.mockResolvedValue({
      status: 'unreachable',
      message: 'The host did not answer. Check that its gateway is running.',
      listing: null,
    });
    openDialog(remoteOnly);
    button('Choose folder').click();
    await settle(0);
    expect(text()).toContain('The host did not answer.');
    expect(hasButton('Try again')).toBe(true);
    expect(button('Select this folder').disabled).toBe(true);
  });

  it('has no use for a folder dropped from this computer', async () => {
    openDialog({ ...remoteOnly, dropped: { path: '/workspace/dropped-app', seq: 1 } });
    await settle();
    expect(shownPath()).toBe('No folder chosen');
    expect(text()).toContain('none of your hosts runs here');
  });
});
