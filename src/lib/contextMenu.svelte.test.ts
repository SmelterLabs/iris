// @vitest-environment jsdom
/**
 * The shared right-click menu: where it opens, how it closes, the keyboard, and that the
 * webview's own menu is replaced in the desktop app.
 */
import { flushSync, tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LONG_PRESS_MS,
  MENU_PROBLEM_MS,
  _resetContextMenuForTest,
  closeContextMenu,
  contextMenuState,
  installContextMenu,
  menuTarget,
  normalizeMenu,
  openContextMenu,
  openMenuOf,
  registerMenuArea,
  reportMenuProblem,
  resolveMenu,
  type MenuEntry,
} from './contextMenu.svelte';

const menu = () => document.querySelector<HTMLElement>('[role="menu"]:not([data-context-submenu])');
const submenu = () => document.querySelector<HTMLElement>('[data-context-submenu]');
const labels = (root: HTMLElement | null = menu()) =>
  [...(root?.children ?? [])].map((el) =>
    el.getAttribute('role') === 'separator' ? '—' : el.querySelector('span')?.textContent?.trim(),
  );
const item = (label: string, root: ParentNode = document) =>
  [...root.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (el) => el.querySelector('span')?.textContent?.trim() === label,
  )!;
const activeLabel = () => document.querySelector('[data-active] span')?.textContent?.trim();

function rightClick(target: Element, init: MouseEventInit = {}) {
  const event = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    button: 2,
    clientX: 40,
    clientY: 60,
    ...init,
  });
  target.dispatchEvent(event);
  flushSync();
  return event;
}

function key(name: string, init: KeyboardEventInit = {}, target: EventTarget = document.activeElement ?? document.body) {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  flushSync();
  return event;
}

async function settle() {
  await tick();
  await tick();
  flushSync();
}

const run = vi.fn();
const entries = (): MenuEntry[] => [
  { id: 'open', label: 'Open', shortcut: 'Enter', run: () => run('open') },
  { id: 'rename', label: 'Rename', icon: 'pencil', run: () => run('rename') },
  { id: 'locked', label: 'Locked', disabled: true, title: 'Not now', run: () => run('locked') },
  { separator: true },
  { id: 'archive', label: 'Archive', run: () => run('archive') },
];

let box: HTMLElement;

beforeEach(() => {
  run.mockClear();
  _resetContextMenuForTest({ desktop: true });
  document.body.innerHTML = '<div id="box"><p id="text">Some text</p><button id="plain">Plain</button></div>';
  box = document.getElementById('box')!;
});

afterEach(() => {
  _resetContextMenuForTest();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('a long press', () => {
  function touch(type: string, target: Element, init: PointerEventInit = {}) {
    // jsdom has no PointerEvent of its own in every version, so the fields are set by hand.
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 40, clientY: 60, ...init });
    Object.defineProperties(event, {
      pointerType: { value: init.pointerType ?? 'touch' },
      isPrimary: { value: init.isPrimary ?? true },
    });
    target.dispatchEvent(event);
  }
  const plain = () => document.getElementById('plain')!;
  const wait = (ms: number) => {
    vi.advanceTimersByTime(ms);
    flushSync();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    registerMenuArea({ id: 'box', selector: '#box', items: entries });
  });
  afterEach(() => vi.useRealTimers());

  it('opens the menu, and lifting the finger is not a tap on what was held', () => {
    const tapped = vi.fn();
    plain().addEventListener('click', tapped);
    touch('pointerdown', plain());
    wait(LONG_PRESS_MS - 1);
    expect(menu()).toBeNull();
    wait(1);
    expect(menu()).not.toBeNull();
    expect(menu()!.style.left).toBe('40px');

    touch('pointerup', plain());
    plain().click();
    expect(tapped).not.toHaveBeenCalled();
    expect(menu()).not.toBeNull();
    // The next tap counts again.
    touch('pointerdown', plain());
    touch('pointerup', plain());
    plain().click();
    expect(tapped).toHaveBeenCalledOnce();
  });

  it('opens one menu where the browser reports the press as a right-click itself', () => {
    touch('pointerdown', plain());
    rightClick(plain());
    const first = contextMenuState.open;
    expect(first).not.toBeNull();
    wait(LONG_PRESS_MS);
    expect(contextMenuState.open).toBe(first);
  });

  it.each([
    ['the finger moves', () => touch('pointermove', plain(), { clientX: 60 })],
    ['the finger lifts', () => touch('pointerup', plain())],
    ['the browser takes the touch to scroll', () => touch('pointercancel', plain())],
  ])('does nothing when %s', (_what, happen) => {
    touch('pointerdown', plain());
    wait(LONG_PRESS_MS / 2);
    happen();
    wait(LONG_PRESS_MS);
    expect(menu()).toBeNull();
  });

  it('leaves a mouse, text that can be selected and links to what they do already', () => {
    touch('pointerdown', plain(), { pointerType: 'mouse' });
    wait(LONG_PRESS_MS);
    touch('pointerdown', document.getElementById('text')!);
    wait(LONG_PRESS_MS);
    box.insertAdjacentHTML('beforeend', '<a id="link" href="#x">Link</a>');
    touch('pointerdown', document.getElementById('link')!);
    wait(LONG_PRESS_MS);
    expect(menu()).toBeNull();
  });
});

