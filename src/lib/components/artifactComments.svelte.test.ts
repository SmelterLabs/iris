// @vitest-environment jsdom
/** Comments in the Artifacts tab: from selected words or a clicked line to the message box. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failedPreview, openInArtifacts, resetArtifacts, setArtifactSession, type FilePreview } from '../artifacts';
import { resetComments } from '../fileCommentStore.svelte';
import type { RightRailContext } from '../rightRailTabs';
import type { SessionSummary } from '../types';
import { applyTheme } from '../theme.svelte';
import ArtifactViewerTab from './ArtifactViewerTab.svelte';

const SESSION = {
  id: 'session-1',
  agentId: 'agent-alpha',
  agentName: 'Alpha',
  hostId: 'host-local',
  cwd: '/workspace/demo-app',
} as SessionSummary;

const BRIEF = [
  '# Launch brief',
  '',
  'The team will cover questions **until midnight** on launch day.',
  '',
  '- Who approves the [final email](mail.md) then?',
  '- Do we need a script?',
  '',
  '```mermaid',
  'graph TD; A-->B;',
  '```',
  '',
].join('\n');
const DIFF = [
  'diff --git a/src/theme.ts b/src/theme.ts',
  '--- a/src/theme.ts',
  '+++ b/src/theme.ts',
  '@@ -10,2 +10,3 @@',
  '-const mode = 1;',
  "+const mode = 'dark';",
  '+const key = 2;',
  ' export {};',
  '',
].join('\n');

let mounted: Record<string, unknown> | null = null;
let files: Record<string, string | null>;
let messages: string[];
let shownComposer: ReturnType<typeof vi.fn>;

async function settle(ms = 0) {
  if (ms) await new Promise((done) => setTimeout(done, ms));
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
    flushSync();
  }
}

const load = async (_agent: string, path: string): Promise<FilePreview> => {
  const text = files[path];
  if (text === undefined) return failedPreview('missing', { name: path, path }, '');
  if (text === null) return failedPreview('unreachable', { name: path, path }, '');
  return {
    ...failedPreview('error', { name: path, path: `/workspace/demo-app/${path}` }, ''),
    status: 'ok',
    encoding: 'text',
    content: text,
  };
};

function render(context: Partial<RightRailContext> = {}) {
  const props = $state({
    active: true,
    context: {
      session: SESSION,
      insertIntoComposer: (text: string) => void messages.push(text),
      showComposer: shownComposer,
      ...context,
    } as RightRailContext,
    load,
    drawDiagrams: async () => 0,
  });
  mounted = mount(ArtifactViewerTab, { target: document.body, props });
  flushSync();
  return props;
}

const q = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === label);
const marked = () => [...document.querySelectorAll('mark')].map((m) => m.textContent).join('');
const send = () => q<HTMLButtonElement>('[data-comments-send]');

/** Select from the first `from` to the end of the next `to` in the text on screen. */
async function select(from: string, to = from) {
  const root = q('.iris-artifact-doc, .iris-artifact-source')!;
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  const first = nodes.find((node) => node.data.includes(from))!;
  const last = nodes.slice(nodes.indexOf(first)).find((node) => node.data.includes(to))!;
  window.getSelection()!.setBaseAndExtent(first, first.data.indexOf(from), last, last.data.indexOf(to) + to.length);
  document.dispatchEvent(new Event('selectionchange'));
  await settle(150);
}

async function write(text: string) {
  const editor = q<HTMLTextAreaElement>('textarea')!;
  editor.value = text;
  editor.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
  button('Save')!.click();
  await settle();
}

async function commentOn(from: string, to: string, text: string) {
  await select(from, to);
  q('[data-comment-add]')!.click();
  await settle();
  await write(text);
}

async function openFile(path: string) {
  openInArtifacts({ path });
  await settle();
}

beforeEach(() => {
  files = { 'brief.md': BRIEF, 'notes.txt': 'one\ntwo words\nthree\n' };
  messages = [];
  shownComposer = vi.fn();
  setArtifactSession({ sessionKey: 'agent-alpha:session-1', agentId: 'agent-alpha', cwd: SESSION.cwd });
});

afterEach(() => {
  if (mounted) void unmount(mounted);
  mounted = null;
  window.getSelection()?.removeAllRanges();
  document.body.innerHTML = '';
  resetArtifacts();
  resetComments();
});

