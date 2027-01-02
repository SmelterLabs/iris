// @vitest-environment jsdom
/**
 * Right-click in the chat of the running app: a message, selected text, a code block, a
 * picture, the composer, and a place with nothing to offer.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App.svelte';
import * as ipc from './lib/ipc';
import { FILES_BLOCK_FOOTER, FILES_BLOCK_HEADER } from './lib/attachments';
import { artifactFileActions } from './lib/artifactsIpc';
import * as attachmentsIpc from './lib/attachmentsIpc';
import { _resetContextMenuForTest } from './lib/contextMenu.svelte';
import { registerChatMenus } from './lib/contextMenus/chat';
import * as saveFile from './lib/saveFile';
import type { SessionSummary, UiPreferences } from './lib/types';

vi.mock('./lib/ipc', { spy: true });
vi.mock('./lib/attachmentsIpc', { spy: true });
vi.mock('./lib/saveFile', { spy: true });

const PICTURE = 'data:image/png;base64,iVBORw0KGgo=';
const REPLY = 'Run the **checks** first:\n\n```sh\npnpm run check\n```\n\nThen tag the release.';
const sessions: SessionSummary[] = [{
  id: 'first', title: 'First', hostId: 'host-local', agentId: 'local-root', agentName: 'Alpha',
  agentColor: '#6366f1', projectName: 'Demo', cwd: null, gitBranch: 'main', model: null,
  provider: null, preview: '', status: 'idle', pinned: false, archived: false,
  createdAt: 1, updatedAt: 1, messageCount: 2, source: 'api_server',
}];
const history = (forkRevision?: string) => ({
  session_id: 'first',
  forkRevision,
  data: [
    { id: 1, role: 'user', content: [{ type: 'text', text: 'How do I release?' }, { type: 'image_url', image_url: { url: PICTURE } }] },
    { id: 2, role: 'assistant', content: REPLY },
  ],
});
const messages = vi.mocked(ipc.getSessionMessages);
const writeText = vi.fn(async (_text: string) => {});
let app: ReturnType<typeof mount>;

async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  flushSync();
}

const menu = () => document.querySelector<HTMLElement>('[data-context-menu]');
const labels = () =>
  [...(menu()?.children ?? [])].map((el) =>
    el.getAttribute('role') === 'separator' ? '—' : el.querySelector('span')?.textContent?.trim(),
  );
const item = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[data-context-menu] [role="menuitem"]')].find(
    (el) => el.querySelector('span')?.textContent?.trim() === label,
  )!;
const composer = () => document.querySelector<HTMLTextAreaElement>('[data-composer] textarea')!;
const reply = () => document.querySelector<HTMLElement>('[data-block="reply"]')!;
const user = () => document.querySelector<HTMLElement>('[data-block="user"]')!;

function rightClick(target: Element) {
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 30, clientY: 30 });
  target.dispatchEvent(event);
  flushSync();
  return event;
}

async function choose(label: string) {
  item(label).click();
  await settle();
}

function select(node: Node) {
  const range = document.createRange();
  range.selectNodeContents(node);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
}

async function start(revision?: string, data: unknown[] = history().data) {
  messages.mockImplementation(async () => ({ ...history(revision), data }) as never);
  app = mount(App, { target: document.body });
  await settle();
  document.querySelector<HTMLButtonElement>('[data-session-row] button')!.click();
  await settle();
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  _resetContextMenuForTest({ desktop: true });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText }, platform: 'Win32' });
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions, errors: [] });
  vi.mocked(ipc.getSession).mockImplementation(async () => sessions[0]);
  vi.mocked(ipc.getModelOptions).mockResolvedValue({ model: 'demo', provider: 'test', providers: [] });
  vi.mocked(ipc.listenRunEvents).mockResolvedValue(() => {});
});

afterEach(async () => {
  await unmount(app);
  _resetContextMenuForTest();
  window.getSelection()?.removeAllRanges();
  document.body.innerHTML = '';
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('an agent reply offers both copies, a quote and the fork, with the reason when it cannot fork', async () => {
  await start();
  const event = rightClick(reply().querySelector('p')!);
  expect(event.defaultPrevented).toBe(true);
  expect(menu()!.getAttribute('aria-label')).toBe('Message');
  expect(labels()).toEqual(['Copy message', 'Copy as Markdown', 'Quote in reply', 'Fork from here']);
  expect(item('Fork from here').getAttribute('aria-disabled')).toBe('true');
  expect(item('Fork from here').title).toContain('compatible Iris gateway bridge');

  await choose('Copy as Markdown');
  expect(writeText).toHaveBeenLastCalledWith(REPLY);
  expect(menu()).toBeNull();

  rightClick(reply().querySelector('p')!);
  await choose('Copy message');
  const copied = writeText.mock.calls.at(-1)![0];
  expect(copied).toContain('Run the checks first:');
  expect(copied).toContain('pnpm run check');
  // Neither the Markdown marks nor the code block's own header are part of the text.
  expect(copied).not.toContain('**');
  expect(copied).not.toMatch(/shCopy|Copy\s*pnpm/);
});

it('forks at a message when the gateway checks the message itself', async () => {
  await start('gateway');
  vi.mocked(ipc.forkThroughMessage).mockResolvedValueOnce({ ...sessions[0], id: 'child' });
  rightClick(reply().querySelector('p')!);
  expect(item('Fork from here').getAttribute('aria-disabled')).not.toBe('true');
  await choose('Fork from here');
  expect(ipc.forkThroughMessage).toHaveBeenCalledExactlyOnceWith(
    'local-root', 'first', 2, 'gateway', expect.stringMatching(/^[0-9a-f]{32}$/),
  );
});

it('a message of your own has no Markdown copy', async () => {
  await start();
  rightClick(user().querySelector('.whitespace-pre-wrap')!);
  expect(labels()).toEqual(['Copy message', 'Quote in reply', 'Save request', 'Fork from here']);
  await choose('Copy message');
  expect(writeText).toHaveBeenLastCalledWith('How do I release?');
});

it('forks from the message through the existing fork when the gateway supports it', async () => {
  const revision = 'a'.repeat(64);
  await start(revision);
  vi.mocked(ipc.forkThroughMessage).mockResolvedValueOnce({ ...sessions[0], id: 'branch', title: 'Branch' });
  rightClick(reply().querySelector('p')!);
  expect(item('Fork from here').getAttribute('aria-disabled')).toBeNull();
  await choose('Fork from here');
  expect(ipc.forkThroughMessage).toHaveBeenCalledExactlyOnceWith(
    'local-root', 'first', 2, revision, expect.stringMatching(/^[0-9a-f]{32}$/),
  );
});

it('saves a message of your own as a request, asking every time for which project', async () => {
  const saved = () => vi.mocked(ipc.saveUiPreferences).mock.calls.at(-1)?.[0].savedRequests;
  const open = async () => {
    rightClick(user().querySelector('.whitespace-pre-wrap')!);
    await choose('Save request');
    expect(document.querySelector('[data-menu-heading]')!.textContent).toBe('Save this request for');
  };
  await start();
  const before = vi.mocked(ipc.saveUiPreferences).mock.calls.length;
  await open();
  // Only asked so far: nothing is stored until a project is chosen.
  expect(vi.mocked(ipc.saveUiPreferences).mock.calls).toHaveLength(before);
  // This chat has no folder, so there is no project to save it for.
  expect(item('This project only').getAttribute('aria-disabled')).toBe('true');
  await choose('Every project');
  expect(saved()!.at(-1)).toEqual({ id: expect.any(String), text: 'How do I release?' });
  expect(document.querySelector('[data-request-notice]')!.textContent).toContain('Saved for every project');

  // The second time it asks again; the same request for the same projects is not stored twice.
  const count = saved()!.length;
  await open();
  await choose('Every project');
  expect(saved()).toHaveLength(count);
  expect(document.querySelector('[data-request-notice]')!.textContent).toContain('Already saved');

  // An agent's reply is not a request.
  rightClick(reply().querySelector('p')!);
  expect(labels()).not.toContain('Save request');
});

it('names the project of the chat and saves the request for its folder', async () => {
  vi.mocked(ipc.listAllSessions).mockResolvedValue({
    sessions: [{ ...sessions[0], cwd: '/work/notes', projectName: 'notes' }],
    errors: [],
  });
  await start();
  rightClick(user().querySelector('.whitespace-pre-wrap')!);
  await choose('Save request');
  await choose('notes only');
  expect(vi.mocked(ipc.saveUiPreferences).mock.calls.at(-1)![0].savedRequests!.at(-1)).toEqual({
    id: expect.any(String),
    text: 'How do I release?',
    projectPath: '/work/notes',
  });
});

it('a request that cannot be stored says so and is not kept', async () => {
  await start();
  vi.mocked(ipc.saveUiPreferences).mockRejectedValueOnce('Disk full');
  rightClick(user().querySelector('.whitespace-pre-wrap')!);
  await choose('Save request');
  await choose('Every project');
  expect(document.querySelector('[data-composer]')!.parentElement!.textContent).toContain('Disk full');
  expect(document.querySelector('[data-request-notice]')).toBeNull();
});

it('quotes a message into the composer after what is already written', async () => {
  await start();
  const input = composer();
  input.value = 'Draft so far';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
  rightClick(user().querySelector('.whitespace-pre-wrap')!);
  await choose('Quote in reply');
  expect(composer().value).toBe('Draft so far\n\n> How do I release?\n');
});

it('selected text gets Copy, Quote in reply and a new session that starts with the quote', async () => {
  await start();
  const paragraph = reply().querySelectorAll('p')[1];
  select(paragraph);
  rightClick(paragraph);
  expect(labels()).toEqual([
    'Copy',
    'Quote in reply',
    'Ask about this in a new session',
    '—',
    'Copy message',
    'Copy as Markdown',
    'Fork from here',
  ]);
  await choose('Copy');
  expect(writeText).toHaveBeenLastCalledWith('Then tag the release.');

  select(paragraph);
  rightClick(paragraph);
  await choose('Quote in reply');
  expect(composer().value).toBe('> Then tag the release.\n');

  select(paragraph);
  rightClick(paragraph);
  await choose('Ask about this in a new session');
  expect(document.querySelector('[data-new-chat-heading]')!.textContent).toContain('What should Primary work on?');
  expect(composer().value).toBe('> Then tag the release.\n\n');
});

it('a code block adds Copy code and Save as file above the message items', async () => {
  vi.mocked(saveFile.canSaveFiles).mockReturnValue(true);
  vi.mocked(saveFile.saveTextAsFile).mockResolvedValue('snippet.sh');
  await start();
  rightClick(reply().querySelector('pre code')!);
  // No terminal in the browser client, so nothing offers to send the code to one.
  expect(labels()).toEqual([
    'Copy code',
    'Save as file…',
    '—',
    'Copy message',
    'Copy as Markdown',
    'Quote in reply',
    'Fork from here',
  ]);
  await choose('Copy code');
  expect(writeText).toHaveBeenLastCalledWith('pnpm run check');

  rightClick(reply().querySelector('pre code')!);
  await choose('Save as file…');
  // The name follows the language of the block; the user confirms it in the save dialog.
  expect(saveFile.saveTextAsFile).toHaveBeenCalledExactlyOnceWith('snippet.sh', 'pnpm run check');
});

it('a code block has no Save as file where files cannot be saved', async () => {
  vi.mocked(saveFile.canSaveFiles).mockReturnValue(false);
  await start();
  rightClick(reply().querySelector('pre code')!);
  expect(labels()).not.toContain('Save as file…');
  expect(labels()).not.toContain('Send to terminal');
});

it('says so beside the composer when the file could not be saved', async () => {
  vi.mocked(saveFile.canSaveFiles).mockReturnValue(true);
  vi.mocked(saveFile.saveTextAsFile).mockRejectedValue(new Error('disk full'));
  await start();
  rightClick(reply().querySelector('pre code')!);
  await choose('Save as file…');
  expect(document.body.textContent).toContain('Could not save the file.');
});

it('a code block sends its code to the terminal where there is one', async () => {
  await start();
  const sendToTerminal = vi.fn();
  // The desktop app passes this action; registered last, it is the one the menu uses.
  const undo = registerChatMenus(() => ({
    quote: () => {},
    report: () => {},
    paste: () => {},
    attach: () => [],
    sendToTerminal,
  }));
  try {
    rightClick(reply().querySelector('pre code')!);
    expect(labels().slice(0, 3)).toEqual(['Copy code', 'Send to terminal', '—']);
    expect(item('Send to terminal').title).toContain('One line waits for Enter');
    await choose('Send to terminal');
    expect(sendToTerminal).toHaveBeenCalledExactlyOnceWith('pnpm run check');
  } finally {
    undo();
  }
});

it('the model button offers the picker, and the model actions once the model is known', async () => {
  await start();
  const button = document.querySelector<HTMLButtonElement>('[data-composer] [data-model-picker-trigger]')!;
  const event = rightClick(button);
  expect(event.defaultPrevented).toBe(true);
  expect(menu()!.getAttribute('aria-label')).toBe('Model');
  // This session has not reported its model yet.
  expect(labels()).toEqual(['Switch model…']);
  expect(button.getAttribute('aria-expanded')).toBe('false');
  await choose('Switch model…');
  expect(button.getAttribute('aria-expanded')).toBe('true');
});

it('the model button stars the model of the session and makes it the default of the agent', async () => {
  const withModel = { ...sessions[0], model: 'model-one', provider: 'provider-a' };
  vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions: [withModel], errors: [] });
  vi.mocked(ipc.getSession).mockImplementation(async () => withModel);
  vi.mocked(ipc.saveUiPreferences).mockImplementation(async (ui) => ui as UiPreferences);
  await start();
  const button = () => document.querySelector<HTMLButtonElement>('[data-composer] [data-model-picker-trigger]')!;
  rightClick(button());
  expect(labels()).toEqual(['Switch model…', '—', 'Set as default for Alpha', 'Add to favorites']);
  await choose('Add to favorites');
  expect(vi.mocked(ipc.saveUiPreferences).mock.calls.at(-1)![0].favoriteModels).toEqual([
    expect.objectContaining({ provider: 'provider-a', model: 'model-one' }),
  ]);

  rightClick(button());
  expect(labels()).toContain('Remove from favorites');
});

it('a picture opens its preview and can be copied where the webview allows it', async () => {
  await start();
  const picture = user().querySelector('img')!;
  rightClick(picture);
  expect(menu()!.getAttribute('aria-label')).toBe('Picture');
  expect(labels()).toEqual(['Open preview']);
  await choose('Open preview');
  const viewer = document.querySelector('dialog[open][data-attachment-preview]');
  expect(viewer?.querySelector('img')?.getAttribute('src')).toBe(picture.getAttribute('src'));
  viewer!.querySelector<HTMLButtonElement>('button[aria-label="Exit fullscreen"]')!.click();
  flushSync();
  expect(viewer!.isConnected).toBe(false);

  vi.stubGlobal('ClipboardItem', class {});
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText, write: vi.fn() } });
  rightClick(picture);
  expect(labels()).toEqual(['Open preview', 'Copy image']);
});

it('a web page you sent opens in Artifacts or the browser, beside its preview', async () => {
  const openInBrowser = vi.fn(async () => {});
  artifactFileActions.openInBrowser = openInBrowser;
  try {
    // The host of the app's own sample configuration, which is this computer.
    const local = { ...sessions[0], hostId: 'local' };
    vi.mocked(ipc.listAllSessions).mockResolvedValue({ sessions: [local], errors: [] });
    vi.mocked(ipc.getSession).mockImplementation(async () => local);
    const files = '- file "report.html" (text/html): /work/my notes/report.html\n- file "a.zip": /work/a.zip';
    const content = `Look\n\n${FILES_BLOCK_HEADER}\n${files}\n${FILES_BLOCK_FOOTER}`;
    await start(undefined, [{ id: 1, role: 'user', content }]);
    const [page, archive] = user().querySelectorAll('[data-sent-file]');
    rightClick(page);
    expect(labels()).toEqual(['Open preview', 'Open in Artifacts', 'Open in browser']);
    await choose('Open in browser');
    expect(openInBrowser).toHaveBeenCalledExactlyOnceWith('local-root', '/work/my notes/report.html', null);
    rightClick(archive);
    expect(labels()).toEqual(['Open preview']);
  } finally {
    artifactFileActions.openInBrowser = null;
  }
});

it('the composer has the editing commands and the two attach shortcuts', async () => {
  await start();
  const input = composer();
  input.value = 'Some text';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
  input.setSelectionRange(0, 4);
  rightClick(input);
  expect(menu()!.getAttribute('aria-label')).toBe('Message');
  expect(labels()).toEqual([
    'Cut',
    'Copy',
    'Paste',
    'Paste as plain text',
    '—',
    'Select all',
    '—',
    'Upload files',
    'Take a screenshot',
  ]);
  // The focus, and with it the selection, stays in the message.
  expect(document.activeElement).toBe(input);

  vi.mocked(attachmentsIpc.readClipboard).mockResolvedValue({ kind: 'text', text: 'pasted', attachments: [], folders: [], errors: [] });
  await choose('Paste as plain text');
  expect(composer().value).toBe('pasted text');

  // A clipboard without text: Paste as plain text changes nothing, selection included.
  vi.mocked(attachmentsIpc.readClipboard).mockResolvedValue({ kind: 'empty', text: null, attachments: [], folders: [], errors: [] });
  composer().setSelectionRange(0, 6);
  rightClick(composer());
  await choose('Paste as plain text');
  expect(composer().value).toBe('pasted text');
  expect([composer().selectionStart, composer().selectionEnd]).toEqual([0, 6]);

  rightClick(composer());
  await choose('Paste');
  expect(attachmentsIpc.readClipboard).toHaveBeenCalledTimes(3);

  vi.mocked(attachmentsIpc.pickFiles).mockResolvedValue([]);
  rightClick(composer());
  await choose('Upload files');
  expect(attachmentsIpc.pickFiles).toHaveBeenCalledTimes(1);

  expect(document.body.textContent).not.toContain('Choose what to capture');
  rightClick(composer());
  await choose('Take a screenshot');
  expect(document.body.textContent).toContain('Choose what to capture');
});

it('a place with nothing to offer shows no menu and no webview menu', async () => {
  await start();
  const event = rightClick(document.querySelector('.iris-chat-header')!);
  expect(menu()).toBeNull();
  expect(event.defaultPrevented).toBe(true);
});
