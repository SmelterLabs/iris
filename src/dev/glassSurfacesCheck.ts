/**
 * Entry of the floating surfaces check (`/dev-checks/glass-surfaces.html` under
 * `pnpm run dev`). Not imported by the app, so it is not part of the production bundle.
 *
 * It mounts the real sidebar and chat workspace over an invented, text-heavy transcript,
 * so every menu, popover and dialog can be opened over a busy background.
 */
import { mount } from 'svelte';
import '../app.css';
import GlassSurfacesCheck from './GlassSurfacesCheck.svelte';
import { GLASS_CHECK_MESSAGES } from './glassSurfacesFixtures';
import { CHECK_MODEL_OPTIONS } from './settingsSectionsFixtures';

const fakeBackend = {
  invoke: async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (command === 'get_session_messages') return { data: GLASS_CHECK_MESSAGES };
    if (command === 'get_model_options') {
      const options = CHECK_MODEL_OPTIONS[String(args?.agentId)];
      if (!options) throw new Error('Gateway is offline.');
      return options;
    }
    return null;
  },
};
(window as unknown as { __TAURI_INTERNALS__: typeof fakeBackend }).__TAURI_INTERNALS__ = fakeBackend;

const target = document.getElementById('app');
if (!target) {
  throw new Error('Root #app mount element not found');
}

mount(GlassSurfacesCheck, { target });
