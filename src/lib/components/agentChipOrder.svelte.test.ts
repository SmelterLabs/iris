// @vitest-environment jsdom
/**
 * Order of the sidebar's agent chips: dragging a chip, moving it from the keyboard and the
 * menu, resetting, and the click and the right-click that must keep working.
 */
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetContextMenuForTest } from '../contextMenu.svelte';
import type { AgentConfig, HostConfig } from '../types';
import SessionSidebar from './SessionSidebar.svelte';

const host = (id: string, name: string): HostConfig => ({
  id,
  name,
  baseUrl: 'http://127.0.0.1:8642',
  secretRef: `iris:host:${id}`,
});
const agent = (id: string, name: string, hostId = 'host-local'): AgentConfig => ({
  id,
  hostId,
  profile: id,
  name,
  color: '#6366f1',
  defaultProject: null,
});

const ONE_HOST = [host('host-local', 'Local Host')];
const TWO_HOSTS = [...ONE_HOST, host('host-remote', 'Remote Host')];
const AGENTS = [agent('agent-alpha', 'Alpha'), agent('agent-beta', 'Beta'), agent('agent-gamma', 'Gamma')];
// Configured in an order that mixes the two hosts.
const MIXED = [
  agent('agent-alpha', 'Alpha'),
  agent('agent-delta', 'Delta', 'host-remote'),
  agent('agent-beta', 'Beta'),
  agent('agent-epsilon', 'Epsilon', 'host-remote'),
  agent('agent-gamma', 'Gamma'),
];

/** Each chip is 80 wide, 100 apart, in the order the chips are on screen. */
const CHIP_STEP = 100;
const middleOf = (index: number) => index * CHIP_STEP + 40;

const mounted: Array<Record<string, unknown>> = [];

function renderSidebar(overrides: Record<string, unknown> = {}) {
  const onAgentOrderChange = vi.fn();
  const onAgentFilterChange = vi.fn();
  const props = $state<Record<string, unknown>>({
    hosts: ONE_HOST,
    agents: AGENTS,
    projects: [],
    sessions: [],
    errors: [],
    loading: false,
    selectedSessionKey: null,
    hostFilter: null,
    groupBy: 'updated',
    orderBy: 'updated',
    orderDirection: 'desc',
    density: 'comfortable',
    projectOrder: [],
    agentOrder: [],
    collapsedGroups: [],
    onCollapsedGroupsChange: () => {},
    onSelectSession: () => {},
    onNewSession: () => {},
    onAddProject: () => {},
    onRefresh: () => {},
    onHostFilterChange: () => {},
    onDialsChange: () => {},
    onProjectOrderChange: () => {},
    onAgentOrderChange,
    onAgentFilterChange,
    onPinToggle: async () => {},
    onRename: async () => {},
    onFork: async () => {},
    onArchiveToggle: async () => {},
    onDelete: async () => {},
    ...overrides,
  });
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(SessionSidebar as never, { target, props } as never));
  flushSync();
  return { root: target, props, onAgentOrderChange, onAgentFilterChange };
}

const chips = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>('[data-agent-chip]')];
const order = (root: ParentNode) => chips(root).map((el) => el.dataset.agentChip);
const chip = (root: ParentNode, id: string) => root.querySelector<HTMLElement>(`[data-agent-chip="${id}"]`)!;
const dropLine = (root: ParentNode) => root.querySelector<HTMLElement>('.iris-chip-drop-line');
const announcement = (root: ParentNode) => root.querySelector('[aria-live="polite"]')!.textContent;

/** jsdom has no PointerEvent; the sidebar only reads these fields. */
function pointer(target: EventTarget, type: string, x: number, init: Record<string, unknown> = {}) {
  target.dispatchEvent(
    Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
      button: 0,
      pointerId: 1,
      clientX: x,
      clientY: 10,
      ...init,
    }),
  );
  flushSync();
}

/** Press a chip and move the pointer to `x`; the release is the caller's. */
function dragTo(root: ParentNode, id: string, x: number) {
  const el = chip(root, id);
  pointer(el, 'pointerdown', middleOf(chips(root).indexOf(el)));
  pointer(window, 'pointermove', x);
}

/** The click a browser sends after a release on the element that was pressed. */
function click(el: Element) {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  flushSync();
}

function press(el: Element, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(event);
  flushSync();
  return event;
}

function rightClick(el: Element) {
  el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 20 }));
  flushSync();
}

