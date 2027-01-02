// @vitest-environment jsdom
/**
 * Right-click on a web page: a path or file label in a reply, a file you sent, a row of Files,
 * Changes and Environment. Each offers the Artifacts tab and the default browser.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeArtifact, artifacts, resetArtifacts, setArtifactSession, shelfFor } from '../artifacts';
import { artifactFileActions } from '../artifactsIpc';
import type { ChangedFile } from '../changes';
import type { ChangesApi } from '../changesIpc';
import { _resetContextMenuForTest, menuTarget } from '../contextMenu.svelte';
import { messageMenu, registerChatMenus, type ChatMenuActions } from '../contextMenus/chat';
import { chooseMenuItem, menuItemById, menuLabels, rightClick, shownMenu } from '../contextMenus/menuTestKit';
import type { FileExplorerBackend } from '../fileExplorerIpc';
import type { InlineMediaResult } from '../inlineMedia';
import type { RightRailContext } from '../rightRailTabs';
import type { PersistedMessage, SessionSummary } from '../types';
import ChangesTab, { _resetChangesScopeForTest } from './ChangesTab.svelte';
import EnvironmentTab from './EnvironmentTab.svelte';
import FileExplorerTab from './FileExplorerTab.svelte';
import ReplyMarkdown from './ReplyMarkdown.svelte';

const ROOT = '/workspace/demo-app';
const PAGE = `${ROOT}/report.html`;
const SESSION = {
  id: 'session-1',
  hostId: 'host-local',
  agentId: 'agent-alpha',
  cwd: ROOT,
  status: 'idle',
} as SessionSummary;
const BOTH = ['Open in Artifacts', 'Open in browser'];

const openInBrowser = vi.fn(async (_agentId: string, _path: string, _base: string | null) => {});
let mounted: Record<string, unknown>[] = [];
let undo: Array<() => void> = [];

async function settle() {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
    flushSync();
  }
}

/** The path the Artifacts tab shows for the session on screen. */
function opened(): string | undefined {
  let path: string | undefined;
  artifacts.subscribe((state) => (path = activeArtifact(shelfFor(state, 'agent-alpha:session-1'))?.path))();
  return path;
}

/** The note the menu leaves where it was when an item fails. */
const problem = () => document.querySelector('[data-context-menu-host] [role="alert"]')?.textContent?.trim();

beforeEach(() => {
  _resetContextMenuForTest({ desktop: true });
  resetArtifacts();
  _resetChangesScopeForTest();
  setArtifactSession({ sessionKey: 'agent-alpha:session-1', agentId: 'agent-alpha', cwd: ROOT });
  openInBrowser.mockReset();
  artifactFileActions.openInBrowser = openInBrowser;
});

afterEach(() => {
  for (const component of mounted) void unmount(component);
  for (const remove of undo) remove();
  mounted = [];
  undo = [];
  artifactFileActions.openInBrowser = null;
  setArtifactSession(null);
  _resetContextMenuForTest();
  document.body.replaceChildren();
});

