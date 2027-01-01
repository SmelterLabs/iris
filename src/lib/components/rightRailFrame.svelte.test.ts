// @vitest-environment jsdom
/**
 * The right rail frame: nothing is mounted or imported while it is closed, the tab strip
 * switches tabs, the width follows the handle, the presets and the window, and a tab body
 * is imported the first time its tab is on screen.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RIGHT_RAIL_DEFAULT_WIDTH,
  RIGHT_RAIL_KEYBOARD_STEP,
  RIGHT_RAIL_LABELS_MIN_WIDTH,
  RIGHT_RAIL_MIN_WIDTH,
  RIGHT_RAIL_TABS,
  type RightRailTabId,
} from '../rightRail';
import type { RightRailTabBodies } from '../rightRailTabs';
import { _resetContextMenuForTest } from '../contextMenu.svelte';
import { chooseMenuItem, menuLabels, rightClick, shownMenu } from '../contextMenus/menuTestKit';
import { provideRailTabActions } from '../contextMenus/rightRail';
import RightRailFrame from './RightRailFrame.svelte';

const WINDOW_WIDTH = 1600;

interface Calls {
  widths: number[];
  tabs: RightRailTabId[];
  secondaryTabs: RightRailTabId[];
  splits: boolean[];
  maximizes: boolean[];
  closes: number;
}

let mounted: Record<string, unknown> | null = null;

function render(
  initial: Partial<{
    open: boolean;
    width: number;
    tab: RightRailTabId;
    split: boolean;
    secondaryTab: RightRailTabId;
    maximized: boolean;
    showTerminalTab: boolean;
  showSandboxTab: boolean;
    reservedWidth: number;
    bodies: RightRailTabBodies;
    unloadedTabs: RightRailTabId[];
    onTabReselect: (tab: RightRailTabId) => void;
    onCloseTab: (tab: RightRailTabId) => void;
  }> = {},
) {
  const calls: Calls = { widths: [], tabs: [], secondaryTabs: [], splits: [], maximizes: [], closes: 0 };
  const props = $state({
    open: true,
    width: RIGHT_RAIL_DEFAULT_WIDTH,
    tab: 'artifacts' as RightRailTabId,
    split: false,
    secondaryTab: 'files' as RightRailTabId,
    maximized: false,
    showTerminalTab: true,
    showSandboxTab: true,
    reservedWidth: 0,
    bodies: {} as RightRailTabBodies,
    unloadedTabs: [] as RightRailTabId[],
    ...initial,
    // The owner applies what the frame reports, as the app does.
    onWidthChange: (width: number) => {
      calls.widths.push(width);
      props.width = width;
    },
    onTabChange: (tab: RightRailTabId) => {
      calls.tabs.push(tab);
      props.tab = tab;
    },
    onSplitChange: (split: boolean) => {
      calls.splits.push(split);
      props.split = split;
    },
    onSecondaryTabChange: (tab: RightRailTabId) => {
      calls.secondaryTabs.push(tab);
      props.secondaryTab = tab;
    },
    onMaximizedChange: (maximized: boolean) => {
      calls.maximizes.push(maximized);
      props.maximized = maximized;
    },
    onClose: () => {
      calls.closes += 1;
      props.open = false;
    },
  });
  mounted = mount(RightRailFrame, { target: document.body, props });
  flushSync();
  return { props, calls };
}

const rail = () => document.querySelector<HTMLElement>('[data-right-rail]');
const tabs = () => [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
const tab = (id: RightRailTabId) => {
  const el = document.getElementById(`right-rail-tab-${id}`);
  if (!el) throw new Error(`No tab ${id}.`);
  return el as HTMLButtonElement;
};
const handle = () => {
  const el = document.querySelector<HTMLElement>('[role="separator"]');
  if (!el) throw new Error('The rail has no resize handle.');
  return el;
};
const presetButton = () => {
  const el = document.querySelector<HTMLButtonElement>('[data-preset]');
  if (!el) throw new Error('The rail has no preset button.');
  return el;
};
const shownPanels = () =>
  [...document.querySelectorAll<HTMLElement>('[role="tabpanel"]')].filter(
    (panel) => !panel.classList.contains('hidden'),
  );

function press(target: HTMLElement, key: string) {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  flushSync();
}

function setWindowWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  window.dispatchEvent(new Event('resize'));
  flushSync();
}

/** Let the pending imports settle and the frame render what they brought. */
async function settle() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  await vi.dynamicImportSettled();
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  flushSync();
}

