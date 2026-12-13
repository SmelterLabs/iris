// @vitest-environment jsdom
import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ChatLinks from './ChatLinks.svelte';
import { _resetContextMenuForTest } from '../contextMenu.svelte';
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
let label: Element;

beforeEach(async () => {
  vi.clearAllMocks();
  _resetContextMenuForTest({ desktop: true });
  document.body.innerHTML = `<div class="iris-md">${renderMarkdown(`[**Example**](${url})`)}</div>`;
  label = document.querySelector('a strong')!;
  component = mount(ChatLinks, { target: document.body, props: { onPane: pane, onError: error } });
  await tick();
});
afterEach(async () => {
  await unmount(component);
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
  const writeText = vi.fn(async (_text: string) => {});
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
  for (const choice of ['Escape', 'Open in Browser pane', 'Open in external browser', 'Copy link']) {
    // A right-click puts the focus on the link before the menu opens.
    label.closest('a')!.focus();
    fire('contextmenu', 2);
    await tick();
    const menu = document.querySelector('[role=menu]')!;
    expect(menu.getAttribute('aria-label')).toBe('Link');
    if (choice === 'Escape') {
      menu.dispatchEvent(new KeyboardEvent('keydown', { key: choice, bubbles: true }));
      expect(document.activeElement).toBe(label.closest('a'));
    } else {
      [...menu.querySelectorAll('button')].find((item) => item.textContent.trim() === choice)!.click();
    }
    await tick();
    expect(menu.isConnected).toBe(false);
  }
  expect(pane.mock.calls).toEqual([[url]]);
  expect(external.mock.calls).toEqual([[url]]);
  expect(writeText.mock.calls).toEqual([[url]]);
  vi.unstubAllGlobals();
});

it('leaves other links to the menu of what surrounds them', async () => {
  document.querySelector('a')!.setAttribute('href', 'mailto:someone@example.org');
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
  label.dispatchEvent(event);
  await tick();
  expect(document.querySelector('[role=menu]')).toBeNull();
});
