// @vitest-environment jsdom
/**
 * Integration tests for the five Iris Settings pages (Appearance, Chat, Sidebar,
 * Notifications, Updates & about): Theme cards, status bar 9-item sync with the bar's
 * right-click menu, joined Start with agent, adaptive Sidebar Order, and every moved setting.
 */
import { readAccountUsage, summarizeAccountUsage } from '../accountUsage';
import { previewAccountUsage } from '../preview/fixtures';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_AGENT_SETTINGS } from '../agentModels';
import StatusBar from '../components/StatusBar.svelte';
import { isSeparator, resolveMenu, type MenuItem } from '../contextMenu.svelte';
import { HIDEABLE_STATUS_ITEMS } from '../statusBar';
import type { AgentConfig, HostConfig, NewSessionDefaults, ProjectConfig } from '../types';
import SettingsView from './SettingsView.svelte';
import AppearanceSection from './sections/AppearanceSection.svelte';
import ChatSection from './sections/ChatSection.svelte';
import SidebarSection from './sections/SidebarSection.svelte';
import type { SettingsUiState } from './types';

vi.mock('../ipc', async (importOriginal) => {
  const original = await importOriginal<typeof import('../ipc')>();
  return {
    ...original,
    getModelOptions: vi.fn().mockResolvedValue(null),
    checkAppUpdates: vi.fn().mockResolvedValue(null),
    getDeployStatus: vi.fn().mockResolvedValue({ buildingApp: false, lastError: null }),
    getBrowserLeftovers: vi.fn().mockResolvedValue(null),
  };
});

const HOSTS: HostConfig[] = [
  { id: 'host-local', name: 'Local Gateway', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
  { id: 'host-remote', name: 'Remote Gateway', baseUrl: 'http://10.0.0.2:8642', secretRef: 'iris:host:host-remote' },
  { id: 'host-empty', name: 'Empty Gateway', baseUrl: 'http://10.0.0.3:8642', secretRef: 'iris:host:host-empty' },
];

const AGENTS: AgentConfig[] = [
  { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: null },
  { id: 'agent-beta', hostId: 'host-remote', profile: 'beta', name: 'Beta', color: '#10b981', defaultProject: null },
];

const PROJECTS: ProjectConfig[] = [
  { id: 'demo-app', name: 'Demo App', path: '/workspace/demo-app' },
];

const BASE_DEFAULTS: NewSessionDefaults = {
  hostId: null,
  agentId: null,
  projectId: null,
  autoName: true,
  namingModel: null,
};

function makeUi(overrides: Partial<SettingsUiState> = {}): SettingsUiState {
  return {
    theme: 'dusk',
    chatWidth: 'comfortable',
    chatTextSize: 100,
    sidebarTextSize: 100,
    appTextSize: 100,
    activityDetail: 'compact',
    showMessageTimestamps: true,
    showMessageUsage: true,
    density: 'comfortable',
    groupBy: 'updated',
    orderBy: 'updated',
    orderDirection: 'desc',
    projectOrder: [],
    projectOrderMode: 'recent',
    smartFolders: [],
    favoriteModels: [],
    newSessionDefaults: { ...BASE_DEFAULTS },
    showNewChatIdeas: true,
    startupAgentId: null,
    agentSettings: EMPTY_AGENT_SETTINGS,
    statusBarVisible: true,
    statusBarHiddenItems: [],
    menuTransparency: 'glass',
    updateChannel: 'stable',
    autoResumeAfterRestart: true,
    mutedAlerts: [],
    ...overrides,
  };
}

const APP = {
  appVersion: '1.0.0',
  buildSha: 'abc1234',
  buildDate: '2026-12-20',
  configPath: '/workspace/config.json',
};

const mounted: Array<ReturnType<typeof mount>> = [];

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
});

