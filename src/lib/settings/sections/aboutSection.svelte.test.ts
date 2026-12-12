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
}));

vi.mock('../../ipc', () => ipc);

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
  agentSettings: { global: { defaultModel: null, fallbackModels: [] }, agents: [] },
  statusBarVisible: true,
  menuTransparency: 'glass',
  updateChannel: 'stable',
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
});

afterEach(() => {
  while (mounted.length > 0) unmount(mounted.pop()!);
  document.body.innerHTML = '';
});

describe('AboutSection update flow', () => {
  it('opens the shared UpdateDialog instead of applying immediately', async () => {
    const onOpenUpdate = vi.fn();
    const target = document.createElement('div');
    document.body.appendChild(target);
    mounted.push(
      mount(AboutSection, {
        target,
        props: {
          ui: UI,
          app: APP,
          config: CONFIG,
          onUiChange: vi.fn(),
          onOpenUpdate,
        },
      }),
    );
    await settle();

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
});