describe('openMenuOf', () => {
  it('shows from a button what a right-click on the element offers, in a browser too', async () => {
    _resetContextMenuForTest({ desktop: false });
    const items = vi.fn((_context: { selection: string; asked: boolean }) => entries());
    registerMenuArea({ id: 'text', selector: '#text', desktopOnly: true, items });
    const text = document.getElementById('text')!;
    const button = document.getElementById('plain')!;

    expect(openMenuOf(text, button, 'Some')).toBe(true);
    await settle();
    expect(labels()).toContain('Rename');
    expect(items.mock.calls[0][0]).toMatchObject({ selection: 'Some', asked: true });
    key('Escape');
    await settle();
    expect(document.activeElement).toBe(button);
    expect(openMenuOf(box, button)).toBe(false);
  });
});

describe('what a right-click shows', () => {
  it('opens the area menu at the pointer and replaces the webview menu', async () => {
    registerMenuArea({ id: 'box', selector: '#box', label: 'Box actions', items: entries });
    const event = rightClick(document.getElementById('text')!);
    await settle();

    expect(event.defaultPrevented).toBe(true);
    expect(menu()!.getAttribute('aria-label')).toBe('Box actions');
    expect(menu()!.style.left).toBe('40px');
    expect(menu()!.style.top).toBe('60px');
    expect(labels()).toEqual(['Open', 'Rename', 'Locked', '—', 'Archive']);
    expect(item('Locked').getAttribute('aria-disabled')).toBe('true');
    expect(item('Locked').title).toBe('Not now');
    // Off for assistive technology and the keyboard too, not only for the pointer: the row
    // is not natively disabled, and its reason is its description, not part of its name.
    expect(item('Locked').disabled).toBe(false);
    const why = document.getElementById(item('Locked').getAttribute('aria-describedby')!)!;
    expect(why.textContent).toBe('Not now');
    expect(why.getAttribute('aria-hidden')).toBe('true');
    expect(item('Open').hasAttribute('aria-describedby')).toBe(false);
    expect(item('Open').textContent).toContain('Enter');
    expect(item('Rename').querySelector('[data-icon="pencil"]')).not.toBeNull();
  });

  it('shows no menu where nothing is registered, and still no webview menu', () => {
    registerMenuArea({ id: 'box', selector: '#nowhere', items: entries });
    const event = rightClick(box);
    expect(menu()).toBeNull();
    expect(event.defaultPrevented).toBe(true);
  });

  it('shows no menu when the area has nothing to offer right now', () => {
    registerMenuArea({ id: 'box', selector: '#box', items: () => [{ separator: true }, null, false] });
    registerMenuArea({ id: 'none', selector: '#text', items: () => null });
    const event = rightClick(document.getElementById('text')!);
    expect(menu()).toBeNull();
    expect(event.defaultPrevented).toBe(true);
  });

  it('leaves the browser menu alone in the browser client, except for areas that work there', () => {
    _resetContextMenuForTest({ desktop: false });
    registerMenuArea({ id: 'desk', selector: '#text', desktopOnly: true, items: entries });
    registerMenuArea({ id: 'both', selector: '#plain', items: entries });

    expect(rightClick(document.getElementById('text')!).defaultPrevented).toBe(false);
    expect(menu()).toBeNull();
    expect(rightClick(document.getElementById('plain')!).defaultPrevented).toBe(true);
    expect(menu()).not.toBeNull();
  });

  it('keeps the webview menu behind Shift in a development build only', () => {
    _resetContextMenuForTest({ desktop: true, dev: true });
    registerMenuArea({ id: 'box', selector: '#box', items: entries });
    expect(rightClick(box, { shiftKey: true }).defaultPrevented).toBe(false);
    expect(menu()).toBeNull();
    expect(rightClick(box).defaultPrevented).toBe(true);
    expect(menu()).not.toBeNull();

    _resetContextMenuForTest({ desktop: true, dev: false });
    registerMenuArea({ id: 'box', selector: '#box', items: entries });
    expect(rightClick(box, { shiftKey: true }).defaultPrevented).toBe(true);
    expect(menu()).not.toBeNull();
  });

  it('does not answer a right-click that something else already handled', () => {
    registerMenuArea({ id: 'box', selector: '#box', items: entries });
    box.addEventListener('contextmenu', (event) => event.preventDefault(), { once: true });
    rightClick(document.getElementById('text')!);
    expect(menu()).toBeNull();
  });

  it('joins the sections from the innermost outwards and stops at an exclusive one', () => {
    registerMenuArea({ id: 'page', selector: 'body', items: () => [{ id: 'page', label: 'Page', run }] });
    registerMenuArea({
      id: 'box',
      selector: '#box',
      exclusive: true,
      label: 'Box',
      items: () => [{ id: 'box', label: 'Box item', run }],
    });
    registerMenuArea({ id: 'text', selector: '#text', label: 'Text', items: () => [{ id: 'text', label: 'Text item', run }] });
    registerMenuArea({
      id: 'text-first',
      selector: '#text',
      priority: 1,
      items: () => [{ id: 'first', label: 'First', run }],
    });

    rightClick(document.getElementById('text')!);
    expect(labels()).toEqual(['First', '—', 'Text item', '—', 'Box item']);
    expect(menu()!.getAttribute('aria-label')).toBe('Text');
  });

  it('asks an element bound with the action before the areas, with the element it matched', () => {
    const seen: Element[] = [];
    const action = menuTarget(box, {
      label: 'Bound',
      items: ({ element, target }) => {
        seen.push(element, target);
        return [{ id: 'bound', label: 'Bound item', run }];
      },
    });
    registerMenuArea({ id: 'box', selector: '#box', items: () => [{ id: 'area', label: 'Area item', run }] });
    const text = document.getElementById('text')!;

    rightClick(text);
    expect(labels()).toEqual(['Bound item', '—', 'Area item']);
    expect(seen).toEqual([box, text]);

    closeContextMenu();
    action.update(null);
    rightClick(text);
    expect(labels()).toEqual(['Area item']);
    action.destroy();
  });

  it('passes the selected text that the click touched', () => {
    const text = document.getElementById('text')!;
    const range = document.createRange();
    range.selectNodeContents(text);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);

    expect(resolveMenu(text, { x: 0, y: 0, viaKeyboard: false })).toBeNull();
    const seen: string[] = [];
    registerMenuArea({
      id: 'sel',
      selector: 'body',
      items: ({ selection }) => {
        seen.push(selection);
        return null;
      },
    });
    rightClick(text);
    rightClick(document.getElementById('plain')!);
    expect(seen).toEqual(['Some text', '']);
    window.getSelection()!.removeAllRanges();
  });

  it('puts destructive items last under a separator and drops items that do nothing', () => {
    openContextMenu({
      x: 5,
      y: 5,
      items: [
        { id: 'delete', label: 'Delete', destructive: true, run },
        { id: 'noop', label: 'Does nothing' },
        { id: 'copy', label: 'Copy', run },
        { id: 'empty', label: 'Empty submenu', submenu: [{ id: 'x', label: 'No action' }] },
      ],
    });
    flushSync();
    expect(labels()).toEqual(['Copy', '—', 'Delete']);
    expect(item('Delete').classList.contains('iris-context-danger')).toBe(true);
  });

  it('normalizes separators at the edges and in a row', () => {
    const one = { id: 'a', label: 'A', run };
    expect(normalizeMenu([{ separator: true }, one, { separator: true }, { separator: true }, one, { separator: true }]))
      .toEqual([one, { separator: true }, one]);
    expect(openContextMenu({ x: 0, y: 0, items: [{ separator: true }] })).toBe(false);
    expect(menu()).toBeNull();
  });
});

