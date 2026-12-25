// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import type { UpdateCheckResult } from '../../types';
import type { SettingsAppInfo, SettingsConfigInfo, SettingsUiState } from '../types';

const ipc = vi.hoisted(() => ({
  checkAppUpdates: vi.fn(),
  getDeployStatus: vi.fn(),
  openConfigFolder: vi.fn(),
  applyAppUpdate: vi.fn(),
  getBrowserLeftovers: vi.fn(),
  deleteBrowserLeftovers: vi.fn(),
}));
const confirm = vi.hoisted(() => vi.fn());

vi.mock('../../ipc', () => ipc);
vi.mock('../../confirmDialog.svelte', () => ({ confirmDialog: confirm }));

import AboutSection from './AboutSection.svelte';

const UPDATE_AVAILABLE: UpdateCheckResult = {
  channel: 'stable',
  currentVersion: '0.3.0',
  currentSha: 'abc1234',
  latestVersion: 'v0.4.0',
  latestSha: 'def5678',
  latestDate: '2026-12-12T00:00:00Z',
  commitsBehind: 2,
  updateAvailable: true,
  canApplyInApp: true,
  mode: 'installer',
  releaseUrl: 'https://example.invalid/releases/v0.4.0',
  assetName: null,
  assetUrl: null,
  repoAvailable: false,
  gatewayRestartNeeded: false,
  pluginChanged: false,
  summary: 'Update available: v0.4.0',
  checkedAtSecs: 1700000000,
};

const UI: SettingsUiState = {
  chatWidth: 'wide',
  chatTextSize: 100,
  sidebarTextSize: 100,
  activityDetail: 'compact',
  showMessageTimestamps: false,
  showMessageUsage: true,
  density: 'comfortable',
  groupBy: 'updated',
  orderBy: 'updated',
  orderDirection: 'desc',
  projectOrder: [],
  projectOrderMode: 'recent',
  smartFolders: [],
  favoriteModels: [],
  newSessionDefaults: {
    hostId: null,
    agentId: null,
    projectId: null,
    autoName: true,
    namingModel: null,
  },
  startupAgentId: null,
  showNewChatIdeas: true,
  agentSettings: { global: { defaultModel: null, fallbackModels: [] }, agents: [] },
  statusBarVisible: true,
  statusBarAccountUsage: false,
  menuTransparency: 'glass',
  theme: 'dusk',
  updateChannel: 'stable',
  autoResumeAfterRestart: true,
  mutedAlerts: [],
};

const APP: SettingsAppInfo = {
  appVersion: '0.3.0',
  buildSha: 'abc1234',
  buildDate: '2026-12-12',
  configPath: '/config/iris/config.json',
};

const CONFIG: SettingsConfigInfo = { hosts: [], agents: [], projects: [] };

const mounted: Array<ReturnType<typeof mount>> = [];

async function settle() {
  flushSync();
  await tick();
  await new Promise((r) => setTimeout(r, 0));
  flushSync();
  await tick();
}

beforeEach(() => {
  ipc.checkAppUpdates.mockReset().mockResolvedValue(UPDATE_AVAILABLE);
  ipc.getDeployStatus.mockReset().mockResolvedValue({ buildingApp: false, lastError: null });
  ipc.openConfigFolder.mockReset().mockResolvedValue(undefined);
  ipc.applyAppUpdate.mockReset();
  ipc.getBrowserLeftovers.mockReset().mockResolvedValue(null);
  ipc.deleteBrowserLeftovers.mockReset().mockResolvedValue(undefined);
  confirm.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  while (mounted.length > 0) unmount(mounted.pop()!);
  document.body.innerHTML = '';
});

async function mountAbout(app: SettingsAppInfo, uiOverrides: Partial<SettingsUiState> = {}) {
  const onOpenUpdate = vi.fn();
  const onUiChange = vi.fn();
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(
    mount(AboutSection, {
      target,
      props: { ui: { ...UI, ...uiOverrides }, app, config: CONFIG, onUiChange, onOpenUpdate },
    }),
  );
  await settle();
  return { target, onOpenUpdate, onUiChange };
}