const menuLabels = () =>
  [...document.querySelectorAll<HTMLElement>('[data-context-menu] [role="menuitem"]')].map((el) =>
    el.querySelector('span')?.textContent?.trim(),
  );
const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[data-context-menu] [role="menuitem"]')].find(
    (el) => el.querySelector('span')?.textContent?.trim() === label,
  )!;

/** Let the listener that swallows the click after a drag remove itself. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  _resetContextMenuForTest({ desktop: true });
  // jsdom has no Web Animations; the chips slide to their new place with one.
  Element.prototype.animate = vi.fn(
    () => ({ cancel() {}, finish() {}, onfinish: null, currentTime: 0 }) as unknown as Animation,
  );
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const index = this instanceof HTMLElement ? chips(document).indexOf(this) : -1;
    return index >= 0 ? new DOMRect(index * CHIP_STEP, 0, 80, 20) : new DOMRect(0, 0, 1000, 20);
  });
});

afterEach(async () => {
  await settle();
  for (const component of mounted.splice(0)) void unmount(component);
  _resetContextMenuForTest();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
  document.body.style.cursor = '';
});

describe('dragging an agent chip', () => {
  it('shows where the chip will land, saves the new order and does not filter', async () => {
    const { root, props, onAgentOrderChange, onAgentFilterChange } = renderSidebar();
    onAgentFilterChange.mockClear();

    dragTo(root, 'agent-gamma', 10);
    expect(document.body.style.cursor).toBe('grabbing');
    expect(dropLine(root)!.dataset.side).toBe('before');
    expect(dropLine(root)!.closest('[data-agent-chip]')).toBe(chip(root, 'agent-alpha'));
    expect(chip(root, 'agent-gamma').className).toContain('opacity-60');

    pointer(window, 'pointerup', 10);
    // The browser sends a click to the pressed chip after the release.
    click(chip(root, 'agent-gamma'));

    expect(onAgentOrderChange).toHaveBeenCalledExactlyOnceWith(['agent-gamma', 'agent-alpha', 'agent-beta']);
    expect(dropLine(root)).toBeNull();
    expect(document.body.style.cursor).toBe('');
    expect(chip(root, 'agent-gamma').getAttribute('aria-pressed')).toBe('false');
    expect(onAgentFilterChange).not.toHaveBeenCalled();
    expect(announcement(root)).toBe('Gamma moved to position 1 of 3.');

    props.agentOrder = onAgentOrderChange.mock.calls[0][0];
    flushSync();
    expect(order(root)).toEqual(['agent-gamma', 'agent-alpha', 'agent-beta']);

    // The next click is an ordinary one again.
    await settle();
    click(chip(root, 'agent-gamma'));
    expect(chip(root, 'agent-gamma').getAttribute('aria-pressed')).toBe('true');
  });

  it('drops after the last chip', () => {
    const { root, onAgentOrderChange } = renderSidebar();
    dragTo(root, 'agent-alpha', 900);
    expect(dropLine(root)!.dataset.side).toBe('after');
    expect(dropLine(root)!.closest('[data-agent-chip]')).toBe(chip(root, 'agent-gamma'));
    pointer(window, 'pointerup', 900);
    expect(onAgentOrderChange).toHaveBeenCalledExactlyOnceWith(['agent-beta', 'agent-gamma', 'agent-alpha']);
  });

  it('saves nothing when the chip is dropped where it was', () => {
    const { root, onAgentOrderChange } = renderSidebar();
    dragTo(root, 'agent-beta', middleOf(1) + 20);
    expect(dropLine(root)).not.toBeNull();
    pointer(window, 'pointerup', middleOf(1) + 20);
    expect(onAgentOrderChange).not.toHaveBeenCalled();
  });

  it('is cancelled by Esc', () => {
    const { root, onAgentOrderChange } = renderSidebar();
    dragTo(root, 'agent-gamma', 10);
    press(window as unknown as Element, 'Escape');
    expect(dropLine(root)).toBeNull();
    pointer(window, 'pointerup', 10);
    expect(onAgentOrderChange).not.toHaveBeenCalled();
  });

  it('leaves a press that hardly moves as a click that filters', () => {
    const { root, onAgentOrderChange } = renderSidebar();
    const beta = chip(root, 'agent-beta');
    pointer(beta, 'pointerdown', middleOf(1));
    pointer(window, 'pointermove', middleOf(1) + 3);
    expect(dropLine(root)).toBeNull();
    pointer(window, 'pointerup', middleOf(1) + 3);
    click(beta);

    expect(beta.getAttribute('aria-pressed')).toBe('true');
    expect(onAgentOrderChange).not.toHaveBeenCalled();
    click(beta);
    expect(beta.getAttribute('aria-pressed')).toBe('false');
  });

  it('is not started by the right button or by a touch, which scrolls the row', () => {
    const { root, onAgentOrderChange } = renderSidebar();
    const gamma = chip(root, 'agent-gamma');
    pointer(gamma, 'pointerdown', middleOf(2), { button: 2 });
    pointer(window, 'pointermove', 10);
    expect(dropLine(root)).toBeNull();
    pointer(window, 'pointerup', 10);

    pointer(gamma, 'pointerdown', middleOf(2), { pointerType: 'touch' });
    pointer(window, 'pointermove', 10);
    expect(dropLine(root)).toBeNull();
    pointer(window, 'pointerup', 10);
    expect(onAgentOrderChange).not.toHaveBeenCalled();
  });

  it('is off where no order can be saved', () => {
    const { root } = renderSidebar({ onAgentOrderChange: null });
    dragTo(root, 'agent-gamma', 10);
    expect(dropLine(root)).toBeNull();
    expect(chip(root, 'agent-gamma').getAttribute('aria-keyshortcuts')).toBeNull();
    pointer(window, 'pointerup', 10);

    rightClick(chip(root, 'agent-gamma'));
    expect(menuLabels()).toEqual(['New session with Gamma', 'Show only Gamma']);
  });

  it('still opens the chip menu on a right-click after a drag', async () => {
    const { root } = renderSidebar();
    dragTo(root, 'agent-gamma', 10);
    pointer(window, 'pointerup', 10);
    await settle();
    rightClick(chip(root, 'agent-gamma'));
    expect(menuLabels()).toEqual([
      'New session with Gamma',
      'Show only Gamma',
      'Move left',
      'Move right',
      'Reset agent order',
    ]);
  });
});

describe('agent chips grouped by host', () => {
  it('moves a chip inside its host only and leaves the other host as it was', () => {
    const { root, props, onAgentOrderChange } = renderSidebar({ hosts: TWO_HOSTS, agents: MIXED });
    // Local Host: alpha, beta, gamma. Remote Host: delta, epsilon.
    expect(order(root)).toEqual(['agent-alpha', 'agent-beta', 'agent-gamma', 'agent-delta', 'agent-epsilon']);

    // Dragged far past the other host's chips: it lands last among its own.
    dragTo(root, 'agent-alpha', 900);
    expect(dropLine(root)!.closest('[data-agent-chip]')).toBe(chip(root, 'agent-gamma'));
    pointer(window, 'pointerup', 900);

    const saved = onAgentOrderChange.mock.calls[0][0] as string[];
    expect(saved).toEqual(['agent-beta', 'agent-delta', 'agent-gamma', 'agent-epsilon', 'agent-alpha']);
    expect(announcement(root)).toBe('Alpha moved to position 3 of 3 on Local Host.');

    props.agentOrder = saved;
    flushSync();
    expect(order(root)).toEqual(['agent-beta', 'agent-gamma', 'agent-alpha', 'agent-delta', 'agent-epsilon']);

    // The same order with one host selected, and the other host's chips are untouched.
    props.hostFilter = 'host-local';
    flushSync();
    expect(order(root)).toEqual(['agent-beta', 'agent-gamma', 'agent-alpha']);
    props.hostFilter = 'host-remote';
    flushSync();
    expect(order(root)).toEqual(['agent-delta', 'agent-epsilon']);
  });

  it('keeps the place of chips the host selection hides', () => {
    const { root, onAgentOrderChange } = renderSidebar({
      hosts: TWO_HOSTS,
      agents: MIXED,
      hostFilter: 'host-remote',
      agentOrder: ['agent-gamma', 'agent-delta', 'agent-beta', 'agent-epsilon', 'agent-alpha'],
    });
    expect(order(root)).toEqual(['agent-delta', 'agent-epsilon']);
    press(chip(root, 'agent-epsilon'), 'ArrowLeft', { altKey: true });
    expect(onAgentOrderChange).toHaveBeenCalledExactlyOnceWith([
      'agent-gamma',
      'agent-epsilon',
      'agent-beta',
      'agent-delta',
      'agent-alpha',
    ]);
  });

  it('selects the first chip in the saved order when a host is chosen', () => {
    const { root, props } = renderSidebar({
      hosts: TWO_HOSTS,
      agents: MIXED,
      agentOrder: ['agent-epsilon', 'agent-delta'],
    });
    props.hostFilter = 'host-remote';
    flushSync();
    expect(chip(root, 'agent-epsilon').getAttribute('aria-pressed')).toBe('true');
  });
});

describe('moving an agent chip without a pointer', () => {
  it('moves the focused chip with Alt+Left and Alt+Right and keeps the focus on it', async () => {
    const { root, props, onAgentOrderChange } = renderSidebar();
    const beta = chip(root, 'agent-beta');
    expect(beta.getAttribute('aria-keyshortcuts')).toBe('Alt+ArrowLeft Alt+ArrowRight');
    beta.focus();

    const event = press(beta, 'ArrowRight', { altKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(onAgentOrderChange).toHaveBeenLastCalledWith(['agent-alpha', 'agent-gamma', 'agent-beta']);
    expect(announcement(root)).toBe('Beta moved to position 3 of 3.');
    props.agentOrder = onAgentOrderChange.mock.calls[0][0];
    flushSync();
    await tick();
    expect(document.activeElement).toBe(chip(root, 'agent-beta'));

    press(chip(root, 'agent-beta'), 'ArrowRight', { altKey: true });
    expect(onAgentOrderChange).toHaveBeenCalledTimes(1);
    expect(announcement(root)).toBe('Beta is already last.');

    press(chip(root, 'agent-beta'), 'ArrowLeft', { altKey: true });
    expect(onAgentOrderChange).toHaveBeenLastCalledWith(['agent-alpha', 'agent-beta', 'agent-gamma']);
  });

  it('leaves plain arrow keys and the All chip alone', () => {
    const { root, onAgentOrderChange } = renderSidebar();
    expect(press(chip(root, 'agent-beta'), 'ArrowRight').defaultPrevented).toBe(false);
    const all = [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'All')!;
    press(all, 'ArrowRight', { altKey: true });
    expect(onAgentOrderChange).not.toHaveBeenCalled();
  });

  it('moves the chip from its right-click menu', () => {
    const { root, onAgentOrderChange } = renderSidebar();
    rightClick(chip(root, 'agent-alpha'));
    expect(menuItem('Move left').getAttribute('aria-disabled') ?? String(menuItem('Move left').disabled)).toBe('true');
    menuItem('Move right').click();
    flushSync();
    expect(onAgentOrderChange).toHaveBeenCalledExactlyOnceWith(['agent-beta', 'agent-alpha', 'agent-gamma']);
  });

  it('resets to the configured order, and offers that only when an order is saved', () => {
    const { root, props, onAgentOrderChange } = renderSidebar({
      agentOrder: ['agent-gamma', 'agent-beta', 'agent-alpha'],
    });
    expect(order(root)).toEqual(['agent-gamma', 'agent-beta', 'agent-alpha']);
    rightClick(chip(root, 'agent-beta'));
    menuItem('Reset agent order').click();
    flushSync();
    expect(onAgentOrderChange).toHaveBeenCalledExactlyOnceWith([]);
    expect(announcement(root)).toBe('Agent order reset.');

    props.agentOrder = [];
    flushSync();
    expect(order(root)).toEqual(['agent-alpha', 'agent-beta', 'agent-gamma']);
    rightClick(chip(root, 'agent-beta'));
    const reset = menuItem('Reset agent order');
    expect(reset.getAttribute('aria-disabled') ?? String(reset.disabled)).toBe('true');
  });
});

describe('agents added and removed after an order was saved', () => {
  it('shows a new agent after the ordered ones and prunes a removed one on the next save', () => {
    const { root, props, onAgentOrderChange } = renderSidebar({
      agentOrder: ['agent-removed', 'agent-gamma', 'agent-alpha'],
    });
    // Beta was added after the order was saved.
    expect(order(root)).toEqual(['agent-gamma', 'agent-alpha', 'agent-beta']);

    props.agents = [...AGENTS, agent('agent-zeta', 'Zeta')];
    flushSync();
    expect(order(root)).toEqual(['agent-gamma', 'agent-alpha', 'agent-beta', 'agent-zeta']);

    press(chip(root, 'agent-zeta'), 'ArrowLeft', { altKey: true });
    expect(onAgentOrderChange).toHaveBeenCalledExactlyOnceWith([
      'agent-gamma',
      'agent-alpha',
      'agent-zeta',
      'agent-beta',
    ]);
  });
});