describe('placement', () => {
  it('flips to the other side of the pointer and stays inside the window', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-context-menu')
        ? new DOMRect(0, 0, 200, 300)
        : new DOMRect(0, 0, 0, 0);
    });
    vi.stubGlobal('innerWidth', 1000);
    vi.stubGlobal('innerHeight', 700);

    openContextMenu({ x: 950, y: 650, items: entries() });
    await settle();
    // Right and bottom edges are in the way: the menu opens up and to the left.
    expect(menu()!.style.left).toBe('750px');
    expect(menu()!.style.top).toBe('350px');

    openContextMenu({ x: 100, y: 600, items: entries() });
    await settle();
    expect(menu()!.style.left).toBe('100px');
    expect(menu()!.style.top).toBe('300px');

    // No room on either side: clamped to the margin.
    vi.stubGlobal('innerHeight', 320);
    openContextMenu({ x: 100, y: 200, items: entries() });
    await settle();
    expect(menu()!.style.top).toBe('12px');
    vi.unstubAllGlobals();
  });
});

describe('closing', () => {
  beforeEach(() => {
    registerMenuArea({ id: 'box', selector: '#box', items: entries });
  });

  it('closes on Escape and gives the focus back', async () => {
    const opener = document.getElementById('plain')!;
    opener.focus();
    rightClick(opener);
    await settle();
    expect(document.activeElement).toBe(menu());

    const event = key('Escape');
    expect(event.defaultPrevented).toBe(true);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it.each([
    ['a press outside', () => document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))],
    ['scrolling', () => box.dispatchEvent(new Event('scroll'))],
    ['the wheel', () => box.dispatchEvent(new Event('wheel', { bubbles: true }))],
    ['the window losing focus', () => window.dispatchEvent(new Event('blur'))],
    ['a resize', () => window.dispatchEvent(new Event('resize'))],
  ])('closes on %s', async (_name, act) => {
    rightClick(box);
    await settle();
    expect(menu()).not.toBeNull();
    act();
    flushSync();
    expect(menu()).toBeNull();
  });

  it('stays open for a press or a scroll inside the menu', async () => {
    rightClick(box);
    await settle();
    item('Open').dispatchEvent(new Event('pointerdown', { bubbles: true }));
    menu()!.dispatchEvent(new Event('scroll'));
    flushSync();
    expect(menu()).not.toBeNull();
  });

  it('closes after an item is chosen, before its action runs', async () => {
    rightClick(box);
    await settle();
    let openDuringRun: boolean | null = null;
    run.mockImplementationOnce(() => (openDuringRun = contextMenuState.open !== null));
    item('Rename').click();
    flushSync();
    expect(run).toHaveBeenCalledExactlyOnceWith('rename');
    expect(openDuringRun).toBe(false);
    expect(menu()).toBeNull();
  });

  it('does not run a disabled item', async () => {
    rightClick(box);
    await settle();
    item('Locked').click();
    flushSync();
    expect(run).not.toHaveBeenCalled();
  });

  it('a second right-click replaces the menu', async () => {
    registerMenuArea({ id: 'plain', selector: '#plain', exclusive: true, items: () => [{ id: 'p', label: 'Plain item', run }] });
    rightClick(box);
    await settle();
    rightClick(document.getElementById('plain')!);
    await settle();
    expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1);
    expect(labels()).toEqual(['Plain item']);
  });
});

