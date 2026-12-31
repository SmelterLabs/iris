// @vitest-environment jsdom
/** An empty new chat: the heading, the larger message box, saved requests and ideas. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CHECK_SESSION } from '../../dev/chatWidthFixtures';
import { confirmDialogState, settleConfirmDialog } from '../confirmDialog.svelte';
import { _resetContextMenuForTest } from '../contextMenu.svelte';
import { FOLDERLESS_IDEA, IDEAS } from '../savedRequests';
import type { ChatAttachment, SavedRequest, SessionSummary } from '../types';
import ChatWorkspace from './ChatWorkspace.svelte';

const REQUESTS: SavedRequest[] = [
  { id: 'week', text: 'Summarize what changed this week' },
  { id: 'tests', text: 'Check for failing tests\nand explain them', name: 'Failing tests', projectPath: '/workspace/demo-app' },
  { id: 'other', text: 'Only elsewhere', projectPath: '/workspace/docs' },
];
const session: SessionSummary = { ...CHECK_SESSION, agentName: 'Alpha', cwd: '/workspace/demo-app', localOnly: true };

let chat: ReturnType<typeof mount>;
let sent: string[];
let endSend: () => void;
let props: {
  session: SessionSummary;
  draft: string;
  savedRequests: SavedRequest[];
  showIdeas: boolean;
  [key: string]: unknown;
};

const extras = () => document.querySelector<HTMLElement>('[data-new-chat-extras]');
const box = () => document.querySelector<HTMLTextAreaElement>('[data-composer] textarea')!;
const chips = () => [...document.querySelectorAll('[data-saved-request]')].map((el) => el.querySelector('button')!.textContent!.trim());
const button = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent!.trim() === text)!;

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    flushSync();
  }
}

async function act(name: string, item: string) {
  document.querySelector<HTMLButtonElement>(`[aria-label="Actions for ${name}"]`)!.click();
  await settle();
  document.querySelector<HTMLButtonElement>(`[data-context-menu] [data-item="${item}"]`)!.click();
  await settle();
}

beforeEach(async () => {
  _resetContextMenuForTest({ desktop: true });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  sent = [];
  const state = $state({
    session,
    hostName: 'Local',
    activeRun: null,
    historyVersion: 0,
    draft: '',
    attachments: [],
    skills: [],
    loadingSkills: false,
    modelOptions: null,
    loadingModelOptions: false,
    hosts: [],
    agents: [],
    projects: [
      { id: 'demo', name: 'Demo App', path: '/workspace/demo-app' },
      { id: 'docs', name: 'Docs', path: '/workspace/docs' },
    ],
    favoriteModels: [],
    savedRequests: REQUESTS,
    showIdeas: true,
    onSavedRequestsChange: async (update: (all: readonly SavedRequest[]) => SavedRequest[]) => {
      props.savedRequests = update(props.savedRequests);
    },
    onHideIdeas: () => (props.showIdeas = false),
    onSelectAgent: () => {},
    onSelectFolder: () => {},
    onAttachmentsPatch: () => {},
    onDraftChange: (text: string) => (props.draft = text),
    onSend: (text: string, _files: ChatAttachment[]) => {
      sent.push(text);
      return new Promise<void>((resolve) => (endSend = resolve));
    },
  });
  props = state as never;
  chat = mount(ChatWorkspace, { target: document.body, props: props as never });
  await settle();
});

afterEach(async () => {
  await unmount(chat);
  _resetContextMenuForTest();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

it('stands in the middle under a heading and goes to its usual place with the first message', async () => {
  const element = box();
  expect(document.querySelector('[data-new-chat-heading]')!.textContent!.trim()).toBe('What should Alpha work on?');
  expect(document.body.textContent).not.toContain('Fresh session');
  expect(element.className).toContain('3lh');
  expect(document.querySelector('.iris-composer-new-chat')).not.toBeNull();

  props.draft = 'Hello';
  await settle();
  button('Send').click();
  await settle();
  expect(sent).toEqual(['Hello']);
  // At once, while the message is still on its way.
  expect(document.querySelector('[data-new-chat-heading]')).toBeNull();
  expect(extras()).toBeNull();
  expect(document.querySelector('.iris-composer-new-chat')).toBeNull();
  expect(box()).toBe(element);
  expect(element.className).not.toContain('3lh');
  endSend();
});

it('a click on a saved request or an idea fills the box and never sends', async () => {
  expect(chips()).toEqual(['Summarize what changed this week', 'Failing tests']);
  button('Failing tests').click();
  await settle();
  expect(props.draft).toBe('Check for failing tests\nand explain them');
  expect(document.activeElement).toBe(box());

  // The next one takes its place; typed words stay.
  button(IDEAS[0].label).click();
  await settle();
  expect(props.draft).toBe(IDEAS[0].text);
  props.draft = 'My own words';
  await settle();
  button('Summarize what changed this week').click();
  await settle();
  expect(props.draft).toBe('My own words\n\nSummarize what changed this week');
  for (const idea of IDEAS) {
    button(idea.label).click();
    await settle();
    expect(props.draft).toBe(`My own words\n\n${idea.text}`);
  }
  expect(sent).toEqual([]);
});

it('renames, moves and removes a saved request', async () => {
  await act('Summarize what changed this week', 'rename');
  const input = document.querySelector<HTMLInputElement>('[data-rename-request]')!;
  // select() alone does not move the focus in every browser.
  expect(document.activeElement).toBe(input);
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
  input.value = 'Weekly';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await settle();
  expect(chips()).toEqual(['Weekly', 'Failing tests']);

  await act('Weekly', 'move-later');
  expect(chips()).toEqual(['Failing tests', 'Weekly']);

  await act('Weekly', 'remove');
  expect(confirmDialogState.current).not.toBeNull();
  settleConfirmDialog(true);
  await settle();
  expect(chips()).toEqual(['Failing tests']);
  expect(props.savedRequests.map((r) => r.id)).toEqual(['tests', 'other']);
  expect(props.draft).toBe('');
});

it('follows the folder, has no Saved row without a request, and hides the ideas', async () => {
  props.session = { ...session, cwd: '/workspace/docs' };
  await settle();
  expect(chips()).toEqual(['Summarize what changed this week', 'Only elsewhere']);
  props.savedRequests = [];
  await settle();
  expect(document.querySelector('[data-saved-requests]')).toBeNull();
  button('Hide').click();
  await settle();
  expect(document.querySelector('[data-ideas]')).toBeNull();
});

it('replaces the folder-oriented starter idea when no folder is selected', async () => {
  expect(button(IDEAS[0].label)).toBeTruthy();

  props.session = { ...session, cwd: null, projectName: '', gitRepoRoot: null };
  await settle();
  expect(button(IDEAS[0].label)).toBeUndefined();
  const folderless = button(FOLDERLESS_IDEA.label);
  expect(folderless).toBeTruthy();
  folderless.click();
  await settle();
  expect(props.draft).toBe(FOLDERLESS_IDEA.text);
  expect(sent).toEqual([]);
});
