// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { _resetContextMenuForTest, menuTarget } from '../contextMenu.svelte';
import { renderMarkdown } from '../markdown';
import { messageMenu, type ChatMenuActions } from './chat';
import { chooseMenuItem, menuItemById, menuLabels, rightClick } from './menuTestKit';

beforeEach(() => _resetContextMenuForTest({ desktop: true }));
afterEach(() => {
  _resetContextMenuForTest();
  document.body.replaceChildren();
});

function show(text: string, overrides: Partial<ChatMenuActions['files']> = {}) {
  const openFolder = vi.fn();
  const report = vi.fn();
  const message = document.createElement('article');
  message.innerHTML = '<div class="iris-md">' + renderMarkdown(text) + '</div>';
  document.body.append(message);
  menuTarget(message, messageMenu(
    () => ({ kind: 'reply', text }),
    () => ({
      quote: vi.fn(), paste: vi.fn(), attach: () => [], report,
      files: { local: true, agentId: 'alpha', hostId: 'host-local', base: '/workspace/demo', openFolder, ...overrides },
    }),
  ));
  rightClick(message.querySelector('code')!);
  return { openFolder, report };
}

it.each([
  ['`src/main.ts:42:7`', 'src/main.ts'],
  ['`C:\\Demo App\\Build Output`', 'C:\\Demo App\\Build Output'],
  ['`My Documents/report final.html`', 'My Documents/report final.html'],
  ['[**`report`**](docs/report%20final.html#L10)', 'docs/report final.html'],
  ['[`folder`](docs)', 'docs'],
  ['[`main.ts`](main.ts)', 'main.ts'],
  ['[**`output`**](/workspace/demo/build%20files/)', '/workspace/demo/build files/'],
])('uses the destination of %s alongside message actions', (text, path) => {
  const { openFolder } = show(text);
  expect(menuLabels()).toEqual(['Reveal in file manager', '—', 'Copy message', 'Copy as Markdown', 'Quote in reply']);
  chooseMenuItem('reveal');
  expect(openFolder).toHaveBeenCalledWith('alpha', path, { selectHostId: 'host-local', base: '/workspace/demo' });
});

it.each([{ local: false }, { base: null }, { openFolder: null }])('explains unavailable reveal for %o', (options) => {
  const { openFolder } = show('`src/main.ts`', options);
  expect(menuItemById('reveal')?.getAttribute('aria-disabled')).toBe('true');
  expect(menuItemById('reveal')?.getAttribute('aria-describedby')).toBeTruthy();
  chooseMenuItem('reveal');
  expect(openFolder).not.toHaveBeenCalled();
});

it('reports backend errors and allows absolute paths without a project', async () => {
  const { openFolder, report } = show('`/workspace/demo/index.html`', { base: null });
  openFolder.mockRejectedValue('File missing');
  chooseMenuItem('reveal');
  await vi.waitFor(() => expect(report).toHaveBeenCalledWith('File missing'));
});

it.each(['[`src/main.ts`](https://example.org/file)', '`npm test`', '`https://example.org/path`', '`main.ts`'])(
  'leaves %s alone', (text) => {
    show(text);
    expect(menuItemById('reveal')).toBeNull();
  },
);
