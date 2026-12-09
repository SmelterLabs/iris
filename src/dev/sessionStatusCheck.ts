/**
 * Entry of the session status check (`/dev-checks/session-status.html` under
 * `pnpm run dev`). Not imported by the app, so it is not part of the production bundle.
 *
 * It mounts the real session sidebar twice (comfortable and compact) over invented
 * sessions, one per status symbol, so every state can be looked at without a gateway.
 */
import { mount } from 'svelte';
import '../app.css';
import SessionStatusCheck from './SessionStatusCheck.svelte';

const target = document.getElementById('app');
if (!target) {
  throw new Error('Root #app mount element not found');
}

mount(SessionStatusCheck, { target });