describe('in the chat', () => {
  function chat(files: Partial<ChatMenuActions['files']> = {}) {
    const actions = (): ChatMenuActions => ({
      quote: vi.fn(),
      paste: vi.fn(),
      attach: () => [],
      report: vi.fn(),
      files: { local: true, agentId: 'agent-alpha', hostId: 'host-local', base: ROOT, openFolder: vi.fn(), ...files },
    });
    const transcript = document.createElement('div');
    transcript.dataset.transcriptScroll = '';
    document.body.append(transcript);
    undo.push(registerChatMenus(actions));
    return { transcript, actions };
  }

  async function reply(text: string, files: Partial<ChatMenuActions['files']> = {}) {
    const { transcript, actions } = chat(files);
    menuTarget(transcript, messageMenu(() => ({ kind: 'reply', text }), actions));
    const loadMedia = async (_agentId: string, path: string): Promise<InlineMediaResult> => ({
      status: 'ok', kind: 'file', name: path.split('/').pop()!, mime: '', size: 10, width: null, height: null,
      local: true, openable: false, dataUrl: null, reason: null,
    });
    mounted.push(mount(ReplyMarkdown, {
      target: transcript,
      props: { text, agentId: 'agent-alpha', onPreview: vi.fn(), loadMedia },
    }));
    await settle();
    return transcript;
  }

  it('offers both for a page path in a reply, above what the path and the message already had', async () => {
    const transcript = await reply('Open `docs/report.html` now');
    rightClick(transcript.querySelector('code')!);
    expect(menuLabels().slice(0, 4)).toEqual([...BOTH, 'Reveal in file manager', '—']);
    chooseMenuItem('open-browser');
    expect(openInBrowser).toHaveBeenCalledExactlyOnceWith('agent-alpha', 'docs/report.html', ROOT);

    rightClick(transcript.querySelector('code')!);
    chooseMenuItem('open');
    expect(opened()).toBe('docs/report.html');
  });

  it('leaves the menu of any other path as it was', async () => {
    const transcript = await reply('See `src/main.ts`');
    rightClick(transcript.querySelector('code')!);
    expect(menuLabels()[0]).toBe('Reveal in file manager');
  });

  it('offers both for the label of a page the agent delivered, and only Open for another file', async () => {
    const transcript = await reply(`MEDIA:${PAGE}\n\nMEDIA:${ROOT}/notes.md`);
    const [page, notes] = transcript.querySelectorAll('button.iris-media-file-btn');
    rightClick(page);
    expect(menuLabels()).toEqual(BOTH);
    chooseMenuItem('open-browser');
    expect(openInBrowser).toHaveBeenCalledExactlyOnceWith('agent-alpha', PAGE, ROOT);
    rightClick(page);
    chooseMenuItem('open');
    expect(opened()).toBe(PAGE);

    rightClick(notes);
    expect(menuLabels()).toEqual(['Open']);
  });

  it('dims the browser, with the reason, for a page on another computer or without a folder', async () => {
    const away = await reply('`docs/report.html`', { local: false });
    rightClick(away.querySelector('code')!);
    expect(menuItemById('open')?.getAttribute('aria-disabled')).not.toBe('true');
    expect(menuItemById('open-browser')?.getAttribute('aria-disabled')).toBe('true');
    expect(menuItemById('open-browser')?.title).toContain('this computer');
    chooseMenuItem('open-browser');

    const unplaced = await reply('`docs/other.html`', { base: null });
    rightClick(unplaced.querySelector('code')!);
    expect(menuItemById('open-browser')?.title).toContain('project folder');
    chooseMenuItem('open-browser');
    expect(openInBrowser).not.toHaveBeenCalled();
  });

  it('says why a page did not open', async () => {
    openInBrowser.mockRejectedValue('This file or folder was not found or cannot be accessed.');
    const transcript = await reply(`MEDIA:${PAGE}`);
    rightClick(transcript.querySelector('button.iris-media-file-btn')!);
    chooseMenuItem('open-browser');
    await settle();
    expect(problem()).toContain('not found');
  });

  it('keeps Open in a browser client, which cannot start the browser of the computer', async () => {
    artifactFileActions.openInBrowser = null;
    const transcript = await reply(`MEDIA:${PAGE}`);
    rightClick(transcript.querySelector('button.iris-media-file-btn')!);
    expect(menuLabels()).toEqual(['Open']);
  });
});

it('offers both on a page in the Files tab, beside what every file has', async () => {
  const entry = (name: string) => ({ name, path: `${ROOT}/${name}`, kind: 'file' as const, size: 1, hidden: false });
  const backend: FileExplorerBackend = {
    list: async (_agentId, path) => ({
      status: 'ok', path, name: 'demo-app', entries: [entry('notes.md'), entry('report.html')],
      truncated: false, local: true, reason: null,
    }),
    gitStatus: async () => ({ status: 'not_a_repo', entries: [], truncated: false }),
    search: async () => ({ ok: true, entries: [], truncated: false, message: null }),
    openFolder: vi.fn(),
  };
  mounted.push(mount(FileExplorerTab, {
    target: document.body,
    props: { active: true, context: { session: SESSION, sessionIsLocal: true }, backend },
  }));
  await settle();
  rightClick(document.querySelector('[data-file-row="report.html"]')!);
  expect(menuLabels().slice(0, 3)).toEqual([...BOTH, 'Attach to chat']);
  chooseMenuItem('open-browser');
  expect(openInBrowser).toHaveBeenCalledExactlyOnceWith('agent-alpha', PAGE, null);

  rightClick(document.querySelector('[data-file-row="notes.md"]')!);
  expect(menuLabels()).not.toContain('Open in browser');
});

