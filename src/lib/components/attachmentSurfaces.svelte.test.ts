// @vitest-environment jsdom
/**
 * The attach menu and everything it opens, mounted for real: the plus button and its menu, the
 * chips, the project file picker, the screenshot picker, and the composer that ties them
 * together. Rust is replaced by scripted answers; no file content exists anywhere in these tests.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAttachMenu, chipFromHostPath, chipFromStaged, markFailed, markUploading } from '../attachments';
import type { CaptureTarget, ProjectFilesOutcome } from '../attachmentsIpc';
import type { ChatAttachment, HostCapabilities, SessionSummary, StagedAttachment } from '../types';
import AttachMenu from './AttachMenu.svelte';
import AttachmentChips from './AttachmentChips.svelte';
import ChatWorkspace from './ChatWorkspace.svelte';
import ProjectFilePicker from './ProjectFilePicker.svelte';
import ScreenshotPicker from './ScreenshotPicker.svelte';

const LOCAL: HostCapabilities = {
  local: true,
  reachable: true,
  bridge: false,
  uploads: false,
  maxUploadBytes: null,
  projectFiles: true,
  visionLookup: false,
  steerAttachments: true,
};
const REMOTE: HostCapabilities = { ...LOCAL, local: false, bridge: true, uploads: true, maxUploadBytes: 1024 * 1024, visionLookup: true };

const rust = vi.hoisted(() => ({
  isTauriRuntime: vi.fn(() => true),
  attachesFromBrowser: vi.fn(() => false),
  uploadDeviceFiles: vi.fn(),
  pickFiles: vi.fn(),
  stagePaths: vi.fn(),
  stageText: vi.fn(),
  readClipboard: vi.fn(),
  listCaptureTargets: vi.fn(),
  captureTarget: vi.fn(),
  previewAttachment: vi.fn(),
  lookupStaged: vi.fn(),
  discardAttachment: vi.fn(),
  pruneAttachments: vi.fn(),
  uploadAttachment: vi.fn(),
  cancelUpload: vi.fn(),
  listenUploadProgress: vi.fn(),
  getHostCapabilities: vi.fn(),
  getModelVision: vi.fn(),
  searchProjectFiles: vi.fn(),
  sendTurn: vi.fn(),
  getSentImageThumbnails: vi.fn(),
  getSentImagePreview: vi.fn(),
}));
vi.mock('../attachmentsIpc', () => rust);
const ipc = vi.hoisted(() => ({ getSessionMessages: vi.fn() }));
vi.mock('../ipc', () => ipc);

function staged(id: string, over: Partial<StagedAttachment> = {}): StagedAttachment {
  return {
    id,
    name: `${id}.txt`,
    mimeType: 'text/plain',
    size: 1536,
    kind: 'text',
    source: 'upload',
    path: `/workspace/demo-app/${id}.txt`,
    owned: false,
    width: null,
    height: null,
    thumbnail: null,
    uploaded: null,
    ...over,
  };
}

const PNG = 'data:image/png;base64,AAAA';
const ENTRIES: ProjectFilesOutcome = {
  status: 'ok',
  message: null,
  root: '/workspace/demo-app',
  truncated: false,
  entries: [
    { path: 'src', name: 'src', kind: 'folder', size: null, hostPath: '/workspace/demo-app/src' },
    { path: 'src/app.ts', name: 'app.ts', kind: 'file', size: 2048, hostPath: '/workspace/demo-app/src/app.ts' },
    { path: 'README.md', name: 'README.md', kind: 'file', size: 512, hostPath: '/workspace/demo-app/README.md' },
  ],
};

let target: HTMLElement;
let mounted: Array<Record<string, unknown>> = [];

function render<P extends Record<string, unknown>>(component: unknown, props: P) {
  const instance = mount(component as never, { target, props: props as never });
  mounted.push(instance as Record<string, unknown>);
  flushSync();
  return instance;
}

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

function key(el: Element | null, name: string, init: KeyboardEventInit = {}) {
  el?.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init }));
  flushSync();
}

function click(el: Element | null | undefined) {
  (el as HTMLElement | null)?.click();
  flushSync();
}

const q = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const qa = <T extends HTMLElement = HTMLElement>(selector: string) => [...document.querySelectorAll<T>(selector)];

beforeEach(() => {
  target = document.createElement('div');
  document.body.appendChild(target);
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  for (const fn of Object.values(rust)) fn.mockReset();
  rust.isTauriRuntime.mockReturnValue(true);
  rust.getHostCapabilities.mockResolvedValue(LOCAL);
  rust.listenUploadProgress.mockResolvedValue(() => {});
  rust.getModelVision.mockResolvedValue(null);
  rust.getSentImageThumbnails.mockResolvedValue([]);
  rust.discardAttachment.mockResolvedValue(undefined);
  rust.searchProjectFiles.mockResolvedValue(ENTRIES);
  ipc.getSessionMessages.mockReset();
  ipc.getSessionMessages.mockResolvedValue({ data: [] });
});

afterEach(() => {
  for (const instance of mounted) unmount(instance);
  mounted = [];
  document.body.innerHTML = '';
});

describe('the plus button and its menu', () => {
  const entries = buildAttachMenu({
    caps: LOCAL,
    projectFolder: '/workspace/demo-app',
    hints: { clipboard: 'Ctrl+V', screenshot: 'Ctrl+Shift+S', mention: '@' },
  });

  function renderMenu(over: Record<string, unknown> = {}) {
    const onAction = vi.fn();
    const onRecent = vi.fn();
    render(AttachMenu, { entries, shortcutLabel: 'Ctrl+U', onAction, onRecent, ...over });
    return { onAction, onRecent, trigger: q<HTMLButtonElement>('[data-attach-trigger]')! };
  }

  it('is an icon button with a tooltip and an accessible name, not a text button', () => {
    const { trigger } = renderMenu();
    expect(trigger.getAttribute('aria-label')).toBe('Attach');
    expect(trigger.title).toBe('Attach (Ctrl+U)');
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger.querySelector('svg')).not.toBeNull();
    expect(trigger.textContent?.replace(/​/g, '').trim()).toBe('');
    expect(q('[data-attach-menu]')).toBeNull();
  });

  it('opens above the button with every entry in order, each with an icon and its key hint', async () => {
    const { trigger } = renderMenu();
    click(trigger);
    await settle();
    const menu = q('[data-attach-menu]')!;
    expect(menu.getAttribute('role')).toBe('menu');
    expect(menu.style.bottom).not.toBe('');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const items = qa('[data-attach-action]');
    expect(items.map((i) => i.dataset.attachAction)).toEqual(['files', 'images', 'project', 'clipboard', 'screenshot', 'mention', 'url']);
    expect(items.every((i) => i.querySelector('svg') !== null)).toBe(true);
    expect(items.map((i) => i.querySelector('kbd')?.textContent ?? null)).toEqual([null, null, null, 'Ctrl+V', 'Ctrl+Shift+S', '@', null]);
    expect(items[0].textContent).toContain('Upload files');
    expect(items[2].textContent).toContain('Add folder or files from the project');
  });

  it('is fully operable from the keyboard', async () => {
    const { trigger, onAction } = renderMenu();
    click(trigger);
    await settle();
    const items = qa('[data-attach-action]');
    expect(document.activeElement).toBe(items[0]);
    key(document.activeElement, 'ArrowDown');
    expect(document.activeElement).toBe(items[1]);
    key(document.activeElement, 'ArrowUp');
    key(document.activeElement, 'ArrowUp');
    expect(document.activeElement).toBe(items[items.length - 1]);
    key(document.activeElement, 'Home');
    expect(document.activeElement).toBe(items[0]);
    key(document.activeElement, 'End');
    expect(document.activeElement).toBe(items[items.length - 1]);

    key(document.activeElement, 'Escape');
    expect(q('[data-attach-menu]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(onAction).not.toHaveBeenCalled();
  });

  it('runs the chosen entry and closes', async () => {
    const { trigger, onAction } = renderMenu();
    click(trigger);
    await settle();
    click(q('[data-attach-action="screenshot"]'));
    expect(onAction).toHaveBeenCalledWith('screenshot');
    expect(q('[data-attach-menu]')).toBeNull();
  });

  it('shows an entry that cannot work here disabled, with the reason', async () => {
    const { trigger, onAction } = renderMenu({ entries: buildAttachMenu({ caps: LOCAL, projectFolder: null }) });
    click(trigger);
    await settle();
    const project = q<HTMLButtonElement>('[data-attach-action="project"]')!;
    expect(project.disabled).toBe(true);
    expect(project.title).toBe('This session has no project folder.');
    click(project);
    expect(onAction).not.toHaveBeenCalled();
    // Arrow keys skip it.
    key(document.activeElement, 'ArrowDown');
    key(document.activeElement, 'ArrowDown');
    expect((document.activeElement as HTMLElement).dataset.attachAction).toBe('clipboard');
  });

  it('lists recent files and attaches the one chosen', async () => {
    const recents = [{ path: '/workspace/demo-app/notes.txt', name: 'notes.txt', at: 1 }];
    const { trigger, onRecent } = renderMenu({ recents });
    click(trigger);
    await settle();
    const recent = q('[data-attach-recent]')!;
    expect(recent.textContent).toContain('notes.txt');
    click(recent);
    expect(onRecent).toHaveBeenCalledWith(recents[0]);
  });

  it('closes on a click outside', async () => {
    const { trigger } = renderMenu();
    click(trigger);
    await settle();
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    flushSync();
    expect(q('[data-attach-menu]')).toBeNull();
  });
});

describe('attachment chips', () => {
  const picture = chipFromStaged(staged('shot', { kind: 'image', name: 'shot.png', mimeType: 'image/png', thumbnail: PNG }));
  const file = chipFromStaged(staged('report', { kind: 'file', name: 'report.pdf', mimeType: 'application/pdf', size: 3 * 1024 * 1024 }));
  const folder = chipFromHostPath('/workspace/demo-app/src', true, 'project');

  function renderChips(chips: ChatAttachment[]) {
    const handlers = { onRemove: vi.fn(), onPreview: vi.fn(), onRetry: vi.fn() };
    render(AttachmentChips, { chips, ...handlers });
    return handlers;
  }

  it('show a thumbnail or a file-type icon, the name and the size', () => {
    renderChips([picture, file, folder]);
    const chips = qa('[data-chip]');
    expect(chips).toHaveLength(3);
    expect(chips[0].querySelector('img')?.getAttribute('src')).toBe(PNG);
    expect(chips[1].querySelector('img')).toBeNull();
    expect(chips[1].querySelector('svg')).not.toBeNull();
    expect(chips[1].textContent).toContain('report.pdf');
    expect(chips[1].textContent).toContain('3 MB');
    expect(chips[2].textContent).toContain('Folder');
  });

  it('can be previewed and removed', () => {
    const handlers = renderChips([picture, file]);
    click(q('[aria-label="Preview shot.png"]'));
    expect(handlers.onPreview).toHaveBeenCalledWith(picture);
    click(q('[aria-label="Remove report.pdf"]'));
    expect(handlers.onRemove).toHaveBeenCalledWith(file);
  });

  it('show upload progress per item', () => {
    const [uploading] = markUploading([file], 'report');
    renderChips([{ ...uploading, progress: 0.42 }, picture]);
    const bars = qa('[role="progressbar"]');
    expect(bars).toHaveLength(1);
    expect(bars[0].getAttribute('aria-valuenow')).toBe('42');
    expect(q('[data-chip="report"]')!.textContent).toContain('Uploading 42%');
    expect(q('[data-chip="report"]')!.dataset.chipStatus).toBe('uploading');
  });

  it('show why an item failed and offer to try again', () => {
    const [failed] = markFailed([file], 'report', 'The host did not answer.');
    const handlers = renderChips([failed]);
    const chip = q('[data-chip="report"]')!;
    expect(chip.dataset.chipStatus).toBe('error');
    expect(chip.querySelector('[role="alert"]')?.textContent).toContain('The host did not answer.');
    click([...chip.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Retry'));
    expect(handlers.onRetry).toHaveBeenCalledWith(failed);
  });
});

describe('the project file picker', () => {
  function renderPicker(over: Record<string, unknown> = {}) {
    const search = vi.fn().mockResolvedValue(ENTRIES);
    const onAttach = vi.fn();
    const onClose = vi.fn();
    render(ProjectFilePicker, {
      open: true,
      agentId: 'agent-alpha',
      root: '/workspace/demo-app',
      hostName: 'Local Host',
      onAttach,
      onClose,
      search,
      ...over,
    });
    return { search: (over.search as typeof search) ?? search, onAttach, onClose };
  }

  it('lists the project folder and searches it as the user types', async () => {
    const { search } = renderPicker();
    await settle();
    expect(search).toHaveBeenCalledWith('agent-alpha', '/workspace/demo-app', '');
    expect(qa('[data-entry-index]').map((e) => e.textContent?.includes('app.ts'))).toEqual([false, true, false]);
    expect(q('[role="dialog"]')!.textContent).toContain('/workspace/demo-app');

    const input = q<HTMLInputElement>('input[role="combobox"]')!;
    expect(document.activeElement).toBe(input);
    input.value = 'read';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await settle();
    expect(search).toHaveBeenLastCalledWith('agent-alpha', '/workspace/demo-app', 'read');
  });

  it('attaches several items chosen with the keyboard, by path', async () => {
    const { onAttach, onClose } = renderPicker();
    await settle();
    const input = q<HTMLInputElement>('input[role="combobox"]')!;
    key(input, 'Enter'); // choose "src"
    key(input, 'ArrowDown');
    key(input, 'ArrowDown');
    key(input, 'Enter'); // choose "README.md"
    expect(qa('[role="option"][aria-selected="true"]')).toHaveLength(2);
    expect(q('[data-attach-chosen]')!.textContent).toContain('Attach 2 items');
    key(input, 'Enter', { ctrlKey: true });
    expect(onAttach).toHaveBeenCalledTimes(1);
    expect(onAttach.mock.calls[0][0].map((e: { hostPath: string }) => e.hostPath)).toEqual([
      '/workspace/demo-app/src',
      '/workspace/demo-app/README.md',
    ]);
    expect(onClose).toHaveBeenCalled();
  });

  it('attaches the highlighted item when nothing was chosen', async () => {
    const { onAttach } = renderPicker();
    await settle();
    key(q('input[role="combobox"]'), 'ArrowDown');
    click(q('[data-attach-chosen]'));
    expect(onAttach.mock.calls[0][0]).toEqual([ENTRIES.entries[1]]);
  });

  it('does not offer what is attached already', async () => {
    const { onAttach } = renderPicker({ attached: ['/workspace/demo-app/src'] });
    await settle();
    const first = q('[data-entry-index="0"]')!;
    expect(first.getAttribute('aria-disabled')).toBe('true');
    expect(first.textContent).toContain('attached');
    key(q('input[role="combobox"]'), 'Enter', { ctrlKey: true });
    expect(onAttach).not.toHaveBeenCalled();
  });

  it('says why the folder cannot be listed', async () => {
    renderPicker({
      search: vi.fn().mockResolvedValue({ status: 'missing', message: null, root: '/workspace/demo-app', entries: [], truncated: false }),
    });
    await settle();
    expect(q('[role="alert"]')!.textContent).toContain('The project folder does not exist on Local Host.');
    expect((q('[data-attach-chosen]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('closes with Escape', async () => {
    const { onClose } = renderPicker();
    await settle();
    key(q('input[role="combobox"]'), 'Escape');
    expect(onClose).toHaveBeenCalled();
  });
});

describe('the screenshot picker', () => {
  const targets: CaptureTarget[] = [
    { kind: 'screen', id: 1, label: 'Screen 1', detail: 'Primary', width: 1920, height: 1080, primary: true },
    { kind: 'window', id: 77, label: 'Demo editor', detail: 'editor', width: 1200, height: 800, primary: false },
  ];

  it('lists screens and windows and captures the one chosen after closing itself', async () => {
    const order: string[] = [];
    const onClose = vi.fn(() => order.push('close'));
    const onCapture = vi.fn(() => order.push('capture'));
    render(ScreenshotPicker, { open: true, onClose, onCapture, listTargets: vi.fn().mockResolvedValue(targets) });
    await settle();
    const rows = qa('[data-capture-target]');
    expect(rows.map((r) => r.dataset.captureTarget)).toEqual(['screen:1', 'window:77']);
    expect(document.activeElement).toBe(rows[0]);
    expect(q('[role="dialog"]')!.textContent).toContain('Iris hides itself while the picture is taken');
    key(document.activeElement, 'ArrowDown');
    expect(document.activeElement).toBe(rows[1]);
    click(rows[1]);
    expect(onCapture).toHaveBeenCalledWith(targets[1]);
    expect(order).toEqual(['close', 'capture']);
  });

  it('reports that the screens could not be listed', async () => {
    render(ScreenshotPicker, {
      open: true,
      onClose: vi.fn(),
      onCapture: vi.fn(),
      listTargets: vi.fn().mockRejectedValue(new Error('The screens could not be listed.')),
    });
    await settle();
    expect(q('[role="alert"]')!.textContent).toContain('The screens could not be listed.');
  });
});

describe('the composer', () => {
  const session: SessionSummary = {
    id: 'session-1',
    title: 'Demo session',
    preview: '',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'demo-app',
    projectInferred: false,
    cwd: '/workspace/demo-app',
    gitBranch: null,
    model: 'alpha-text',
    provider: 'provider-alpha',
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    messageCount: 0,
    source: 'api_server',
  };
  const KEY = 'agent-alpha:session-1';

  /** Mount the workspace over a chip store that behaves like the app shell's. */
  function renderComposer(over: Record<string, unknown> = {}) {
    const state = $state({
      chips: (over.attachments as ChatAttachment[] | undefined) ?? [],
      draft: (over.draft as string | undefined) ?? '',
    });
    const onSend = vi.fn().mockResolvedValue(undefined);
    const noop = vi.fn();
    const props = $state({
      session: (over.session as SessionSummary | undefined) ?? session,
      hostName: 'Local Host',
      activeRun: null,
      historyVersion: 0,
      skills: [],
      loadingSkills: false,
      modelOptions: null,
      loadingModelOptions: false,
      favoriteModels: [],
      hosts: [],
      agents: [],
      projects: [],
      onSelectAgent: noop,
      onSelectFolder: noop,
      dropActive: false,
      droppedFiles: null as { paths: string[]; seq: number } | null,
      get draft() {
        return state.draft;
      },
      get attachments() {
        return state.chips;
      },
      onDraftChange: (text: string) => (state.draft = text),
      onAttachmentsPatch: (key: string, patch: (items: ChatAttachment[]) => ChatAttachment[]) => {
        if (key === KEY) state.chips = patch(state.chips);
      },
      onSend,
      onSteer: noop,
      onStop: noop,
      onApprove: noop,
      onDismissRun: noop,
      onSelectModel: noop,
      onRefreshModels: noop,
      onToggleFavoriteModel: noop,
      onNewSession: noop,
      onForkSession: noop,
      onRenameSession: noop,
    });
    render(ChatWorkspace, props);
    return { state, props, onSend };
  }

  async function openMenuAndChoose(action: string) {
    click(q('[data-attach-trigger]'));
    await settle();
    click(q(`[data-attach-action="${action}"]`));
    await settle();
  }

  it('has the plus button where the text button was', async () => {
    renderComposer();
    await settle();
    expect(q('[data-attach-trigger]')).not.toBeNull();
    expect(document.body.textContent).not.toContain('+ Attach');
    expect(q('input[type="file"]')).toBeNull();
  });

  it('opens the menu with its shortcut and omits project entries a remote host cannot serve', async () => {
    rust.getHostCapabilities.mockResolvedValue({ ...REMOTE, bridge: false, uploads: false, projectFiles: false });
    renderComposer();
    await settle();
    key(document.body, 'u', { ctrlKey: true });
    await settle();
    expect(q('[data-attach-menu]')).not.toBeNull();
    expect(qa('[data-attach-action]').map((i) => i.dataset.attachAction)).toEqual(['files', 'images', 'clipboard', 'screenshot', 'url']);
  });

  it('attaches a file copied in a Linux file manager, which the webview shows as text', async () => {
    rust.readClipboard.mockResolvedValue({ kind: 'files', attachments: [staged('a')], folders: [], errors: [], text: null });
    const { state } = renderComposer();
    await settle();
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', {
      value: {
        files: [],
        // What WebKitGTK was seen to give.
        items: [{ kind: 'string' }],
        types: ['text/uri-list'],
        getData: () => '',
      },
    });
    q('textarea')!.dispatchEvent(paste);
    await settle();
    expect(paste.defaultPrevented).toBe(true);
    expect(state.chips.map((c) => c.id)).toEqual(['a']);
  });

  it('uploads files chosen in the system dialog as chips', async () => {
    rust.pickFiles.mockResolvedValue(['/workspace/demo-app/a.txt', '/workspace/demo-app/shot.png']);
    rust.stagePaths.mockResolvedValue({
      attachments: [staged('a'), staged('shot', { kind: 'image', name: 'shot.png', mimeType: 'image/png', thumbnail: PNG })],
      folders: [],
      errors: [],
    });
    const { state } = renderComposer();
    await settle();
    await openMenuAndChoose('files');
    expect(rust.pickFiles).toHaveBeenCalledWith(false);
    expect(rust.stagePaths).toHaveBeenCalledWith(['/workspace/demo-app/a.txt', '/workspace/demo-app/shot.png'], 'upload');
    expect(state.chips.map((c) => [c.id, c.kind, c.source])).toEqual([
      ['a', 'text', 'upload'],
      ['shot', 'image', 'upload'],
    ]);
    expect(qa('[data-chip]')).toHaveLength(2);
  });

  it('in a browser, attaches the device\'s own files: picked, pasted or dropped', async () => {
    rust.attachesFromBrowser.mockReturnValue(true);
    rust.uploadDeviceFiles.mockImplementation(async (files: File[], source: string) => ({
      attachments: files.map((file) => staged(file.name, { name: file.name, owned: true, source })),
      folders: [],
      errors: [],
    }));
    const { state } = renderComposer();
    await settle();

    // The menu offers the device's picker, and neither the server's clipboard nor its screen.
    click(q('[data-attach-trigger]'));
    await settle();
    expect(qa('[data-attach-action]').map((el) => el.getAttribute('data-attach-action'))).toEqual(
      buildAttachMenu({ caps: LOCAL, projectFolder: '/workspace/demo-app', inBrowser: true }).map((e) => e.id),
    );
    expect(q('[data-attach-action="clipboard"]')).toBeNull();
    expect(q('[data-attach-action="screenshot"]')).toBeNull();

    // Photos: the hidden input is limited to pictures and opened; the system dialog is not.
    const input = q('[data-device-file-input]') as HTMLInputElement;
    const opened = vi.spyOn(input, 'click').mockImplementation(() => {});
    click(q('[data-attach-action="images"]'));
    await settle();
    expect(opened).toHaveBeenCalledTimes(1);
    expect(input.accept).toBe('image/*');
    expect(rust.pickFiles).not.toHaveBeenCalled();
    const photo = new File(['p'], 'IMG_0042.jpg', { type: 'image/jpeg' });
    Object.defineProperty(input, 'files', { configurable: true, value: [photo] });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(rust.uploadDeviceFiles).toHaveBeenLastCalledWith([photo], 'photos');

    // Paste: the files of the paste itself, a nameless picture under a name of its own.
    const pasted = new File(['c'], 'image.png', { type: 'image/png' });
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', {
      value: { files: [pasted], items: [{ kind: 'file' }], getData: () => '' },
    });
    q('textarea')!.dispatchEvent(paste);
    await settle();
    expect(paste.defaultPrevented).toBe(true);
    expect(rust.readClipboard).not.toHaveBeenCalled();
    const [pastedFiles, pastedSource] = rust.uploadDeviceFiles.mock.lastCall!;
    expect(pastedSource).toBe('clipboard');
    expect(pastedFiles[0].name).toMatch(/^Pasted image .*\.png$/);

    // Drop: an overlay while files hover, then the dropped files.
    const dropped = new File(['d'], 'report.pdf');
    const drag = (type: string) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files: [dropped] } });
      q('[data-folder-drop="chat"]')!.dispatchEvent(event);
      flushSync();
      return event;
    };
    drag('dragenter');
    expect(q('[data-chat-drop-overlay]')).not.toBeNull();
    expect(drag('dragover').defaultPrevented).toBe(true);
    drag('drop');
    await settle();
    expect(q('[data-chat-drop-overlay]')).toBeNull();
    expect(rust.uploadDeviceFiles).toHaveBeenLastCalledWith([dropped], 'drop');

    expect(state.chips.map((c) => [c.name.replace(/^Pasted image .*/, 'pasted'), c.source])).toEqual([
      ['IMG_0042.jpg', 'photos'],
      ['pasted', 'clipboard'],
      ['report.pdf', 'drop'],
    ]);
  });

  it('filters the system dialog to images for photos', async () => {
    rust.pickFiles.mockResolvedValue([]);
    renderComposer();
    await settle();
    await openMenuAndChoose('images');
    expect(rust.pickFiles).toHaveBeenCalledWith(true);
    expect(rust.stagePaths).not.toHaveBeenCalled();
  });

  it('reports files that could not be read and keeps the rest', async () => {
    rust.pickFiles.mockResolvedValue(['/workspace/demo-app/a.txt', '/workspace/demo-app/gone.txt']);
    rust.stagePaths.mockResolvedValue({
      attachments: [staged('a')],
      folders: [],
      errors: [{ name: 'gone.txt', path: '/workspace/demo-app/gone.txt', code: 'not_found', message: '"gone.txt" could not be read: not found' }],
    });
    const { state } = renderComposer();
    await settle();
    await openMenuAndChoose('files');
    expect(state.chips.map((c) => c.id)).toEqual(['a']);
    expect(document.body.textContent).toContain('"gone.txt" could not be read');
  });

  it('adds project files and folders by path from the picker', async () => {
    const { state } = renderComposer();
    await settle();
    await openMenuAndChoose('project');
    expect(rust.searchProjectFiles).toHaveBeenCalledWith('agent-alpha', '/workspace/demo-app', '');
    click(q('[data-entry-index="0"]'));
    click(q('[data-attach-chosen]'));
    await settle();
    expect(state.chips).toHaveLength(1);
    expect(state.chips[0]).toMatchObject({ kind: 'path', hostPath: '/workspace/demo-app/src', isDir: true, source: 'project' });
    expect(rust.stagePaths).not.toHaveBeenCalled();
  });

  it('pastes a picture or copied files from the clipboard as chips', async () => {
    rust.readClipboard.mockResolvedValue({
      kind: 'image',
      attachments: [staged('clip', { kind: 'image', name: 'Pasted image.png', mimeType: 'image/png', owned: true, thumbnail: PNG })],
      folders: [],
      errors: [],
      text: null,
    });
    const { state } = renderComposer();
    await settle();
    await openMenuAndChoose('clipboard');
    expect(rust.readClipboard).toHaveBeenCalledTimes(1);
    expect(state.chips.map((c) => [c.kind, c.source])).toEqual([['image', 'clipboard']]);
  });

  it('turns long clipboard text into a text attachment and puts short text in the message', async () => {
    const long = 'x'.repeat(4000);
    rust.readClipboard.mockResolvedValueOnce({ kind: 'text', attachments: [], folders: [], errors: [], text: long });
    rust.stageText.mockResolvedValue(staged('pasted', { name: 'Pasted text.txt', owned: true, size: 4000 }));
    const { state } = renderComposer();
    await settle();
    await openMenuAndChoose('clipboard');
    expect(rust.stageText.mock.calls[0][1]).toBe(long);
    expect(rust.stageText.mock.calls[0][2]).toBe('paste');
    expect(state.chips.map((c) => c.id)).toEqual(['pasted']);
    expect(state.draft).toBe('');

    rust.readClipboard.mockResolvedValueOnce({ kind: 'text', attachments: [], folders: [], errors: [], text: 'short note' });
    await openMenuAndChoose('clipboard');
    expect(state.draft).toBe('short note');
    expect(state.chips).toHaveLength(1);
  });

  it('says so when the clipboard holds nothing to attach', async () => {
    rust.readClipboard.mockResolvedValue({ kind: 'empty', attachments: [], folders: [], errors: [], text: null });
    renderComposer();
    await settle();
    await openMenuAndChoose('clipboard');
    expect(document.body.textContent).toContain('The clipboard holds nothing that can be attached.');
  });

  it('handles Ctrl+V of files and long text in the message, and leaves short text alone', async () => {
    rust.readClipboard.mockResolvedValue({ kind: 'files', attachments: [staged('copied')], folders: [], errors: [], text: null });
    rust.stageText.mockResolvedValue(staged('pasted', { owned: true }));
    const { state } = renderComposer();
    await settle();
    const textarea = q('textarea')!;
    const paste = (data: { files?: unknown[]; items?: unknown[]; text?: string }) => {
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', {
        value: { files: data.files ?? [], items: data.items ?? [], types: ['text/plain'], getData: () => data.text ?? '' },
      });
      textarea.dispatchEvent(event);
      return event;
    };

    expect(paste({ text: 'short' }).defaultPrevented).toBe(false);
    expect(rust.readClipboard).not.toHaveBeenCalled();

    expect(paste({ files: [{}], items: [{ kind: 'file' }] }).defaultPrevented).toBe(true);
    await settle();
    expect(state.chips.map((c) => c.id)).toEqual(['copied']);

    expect(paste({ text: 'y'.repeat(3001) }).defaultPrevented).toBe(true);
    await settle();
    expect(state.chips.map((c) => c.id)).toEqual(['copied', 'pasted']);
  });

  it('takes a screenshot of the chosen screen', async () => {
    const screen: CaptureTarget = { kind: 'screen', id: 1, label: 'Screen 1', detail: null, width: 1920, height: 1080, primary: true };
    rust.listCaptureTargets.mockResolvedValue([screen]);
    rust.captureTarget.mockResolvedValue(staged('cap', { kind: 'image', name: 'Screenshot.png', mimeType: 'image/png', owned: true, thumbnail: PNG }));
    const { state } = renderComposer();
    await settle();
    await openMenuAndChoose('screenshot');
    click(q('[data-capture-target="screen:1"]'));
    await settle();
    expect(rust.captureTarget.mock.calls[0][0]).toEqual(screen);
    expect(rust.captureTarget.mock.calls[0][1]).toMatch(/^Screenshot \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}\.png$/);
    expect(state.chips.map((c) => [c.kind, c.source])).toEqual([['image', 'screenshot']]);
    expect(q('[data-screenshot-picker]')).toBeNull();
  });

  it('starts an @ reference and inserts the chosen project file the way Hermes writes it', async () => {
    const { state } = renderComposer();
    await settle();
    await openMenuAndChoose('mention');
    expect(state.draft).toBe('@');
    await new Promise((resolve) => setTimeout(resolve, 180));
    await settle();
    expect(q('[data-mention-palette]')).not.toBeNull();
    expect(rust.searchProjectFiles).toHaveBeenLastCalledWith('agent-alpha', '/workspace/demo-app', '', 30);
    const textarea = q('textarea')!;
    key(textarea, 'ArrowDown');
    key(textarea, 'Enter');
    await settle();
    expect(state.draft).toBe('@file:src/app.ts ');
    expect(q('[data-mention-palette]')).toBeNull();
  });

  it('attaches a web page from its address, and says what is wrong with a bad one', async () => {
    const { state } = renderComposer();
    await settle();
    await openMenuAndChoose('url');
    const input = q<HTMLInputElement>('[data-attach-url-dialog] input')!;
    expect(document.activeElement).toBe(input);

    input.value = 'ftp://example.test/file';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    key(input, 'Enter');
    await settle();
    expect(q('[data-attach-url-dialog] [role="alert"]')?.textContent).toContain('Only http and https pages');
    expect(state.chips).toEqual([]);

    input.value = 'example.test/guide';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    expect(q('[data-attach-url-dialog] [role="alert"]')).toBeNull();
    key(input, 'Enter');
    await settle();
    expect(q('[data-attach-url-dialog]')).toBeNull();
    expect(state.chips.map((c) => [c.kind, c.name, c.hostPath])).toEqual([['url', 'example.test/guide', 'https://example.test/guide']]);
    expect(q('[data-chip]')?.textContent).toContain('Web page');
    // Nothing was staged for it, and removing it discards nothing.
    expect(rust.stagePaths).not.toHaveBeenCalled();
    q<HTMLButtonElement>('[data-chip] button[aria-label^="Remove"]')!.click();
    await settle();
    expect(state.chips).toEqual([]);
    expect(rust.discardAttachment).not.toHaveBeenCalled();

    // Cancelling gives focus back to where it was.
    q<HTMLTextAreaElement>('textarea')!.focus();
    key(document.body, 'u', { ctrlKey: true });
    await settle();
    click(q('[data-attach-action="url"]'));
    await settle();
    key(q('[data-attach-url-dialog] input')!, 'Escape');
    await settle();
    expect(q('[data-attach-url-dialog]')).toBeNull();
    expect(document.activeElement).toBe(q('textarea'));
  });

  it('attaches files dropped on the chat and shows a drop overlay while they hover', async () => {
    rust.stagePaths.mockResolvedValue({ attachments: [staged('dropped')], folders: ['/workspace/demo-app/docs'], errors: [] });
    const { state, props } = renderComposer();
    await settle();
    expect(q('[data-folder-drop="chat"]')).not.toBeNull();
    expect(q('[data-chat-drop-overlay]')).toBeNull();
    props.dropActive = true;
    flushSync();
    expect(q('[data-chat-drop-overlay]')!.textContent).toContain('Drop to attach');
    props.dropActive = false;
    props.droppedFiles = { paths: ['/workspace/demo-app/dropped.txt', '/workspace/demo-app/docs'], seq: 1 };
    flushSync();
    await settle();
    expect(rust.stagePaths).toHaveBeenCalledWith(['/workspace/demo-app/dropped.txt', '/workspace/demo-app/docs'], 'drop');
    // The folder is on the same computer as the agent, so it is referred to by path.
    expect(state.chips.map((c) => [c.kind, c.name])).toEqual([
      ['text', 'dropped.txt'],
      ['path', 'docs'],
    ]);
  });

  it('uploads a plain file to a host on another computer before it can be sent', async () => {
    rust.getHostCapabilities.mockResolvedValue(REMOTE);
    rust.pickFiles.mockResolvedValue(['/workspace/demo-app/report.pdf']);
    rust.stagePaths.mockResolvedValue({
      attachments: [staged('report', { kind: 'file', name: 'report.pdf', mimeType: 'application/pdf', size: 4096 })],
      folders: [],
      errors: [],
    });
    let finish: (value: StagedAttachment) => void = () => {};
    rust.uploadAttachment.mockReturnValue(new Promise<StagedAttachment>((resolve) => (finish = resolve)));
    const { state, onSend } = renderComposer({ draft: 'Read this' });
    await settle();
    await openMenuAndChoose('files');
    expect(rust.uploadAttachment).toHaveBeenCalledWith('agent-alpha', 'report');
    expect(state.chips[0].status).toBe('uploading');

    // Sending waits for the upload.
    key(q('textarea'), 'Enter');
    await settle();
    expect(onSend).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('"report.pdf" is still uploading.');

    finish(staged('report', { kind: 'file', uploaded: { agentId: 'agent-alpha', hostId: 'host-remote', path: '/srv/hermes/attachments/iris_0123456789ab_report.pdf' } }));
    await settle();
    expect(state.chips[0]).toMatchObject({ status: 'ready', uploadedFor: 'agent-alpha' });
    key(q('textarea'), 'Enter');
    await settle();
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('shows a failed upload on its chip and removes the staged file with the chip', async () => {
    rust.getHostCapabilities.mockResolvedValue(REMOTE);
    rust.pickFiles.mockResolvedValue(['/workspace/demo-app/report.pdf']);
    rust.stagePaths.mockResolvedValue({
      attachments: [staged('report', { kind: 'file', name: 'report.pdf', mimeType: 'application/pdf' })],
      folders: [],
      errors: [],
    });
    rust.uploadAttachment.mockRejectedValue(new Error('The host did not answer.'));
    const { state } = renderComposer();
    await settle();
    await openMenuAndChoose('files');
    expect(state.chips[0]).toMatchObject({ status: 'error', error: 'The host did not answer.' });
    expect(q('[data-chip="report"] [role="alert"]')!.textContent).toContain('The host did not answer.');
    click(q('[aria-label="Remove report.pdf"]'));
    expect(state.chips).toEqual([]);
    expect(rust.discardAttachment).toHaveBeenCalledWith('report');
  });

  it('uploads a restored file once the host is known, and follows its progress', async () => {
    rust.getHostCapabilities.mockResolvedValue(REMOTE);
    let progress: (event: { id: string; sent: number; total: number }) => void = () => {};
    rust.listenUploadProgress.mockImplementation(async (fn: typeof progress) => {
      progress = fn;
      return () => {};
    });
    let finish: (value: StagedAttachment) => void = () => {};
    rust.uploadAttachment.mockReturnValue(new Promise<StagedAttachment>((resolve) => (finish = resolve)));
    // As a draft brings it back after a restart: ready, and not yet on the host.
    const restored = chipFromStaged(staged('report', { kind: 'file', name: 'report.pdf', mimeType: 'application/pdf', size: 4096 }));
    const { state } = renderComposer({ attachments: [restored] });
    await settle();
    expect(rust.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(rust.uploadAttachment).toHaveBeenCalledWith('agent-alpha', 'report');
    expect(state.chips[0].status).toBe('uploading');

    progress({ id: 'report', sent: 1024, total: 4096 });
    progress({ id: 'something-else', sent: 1, total: 2 });
    await settle();
    expect(state.chips[0].progress).toBe(0.25);

    finish(staged('report', { kind: 'file' }));
    await settle();
    expect(state.chips[0]).toMatchObject({ status: 'ready', uploadedFor: 'agent-alpha' });
    expect(rust.uploadAttachment).toHaveBeenCalledTimes(1);
  });

  it('marks a restored file the host cannot receive instead of leaving it to fail on send', async () => {
    rust.getHostCapabilities.mockResolvedValue({ ...REMOTE, bridge: false, uploads: false });
    const restored = chipFromStaged(staged('report', { kind: 'file', name: 'report.pdf', mimeType: 'application/pdf' }));
    const { state } = renderComposer({ attachments: [restored] });
    await settle();
    expect(rust.uploadAttachment).not.toHaveBeenCalled();
    expect(state.chips[0].status).toBe('error');
    expect(state.chips[0].error).toContain('cannot be sent to this host');
  });

  it('warns before sending when the model is known not to accept pictures', async () => {
    rust.getHostCapabilities.mockResolvedValue(REMOTE);
    rust.getModelVision.mockResolvedValue(false);
    const picture = chipFromStaged(staged('shot', { kind: 'image', name: 'shot.png', mimeType: 'image/png', thumbnail: PNG }));
    renderComposer({ attachments: [picture] });
    await settle();
    expect(rust.getModelVision).toHaveBeenCalledWith('agent-alpha', 'provider-alpha', 'alpha-text');
    expect(q('[data-vision-note]')!.textContent).toContain('This model does not accept pictures');
  });

  it('sends the chips with the message, clears them, and remembers the files', async () => {
    const note = chipFromStaged(staged('notes'));
    const { state, onSend } = renderComposer({ attachments: [note], draft: 'Summarise' });
    await settle();
    key(q('textarea'), 'Enter');
    await settle();
    expect(onSend).toHaveBeenCalledWith('Summarise', [note]);
    expect(state.chips).toEqual([]);
    expect(state.draft).toBe('');
    expect(JSON.parse(localStorage.getItem('iris.recentAttachments') ?? '[]')[0].path).toBe('/workspace/demo-app/notes.txt');
  });

  it('puts the chips back when the message could not be sent', async () => {
    const note = chipFromStaged(staged('notes'));
    const { state, onSend } = renderComposer({ attachments: [note], draft: 'Summarise' });
    onSend.mockRejectedValue(new Error('The gateway did not answer.'));
    await settle();
    key(q('textarea'), 'Enter');
    await settle();
    expect(state.chips).toEqual([note]);
    expect(state.draft).toBe('Summarise');
    expect(document.body.textContent).toContain('The gateway did not answer.');
    expect(rust.discardAttachment).not.toHaveBeenCalled();
  });

  it('moves the same native player into fullscreen and back without taking over Space', async () => {
    ipc.getSessionMessages.mockResolvedValue({
      data: [{ id: 1, role: 'assistant', content: 'MEDIA:https://example.com/demo.mp4' }],
    });
    const { props } = renderComposer();
    await settle();
    // A video from the web is loaded by a click.
    q('[data-remote-media="video"]')!.click();
    const player = q<HTMLVideoElement>('.iris-media-video-card video')!;
    const card = player.parentElement!;
    const scroll = q('[data-transcript-scroll]')!;
    // jsdom has no layout. Simulate the reader scrolling away from the end.
    Object.defineProperties(scroll, { scrollHeight: { value: 1200 }, clientHeight: { value: 400 } });
    scroll.scrollTop = 120;
    scroll.dispatchEvent(new Event('scroll'));
    player.currentTime = 8;
    player.focus();
    const open = new MouseEvent('click', { bubbles: true, cancelable: true });
    player.dispatchEvent(open);
    flushSync();
    expect(open.defaultPrevented).toBe(true);
    expect(q('dialog video')).toBe(player);
    expect(qa('video')).toHaveLength(1);
    expect(player.controls).toBe(true);
    expect(document.activeElement).toBe(player);

    props.historyVersion += 1;
    props.session = { ...props.session, updatedAt: 3000 };
    await settle();
    expect(q('dialog video')).toBe(player);
    // The browser owns Space. A second handler would double-toggle playback.
    const space = new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true });
    player.dispatchEvent(space);
    expect(space.defaultPrevented).toBe(false);
    key(player, 'Escape');
    expect(q('dialog')).toBeNull();
    expect(player.parentElement).toBe(card);
    expect(player.currentTime).toBe(8);
    expect(document.activeElement).toBe(player);
    expect(scroll.scrollTop).toBe(120);

    click(player);
    click(q('button[aria-label="Exit fullscreen"]'));
    expect(player.parentElement).toBe(card);
    expect(qa('video')).toHaveLength(1);
    expect(document.activeElement).toBe(player);
    const composer = q('textarea')!;
    composer.focus();
    key(composer, ' ');
    expect(document.activeElement).toBe(composer);
  });

  it('renders a stored message with its pictures and files, the same as it was sent', async () => {
    const hash = 'ab'.repeat(16);
    const path = `/srv/hermes/cache/documents/native-inputs/${'ab'.repeat(32)}/api_${hash}.png`;
    ipc.getSessionMessages.mockResolvedValue({
      data: [
        {
          id: 1,
          role: 'user',
          timestamp: 1000,
          content:
            `Describe these\n\n--- Attached file: notes.txt ---\nalpha\n--- End of notes.txt ---\n\n` +
            `[Attached files: these paths are on your host. Open them with your file tools when you need their content.]\n` +
            `- file "report.pdf" (application/pdf, 1.2 MB): /workspace/demo-app/report.pdf\n[End of attached files]\n\n` +
            `[Image attached at: ${path}]`,
        },
        { id: 2, role: 'assistant', timestamp: 1001, content: 'Done.' },
      ],
    });
    rust.getSentImageThumbnails.mockResolvedValue([{ path, hash, thumbnail: PNG }]);
    rust.getSentImagePreview.mockResolvedValue('data:image/png;base64,BBBB');
    renderComposer();
    await settle();

    const bubble = q('[data-block="user"]')!;
    expect(rust.getSentImageThumbnails).toHaveBeenCalledWith('agent-alpha', [path]);
    expect(bubble.querySelector<HTMLImageElement>('[data-sent-picture] img')?.getAttribute('src')).toBe(PNG);
    expect([...bubble.querySelectorAll('[data-sent-file]')].map((f) => f.textContent?.trim())).toEqual(['notes.txt', 'report.pdf']);
    expect(bubble.textContent).toContain('Describe these');
    expect(bubble.textContent).not.toContain('Image attached at');
    expect(bubble.textContent).not.toContain('End of attached files');

    // A thumbnail opens larger.
    const picture = bubble.querySelector<HTMLButtonElement>('[data-sent-picture]')!;
    picture.focus();
    click(picture);
    await settle();
    expect(rust.getSentImagePreview).toHaveBeenCalledWith(hash);
    expect(q('[data-attachment-preview] img')?.getAttribute('src')).toBe('data:image/png;base64,BBBB');
    key(q('[data-attachment-preview]'), 'Escape');
    expect(q('[data-attachment-preview]')).toBeNull();

    expect(document.activeElement).toBe(picture);

    // A text file sent inline can be read again.
    click(bubble.querySelector('[data-sent-file="text"]'));
    await settle();
    expect(q('[data-attachment-preview] pre')?.textContent).toBe('alpha');
  });
});