const fixtureCounts = () =>
  ((globalThis as Record<string, unknown>).__railFixture ?? { mounts: 0, unmounts: 0 }) as {
    mounts: number;
    unmounts: number;
  };

beforeEach(() => {
  setWindowWidth(WINDOW_WIDTH);
  delete (globalThis as Record<string, unknown>).__railFixture;
  _resetContextMenuForTest({ desktop: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (mounted) void unmount(mounted);
  mounted = null;
  _resetContextMenuForTest();
  document.body.innerHTML = '';
});

describe('closed rail', () => {
  it('renders nothing and imports no tab body', () => {
    const loader = vi.fn(() => import('../../dev/RightRailBodyFixture.svelte'));
    render({ open: false, bodies: { artifacts: loader, files: loader } });
    expect(rail()).toBeNull();
    expect(document.body.textContent?.trim()).toBe('');
    expect(loader).not.toHaveBeenCalled();
  });

  it('appears when opened and is removed again when closed', () => {
    const { props } = render({ open: false });
    props.open = true;
    flushSync();
    expect(rail()).not.toBeNull();
    props.open = false;
    flushSync();
    expect(rail()).toBeNull();
  });

  it('reports a click on the close button', () => {
    const { calls } = render();
    document.querySelector<HTMLButtonElement>('[data-close]')?.click();
    flushSync();
    expect(calls.closes).toBe(1);
    expect(rail()).toBeNull();
  });
});

describe('material', () => {
  it('is the glass pane with a handle on its left edge', () => {
    render();
    expect(rail()?.querySelector('aside.iris-right-rail')).not.toBeNull();
    expect(handle().classList.contains('iris-resize-handle-left')).toBe(true);
    expect(rail()?.classList.contains('shrink-0')).toBe(true);
  });
});

describe('tab strip', () => {
  it('lists the six tabs with the saved one selected', () => {
    render({ tab: 'terminal' });
    expect(tabs().map((el) => el.getAttribute('aria-label'))).toEqual(
      RIGHT_RAIL_TABS.map((item) => item.label),
    );
    expect(tabs().filter((el) => el.getAttribute('aria-selected') === 'true')).toEqual([
      tab('terminal'),
    ]);
    expect(tab('terminal').tabIndex).toBe(0);
    expect(tab('files').tabIndex).toBe(-1);
  });

  it('has a Sandbox tab without a sandbox only while its setup is open', () => {
    const { props } = render({ tab: 'browser', showSandboxTab: false });
    expect(tab('browser').getAttribute('aria-selected')).toBe('true');
    props.tab = 'files';
    flushSync();
    expect(document.getElementById('right-rail-tab-browser')).toBeNull();
    props.split = true;
    props.secondaryTab = 'browser';
    flushSync();
    expect(document.getElementById('right-rail-pane2-tab-browser')).not.toBeNull();
    props.split = false;
    props.showSandboxTab = true;
    flushSync();
    expect(tab('browser')).not.toBeNull();
  });

  it('switches tab on click and shows that tab alone', () => {
    const { calls } = render();
    expect(shownPanels().map((panel) => panel.id)).toEqual(['right-rail-panel-artifacts']);
    tab('browser').click();
    flushSync();
    expect(calls.tabs).toEqual(['browser']);
    expect(tab('browser').getAttribute('aria-selected')).toBe('true');
    expect(shownPanels().map((panel) => panel.id)).toEqual(['right-rail-panel-browser']);
  });

  it('reports a click on the tab that is already shown as that, not as a change', () => {
    const kept: RightRailTabId[] = [];
    const { calls } = render({ tab: 'files', onTabReselect: (id: RightRailTabId) => kept.push(id) });
    tab('files').click();
    flushSync();
    expect(calls.tabs).toEqual([]);
    expect(kept).toEqual(['files']);
    tab('browser').click();
    flushSync();
    expect(kept).toEqual(['files']);
  });

  it('moves with the arrow keys, Home and End, wrapping at the ends', () => {
    const { calls } = render();
    press(tab('artifacts'), 'ArrowRight');
    press(tab('files'), 'ArrowLeft');
    press(tab('artifacts'), 'ArrowLeft');
    press(tab('environment'), 'ArrowLeft');
    press(tab('agents'), 'Home');
    press(tab('environment'), 'End');
    expect(calls.tabs).toEqual(['files', 'artifacts', 'environment', 'agents', 'environment', 'agents']);
    expect(document.activeElement).toBe(tab('agents'));
  });

  it('shows an empty state for a tab without a body', () => {
    render({ tab: 'files' });
    const empty = document.querySelector('[data-empty-state="files"]');
    expect(empty?.textContent).toContain('Files');
    expect(empty?.textContent).toContain('Not available in this version yet.');
    expect(document.querySelectorAll('[data-empty-state]').length).toBe(1);
  });

  it('shows labels on a wide rail and icons only on a narrow one', () => {
    const { props } = render({ width: RIGHT_RAIL_LABELS_MIN_WIDTH });
    expect(rail()?.dataset.labels).toBe('shown');
    expect(tab('artifacts').textContent?.trim()).toBe('Artifacts');
    expect(tab('artifacts').title).toBe('');
    props.width = RIGHT_RAIL_MIN_WIDTH;
    flushSync();
    expect(rail()?.dataset.labels).toBe('icons');
    expect(tab('artifacts').querySelector('span:not(.invisible)')).toBeNull();
    // The name is still there for a tooltip and for assistive technology.
    expect(tab('artifacts').title).toBe('Artifacts');
    expect(tab('artifacts').getAttribute('aria-label')).toBe('Artifacts');
  });

  it('shows icons only at the default width, where seven labels do not fit', () => {
    render();
    expect(rail()?.dataset.labels).toBe('icons');
  });

  it('names the open tab alone, and only while every tab still fits', () => {
    // Seven tabs of 24 px and a name of 60 px: 204 px with the icon's own tab counted once.
    let room = 204;
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => room);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.tagName === 'SPAN' ? 60 : 24;
    });
    const named = () =>
      tabs()
        .filter((el) => el.querySelector('span:not(.invisible)'))
        .map((el) => el.textContent?.trim());

    const { props } = render({ tab: 'environment' });
    expect(named()).toEqual(['Environment']);
    expect(tab('environment').title).toBe('');
    expect(tab('files').title).toBe('Files');
    props.tab = 'files';
    flushSync();
    expect(named()).toEqual(['Files']);

    room = 203;
    props.tab = 'environment';
    flushSync();
    expect(named()).toEqual([]);
    expect(tab('environment').title).toBe('Environment');
  });
});