afterEach(async () => {
  while (mounted.length > 0) await unmount(mounted.pop()!);
  document.body.innerHTML = '';
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('Appearance theme cards and per-device note', () => {
  it('chooses theme from picture cards with mouse and keyboard and states per-device scope once', () => {
    const onUiChange = vi.fn();
    const props = $state({
      sectionId: 'appearance',
      ui: makeUi({ theme: 'dusk' }),
      app: APP,
      config: { hosts: HOSTS, agents: AGENTS, projects: PROJECTS },
      shortcutLabel: 'Ctrl+,',
      onSectionChange: (id: string) => (props.sectionId = id),
      onUiChange: (patch: Partial<SettingsUiState>) => {
        onUiChange(patch);
        props.ui = { ...props.ui, ...patch };
      },
      onClose: vi.fn(),
    });
    mounted.push(mount(SettingsView, { target: document.body, props }));
    flushSync();

    // Per-device scope is stated once under the Appearance title, not repeated on Theme.
    expect(document.querySelector('header p')?.textContent).toBe('How Iris looks on this device.');
    expect(document.body.textContent).not.toContain('Each device keeps its own choice');

    // App text size sits beside Chat and Sidebar text size and uses the same step/reset controls.
    const appGroup = document.querySelector<HTMLElement>('[role="group"][aria-label="App text size"]');
    expect(appGroup).not.toBeNull();
    expect(appGroup?.querySelector('output')?.textContent?.trim()).toBe('100%');
    appGroup?.querySelector<HTMLButtonElement>('button[aria-label="Larger"]')?.click();
    flushSync();
    expect(onUiChange).toHaveBeenCalledWith({ appTextSize: 110 });
    expect(props.ui.appTextSize).toBe(110);
    expect(props.ui.chatTextSize).toBe(100);
    expect(props.ui.sidebarTextSize).toBe(100);
    const resetBtn = Array.from(appGroup?.querySelectorAll('button') ?? []).find(
      (b) => b.textContent?.trim() === 'Reset',
    );
    resetBtn?.click();
    flushSync();
    expect(onUiChange).toHaveBeenCalledWith({ appTextSize: 100 });
    expect(props.ui.appTextSize).toBe(100);

    const group = document.querySelector<HTMLElement>('[data-theme-picker][role="radiogroup"]')!;
    const cards = [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(cards.map((c) => c.dataset.themeChoice)).toEqual(['system', 'dusk', 'morning']);
    expect(cards[1].getAttribute('aria-checked')).toBe('true');

    // Keyboard navigation moves selection and focus.
    cards[1].focus();
    group.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    flushSync();
    expect(onUiChange).toHaveBeenLastCalledWith({ theme: 'morning' });
    expect(cards[2].getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(cards[2]);

    group.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    flushSync();
    expect(onUiChange).toHaveBeenLastCalledWith({ theme: 'system' });
    expect(cards[0].getAttribute('aria-checked')).toBe('true');

    // Notifications page also states per-device scope once under the title.
    props.sectionId = 'notifications';
    flushSync();
    expect(document.querySelector('header p')?.textContent).toBe('Alerts on this device.');
  });
});

describe('Status bar settings and right-click menu share one saved state', () => {
  it('stays in sync across all items when toggled from either Settings or the status bar menu', () => {
    const shared = $state({
      ui: makeUi({ statusBarHiddenItems: ['account-usage'] }),
    });

    const settingsHost = document.createElement('div');
    const barHost = document.createElement('div');
    document.body.append(settingsHost, barHost);

    mounted.push(
      mount(AppearanceSection, {
        target: settingsHost,
        props: {
          get ui() {
            return shared.ui;
          },
          app: APP,
          config: { hosts: HOSTS, agents: AGENTS, projects: PROJECTS },
          onUiChange: (patch: Partial<SettingsUiState>) => {
            shared.ui = { ...shared.ui, ...patch };
          },
        },
      }),
      mount(StatusBar, {
        target: barHost,
        props: {
          density: 'comfortable' as const,
          sessionActive: true,
          metrics: null,
          lastUsage: null,
          sessionModel: null,
          liveRate: null,
          lastRate: null,
          streaming: false,
          messageCount: 12,
          appVersion: '1.0.0',
          buildSha: 'abc1234',
          buildDate: '2026-12-20',
          deployStatus: null,
          deployCheckedAtMs: null,
          onOpenUpdate: () => {},
          get hiddenItems() {
            return shared.ui.statusBarHiddenItems ?? [];
          },
          onHiddenItemsChange: (next: string[]) => {
            shared.ui = { ...shared.ui, statusBarHiddenItems: next };
          },
          accountUsage: summarizeAccountUsage(readAccountUsage(previewAccountUsage(), [], Date.now())),
        },
      }),
    );
    flushSync();

    const disclosure = settingsHost.querySelector<HTMLDetailsElement>('[data-status-bar-items]')!;
    expect(disclosure.open).toBe(false);
    expect(settingsHost.querySelector('[data-status-bar-count]')?.textContent?.trim()).toBe('9 of 10 on');
    disclosure.open = true;
    flushSync();

    const itemSwitch = (title: string) =>
      settingsHost.querySelector<HTMLButtonElement>(`[data-status-bar-items] [role="switch"][aria-label="${title}"]`)!;

    for (const item of HIDEABLE_STATUS_ITEMS) {
      expect(itemSwitch(item.title), item.title).not.toBeNull();
    }
    expect(itemSwitch('Account usage').getAttribute('aria-checked')).toBe('false');
    expect(itemSwitch('Message count').getAttribute('aria-checked')).toBe('true');

    // Open the right-click menu on the StatusBar and verify every item agrees with Settings.
    const openBarMenu = () => {
      const footer = barHost.querySelector<HTMLElement>('footer')!;
      const resolved = resolveMenu(footer, { x: 20, y: 20, viaKeyboard: false });
      expect(resolved).not.toBeNull();
      return resolved!.items.filter((entry): entry is MenuItem => !isSeparator(entry));
    };

    let menu = openBarMenu();
    expect(menu.find((m) => m.id === 'toggle-account-usage')?.label).toBe('Show account usage');
    expect(menu.find((m) => m.id === 'toggle-messages')?.label).toBe('Hide message count');

    // Turn Account usage ON from Settings -> StatusBar renders the strip and menu flips to Hide.
    itemSwitch('Account usage').click();
    flushSync();
    expect(shared.ui.statusBarHiddenItems).toEqual([]);
    expect(barHost.querySelector('[data-account-usage-strip]')).not.toBeNull();
    expect(settingsHost.querySelector('[data-status-bar-count]')?.textContent?.trim()).toBe('10 of 10 on');
    menu = openBarMenu();
    expect(menu.find((m) => m.id === 'toggle-account-usage')?.label).toBe('Hide account usage');

    // Hide Message count from the right-click menu -> Settings switch updates to Off.
    void menu.find((m) => m.id === 'toggle-messages')!.run!();
    flushSync();
    expect(shared.ui.statusBarHiddenItems).toEqual(['messages']);
    expect(itemSwitch('Message count').getAttribute('aria-checked')).toBe('false');
    expect(settingsHost.querySelector('[data-status-bar-count]')?.textContent?.trim()).toBe('9 of 10 on');

    // Hide Account usage from the right-click menu -> Settings switch updates to Off.
    menu = openBarMenu();
    void menu.find((m) => m.id === 'toggle-account-usage')!.run!();
    flushSync();
    expect(shared.ui.statusBarHiddenItems).toEqual(['messages', 'account-usage']);
    expect(itemSwitch('Account usage').getAttribute('aria-checked')).toBe('false');
    expect(settingsHost.querySelector('[data-status-bar-count]')?.textContent?.trim()).toBe('8 of 10 on');
  });
});

describe('Chat page settings and joined Start with agent', () => {
  function mountChat(uiOverrides: Partial<SettingsUiState> = {}) {
    const onUiChange = vi.fn();
    const props = $state({
      ui: makeUi(uiOverrides),
      config: { hosts: HOSTS, agents: AGENTS, projects: PROJECTS },
      onUiChange: (patch: Partial<SettingsUiState>) => {
        onUiChange(patch);
        props.ui = { ...props.ui, ...patch };
      },
    });
    mounted.push(mount(ChatSection, { target: document.body, props }));
    flushSync();
    return { props, onUiChange };
  }

  it('saves every moved reading, naming and restart setting on Chat', () => {
    const { onUiChange } = mountChat();

    // Agent activity uses Folded / Open / Hidden while saving compact / expanded / hidden.
    const activityButtons = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Agent activity"] button'),
    ];
    expect(activityButtons.map((b) => b.textContent?.trim())).toEqual(['Folded', 'Open', 'Hidden']);
    activityButtons[1].click();
    flushSync();
    expect(onUiChange).toHaveBeenLastCalledWith({ activityDetail: 'expanded' });

    // Message times & Token count on replies & Show ideas & Name sessions for me & Continue interrupted sessions.
    document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Message times"]')!.click();
    expect(onUiChange).toHaveBeenLastCalledWith({ showMessageTimestamps: false });

    document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Token count on replies"]')!.click();
    expect(onUiChange).toHaveBeenLastCalledWith({ showMessageUsage: false });

    document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Show ideas"]')!.click();
    expect(onUiChange).toHaveBeenLastCalledWith({ showNewChatIdeas: false });

    document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Name sessions for me"]')!.click();
    expect(onUiChange).toHaveBeenLastCalledWith({
      newSessionDefaults: expect.objectContaining({ autoName: false }),
    });

    const resume = document.querySelector<HTMLButtonElement>(
      '[role="switch"][aria-label="Continue interrupted sessions"]',
    )!;
    expect(resume.getAttribute('aria-checked')).toBe('true');
    resume.click();
    flushSync();
    expect(onUiChange).toHaveBeenLastCalledWith({ autoResumeAfterRestart: false });
    resume.click();
    flushSync();
    expect(onUiChange).toHaveBeenLastCalledWith({ autoResumeAfterRestart: true });
  });

  it('reads and writes every Start with agent combination including empty host and removed items', async () => {
    const { props, onUiChange } = mountChat({
      newSessionDefaults: { ...BASE_DEFAULTS, hostId: 'host-empty', agentId: null },
    });
    const select = () => document.querySelector<HTMLSelectElement>('#settings-start-with-agent')!;

    // Empty gateway reads back cleanly and explains it has no agents yet.
    expect(select().value).toBe('host:host-empty');
    expect(document.body.textContent).toContain('Empty Gateway has no agents yet');

    // Picking a specific agent writes both hostId and agentId.
    select().value = 'agent:agent-beta';
    select().dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    expect(onUiChange).toHaveBeenLastCalledWith({
      newSessionDefaults: expect.objectContaining({ hostId: 'host-remote', agentId: 'agent-beta' }),
    });

    // Picking a gateway's first agent writes hostId and clears agentId.
    select().value = 'host:host-local';
    select().dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    expect(onUiChange).toHaveBeenLastCalledWith({
      newSessionDefaults: expect.objectContaining({ hostId: 'host-local', agentId: null }),
    });

    // Picking Same as the open session clears both.
    select().value = '';
    select().dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    expect(onUiChange).toHaveBeenLastCalledWith({
      newSessionDefaults: expect.objectContaining({ hostId: null, agentId: null }),
    });

    // Removed agent with fallback gateway shows warning and Clear resets both.
    props.ui = makeUi({
      newSessionDefaults: { ...BASE_DEFAULTS, hostId: 'host-remote', agentId: 'agent-gone' },
    });
    flushSync();
    expect(select().value).toBe('missing-agent:agent-gone');
    expect(document.body.textContent).toContain('No longer available');
    expect(document.body.textContent).toContain('first agent of Remote Gateway instead');
    const clearBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Clear',
    )!;
    clearBtn.click();
    await tick();
    expect(onUiChange).toHaveBeenLastCalledWith({
      newSessionDefaults: expect.objectContaining({ hostId: null, agentId: null }),
    });

    // Removed gateway shows warning and Clear resets both.
    props.ui = makeUi({
      newSessionDefaults: { ...BASE_DEFAULTS, hostId: 'host-gone', agentId: null },
    });
    flushSync();
    expect(select().value).toBe('missing-host:host-gone');
    expect(document.body.textContent).toContain('The gateway “host-gone” was removed.');
  });
});

describe('Sidebar page adaptive Order and moved settings', () => {
  it('updates Order wording for each Ordering choice and saves density and startup agent', () => {
    const onUiChange = vi.fn();
    const props = $state({
      ui: makeUi({ orderBy: 'updated', orderDirection: 'desc', density: 'comfortable' }),
      app: APP,
      config: { hosts: HOSTS, agents: AGENTS, projects: PROJECTS },
      onUiChange: (patch: Partial<SettingsUiState>) => {
        onUiChange(patch);
        props.ui = { ...props.ui, ...patch };
      },
    });
    mounted.push(mount(SidebarSection, { target: document.body, props }));
    flushSync();

    const orderLabels = () =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Order"] button')].map(
        (b) => b.textContent?.trim(),
      );

    expect(orderLabels()).toEqual(['Newest first', 'Oldest first']);

    // Switching Ordering to Name changes Order labels to A to Z / Z to A.
    props.ui = { ...props.ui, orderBy: 'title' };
    flushSync();
    expect(orderLabels()).toEqual(['A to Z', 'Z to A']);
    document.querySelectorAll<HTMLButtonElement>('[role="radiogroup"][aria-label="Order"] button')[0].click();
    expect(onUiChange).toHaveBeenLastCalledWith({ orderDirection: 'asc' });

    // Switching Ordering to Status changes Order labels to Urgent first / Least urgent.
    props.ui = { ...props.ui, orderBy: 'status' };
    flushSync();
    expect(orderLabels()).toEqual(['Urgent first', 'Least urgent']);

    // Session list density saves cleanly from Sidebar.
    const compactBtn = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[role="radiogroup"][aria-label="Session list density"] button',
      ),
    ].find((b) => b.textContent?.trim() === 'Compact')!;
    compactBtn.click();
    expect(onUiChange).toHaveBeenLastCalledWith({ density: 'compact' });
  });
});