describe('on a changed file', () => {
  const changed = (path: string, kind: ChangedFile['kind'] = 'modified'): ChangedFile => ({
    path, kind, staged: false, added: 1, deleted: 1, oldPath: null, binary: false,
  });
  const api = (): ChangesApi => ({
    loadChanges: async () => ({
      status: 'ok', root: ROOT, branch: 'main', truncated: false, local: true, reason: null,
      files: [changed('site/index.html'), changed('src/a.ts'), changed('site/old.html', 'deleted')],
    }),
    loadDiff: vi.fn(),
    loadSessionMessages: async () => [
      {
        role: 'assistant',
        content: '',
        // The chat edited both; `old.html` was deleted afterwards, by a command.
        tool_calls: ['site/index.html', 'site/old.html'].map((path) => ({
          id: path, type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path }) },
        })),
      } as PersistedMessage,
    ],
    loadNote: async () => '',
    saveNote: async () => {},
  });

  it('opens the page itself from both lists of the Changes tab, where a click shows the diff', async () => {
    mounted.push(mount(ChangesTab, {
      target: document.body,
      props: { active: true, context: { session: SESSION }, api: api() },
    }));
    await settle();
    rightClick(document.querySelector('[data-change-file="site/index.html"]')!);
    expect(menuLabels()).toEqual(BOTH);
    chooseMenuItem('open');
    expect(opened()).toBe(`${ROOT}/site/index.html`);
    rightClick(document.querySelector('[data-change-file="site/old.html"]')!);
    expect(shownMenu()).toBeNull();

    document.querySelector<HTMLButtonElement>('[data-changes-scope="repo"]')!.click();
    await settle();
    rightClick(document.querySelector('[data-change-file="site/index.html"]')!);
    chooseMenuItem('open-browser');
    expect(openInBrowser).toHaveBeenCalledExactlyOnceWith('agent-alpha', 'site/index.html', ROOT);

    for (const path of ['src/a.ts', 'site/old.html']) {
      rightClick(document.querySelector(`[data-change-file="${path}"]`)!);
      expect(shownMenu(), path).toBeNull();
    }
  });

  it('offers both on the changed files, outputs and pins of the Environment tab', async () => {
    const context: RightRailContext = {
      session: SESSION,
      sessionIsLocal: true,
      projectPins: {
        project: { name: 'Demo App', path: ROOT },
        pins: [{
          id: 'pin', projectPath: ROOT, path: `${ROOT}/pinned.html`, agentId: 'agent-beta', agentName: 'Beta', pinnedAt: 1,
        }],
        agents: [],
        onChange: vi.fn(),
      },
    };
    mounted.push(mount(EnvironmentTab, {
      target: document.body,
      props: {
        active: true,
        context,
        api: api(),
        tasksLoader: vi.fn().mockResolvedValue({ supported: false, tasks: [], sources: [], truncated: false }),
        listFolder: vi.fn(async () => ({
          status: 'ok' as const, path: ROOT, name: '', entries: [], truncated: false, local: true, reason: null,
        })),
      },
    }));
    await settle();
    rightClick(document.querySelector('[data-env-changed-file="site/old.html"]')!);
    expect(shownMenu()).toBeNull();
    rightClick(document.querySelector('[data-env-changed-file="site/index.html"]')!);
    expect(menuLabels()).toEqual(BOTH);
    chooseMenuItem('open');
    await settle();

    const output = document.querySelector('[data-env-section="outputs"] button')!;
    expect(output.textContent).toContain('index.html');
    rightClick(output);
    chooseMenuItem('open-browser');
    rightClick(document.querySelector('[data-env-pin$="pinned.html"] button')!);
    chooseMenuItem('open-browser');
    expect(openInBrowser.mock.calls).toEqual([
      ['agent-alpha', `${ROOT}/site/index.html`, null],
      ['agent-beta', `${ROOT}/pinned.html`, null],
    ]);
  });
});
