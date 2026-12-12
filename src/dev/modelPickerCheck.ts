/**
 * Entry of the model picker check (`/dev-checks/model-picker.html` under `pnpm run dev`).
 * Not imported by the app, so it is not part of the production bundle.
 *
 * It mounts the shared picker twice over sample data, once as the composer uses it (with the
 * reasoning effort of each model) and once as a settings field, so layout, levels and
 * keyboard handling can be judged without a gateway.
 */
import { mount } from 'svelte';
import '../app.css';
import ModelPickerCheck from './ModelPickerCheck.svelte';

const target = document.getElementById('app');
if (!target) {
  throw new Error('Root #app mount element not found');
}

mount(ModelPickerCheck, { target });
