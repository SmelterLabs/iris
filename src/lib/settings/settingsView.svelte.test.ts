// @vitest-environment jsdom
/** Settings as a person uses it: the headings, the search box and what a result opens. */
import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SidebarViewMenu from '../components/SidebarViewMenu.svelte';
import SettingsView from './SettingsView.svelte';

const mounted: Record<string, unknown>[] = [];
const onClose = vi.fn();

const ui = {
  theme: 'dusk' as const,
  chatWidth: 'comfortable', chatTextSize: 100, sidebarTextSize: 100, activityDetail: 'compact',
  showMessageTimestamps: true, showMessageUsage: true, density: 'comfortable', groupBy: 'updated',
  orderBy: 'updated', orderDirection: 'desc', projectOrder: [], projectOrderMode: 'recent',
  smartFolders: [], favoriteModels: [], startupAgentId: null, statusBarVisible: true,
  statusBarAccountUsage: false, menuTransparency: 'glass', updateChannel: 'stable',
  autoResumeAfterRestart: true, mutedAlerts: [],
  newSessionDefaults: { hostId: null, agentId: null, projectId: null, autoName: true, namingModel: null },
  agentSettings: { defaultModel: null, fallbackModels: [], agents: [] },
};

function setWindow(width: number, height: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
  window.dispatchEvent(new Event('resize'));
  flushSync();
}

function open(sectionId = 'appearance', overrides: Partial<typeof ui> = {}, extra: Record<string, unknown> = {}) {
  const onUiChange = vi.fn();
  const props = $state({
    sectionId,
    ui: { ...ui, ...overrides },
    app: { appVersion: '1.0.0', buildSha: '', buildDate: '', configPath: '/workspace/config.json' },
    config: { hosts: [], agents: [], projects: [] },
    shortcutLabel: 'Ctrl+,',
    onSectionChange: (id: string) => (props.sectionId = id),
    onUiChange,
    onClose,
    ...extra,
  });
  mounted.push(mount(SettingsView, { target: document.body, props: props as never }));
  flushSync();
  return onUiChange;
}

const box = () => document.querySelector<HTMLInputElement>('[aria-label="Search settings"]')!;
const texts = (selector: string) =>
  [...document.querySelectorAll(selector)].map((el) => el.textContent!.replace(/\s+/g, ' ').trim());
const results = () => texts('[data-settings-result] span:first-child');
const title = () => document.querySelector('h1')!.textContent;
const marked = () => document.querySelector('[data-setting-found]');

function type(value: string) {
  box().focus();
  box().value = value;
  box().dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
}

async function press(key: string) {
  box().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  for (let i = 0; i < 5; i += 1) await tick();
}

const closeOnEscape = (e: KeyboardEvent) => e.key === 'Escape' && onClose();