describe('width', () => {
  it('shows the saved width', () => {
    render({ width: 640 });
    expect(rail()?.style.width).toBe('640px');
    expect(handle().getAttribute('aria-valuenow')).toBe('640');
  });

  it('clamps the width shown to the window without rewriting the saved one', () => {
    const { calls } = render({ width: 780, reservedWidth: 320 });
    expect(rail()?.style.width).toBe('780px');
    setWindowWidth(1200);
    expect(rail()?.style.width).toBe('400px');
    expect(handle().getAttribute('aria-valuemax')).toBe('400');
    expect(calls.widths).toEqual([]);
    setWindowWidth(WINDOW_WIDTH);
    expect(rail()?.style.width).toBe('780px');
  });

  it('fits a saved width around sidebar changes without rewriting it', () => {
    setWindowWidth(2560);
    const { calls, props } = render({ width: 2272, reservedWidth: 320 });
    expect(rail()?.style.width).toBe('1760px');
    props.reservedWidth = 460;
    flushSync();
    expect(rail()?.style.width).toBe('1620px');
    props.reservedWidth = 0;
    flushSync();
    expect(rail()?.style.width).toBe('2080px');
    expect(calls.widths).toEqual([]);
  });

  it('resizes from the keyboard: left is wider, because the handle is on the left edge', () => {
    const { calls } = render();
    press(handle(), 'ArrowLeft');
    expect(calls.widths).toEqual([RIGHT_RAIL_DEFAULT_WIDTH + RIGHT_RAIL_KEYBOARD_STEP]);
    press(handle(), 'ArrowRight');
    press(handle(), 'Home');
    press(handle(), 'End');
    press(handle(), 'Enter');
    expect(calls.widths).toEqual([
      RIGHT_RAIL_DEFAULT_WIDTH + RIGHT_RAIL_KEYBOARD_STEP,
      RIGHT_RAIL_DEFAULT_WIDTH,
      RIGHT_RAIL_MIN_WIDTH,
      WINDOW_WIDTH - 480,
      RIGHT_RAIL_DEFAULT_WIDTH,
    ]);
  });

  it('does not go below the minimum or report a width that did not change', () => {
    const { calls } = render({ width: RIGHT_RAIL_MIN_WIDTH });
    press(handle(), 'ArrowRight');
    press(handle(), 'Home');
    expect(calls.widths).toEqual([]);
  });

  it('returns to the default width on a double-click of the handle', () => {
    const { calls } = render({ width: 700 });
    handle().dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    flushSync();
    expect(calls.widths).toEqual([RIGHT_RAIL_DEFAULT_WIDTH]);
  });

  it('drags from the left edge and saves once, on release', () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    setWindowWidth(2560);
    const { calls } = render({ reservedWidth: 320 });
    handle().setPointerCapture = vi.fn();
    const pointer = (type: string, clientX: number) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 });
      Object.defineProperty(event, 'pointerId', { value: 1 });
      handle().dispatchEvent(event);
      flushSync();
    };
    pointer('pointerdown', 2140);
    pointer('pointermove', 900);
    pointer('pointermove', 220);
    // One frame applies the latest position; nothing is saved while the drag runs.
    expect(frames.length).toBe(1);
    frames[0](0);
    flushSync();
    expect(rail()?.style.width).toBe('1760px');
    expect(handle().classList.contains('iris-resize-handle-active')).toBe(true);
    expect(calls.widths).toEqual([]);
    pointer('pointerup', 220);
    expect(calls.widths).toEqual([1760]);
    expect(handle().classList.contains('iris-resize-handle-active')).toBe(false);
    press(handle(), 'Enter');
    expect(rail()?.style.width).toBe('420px');
    expect(document.body.style.cursor).toBe('');
  });
});