describe('keyboard', () => {
  beforeEach(() => {
    registerMenuArea({ id: 'box', selector: '#box', label: 'Box actions', items: entries });
  });

  it('moves with the arrow keys, Home and End, stopping on disabled items and skipping separators', async () => {
    rightClick(box);
    await settle();
    // Opened with the pointer: nothing is highlighted until a key is pressed.
    expect(activeLabel()).toBeUndefined();

    key('ArrowDown');
    expect(activeLabel()).toBe('Open');
    expect(document.activeElement).toBe(item('Open'));
    key('ArrowDown');
    expect(activeLabel()).toBe('Rename');
    // A disabled row takes the highlight and the focus, so its reason can be read.
    key('ArrowDown');
    expect(activeLabel()).toBe('Locked');
    expect(document.activeElement).toBe(item('Locked'));
    // Choosing it does nothing and leaves the menu open.
    key('Enter');
    expect(run).not.toHaveBeenCalled();
    expect(menu()).not.toBeNull();
    key('ArrowDown');
    expect(activeLabel()).toBe('Archive');
    key('ArrowDown');
    expect(activeLabel()).toBe('Open');
    key('ArrowUp');
    expect(activeLabel()).toBe('Archive');
    key('Home');
    expect(activeLabel()).toBe('Open');
    key('End');
    expect(activeLabel()).toBe('Archive');
    key('r');
    expect(activeLabel()).toBe('Rename');
  });

  it('does nothing on Enter while the pointer is on a disabled item', async () => {
    const hover = (label: string) => {
      item(label).dispatchEvent(new Event('pointerenter'));
      flushSync();
    };
    rightClick(box);
    await settle();
    hover('Rename');
    expect(activeLabel()).toBe('Rename');
    // The row the pointer left is no longer the one Enter chooses.
    hover('Locked');
    expect(activeLabel()).toBe('Locked');
    for (const name of ['Enter', ' ']) {
      expect(key(name).defaultPrevented).toBe(true);
      expect(run).not.toHaveBeenCalled();
      expect(menu()).not.toBeNull();
    }
    // The keyboard goes on from the row under the pointer, and an enabled row still runs.
    key('ArrowDown');
    expect(activeLabel()).toBe('Archive');
    hover('Locked');
    hover('Rename');
    key('Enter');
    expect(run).toHaveBeenCalledExactlyOnceWith('rename');
  });

  it('does nothing on Enter while the pointer is on a disabled item of a submenu', async () => {
    openContextMenu({
      x: 10,
      y: 10,
      items: [
        { id: 'copy', label: 'Copy', run: () => run('copy') },
        {
          id: 'move',
          label: 'Move to',
          submenu: [
            { id: 'one', label: 'First place', run: () => run('one') },
            { id: 'full', label: 'Full place', disabled: true, title: 'No room', run: () => run('full') },
          ],
        },
        { id: 'off', label: 'Switched off', disabled: true, submenu: [{ id: 'x', label: 'Inside', run }] },
      ],
    });
    await settle();
    item('Move to').dispatchEvent(new Event('pointerenter'));
    await settle();
    item('First place').dispatchEvent(new Event('pointerenter'));
    flushSync();
    item('Full place').dispatchEvent(new Event('pointerenter'));
    flushSync();
    expect(item('Full place').hasAttribute('data-active')).toBe(true);
    key('Enter');
    expect(run).not.toHaveBeenCalled();
    expect(submenu()).not.toBeNull();

    // A disabled row of the main menu closes the open submenu and does not open its own.
    item('Switched off').dispatchEvent(new Event('pointerenter'));
    await settle();
    expect(submenu()).toBeNull();
    key('Enter');
    await settle();
    expect(run).not.toHaveBeenCalled();
    expect(submenu()).toBeNull();
    expect(menu()).not.toBeNull();
  });

  it('chooses the highlighted item with Enter', async () => {
    rightClick(box);
    await settle();
    key('ArrowDown');
    key('ArrowDown');
    const event = key('Enter');
    expect(event.defaultPrevented).toBe(true);
    expect(run).toHaveBeenCalledExactlyOnceWith('rename');
    expect(menu()).toBeNull();
  });

  it.each([
    ['Shift+F10', 'F10', { shiftKey: true }],
    ['the context-menu key', 'ContextMenu', {}],
  ])('opens from %s on the focused element with the first item highlighted', async (_name, name, init) => {
    const opener = document.getElementById('plain')!;
    opener.focus();
    const event = key(name, init);
    await settle();

    expect(event.defaultPrevented).toBe(true);
    expect(menu()!.getAttribute('aria-label')).toBe('Box actions');
    expect(document.activeElement).toBe(item('Open'));
    // The webview follows the key with its own event; it must not close or replace the menu.
    expect(rightClick(opener).defaultPrevented).toBe(true);
    expect(menu()).not.toBeNull();

    key('Escape');
    expect(document.activeElement).toBe(opener);
  });

  it('leaves the key alone when the focused element has no menu', () => {
    _resetContextMenuForTest({ desktop: true });
    installContextMenu();
    document.getElementById('plain')!.focus();
    expect(key('F10', { shiftKey: true }).defaultPrevented).toBe(false);
    expect(menu()).toBeNull();
  });

  it('Tab closes the menu', async () => {
    rightClick(box);
    await settle();
    key('Tab');
    expect(menu()).toBeNull();
  });

  it('keeps the focus in a text field and still takes the keys', async () => {
    box.insertAdjacentHTML('beforeend', '<input id="field" value="hello" />');
    const field = document.getElementById('field') as HTMLInputElement;
    field.focus();
    rightClick(field);
    await settle();

    expect(document.activeElement).toBe(field);
    key('ArrowDown');
    expect(activeLabel()).toBe('Open');
    expect(document.activeElement).toBe(field);
    key('Enter');
    expect(run).toHaveBeenCalledExactlyOnceWith('open');
    expect(document.activeElement).toBe(field);
  });

  it('gives the keyboard back when the focus has moved elsewhere', async () => {
    box.insertAdjacentHTML('beforeend', '<input id="field" />');
    rightClick(box);
    await settle();
    const event = key('Enter', {}, document.getElementById('field')!);
    expect(event.defaultPrevented).toBe(false);
    expect(menu()).toBeNull();
  });
});

