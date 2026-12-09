/**
 * Entry of the settings sections check (`/dev-checks/settings-sections.html` under
 * `pnpm run dev`). Not imported by the app, so it is not part of the production bundle.
 *
 * It mounts the real "New session defaults", "Agents" and "Keyboard shortcuts" sections and the
 * real new-session dialog over an invented roster, and answers their backend calls from
 * fixtures. One agent's gateway is unreachable, to show how the sections degrade.
 */
import { mount } from 'svelte';
import '../app.css';
import SettingsSectionsCheck from './SettingsSectionsCheck.svelte';
import { CHECK_MODEL_OPTIONS } from './settingsSectionsFixtures';

let hostChain = [{ provider: 'provider-beta', model: 'beta-two' }];

const fakeBackend = {
  invoke: async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (command === 'get_model_options') {
      const options = CHECK_MODEL_OPTIONS[String(args?.agentId)];
      if (!options) throw new Error('Gateway is offline.');
      return options;
    }
    if (command === 'save_new_session_defaults') return args?.defaults;
    if (command === 'get_hosts_health') return [];
    // `agent-alpha` has the bridge plugin and a chain set up on the host; `agent-beta` has
    // no plugin and keeps its own configuration.
    if (command === 'get_agent_fallback_chain' || command === 'set_agent_fallback_chain') {
      const agentId = String(args?.agentId);
      if (agentId === 'agent-beta') return { bridgeAvailable: false, writable: false, chain: [] };
      if (!CHECK_MODEL_OPTIONS[agentId]) throw new Error('Gateway is offline.');
      if (command === 'set_agent_fallback_chain') hostChain = args?.chain as typeof hostChain;
      return { bridgeAvailable: true, writable: true, chain: hostChain };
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