describe('narrow window', () => {
  it('covers the workspace instead of taking a width, with no handle and no preset', () => {
    setWindowWidth(600);
    render();
    expect(rail()?.dataset.rightRail).toBe('overlay');
    expect(rail()?.classList.contains('absolute')).toBe(true);
    expect(rail()?.style.width).toBe('');
    expect(document.querySelector('[role="separator"]')).toBeNull();
    expect(document.querySelector('[data-preset]')).toBeNull();
    expect(document.querySelector('[data-close]')).not.toBeNull();
    expect(tabs().length).toBe(RIGHT_RAIL_TABS.length);
    // Wide enough for the labels, which follow the window here.
    expect(rail()?.dataset.labels).toBe('shown');
  });

  it('covers the workspace in a window too short for three panes: a phone on its side', () => {
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 390 });
    setWindowWidth(844);
    try {
      render();
      expect(rail()?.dataset.rightRail).toBe('overlay');
    } finally {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 768 });
    }
  });

  it('keeps the name of every tab on a phone, where the strip scrolls', () => {
    setWindowWidth(390);
    render();
    expect(rail()?.dataset.labels).toBe('shown');
  });

  it('docks again, at the saved width, when the window grows', () => {
    setWindowWidth(600);
    const { calls } = render({ width: 520 });
    setWindowWidth(WINDOW_WIDTH);
    expect(rail()?.dataset.rightRail).toBe('docked');
    expect(rail()?.style.width).toBe('520px');
    expect(handle()).not.toBeNull();
    expect(calls.widths).toEqual([]);
  });
});

describe('width presets', () => {
  it('switches to Wide, half the window, and back to Normal', () => {
    const { calls } = render();
    expect(presetButton().dataset.preset).toBe('wide');
    presetButton().click();
    flushSync();
    expect(calls.widths).toEqual([WINDOW_WIDTH / 2]);
    expect(rail()?.style.width).toBe('800px');
    expect(presetButton().dataset.preset).toBe('normal');
    presetButton().click();
    flushSync();
    expect(calls.widths).toEqual([WINDOW_WIDTH / 2, RIGHT_RAIL_DEFAULT_WIDTH]);
    expect(presetButton().dataset.preset).toBe('wide');
  });

  it('keeps Wide within the space beside the sidebar and chat', () => {
    setWindowWidth(1400);
    const { calls } = render({ reservedWidth: 320 });
    presetButton().click();
    flushSync();
    expect(calls.widths).toEqual([600]);
    expect(presetButton().dataset.preset).toBe('normal');
  });
});

