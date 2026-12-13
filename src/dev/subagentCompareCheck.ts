/**
 * Entry of the compare view check (`/dev-checks/subagent-compare.html` under `pnpm run dev`).
 * Not imported by the app, so it is not part of the production bundle.
 *
 * It opens the sub-agent compare view over a busy invented chat, with invented workers in
 * every state and tint, so its surface, its contrast and its keyboard behaviour can be
 * judged without a gateway. `?workers=2` to `?workers=6` sets the roster.
 */
import { mount } from 'svelte';
import '../app.css';
import SubagentCompareCheck from './SubagentCompareCheck.svelte';

const target = document.getElementById('app');
if (!target) {
  throw new Error('Root #app mount element not found');
}

mount(SubagentCompareCheck, { target });
