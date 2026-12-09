/**
 * Entry of the activity stream check (`/dev-checks/activity-stream.html` under
 * `pnpm run dev`). Not imported by the app, so it is not part of the production bundle.
 *
 * It mounts the real chat workspace over an invented transcript and a stand-in gateway
 * that plays scripted runs, so streaming, folding, reloading, stopping and failing can be
 * watched without a running agent.
 */
import { mockIPC } from '@tauri-apps/api/mocks';
import { mount } from 'svelte';
import '../app.css';
import ActivityStreamCheck from './ActivityStreamCheck.svelte';
import { storedMessages } from './activityStreamBackend';

mockIPC((command) => {
  if (command === 'get_session_messages') return { data: storedMessages() };
  return null;
});

const target = document.getElementById('app');
if (!target) {
  throw new Error('Root #app mount element not found');
}

mount(ActivityStreamCheck, { target });