describe('tab bodies', () => {
  const fixture = () => import('../../dev/RightRailBodyFixture.svelte');

  it('imports a body the first time its tab is shown, and not before', async () => {
    const loader = vi.fn(fixture);
    const { props } = render({ bodies: { files: loader } });
    await settle();
    expect(loader).not.toHaveBeenCalled();
    expect(document.querySelector('[data-fixture-body]')).toBeNull();

    props.tab = 'files';
    flushSync();
    expect(loader).toHaveBeenCalledTimes(1);
    await settle();
    const body = document.querySelector<HTMLElement>('[data-fixture-body]');
    expect(body?.dataset.active).toBe('true');
    expect(document.querySelector('[data-empty-state]')).toBeNull();
  });

  it('keeps a body mounted while another tab is shown, and imports it once', async () => {
    const loader = vi.fn(fixture);
    const { props } = render({ tab: 'files', bodies: { files: loader } });
    await settle();
    props.tab = 'changes';
    flushSync();
    const body = document.querySelector<HTMLElement>('[data-fixture-body]');
    expect(body?.dataset.active).toBe('false');
    expect(body?.closest('[role="tabpanel"]')?.classList.contains('hidden')).toBe(true);
    props.tab = 'files';
    flushSync();
    await settle();
    expect(loader).toHaveBeenCalledTimes(1);
    expect(fixtureCounts()).toEqual({ mounts: 1, unmounts: 0 });
  });

  it('unmounts every body when the rail closes and mounts only the shown one on reopening', async () => {
    const loader = vi.fn(fixture);
    const { props } = render({ tab: 'files', bodies: { files: loader, terminal: loader } });
    await settle();
    props.tab = 'terminal';
    flushSync();
    await settle();
    expect(fixtureCounts().mounts).toBe(2);

    props.open = false;
    flushSync();
    expect(document.querySelector('[data-fixture-body]')).toBeNull();
    expect(fixtureCounts().unmounts).toBe(2);

    props.open = true;
    flushSync();
    await settle();
    expect(document.querySelectorAll('[data-fixture-body]').length).toBe(1);
    expect(fixtureCounts().mounts).toBe(3);
  });

  it('unmounts a body listed in unloadedTabs as soon as its tab is not the one shown', async () => {
    const loader = vi.fn(fixture);
    const { props } = render({
      tab: 'browser',
      bodies: { browser: loader },
      unloadedTabs: ['browser'],
    });
    await settle();
    // Shown, it is mounted whatever the list says.
    expect(document.querySelectorAll('[data-fixture-body]').length).toBe(1);

    props.tab = 'files';
    flushSync();
    expect(document.querySelector('[data-fixture-body]')).toBeNull();
    expect(fixtureCounts()).toEqual({ mounts: 1, unmounts: 1 });
  });

  it('unmounts a hidden body when its tab is added to unloadedTabs', async () => {
    const loader = vi.fn(fixture);
    const { props } = render({ tab: 'browser', bodies: { browser: loader, files: loader } });
    await settle();
    props.tab = 'files';
    flushSync();
    await settle();
    expect(document.querySelectorAll('[data-fixture-body]').length).toBe(2);

    props.unloadedTabs = ['browser'];
    flushSync();
    expect(document.querySelectorAll('[data-fixture-body]').length).toBe(1);
    expect(fixtureCounts()).toEqual({ mounts: 2, unmounts: 1 });
  });

  it('offers another try when a body fails to load', async () => {
    let attempts = 0;
    const loader = vi.fn(() => {
      attempts += 1;
      return attempts === 1 ? Promise.reject(new Error('offline')) : fixture();
    });
    render({ tab: 'browser', bodies: { browser: loader } });
    await settle();
    const empty = document.querySelector('[data-empty-state="browser"]');
    expect(empty?.textContent).toContain('This tab could not be loaded.');
    empty?.querySelector('button')?.click();
    flushSync();
    await settle();
    expect(loader).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[data-fixture-body]')).not.toBeNull();
  });
});