beforeEach(() => window.addEventListener('keydown', closeOnEscape));
afterEach(async () => {
  window.removeEventListener('keydown', closeOnEscape);
  for (const app of mounted.splice(0)) await unmount(app);
  document.body.innerHTML = '';
  setWindow(1024, 768);
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('Settings view', () => {
  it('lists the pages under four headings with Shortcuts and About at the foot and no saved note', () => {
    open();
    const groups = [...document.querySelectorAll('nav [role="group"]:not([data-settings-nav-footer])')].map((group) => [
      group.firstElementChild!.textContent!.trim(),
      [...group.querySelectorAll('button')].map((b) => b.textContent!.trim()),
    ]);
    expect(groups).toEqual([
      ['Iris', ['Appearance', 'Chat', 'Sidebar', 'Notifications']],
      ['Agents', ['Agents', 'Projects']],
      ['Models', ['Models', 'Providers & accounts']],
      ['Connections', ['Gateways', 'Sandboxes']],
    ]);
    const footer = [...document.querySelectorAll('[data-settings-nav-footer] button')].map((b) =>
      b.textContent!.trim(),
    );
    expect(footer).toEqual(['Shortcuts', 'Updates & about']);
    // Every page item carries an icon, and the misleading "Changes are saved" note is gone.
    expect(document.querySelectorAll('nav [data-settings-icon]').length).toBe(12);
    expect(document.body.textContent).not.toContain('Changes are saved as you make them');
    expect(document.body.textContent).not.toContain('Choose Save after editing a Smart Folder');
    // Status bar description no longer claims context usage.
    const statusBarRow = [...document.querySelectorAll('[data-setting-row]')].find((r) =>
      r.textContent?.includes('Show the status bar'),
    );
    expect(statusBarRow?.textContent).not.toContain('context usage');
  });

  it('opens the page of a setting with Enter and marks the setting', async () => {
    open();
    type('reverse');
    expect(results()).toEqual(['Order']);
    await press('Enter');
    expect(title()).toBe('Sidebar');
    expect(marked()?.textContent).toContain('Order');
    // The results stay, so the next one can be tried.
    expect(results()).toEqual(['Order']);
  });

  it('expands a closed disclosure block when a search result lives inside it', async () => {
    open('chat');
    type('message count');
    expect(results()).toContain('What it shows');
    await press('Enter');
    expect(title()).toBe('Appearance');
    const markedEl = marked();
    expect(markedEl?.textContent).toContain('What it shows');
    const details = markedEl?.closest('details') ?? markedEl?.querySelector('details');
    expect(details).not.toBeNull();
    expect(details!.open).toBe(true);
  });

  it('moves through the results with the arrow keys and opens a shortcut on its page', async () => {
    open();
    type('text size');
    const at = results().findIndex((label) => label.startsWith('Make the text larger'));
    for (let i = 0; i < at; i += 1) await press('ArrowDown');
    expect(box().getAttribute('aria-activedescendant')).toBe(`settings-result-${at}`);
    await press('Enter');
    expect(title()).toBe('Shortcuts');
    expect(marked()?.getAttribute('data-shortcut-id')).toBe('app.textSizeIncrease');
  });

  it('opens a clicked result, and on a narrow window shows the pages again', async () => {
    setWindow(390, 844);
    open('appearance', {}, { pageRequest: 0 });
    type('menu transparency');
    document.querySelector<HTMLElement>('[data-settings-result]')!.click();
    for (let i = 0; i < 5; i += 1) await tick();
    expect(marked()?.textContent).toContain('Menu transparency');
    expect(document.querySelector('[data-settings-list]')).toBeNull();
    document.querySelector<HTMLElement>('[data-settings-back]')!.click();
    flushSync();
    expect(box().value).toBe('');
    expect(document.querySelector('[data-settings-nav="appearance"]')).not.toBeNull();
  });

  it('keeps focus in the search box when a result is clicked', async () => {
    open();
    type('text size');
    const second = document.querySelectorAll<HTMLElement>('[data-settings-result]')[1];
    // A browser focuses the button before its click.
    second.focus();
    second.click();
    for (let i = 0; i < 5; i += 1) await tick();
    expect(document.activeElement).toBe(box());
    await press('ArrowDown');
    expect(box().getAttribute('aria-activedescendant')).toBe('settings-result-2');
    await press('Escape');
    expect(box().value).toBe('');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('stops looking for a setting when another page opens', async () => {
    open();
    type('default project');
    // The agents page shows this setting only inside an agent's Details tab.
    document.querySelector<HTMLElement>('[data-settings-result="setting:agents:Default project"]')!.click();
    for (let i = 0; i < 5; i += 1) await tick();
    expect(title()).toBe('Agents');
    expect(marked()).toBeNull();
    type('');
    document.querySelector<HTMLElement>('[data-settings-nav="chat"]')!.click();
    for (let i = 0; i < 5; i += 1) await tick();
    expect(texts('[role="dialog"]')[0]).toContain('Start in project');
    expect(marked()).toBeNull();
  });

  it('clears the search with the first Esc and closes with the next', async () => {
    open();
    type('nothing like this');
    expect(texts('[role="status"]')).toContain('No setting matches “nothing like this”.');
    await press('Escape');
    expect(box().value).toBe('');
    expect(onClose).not.toHaveBeenCalled();
    await press('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('words for grouping and ordering', () => {
  async function menuWords(orderBy: string) {
    const noop = () => {};
    mounted.push(
      mount(SidebarViewMenu, {
        target: document.body,
        props: {
          groupBy: 'project', orderBy, orderDirection: 'desc', density: 'comfortable',
          showArchived: false, showAutomated: false, customized: false, canFold: false,
          allCollapsed: false, projectOrderMode: 'recent', onViewChange: noop,
          onShowArchivedChange: noop, onShowAutomatedChange: noop, onResetView: noop,
          onFoldAll: noop, onProjectOrderModeChange: noop, onRefresh: noop,
        } as never,
      }),
    );
    flushSync();
    document.querySelector<HTMLElement>('[aria-haspopup="menu"]')!.click();
    await tick();
    const words: Record<string, string[]> = {};
    for (const section of ['grouping', 'ordering', 'projectOrder']) {
      const toggle = document.querySelector<HTMLElement>(`[data-section-toggle="${section}"]`)!;
      toggle.click();
      await tick();
      words[toggle.querySelector('span')!.textContent!] = texts(
        `[data-section="${section}"] [role="menuitemradio"]`,
      );
    }
    return words;
  }

  it.each(['updated', 'title'])('are the same in the menu and in Settings (ordering %s)', async (orderBy) => {
    const menu = await menuWords(orderBy);
    open('sidebar', { orderBy, groupBy: 'project' });
    expect({
      [texts('label[for="settings-group-by"]')[0]]: texts('#settings-group-by option'),
      [texts('label[for="settings-order-by"]')[0]]: texts('#settings-order-by option'),
      'Project order': texts('[role="radiogroup"][aria-label="Project order"] button'),
    }).toEqual(menu);
  });

  it('saves the same direction values as before', () => {
    const onUiChange = open('sidebar');
    const oldest = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Order"] button'),
    ].find((b) => b.textContent?.trim() === 'Oldest first')!;
    expect(oldest).toBeDefined();
    expect(oldest.getAttribute('aria-checked')).toBe('false');
    oldest.click();
    expect(onUiChange).toHaveBeenCalledWith({ orderDirection: 'asc' });
  });
});

describe('Settings on a phone', () => {
  const list = () => document.querySelector('[data-settings-list]');
  const page = () => document.querySelector('[data-settings-page]');
  const status = createRawSnippet(() => ({ render: () => '<div data-status-test>Readings</div>' }));

  it('opens on the list of pages, and on the page itself when one was asked for', () => {
    setWindow(390, 844);
    open('appearance', {}, { pageRequest: 0 });
    expect(list()).not.toBeNull();
    expect(page()).toBeNull();
    document.querySelector<HTMLElement>('[data-settings-nav="sidebar"]')!.click();
    flushSync();
    expect(list()).toBeNull();
    expect(title()).toBe('Sidebar');
  });

  it('goes straight to a page something else in Iris asked for', () => {
    setWindow(390, 844);
    open('about', {}, { pageRequest: 1 });
    expect(list()).toBeNull();
    expect(title()).toBe('Updates & about');
  });

  it('shows the list beside the page on its side, and on a desktop', () => {
    for (const [width, height] of [[844, 390], [1280, 800]]) {
      setWindow(width, height);
      open();
      expect(list()).not.toBeNull();
      expect(page()).not.toBeNull();
      expect(document.querySelector('[data-settings-back]')).toBeNull();
      document.body.innerHTML = '';
    }
  });

  it('has the readings of the status bar as its first page, Shortcuts last, and says there that an update waits', () => {
    setWindow(390, 844);
    open('appearance', {}, { pageRequest: 0, status, updateAvailable: true });
    const navButtons = [...document.querySelectorAll<HTMLElement>('[data-settings-nav]')];
    const first = navButtons[0]!;
    const last = navButtons.at(-1)!;
    expect(first.dataset.settingsNav).toBe('status');
    expect(last.dataset.settingsNav).toBe('shortcuts');
    expect(first.querySelector('[data-settings-update]')).not.toBeNull();
    first.click();
    flushSync();
    expect(document.querySelector('[data-status-test]')?.textContent).toBe('Readings');
  });

  it('has no Status page where the status bar itself is shown', () => {
    open();
    expect(document.querySelector('[data-settings-nav="status"]')).toBeNull();
  });
});
