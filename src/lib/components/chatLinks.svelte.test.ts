// @vitest-environment jsdom
import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ChatLinks from './ChatLinks.svelte';
import ContextMenu from './ContextMenu.svelte';
import { renderMarkdown } from '../markdown';

const external = vi.hoisted(() => vi.fn(async (_url: string) => {}));
vi.mock('../browserPaneIpc', () => ({
  browserDesktopRuntime: () => true,
  browserSupport: async () => ({ available: true }),
  browserOpenExternal: external,
}));
const pane = vi.fn();
const error = vi.fn();
const url = 'http://example.org/path?q=1#details';
let component: ReturnType<typeof mount>;
let sharedMenu: ReturnType<typeof mount>;
let label: Element;

beforeEach(async () => {
  vi.clearAllMocks();
  document.body.innerHTML = `<div class="iris-md">${renderMarkdown(`[**Example**](${url})`)}</div>`;
  label = document.querySelector('a strong')!;
  component = mount(ChatLinks, { target: document.body, props: { onPane: pane, onError: error } });
  // Right-click goes through the window's shared menu, which the link's destinations join.
  sharedMenu = mount(ContextMenu, { target: document.body, props: { enabled: true, inspectorBypass: false } });
  await tick();
});
afterEach(async () => {
  await unmount(component);
  await unmount(sharedMenu);
  document.body.replaceChildren();
});

function fire(type: string, button = 0) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button });
  label.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
}

it('never navigates the app on primary or middle click, even when launching fails', async () => {
  external.mockRejectedValueOnce(new Error('failed'));
  fire('click');
  fire('auxclick', 1);
  await tick();
  expect(external.mock.calls).toEqual([[url], [url]]);
  expect(error).toHaveBeenCalledOnce();
  expect(pane).not.toHaveBeenCalled();
});

it('routes only to the chosen destination and dismisses on Escape', async () => {
  for (const choice of ['Escape', 'Open in Browser pane', 'Open in external browser']) {
    fire('contextmenu', 2);
    await tick();
    await tick();
    const menu = document.querySelector('[role=menu]')!;
    expect([...menu.querySelectorAll('button')].map((item) => item.textContent.trim())).toEqual([
      'Copy link',
      'Open in Browser pane',
      'Open in external browser',
    ]);
    if (choice === 'Escape') {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: choice, bubbles: true }));
    } else {
      [...menu.querySelectorAll('button')].find((item) => item.textContent.trim() === choice)!.click();
    }
    await tick();
    expect(menu.isConnected).toBe(false);
  }
  expect(pane.mock.calls).toEqual([[url]]);
  expect(external.mock.calls).toEqual([[url]]);
});
