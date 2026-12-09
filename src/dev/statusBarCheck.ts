/**
 * Entry of the status bar check (`/dev-checks/status-bar.html` under `pnpm run dev`). Not
 * imported by the app, so it is not part of the production bundle.
 *
 * It mounts the real `StatusBar` over invented figures, with a scenario for every state a
 * segment can be in and a slider for the bar's width.
 */
import { mount } from 'svelte';
import '../app.css';
import StatusBarCheck from './StatusBarCheck.svelte';

const target = document.getElementById('app');
if (!target) {
  throw new Error('Root #app mount element not found');
}

mount(StatusBarCheck, { target });
