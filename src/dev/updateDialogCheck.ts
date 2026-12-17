/**
 * Entry of the update dialog check (`/dev-checks/update-dialog.html` under `pnpm run dev`). Not
 * imported by the app, so it is not part of the production bundle.
 *
 * It opens the real `UpdateDialog` over invented update results, one scenario at a time, so each
 * restart notice (Iris relaunch, gateway restart with auto-resume on or off, a run waiting on
 * approval) can be looked at. `?scenario=<id>` opens a scenario directly.
 */
import { mount } from 'svelte';
import '../app.css';
import UpdateDialogCheck from './UpdateDialogCheck.svelte';

const target = document.getElementById('app');
if (!target) {
  throw new Error('Root #app mount element not found');
}

mount(UpdateDialogCheck, { target });
