// @vitest-environment jsdom
import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ContextMenu from './ContextMenu.svelte';
import { registerContextMenuItems } from '../contextMenu';
import { renderMarkdown } from '../markdown';

const writeText = vi.fn(async (_text: string) => {});
const peekClipboard = vi.hoisted(() => vi.fn(async () => ({ text: 'pasted words' as string | null, hasFiles: false })));
vi.mock('../attachmentsIpc', () => ({ isTauriRuntime: () => true, peekClipboard }));
const execCommand = vi.fn((_command: string, _ui?: boolean, _value?: string) => true);

let component: ReturnType<typeof mount> | null = null;
let cleanups: Array<() => void> = [];

async function page(html: string, props: { enabled?: boolean; inspectorBypass?: boolean } = {}) {
  document.body.innerHTML = html;
  component = mount(ContextMenu, {
    target: document.body,
    props: { enabled: true, inspectorBypass: false, ...props },
  });
  await tick();
}

async function rightClick(target: Element, init: MouseEventInit = {}) {
  const event = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    button: 2,
    clientX: 40,
    clientY: 50,
    ...init,
  });
  target.dispatchEvent(event);
  await tick();
  await tick();
  return event;
}

const menu = () => document.querySelector<HTMLElement>('[data-context-menu]');
const items = () => [...(menu()?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
const labels = () => items().map((item) => item.querySelector('span')!.textContent);
const item = (id: string) => menu()!.querySelector<HTMLButtonElement>(`[data-menu-item="${id}"]`)!;

function select(node: Node) {
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  (document as unknown as { execCommand: typeof execCommand }).execCommand = execCommand;
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
  document.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('what the menu offers', () => {
  it('shows nothing on an empty area, and still keeps the stock menu away', async () => {
    await page('<main><p id="plain">Nothing selected here</p></main>');
    const event = await rightClick(document.querySelector('main')!);
    expect(event.defaultPrevented).toBe(true);
    expect(menu()).toBeNull();
    expect((await rightClick(document.querySelector('#plain')!)).defaultPrevented).toBe(true);
    expect(menu()).toBeNull();
  });

  it('offers Copy for selected text and copies it', async () => {
    await page('<p id="a">Selected words</p><p id="b">Other paragraph</p>');
    const a = document.querySelector('#a')!;
    select(a);
    await rightClick(document.querySelector('#b')!);
    expect(menu()).toBeNull();

    await rightClick(a);
    expect(labels()).toEqual(['Copy']);
    expect(menu()!.getAttribute('role')).toBe('menu');
    expect(item('copy').querySelector('.iris-menu-shortcut')!.textContent).toMatch(/\+C$/);
    item('copy').click();
    await tick();
    expect(writeText).toHaveBeenCalledWith('Selected words');
    expect(menu()).toBeNull();
  });

  it('offers the editing commands in a text field, enabled only where they apply', async () => {
    await page('<textarea id="box"></textarea><input id="locked" readonly value="fixed" /><input id="secret" type="password" value="hunter" /><input id="tick" type="checkbox" />');
    const box = document.querySelector<HTMLTextAreaElement>('#box')!;

    await rightClick(box);
    expect(labels()).toEqual(['Cut', 'Copy', 'Paste', 'Select all']);
    expect(menu()!.querySelectorAll('[role="separator"]')).toHaveLength(1);
    expect(items().map((entry) => entry.disabled)).toEqual([true, true, false, true]);

    box.value = 'some text';
    box.setSelectionRange(0, 4);
    await rightClick(box);
    expect(items().map((entry) => entry.disabled)).toEqual([false, false, false, false]);
    item('cut').click();
    await tick();
    expect(document.activeElement).toBe(box);
    expect(execCommand).toHaveBeenCalledWith('cut');

    const locked = document.querySelector<HTMLInputElement>('#locked')!;
    locked.setSelectionRange(0, 5);
    await rightClick(locked);
    expect(items().map((entry) => entry.disabled)).toEqual([true, false, true, false]);

    const secret = document.querySelector<HTMLInputElement>('#secret')!;
    secret.setSelectionRange(0, 6);
    await rightClick(secret);
    expect(items().map((entry) => entry.disabled)).toEqual([true, true, false, false]);

    await rightClick(document.querySelector('#tick')!);
    expect(menu()).toBeNull();
  });

  it('pastes the clipboard text that Rust read into the field', async () => {
    await page('<textarea id="box"></textarea>');
    const box = document.querySelector<HTMLTextAreaElement>('#box')!;
    await rightClick(box);
    item('paste').click();
    await vi.waitFor(() => expect(execCommand).toHaveBeenCalledWith('insertText', false, 'pasted words'));
    expect(document.activeElement).toBe(box);

    // Nothing on the clipboard: nothing is inserted.
    execCommand.mockClear();
    peekClipboard.mockResolvedValueOnce({ text: null, hasFiles: false });
    await rightClick(box);
    item('paste').click();
    await vi.waitFor(() => expect(peekClipboard).toHaveBeenCalledTimes(2));
    await tick();
    expect(execCommand).not.toHaveBeenCalled();
  });

  it('selects all of a field', async () => {
    await page('<input id="name" value="demo-app" />');
    const field = document.querySelector<HTMLInputElement>('#name')!;
    await rightClick(field);
    item('select-all').click();
    await tick();
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 8]);
  });

  it('offers Copy link on a link and Copy code on a code block', async () => {
    await page(`<div class="iris-md">${renderMarkdown('[Example](http://example.org/docs)\n\n```sh\necho "hello"\n```')}</div>`);
    await rightClick(document.querySelector('a')!);
    expect(labels()).toEqual(['Copy link']);
    item('copy-link').click();
    await tick();
    expect(writeText).toHaveBeenLastCalledWith('http://example.org/docs');

    await rightClick(document.querySelector('pre code')!);
    expect(labels()).toEqual(['Copy code']);
    item('copy-code').click();
    await tick();
    expect(writeText).toHaveBeenLastCalledWith('echo "hello"');
  });

  it('offers the picture actions on an inline picture, pressing its own button to open it', async () => {
    vi.stubGlobal('ClipboardItem', class {});
    await page('<button id="open"><img id="pic" src="data:image/png;base64,AAAA" alt="Chart" /></button><img id="far" src="http://example.org/a.png" alt="" />');
    const opened = vi.fn();
    document.querySelector('#open')!.addEventListener('click', opened);
    await rightClick(document.querySelector('#pic')!);
    expect(labels()).toEqual(['Open picture', 'Copy image']);
    item('open-image').click();
    await tick();
    expect(opened).toHaveBeenCalledOnce();

    await rightClick(document.querySelector('#far')!);
    expect(menu()).toBeNull();
  });

  it('offers Open picture, without Copy image, on a picture from another site that has a preview', async () => {
    vi.stubGlobal('ClipboardItem', class {});
    await page(
      '<div id="reply"><img id="remote" src="https://example.org/chart.png" data-media-preview-url="https://example.org/chart.png" alt="Chart" />' +
        '<a href="https://example.org/"><img id="linked" src="https://example.org/badge.png" data-media-preview-url="https://example.org/badge.png" alt="Badge" /></a></div>',
    );
    const opened = vi.fn();
    document.querySelector('#reply')!.addEventListener('click', (event) => {
      event.preventDefault();
      opened((event.target as HTMLElement).id);
    });
    await rightClick(document.querySelector('#remote')!);
    expect(labels()).toEqual(['Open picture']);
    item('open-image').click();
    await tick();
    expect(opened).toHaveBeenCalledExactlyOnceWith('remote');

    // A linked picture follows its link, so only the link's own item is offered.
    await rightClick(document.querySelector('#linked')!);
    expect(labels()).toEqual(['Copy link']);
  });

  it('adds the items a view registers for its region, after the built-in ones', async () => {
    await page('<article data-message><p id="text">A reply</p></article><aside id="else">Elsewhere</aside>');
    const fork = vi.fn();
    cleanups.push(
      registerContextMenuItems((target) =>
        target.closest('[data-message]')
          ? [
              { id: 'copy-message', label: 'Copy message', run: () => {} },
              { id: 'fork-message', label: 'Fork from here', run: fork },
              { id: 'later', label: 'Not now', disabled: true, run: fork },
            ]
          : null,
      ),
    );
    const text = document.querySelector('#text')!;
    select(text);
    await rightClick(text);
    expect(labels()).toEqual(['Copy', 'Copy message', 'Fork from here', 'Not now']);
    expect(menu()!.querySelectorAll('[role="separator"]')).toHaveLength(1);
    expect(item('later').disabled).toBe(true);
    item('fork-message').click();
    await tick();
    expect(fork).toHaveBeenCalledOnce();

    document.getSelection()!.removeAllRanges();
    await rightClick(document.querySelector('#else')!);
    expect(menu()).toBeNull();
  });
});

describe('how the menu behaves', () => {
  const field = '<input id="name" value="demo-app" /><p id="out">Outside</p>';

  it('closes on Escape and returns the focus, and closes on an outside press, scrolling and blur', async () => {
    await page(field);
    const input = document.querySelector<HTMLInputElement>('#name')!;
    input.focus();
    await rightClick(input);
    // The field keeps the focus, and with it its visible selection.
    expect(document.activeElement).toBe(input);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    expect(menu()!.contains(document.activeElement)).toBe(true);
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await tick();
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(input);

    // Typing goes to the field and dismisses the menu.
    await rightClick(input);
    const typed = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true });
    input.dispatchEvent(typed);
    await tick();
    expect(typed.defaultPrevented).toBe(false);
    expect(menu()).toBeNull();

    const closers: Array<() => void> = [
      () => document.querySelector('#out')!.dispatchEvent(new Event('pointerdown', { bubbles: true })),
      () => document.querySelector('#out')!.dispatchEvent(new Event('wheel', { bubbles: true })),
      () => window.dispatchEvent(new Event('blur')),
      () => window.dispatchEvent(new Event('resize')),
    ];
    for (const closer of closers) {
      await rightClick(input);
      expect(menu()).not.toBeNull();
      closer();
      await tick();
      expect(menu()).toBeNull();
    }
  });

  it('stays open for a press inside it, and while the page scrolls by itself', async () => {
    await page(field);
    await rightClick(document.querySelector('#name')!);
    item('paste').dispatchEvent(new Event('pointerdown', { bubbles: true }));
    document.querySelector('#out')!.dispatchEvent(new Event('scroll'));
    await tick();
    expect(menu()).not.toBeNull();
  });

  it('moves through the enabled items with the arrow keys, Home and End', async () => {
    await page('<input id="name" value="demo-app" />');
    const input = document.querySelector<HTMLInputElement>('#name')!;
    input.setSelectionRange(0, 0);
    await rightClick(input);
    const press = (key: string) =>
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    // Cut and Copy are disabled with nothing selected.
    press('ArrowDown');
    expect(document.activeElement).toBe(item('paste'));
    press('ArrowDown');
    expect(document.activeElement).toBe(item('select-all'));
    press('ArrowDown');
    expect(document.activeElement).toBe(item('paste'));
    press('End');
    expect(document.activeElement).toBe(item('select-all'));
    press('Home');
    expect(document.activeElement).toBe(item('paste'));
    press('ArrowUp');
    expect(document.activeElement).toBe(item('select-all'));
  });

  it('focuses the first enabled item when opened from the keyboard', async () => {
    await page(field);
    const input = document.querySelector<HTMLInputElement>('#name')!;
    input.setSelectionRange(0, 0);
    await rightClick(input, { button: 0, clientX: 0, clientY: 0 });
    expect(document.activeElement).toBe(item('paste'));
  });

  it('opens at the pointer and stays inside the window near its edges', async () => {
    const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(200);
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(150);
    cleanups.push(() => width.mockRestore(), () => height.mockRestore());
    await page(field);
    const input = document.querySelector('#name')!;
    await rightClick(input, { clientX: 100, clientY: 120 });
    expect([menu()!.style.left, menu()!.style.top]).toEqual(['100px', '120px']);
    await rightClick(input, { clientX: window.innerWidth - 10, clientY: window.innerHeight - 10 });
    expect([menu()!.style.left, menu()!.style.top]).toEqual([
      `${window.innerWidth - 210}px`,
      `${window.innerHeight - 160}px`,
    ]);
  });

  it('leaves a view that opens its own menu alone', async () => {
    await page('<div id="row"><input id="name" value="demo-app" /></div>');
    document.querySelector('#row')!.addEventListener('contextmenu', (event) => event.preventDefault());
    await rightClick(document.querySelector('#name')!);
    expect(menu()).toBeNull();
  });

  it('keeps the stock menu for Shift+right-click in a development build only', async () => {
    await page(field, { inspectorBypass: true });
    const dev = await rightClick(document.querySelector('#name')!, { shiftKey: true });
    expect(dev.defaultPrevented).toBe(false);
    expect(menu()).toBeNull();
    await unmount(component!);

    await page(field, { inspectorBypass: false });
    const production = await rightClick(document.querySelector('#name')!, { shiftKey: true });
    expect(production.defaultPrevented).toBe(true);
    expect(menu()).not.toBeNull();
  });

  it('does nothing in the web client, where the browser keeps its own menu', async () => {
    await page(field, { enabled: false });
    const event = await rightClick(document.querySelector('#name')!);
    expect(event.defaultPrevented).toBe(false);
    expect(menu()).toBeNull();
  });
});