describe('AboutSection', () => {
  it.each([
    ['v0.2.0', 86, 'v0.3.0'],
    ['v0.3.0', 0, 'v0.3.0'],
    ['v0.3.0', 28, 'v0.3.0+28 (28 commits ahead of v0.3.0)'],
    [null, 1, 'v0.3.0+1 (1 commit ahead of v0.3.0)'],
  ] as const)('shows the app version for tag %s and count %s', async (latestTag, commitsAheadOfTag, expected) => {
    const { target } = await mountAbout({ ...APP, latestTag, commitsAheadOfTag });
    const version = target.querySelector('dd')?.textContent?.trim().replace(/\s+/g, ' ');
    expect(version).toBe(expected);
  });

  it('opens the shared UpdateDialog instead of applying immediately', async () => {
    const { target, onOpenUpdate } = await mountAbout(APP);

    const updateBtn = Array.from(target.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Update',
    );
    expect(updateBtn).toBeDefined();
    expect(updateBtn!.disabled).toBe(false);

    updateBtn!.click();
    await settle();

    expect(onOpenUpdate).toHaveBeenCalledTimes(1);
    expect(onOpenUpdate).toHaveBeenCalledWith(UPDATE_AVAILABLE);
    expect(ipc.applyAppUpdate).not.toHaveBeenCalled();
  });

  it('defaults Resume active sessions after restarts to On and persists toggle changes', async () => {
    const { target, onUiChange } = await mountAbout(APP);
    const group = target.querySelector<HTMLElement>(
      '[role="radiogroup"][aria-label="Resume active sessions after restarts"]',
    );
    expect(group).not.toBeNull();
    const radios = Array.from(group!.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    const onBtn = radios.find((b) => b.textContent?.trim() === 'On');
    const offBtn = radios.find((b) => b.textContent?.trim() === 'Off');
    expect(onBtn?.getAttribute('aria-checked')).toBe('true');
    expect(offBtn?.getAttribute('aria-checked')).toBe('false');

    // Clicking the already-selected option does nothing.
    onBtn!.click();
    await settle();
    expect(onUiChange).not.toHaveBeenCalled();

    // Turning it off persists autoResumeAfterRestart: false.
    offBtn!.click();
    await settle();
    expect(onUiChange).toHaveBeenCalledTimes(1);
    expect(onUiChange).toHaveBeenCalledWith({ autoResumeAfterRestart: false });
  });

  it('allows turning Resume active sessions after restarts back On when disabled', async () => {
    const { target, onUiChange } = await mountAbout(APP, { autoResumeAfterRestart: false });
    const group = target.querySelector<HTMLElement>(
      '[role="radiogroup"][aria-label="Resume active sessions after restarts"]',
    );
    const radios = Array.from(group!.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    const onBtn = radios.find((b) => b.textContent?.trim() === 'On');
    const offBtn = radios.find((b) => b.textContent?.trim() === 'Off');
    expect(onBtn?.getAttribute('aria-checked')).toBe('false');
    expect(offBtn?.getAttribute('aria-checked')).toBe('true');

    onBtn!.click();
    await settle();
    expect(onUiChange).toHaveBeenCalledWith({ autoResumeAfterRestart: true });
  });

  describe('old Browser tab data', () => {
    const LEFT = { path: '/data/iris/browser', bytes: 36 * 1024 * 1024 };
    const button = (target: HTMLElement) =>
      Array.from(target.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Delete data…');

    it('says nothing when there is none', async () => {
      const { target } = await mountAbout(APP);
      expect(target.textContent).not.toContain('Browser tab');
    });

    it('names the folder and its size, and deletes nothing without a yes', async () => {
      ipc.getBrowserLeftovers.mockResolvedValue(LEFT);
      confirm.mockResolvedValue(false);
      const { target } = await mountAbout(APP);
      expect(target.textContent).toContain(LEFT.path);
      expect(target.textContent).toContain('36');
      button(target)!.click();
      await settle();
      expect(confirm).toHaveBeenCalledOnce();
      expect(ipc.deleteBrowserLeftovers).not.toHaveBeenCalled();
      expect(button(target)).toBeDefined();
    });

    it('goes away once the data is deleted', async () => {
      ipc.getBrowserLeftovers.mockResolvedValueOnce(LEFT).mockResolvedValue(null);
      const { target } = await mountAbout(APP);
      button(target)!.click();
      await settle();
      expect(ipc.deleteBrowserLeftovers).toHaveBeenCalledOnce();
      expect(button(target)).toBeUndefined();
      expect(target.querySelector('[role="status"]')?.textContent).toContain('was deleted');
    });

    it('stays, with the reason, when a part could not be deleted', async () => {
      ipc.getBrowserLeftovers.mockResolvedValue(LEFT);
      ipc.deleteBrowserLeftovers.mockRejectedValue('profile could not be deleted: in use');
      const { target } = await mountAbout(APP);
      button(target)!.click();
      await settle();
      expect(target.querySelector('[role="alert"]')?.textContent).toContain('in use');
      expect(button(target)).toBeDefined();
    });
  });
});