describe('a document', () => {
  it('takes comments on selected words, under their paragraph, and puts them in the message box', async () => {
    render();
    await openFile('brief.md');
    expect(q('[data-comments-bar]')).toBeNull();

    // Across bold text, so in more than one piece of the page.
    await commentOn('cover', ' on launch', 'Only until 5 PM.');
    expect(marked()).toBe('cover questions until midnight on launch');
    const card = q('.iris-artifact-doc [data-comment-card]')!;
    expect(card.previousElementSibling?.tagName).toBe('P');
    expect(card.textContent).toContain('Only until 5 PM.');

    await commentOn('final email', 'final email', 'Ask support.');
    const inItem = document.querySelectorAll('.iris-artifact-doc [data-comment-card]')[1];
    expect(inItem.parentElement?.tagName).toBe('LI');
    expect(inItem.previousSibling?.textContent).toBe(' then?');
    expect(q('[data-comments-bar]')?.textContent).toContain('2 comments for Alpha');
    expect(messages).toEqual([]);

    send()!.click();
    await settle();
    expect(messages).toEqual([
      'Two comments on brief.md:\n\n1. "cover questions until midnight on launch"\nOnly until 5 PM.\n\n2. "final email"\nAsk support.',
    ]);
    expect(shownComposer).toHaveBeenCalledTimes(1);
    // They are in the message now, and the document is as it was.
    expect(q('[data-comment-card]')).toBeNull();
    expect(q('mark')).toBeNull();
    expect(q('[data-comments-bar]')).toBeNull();
  });

  it('edits and removes a comment, and keeps an unfinished one when the tab closes', async () => {
    render();
    await openFile('brief.md');
    await commentOn('launch day', 'launch day', 'Which day?');

    button('Edit')!.click();
    await settle();
    expect(q<HTMLTextAreaElement>('textarea')?.value).toBe('Which day?');
    const editor = q<HTMLTextAreaElement>('textarea')!;
    editor.value = 'Name the day.';
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    // Esc keeps words that are nowhere else.
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(q('textarea')).not.toBeNull();

    void unmount(mounted!);
    render();
    await settle();
    expect(q<HTMLTextAreaElement>('textarea')?.value).toBe('Name the day.');
    button('Save')!.click();
    await settle();
    expect(q('[data-comment-body]')?.textContent).toBe('Name the day.');

    button('Remove')!.click();
    await settle();
    expect(q('[data-comment-card]')).toBeNull();
    expect(q('mark')).toBeNull();
  });

  it('says first that the file changed, shows the new text and adds on the next click', async () => {
    render();
    await openFile('brief.md');
    await commentOn('launch day', 'launch day', 'Which day?');
    await commentOn('a script', 'a script', 'Yes.');
    files['brief.md'] = BRIEF.replace('- Do we need a script?', '- Nothing else.').replace('# Launch', '# Our launch');

    send()!.click();
    await settle();
    expect(messages).toEqual([]);
    expect(q('[data-comments-changed]')?.textContent).toContain('brief.md has changed since you commented on it.');
    expect(q('.iris-artifact-doc h1')?.textContent).toBe('Our launch brief');
    // The words that are still there keep their comment; the others are named at the top.
    expect(marked()).toBe('launch day');
    expect(q('[data-comments-missing]')?.textContent).toContain('“a script”');

    send()!.click();
    await settle();
    expect(messages[0]).toMatch(/^Two comments on brief\.md \(the file has changed since I commented\):/);

    // Switching away and back keeps the refreshed file content, not the stale cached version.
    await openFile('notes.txt');
    document.querySelector<HTMLButtonElement>('[data-artifact-pill="brief.md"] .iris-artifact-pill-name')!.click();
    await settle();
    expect(q('.iris-artifact-doc h1')?.textContent).toBe('Our launch brief');
  });

  it('warns once when the file cannot be read again', async () => {
    render();
    await openFile('brief.md');
    await commentOn('launch day', 'launch day', 'Which day?');
    files['brief.md'] = null;
    send()!.click();
    await settle();
    expect(messages).toEqual([]);
    expect(q('[data-comments-changed]')?.textContent).toContain('could not check whether brief.md has changed');
    send()!.click();
    await settle();
    expect(messages).toHaveLength(1);
  });

  it('drops that warning once the file is loaded again', async () => {
    render();
    await openFile('brief.md');
    await commentOn('launch day', 'launch day', 'Which day?');
    files['brief.md'] = null;
    send()!.click();
    await settle();
    expect(q('[data-comments-changed]')).not.toBeNull();

    files['brief.md'] = BRIEF;
    button('Reload')!.click();
    await settle();
    expect(q('[data-comments-changed]')).toBeNull();
    expect(q('[data-comment-body]')?.textContent).toBe('Which day?');
  });

  it('does not put comments in another chat opened while the file is checked', async () => {
    const props = render();
    await openFile('brief.md');
    await commentOn('launch day', 'launch day', 'Which day?');
    send()!.click();
    props.context = { ...props.context, session: { ...SESSION, id: 'session-2' } as SessionSummary };
    await settle();
    expect(messages).toEqual([]);
    props.context = { ...props.context, session: SESSION };
    await settle();
    expect(q('[data-comment-body]')?.textContent).toBe('Which day?');
  });

  it('keeps comments, and words still being written, when the theme changes', async () => {
    render();
    await openFile('brief.md');
    await commentOn('launch day', 'launch day', 'Which day?');
    button('Edit')!.click();
    await settle();
    const editor = q<HTMLTextAreaElement>('textarea')!;
    editor.value = 'Which day exactly?';
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    const before = q('.iris-artifact-doc');
    const stop = applyTheme('morning');
    try {
      await settle();
      // Diagrams are drawn again, which takes a new document.
      expect(q('.iris-artifact-doc')).not.toBe(before);
      expect(marked()).toBe('launch day');
      expect(document.querySelectorAll('.iris-artifact-doc [data-comment-card]')).toHaveLength(1);
      expect(q<HTMLTextAreaElement>('.iris-artifact-doc textarea')?.value).toBe('Which day exactly?');
    } finally {
      stop();
      applyTheme('dusk');
    }
  });

  it('is only read while no chat is there to write to', async () => {
    render({ insertIntoComposer: undefined });
    await openFile('brief.md');
    await select('launch day');
    expect(q('[data-comment-add]')).toBeNull();
  });
});

