/**
 * Entry of the settings sections check (`/dev-checks/settings-sections.html` under
 * `pnpm run dev`). Not imported by the app, so it is not part of the production bundle.
 *
 * It mounts the real "Agent settings", "New session defaults" and "Keyboard shortcuts"
 * sections and the real new-session dialog over an invented roster, and answers their
 * backend calls from fixtures. One agent's gateway is unreachable and one has no bridge
 * plugin, to show how the sections degrade.
 */
import { mount } from 'svelte';
import '../app.css';
import SettingsSectionsCheck from './SettingsSectionsCheck.svelte';
import { CHECK_FALLBACKS, CHECK_MODEL_OPTIONS } from './settingsSectionsFixtures';

/** Fallback chains as the stand-in gateways hold them; a write changes them like a real one. */
const fallbacks = structuredClone(CHECK_FALLBACKS);

const fakeBackend = {
  invoke: async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (command === 'get_model_options') {
      const options = CHECK_MODEL_OPTIONS[String(args?.agentId)];
      if (!options) throw new Error('Gateway is offline.');
      return options;
    }
    if (command === 'save_new_session_defaults') return args?.defaults;
    if (command === 'save_agent_settings') return args?.settings;
    if (command === 'get_hosts_health') return [];
    if (command === 'get_agent_fallback') {
      const state = fallbacks[String(args?.agentId)];
      if (!state) throw new Error('Gateway is offline.');
      return state;
    }
    if (command === 'set_agent_fallback') {
      const state = fallbacks[String(args?.agentId)];
      const choice = args?.choice as { none?: boolean; provider?: string; model?: string };
      if (!state?.bridgeAvailable) throw new Error('This gateway cannot store a fallback model.');
      const rest = state.chain.filter((e) => e.provider !== choice.provider || e.model !== choice.model);
      state.chain =
        choice.provider && choice.model
          ? [{ provider: choice.provider, model: choice.model, customRoute: false }, ...rest]
          : [];
      return state;
    }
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