describe('submenu', () => {
  const withSubmenu = (): MenuEntry[] => [
    { id: 'copy', label: 'Copy', run: () => run('copy') },
    {
      id: 'move',
      label: 'Move to',
      submenu: [
        { id: 'one', label: 'First place', run: () => run('one') },
        { id: 'two', label: 'Second place', run: () => run('two') },
        { id: 'deep', label: 'Deeper', submenu: [{ id: 'x', label: 'Too deep', run }] },
      ],
    },
  ];

  it('opens one level with the right arrow, closes with the left arrow, and runs its items', async () => {
    openContextMenu({ x: 10, y: 10, items: withSubmenu(), viaKeyboard: true });
    await settle();
    expect(item('Move to').getAttribute('aria-haspopup')).toBe('menu');
    expect(item('Move to').getAttribute('aria-expanded')).toBe('false');

    key('ArrowDown');
    key('ArrowRight');
    await settle();
    expect(item('Move to').getAttribute('aria-expanded')).toBe('true');
    // Only one level: a submenu inside a submenu is not shown.
    expect(labels(submenu())).toEqual(['First place', 'Second place']);
    expect(document.activeElement).toBe(item('First place'));

    key('ArrowLeft');
    expect(submenu()).toBeNull();
    expect(document.activeElement).toBe(item('Move to'));

    key('Enter');
    await settle();
    key('ArrowDown');
    key('Enter');
    expect(run).toHaveBeenCalledExactlyOnceWith('two');
    expect(menu()).toBeNull();
  });

  it('Escape closes the submenu first, then the menu', async () => {
    openContextMenu({ x: 10, y: 10, items: withSubmenu() });
    await settle();
    item('Move to').click();
    await settle();
    expect(submenu()).not.toBeNull();
    key('Escape');
    expect(submenu()).toBeNull();
    expect(menu()).not.toBeNull();
    key('Escape');
    expect(menu()).toBeNull();
  });
});