describe('right-click on a tab', () => {
  const fixture = () => import('../../dev/RightRailBodyFixture.svelte');

  it('offers Reload, the tab\'s own items and closing the rail on the tab in view', async () => {
    const reload = vi.fn();
    const openWindow = vi.fn();
    const undo = provideRailTabActions('browser', () => ({
      reload: { run: reload },
      extra: [{ id: 'open-window', label: 'Open in dedicated window', run: openWindow }],
    }));
    try {
      const { calls } = render({ tab: 'browser', bodies: { browser: fixture } });
      await settle();
      const event = rightClick(tab('browser'));
      expect(event.defaultPrevented).toBe(true);
      expect(shownMenu()!.getAttribute('aria-label')).toBe('Sandbox tab');
      expect(menuLabels()).toEqual(['Reload', 'Open in dedicated window', '—', 'Close workspace rail']);
      chooseMenuItem('reload');
      expect(reload).toHaveBeenCalledTimes(1);

      rightClick(tab('browser'));
      chooseMenuItem('open-window');
      expect(openWindow).toHaveBeenCalledTimes(1);

      rightClick(tab('browser'));
      chooseMenuItem('close-rail');
      expect(calls.closes).toBe(1);
    } finally {
      undo();
    }
  });

  it('closes a tab left open behind the one in view, and keeps the rail and the shown tab', async () => {
    const closed: RightRailTabId[] = [];
    const { props, calls } = render({
      tab: 'files',
      bodies: { files: fixture, terminal: fixture },
      onCloseTab: (id: RightRailTabId) => closed.push(id),
    });
    await settle();
    props.tab = 'terminal';
    flushSync();
    await settle();
    expect(fixtureCounts()).toEqual({ mounts: 2, unmounts: 0 });

    rightClick(tab('files'));
    expect(menuLabels()).toEqual(['Close tab']);
    chooseMenuItem('close-tab');
    await settle();
    expect(fixtureCounts()).toEqual({ mounts: 2, unmounts: 1 });
    expect(calls.closes).toBe(0);
    expect(closed).toEqual(['files']);
    expect(props.tab).toBe('terminal');
    expect(shownPanels()).toHaveLength(1);

    // It starts afresh when it is shown again.
    tab('files').click();
    flushSync();
    await settle();
    expect(fixtureCounts()).toEqual({ mounts: 3, unmounts: 1 });
  });

  it('shows no menu of its own on a tab that was never opened', async () => {
    render({ tab: 'files', bodies: { files: fixture, terminal: fixture } });
    await settle();
    rightClick(tab('terminal'));
    expect(shownMenu()).toBeNull();
  });

  it('has no Reload on a tab with nothing to reload', async () => {
    render({ tab: 'terminal', bodies: { terminal: fixture } });
    await settle();
    rightClick(tab('terminal'));
    expect(menuLabels()).toEqual(['Close workspace rail']);
  });
});

