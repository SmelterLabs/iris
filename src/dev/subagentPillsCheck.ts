/**
 * Entry of the sub-agent pill check (`/dev-checks/subagent-pills.html` under `pnpm run dev`).
 * Not imported by the app, so it is not part of the production bundle.
 *
 * It draws the pills a turn's sub-agents are shown as, the agent pane and the stream pane,
 * with invented workers in every state and tint and an invented transcript for each, so
 * their look, their motion and the shared inspection state can be judged without a gateway.
 */
import { mount } from 'svelte';
import '../app.css';
import SubagentPillsCheck from './SubagentPillsCheck.svelte';

const target = document.getElementById('app');
if (!target) {
  throw new Error('Root #app mount element not found');
}

mount(SubagentPillsCheck, { target });