describe('a problem reported by a menu item', () => {
  const problem = () => document.querySelector<HTMLElement>('[data-context-problem]');

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('is announced where the menu was and goes away by itself', () => {
    openContextMenu({ x: 120, y: 90, items: entries() });
    closeContextMenu();
    reportMenuProblem('Could not copy the output.');
    flushSync();
    expect(problem()!.getAttribute('role')).toBe('alert');
    expect(problem()!.textContent?.trim()).toBe('Could not copy the output.');
    expect(problem()!.style.left).toBe('120px');
    expect(problem()!.style.top).toBe('90px');

    vi.advanceTimersByTime(MENU_PROBLEM_MS - 1);
    flushSync();
    expect(problem()).not.toBeNull();
    vi.advanceTimersByTime(1);
    flushSync();
    expect(problem()).toBeNull();
  });

  it('goes away on a press and when another menu opens', () => {
    reportMenuProblem('Could not copy the output.');
    flushSync();
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    flushSync();
    expect(problem()).toBeNull();

    reportMenuProblem('Could not copy the output.');
    flushSync();
    expect(problem()).not.toBeNull();
    openContextMenu({ x: 10, y: 10, items: entries() });
    flushSync();
    expect(problem()).toBeNull();
    expect(contextMenuState.problem).toBeNull();
  });

  it('says nothing for an empty message', () => {
    reportMenuProblem('  ');
    flushSync();
    expect(problem()).toBeNull();
  });
});
