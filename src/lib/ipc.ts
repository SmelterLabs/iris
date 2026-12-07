import { invoke } from '@tauri-apps/api/core';
import type { AppBootstrap } from './types';

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export async function getAppBootstrap(): Promise<AppBootstrap> {
  if (!isTauriRuntime()) {
    return {
      appVersion: '0.1.0-preview',
      configPath: '(browser preview — run `pnpm run tauri dev` for native Rust backend)',
      config: {
        version: 1,
        hosts: [
          {
            id: 'local',
            name: 'Local Gateway',
            baseUrl: 'http://127.0.0.1:8642',
            secretRef: 'iris:host:local',
          },
        ],
        agents: [
          {
            id: 'local-root',
            hostId: 'local',
            profile: null,
            name: 'Primary',
            color: '#6366f1',
            defaultProject: null,
          },
        ],
        projects: [],
        ui: {
          groupBy: 'project',
          orderBy: 'updated',
          orderDirection: 'desc',
          density: 'comfortable',
        },
      },
    };
  }
  return invoke<AppBootstrap>('get_app_bootstrap');
}