describe('split panes and maximize', () => {
  const fixture = () => import('../../dev/RightRailBodyFixture.svelte');
  const splitButton = () => document.querySelector<HTMLButtonElement>('[data-split-toggle]')!;
  const maximizeButton = () => document.querySelector<HTMLButtonElement>('[data-maximize-toggle]')!;
  const panes = () => [...document.querySelectorAll<HTMLElement>('[data-rail-pane]')];

  it('splits into at most 2 independent panes, switches each independently, and unsplits cleanly', () => {
    const { calls } = render({ tab: 'artifacts', secondaryTab: 'files' });
    expect(panes()).toHaveLength(1);
    expect(rail()?.dataset.panes).toBe('1');
    expect(splitButton().getAttribute('aria-pressed')).toBe('false');

    // Click Split -> 2 panes
    splitButton().click();
    flushSync();
    expect(calls.splits).toEqual([true]);
    expect(panes()).toHaveLength(2);
    expect(rail()?.dataset.panes).toBe('2');
    expect(rail()?.dataset.split).toBe('true');
    expect(splitButton().getAttribute('aria-pressed')).toBe('true');
    expect(shownPanels().map((p) => p.id)).toEqual([
      'right-rail-panel-artifacts',
      'right-rail-pane2-panel-files',
    ]);

    // Switch secondary pane independently without affecting primary pane
    const pane2Terminal = document.getElementById('right-rail-pane2-tab-terminal') as HTMLButtonElement;
    pane2Terminal.click();
    flushSync();
    expect(calls.secondaryTabs).toEqual(['terminal']);
    expect(calls.tabs).toEqual([]);
    expect(shownPanels().map((p) => p.id)).toEqual([
      'right-rail-panel-artifacts',
      'right-rail-pane2-panel-terminal',
    ]);

    // Clicking Split again unsplits back to 1 pane (hard 2-pane cap, never 3)
    splitButton().click();
    flushSync();
    expect(calls.splits).toEqual([true, false]);
    expect(panes()).toHaveLength(1);
    expect(rail()?.dataset.panes).toBe('1');
  });

  it('toggles split with Ctrl+\\ and unmounts secondary bodies when unsplit or closed', async () => {
    const { props, calls } = render({
      tab: 'artifacts',
      secondaryTab: 'files',
      bodies: { artifacts: fixture, files: fixture },
    });
    await settle();
    expect(fixtureCounts()).toEqual({ mounts: 1, unmounts: 0 });

    window.dispatchEvent(new KeyboardEvent('keydown', { key: '\\', ctrlKey: true, bubbles: true, cancelable: true }));
    flushSync();
    await settle();
    expect(calls.splits).toEqual([true]);
    expect(panes()).toHaveLength(2);
    expect(fixtureCounts()).toEqual({ mounts: 2, unmounts: 0 });

    // Unsplitting via Ctrl+\ unmounts the secondary pane body
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '\\', ctrlKey: true, bubbles: true, cancelable: true }));
    flushSync();
    await settle();
    expect(calls.splits).toEqual([true, false]);
    expect(panes()).toHaveLength(1);
    expect(fixtureCounts()).toEqual({ mounts: 2, unmounts: 1 });

    // Closing the rail unmounts everything
    props.open = false;
    flushSync();
    expect(rail()).toBeNull();
    expect(fixtureCounts()).toEqual({ mounts: 2, unmounts: 2 });
  });

  it('closes either split pane from its own header × button without closing the rail', async () => {
    const { props, calls } = render({
      tab: 'artifacts',
      secondaryTab: 'files',
      split: true,
      bodies: { artifacts: fixture, files: fixture, terminal: fixture },
    });
    await settle();
    expect(panes()).toHaveLength(2);
    expect(fixtureCounts()).toEqual({ mounts: 2, unmounts: 0 });

    // Both panes show their own × close button; neither closes the whole rail.
    const closeLeft = () => document.querySelector<HTMLButtonElement>('[data-close-pane="primary"]');
    const closeRight = () => document.querySelector<HTMLButtonElement>('[data-close-pane="secondary"]');
    expect(closeLeft()?.getAttribute('aria-label')).toBe('Close left pane');
    expect(closeRight()?.getAttribute('aria-label')).toBe('Close right pane');
    expect(document.querySelector('[data-close]')).toBeNull();

    // Closing the right pane keeps the left pane mounted and unmounts only the right pane.
    closeRight()!.focus();
    closeRight()!.click();
    flushSync();
    await settle();
    expect(calls.closes).toBe(0);
    expect(calls.splits).toEqual([false]);
    expect(panes()).toHaveLength(1);
    expect(props.tab).toBe('artifacts');
    expect(fixtureCounts()).toEqual({ mounts: 2, unmounts: 1 });
    expect(document.activeElement).toBe(tab('artifacts'));

    // With 1 pane left, the header × returns to closing the whole rail.
    expect(document.querySelector('[data-close-pane]')).toBeNull();
    expect(document.querySelector('[data-close]')?.getAttribute('aria-label')).toBe('Close workspace rail');

    // Re-split, visit a second tab in the left pane, then close the left pane.
    splitButton().click();
    flushSync();
    await settle();
    props.tab = 'terminal';
    flushSync();
    await settle();
    // Primary pane now holds both artifacts and terminal; secondary holds files.
    expect(panes()).toHaveLength(2);
    const keptRightBody = document.querySelector<HTMLElement>('[data-rail-pane="secondary"] [data-fixture-body]');
    expect(keptRightBody).not.toBeNull();
    const { mounts: mountsBefore, unmounts: unmountsBefore } = fixtureCounts();

    closeLeft()!.focus();
    closeLeft()!.click();
    flushSync();
    await settle();
    expect(calls.closes).toBe(0);
    expect(panes()).toHaveLength(1);
    // Secondary pane's tab becomes the single remaining pane, and the closed left pane's tab is remembered.
    expect(props.tab).toBe('files');
    expect(props.secondaryTab).toBe('terminal');
    expect(shownPanels().map((p) => p.id)).toEqual(['right-rail-panel-files']);
    // Both tabs from the closed left pane were unmounted, while the kept right pane's exact
    // mounted instance survived in place without restarting (0 new mounts).
    expect(document.querySelectorAll('[data-fixture-body]')).toHaveLength(1);
    expect(document.querySelector('[data-fixture-body]')).toBe(keptRightBody);
    expect(fixtureCounts()).toEqual({ mounts: mountsBefore, unmounts: unmountsBefore + 2 });
    expect(document.activeElement).toBe(tab('files'));

    // Clicking × on the last remaining pane closes the rail.
    document.querySelector<HTMLButtonElement>('[data-close]')!.click();
    flushSync();
    expect(calls.closes).toBe(1);
    expect(rail()).toBeNull();
  });

  it('keeps the right pane instance alive when closing the left pane while both show the same tab', async () => {
    const { props } = render({
      tab: 'terminal',
      secondaryTab: 'terminal',
      split: true,
      bodies: { terminal: fixture },
    });
    await settle();
    expect(panes()).toHaveLength(2);
    expect(fixtureCounts()).toEqual({ mounts: 2, unmounts: 0 });
    const rightTerminalBody = document.querySelector<HTMLElement>(
      '[data-rail-pane="secondary"] [data-fixture-body]',
    );
    expect(rightTerminalBody).not.toBeNull();

    document.querySelector<HTMLButtonElement>('[data-close-pane="primary"]')!.click();
    flushSync();
    await settle();

    expect(panes()).toHaveLength(1);
    expect(props.tab).toBe('terminal');
    // Only the closed left pane's terminal unmounted; the kept right pane's terminal stayed alive.
    expect(fixtureCounts()).toEqual({ mounts: 2, unmounts: 1 });
    expect(document.querySelector('[data-fixture-body]')).toBe(rightTerminalBody);
  });

  it('offers Close pane in the tab context menu while split', async () => {
    const { props, calls } = render({
      tab: 'artifacts',
      secondaryTab: 'files',
      split: true,
      bodies: { artifacts: fixture, files: fixture },
    });
    await settle();

    rightClick(tab('artifacts'));
    expect(menuLabels()).toEqual(['Close pane', 'Close workspace rail']);
    chooseMenuItem('close-pane');
    flushSync();
    await settle();
    expect(calls.closes).toBe(0);
    expect(panes()).toHaveLength(1);
    expect(props.tab).toBe('files');
  });

  it('maximizes over the chat column and restores cleanly', () => {
    const { calls } = render({ width: 520 });
    expect(rail()?.dataset.maximized).toBeUndefined();
    expect(rail()?.style.width).toBe('520px');
    expect(document.querySelector('[role="separator"]')).not.toBeNull();

    maximizeButton().click();
    flushSync();
    expect(calls.maximizes).toEqual([true]);
    expect(rail()?.dataset.maximized).toBe('true');
    expect(rail()?.classList.contains('flex-1')).toBe(true);
    expect(rail()?.style.width).toBe('');
    expect(document.querySelector('[role="separator"]')).toBeNull();
    expect(maximizeButton().getAttribute('aria-pressed')).toBe('true');

    maximizeButton().click();
    flushSync();
    expect(calls.maximizes).toEqual([true, false]);
    expect(rail()?.dataset.maximized).toBeUndefined();
    expect(rail()?.style.width).toBe('520px');
    expect(document.querySelector('[role="separator"]')).not.toBeNull();
  });

  it('omits the Terminal tab from the strip when showTerminalTab is false and shows a desktop-only note if requested', async () => {
    const terminalLoader = vi.fn(() => import('../../dev/RightRailBodyFixture.svelte'));
    const { props, calls } = render({
      tab: 'files',
      showTerminalTab: false,
      bodies: { terminal: terminalLoader },
    });
    expect(tabs().map((el) => el.getAttribute('aria-label'))).toEqual([
      'Environment',
      'Artifacts',
      'Files',
      'Sandbox',
      'Changes',
      'Agents',
    ]);
    expect(document.getElementById('right-rail-tab-terminal')).toBeNull();

    // Keyboard navigation skips the hidden terminal slot cleanly.
    press(tab('files'), 'ArrowRight');
    expect(calls.tabs).toEqual(['browser']);
    press(tab('browser'), 'ArrowLeft');
    expect(calls.tabs).toEqual(['browser', 'files']);

    // Explicitly requesting 'terminal' shows a clear desktop-only note without importing the terminal body.
    props.tab = 'terminal';
    flushSync();
    await settle();
    expect(terminalLoader).not.toHaveBeenCalled();
    const note = document.querySelector('[data-terminal-desktop-only]');
    expect(note?.textContent).toContain('only available in the native Iris desktop app');
    note?.querySelector<HTMLButtonElement>('button')?.click();
    flushSync();
    expect(props.tab).toBe('files');
  });
});
