/**
 * Entry of the chat width layout check (`/dev-checks/chat-width.html` under `pnpm run dev`).
 * Not imported by the app, so it is not part of the production bundle.
 *
 * It mounts the real chat workspace inside the real chat area, between two stand-in
 * panels whose widths can be changed, and answers the one backend call the chat makes
 * with invented messages.
 */
import { mockIPC } from '@tauri-apps/api/mocks';
import { mount } from 'svelte';
import '../app.css';
import ChatWidthCheck from './ChatWidthCheck.svelte';
import { CHECK_MESSAGES } from './chatWidthFixtures';

mockIPC((command) => {
  if (command === 'get_session_messages') return { data: CHECK_MESSAGES };
  return null;
});

const target = document.getElementById('app');
if (!target) {
  throw new Error('Root #app mount element not found');
}

mount(ChatWidthCheck, { target });
