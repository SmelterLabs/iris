/**
 * Entry of the settings sections check (`/dev-checks/settings-sections.html` under
 * `pnpm run dev`). Not imported by the app, so it is not part of the production bundle.
 *
 * It mounts the real "New session defaults" and "Keyboard shortcuts" sections and the
 * real new-session dialog over an invented roster, and answers their backend calls from
 * fixtures. One agent's gateway is unreachable, to show how the sections degrade.
 */
import { mount } from 'svelte';
import '../app.css';
import SettingsSectionsCheck from './SettingsSectionsCheck.svelte';
import { CHECK_MODEL_OPTIONS } from './settingsSectionsFixtures';

const fakeBackend = {
  invoke: async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (command === 'get_model_options') {
      const options = CHECK_MODEL_OPTIONS[String(args?.agentId)];
      if (!options) throw new Error('Gateway is offline.');
      return options;
    }
    if (command === 'save_new_session_defaults') return args?.defaults;
    if (command === 'save_ui_preferences') return args?.ui;
    if (command === 'inspect_folder') {
      return {
        status: 'ok',
        message: null,
        path: String(args?.path ?? ''),
        git: { isRepo: true, isRoot: true, branch: 'main' },
      };
    }
    return null;
  },
};
(window as unknown as { __TAURI_INTERNALS__: typeof fakeBackend }).__TAURI_INTERNALS__ = fakeBackend;

const target = document.getElementById('app');
if (!target) {
  throw new Error('Root #app mount element not found');
}

mount(SettingsSectionsCheck, { target });
