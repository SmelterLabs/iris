// @vitest-environment jsdom
import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ChatLinks from './ChatLinks.svelte';
import { _resetContextMenuForTest } from '../contextMenu.svelte';
import { renderMarkdown } from '../markdown';

const external = vi.hoisted(() => vi.fn(async (_url: string) => {}));
vi.mock('../ipc', () => ({ openWebLink: external }));
vi.mock('../transport', async (original) => ({
  ...(await original<typeof import('../transport')>()),
  isTauriRuntime: () => true,
}));
const error = vi.fn();
const url = 'http://example.org/path?q=1#details';
let component: ReturnType<typeof mount>;
let label: Element;

beforeEach(async () => {
  vi.clearAllMocks();
  _resetContextMenuForTest({ desktop: true });
  document.body.innerHTML = `<div class="iris-md">${renderMarkdown(`[**Example**](${url})`)}</div>`;
  label = document.querySelector('a strong')!;
  component = mount(ChatLinks, { target: document.body, props: { onError: error } });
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
});

it('routes only to the chosen destination and dismisses on Escape', async () => {
  const writeText = vi.fn(async (_text: string) => {});
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
  for (const choice of ['Escape', 'Open in external browser', 'Copy link']) {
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

it('lets no link in a reply or a drawing leave the page, wherever it leads', () => {
  const click = (html: string) => {
    document.querySelector('.iris-md')!.innerHTML = html;
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    document.querySelector('.iris-md [data-click]')!.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const drawing = (attributes: string) => `<svg><a ${attributes}><text data-click>x</text></a></svg>`;
  expect(click(drawing(`href="${url}"`))).toBe(true);
  expect(click(drawing(`xlink:href="${url}"`))).toBe(true);
  expect(external.mock.calls).toEqual([[url], [url]]);

  expect(click(drawing(`href="${url}" xlink:href="https://example.com/other"`))).toBe(true);
  for (const href of ['tauri://localhost/x', 'file:///workspace/page.html', 'data:text/html,x', 'http://[']) {
    expect(click(`<a href="${href}" data-click>x</a>`), href).toBe(true);
  }
  expect(click(`<a href="${url}"><button data-remote-media="image" data-click>x</button></a>`)).toBe(true);
  expect(external).toHaveBeenCalledTimes(2);

  expect(click('<a href="mailto:alex@example.org" data-click>x</a>')).toBe(false);
  expect(click('<a data-reveal-path="x" data-click>x</a>')).toBe(false);
});