describe('a text file', () => {
  it('puts the comment under the line and leaves the text whole', async () => {
    render();
    await openFile('notes.txt');
    await commentOn('two', 'two', 'Three?');
    const card = q('.iris-artifact-source [data-comment-card]')!;
    expect(card.previousSibling?.textContent).toBe(' words\n');
    expect(card.nextSibling?.textContent).toBe('three\n');
    expect(card.textContent).toContain('Three?');
    button('Remove')!.click();
    await settle();
    expect(q('.iris-artifact-source')?.textContent).toBe('one\ntwo words\nthree\n');
  });
});

describe('a code change', () => {
  function openChange(reread: () => Promise<string | null> = async () => DIFF) {
    openInArtifacts({
      title: 'theme.ts (diff)',
      text: DIFF,
      formatHint: 'diff',
      id: 'diff',
      change: { path: 'src/theme.ts', reread },
    });
  }
  const numbers = () =>
    [...document.querySelectorAll('.iris-diff-numbers')].map((el) => [...el.children].map((c) => c.textContent));

  it('shows the line numbers of the file, without the header, and takes a comment on a clicked line', async () => {
    render();
    openChange();
    await settle();
    expect(q('[data-artifact-view="diff"]')?.textContent).not.toMatch(/diff --git|@@|\+\+\+/);
    expect(numbers()).toEqual([['10', ''], ['', '10'], ['', '11'], ['11', '12']]);

    q('[data-diff-row="2"] .iris-diff-text')!.click();
    await settle();
    expect(document.activeElement).toBe(q('textarea'));
    await write('Use the old name.');
    expect(q('[data-diff-row="2"]')?.nextElementSibling?.textContent).toContain('Use the old name.');

    q('[data-diff-row="0"] button')!.click();
    await settle();
    await write('Why?');
    send()!.click();
    await settle();
    expect(messages).toEqual([
      'Two comments on src/theme.ts:\n\n1. Line 11: "const key = 2;"\nUse the old name.\n\n2. Removed line 10: "const mode = 1;"\nWhy?',
    ]);
  });

  it('says first that the change is another one now, or gone', async () => {
    let now: string | null = DIFF.replace('+const key = 2;', '+const key = 3;');
    render();
    openChange(async () => now);
    await settle();
    q('[data-diff-row="1"]')!.click();
    await settle();
    await write('Fine.');
    send()!.click();
    await settle();
    expect(messages).toEqual([]);
    expect(q('[data-comments-changed]')?.textContent).toContain('has changed since');
    expect(q('[data-artifact-view="diff"]')?.textContent).toContain('const key = 3;');

    now = '';
    send()!.click();
    await settle();
    expect(messages).toEqual([]);
    expect(q('[data-comments-changed]')?.textContent).toContain('committed or undone');
    send()!.click();
    await settle();
    expect(messages).toHaveLength(1);
  });

  it('moves between lines with the arrow keys', async () => {
    render();
    openChange();
    await settle();
    const rows = [...document.querySelectorAll<HTMLButtonElement>('.iris-diff-numbers')];
    expect(rows.map((row) => row.tabIndex)).toEqual([0, -1, -1, -1]);
    rows[0].focus();
    rows[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await settle();
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Comment on line 10');
  });
});
