/**
 * Entry of the model logo check (`/dev-checks/model-logos.html` under `pnpm run dev`).
 * Not imported by the app, so it is not part of the production bundle.
 *
 * It draws every bundled logo at the sizes Iris uses, on the theme's own surface and on a
 * light one, one model label per family, and the borderless model logo with its working halo
 * in every tint, so legibility and motion can be judged without a gateway.
 */
import { mount } from 'svelte';
import '../app.css';
import ModelLogosCheck from './ModelLogosCheck.svelte';

const target = document.getElementById('app');
if (!target) {
  throw new Error('Root #app mount element not found');
}

mount(ModelLogosCheck, { target });
